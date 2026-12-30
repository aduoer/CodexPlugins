// Mock local MCP HTTP service for the CodexPlugins panel demo.
//   启动: node demo/mcp-http-service.mjs [--port 23102]
//   GET  /api/health  -> {status, service, version, timestamp}
//   GET  /api/items   -> {items: ['Alpha','Beta','Gamma'], count, source}
//   POST /api/echo    -> {echo: body.msg, receivedAt, ok: true}（坏 JSON 返回 400）
//   GET  /api/time    -> {now, iso}
//   GET  /panel       -> 供 ui.url 插件嵌入的 HTML 面板（内联脚本 postMessage panel-ready）
//
// 插件通过 plugin.json 的 service.baseUrl/healthPath/allow/dataSources 声明对接本服务，
// 面板通过 ctx.service.get/post（CDP 请求桥）和 ui.url 面板使用它。

import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DEFAULT_PORT = 23102;
const DEFAULT_HOST = '127.0.0.1';
const MAX_BODY_BYTES = 1024 * 1024;
const MAX_RECORDED_REQUESTS = 500;

const PANEL_HTML = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<title>MCP 服务面板</title>
<style>
  body { margin: 0; padding: 16px; font: 14px/1.6 system-ui, -apple-system, "Segoe UI", sans-serif; background: #0f172a; color: #e2e8f0; }
  h1 { margin: 0 0 8px; font-size: 16px; color: #fbbf24; }
  .marker { display: inline-block; padding: 2px 8px; border-radius: 999px; background: #1e293b; color: #4ade80; font: 12px ui-monospace, monospace; }
  .hint { color: #94a3b8; font-size: 12px; }
</style>
</head>
<body>
  <h1>MCP 服务面板</h1>
  <p class="marker" data-role="url-panel-marker">mcp-panel-html-ok</p>
  <p>这是由本地 MCP HTTP 服务提供的面板页面（<code>GET /panel</code>）。</p>
  <p class="hint">状态：<span id="status">等待内联脚本…</span></p>
  <script>
    document.getElementById('status').textContent = '内联脚本已运行';
    if (window.parent && window.parent !== window) {
      window.parent.postMessage({ __codexPluginFrame: true, pluginId: 'mcp-panel', type: 'panel-ready' }, '*');
    }
  </script>
</body>
</html>`;

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
  });
  res.end(body);
}

function sendHtml(res, status, html) {
  res.writeHead(status, {
    'content-type': 'text/html; charset=utf-8',
    'content-length': Buffer.byteLength(html),
    'cache-control': 'no-store',
  });
  res.end(html);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        reject(new Error('请求体过大'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

async function handleEcho(req, res) {
  let raw;
  try {
    raw = await readBody(req);
  } catch (err) {
    sendJson(res, 413, { ok: false, error: err.message });
    return;
  }
  let body;
  try {
    body = raw ? JSON.parse(raw) : {};
  } catch {
    sendJson(res, 400, { ok: false, error: 'invalid json' });
    return;
  }
  if (!body || typeof body !== 'object') body = {};
  sendJson(res, 200, {
    ok: true,
    echo: body.msg === undefined ? null : body.msg,
    receivedAt: new Date().toISOString(),
  });
}

async function route(req, res, pathname) {
  const method = req.method || 'GET';
  if (method === 'GET' && pathname === '/api/health') {
    sendJson(res, 200, {
      status: 'ok',
      service: 'codex-plugins-mcp-http',
      version: '0.1.0',
      timestamp: new Date().toISOString(),
    });
    return;
  }
  if (method === 'GET' && pathname === '/api/items') {
    sendJson(res, 200, {
      items: ['Alpha', 'Beta', 'Gamma'],
      count: 3,
      source: 'mcp-http-service',
    });
    return;
  }
  if (method === 'POST' && pathname === '/api/echo') {
    await handleEcho(req, res);
    return;
  }
  if (method === 'GET' && pathname === '/api/time') {
    const now = new Date();
    sendJson(res, 200, { now: now.getTime(), iso: now.toISOString() });
    return;
  }
  if (method === 'GET' && pathname === '/panel') {
    sendHtml(res, 200, PANEL_HTML);
    return;
  }
  sendJson(res, 404, { ok: false, error: 'not found', method, path: pathname });
}

export function startMcpHttpService({ port = DEFAULT_PORT, host = DEFAULT_HOST, log } = {}) {
  return new Promise((resolve, reject) => {
    const requests = [];
    const server = http.createServer((req, res) => {
      let url;
      try {
        url = new URL(req.url || '/', `http://${host}`);
      } catch {
        sendJson(res, 400, { ok: false, error: 'bad url' });
        return;
      }
      const method = req.method || 'GET';
      const pathname = url.pathname;
      requests.push({ method, path: pathname, at: new Date().toISOString() });
      if (requests.length > MAX_RECORDED_REQUESTS) requests.shift();
      if (log) log(`${method} ${pathname}`);
      route(req, res, pathname).catch((err) => {
        if (res.headersSent) {
          res.end();
          return;
        }
        sendJson(res, 500, { ok: false, error: err.message });
      });
    });
    const onError = (err) => reject(err);
    server.once('error', onError);
    server.listen(port, host, () => {
      server.removeListener('error', onError);
      const actualPort = server.address().port;
      resolve({ server, port: actualPort, url: `http://${host}:${actualPort}`, requests });
    });
  });
}

function parseCliArgs(argv) {
  const opts = { port: DEFAULT_PORT, host: DEFAULT_HOST };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = () => {
      const v = argv[++i];
      if (v === undefined) throw new Error(`参数 ${arg} 缺少值`);
      return v;
    };
    if (arg === '--port') {
      const n = Number(next());
      if (!Number.isInteger(n) || n < 1 || n > 65535) throw new Error('--port 需要 1..65535 的整数');
      opts.port = n;
    } else if (arg === '--host') {
      opts.host = next();
    } else if (arg === '-h' || arg === '--help') {
      console.log(`用法: node demo/mcp-http-service.mjs [--port ${DEFAULT_PORT}] [--host ${DEFAULT_HOST}]

路由:
  GET  /api/health   健康检查
  GET  /api/items    示例数据
  POST /api/echo     回显 {msg}
  GET  /api/time     当前时间
  GET  /panel        供 ui.url 插件嵌入的 HTML 面板`);
      process.exitCode = 0;
      return null;
    } else {
      throw new Error(`未知参数: ${arg}（用 --help 查看用法）`);
    }
  }
  return opts;
}

const isEntry = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isEntry) {
  let opts;
  try {
    opts = parseCliArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`参数错误: ${err.message}`);
    process.exitCode = 2;
  }
  if (opts) {
    startMcpHttpService({ port: opts.port, host: opts.host, log: (line) => console.log(`[mcp-http] ${line}`) })
      .then((svc) => {
        console.log(`MCP HTTP 示例服务已启动: ${svc.url}（GET /api/health, /api/items, POST /api/echo, /panel）`);
        const stop = () => svc.server.close(() => process.exit(0));
        process.on('SIGINT', stop);
        process.on('SIGTERM', stop);
      })
      .catch((err) => {
        console.error(`起服务失败: ${err.message}`);
        process.exitCode = 1;
      });
  }
}
