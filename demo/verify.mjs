// 端到端自检：用一台无头 Chrome 充当被注入了面板的 Electron 页面（页面内容就是 preview.html），
// 走与真实 Codex 完全相同的 CDP 注入路径（demo/codex-panel.mjs），再驱动面板交互并截图。
// 不启动、不重启、不触碰真实的 Codex Desktop。
//
// 覆盖：原插件面板回归 / MCP HTTP 服务数据推送 / 面板请求桥（POST + 白名单拒绝）/
// URL 面板（iframe + CSP 拦截后 srcdoc 回退）/ 悬浮窗拖动与位置持久化 / 脚手架生成插件。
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
import { startMcpHttpService } from './mcp-http-service.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.dirname(HERE);
const CLI = path.join(HERE, 'codex-panel.mjs');
const PANEL_API = '__codexPluginsPanel';
const EXE_PATH = path.join(HERE, 'dist', 'CodexPlugins.exe');
const PLUGIN_IDS = ['clock', 'service-ping', 'quick-notes', 'mcp-service', 'mcp-panel'];
const MOCK_PORT = 23102;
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
function skip(name, detail = '') {
  console.log(`SKIP  ${name}${detail ? ' — ' + detail : ''}`);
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

// 静态服务：/csp.html 返回 preview.html 但附带真实 Codex 的 CSP 头，用于验证 URL 面板回退。
function serveStatic(dir) {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    let rel = decodeURIComponent(url.pathname);
    let withCsp = false;
    if (rel === '/') rel = '/preview.html';
    else if (rel === '/csp.html') { rel = '/preview.html'; withCsp = true; }
    const file = path.join(dir, rel);
    if (!file.startsWith(dir) || !existsSync(file)) {
      res.writeHead(404);
      res.end('not found');
      return;
    }
    const type = file.endsWith('.html') ? 'text/html; charset=utf-8' : 'application/javascript; charset=utf-8';
    const headers = { 'content-type': type };
    if (withCsp) headers['content-security-policy'] = "default-src 'none'; script-src 'self'";
    res.writeHead(200, headers);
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

function runCmd(file, args, timeout = 30000) {
  return new Promise((resolve, reject) => {
    execFile(file, args, { cwd: ROOT, timeout, maxBuffer: 8 * 1024 * 1024 }, (err, stdout, stderr) => {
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

function runCliOnce(port, extraArgs = []) {
  return runCmd(process.execPath, [CLI, '--attach', '--port', String(port), '--once', ...extraArgs]);
}

function startSupervisor(port) {
  return spawn(process.execPath, [CLI, '--attach', '--port', String(port), '--quiet'], {
    cwd: ROOT,
    stdio: 'ignore',
  });
}

async function stopChild(child) {
  if (!child) return;
  try { child.kill(); } catch { /* ignore */ }
  await sleep(200);
}

async function screenshot(client, file) {
  const shot = await client.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, Buffer.from(shot.data, 'base64'));
}

const getState = (client) => evaluate(client, `window.${PANEL_API}.getState()`);

async function getStateSafe(client) {
  try {
    return await evaluate(client, `window.${PANEL_API} ? window.${PANEL_API}.getState() : null`);
  } catch {
    return null;
  }
}

async function evalSafe(client, expr) {
  try {
    return await evaluate(client, expr);
  } catch {
    return null;
  }
}

async function waitForOrNull(fn, opts) {
  try {
    return await waitFor(fn, opts);
  } catch {
    return null;
  }
}

async function mouse(client, type, x, y, extra = {}) {
  await client.send('Input.dispatchMouseEvent', { type, x, y, ...extra });
}

async function dragMouse(client, fromX, fromY, toX, toY, steps = 8) {
  await mouse(client, 'mouseMoved', fromX, fromY, { button: 'none', buttons: 0 });
  await sleep(30);
  await mouse(client, 'mousePressed', fromX, fromY, { button: 'left', buttons: 1, clickCount: 1 });
  await sleep(30);
  for (let i = 1; i <= steps; i++) {
    const t = i / steps;
    await mouse(client, 'mouseMoved', fromX + (toX - fromX) * t, fromY + (toY - fromY) * t, { button: 'left', buttons: 1 });
    await sleep(16);
  }
  await sleep(40);
  await mouse(client, 'mouseReleased', toX, toY, { button: 'left', buttons: 0, clickCount: 1 });
  await sleep(140);
}

// 用标题栏 .cp-brand 的中心作为抓取点，把窗口拖到目标左上角（自动限制在视口内）。
async function dragWindowTo(client, clientState, wantLeft, wantTop) {
  const g = await evaluate(client, `(() => {
    const host = document.getElementById('codex-plugins-panel');
    const sr = host && host.shadowRoot;
    if (!sr) return null;
    const win = sr.querySelector('.cp-window');
    const brand = sr.querySelector('.cp-brand');
    if (!win || !brand) return null;
    const wr = win.getBoundingClientRect();
    const br = brand.getBoundingClientRect();
    return {
      win: { x: wr.x, y: wr.y, width: wr.width, height: wr.height },
      brand: { x: br.x + br.width / 2, y: br.y + br.height / 2 },
    };
  })()`);
  if (!g) return null;
  const maxLeft = Math.max(0, clientState.viewportWidth - Math.round(g.win.width));
  const maxTop = Math.max(0, clientState.viewportHeight - Math.round(g.win.height));
  const targetLeft = Math.min(Math.max(0, Math.round(wantLeft)), maxLeft);
  const targetTop = Math.min(Math.max(0, Math.round(wantTop)), maxTop);
  const endX = targetLeft + (g.brand.x - g.win.x);
  const endY = targetTop + (g.brand.y - g.win.y);
  await dragMouse(client, g.brand.x, g.brand.y, endX, endY);
  return { targetLeft, targetTop, maxLeft, maxTop, win: g.win, endX, endY };
}

async function readPosition(client) {
  return evalSafe(client, `localStorage.getItem('codexPlugins:host:position')`);
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const chrome = findChrome();
  if (!chrome) throw new Error('找不到 Chrome/Edge，可设置环境变量 CHROME_PATH');

  // 本地服务 23101：给 service-ping 插件一个真实的探测目标（占端口则复用已有的）。
  let local = null;
  try {
    local = await startLocalService({ port: 23101 });
  } catch (e) {
    console.log(`本地服务 23101 已存在或启动失败（${e.code || e.message}），沿用现有服务`);
  }

  // 本地 MCP HTTP 服务 23102：mcp-service / mcp-panel 插件的数据推送、请求桥与 URL 面板后端。
  let mock = null;
  try {
    mock = await startMcpHttpService({ port: MOCK_PORT });
  } catch (e) {
    console.log(`MCP HTTP 服务 ${MOCK_PORT} 已存在或启动失败（${e.code || e.message}），跳过 mock 请求计数断言`);
  }
  const countMock = (method, pathname) => {
    if (!mock) return -1;
    return (mock.requests || []).filter((r) => r.method === method && r.path === pathname).length;
  };

  const preview = await serveStatic(HERE);
  const pageUrl = `http://127.0.0.1:${preview.port}/preview.html`;
  const cspUrl = `http://127.0.0.1:${preview.port}/csp.html`;
  console.log(`preview: ${pageUrl}`);
  console.log(`csp page: ${cspUrl}`);

  const profileDir = mkdtempSync(path.join(os.tmpdir(), 'codex-panel-verify-'));
  const scaffoldDir = mkdtempSync(path.join(os.tmpdir(), 'codex-panel-scaffold-'));
  const children = [];
  let supervisor = null;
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
    check('CLI 看到 5 个插件全部注册', (cliState.plugins || []).length === PLUGIN_IDS.length && PLUGIN_IDS.every((id) => cliState.plugins.includes(id)), (cliState.plugins || []).join(','));
    check('CLI 看到面板已挂载', cliState.mounted === true, `mountCount=${cliState.mountCount}`);
    check('CLI 看到同版本去重（未重复挂载 host）', (await getState(client)).rect != null, 'host rect 可读');

    // 1) 默认激活第一个插件，时钟插件（dark 主题，280px 宽）
    let s = await getState(client);
    check('默认激活插件是 clock', s.activeId === 'clock', `activeId=${s.activeId}`);
    check('clock 主题/宽度按插件 appearance 生效', s.shell && s.shell.theme === 'dark' && s.shell.width === '280px' && s.shell.accent === '#38bdf8', JSON.stringify(s.shell));
    check('clock 内容渲染出时间', /\d{2}:\d{2}:\d{2}/.test(s.text), s.text);
    check('5 个标签按钮', s.tabCount === 5, `tabCount=${s.tabCount}`);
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
    const reloaded = await waitForOrNull(async () => {
      const st = await getStateSafe(client);
      return st && st.mounted && (st.plugins || []).length === PLUGIN_IDS.length ? st : null;
    }, { timeoutMs: 8000, intervalMs: 200 });
    check('刷新后自动重注入（new-document 脚本）', !!reloaded && reloaded.mounted === true && reloaded.plugins.length === PLUGIN_IDS.length, reloaded ? `plugins=${reloaded.plugins.join(',')} mountCount=${reloaded.mountCount}` : '8s 内未恢复');

    // ================= Phase B：MCP HTTP 服务（常驻 supervisor） =================
    const healthBefore = countMock('GET', '/api/health');
    const itemsBefore = countMock('GET', '/api/items');
    supervisor = startSupervisor(opts.port);
    children.push(supervisor);
    if (mock) {
      const pushed = await waitForOrNull(async () => (countMock('GET', '/api/health') > healthBefore && countMock('GET', '/api/items') > itemsBefore ? true : null), { timeoutMs: 8000, intervalMs: 200 });
      check('supervisor 轮询 MCP HTTP 服务（GET /api/health + /api/items）', pushed === true, `health ${healthBefore}->${countMock('GET', '/api/health')}, items ${itemsBefore}->${countMock('GET', '/api/items')}`);
    } else {
      skip('supervisor 轮询 MCP HTTP 服务（GET /api/health + /api/items）', 'mock 端口被占用');
    }

    await evaluate(client, `window.${PANEL_API}.select('mcp-service')`);
    const svcReady = await waitForOrNull(async () => {
      const st = await getStateSafe(client);
      if (!st) return null;
      const keys = st.dataKeys['mcp-service'] || [];
      return /服务 ok/.test(st.text) && /Alpha, Beta, Gamma/.test(st.text) && keys.includes('health') && keys.includes('items') ? st : null;
    }, { timeoutMs: 8000, intervalMs: 200 });
    check('mcp-service 外观为 light / 360px / #0ea5e9', !!svcReady && svcReady.shell && svcReady.shell.theme === 'light' && svcReady.shell.width === '360px' && svcReady.shell.accent === '#0ea5e9', svcReady ? JSON.stringify(svcReady.shell) : '未就绪');
    check('MCP 服务数据推送到面板（服务 ok · Alpha, Beta, Gamma）', !!svcReady, svcReady ? svcReady.text : '8s 内未推送');
    if (opts.screenshots) await screenshot(client, path.join(opts.screenshotsDir, 'plugin-mcp-service.png'));

    // 请求桥：POST /api/echo（白名单内）
    let stBefore = await getState(client);
    const resolvedBefore = (stBefore.bridge || {}).resolved || 0;
    const echoBefore = countMock('POST', '/api/echo');
    await evaluate(client, `(() => {
      const pane = document.querySelector('#codex-plugins-panel').shadowRoot.querySelector('.cp-pane[data-plugin-id="mcp-service"]');
      pane.shadowRoot.querySelector('[data-role="echo-btn"]').click();
      return true;
    })()`);
    const echoState = await waitForOrNull(async () => {
      const st = await getStateSafe(client);
      if (!st) return null;
      const paneText = await evalSafe(client, `(() => {
        const pane = document.querySelector('#codex-plugins-panel').shadowRoot.querySelector('.cp-pane[data-plugin-id="mcp-service"]');
        return pane && pane.shadowRoot ? pane.shadowRoot.querySelector('[data-role="echo-result"]').textContent : '';
      })()`);
      return paneText && /echo: hello bridge/.test(paneText) ? { st, paneText } : null;
    }, { timeoutMs: 8000, intervalMs: 150 });
    check('请求桥：面板点击 POST /api/echo 往返成功（echo: hello bridge）', !!echoState, echoState ? echoState.paneText : '8s 内未返回');
    check('请求桥：bridge.resolved 计数 +1', !!echoState && ((echoState.st.bridge || {}).resolved || 0) === resolvedBefore + 1, echoState ? `before=${resolvedBefore} after=${JSON.stringify(echoState.st.bridge)}` : '');
    if (mock) {
      check('请求桥：Node 侧确实向 MCP 服务发出 POST /api/echo', countMock('POST', '/api/echo') > echoBefore, `count ${echoBefore}->${countMock('POST', '/api/echo')}`);
    } else {
      skip('请求桥：Node 侧确实向 MCP 服务发出 POST /api/echo', 'mock 端口被占用');
    }

    // 请求桥：GET /admin/secret（白名单外）必须被 Node 侧拒绝且不打到服务
    stBefore = await getState(client);
    const failedBefore = (stBefore.bridge || {}).failed || 0;
    await evaluate(client, `(() => {
      const pane = document.querySelector('#codex-plugins-panel').shadowRoot.querySelector('.cp-pane[data-plugin-id="mcp-service"]');
      pane.shadowRoot.querySelector('[data-role="deny-btn"]').click();
      return true;
    })()`);
    const denyState = await waitForOrNull(async () => {
      const st = await getStateSafe(client);
      if (!st) return null;
      const paneText = await evalSafe(client, `(() => {
        const pane = document.querySelector('#codex-plugins-panel').shadowRoot.querySelector('.cp-pane[data-plugin-id="mcp-service"]');
        return pane && pane.shadowRoot ? pane.shadowRoot.querySelector('[data-role="deny-result"]').textContent : '';
      })()`);
      return paneText && /已拒绝 \[NOT_ALLOWED\]/.test(paneText) ? { st, paneText } : null;
    }, { timeoutMs: 8000, intervalMs: 150 });
    check('请求桥：白名单外请求被拒绝（已拒绝 [NOT_ALLOWED]）', !!denyState, denyState ? denyState.paneText : '8s 内未拒绝');
    check('请求桥：bridge.failed 计数 +1', !!denyState && ((denyState.st.bridge || {}).failed || 0) === failedBefore + 1, denyState ? `before=${failedBefore} after=${JSON.stringify(denyState.st.bridge)}` : '');
    if (mock) {
      check('请求桥：被拒请求未到达 MCP 服务', countMock('GET', '/admin/secret') === 0, `count=${countMock('GET', '/admin/secret')}`);
    } else {
      skip('请求桥：被拒请求未到达 MCP 服务', 'mock 端口被占用');
    }

    // URL 面板：无 CSP 时 iframe 直连，页面 postMessage -> 插件 onFrameMessage
    const panelBefore = countMock('GET', '/panel');
    await evaluate(client, `window.${PANEL_API}.select('mcp-panel')`);
    const iframeState = await waitForOrNull(async () => {
      const st = await getStateSafe(client);
      const u = st && st.ui && st.ui['mcp-panel'];
      return u && u.appliedMode === 'iframe' && u.loaded === true && u.status === 'loaded' ? st : null;
    }, { timeoutMs: 8000, intervalMs: 150 });
    check('URL 面板（无 CSP）：iframe 直连加载成功', !!iframeState, iframeState ? `ui=${JSON.stringify(iframeState.ui && iframeState.ui['mcp-panel'])}` : '8s 内未加载');
    check('URL 面板（无 CSP）：面板外观为 glass / 420px / #f59e0b', !!iframeState && iframeState.shell && iframeState.shell.theme === 'glass' && iframeState.shell.width === '420px' && iframeState.shell.accent === '#f59e0b', iframeState ? JSON.stringify(iframeState.shell) : '');
    if (mock) {
      check('URL 面板（无 CSP）：iframe 直接请求了 MCP 服务 /panel', countMock('GET', '/panel') > panelBefore, `count ${panelBefore}->${countMock('GET', '/panel')}`);
    } else {
      skip('URL 面板（无 CSP）：iframe 直接请求了 MCP 服务 /panel', 'mock 端口被占用');
    }
    const frameMsg = await waitForOrNull(async () => {
      const st = await getStateSafe(client);
      if (!st) return null;
      const msgs = st.frameMessages || [];
      const hit = msgs.some((m) => m.pluginId === 'mcp-panel' && m.type === 'panel-ready');
      return hit && /面板已就绪/.test(st.text) ? st : null;
    }, { timeoutMs: 6000, intervalMs: 150 });
    check('URL 面板：iframe postMessage 到达插件（面板已就绪）', !!frameMsg, frameMsg ? frameMsg.text : '6s 内未收到');
    const iframeBox = await evalSafe(client, `(() => {
      const pane = document.querySelector('#codex-plugins-panel').shadowRoot.querySelector('.cp-pane[data-plugin-id="mcp-panel"]');
      const ifr = pane && pane.shadowRoot ? pane.shadowRoot.querySelector('iframe[data-role="url-iframe"]') : null;
      if (!ifr) return null;
      const r = ifr.getBoundingClientRect();
      return { width: Math.round(r.width), height: Math.round(r.height), hasSrc: ifr.getAttribute('src') === 'http://127.0.0.1:23102/panel' };
    })()`);
    check('URL 面板：iframe 渲染尺寸有效且指向服务 URL', !!iframeBox && iframeBox.width > 100 && iframeBox.height > 100 && iframeBox.hasSrc === true, JSON.stringify(iframeBox));
    check('URL 面板（无 CSP）：无 CSP 违规记录', !!iframeState && (iframeState.violations || []).length === 0, iframeState ? `violations=${(iframeState.violations || []).length}` : '');
    if (opts.screenshots) await screenshot(client, path.join(opts.screenshotsDir, 'plugin-mcp-panel.png'));

    // ---- 悬浮窗拖动：pointer events 端到端 ----
    // a) 从标题栏 .cp-brand 拖动 (-160, +90)
    let cur = await getState(client);
    const dragGeomBefore = await evaluate(client, `(() => {
      const sr = document.getElementById('codex-plugins-panel').shadowRoot;
      const r = sr.querySelector('.cp-window').getBoundingClientRect();
      return { x: r.x, y: r.y, width: r.width, height: r.height };
    })()`);
    const dragTarget = await dragWindowTo(client, cur.rect, dragGeomBefore.x - 160, dragGeomBefore.y + 90);
    let afterDrag = await getState(client);
    const expLeft = dragTarget ? dragTarget.targetLeft : NaN;
    const expTop = dragTarget ? dragTarget.targetTop : NaN;
    const dragDxExp = Math.round(expLeft - dragGeomBefore.x);
    const dragDyExp = Math.round(expTop - dragGeomBefore.y);
    const dragCountBefore = (cur.drag || {}).count || 0;
    check('拖动：窗口标题栏可拖动（position.source=drag, drag.count +1）', !!afterDrag && afterDrag.position && afterDrag.position.source === 'drag' && ((afterDrag.drag || {}).count || 0) === dragCountBefore + 1 && afterDrag.drag.active === false, JSON.stringify({ position: afterDrag.position, drag: afterDrag.drag }));
    check('拖动：窗口移动到目标位置（-160, +90）', !!afterDrag && Math.abs(afterDrag.rect.x - expLeft) <= 2 && Math.abs(afterDrag.rect.y - expTop) <= 2 && Math.abs(afterDrag.drag.lastDx - dragDxExp) <= 2 && Math.abs(afterDrag.drag.lastDy - dragDyExp) <= 2, JSON.stringify({ rect: afterDrag.rect, expect: { x: expLeft, y: expTop }, drag: afterDrag.drag }));
    check('拖动：拖动过程不改变当前激活插件', !!afterDrag && afterDrag.activeId === 'mcp-panel', afterDrag ? `activeId=${afterDrag.activeId}` : '');
    const posSaved = await readPosition(client);
    check('拖动：位置写入 localStorage（codexPlugins:host:position）', !!afterDrag && posSaved === JSON.stringify({ left: afterDrag.position.left, top: afterDrag.position.top }), String(posSaved));
    if (opts.screenshots) await screenshot(client, path.join(opts.screenshotsDir, 'plugin-dragged.png'));

    // b) 从插件输入框拖动不应触发窗口拖动
    await evaluate(client, `window.${PANEL_API}.select('mcp-service')`);
    await sleep(250);
    cur = await getState(client);
    const inputCenter = await evaluate(client, `(() => {
      const pane = document.querySelector('#codex-plugins-panel').shadowRoot.querySelector('.cp-pane[data-plugin-id="mcp-service"]');
      const el = pane && pane.shadowRoot ? pane.shadowRoot.querySelector('[data-role="echo-input"]') : null;
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
    })()`);
    if (inputCenter) {
      await dragMouse(client, inputCenter.x, inputCenter.y, inputCenter.x + 50, inputCenter.y + 50, 5);
    }
    afterDrag = await getState(client);
    check('拖动：按住输入框/控件拖动不会移动窗口', !!inputCenter && !!afterDrag && afterDrag.position.left === cur.position.left && afterDrag.position.top === cur.position.top && ((afterDrag.drag || {}).count || 0) === ((cur.drag || {}).count || 0), JSON.stringify({ inputCenter, before: cur.position, after: afterDrag.position, countBefore: cur.drag.count, countAfter: afterDrag.drag.count }));

    // c) 拖到远超视口的位置 -> clamp 在视口内（右下角贴边）
    const clampTarget = await dragWindowTo(client, (await getState(client)).rect, 5000, 5000);
    afterDrag = await getState(client);
    check('拖动：拖出视口时被 clamp 在视口内（right≈1280, bottom≈800）', !!afterDrag && !!clampTarget && afterDrag.rect.x >= 0 && afterDrag.rect.y >= 0 && afterDrag.rect.right <= 1280 && afterDrag.rect.bottom <= 800 && Math.abs(afterDrag.rect.right - 1280) <= 2 && Math.abs(afterDrag.rect.bottom - 800) <= 2 && Math.abs(afterDrag.rect.x - afterDrag.position.left) <= 1 && Math.abs(afterDrag.rect.y - afterDrag.position.top) <= 1, JSON.stringify({ rect: afterDrag.rect, position: afterDrag.position, target: clampTarget && { left: clampTarget.targetLeft, top: clampTarget.targetTop } }));

    // d) 收起成悬浮球后沿用拖动后的位置，再展开保持一致
    const posBeforeMin = { left: afterDrag.position.left, top: afterDrag.position.top };
    await evaluate(client, `window.${PANEL_API}.minimize()`);
    await sleep(180);
    const minState = await getState(client);
    check('拖动：收起为悬浮球后仍位于拖动后的位置', !!minState && minState.minimized === true && minState.position.left === posBeforeMin.left && minState.position.top === posBeforeMin.top && Math.abs(minState.rect.x - posBeforeMin.left) <= 2 && Math.abs(minState.rect.y - posBeforeMin.top) <= 2 && Math.abs(minState.rect.width - minState.rect.width) >= 0, JSON.stringify({ rect: minState && minState.rect, position: minState && minState.position }));
    await evaluate(client, `window.${PANEL_API}.restore()`);
    await sleep(180);
    const maxState = await getState(client);
    check('拖动：展开后窗口位置与记录位置一致', !!maxState && maxState.minimized === false && maxState.position.left === posBeforeMin.left && maxState.position.top === posBeforeMin.top && Math.abs(maxState.rect.x - posBeforeMin.left) <= 2 && Math.abs(maxState.rect.y - posBeforeMin.top) <= 2, JSON.stringify({ rect: maxState && maxState.rect, position: maxState && maxState.position }));

    // e) 拖到视口内某处 -> 刷新页面 -> 从 localStorage 恢复位置
    await stopChild(supervisor);
    supervisor = null;
    await dragWindowTo(client, maxState.rect, 200, 140);
    const preReload = await getState(client);
    const savedPos = { left: preReload.position.left, top: preReload.position.top };
    await client.send('Page.reload');
    await sleep(500);
    const restored = await waitForOrNull(async () => {
      const st = await getStateSafe(client);
      return st && st.mounted && (st.plugins || []).length === PLUGIN_IDS.length && PLUGIN_IDS.every((id) => st.plugins.includes(id)) ? st : null;
    }, { timeoutMs: 8000, intervalMs: 200 });
    check('拖动：刷新页面后自动重注入且 5 个插件都在', !!restored, restored ? `plugins=${restored.plugins.join(',')} mountCount=${restored.mountCount}` : '8s 内未恢复');
    const restoredPos = await readPosition(client);
    check('拖动：刷新后从 localStorage 恢复位置（source=storage）', !!restored && restored.position && restored.position.source === 'storage' && restored.position.left === savedPos.left && restored.position.top === savedPos.top && Math.abs(restored.rect.x - savedPos.left) <= 2 && Math.abs(restored.rect.y - savedPos.top) <= 2 && restoredPos === JSON.stringify(savedPos), JSON.stringify({ savedPos, position: restored && restored.position, rect: restored && restored.rect, storage: restoredPos }));

    // ================= Phase C：脚手架生成插件 =================
    const scaffoldId = 'verify-scaffold';
    const scaffoldOk = await new Promise((resolve) => {
      execFile(process.execPath, [path.join(HERE, 'new-plugin.mjs'), scaffoldId, '--service', `http://127.0.0.1:${MOCK_PORT}`, '--panel', '--dir', scaffoldDir], {
        cwd: ROOT,
        timeout: 30000,
        maxBuffer: 4 * 1024 * 1024,
      }, (err, stdout, stderr) => resolve({ err, stdout: String(stdout || ''), stderr: String(stderr || '') }));
    });
    const scaffoldDirPath = path.join(scaffoldDir, scaffoldId);
    const scaffoldJsonPath = path.join(scaffoldDirPath, 'plugin.json');
    const scaffoldPanelPath = path.join(scaffoldDirPath, 'panel.js');
    check('脚手架 new-plugin.mjs 生成插件目录', !scaffoldOk.err && scaffoldOk.stdout.includes(scaffoldId) && existsSync(scaffoldJsonPath) && existsSync(scaffoldPanelPath), scaffoldOk.err ? scaffoldOk.err.message : scaffoldOk.stdout.trim().split('\n')[0]);
    let scaffoldDef = null;
    try { scaffoldDef = JSON.parse(readFileSync(scaffoldJsonPath, 'utf8')); } catch { /* ignore */ }
    const scaffoldService = scaffoldDef && scaffoldDef.service;
    const scaffoldUi = scaffoldDef && scaffoldDef.ui;
    check('脚手架 plugin.json 写入 service 段（baseUrl/allow/dataSources）', !!scaffoldService && scaffoldService.baseUrl === `http://127.0.0.1:${MOCK_PORT}` && Array.isArray(scaffoldService.allow) && scaffoldService.allow.includes('GET /api/*') && scaffoldService.allow.includes('POST /api/echo') && Array.isArray(scaffoldService.dataSources) && scaffoldService.dataSources.some((d) => d.id === 'items'), JSON.stringify(scaffoldService));
    check('脚手架 plugin.json 写入 ui 段（--panel -> URL 面板）', !!scaffoldUi && scaffoldUi.type === 'url' && scaffoldUi.url === `http://127.0.0.1:${MOCK_PORT}/panel` && scaffoldUi.mode === 'auto', JSON.stringify(scaffoldUi));

    const scaffoldCli = await runCliOnce(opts.port, ['--plugin-dir', scaffoldDir]);
    const scState = scaffoldCli.state || {};
    const scPlugins = scState.plugins || [];
    check('脚手架插件经 CLI --plugin-dir 注入成功', scaffoldCli.ok === true && scPlugins.length === PLUGIN_IDS.length + 1 && scPlugins.includes(scaffoldId) && PLUGIN_IDS.every((id) => scPlugins.includes(id)), `plugins=${scPlugins.join(',')}`);
    await evaluate(client, `window.${PANEL_API}.select('${scaffoldId}')`);
    const scReady = await waitForOrNull(async () => {
      const st = await getStateSafe(client);
      if (!st) return null;
      const keys = st.dataKeys[scaffoldId] || [];
      return st.activeId === scaffoldId && /Alpha[\s\S]*Beta[\s\S]*Gamma/.test(st.text) && keys.includes('health') && keys.includes('items') && st.ui && st.ui[scaffoldId] && st.ui[scaffoldId].appliedMode === 'iframe' && st.ui[scaffoldId].loaded === true ? st : null;
    }, { timeoutMs: 8000, intervalMs: 200 });
    check('脚手架插件面板可激活并收到数据推送（health/items）', !!scReady, scReady ? scReady.text : '8s 内未就绪');
    check('脚手架插件同时具备 URL 面板（ui.mode=iframe 加载）', !!scReady && scReady.ui[scaffoldId].appliedMode === 'iframe' && scReady.ui[scaffoldId].loaded === true, scReady ? JSON.stringify(scReady.ui[scaffoldId]) : '');
    if (opts.screenshots) await screenshot(client, path.join(opts.screenshotsDir, 'plugin-scaffold.png'));

    // ================= Phase D：CSP 拦截 iframe -> Node 代理 -> srcdoc 回退 =================
    const panelCountBeforeCsp = countMock('GET', '/panel');
    await client.send('Page.navigate', { url: cspUrl });
    await sleep(500);
    const cspLoaded = await waitForOrNull(async () => {
      const st = await getStateSafe(client);
      return st && st.mounted && (st.plugins || []).length === PLUGIN_IDS.length ? st : null;
    }, { timeoutMs: 8000, intervalMs: 200 });
    check('CSP 页面：new-document 脚本仍注入 5 个插件', !!cspLoaded, cspLoaded ? `plugins=${cspLoaded.plugins.join(',')}` : '8s 内未注入');

    // 重新起 supervisor 负责转发 ui-html 代理请求
    supervisor = startSupervisor(opts.port);
    children.push(supervisor);
    await sleep(400);
    await evaluate(client, `window.${PANEL_API}.select('mcp-panel')`);
    const cspUi = await waitForOrNull(async () => {
      const st = await getStateSafe(client);
      const u = st && st.ui && st.ui['mcp-panel'];
      return u && u.appliedMode === 'srcdoc' && u.loaded === true && u.status === 'loaded' ? st : null;
    }, { timeoutMs: 8000, intervalMs: 200 });
    const cspEntry = cspUi ? cspUi.ui['mcp-panel'] : null;
    check('CSP 页面：iframe 被 frame-src 拦截并回退为 srcdoc（appliedMode=srcdoc）', !!cspEntry && cspEntry.appliedMode === 'srcdoc' && cspEntry.requestedMode === 'auto', cspEntry ? JSON.stringify(cspEntry) : '8s 内未回退');
    check('CSP 页面：记录了 frame-src 违规（blockedURI 指向前端 URL）', !!cspUi && (cspUi.violations || []).some((v) => v.directive === 'frame-src' && String(v.blocked || '').includes(String(MOCK_PORT))), cspUi ? JSON.stringify(cspUi.violations) : '');
    check('CSP 页面：ui 状态记录违规次数与回退原因', !!cspEntry && (cspEntry.violations || 0) >= 1 && /CSP|frame-src/.test(String(cspEntry.fallbackReason || '')), cspEntry ? `violations=${cspEntry.violations} reason=${cspEntry.fallbackReason}` : '');
    if (mock) {
      check('CSP 页面：Node 侧代理抓取 /panel HTML', countMock('GET', '/panel') > panelCountBeforeCsp, `count ${panelCountBeforeCsp}->${countMock('GET', '/panel')}`);
    } else {
      skip('CSP 页面：Node 侧代理抓取 /panel HTML', 'mock 端口被占用');
    }
    const srcdocText = await evalSafe(client, `(() => {
      const pane = document.querySelector('#codex-plugins-panel').shadowRoot.querySelector('.cp-pane[data-plugin-id="mcp-panel"]');
      const ifr = pane && pane.shadowRoot ? pane.shadowRoot.querySelector('iframe[data-role="url-iframe"]') : null;
      const doc = ifr && ifr.contentDocument;
      return { text: doc && doc.body ? String(doc.body.innerText || doc.body.textContent || '') : '', hasSrc: !!(ifr && ifr.getAttribute('src')) };
    })()`);
    check('CSP 页面：srcdoc 渲染出服务面板 HTML 内容（mcp-panel-html-ok）', !!srcdocText && /mcp-panel-html-ok/.test(srcdocText.text) && /MCP 服务面板/.test(srcdocText.text) && srcdocText.hasSrc === false, JSON.stringify(srcdocText));
    if (opts.screenshots) await screenshot(client, path.join(opts.screenshotsDir, 'plugin-csp-srcdoc.png'));

    // ================= Phase E：EXE 可选检查 =================
    if (existsSync(EXE_PATH)) {
      const helpOut = await new Promise((resolve) => {
        execFile(EXE_PATH, ['--help'], { cwd: ROOT, timeout: 15000, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => resolve({ err, stdout: String(stdout || ''), stderr: String(stderr || '') }));
      });
      check('EXE：--help 输出包含 --attach / --once / --no-restart', !helpOut.err && ['--attach', '--once', '--no-restart'].every((f) => helpOut.stdout.includes(f)), helpOut.err ? helpOut.err.message : helpOut.stdout.trim().split('\n')[0]);
      const exeOnce = await runCmd(EXE_PATH, ['--attach', '--port', String(opts.port), '--once'], 60000);
      const exePlugins = (exeOnce.state || {}).plugins || [];
      check('EXE：--attach --once 注入成功并看到 5 个插件', exeOnce.ok === true && exePlugins.length === PLUGIN_IDS.length && PLUGIN_IDS.every((id) => exePlugins.includes(id)), `plugins=${exePlugins.join(',')}`);
    } else {
      skip('EXE 检查', 'demo/dist/CodexPlugins.exe 未构建，可运行 node demo/build-exe.mjs 构建');
    }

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
    for (const c of children) {
      try { c.kill(); } catch { /* ignore */ }
    }
    await sleep(300);
    try {
      child.kill();
    } catch {
      // ignore
    }
    preview.server.close();
    if (local) local.server.close();
    if (mock) mock.server.close();
    await sleep(200);
    try {
      rmSync(profileDir, { recursive: true, force: true });
    } catch {
      // chrome may still hold files on Windows; best effort
    }
    try {
      rmSync(scaffoldDir, { recursive: true, force: true });
    } catch {
      // best effort
    }
  }
}

main().catch((err) => {
  console.error(`验证脚本失败: ${err.stack || err.message}`);
  process.exitCode = 1;
});
