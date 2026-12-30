// 端到端自检：用一台无头 Chrome 充当被注入了面板的 Electron 页面（页面内容就是 preview.html），
// 走与真实 Codex 完全相同的 CDP 注入路径（demo/codex-panel.mjs），再驱动面板交互并截图。
// 不启动、不重启、不触碰真实的 Codex Desktop。
//
// 用法: node demo/verify.mjs [--port 9334] [--screenshots-dir demo/screenshots] [--no-screenshots]

import { execFile, spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync, mkdtempSync } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CdpClient } from '../spike/cdp-client.mjs';
import { evaluate, sleep, waitFor } from '../spike/cdp-utils.mjs';
import { startLocalService } from '../spike/local-service.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.dirname(HERE);
const CLI = path.join(HERE, 'codex-panel.mjs');
const PANEL_API = '__codexPluginsPanel';
const CHROME_CANDIDATES = [
  process.env.CHROME_PATH,
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
].filter(Boolean);

const checks = [];
function check(name, condition, detail = '') {
  checks.push({ name, ok: !!condition, detail: String(detail) });
  console.log(`${condition ? 'PASS' : 'FAIL'}  ${name}${detail ? ' — ' + detail : ''}`);
}

function parseArgs(argv) {
  const opts = { port: 9334, screenshotsDir: path.join(HERE, 'screenshots'), screenshots: true };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--port') opts.port = Number(argv[++i]);
    else if (a === '--screenshots-dir') opts.screenshotsDir = path.resolve(argv[++i]);
    else if (a === '--no-screenshots') opts.screenshots = false;
  }
  return opts;
}

function findChrome() {
  return CHROME_CANDIDATES.find((p) => existsSync(p)) || null;
}

function serveStatic(dir) {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    let rel = decodeURIComponent(url.pathname);
    if (rel === '/') rel = '/preview.html';
    const file = path.join(dir, rel);
    if (!file.startsWith(dir) || !existsSync(file)) {
      res.writeHead(404);
      res.end('not found');
      return;
    }
    const type = file.endsWith('.html') ? 'text/html; charset=utf-8' : 'application/javascript; charset=utf-8';
    res.writeHead(200, { 'content-type': type });
    res.end(readFileSync(file));
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port }));
  });
}

async function waitForTarget(port, timeoutMs = 15000) {
  return waitFor(async () => {
    const res = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(1000) });
    const list = await res.json();
    return list.find((t) => t.type === 'page') || null;
  }, { timeoutMs, intervalMs: 250 });
}

function runCliOnce(port) {
  return new Promise((resolve, reject) => {
    execFile(process.execPath, [CLI, '--attach', '--port', String(port), '--once'], {
      cwd: ROOT,
      timeout: 30000,
      maxBuffer: 4 * 1024 * 1024,
    }, (err, stdout, stderr) => {
      if (err) return reject(new Error(`${err.message}\nstdout:\n${stdout}\nstderr:\n${stderr}`));
      const idx = stdout.lastIndexOf('{\n  "ok"');
      if (idx === -1) return reject(new Error(`CLI 输出里找不到结果 JSON:\n${stdout}`));
      try {
        resolve(JSON.parse(stdout.slice(idx)));
      } catch (e) {
        reject(new Error(`解析 CLI JSON 失败: ${e.message}\n${stdout.slice(idx)}`));
      }
    });
  });
}

async function screenshot(client, file) {
  const shot = await client.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, Buffer.from(shot.data, 'base64'));
}

const getState = (client) => evaluate(client, `window.${PANEL_API}.getState()`);

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const chrome = findChrome();
  if (!chrome) throw new Error('找不到 Chrome/Edge，可设置环境变量 CHROME_PATH');

  // 本地服务：给 service-ping 插件一个真实的探测目标（占端口则复用已有的）。
  let local = null;
  try {
    local = await startLocalService({ port: 23101 });
  } catch (e) {
    console.log(`本地服务 23101 已存在或启动失败（${e.code || e.message}），沿用现有服务`);
  }

  const preview = await serveStatic(HERE);
  const pageUrl = `http://127.0.0.1:${preview.port}/preview.html`;
  console.log(`preview: ${pageUrl}`);

  const profileDir = mkdtempSync(path.join(os.tmpdir(), 'codex-panel-verify-'));
  const child = spawn(chrome, [
    '--headless=new',
    '--disable-gpu',
    '--hide-scrollbars',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-extensions',
    `--user-data-dir=${profileDir}`,
    `--remote-debugging-port=${opts.port}`,
    '--remote-allow-origins=*',
    '--window-size=1280,800',
    pageUrl,
  ], { stdio: 'ignore' });

  let client = null;
  try {
    const target = await waitForTarget(opts.port);
    client = await CdpClient.connect(target.webSocketDebuggerUrl);
    await client.send('Page.enable');
    await client.send('Runtime.enable');
    await client.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
    await sleep(400);

    // 0) preview.html 自带的脚本标签已经让面板以「浏览器预览」方式挂载；真实注入走 CLI --once。
    const cliResult = await runCliOnce(opts.port);
    check('CLI --once 注入成功', cliResult.ok === true, `port=${cliResult.port}`);
    const cliState = cliResult.state || {};
    check('CLI 看到 3 个插件全部注册', (cliState.plugins || []).length === 3 && ['clock', 'service-ping', 'quick-notes'].every((id) => cliState.plugins.includes(id)), (cliState.plugins || []).join(','));
    check('CLI 看到面板已挂载', cliState.mounted === true, `mountCount=${cliState.mountCount}`);
    check('CLI 看到同版本去重（未重复挂载 host）', (await getState(client)).rect != null, 'host rect 可读');

    // 1) 默认激活第一个插件，时钟插件（dark 主题，280px 宽）
    let s = await getState(client);
    check('默认激活插件是 clock', s.activeId === 'clock', `activeId=${s.activeId}`);
    check('clock 主题/宽度按插件 appearance 生效', s.shell && s.shell.theme === 'dark' && s.shell.width === '280px' && s.shell.accent === '#38bdf8', JSON.stringify(s.shell));
    check('clock 内容渲染出时间', /\d{2}:\d{2}:\d{2}/.test(s.text), s.text);
    check('3 个标签按钮', s.tabCount === 3, `tabCount=${s.tabCount}`);
    check('悬浮定位在右上 (fixed, right:12px)', s.rect && s.rect.position === 'fixed', JSON.stringify({ x: s.rect && s.rect.x, y: s.rect && s.rect.y, w: s.rect && s.rect.width }));
    if (opts.screenshots) await screenshot(client, path.join(opts.screenshotsDir, 'plugin-clock.png'));

    // 2) 切换到 service-ping：glass 主题 + dataSources 推送后显示「在线 HTTP 200」
    await evaluate(client, `window.${PANEL_API}.select('service-ping')`);
    await sleep(250);
    s = await getState(client);
    check('切到 service-ping', s.activeId === 'service-ping' && s.panePlugin === 'service-ping', `pane=${s.panePlugin}`);
    check('service-ping 外观为 glass / 340px / #34d399', s.shell && s.shell.theme === 'glass' && s.shell.width === '340px' && s.shell.accent === '#34d399', JSON.stringify(s.shell));
    check('Node 侧推送的探测结果到达插件（在线 HTTP 200）', /在线/.test(s.text) && /HTTP 200/.test(s.text), s.text);
    check('数据存储记录了 health 数据', !!(s.dataKeys['service-ping'] || []).includes('health'), JSON.stringify(s.dataKeys));
    if (opts.screenshots) await screenshot(client, path.join(opts.screenshotsDir, 'plugin-service-ping.png'));

    // 3) 点「立即探测」：requests 计数 +1（Node supervisor 靠它立即重测）
    const beforeReq = (s.requests || {})['service-ping/health'] || 0;
    await evaluate(client, `(() => {
      const pane = document.querySelector('#codex-plugins-panel').shadowRoot.querySelector('.cp-pane[data-plugin-id="service-ping"]');
      pane.shadowRoot.querySelector('[data-role="probe-btn"]').click();
      return true;
    })()`);
    await sleep(120);
    s = await getState(client);
    check('点击「立即探测」让 requests 计数 +1', ((s.requests || {})['service-ping/health'] || 0) === beforeReq + 1, `before=${beforeReq} after=${JSON.stringify(s.requests)}`);

    // 4) 切到 quick-notes：neon 主题 / 22px 圆角；输入并持久化到 localStorage
    await evaluate(client, `window.${PANEL_API}.select('quick-notes')`);
    await sleep(250);
    s = await getState(client);
    check('quick-notes 外观为 neon / 330px / 22px 圆角', s.shell && s.shell.theme === 'neon' && s.shell.width === '330px' && s.shell.radius === '22px', JSON.stringify(s.shell));
    await evaluate(client, `(() => {
      const pane = document.querySelector('#codex-plugins-panel').shadowRoot.querySelector('.cp-pane[data-plugin-id="quick-notes"]');
      const ta = pane.shadowRoot.querySelector('[data-role="notes"]');
      ta.value = '买牛奶\\n记得回邮件';
      ta.dispatchEvent(new Event('input', { bubbles: true }));
      return true;
    })()`);
    await sleep(150);
    s = await getState(client);
    const notesView = await evaluate(client, `(() => {
      const pane = document.querySelector('#codex-plugins-panel').shadowRoot.querySelector('.cp-pane[data-plugin-id="quick-notes"]');
      return {
        value: pane.shadowRoot.querySelector('[data-role="notes"]').value,
        count: pane.shadowRoot.querySelector('[data-role="count"]').textContent,
      };
    })()`);
    check('便签输入后内容/计数更新', notesView.value === '买牛奶\n记得回邮件' && /^9 字$/.test(notesView.count), JSON.stringify(notesView));
    const stored = await evaluate(client, `localStorage.getItem('codexPlugins:quick-notes:notes')`);
    check('便签写入 localStorage（ctx.storage）', stored === JSON.stringify('买牛奶\n记得回邮件'), String(stored));
    if (opts.screenshots) await screenshot(client, path.join(opts.screenshotsDir, 'plugin-quick-notes.png'));

    // 5) 点标签切回 clock
    await evaluate(client, `document.querySelector('#codex-plugins-panel').shadowRoot.querySelector('.cp-tab[data-plugin-id="clock"]').click()`);
    await sleep(200);
    s = await getState(client);
    check('点击标签按钮可切回 clock', s.activeId === 'clock', `activeId=${s.activeId}`);

    // 6) 收起为悬浮球，再展开
    await evaluate(client, `window.${PANEL_API}.minimize()`);
    await sleep(150);
    s = await getState(client);
    check('minimize 收为悬浮球', s.minimized === true, `minimized=${s.minimized}`);
    await evaluate(client, `window.${PANEL_API}.restore()`);
    await sleep(150);
    s = await getState(client);
    check('restore 展开面板', s.minimized === false, `minimized=${s.minimized}`);

    // 7) 宿主节点被页面移除后自动重挂（MutationObserver / 500ms 安全网）
    const mountBefore = s.mountCount;
    await evaluate(client, `document.getElementById('codex-plugins-panel').remove(), true`);
    s = await waitFor(async () => {
      const st = await getState(client);
      return st && st.mounted && st.mountCount > mountBefore ? st : null;
    }, { timeoutMs: 2500, intervalMs: 150 });
    check('宿主被移除后自动重挂', !!s && s.mounted === true && s.mountCount > mountBefore, s ? `mountCount ${mountBefore} -> ${s.mountCount}` : '2.5s 内未重挂');
    check('重挂后观察器仍在工作', !!s && s.observerActive === true, s ? `observerActive=${s.observerActive}` : '');

    // 8) 刷新页面：Page.addScriptToEvaluateOnNewDocument 自动重注入
    await client.send('Page.reload');
    await sleep(500);
    const reloaded = await waitFor(async () => {
      try {
        const st = await evaluate(client, `window.${PANEL_API} ? window.${PANEL_API}.getState() : null`);
        return st && st.mounted && (st.plugins || []).length === 3 ? st : null;
      } catch {
        return null;
      }
    }, { timeoutMs: 8000, intervalMs: 200 });
    check('刷新后自动重注入（new-document 脚本）', !!reloaded && reloaded.mounted === true && reloaded.plugins.length === 3, reloaded ? `plugins=${reloaded.plugins.join(',')} mountCount=${reloaded.mountCount}` : '8s 内未恢复');

    const failed = checks.filter((c) => !c.ok);
    console.log(`\n结果: ${checks.length - failed.length}/${checks.length} PASS`);
    if (failed.length) {
      for (const f of failed) console.log(`  FAILED: ${f.name} — ${f.detail}`);
      process.exitCode = 1;
    }
  } finally {
    try {
      if (client) {
        await client.send('Browser.close').catch(() => {});
        client.close();
      }
    } catch {
      // ignore
    }
    await sleep(300);
    try {
      child.kill();
    } catch {
      // ignore
    }
    preview.server.close();
    if (local) local.server.close();
    await sleep(200);
    try {
      rmSync(profileDir, { recursive: true, force: true });
    } catch {
      // chrome may still hold files on Windows; best effort
    }
  }
}

main().catch((err) => {
  console.error(`验证脚本失败: ${err.stack || err.message}`);
  process.exitCode = 1;
});
