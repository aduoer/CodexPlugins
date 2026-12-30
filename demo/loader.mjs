// Plugin discovery + bundle builder for the CodexPlugins panel demo.
// A plugin is a directory under demo/plugins/<name>/ containing:
//   plugin.json  — id / name / icon / description / entry / appearance / dataSources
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

export function loadManifest(dir) {
  const manifestPath = path.join(dir, 'plugin.json');
  const raw = readFileSync(manifestPath, 'utf8').replace(/^\uFEFF/, '');
  const manifest = JSON.parse(raw);
  if (typeof manifest.id !== 'string' || !ID_RE.test(manifest.id)) {
    throw new Error(`${manifestPath}: id 必须是字母数字/短横线（1-40 字符）`);
  }
  const entry = typeof manifest.entry === 'string' && manifest.entry ? manifest.entry : 'panel.js';
  const entryPath = path.join(dir, entry);
  if (!existsSync(entryPath)) {
    throw new Error(`${manifestPath}: 找不到入口文件 ${entry}`);
  }
  return { manifest, manifestPath, entryPath };
}

export function discoverPlugins(pluginsDir = DEFAULT_PLUGINS_DIR) {
  if (!existsSync(pluginsDir)) return [];
  const dirs = readdirSync(pluginsDir)
    .filter((name) => {
      const full = path.join(pluginsDir, name);
      return statSync(full).isDirectory() && existsSync(path.join(full, 'plugin.json'));
    })
    .sort();
  const plugins = [];
  const seen = new Set();
  for (const name of dirs) {
    const dir = path.join(pluginsDir, name);
    const { manifest, manifestPath, entryPath } = loadManifest(dir);
    if (seen.has(manifest.id)) {
      throw new Error(`插件 id 重复: ${manifest.id}（${manifestPath}）`);
    }
    seen.add(manifest.id);
    plugins.push({
      id: manifest.id,
      dir,
      manifest,
      manifestPath,
      entryPath,
      source: readFileSync(entryPath, 'utf8').replace(/^\uFEFF/, ''),
      dataSources: normalizeDataSources(manifest),
    });
  }
  return plugins;
}

function normalizeDataSources(manifest) {
  const list = Array.isArray(manifest.dataSources) ? manifest.dataSources : [];
  return list.map((ds) => {
    if (!ds || typeof ds.id !== 'string' || !ds.id) throw new Error(`插件 ${manifest.id}: dataSource 缺少 id`);
    const url = typeof ds.url === 'string' ? ds.url : '';
    let parsed;
    try {
      parsed = new URL(url);
    } catch {
      throw new Error(`插件 ${manifest.id}: dataSource ${ds.id} 的 url 不合法: ${url}`);
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new Error(`插件 ${manifest.id}: dataSource ${ds.id} 只支持 http/https`);
    }
    return {
      pluginId: manifest.id,
      id: ds.id,
      url,
      intervalMs: Number.isFinite(ds.intervalMs) && ds.intervalMs >= 500 ? ds.intervalMs : 3000,
    };
  });
}

export function buildBundle(plugins, { hostPath = HOST_JS_PATH } = {}) {
  const hostSource = readFileSync(hostPath, 'utf8').replace(/^\uFEFF/, '');
  const parts = [hostSource];
  for (const plugin of plugins) {
    parts.push(`/* ===== plugin: ${plugin.id} (${plugin.manifest.version || '0'}) ===== */\n;\n${plugin.source}`);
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
  }));
}
