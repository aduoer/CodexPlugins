#!/usr/bin/env node
// 快速扩展插件脚手架：node demo/new-plugin.mjs <id> [--service http://127.0.0.1:PORT] [--ui URL] [--panel] [--dir <pluginsDir>] [--force]
// 生成 <pluginsDir>/<id>/{plugin.json,panel.js}，默认 pluginsDir 为 demo/plugins。
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const DEFAULT_DIR = join(HERE, 'plugins');
const ID_RE = /^[a-z][a-z0-9-]{1,39}$/;
const URL_RE = /^https?:\/\/[^\s]+$/i;

const HELP = `用法: node demo/new-plugin.mjs <id> [选项]

生成一个可直接加载的插件目录（plugin.json + panel.js）。

选项:
  --service <url>   声明本地 MCP HTTP 服务（如 http://127.0.0.1:23102）：
                    生成 service 段（baseUrl / healthPath / allow / dataSources health+items）
  --ui <url>        声明由 HTTP 服务提供的面板页面（ui.type = "url"）
  --panel           等价于 --ui <service>/panel（需同时提供 --service）
  --dir <dir>       输出目录（默认 demo/plugins）
  --name <name>     面板显示名（默认取 id）
  --icon <emoji>    标签图标（默认 🧩）
  --force           目标插件目录已存在时覆盖
  -h, --help        显示帮助

示例:
  node demo/new-plugin.mjs my-plugin
  node demo/new-plugin.mjs my-service --service http://127.0.0.1:23102
  node demo/new-plugin.mjs my-panel --service http://127.0.0.1:23102 --panel
  node demo/new-plugin.mjs my-ui --ui http://127.0.0.1:9000/
`;

function fail(msg) {
  console.error('new-plugin: ' + msg);
  process.exitCode = 1;
}

export function parseArgs(argv) {
  const opts = { id: null, service: null, ui: null, panel: false, dir: null, force: false, name: null, icon: null, help: false };
  const rest = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') opts.help = true;
    else if (arg === '--panel') opts.panel = true;
    else if (arg === '--force') opts.force = true;
    else if (arg === '--service' || arg === '--ui' || arg === '--dir' || arg === '--name' || arg === '--icon') {
      const val = argv[i + 1];
      if (val === undefined || val.startsWith('--')) throw new Error(arg + ' 需要一个值');
      i += 1;
      if (arg === '--service') opts.service = val;
      else if (arg === '--ui') opts.ui = val;
      else if (arg === '--dir') opts.dir = val;
      else if (arg === '--name') opts.name = val;
      else opts.icon = val;
    } else if (arg.startsWith('--')) {
      throw new Error('未知选项: ' + arg);
    } else {
      rest.push(arg);
    }
  }
  if (rest.length > 1) throw new Error('只能指定一个插件 id，收到: ' + rest.join(' '));
  if (rest.length === 1) opts.id = rest[0];
  return opts;
}

function normalizeBaseUrl(url) {
  if (!URL_RE.test(url)) throw new Error('--service 必须是 http(s) URL: ' + url);
  const u = new URL(url);
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('--service 仅支持 http/https: ' + url);
  return url.replace(/\/+$/, '');
}

function normalizeUiUrl(url) {
  if (!URL_RE.test(url)) throw new Error('--ui 必须是 http(s) URL: ' + url);
  const u = new URL(url);
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('--ui 仅支持 http/https: ' + url);
  return url;
}

export function buildManifest(opts) {
  if (!opts.id || !ID_RE.test(opts.id)) throw new Error('插件 id 需匹配 ' + ID_RE + '（小写字母开头，小写字母/数字/连字符，2-40 位）');
  const name = opts.name || opts.id;
  const icon = opts.icon || '🧩';
  let baseUrl = opts.service ? normalizeBaseUrl(opts.service) : null;
  if (opts.panel && !baseUrl) throw new Error('--panel 需要同时提供 --service <url>');
  const uiUrl = opts.ui ? normalizeUiUrl(opts.ui) : (opts.panel ? baseUrl + '/panel' : null);
  const manifest = {
    id: opts.id,
    name,
    version: '1.0.0',
    icon,
    description: baseUrl
      ? '脚手架生成：声明本地 MCP HTTP 服务（service 段）的示例插件。'
      : '脚手架生成的示例插件。',
    entry: 'panel.js',
    appearance: {
      theme: baseUrl ? 'light' : 'glass',
      accent: baseUrl ? '#0ea5e9' : '#34d399',
      radius: 16,
      width: baseUrl ? 360 : 340,
    },
  };
  if (baseUrl) {
    manifest.service = {
      baseUrl,
      healthPath: '/api/health',
      healthIntervalMs: 3000,
      allow: ['GET /api/*', 'POST /api/echo'],
      timeoutMs: 8000,
      dataSources: [{ id: 'items', path: '/api/items', intervalMs: 3000 }],
    };
  }
  if (uiUrl) {
    manifest.ui = { type: 'url', url: uiUrl, mode: 'auto', title: name, height: 300 };
  }
  return manifest;
}

export function buildPanelSource(manifest) {
  const def = {
    id: manifest.id,
    name: manifest.name,
    icon: manifest.icon,
    description: manifest.description,
    appearance: manifest.appearance,
  };
  if (manifest.service) def.service = manifest.service;
  if (manifest.ui) def.ui = manifest.ui;
  const defJson = JSON.stringify(def, null, 2);
  const hasService = Boolean(manifest.service);
  const hasUi = Boolean(manifest.ui);
  const htmlParts = [];
  if (hasService) {
    htmlParts.push('<div class="np-block"><div class="np-label">health</div><div class="np-value" data-role="health">等待健康检查…</div></div>');
    htmlParts.push('<div class="np-block"><div class="np-label">items</div><div class="np-value" data-role="items">等待条目推送…</div></div>');
    htmlParts.push('<div class="np-row"><button type="button" class="np-btn" data-role="echo-btn">POST /api/echo</button></div>');
    htmlParts.push('<div class="np-result" data-role="echo-result"></div>');
  }
  if (hasUi) {
    htmlParts.push('<div class="np-note" data-role="ui-note">等待服务面板…</div>');
  }
  if (!hasService && !hasUi) {
    htmlParts.push('<div class="np-note" data-role="hello">脚手架已生成，编辑 panel.js 开始扩展。</div>');
  }
  const html = htmlParts.join('');
  const htmlLiteral = html.replace(/\\/g, '\\\\').replace(/'/g, "\\'").replace(/\r?\n/g, '\\n');
  const onMount = [];
  onMount.push('rootRef = root;');
  if (hasService) {
    onMount.push("var btn = root.querySelector('[data-role=\"echo-btn\"]');");
    onMount.push("if (btn) btn.addEventListener('click', function () {");
    onMount.push("  var resEl = root.querySelector('[data-role=\"echo-result\"]');");
    onMount.push("  ctx.service.post('/api/echo', { msg: 'hello bridge' }).then(function (res) {");
    onMount.push("    resEl.textContent = 'echo: ' + ((res.data && res.data.echo) || JSON.stringify(res.data));");
    onMount.push('  }).catch(function (err) {');
    onMount.push("    resEl.textContent = '失败 [' + err.code + '] ' + err.message;");
    onMount.push('  });');
    onMount.push('});');
    onMount.push("renderData(root, 'health', ctx.data('health'));");
    onMount.push("renderData(root, 'items', ctx.data('items'));");
    onMount.push("ctx.onData('health', function (p) { renderData(root, 'health', p); });");
    onMount.push("ctx.onData('items', function (p) { renderData(root, 'items', p); });");
  }
  if (hasUi) {
    onMount.push('ctx.onFrameMessage(function (msg) {');
    onMount.push("  var el = root.querySelector('[data-role=\"ui-note\"]');");
    onMount.push("  if (el && msg && msg.type === 'panel-ready') el.textContent = '面板已就绪 (panel-ready)';");
    onMount.push('});');
  }
  if (!hasService && !hasUi) {
    onMount.push("var hello = root.querySelector('[data-role=\"hello\"]');");
    onMount.push("if (hello) hello.textContent = '插件 ' + CFG.id + ' 已挂载于 ' + new Date().toLocaleTimeString('zh-CN', { hour12: false });");
  }
  return `// 由 demo/new-plugin.mjs 生成。参考 demo/plugins/*/panel.js 继续扩展你的插件。
(function () {
  'use strict';

  var CFG = ${defJson};
  var rootRef = null;

  function renderData(root, role, payload) {
    var el = root.querySelector('[data-role="' + role + '"]');
    if (!el) return;
    if (!payload) { el.textContent = '等待 Node 侧推送…'; return; }
    if (payload.ok && payload.data) { el.textContent = JSON.stringify(payload.data); return; }
    el.textContent = payload.reachable ? 'HTTP ' + payload.status : '离线 · ' + (payload.error || 'unreachable');
  }

  window.__codexPluginsPanel.registerPlugin({
    id: CFG.id,
    name: CFG.name,
    icon: CFG.icon,
    description: CFG.description,
    appearance: CFG.appearance,
    service: CFG.service,
    ui: CFG.ui,
    css: [
      '.np-block { margin-bottom: 8px; }',
      '.np-label { font-size: 10px; font-weight: 700; letter-spacing: .04em; text-transform: uppercase; color: var(--cp-muted, #94a3b8); }',
      '.np-value { font-size: 12px; color: var(--cp-fg, #e5e7eb); word-break: break-all; }',
      '.np-row { display: flex; gap: 6px; margin: 6px 0; }',
      'button.np-btn { appearance: none; cursor: pointer; border: 1px solid color-mix(in srgb, var(--cp-accent, #34d399) 55%, transparent); background: color-mix(in srgb, var(--cp-accent, #34d399) 16%, transparent); color: var(--cp-fg, #f1f5f9); font: 600 11px/1 inherit; padding: 5px 10px; border-radius: 7px; }',
      '.np-result { font-size: 11px; color: var(--cp-fg, #e5e7eb); word-break: break-all; }',
      '.np-note { font-size: 11px; color: var(--cp-muted, #94a3b8); }',
    ].join('\\n'),
    html: [
      '${htmlLiteral}',
    ].join(''),
    onMount: function (root, ctx) {
      ${onMount.join('\n      ')}
    },
  });
})();
`;
}

export function runScaffold(argv = process.argv.slice(2)) {
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (err) {
    fail(err.message);
    return 1;
  }
  if (opts.help) {
    console.log(HELP);
    return 0;
  }
  if (!opts.id) {
    console.error('缺少插件 id。用法: node demo/new-plugin.mjs <id> [--service URL] [--ui URL]');
    return 1;
  }
  let manifest;
  try {
    manifest = buildManifest(opts);
  } catch (err) {
    fail(err.message);
    return 1;
  }
  const baseDir = opts.dir ? resolve(opts.dir) : DEFAULT_DIR;
  const outDir = join(baseDir, manifest.id);
  if (existsSync(outDir) && !opts.force) {
    fail('插件目录已存在: ' + outDir + '（加 --force 覆盖）');
    return 1;
  }
  mkdirSync(outDir, { recursive: true });
  const manifestPath = join(outDir, 'plugin.json');
  const panelPath = join(outDir, 'panel.js');
  writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n', 'utf8');
  writeFileSync(panelPath, buildPanelSource(manifest), 'utf8');
  console.log('已生成插件 ' + manifest.id + ':');
  console.log('  ' + manifestPath);
  console.log('  ' + panelPath);
  if (manifest.service) console.log('  service.baseUrl = ' + manifest.service.baseUrl);
  if (manifest.ui) console.log('  ui.url = ' + manifest.ui.url);
  console.log('下一步:');
  console.log('  1) 启动本地 MCP HTTP 服务（示例: node demo/mcp-http-service.mjs）');
  console.log('  2) 预览: 在 demo/preview.html 引入 ./plugins/' + manifest.id + '/panel.js，或直接运行 node demo/codex-panel.mjs --once');
  return 0;
}

const isEntry = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isEntry) process.exitCode = runScaffold();
