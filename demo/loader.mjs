// Plugin discovery + bundle builder for the CodexPlugins panel demo.
// A plugin is a directory under demo/plugins/<name>/ containing:
//   plugin.json  — id / name / icon / description / entry / appearance / dataSources
//                  optional: service (HTTP 服务后端) / ui (URL 面板)
//   <entry>.js   — calls window.__codexPluginsPanel.registerPlugin({...})
//
// The host (host.js) and every plugin entry are concatenated into ONE script and
// injected over CDP (Runtime.evaluate + Page.addScriptToEvaluateOnNewDocument),
// because Codex page CSP (`default-src 'none'; script-src 'self'`) blocks loading
// external scripts from the page itself.

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_PLUGINS_DIR = path.join(HERE, 'plugins');
export const HOST_JS_PATH = path.join(HERE, 'host.js');

const ID_RE = /^[a-z0-9][a-z0-9-]{0,40}$/i;
const HTTP_METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']);
const UI_MODES = new Set(['auto', 'iframe', 'srcdoc']);

function safeJson(value) {
  return JSON.stringify(value).replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
}

function embeddedResources() {
  const e = globalThis.__CODEX_PLUGINS_EMBEDDED__;
  return e && typeof e === 'object' ? e : null;
}

function validateManifest(manifest, label) {
  if (!manifest || typeof manifest !== 'object') {
    throw new Error(`${label}: plugin.json 必须是 JSON 对象`);
  }
  if (typeof manifest.id !== 'string' || !ID_RE.test(manifest.id)) {
    throw new Error(`${label}: id 必须是字母数字/短横线（1-40 字符）`);
  }
}

export function loadManifest(dir) {
  const manifestPath = path.join(dir, 'plugin.json');
  const raw = readFileSync(manifestPath, 'utf8').replace(/^\uFEFF/, '');
  const manifest = JSON.parse(raw);
  validateManifest(manifest, manifestPath);
  const entry = typeof manifest.entry === 'string' && manifest.entry ? manifest.entry : 'panel.js';
  const entryPath = path.join(dir, entry);
  if (!existsSync(entryPath)) {
    throw new Error(`${manifestPath}: 找不到入口文件 ${entry}`);
  }
  return { manifest, manifestPath, entryPath };
}

function checkHttpUrl(raw, label) {
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error(`${label} 的 url 不合法: ${raw}`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`${label} 只支持 http/https`);
  }
  return raw;
}

function checkPath(raw, label) {
  if (typeof raw !== 'string' || !raw.startsWith('/') || raw.startsWith('//')) {
    throw new Error(`${label} 必须以 / 开头且不能是 // 开头的协议相对地址: ${raw}`);
  }
  return raw;
}

function normalizeAllow(manifest) {
  const id = manifest.id;
  const raw = manifest.service.allow;
  if (raw === undefined) return ['GET /*'];
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new Error(`插件 ${id}: service.allow 必须是非空数组`);
  }
  return raw.map((rule) => {
    if (typeof rule !== 'string') throw new Error(`插件 ${id}: service.allow 规则必须是字符串`);
    const m = /^(\*|[A-Za-z]+)\s+(\/\S*)$/.exec(rule.trim());
    if (!m) throw new Error(`插件 ${id}: service.allow 规则格式应为 "METHOD /path": ${rule}`);
    const method = m[1].toUpperCase();
    if (method !== '*' && !HTTP_METHODS.has(method)) {
      throw new Error(`插件 ${id}: service.allow 不支持的方法 ${m[1]}`);
    }
    checkPath(m[2], `插件 ${id}: service.allow 路径`);
    return `${method} ${m[2]}`;
  });
}

function normalizeServiceSources(manifest) {
  const id = manifest.id;
  const raw = Array.isArray(manifest.service.dataSources) ? manifest.service.dataSources : [];
  return raw.map((ds) => {
    if (!ds || typeof ds.id !== 'string' || !ds.id) throw new Error(`插件 ${id}: service dataSource 缺少 id`);
    const p = checkPath(ds.path, `插件 ${id}: service dataSource ${ds.id} 的 path`);
    const method = typeof ds.method === 'string' && ds.method ? ds.method.toUpperCase() : 'GET';
    if (!HTTP_METHODS.has(method)) throw new Error(`插件 ${id}: service dataSource ${ds.id} 不支持的方法 ${ds.method}`);
    const intervalMs = Number.isFinite(ds.intervalMs) && ds.intervalMs >= 500 ? ds.intervalMs : 3000;
    return { id: ds.id, path: p, method, intervalMs };
  });
}

function normalizeService(manifest) {
  const id = manifest.id;
  const svc = manifest.service;
  if (svc === undefined || svc === null) return null;
  if (typeof svc !== 'object' || Array.isArray(svc)) throw new Error(`插件 ${id}: service 必须是对象`);
  const baseUrl = checkHttpUrl(svc.baseUrl, `插件 ${id}: service.baseUrl`).replace(/\/+$/, '');
  const healthPath = svc.healthPath === undefined ? null : checkPath(svc.healthPath, `插件 ${id}: service.healthPath`);
  const healthIntervalMs =
    Number.isFinite(svc.healthIntervalMs) && svc.healthIntervalMs >= 500 ? svc.healthIntervalMs : 3000;
  const timeoutMs =
    Number.isFinite(svc.timeoutMs) && svc.timeoutMs >= 100 && svc.timeoutMs <= 60000 ? svc.timeoutMs : 10000;
  const allow = normalizeAllow(manifest);
  const dataSources = normalizeServiceSources(manifest);
  const seen = new Set(healthPath ? ['health'] : []);
  for (const ds of dataSources) {
    if (seen.has(ds.id)) throw new Error(`插件 ${id}: dataSource id 重复: ${ds.id}`);
    seen.add(ds.id);
  }
  return { baseUrl, healthPath, healthIntervalMs, timeoutMs, allow, dataSources };
}

function normalizeUi(manifest) {
  const id = manifest.id;
  const ui = manifest.ui;
  if (ui === undefined || ui === null) return null;
  if (typeof ui !== 'object' || Array.isArray(ui)) throw new Error(`插件 ${id}: ui 必须是对象`);
  if (ui.type !== 'url') throw new Error(`插件 ${id}: ui.type 仅支持 "url"`);
  const url = checkHttpUrl(ui.url, `插件 ${id}: ui.url`);
  const mode = ui.mode === undefined ? 'auto' : ui.mode;
  if (!UI_MODES.has(mode)) throw new Error(`插件 ${id}: ui.mode 只支持 auto/iframe/srcdoc`);
  if (ui.sandbox !== undefined && typeof ui.sandbox !== 'string') {
    throw new Error(`插件 ${id}: ui.sandbox 必须是字符串`);
  }
  const height = Number.isFinite(ui.height) && ui.height >= 80 && ui.height <= 2000 ? ui.height : 300;
  return {
    type: 'url',
    url,
    mode,
    sandbox: typeof ui.sandbox === 'string' ? ui.sandbox : null,
    title: typeof ui.title === 'string' ? ui.title : '',
    height,
  };
}

function normalizeDataSources(manifest, service) {
  const out = [];
  if (service && service.healthPath) {
    out.push({
      pluginId: manifest.id,
      id: 'health',
      kind: 'service',
      url: service.baseUrl + service.healthPath,
      intervalMs: service.healthIntervalMs,
      method: 'GET',
      path: service.healthPath,
      baseUrl: service.baseUrl,
    });
  }
  if (service) {
    for (const ds of service.dataSources) {
      out.push({
        pluginId: manifest.id,
        id: ds.id,
        kind: 'service',
        url: service.baseUrl + ds.path,
        intervalMs: ds.intervalMs,
        method: ds.method,
        path: ds.path,
        baseUrl: service.baseUrl,
      });
    }
  }
  const list = Array.isArray(manifest.dataSources) ? manifest.dataSources : [];
  for (const ds of list) {
    if (!ds || typeof ds.id !== 'string' || !ds.id) throw new Error(`插件 ${manifest.id}: dataSource 缺少 id`);
    const url = typeof ds.url === 'string' ? ds.url : '';
    try {
      checkHttpUrl(url, `插件 ${manifest.id}: dataSource ${ds.id}`);
    } catch (err) {
      throw new Error(`${err.message}: ${url}`);
    }
    if (out.some((d) => d.id === ds.id)) throw new Error(`插件 ${manifest.id}: dataSource id 重复: ${ds.id}`);
    out.push({
      pluginId: manifest.id,
      id: ds.id,
      kind: 'probe',
      url,
      intervalMs: Number.isFinite(ds.intervalMs) && ds.intervalMs >= 500 ? ds.intervalMs : 3000,
    });
  }
  return out;
}

function buildPlugin(manifest, { dir, manifestPath, entryPath, source }) {
  const service = normalizeService(manifest);
  const ui = normalizeUi(manifest);
  return {
    id: manifest.id,
    dir,
    manifest,
    manifestPath,
    entryPath,
    source,
    service,
    ui,
    dataSources: normalizeDataSources(manifest, service),
  };
}

function discoverEmbeddedPlugins() {
  const embedded = embeddedResources();
  const list = Array.isArray(embedded?.plugins) ? embedded.plugins : [];
  const plugins = [];
  const seen = new Set();
  for (const item of list) {
    const label = `内嵌插件 ${item?.name || '?'}`;
    validateManifest(item?.manifest, label);
    const manifest = item.manifest;
    if (seen.has(manifest.id)) throw new Error(`插件 id 重复: ${manifest.id}（${label}）`);
    if (typeof item.source !== 'string' || !item.source) throw new Error(`${label}: 缺少入口源码`);
    seen.add(manifest.id);
    plugins.push(buildPlugin(manifest, { dir: null, manifestPath: null, entryPath: null, source: item.source }));
  }
  return plugins;
}

export function discoverPlugins(pluginsDir) {
  if (pluginsDir === undefined && embeddedResources()) return discoverEmbeddedPlugins();
  const dirToScan = pluginsDir === undefined ? DEFAULT_PLUGINS_DIR : pluginsDir;
  if (!existsSync(dirToScan)) return [];
  const dirs = readdirSync(dirToScan)
    .filter((name) => {
      const full = path.join(dirToScan, name);
      return statSync(full).isDirectory() && existsSync(path.join(full, 'plugin.json'));
    })
    .sort();
  const plugins = [];
  const seen = new Set();
  for (const name of dirs) {
    const dir = path.join(dirToScan, name);
    const { manifest, manifestPath, entryPath } = loadManifest(dir);
    if (seen.has(manifest.id)) {
      throw new Error(`插件 id 重复: ${manifest.id}（${manifestPath}）`);
    }
    seen.add(manifest.id);
    plugins.push(
      buildPlugin(manifest, {
        dir,
        manifestPath,
        entryPath,
        source: readFileSync(entryPath, 'utf8').replace(/^\uFEFF/, ''),
      })
    );
  }
  return plugins;
}

function configSourceFor(plugin) {
  if (!plugin.service && !plugin.ui) return null;
  const config = {};
  if (plugin.service) config.service = plugin.service;
  if (plugin.ui) config.ui = plugin.ui;
  return `;window.__codexPluginsPanel && window.__codexPluginsPanel.configurePlugin(${safeJson(plugin.id)}, ${safeJson(config)});`;
}

export function buildBundle(plugins, { hostPath } = {}) {
  let hostSource;
  if (hostPath) {
    hostSource = readFileSync(hostPath, 'utf8').replace(/^\uFEFF/, '');
  } else {
    const embedded = embeddedResources();
    if (embedded && typeof embedded.hostSource === 'string') {
      hostSource = embedded.hostSource.replace(/^\uFEFF/, '');
    } else {
      hostSource = readFileSync(HOST_JS_PATH, 'utf8').replace(/^\uFEFF/, '');
    }
  }
  const parts = [hostSource];
  for (const plugin of plugins) {
    const config = configSourceFor(plugin);
    const lines = [`/* ===== plugin: ${plugin.id} (${plugin.manifest.version || '0'}) ===== */`];
    if (config) lines.push(config);
    lines.push(`;\n${plugin.source}`);
    parts.push(lines.join('\n'));
  }
  return parts.join('\n');
}

export function collectDataSources(plugins) {
  const out = [];
  for (const plugin of plugins) out.push(...plugin.dataSources);
  return out;
}

export function summarizePlugins(plugins) {
  return plugins.map((p) => ({
    id: p.id,
    name: p.manifest.name || p.id,
    icon: p.manifest.icon || '',
    version: p.manifest.version || '',
    dataSources: p.dataSources.map((d) => `${d.id} -> ${d.url} (${d.intervalMs}ms)`),
    service: p.service ? { baseUrl: p.service.baseUrl, healthPath: p.service.healthPath } : null,
    ui: p.ui ? { url: p.ui.url, mode: p.ui.mode } : null,
  }));
}
