// Node-side runtime for HTTP/MCP-service-backed plugins.
// 1) fetchServiceDataSource: poll a plugin's HTTP service dataSource and build a
//    probe-shaped result (same shape as spike/probe.mjs) plus parsed `data`.
// 2) Request bridge: the page CSP forbids in-page fetch, so panel plugins call
//    ctx.service.* -> host queue -> drainRequests() here over CDP -> Node fetch
//    against the plugin's declared service.baseUrl (whitelisted by service.allow)
//    -> resolveRequest() writes the JSON result/error back to the panel.
// 3) URL panels: when CSP blocks iframe src, Node proxies the declared ui.url
//    HTML and the host renders it via iframe srcdoc.

import { evaluate } from '../spike/cdp-utils.mjs';

const PANEL_API = '__codexPluginsPanel';
const ALLOW_RE = /^(\*|[A-Za-z]+)\s+(\/\S*)$/;
const DEFAULT_FETCH_TIMEOUT_MS = 8000;
const MAX_TEXT_CHARS = 20000;

function safeJson(value) {
  return JSON.stringify(value).replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
}

function describeError(err) {
  if (err && (err.name === 'TimeoutError' || err.name === 'AbortError')) return '请求超时';
  const msg = err && err.message ? String(err.message) : String(err);
  return msg.split('\n')[0];
}

function parseBody(text) {
  if (typeof text !== 'string' || !text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

export async function fetchServiceDataSource(ds, { timeoutMs = DEFAULT_FETCH_TIMEOUT_MS } = {}) {
  const url = ds.url;
  const method = String(ds.method || 'GET').toUpperCase();
  const ms = Number.isFinite(ds.timeoutMs) && ds.timeoutMs > 0 ? ds.timeoutMs : timeoutMs;
  const checkedAt = new Date().toISOString();
  const started = Date.now();
  try {
    const res = await fetch(url, { method, signal: AbortSignal.timeout(ms) });
    const text = await res.text();
    const latencyMs = Date.now() - started;
    const contentType = res.headers.get('content-type') || '';
    const data = parseBody(text);
    const detail = data && typeof data === 'object' && data.service ? `service=${data.service}` : '';
    const result = {
      url,
      reachable: true,
      ok: res.ok,
      status: res.status,
      latencyMs,
      checkedAt,
      detail,
      contentType,
      data,
    };
    if (data === null) result.text = text.slice(0, MAX_TEXT_CHARS);
    return result;
  } catch (err) {
    return {
      url,
      reachable: false,
      ok: false,
      status: 0,
      latencyMs: Date.now() - started,
      checkedAt,
      error: describeError(err),
    };
  }
}

function patternToRegex(pattern) {
  const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
  return new RegExp(`^${escaped}$`);
}

export function matchAllow(rule, method, path) {
  if (typeof rule !== 'string') return false;
  const m = ALLOW_RE.exec(rule.trim());
  if (!m) return false;
  const ruleMethod = m[1].toUpperCase();
  if (ruleMethod !== '*' && ruleMethod !== String(method || 'GET').toUpperCase()) return false;
  const re = patternToRegex(m[2]);
  const target = String(path || '');
  if (re.test(target)) return true;
  const q = target.indexOf('?');
  return q >= 0 && re.test(target.slice(0, q));
}

function isAllowed(allow, method, path) {
  return (Array.isArray(allow) ? allow : []).some((rule) => matchAllow(rule, method, path));
}

function bridgeError(code, error) {
  return { ok: false, code, error };
}

function buildRequestInit(req, method, body) {
  const headers = Object.assign({}, req.headers && typeof req.headers === 'object' ? req.headers : {});
  let payload;
  if (body !== null && body !== undefined && method !== 'GET' && method !== 'HEAD') {
    if (typeof body === 'string') {
      payload = body;
    } else {
      payload = JSON.stringify(body);
      if (!Object.keys(headers).some((k) => k.toLowerCase() === 'content-type')) {
        headers['content-type'] = 'application/json';
      }
    }
  }
  return { method, headers, body: payload };
}

function readResponseHeaders(res) {
  const out = {};
  res.headers.forEach((value, key) => {
    out[key] = value;
  });
  return out;
}

async function fetchBridge(req, plugin, svc, log) {
  if (!svc) return bridgeError('NO_SERVICE', '插件未声明 service 配置（plugin.json 的 service 段）');
  const method = String(req.method || 'GET').toUpperCase();
  const path = req.path;
  if (typeof path !== 'string' || !path.startsWith('/') || path.startsWith('//')) {
    return bridgeError('BAD_PATH', `service 请求 path 必须以 / 开头: ${String(path)}`);
  }
  if (!isAllowed(svc.allow, method, path)) {
    return bridgeError('NOT_ALLOWED', `方法/路径不在 service.allow 白名单: ${method} ${path}`);
  }
  const url = svc.baseUrl + path;
  const ms = Number.isFinite(req.timeoutMs) ? Math.max(100, Math.min(req.timeoutMs, svc.timeoutMs)) : svc.timeoutMs;
  const init = buildRequestInit(req, method, req.body);
  try {
    const res = await fetch(url, Object.assign(init, { signal: AbortSignal.timeout(ms) }));
    const text = await res.text();
    const contentType = res.headers.get('content-type') || '';
    const data = parseBody(text);
    const response = {
      status: res.status,
      statusText: res.statusText,
      ok: res.ok,
      url,
      contentType,
      headers: readResponseHeaders(res),
      data,
      text: text.slice(0, MAX_TEXT_CHARS),
    };
    if (log) log(`桥接 ${plugin.id} ${method} ${path} -> HTTP ${res.status}`);
    return { ok: true, response };
  } catch (err) {
    const timeout = err && (err.name === 'TimeoutError' || err.name === 'AbortError');
    return bridgeError(timeout ? 'TIMEOUT' : 'FETCH_FAILED', describeError(err));
  }
}

async function fetchUiHtml(req, plugin, svc, log) {
  const ui = plugin.ui;
  if (!ui || ui.type !== 'url') return bridgeError('NO_UI', '插件未声明 ui.url 面板');
  const base = new URL(ui.url);
  if (req.url && req.url !== ui.url) {
    return bridgeError('BAD_PATH', `ui-html 请求的 url 与声明的 ui.url 不一致: ${String(req.url)}`);
  }
  let target;
  try {
    target = new URL(req.path || (base.pathname + base.search), ui.url);
  } catch {
    return bridgeError('BAD_PATH', `ui-html 请求的 path 不合法: ${String(req.path)}`);
  }
  if (target.origin !== base.origin) {
    return bridgeError('BAD_PATH', `ui-html 只能访问声明的 ui.url 同源地址: ${target.origin}`);
  }
  const ms = svc && Number.isFinite(svc.timeoutMs) ? svc.timeoutMs : 10000;
  try {
    const res = await fetch(target.href, { method: 'GET', signal: AbortSignal.timeout(ms) });
    const html = await res.text();
    if (log) log(`URL 面板代理 ${plugin.id} ${target.href} -> HTTP ${res.status}`);
    return {
      ok: true,
      response: {
        html,
        status: res.status,
        statusText: res.statusText,
        ok: res.ok,
        contentType: res.headers.get('content-type') || '',
        url: target.href,
      },
    };
  } catch (err) {
    const timeout = err && (err.name === 'TimeoutError' || err.name === 'AbortError');
    return bridgeError(timeout ? 'TIMEOUT' : 'FETCH_FAILED', describeError(err));
  }
}

export async function processBridgeRequest(req, plugins, { log } = {}) {
  if (!req || typeof req !== 'object' || typeof req.requestId !== 'string') {
    return bridgeError('BAD_REQUEST', '桥接请求格式不合法');
  }
  const plugin = plugins.find((p) => p.id === req.pluginId);
  if (!plugin) return bridgeError('UNKNOWN_PLUGIN', `未知插件: ${String(req.pluginId)}`);
  const kind = req.kind || 'fetch';
  if (kind === 'fetch') return fetchBridge(req, plugin, plugin.service, log);
  if (kind === 'ui-html') return fetchUiHtml(req, plugin, plugin.service, log);
  return bridgeError('BAD_KIND', `不支持的桥接请求类型: ${String(kind)}`);
}

const DRAIN_EXPR = `(() => {
  const p = window.${PANEL_API};
  if (!p || typeof p.drainRequests !== 'function') return [];
  return p.drainRequests();
})()`;

export async function handleBridgeRequests(client, plugins, { log } = {}) {
  const batch = await evaluate(client, DRAIN_EXPR);
  if (!Array.isArray(batch) || batch.length === 0) return { handled: 0 };
  let handled = 0;
  for (const req of batch) {
    let payload;
    try {
      payload = await processBridgeRequest(req, plugins, { log });
    } catch (err) {
      payload = bridgeError('INTERNAL', describeError(err));
    }
    const ok = payload.ok === true;
    if (!ok && log) {
      log(`桥接失败 ${req.pluginId} ${req.kind || 'fetch'} ${req.method} ${req.path} -> ${payload.code}: ${payload.error}`);
    }
    await evaluate(
      client,
      `window.${PANEL_API}.resolveRequest(${safeJson(req.requestId)}, ${safeJson(payload)})`
    );
    handled += 1;
  }
  return { handled };
}

export async function drainBridgeOnce(client, plugins, { log, rounds = 4, delayMs = 100 } = {}) {
  let total = 0;
  for (let i = 0; i < rounds; i++) {
    const r = await handleBridgeRequests(client, plugins, { log });
    total += r.handled;
    if (i < rounds - 1) await new Promise((resolve) => setTimeout(resolve, delayMs));
  }
  return total;
}
