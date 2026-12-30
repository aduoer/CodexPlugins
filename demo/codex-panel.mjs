// CodexPlugins panel demo CLI.
// Usage:
//   node demo/codex-panel.mjs [--port 9333] [--plugin-dir demo/plugins] [--attach] [--no-restart]
//                             [--interval-ms 3000] [--once] [--quiet]
//
// 1) 确保 Codex Desktop 以 --remote-debugging-port=<port> 运行（--attach 时只连接已有端口，
//    不启动/不重启应用）。
// 2) 扫描 --plugin-dir 下的插件，把 host.js + 各插件入口拼成一个脚本，经 CDP
//    Page.addScriptToEvaluateOnNewDocument（刷新自动重注入）+ Runtime.evaluate（立即注入）。
// 3) 守护循环：按每个插件 plugin.json 里 dataSources 的 url/intervalMs 从 Node 侧探测
//    （页面 CSP 禁页面内 fetch），再把结果 push 回面板。

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CdpClient } from '../spike/cdp-client.mjs';
import { evaluate, waitFor } from '../spike/cdp-utils.mjs';
import { DEFAULT_CDP_PORT, ensureCodexWithCdp, waitForPageTarget } from '../spike/codex-launcher.mjs';
import { probeTargets } from '../spike/probe.mjs';
import {
  DEFAULT_PLUGINS_DIR,
  buildBundle,
  collectDataSources,
  discoverPlugins,
  summarizePlugins,
} from './loader.mjs';

const PANEL_API = '__codexPluginsPanel';

const HELP = `CodexPlugins 插件面板 Demo

用法:
  node demo/codex-panel.mjs [选项]

选项:
  --port <n>             CDP 远程调试端口，默认 ${DEFAULT_CDP_PORT}
  --plugin-dir <dir>     插件目录，默认 demo/plugins
  --attach               只连接已在监听端口的客户端（不启动/不重启），适合对接 headless Chrome 测试
  --no-restart           Codex 正在运行但没开调试端口时，不结束重启（直接报错）
  --interval-ms <n>      没有做 dataSources 的插件时守护循环的读状态间隔，默认 3000
  --once                 注入一次并推送一次探测结果后退出（调试/验证用）
  --quiet                少打日志
  -h, --help             显示帮助

示例:
  node demo/local-service.mjs            # 终端 A：起一个 127.0.0.1:23101 的本地服务
  node demo/codex-panel.mjs              # 终端 B：启动/附着 Codex 并注入插件面板
  node demo/codex-panel.mjs --attach --port 9334 --once   # 附着已有 CDP 端口，注入一次退出
`;

function parseArgs(argv) {
  const opts = {
    port: DEFAULT_CDP_PORT,
    pluginDir: DEFAULT_PLUGINS_DIR,
    attach: false,
    restartIfRunning: true,
    intervalMs: 3000,
    once: false,
    quiet: false,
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
        if (!Number.isInteger(n) || n < 1 || n > 65535) throw new Error('--port 需要 1..65535 的整数');
        opts.port = n;
        break;
      }
      case '--plugin-dir':
        opts.pluginDir = path.resolve(next());
        break;
      case '--attach':
        opts.attach = true;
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
      case '--once':
        opts.once = true;
        break;
      case '--quiet':
        opts.quiet = true;
        break;
      case '-h':
      case '--help':
        opts.help = true;
        break;
      default:
        throw new Error(`未知参数: ${arg}（用 --help 查看用法）`);
    }
  }
  return opts;
}

function safeJson(value) {
  return JSON.stringify(value).replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
}

function stamp() {
  return new Date().toISOString();
}

function formatResult(ds, r) {
  if (r.reachable && r.ok) return `${ds.id} -> HTTP ${r.status} (${r.latencyMs}ms${r.detail ? ', ' + r.detail : ''})`;
  if (r.reachable) return `${ds.id} -> HTTP ${r.status} (${r.latencyMs}ms)`;
  return `${ds.id} -> 不可达 (${r.error || 'unknown'})`;
}

const STATE_EXPR = `(() => {
  const p = window.${PANEL_API};
  if (!p) return null;
  const s = p.getState();
  return {
    mounted: s.mounted,
    mountCount: s.mountCount,
    observerActive: s.observerActive,
    activeId: s.activeId,
    plugins: s.plugins,
    paneCount: s.paneCount,
    requests: s.requests,
    errors: s.errors.length,
  };
})()`;

async function injectBundle(client, bundleSource) {
  const addScript = await client.send('Page.addScriptToEvaluateOnNewDocument', { source: bundleSource });
  await evaluate(client, bundleSource);
  return addScript;
}

async function waitForPanel(client, expectedIds, timeoutMs = 5000) {
  const state = await waitFor(
    async () => {
      const s = await evaluate(client, STATE_EXPR);
      if (!s || !s.mounted) return null;
      if (!expectedIds.every((id) => s.plugins.includes(id))) return null;
      return s;
    },
    { timeoutMs, intervalMs: 150 }
  );
  if (!state) throw new Error(`等待面板挂载超时：${timeoutMs}ms 内未注册全部插件（${expectedIds.join(', ')}）`);
  return state;
}

async function pushProbe(client, ds, log) {
  const payload = await probeTargets([ds.url]);
  const result = payload.results[0];
  await evaluate(
    client,
    `window.${PANEL_API}.pushData(${safeJson(ds.pluginId)}, ${safeJson(ds.id)}, ${safeJson(result)})`
  );
  log(`探测 ${ds.pluginId}/${formatResult(ds, result)}`);
  return result;
}

async function runSupervisor(client, dataSources, log) {
  log(`进入守护循环：${dataSources.length} 个 dataSource，点击插件「立即探测」会立刻重测；Ctrl+C 退出`);
  const lastAt = new Map();
  const lastReq = new Map();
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
      const s = await evaluate(client, STATE_EXPR);
      if (s) {
        for (const ds of dataSources) {
          const key = `${ds.pluginId}/${ds.id}`;
          const now = Date.now();
          const req = (s.requests && s.requests[key]) || 0;
          const requested = req !== (lastReq.get(key) || 0);
          const due = !lastAt.has(key) || now - lastAt.get(key) >= ds.intervalMs;
          if (requested || due) {
            lastReq.set(key, req);
            lastAt.set(key, Date.now());
            if (requested) log(`插件 ${ds.pluginId} 请求立即探测 ${ds.id} (#${req})`);
            await pushProbe(client, ds, log);
          }
        }
      }
    } catch (err) {
      if (stopping || client.closed) break;
      if (/CDP 连接已关闭/.test(err.message)) throw new Error('CDP 连接已断开（客户端可能已退出）');
      log(`守护循环本轮跳过: ${String(err.message).split('\n')[0]}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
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

  const log = (line) => {
    if (opts.quiet) return;
    console.log(`[${stamp()}] ${line}`);
  };

  let client = null;
  try {
    const plugins = discoverPlugins(opts.pluginDir);
    if (plugins.length === 0) throw new Error(`插件目录没有插件: ${opts.pluginDir}`);
    const dataSources = collectDataSources(plugins);
    const bundleSource = buildBundle(plugins);
    log(`发现 ${plugins.length} 个插件: ${plugins.map((p) => p.id).join(', ')}（bundle ${bundleSource.length}B）`);
    for (const s of summarizePlugins(plugins)) {
      log(`  - ${s.icon} ${s.id} (${s.name} v${s.version})${s.dataSources.length ? ' dataSources=' + s.dataSources.join('; ') : ''}`);
    }

    if (opts.attach) {
      log(`--attach：跳过启动/重启，直接附着端口 ${opts.port} 上已有的 CDP`);
    } else {
      await ensureCodexWithCdp({ port: opts.port, restartIfRunning: opts.restartIfRunning, log });
    }
    const page = await waitForPageTarget(opts.port);
    if (!page) throw new Error(`端口 ${opts.port} 上未找到 type=page 的 CDP target`);
    log(`选中页面 target: id=${page.id} title=${JSON.stringify(page.title)} url=${page.url}`);

    client = await CdpClient.connect(page.webSocketDebuggerUrl);
    await client.send('Page.enable');
    await client.send('Runtime.enable');

    const addScript = await injectBundle(client, bundleSource);
    log(`已注入 host + ${plugins.length} 个插件 (addScript identifier=${addScript.identifier})`);
    const state = await waitForPanel(client, plugins.map((p) => p.id));
    log(`面板已挂载: mountCount=${state.mountCount}, activeId=${state.activeId}, 注册插件=[${state.plugins.join(', ')}]`);

    // 首轮探测：立刻给所有 dataSources 推一份数据，不等 intervalMs。
    for (const ds of dataSources) {
      await pushProbe(client, ds, log);
    }

    if (opts.once) {
      const fin = await evaluate(client, STATE_EXPR);
      console.log(JSON.stringify({ ok: true, port: opts.port, state: fin }, null, 2));
      return;
    }
    await runSupervisor(client, dataSources, log);
  } catch (err) {
    console.error(`[${stamp()}] 错误: ${err.message}`);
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
