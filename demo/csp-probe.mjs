// 可复现的 CSP 实测：Codex webview 的 CSP 是 `default-src 'none'; script-src 'self'`
// （见 docs/feasibility.md），这里起一台无头 Chrome，用同样的 CSP 响应头加载一个页面，
// 实测 iframe / srcdoc / data: / blob: / shadow DOM <style> 在这个 CSP 下各自能否工作。
// 结论写进 demo/README.md 的「URL 面板与 CSP」一节。
//
// 用法: node demo/csp-probe.mjs   （独立跑；verify.mjs 里也有同样的检查）

import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { CdpClient } from '../spike/cdp-client.mjs';
import { evaluate, sleep, waitFor } from '../spike/cdp-utils.mjs';
import { startLocalService } from '../spike/local-service.mjs';

const CHROME_CANDIDATES = [
  process.env.CHROME_PATH,
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
].filter(Boolean);

const CODEX_CSP = "default-src 'none'; script-src 'self'";
const PORT = Number(process.argv[2] || 9345);

function findChrome() {
  return CHROME_CANDIDATES.find((p) => existsSync(p)) || null;
}

function servePage(csp) {
  const server = http.createServer((req, res) => {
    const headers = { 'content-type': 'text/html; charset=utf-8' };
    if (csp) headers['content-security-policy'] = csp;
    res.writeHead(200, headers);
    res.end('<!doctype html><html><body><div id="probe"></div></body></html>');
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port })));
}

async function waitForTarget(port, timeoutMs = 15000) {
  return waitFor(async () => {
    const res = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(1000) });
    const list = await res.json();
    return list.find((t) => t.type === 'page') || null;
  }, { timeoutMs, intervalMs: 250 });
}

const PAGE_EXPR = `(() => {
  const out = { violations: [], frames: {}, shadowStyle: null };
  window.__cspOut = out;
  document.addEventListener('securitypolicyviolation', (e) => {
    out.violations.push({ directive: e.effectiveDirective || e.violatedDirective, blocked: e.blockedURI });
  });
  window.__cspTest = (url) => new Promise((resolve) => {
    const f = document.createElement('iframe');
    f.dataset.test = 'src';
    f.src = url;
    f.style.cssText = 'width:200px;height:120px';
    document.getElementById('probe').appendChild(f);
    setTimeout(() => {
      let text = null, styleProbe = null;
      try { text = (f.contentDocument && f.contentDocument.body && f.contentDocument.body.textContent || '').slice(0, 80) || '(empty)'; } catch (e) { text = 'cross-origin/blocked: ' + e.name; }
      resolve({ text, vio: out.violations.slice() });
    }, 700);
  });
  window.__cspSrcdoc = (html, sandbox) => new Promise((resolve) => {
    const f = document.createElement('iframe');
    f.dataset.test = 'srcdoc';
    if (sandbox) f.setAttribute('sandbox', sandbox);
    f.srcdoc = html;
    document.getElementById('probe').appendChild(f);
    setTimeout(() => {
      let text = null, color = null, ran = null, err = null;
      try {
        const d = f.contentDocument;
        if (d) { text = d.body && d.body.textContent; color = d.getElementById('x') ? getComputedStyle(d.getElementById('x')).color : null; ran = d.body ? d.body.dataset.ran || null : null; }
        else err = 'contentDocument null';
      } catch (e) { err = e.name + ': ' + e.message; }
      resolve({ text, color, ran, err, vio: out.violations.slice() });
    }, 600);
  });
  window.__cspBlob = (html) => new Promise((resolve) => {
    const url = URL.createObjectURL(new Blob([html], { type: 'text/html' }));
    window.__cspTest(url).then((r) => resolve({ ...r, blobUrl: url }));
  });
  window.__cspShadowStyle = () => {
    const host = document.createElement('div');
    host.attachShadow({ mode: 'open' }).innerHTML = '<style>#s { color: rgb(1, 2, 3); }</style><div id="s">x</div>';
    document.body.appendChild(host);
    return getComputedStyle(host.shadowRoot.getElementById('s')).color;
  };
  return true;
})()`;

const SRCDOC_HTML = '<!doctype html><style>#x{color:rgb(1,2,3)}</style><p id="x">srcdoc-here</p><script>document.body.dataset.ran="1";document.body.dataset.tag="srcdoc-ran"</script>';

async function runCase(chrome, csp, svcUrl) {
  const page = await servePage(csp);
  const profileDir = mkdtempSync(path.join(os.tmpdir(), 'codex-csp-probe-'));
  const port = PORT + (csp ? 0 : 1);
  const child = spawn(chrome, [
    '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
    '--disable-extensions', `--user-data-dir=${profileDir}`, `--remote-debugging-port=${port}`,
    '--remote-allow-origins=*', '--window-size=1280,800', `http://127.0.0.1:${page.port}/`,
  ], { stdio: 'ignore' });
  let client = null;
  const out = { csp: csp || '(none)', results: {} };
  try {
    const target = await waitForTarget(port);
    client = await CdpClient.connect(target.webSocketDebuggerUrl);
    await client.send('Page.enable');
    await client.send('Runtime.enable');
    await sleep(300);
    await evaluate(client, PAGE_EXPR);
    out.results.iframeSrc = await evaluate(client, `window.__cspTest(${JSON.stringify(svcUrl + '/?probe=iframe')})`);
    out.results.srcdocPlain = await evaluate(client, `window.__cspSrcdoc(${JSON.stringify(SRCDOC_HTML)})`);
    out.results.srcdocSandboxScripts = await evaluate(client, `window.__cspSrcdoc(${JSON.stringify(SRCDOC_HTML)}, 'allow-scripts')`);
    out.results.dataUrl = await evaluate(client, `window.__cspTest('data:text/html,<p>data-hi</p>')`);
    out.results.blobUrl = await evaluate(client, `window.__cspBlob('<p>blob-hi</p>')`);
    out.results.shadowStyleColor = await evaluate(client, `window.__cspShadowStyle()`);
  } finally {
    try { if (client) { await client.send('Browser.close').catch(() => {}); client.close(); } } catch { /* ignore */ }
    await sleep(300);
    try { child.kill(); } catch { /* ignore */ }
    page.server.close();
    await sleep(150);
    try { rmSync(profileDir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
  return out;
}

async function main() {
  const chrome = findChrome();
  if (!chrome) throw new Error('找不到 Chrome/Edge，可设置 CHROME_PATH');
  let svc = null;
  try {
    svc = await startLocalService({ port: 23199 });
  } catch (e) {
    console.log(`本地服务 23199 启动失败: ${e.code || e.message}`);
  }
  const svcUrl = `http://127.0.0.1:${svc.port}`;
  const noCsp = await runCase(chrome, null, svcUrl);
  const codexCsp = await runCase(chrome, CODEX_CSP, svcUrl);
  if (svc) svc.server.close();
  console.log(JSON.stringify({ noCsp, codexCsp }, null, 2));
}

main().catch((err) => {
  console.error(err.stack || err.message);
  process.exitCode = 1;
});
