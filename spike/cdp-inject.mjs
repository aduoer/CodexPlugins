// CDP floating-panel spike entry point.
// Usage: node cdp-inject.mjs [--port 9333] [--probe URL]... [--verify] [--no-restart] [--interval-ms 2000]
//
// 1) Ensures Codex Desktop is running with --remote-debugging-port=<port>
//    (launches it if not running; if running without the flag, restarts it ONCE).
// 2) Connects to the page target, registers Page.addScriptToEvaluateOnNewDocument
//    and injects the floating panel immediately.
// 3) Probes local services from Node and pushes results into the panel via
//    Runtime.evaluate (page CSP blocks in-page fetch), and serves the panel button.

import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CdpClient } from './cdp-client.mjs';
import { evaluate, getPanelState, formatProbeSummary, safeJson, sleep } from './cdp-utils.mjs';
import {
  DEFAULT_CDP_PORT,
  ensureCodexWithCdp,
  waitForPageTarget,
} from './codex-launcher.mjs';
import { probeTargets } from './probe.mjs';
import { runVerify } from './verify.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PANEL_JS_PATH = path.join(HERE, 'panel.js');
const EVIDENCE_ROOT = path.join(HERE, 'evidence');
const DEFAULT_PROBES = ['http://127.0.0.1:23001/api/health'];

const HELP = `CDP 注入悬浮窗 Spike

用法:
  node spike/cdp-inject.mjs [选项]

选项:
  --port <n>           CDP 远程调试端口，默认 ${DEFAULT_CDP_PORT}
  --probe <url>        要探测的本地服务 URL，可重复指定，默认 ${DEFAULT_PROBES[0]}
  --verify             运行完整自动化验证并写入 spike/evidence/<时间戳>/
  --no-restart         若 Codex 正在运行但未开调试端口，不结束重启（直接报错说明）
  --interval-ms <n>    非验证模式下自动探测间隔毫秒，默认 2000
  -h, --help           显示本帮助

示例:
  node spike/cdp-inject.mjs --verify \\
    --probe http://127.0.0.1:23001/api/health \\
    --probe http://127.0.0.1:23099/

说明:
  - 只读写 CodexPlugins 项目内文件；不改 WindowsApps 安装目录、asar、用户配置。
  - Codex 已在运行但没开端口时，默认会结束其主进程并仅带 --remote-debugging-port
    重启一次；失败即报错，不重试。重启前请确认它没有在跑重要任务。
  - Codex 页面 CSP 阻止页面内直接 fetch 本地服务，因此由 Node 侧探测后通过 CDP 推送。
`;

export function parseArgs(argv) {
  const opts = {
    port: DEFAULT_CDP_PORT,
    probes: [],
    verify: false,
    restartIfRunning: true,
    intervalMs: 2000,
    help: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = () => {
      const v = argv[++i];
      if (v === undefined) throw new Error(`参数 ${arg} 缺少值`);
      return v;
    };
    switch (arg) {
      case '--port': {
        const n = Number(next());
        if (!Number.isInteger(n) || n < 1 || n > 65535) throw new Error(`--port 需要 1..65535 的整数`);
        opts.port = n;
        break;
      }
      case '--probe': {
        const raw = next();
        validateProbeUrl(raw);
        opts.probes.push(raw);
        break;
      }
      case '--verify':
        opts.verify = true;
        break;
      case '--no-restart':
        opts.restartIfRunning = false;
        break;
      case '--interval-ms': {
        const n = Number(next());
        if (!Number.isFinite(n) || n < 100) throw new Error('--interval-ms 需要 >= 100 的数字');
        opts.intervalMs = n;
        break;
      }
      case '-h':
      case '--help':
        opts.help = true;
        break;
      default:
        throw new Error(`未知参数: ${arg}（用 --help 查看用法）`);
    }
  }
  if (opts.probes.length === 0) opts.probes = [...DEFAULT_PROBES];
  return opts;
}

function validateProbeUrl(raw) {
  let u;
  try {
    u = new URL(raw);
  } catch {
    throw new Error(`--probe 不是合法 URL: ${raw}`);
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    throw new Error(`--probe 只支持 http/https: ${raw}`);
  }
}

function timestamp() {
  const d = new Date();
  const p = (n, w = 2) => String(n).padStart(w, '0');
  return (
    `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-` +
    `${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`
  );
}

function buildInjectSource(panelSource) {
  return `${panelSource}\n`;
}

async function injectPanel(client, injectSource, probeUrls, log) {
  const addScript = await client.send('Page.addScriptToEvaluateOnNewDocument', { source: injectSource });
  await evaluate(client, injectSource);
  const initial = await probeTargets(probeUrls);
  await evaluate(client, `window.__codexSpikePanel.updateProbe(${safeJson(initial)})`);
  log(`已注入面板: addScript identifier=${addScript.identifier}; 首次探测 ${formatProbeSummary(initial)}`);
  return { addScript, initial };
}

const LOOP_STATE_EXPR = `(() => {
  const p = window.__codexSpikePanel;
  if (!p) return null;
  const s = p.getState();
  return {
    mounted: s.mounted,
    mountCount: s.mountCount,
    observerActive: s.observerActive,
    probeRequestId: s.probeRequestId,
    probeRequestedAt: s.probeRequestedAt,
    probesAt: s.probes ? s.probes.at : 0,
  };
})()`;

async function runSupervisor(client, opts, injectSource, log) {
  await injectPanel(client, injectSource, opts.probes, log);
  log(`进入守护循环: 每 ${opts.intervalMs}ms 最多探测一次，按钮触发立即探测；Ctrl+C 退出`);
  let lastRequestId = 0;
  let lastProbeAt = 0;
  let lastSummary = '';
  let stopping = false;
  const stop = () => {
    stopping = true;
    try {
      client.close();
    } catch {
      // ignore
    }
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);

  while (!stopping && !client.closed) {
    try {
      const s = await evaluate(client, LOOP_STATE_EXPR);
      if (s) {
        if (s.mounted && s.mountCount > 0 && lastSummary === '') {
          log(`面板已挂载 (mountCount=${s.mountCount}, observerActive=${s.observerActive})`);
          lastSummary = 'mounted';
        }
        const requested = s.probeRequestId !== lastRequestId;
        const due = Date.now() - lastProbeAt >= opts.intervalMs;
        if (requested || due || s.probesAt === 0) {
          const tickStart = Date.now();
          const payload = await probeTargets(opts.probes);
          await evaluate(client, `window.__codexSpikePanel.updateProbe(${safeJson(payload)})`);
          lastProbeAt = Date.now();
          if (requested) {
            lastRequestId = s.probeRequestId;
            log(`按钮触发探测 #${s.probeRequestId}: ${formatProbeSummary(payload)}`);
          } else {
            log(`定时探测 (${tickStart}): ${formatProbeSummary(payload)}`);
          }
        }
      }
    } catch (err) {
      if (stopping || client.closed) break;
      if (/CDP 连接已关闭/.test(err.message)) {
        throw new Error('CDP 连接已断开（Codex 可能已退出）');
      }
      // Page navigations/reloads transiently break Runtime.evaluate; keep going.
      log(`守护循环本轮跳过: ${String(err.message).split('\n')[0]}`);
    }
    await sleep(250);
  }
  log('守护循环已停止');
}

async function main() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`参数错误: ${err.message}`);
    process.exitCode = 2;
    return;
  }
  if (opts.help) {
    process.stdout.write(HELP);
    return;
  }

  const logs = [];
  const log = (line) => {
    const stamped = `[${new Date().toISOString()}] ${line}`;
    logs.push(stamped);
    console.log(stamped);
  };

  const evidenceDir = opts.verify ? path.join(EVIDENCE_ROOT, timestamp()) : null;
  let client = null;
  try {
    const launch = await ensureCodexWithCdp({
      port: opts.port,
      restartIfRunning: opts.restartIfRunning,
      log,
    });
    const page = await waitForPageTarget(opts.port);
    if (!page) throw new Error(`端口 ${opts.port} 上未找到 type=page 的 CDP target`);
    log(`选中页面 target: id=${page.id} title=${JSON.stringify(page.title)} url=${page.url}`);

    client = await CdpClient.connect(page.webSocketDebuggerUrl);
    log('CDP WebSocket 已连接');
    await client.send('Page.enable');
    await client.send('Runtime.enable');
    log('已启用 Page / Runtime 域');

    const panelSource = readFileSync(PANEL_JS_PATH, 'utf8');
    const injectSource = buildInjectSource(panelSource);

    if (opts.verify) {
      const result = await runVerify({
        client,
        opts,
        injectSource,
        page,
        launch,
        log,
        logs,
        evidenceDir,
      });
      log(`证据目录: ${evidenceDir}`);
      try {
        writeFileSync(path.join(evidenceDir, 'run.log'), logs.join('\n') + '\n');
      } catch {
        // evidence dir may be missing only if runVerify failed before mkdir
      }
      if (result.failedCount > 0) process.exitCode = 1;
    } else {
      await runSupervisor(client, opts, injectSource, log);
    }
  } catch (err) {
    log(`错误: ${err.message}`);
    if (evidenceDir) {
      try {
        mkdirSync(evidenceDir, { recursive: true });
        writeFileSync(path.join(evidenceDir, 'run.log'), logs.join('\n') + '\n');
      } catch {
        // best effort
      }
    }
    process.exitCode = 1;
  } finally {
    if (client) {
      try {
        client.close();
      } catch {
        // ignore
      }
    }
  }
}

const isEntry = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isEntry) {
  main().catch((err) => {
    console.error(`未捕获错误: ${err.stack || err.message}`);
    process.exitCode = 1;
  });
}
