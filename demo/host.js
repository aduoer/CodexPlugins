// CodexPlugins panel host — injected into the Codex Desktop renderer over CDP.
// Self-contained IIFE: no imports, no external resources (page CSP blocks them).
//
// 第三方插件只要在宿主脚本之后执行，并调用：
//   window.__codexPluginsPanel.registerPlugin({ id, name, icon, appearance, css, html, onMount })
// 即可在悬浮面板上增加一个自己的标签页，并自定义面板的主题色/圆角/宽度/字体。
// 可选能力（见 demo/README.md）：
//   - configurePlugin(id, { service, ui })：由 loader 从 plugin.json 注入服务配置
//   - ctx.service.fetch/get/post：把 HTTP 请求排入队列，由 Node 侧代发（绕过页面 CSP）
//   - def.ui = { type: "url", url, mode, sandbox, title, height }：用 iframe 展示 HTTP 服务面板，
//     被 CSP frame-src 拦截时自动回退到 Node 代理抓 HTML + srcdoc 渲染
//   - 面板可按住标题栏/空白处拖动，位置保存在 localStorage，收起为悬浮球后沿用该位置
(function () {
  'use strict';

  // Only mount in the top-level document, never in sub-frames.
  if (window.top !== window) return;

  var HOST_ID = 'codex-plugins-panel';
  var API = '__codexPluginsPanel';
  var VERSION = 1;
  var POS_STORAGE_KEY = 'codexPlugins:host:position';
  var DEFAULT_TOP = 52;
  var DEFAULT_RIGHT = 12;
  var DEFAULT_TIMEOUT_MS = 10000;

  // Re-injection guard: same version already loaded -> just make sure it's on screen.
  if (window[API] && window[API].version === VERSION) {
    window[API].ensureMounted();
    return;
  }

  var THEMES = {
    dark: {
      bg: 'rgba(15,23,42,.94)',
      fg: '#e5e7eb',
      muted: '#94a3b8',
      border: 'rgba(148,163,184,.35)',
      shadow: '0 12px 32px rgba(0,0,0,.45)',
    },
    light: {
      bg: 'rgba(250,250,252,.96)',
      fg: '#0f172a',
      muted: '#64748b',
      border: 'rgba(15,23,42,.14)',
      shadow: '0 12px 32px rgba(15,23,42,.18)',
    },
    glass: {
      bg: 'rgba(30,41,59,.58)',
      fg: '#f1f5f9',
      muted: 'rgba(226,232,240,.78)',
      border: 'rgba(255,255,255,.24)',
      shadow: '0 16px 40px rgba(0,0,0,.38)',
    },
    neon: {
      bg: 'rgba(12,10,30,.94)',
      fg: '#ede9fe',
      muted: '#a5b4fc',
      border: 'rgba(167,139,250,.55)',
      shadow: '0 12px 36px rgba(124,58,237,.35)',
    },
  };

  var plugins = new Map(); // id -> definition
  var order = []; // registration order
  var activeId = null;
  var pluginConfigs = new Map(); // id -> { service, ui } from configurePlugin
  var dataStore = new Map(); // pluginId -> { dataId -> payload }
  var dataListeners = []; // { pluginId, dataId, cb }
  var requests = {}; // "pluginId/dataId" -> request counter (read by Node supervisor)

  // HTTP 服务请求桥：插件在面板里调用 ctx.service.*，请求进入 pendingRequests 队列，
  // Node 侧 drainRequests() 取出代发后调用 resolveRequest(requestId, payload) 回填。
  var pendingRequests = [];
  var inflightRequests = new Map(); // requestId -> { requestId, pluginId, resolve, reject, timer }
  var requestSeq = 0;
  var bridgeStats = { queued: 0, resolved: 0, failed: 0, lastError: null };

  // URL 面板状态 / frame 消息 / CSP 违规记录
  var frameListeners = []; // { pluginId, cb }
  var frameMessages = [];
  var uiStates = {}; // pluginId -> 状态快照
  var uiRefs = {}; // pluginId -> { iframe, statusEl, paneEl, url, proxying }
  var violations = [];

  // 拖动状态
  var pos = null; // { left, top }；null 表示默认右上角锚点
  var posSource = 'default';
  var dragInfo = { count: 0, active: false, lastDx: 0, lastDy: 0 };
  var drag = null;
  var suppressClickUntil = 0;
  var windowBound = false;

  var state = {
    mountCount: 0,
    lastMountAt: 0,
    observerActive: false,
    open: true,
    minimized: false,
    errors: [],
  };

  var hostEl = null;
  var shadow = null;
  var shellEl = null;
  var tabsEl = null;
  var bodyEl = null;
  var activePane = null; // { pluginId, el, cleanup }
  var observer = null;
  var tickTimer = null;

  var SHELL_CSS = [
    ':host { all: initial; display: block; }',
    '*, *::before, *::after { box-sizing: border-box; }',
    '.cp-shell {',
    '  --cp-accent: #38bdf8; --cp-radius: 14px; --cp-width: 340px;',
    '  --cp-bg: rgba(15,23,42,.94); --cp-fg: #e5e7eb; --cp-muted: #94a3b8;',
    '  --cp-border: rgba(148,163,184,.35); --cp-shadow: 0 12px 32px rgba(0,0,0,.45);',
    '  --cp-font: system-ui, -apple-system, "Segoe UI", "Microsoft YaHei", sans-serif;',
    '  pointer-events: none; font-family: var(--cp-font);',
    '}',
    '.cp-shell[data-theme="glass"] .cp-window { backdrop-filter: blur(18px) saturate(1.35); -webkit-backdrop-filter: blur(18px) saturate(1.35); }',
    '.cp-launcher {',
    '  pointer-events: auto; position: fixed; top: var(--cp-pos-top, 52px);',
    '  left: var(--cp-pos-left, auto); right: var(--cp-pos-right, 12px); cursor: pointer;',
    '  display: inline-flex; align-items: center; gap: 6px; padding: 6px 12px;',
    '  background: var(--cp-bg); color: var(--cp-fg); border: 1px solid var(--cp-border);',
    '  border-radius: 999px; box-shadow: var(--cp-shadow); font: 600 12px/1 var(--cp-font);',
    '  user-select: none; -webkit-user-select: none;',
    '}',
    '.cp-launcher:hover { border-color: var(--cp-accent); }',
    '.cp-launcher-icon { font-size: 13px; line-height: 1; }',
    '.cp-window {',
    '  pointer-events: auto; width: var(--cp-width); height: var(--cp-height, auto);',
    '  max-height: 70vh; display: flex; flex-direction: column;',
    '  background: var(--cp-bg); color: var(--cp-fg); border: 1px solid var(--cp-border);',
    '  border-radius: var(--cp-radius); box-shadow: var(--cp-shadow);',
    '  overflow: hidden; user-select: none; -webkit-user-select: none; touch-action: none;',
    '}',
    '.cp-shell.cp-dragging .cp-window { cursor: grabbing; }',
    '.cp-shell.cp-dragging .cp-plugin-root { user-select: none !important; -webkit-user-select: none !important; }',
    '.cp-shell.cp-minimized .cp-window { display: none; }',
    '.cp-shell:not(.cp-minimized) .cp-launcher { display: none; }',
    '.cp-titlebar {',
    '  display: flex; align-items: center; justify-content: space-between; gap: 8px;',
    '  padding: 9px 10px 7px 12px; border-bottom: 1px solid color-mix(in srgb, var(--cp-border) 70%, transparent);',
    '}',
    '.cp-brand { display: inline-flex; align-items: center; gap: 6px; font: 600 12px/1.2 var(--cp-font); letter-spacing: .02em; }',
    '.cp-brand-icon { font-size: 13px; }',
    '.cp-brand-badge {',
    '  font-size: 9px; font-weight: 600; padding: 1px 6px; border-radius: 999px;',
    '  color: var(--cp-accent); border: 1px solid color-mix(in srgb, var(--cp-accent) 55%, transparent);',
    '  background: color-mix(in srgb, var(--cp-accent) 14%, transparent);',
    '}',
    '.cp-min {',
    '  appearance: none; cursor: pointer; border: 1px solid transparent; background: transparent;',
    '  color: var(--cp-muted); font: 600 13px/1 var(--cp-font); padding: 3px 7px; border-radius: 6px;',
    '}',
    '.cp-min:hover { color: var(--cp-fg); border-color: var(--cp-border); }',
    '.cp-tabs { display: flex; gap: 4px; padding: 7px 10px 0; flex-wrap: wrap; }',
    '.cp-tab {',
    '  appearance: none; cursor: pointer; border: 1px solid transparent; background: transparent;',
    '  color: var(--cp-muted); font: 600 11px/1 var(--cp-font); padding: 5px 8px; border-radius: 7px;',
    '  display: inline-flex; align-items: center; gap: 4px;',
    '}',
    '.cp-tab:hover { color: var(--cp-fg); background: color-mix(in srgb, var(--cp-fg) 8%, transparent); }',
    '.cp-tab.cp-active {',
    '  color: var(--cp-accent); border-color: color-mix(in srgb, var(--cp-accent) 50%, transparent);',
    '  background: color-mix(in srgb, var(--cp-accent) 14%, transparent);',
    '}',
    '.cp-body { padding: 8px 10px 10px; overflow: auto; min-height: 0; flex: 1 1 auto; }',
    '.cp-pane { display: block; }',
    '.cp-pane:not(.cp-active) { display: none; }',
    '.cp-error { font: 11px/1.4 var(--cp-font); color: #fca5a5; padding: 6px 8px; border-radius: 8px; background: rgba(239,68,68,.16); }',
    '.cp-url-pane {',
    '  display: flex; flex-direction: column; margin-top: 8px; border-radius: 10px; overflow: hidden;',
    '  border: 1px solid var(--cp-border, rgba(148,163,184,.35)); background: rgba(0,0,0,.18);',
    '}',
    '.cp-ui-status {',
    '  font: 11px/1.3 var(--cp-font, sans-serif); padding: 5px 8px; color: var(--cp-muted, #94a3b8);',
    '  border-bottom: 1px solid var(--cp-border, rgba(148,163,184,.35));',
    '}',
    '.cp-ui-frame-wrap { position: relative; flex: 1 1 auto; min-height: 0; }',
    '.cp-ui-iframe { display: block; width: 100%; height: 100%; border: 0; background: #fff; }',
  ].join('\n');

  // Base styles applied inside every plugin's own shadow root, then plugin css appends.
  var PLUGIN_BASE_CSS = [
    ':host { all: initial; display: block; }',
    '.cp-plugin-root {',
    '  display: block; color: var(--cp-fg, #e5e7eb);',
    '  font: 12px/1.45 system-ui, -apple-system, "Segoe UI", "Microsoft YaHei", sans-serif;',
    '  user-select: text; -webkit-user-select: text;',
    '}',
  ].join('\n');

  function now() {
    return Date.now();
  }

  function recordError(pluginId, err) {
    var message = String((err && err.stack) || err || 'unknown');
    state.errors.push({ pluginId: pluginId, message: message, at: now() });
    if (state.errors.length > 20) state.errors.shift();
  }

  // ---- 服务配置：configurePlugin 合并进注册定义（定义里的字段优先） ----
  function mergeDef(def, cfg) {
    if (!cfg) return def;
    var out = Object.assign({}, def);
    if (cfg.service || def.service) out.service = Object.assign({}, cfg.service || {}, def.service || {});
    if (cfg.ui || def.ui) out.ui = Object.assign({}, cfg.ui || {}, def.ui || {});
    return out;
  }

  function configurePlugin(pluginId, config) {
    if (typeof pluginId !== 'string' || !pluginId) throw new Error('configurePlugin: 需要 pluginId');
    if (!config || typeof config !== 'object') throw new Error('configurePlugin: 需要配置对象');
    var prev = pluginConfigs.get(pluginId) || {};
    var next = {};
    if (config.service || prev.service) next.service = Object.assign({}, prev.service || {}, config.service || {});
    if (config.ui || prev.ui) next.ui = Object.assign({}, prev.ui || {}, config.ui || {});
    pluginConfigs.set(pluginId, next);
    var def = plugins.get(pluginId);
    if (def) {
      var hadUi = !!(def.ui && def.ui.type === 'url');
      var merged = mergeDef(def, next);
      plugins.set(pluginId, merged);
      if (pluginId === activeId && shellEl && (!hadUi || !(merged.ui && merged.ui.type === 'url'))) {
        // 已激活插件的 UI 配置变了：重建它的 pane，让 URL 面板生效
        if (activePane && activePane.pluginId === pluginId) {
          if (typeof activePane.cleanup === 'function') {
            try { activePane.cleanup(); } catch (err) { recordError(pluginId, err); }
          }
          if (activePane.el && activePane.el.parentNode) activePane.el.parentNode.removeChild(activePane.el);
          activePane = null;
        }
        if (state.open) ensurePane(pluginId);
      }
    }
    return true;
  }

  // ---- 请求桥（host 侧队列） ----
  function makeBridgeError(code, message) {
    var err = new Error(message || code);
    err.code = code;
    return err;
  }

  function enqueueRequest(pluginId, req, timeoutMs) {
    var requestId = 'req-' + (++requestSeq);
    var ms = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : DEFAULT_TIMEOUT_MS;
    pendingRequests.push({
      requestId: requestId,
      pluginId: pluginId,
      kind: req.kind || 'fetch',
      method: req.method || 'GET',
      path: typeof req.path === 'string' ? req.path : '/',
      url: req.url || null,
      headers: req.headers || null,
      body: req.body === undefined ? null : req.body,
      requestedAt: now(),
      timeoutMs: ms,
    });
    bridgeStats.queued += 1;
    return new Promise(function (resolve, reject) {
      var rec = {
        requestId: requestId,
        pluginId: pluginId,
        resolve: resolve,
        reject: reject,
        timer: setTimeout(function () {
          if (!inflightRequests.has(requestId)) return;
          inflightRequests.delete(requestId);
          bridgeStats.failed += 1;
          bridgeStats.lastError = {
            requestId: requestId, pluginId: pluginId, code: 'TIMEOUT',
            error: '请求超时 (' + ms + 'ms)', at: now(),
          };
          reject(makeBridgeError('TIMEOUT', '请求超时 (' + ms + 'ms): ' + (req.method || 'GET') + ' ' + (req.path || '/')));
        }, ms),
      };
      inflightRequests.set(requestId, rec);
    });
  }

  function drainRequests() {
    if (!pendingRequests.length) return [];
    var out = pendingRequests.slice();
    pendingRequests = [];
    return out;
  }

  function resolveRequest(requestId, payload) {
    var rec = inflightRequests.get(requestId);
    if (!rec) return false;
    inflightRequests.delete(requestId);
    clearTimeout(rec.timer);
    if (payload && payload.ok) {
      bridgeStats.resolved += 1;
      rec.resolve(payload.response === undefined ? payload : payload.response);
      return true;
    }
    var code = (payload && payload.code) || 'REQUEST_FAILED';
    var message = (payload && payload.error) || '请求失败';
    bridgeStats.failed += 1;
    bridgeStats.lastError = { requestId: requestId, pluginId: rec.pluginId, code: code, error: message, at: now() };
    rec.reject(makeBridgeError(code, message));
    return true;
  }

  function makeServiceCtx(pluginId) {
    var def = plugins.get(pluginId) || {};
    var cfg = def.service || {};
    var baseUrl = typeof cfg.baseUrl === 'string' ? cfg.baseUrl : '';
    var defaultTimeout = Number.isFinite(cfg.timeoutMs) ? cfg.timeoutMs : DEFAULT_TIMEOUT_MS;

    function call(method, path, body, opts) {
      opts = opts || {};
      if (!baseUrl) {
        return Promise.reject(makeBridgeError('NO_SERVICE', '插件未声明 service.baseUrl（plugin.json 的 service 段）'));
      }
      if (typeof path !== 'string' || !path || path.charAt(0) !== '/' || path.slice(0, 2) === '//') {
        return Promise.reject(makeBridgeError('BAD_PATH', 'service 请求 path 必须以 / 开头: ' + String(path)));
      }
      var timeoutMs = Number.isFinite(opts.timeoutMs) ? opts.timeoutMs : defaultTimeout;
      return enqueueRequest(pluginId, {
        kind: 'fetch',
        method: method,
        path: path,
        headers: opts.headers || null,
        body: body === undefined ? null : body,
      }, timeoutMs);
    }

    return {
      baseUrl: baseUrl,
      fetch: function (path, opts) {
        opts = opts || {};
        var method = String(opts.method || 'GET').toUpperCase();
        return call(method, path, opts.body, opts);
      },
      get: function (path, opts) {
        return call('GET', path, null, opts || {});
      },
      post: function (path, body, opts) {
        return call('POST', path, body === undefined ? null : body, opts || {});
      },
    };
  }

  function addFrameListener(pluginId, cb) {
    if (typeof cb !== 'function') throw new Error('onFrameMessage: 需要回调函数');
    var rec = { pluginId: pluginId, cb: cb };
    frameListeners.push(rec);
    return function () {
      var i = frameListeners.indexOf(rec);
      if (i >= 0) frameListeners.splice(i, 1);
    };
  }

  function onWindowMessage(event) {
    var data = event && event.data;
    if (!data || typeof data !== 'object' || data.__codexPluginFrame !== true) return;
    var rec = {
      pluginId: typeof data.pluginId === 'string' ? data.pluginId : null,
      type: typeof data.type === 'string' ? data.type : 'message',
      at: now(),
      origin: event.origin || '',
    };
    frameMessages.push(rec);
    if (frameMessages.length > 50) frameMessages.shift();
    var snapshot = frameListeners.slice();
    for (var i = 0; i < snapshot.length; i++) {
      var l = snapshot[i];
      if (rec.pluginId && l.pluginId !== rec.pluginId) continue;
      try {
        l.cb(Object.assign({ pluginId: rec.pluginId, type: rec.type, origin: rec.origin, data: data }, {}));
      } catch (err) {
        recordError(l.pluginId, err);
      }
    }
  }

  function registerPlugin(def) {
    if (!def || typeof def !== 'object') throw new Error('registerPlugin: 需要插件定义对象');
    if (typeof def.id !== 'string' || !/^[a-z0-9][a-z0-9-]{0,40}$/i.test(def.id)) {
      throw new Error('registerPlugin: id 必须是字母数字短横线（1-40 字符）');
    }
    if (plugins.has(def.id)) return false; // 同 id 只注册一次（刷新重注入是幂等的）
    if (pluginConfigs.has(def.id)) def = mergeDef(def, pluginConfigs.get(def.id));
    plugins.set(def.id, def);
    order.push(def.id);
    if (!activeId) activeId = def.id;
    if (shellEl) renderTabs();
    if (shellEl && activeId === def.id && state.open) {
      applyAppearance(def);
      ensurePane(def.id);
    }
    return true;
  }

  function makeCtx(pluginId) {
    return {
      pluginId: pluginId,
      data: function (dataId) {
        var bucket = dataStore.get(pluginId);
        if (!bucket || !bucket.has(dataId)) return null;
        return bucket.get(dataId);
      },
      onData: function (dataId, cb) {
        var rec = { pluginId: pluginId, dataId: dataId, cb: cb };
        dataListeners.push(rec);
        return function () {
          var i = dataListeners.indexOf(rec);
          if (i >= 0) dataListeners.splice(i, 1);
        };
      },
      request: function (dataId) {
        var key = pluginId + '/' + dataId;
        requests[key] = (requests[key] || 0) + 1;
        return requests[key];
      },
      onFrameMessage: function (cb) {
        return addFrameListener(pluginId, cb);
      },
      service: makeServiceCtx(pluginId),
      storage: {
        get: function (key, fallback) {
          try {
            var raw = window.localStorage.getItem('codexPlugins:' + pluginId + ':' + key);
            if (raw == null) return fallback === undefined ? null : fallback;
            return JSON.parse(raw);
          } catch (e) {
            return fallback === undefined ? null : fallback;
          }
        },
        set: function (key, value) {
          try {
            window.localStorage.setItem('codexPlugins:' + pluginId + ':' + key, JSON.stringify(value));
            return true;
          } catch (e) {
            return false;
          }
        },
      },
    };
  }

  function currentPlugin() {
    return activeId ? plugins.get(activeId) : null;
  }

  function applyAppearance(def) {
    if (!shellEl) return;
    var ap = (def && def.appearance) || {};
    var themeName = THEMES[ap.theme] ? ap.theme : 'dark';
    var theme = THEMES[themeName];
    shellEl.dataset.theme = themeName;
    shellEl.dataset.plugin = def ? def.id : '';
    var s = shellEl.style;
    s.setProperty('--cp-bg', ap.background || theme.bg);
    s.setProperty('--cp-fg', ap.foreground || theme.fg);
    s.setProperty('--cp-muted', ap.muted || theme.muted);
    s.setProperty('--cp-border', ap.border || theme.border);
    s.setProperty('--cp-shadow', ap.shadow || theme.shadow);
    s.setProperty('--cp-accent', ap.accent || '#38bdf8');
    s.setProperty('--cp-radius', (ap.radius == null ? 14 : ap.radius) + 'px');
    s.setProperty('--cp-width', (ap.width == null ? 340 : ap.width) + 'px');
    if (ap.height != null) s.setProperty('--cp-height', ap.height + 'px');
    else s.removeProperty('--cp-height');
    s.setProperty('--cp-font', ap.font || 'system-ui, -apple-system, "Segoe UI", "Microsoft YaHei", sans-serif');
  }

  function buildShell() {
    var wrap = document.createElement('div');
    wrap.className = 'cp-shell';
    wrap.setAttribute('data-codex-plugins', 'shell');
    wrap.innerHTML = [
      '<style>' + SHELL_CSS + '</style>',
      '<div class="cp-launcher" role="button" tabindex="0" data-role="launcher" title="打开插件面板">',
      '  <span class="cp-launcher-icon">🧩</span><span>插件</span>',
      '</div>',
      '<div class="cp-window" role="dialog" aria-label="Codex 插件面板">',
      '  <div class="cp-titlebar">',
      '    <span class="cp-brand"><span class="cp-brand-icon">🧩</span><span>Codex 插件面板</span><span class="cp-brand-badge">CDP</span></span>',
      '    <button type="button" class="cp-min" data-role="minimize" title="收起为悬浮球">—</button>',
      '  </div>',
      '  <div class="cp-tabs" role="tablist"></div>',
      '  <div class="cp-body"></div>',
      '</div>',
    ].join('');
    return wrap;
  }

  function hostInner() {
    return shadow ? shadow.querySelector('.cp-shell') : null;
  }

  function renderTabs() {
    if (!tabsEl) return;
    tabsEl.innerHTML = '';
    order.forEach(function (id) {
      var def = plugins.get(id);
      var btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'cp-tab' + (id === activeId ? ' cp-active' : '');
      btn.dataset.pluginId = id;
      btn.setAttribute('role', 'tab');
      btn.setAttribute('aria-selected', id === activeId ? 'true' : 'false');
      btn.title = def.description || def.name || id;
      btn.innerHTML = '<span>' + escapeHtml(def.icon || '🔌') + '</span><span>' + escapeHtml(def.name || id) + '</span>';
      btn.addEventListener('click', function () {
        select(id);
      });
      tabsEl.appendChild(btn);
    });
  }

  function ensurePane(pluginId) {
    if (!bodyEl) return null;
    if (activePane && activePane.pluginId === pluginId && activePane.el && activePane.el.isConnected) {
      return activePane;
    }
    // 隐藏旧 pane（保留其 DOM，避免重复 onMount 副作用），不销毁。
    Array.prototype.forEach.call(bodyEl.children, function (child) {
      if (child.dataset && child.dataset.pluginId === pluginId) child.classList.add('cp-active');
      else if (child.classList) child.classList.remove('cp-active');
    });
    var existing = bodyEl.querySelector('.cp-pane[data-plugin-id="' + pluginId + '"]');
    if (existing) {
      activePane = { pluginId: pluginId, el: existing, cleanup: existing.__cpCleanup || null };
      return activePane;
    }
    var def = plugins.get(pluginId);
    if (!def) return null;

    var pane = document.createElement('div');
    pane.className = 'cp-pane cp-active';
    pane.dataset.pluginId = pluginId;
    var paneShadow = pane.attachShadow({ mode: 'open' });

    var ctx = makeCtx(pluginId);
    var html = '';
    try {
      html = typeof def.html === 'function' ? def.html(ctx) : String(def.html || '');
    } catch (err) {
      recordError(pluginId, err);
      paneShadow.innerHTML = '<style>' + PLUGIN_BASE_CSS + '</style><div class="cp-plugin-root"><div class="cp-error">插件渲染失败: ' +
        escapeHtml(String(err && err.message || err)) + '</div></div>';
      bodyEl.appendChild(pane);
      activePane = { pluginId: pluginId, el: pane, cleanup: null };
      return activePane;
    }
    paneShadow.innerHTML = '<style>' + PLUGIN_BASE_CSS + '\n' + String(def.css || '') + '</style><div class="cp-plugin-root">' + html + '</div>';
    var root = paneShadow.querySelector('.cp-plugin-root');
    var cleanup = null;
    try {
      if (typeof def.onMount === 'function') cleanup = def.onMount(root, ctx) || null;
    } catch (err) {
      recordError(pluginId, err);
      root.innerHTML = '<div class="cp-error">插件 onMount 失败: ' + escapeHtml(String(err && err.message || err)) + '</div>';
      cleanup = null;
    }
    if (def.ui && def.ui.type === 'url') setupUrlPane(pluginId, root, def);
    pane.__cpCleanup = cleanup;
    bodyEl.appendChild(pane);
    activePane = { pluginId: pluginId, el: pane, cleanup: cleanup };
    return activePane;
  }

  // ---- URL 面板：iframe 直连，CSP frame-src 拦截 -> Node 代理抓 HTML -> srcdoc ----
  function parseUrlPath(url) {
    try {
      var u = new URL(url);
      return u.pathname + u.search;
    } catch (e) {
      return '/';
    }
  }

  function uiStatusText(s) {
    if (s.appliedMode === 'error') return '面板加载失败: ' + (s.error || 'unknown');
    if (s.status === 'loaded' && s.loaded) {
      if (s.appliedMode === 'srcdoc') return '已通过 Node 代理加载（srcdoc 回退）' + (s.fallbackReason ? ' · ' + s.fallbackReason : '');
      return '已加载 ' + s.url;
    }
    if (s.appliedMode === 'srcdoc-loading') return 'CSP 拦截 iframe，正在通过 Node 代理解析… · ' + (s.fallbackReason || '');
    return '正在加载 ' + s.url + '…';
  }

  function markUi(pluginId, patch) {
    var st = uiStates[pluginId];
    if (!st) return;
    Object.assign(st, patch, { at: now() });
    var ref = uiRefs[pluginId];
    if (ref && ref.statusEl) ref.statusEl.textContent = uiStatusText(st);
  }

  function proxyUrlPane(pluginId, reason) {
    var ref = uiRefs[pluginId];
    if (!ref || ref.proxying) return;
    ref.proxying = true;
    var def = plugins.get(pluginId) || {};
    var timeoutMs = def.service && Number.isFinite(def.service.timeoutMs) ? def.service.timeoutMs : DEFAULT_TIMEOUT_MS;
    markUi(pluginId, { fallbackReason: reason, appliedMode: 'srcdoc-loading', status: 'loading', error: null, loaded: false });
    enqueueRequest(pluginId, {
      kind: 'ui-html',
      method: 'GET',
      path: parseUrlPath(ref.url),
      url: ref.url,
    }, timeoutMs).then(function (resp) {
      ref.proxying = false;
      if (!resp || (resp.status && resp.status >= 400)) {
        markUi(pluginId, {
          appliedMode: 'error', status: 'error', loaded: false,
          error: 'HTTP ' + ((resp && resp.status) || 0),
        });
        return;
      }
      var html = typeof resp.html === 'string' ? resp.html : '';
      ref.iframe.removeAttribute('src');
      ref.iframe.srcdoc = html;
      markUi(pluginId, { appliedMode: 'srcdoc', status: 'loaded', loaded: true, error: null });
    }, function (err) {
      ref.proxying = false;
      var code = err && err.code ? err.code + ': ' : '';
      markUi(pluginId, {
        appliedMode: 'error', status: 'error', loaded: false,
        error: code + String((err && err.message) || err),
      });
    });
  }

  function setupUrlPane(pluginId, root, def) {
    var ui = def.ui;
    if (!ui || ui.type !== 'url') return;
    var paneEl = document.createElement('div');
    paneEl.className = 'cp-url-pane';
    paneEl.dataset.role = 'url-pane';
    paneEl.style.height = (ui.height || 300) + 'px';
    var statusEl = document.createElement('div');
    statusEl.className = 'cp-ui-status';
    statusEl.dataset.role = 'ui-status';
    var wrap = document.createElement('div');
    wrap.className = 'cp-ui-frame-wrap';
    var iframe = document.createElement('iframe');
    iframe.className = 'cp-ui-iframe';
    iframe.dataset.role = 'url-iframe';
    iframe.title = ui.title || 'URL 面板';
    if (ui.sandbox) iframe.setAttribute('sandbox', ui.sandbox);
    wrap.appendChild(iframe);
    paneEl.appendChild(statusEl);
    paneEl.appendChild(wrap);
    root.appendChild(paneEl);

    var st = {
      url: ui.url,
      requestedMode: ui.mode || 'auto',
      appliedMode: 'loading',
      status: 'loading',
      error: null,
      fallbackReason: null,
      loaded: false,
      violations: 0,
      at: now(),
    };
    uiStates[pluginId] = st;
    var ref = { iframe: iframe, statusEl: statusEl, paneEl: paneEl, url: ui.url, proxying: false };
    uiRefs[pluginId] = ref;
    statusEl.textContent = uiStatusText(st);

    iframe.addEventListener('load', function () {
      if (ref.proxying) return;
      if (st.appliedMode === 'iframe' && !st.loaded) {
        markUi(pluginId, { loaded: true, status: 'loaded' });
      }
    });
    iframe.addEventListener('error', function () {
      if (st.appliedMode !== 'iframe' && st.appliedMode !== 'loading') return;
      markUi(pluginId, { appliedMode: 'error', status: 'error', loaded: false, error: 'iframe 加载失败' });
    });

    if (st.requestedMode === 'srcdoc') {
      proxyUrlPane(pluginId, 'mode=srcdoc');
    } else {
      markUi(pluginId, { appliedMode: 'iframe' });
      iframe.src = ui.url;
    }
  }

  function urlMatchesBlocked(blocked, url) {
    if (!blocked) return false;
    if (blocked === url) return true;
    try {
      var b = new URL(blocked);
      var u = new URL(url);
      return b.origin === u.origin;
    } catch (e) {
      return url.indexOf(blocked) === 0 || blocked.indexOf(url) === 0;
    }
  }

  function onCspViolation(ev) {
    var directive = String(ev.effectiveDirective || ev.violatedDirective || '');
    if (!/^(frame-src|child-src|default-src)$/.test(directive)) return;
    var blocked = String(ev.blockedURI || '');
    violations.push({
      directive: directive,
      blocked: blocked,
      at: now(),
      source: String(ev.sourceFile || ''),
      line: ev.lineNumber || 0,
    });
    if (violations.length > 40) violations.shift();
    Object.keys(uiRefs).forEach(function (pid) {
      var ref = uiRefs[pid];
      var st = uiStates[pid];
      if (!ref || !st || ref.proxying) return;
      if (!urlMatchesBlocked(blocked, ref.url)) return;
      if (st.appliedMode !== 'iframe' && st.appliedMode !== 'loading') return;
      st.violations = (st.violations || 0) + 1;
      proxyUrlPane(pid, 'CSP ' + directive + ' 拦截 ' + (blocked || ref.url));
    });
  }

  function select(pluginId) {
    if (!plugins.has(pluginId)) return false;
    activeId = pluginId;
    state.open = true;
    state.minimized = false;
    if (shellEl) {
      shellEl.classList.remove('cp-minimized');
      applyAppearance(plugins.get(pluginId));
      renderTabs();
      ensurePane(pluginId);
    }
    return true;
  }

  function setMinimized(minimized) {
    state.minimized = !!minimized;
    if (shellEl) shellEl.classList.toggle('cp-minimized', state.minimized);
  }

  // ---- 拖动：pointer events，按住标题栏或空白处；位置持久化 + 视口 clamp ----
  function readSavedPos() {
    try {
      var raw = window.localStorage.getItem(POS_STORAGE_KEY);
      if (!raw) return null;
      var v = JSON.parse(raw);
      if (v && typeof v.left === 'number' && typeof v.top === 'number' && isFinite(v.left) && isFinite(v.top)) {
        return { left: Math.round(v.left), top: Math.round(v.top) };
      }
    } catch (e) {
      // ignore
    }
    return null;
  }

  function savePos(p) {
    try {
      window.localStorage.setItem(POS_STORAGE_KEY, JSON.stringify({ left: Math.round(p.left), top: Math.round(p.top) }));
    } catch (e) {
      // ignore
    }
  }

  function measureCurrentSize() {
    if (!shellEl) return { w: 320, h: 60 };
    var target = !state.minimized
      ? shellEl.querySelector('.cp-window') || shellEl
      : shellEl.querySelector('.cp-launcher') || shellEl;
    var r = target.getBoundingClientRect();
    return { w: Math.max(0, Math.round(r.width)), h: Math.max(0, Math.round(r.height)) };
  }

  function clampPos(left, top, size) {
    var s = size || measureCurrentSize();
    var maxLeft = Math.max(0, window.innerWidth - s.w);
    var maxTop = Math.max(0, window.innerHeight - s.h);
    return {
      left: Math.min(Math.max(0, Math.round(left)), maxLeft),
      top: Math.min(Math.max(0, Math.round(top)), maxTop),
    };
  }

  function applyPos() {
    if (!hostEl) return;
    if (pos) {
      hostEl.style.left = pos.left + 'px';
      hostEl.style.top = pos.top + 'px';
      hostEl.style.right = 'auto';
    } else {
      hostEl.style.left = '';
      hostEl.style.top = DEFAULT_TOP + 'px';
      hostEl.style.right = DEFAULT_RIGHT + 'px';
    }
    if (shellEl) {
      shellEl.style.setProperty('--cp-pos-left', pos ? pos.left + 'px' : 'auto');
      shellEl.style.setProperty('--cp-pos-top', (pos ? pos.top : DEFAULT_TOP) + 'px');
      shellEl.style.setProperty('--cp-pos-right', pos ? 'auto' : DEFAULT_RIGHT + 'px');
    }
  }

  function restorePosition() {
    if (!pos) {
      var saved = readSavedPos();
      if (saved) {
        pos = saved;
        posSource = 'storage';
      }
    }
    if (pos) {
      var c = clampPos(pos.left, pos.top);
      if (c.left !== pos.left || c.top !== pos.top) {
        pos = c;
        posSource = 'clamped';
        savePos(pos);
      }
      applyPos();
    } else {
      applyPos();
    }
  }

  var DRAG_BLOCK_SELECTOR = 'button, input, textarea, select, option, a, label, iframe, ' +
    '[contenteditable="true"], [data-no-drag], [data-role="launcher"], [role="button"], [role="tab"], .cp-url-pane';

  function isDragBlocked(node) {
    try {
      return !!(node.matches && node.matches(DRAG_BLOCK_SELECTOR));
    } catch (e) {
      return false;
    }
  }

  function onDragMove(ev) {
    if (!drag || ev.pointerId !== drag.pointerId) return;
    var dx = ev.clientX - drag.startX;
    var dy = ev.clientY - drag.startY;
    if (!drag.active) {
      if (Math.abs(dx) < 3 && Math.abs(dy) < 3) return;
      drag.active = true;
      dragInfo.active = true;
      if (shellEl) {
        shellEl.classList.add('cp-dragging');
        try { shellEl.setPointerCapture(ev.pointerId); } catch (e) { /* ignore */ }
      }
      var sel = window.getSelection && window.getSelection();
      if (sel && sel.removeAllRanges) {
        try { sel.removeAllRanges(); } catch (e) { /* ignore */ }
      }
    }
    if (ev.cancelable) ev.preventDefault();
    var next = clampPos(drag.origLeft + dx, drag.origTop + dy, drag.size);
    dragInfo.lastDx = Math.round(next.left - drag.origLeft);
    dragInfo.lastDy = Math.round(next.top - drag.origTop);
    pos = next;
    applyPos();
  }

  function finishDrag(ev) {
    if (!drag) return;
    if (ev && ev.pointerId !== undefined && ev.pointerId !== drag.pointerId) return;
    var wasActive = drag.active;
    var pid = drag.pointerId;
    window.removeEventListener('pointermove', onDragMove, true);
    window.removeEventListener('pointerup', finishDrag, true);
    window.removeEventListener('pointercancel', finishDrag, true);
    if (shellEl) {
      shellEl.classList.remove('cp-dragging');
      try { shellEl.releasePointerCapture(pid); } catch (e) { /* ignore */ }
    }
    if (wasActive) {
      dragInfo.active = false;
      dragInfo.count += 1;
      if (pos) {
        savePos(pos);
        posSource = 'drag';
      }
      suppressClickUntil = now() + 60;
    }
    drag = null;
  }

  function onPointerDown(ev) {
    if (ev.button !== 0 || ev.isPrimary === false) return;
    if (drag) return;
    var path = typeof ev.composedPath === 'function' ? ev.composedPath() : [ev.target];
    var inWindow = false;
    for (var i = 0; i < path.length; i++) {
      var node = path[i];
      if (!node || node.nodeType !== 1) continue;
      if (isDragBlocked(node)) return;
      if (node.classList && node.classList.contains('cp-window')) {
        inWindow = true;
        break;
      }
    }
    if (!inWindow || !shellEl) return;
    var r = (shellEl.querySelector('.cp-window') || shellEl).getBoundingClientRect();
    drag = {
      pointerId: ev.pointerId,
      startX: ev.clientX,
      startY: ev.clientY,
      origLeft: r.left,
      origTop: r.top,
      size: { w: Math.round(r.width), h: Math.round(r.height) },
      active: false,
    };
    window.addEventListener('pointermove', onDragMove, true);
    window.addEventListener('pointerup', finishDrag, true);
    window.addEventListener('pointercancel', finishDrag, true);
  }

  function onSuppressClick(ev) {
    if (now() < suppressClickUntil) {
      ev.stopPropagation();
      ev.preventDefault();
    }
  }

  function onWindowResize() {
    if (!pos) return;
    var c = clampPos(pos.left, pos.top);
    if (c.left !== pos.left || c.top !== pos.top) {
      pos = c;
      posSource = 'clamped';
      savePos(pos);
      applyPos();
    }
  }

  function bindWindowListeners() {
    if (windowBound) return;
    windowBound = true;
    window.addEventListener('message', onWindowMessage);
    window.addEventListener('resize', onWindowResize);
    document.addEventListener('securitypolicyviolation', onCspViolation);
  }

  function escapeHtml(value) {
    return String(value == null ? '' : value).replace(/[&<>"']/g, function (ch) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch];
    });
  }

  function mount() {
    if (hostEl && hostEl.isConnected) return false;
    if (!document.body) return false;
    // stale host (e.g. page rewrite) — drop the reference, keep plugin registry/data.
    if (hostEl && !hostEl.isConnected) {
      hostEl = null;
      shadow = null;
      shellEl = null;
      tabsEl = null;
      bodyEl = null;
      activePane = null;
      uiRefs = {};
    }
    hostEl = document.createElement('div');
    hostEl.id = HOST_ID;
    hostEl.setAttribute('data-codex-plugins', 'host');
    hostEl.style.cssText = 'position:fixed;top:' + DEFAULT_TOP + 'px;right:' + DEFAULT_RIGHT + 'px;z-index:2147483000;pointer-events:none;';
    shadow = hostEl.attachShadow({ mode: 'open' });
    shadow.appendChild(buildShell());
    shellEl = shadow.querySelector('.cp-shell');
    tabsEl = shadow.querySelector('.cp-tabs');
    bodyEl = shadow.querySelector('.cp-body');
    shadow.addEventListener('pointerdown', onPointerDown);
    shadow.addEventListener('click', onSuppressClick, true);
    shellEl.classList.toggle('cp-minimized', state.minimized);
    var launcher = shadow.querySelector('[data-role="launcher"]');
    launcher.addEventListener('click', function () {
      setMinimized(false);
      state.open = true;
      if (activeId) ensurePane(activeId);
    });
    launcher.addEventListener('keydown', function (ev) {
      if (ev.key === 'Enter' || ev.key === ' ') {
        ev.preventDefault();
        launcher.click();
      }
    });
    var minBtn = shadow.querySelector('[data-role="minimize"]');
    minBtn.addEventListener('click', function () {
      setMinimized(true);
    });
    document.body.appendChild(hostEl);
    restorePosition();
    state.mountCount += 1;
    state.lastMountAt = now();
    if (activeId && plugins.has(activeId)) {
      applyAppearance(plugins.get(activeId));
      renderTabs();
      if (state.open) ensurePane(activeId);
    }
    return true;
  }

  function ensureMounted() {
    if (!hostEl || !hostEl.isConnected) return mount();
    return false;
  }

  function startObserver() {
    if (observer) return state.observerActive;
    try {
      observer = new MutationObserver(function (mutations) {
        if (hostEl && hostEl.isConnected) return;
        // 忽略我们自己刚挂上的那次变化，其余情况重挂。
        for (var i = 0; i < mutations.length; i++) {
          var added = mutations[i].addedNodes;
          for (var j = 0; j < added.length; j++) {
            if (added[j] === hostEl) return;
          }
        }
        ensureMounted();
      });
      observer.observe(document, { childList: true, subtree: true });
      state.observerActive = true;
    } catch (e) {
      state.observerActive = false;
    }
    return state.observerActive;
  }

  function pushData(pluginId, dataId, payload) {
    if (!plugins.has(pluginId)) return false;
    if (!dataStore.has(pluginId)) dataStore.set(pluginId, new Map());
    dataStore.get(pluginId).set(dataId, payload);
    var snapshot = dataListeners.slice();
    for (var i = 0; i < snapshot.length; i++) {
      var rec = snapshot[i];
      if (rec.pluginId === pluginId && rec.dataId === dataId) {
        try {
          rec.cb(payload);
        } catch (err) {
          recordError(pluginId, err);
        }
      }
    }
    return true;
  }

  function getRect() {
    if (!hostEl || !hostEl.isConnected) return null;
    var target = !state.minimized
      ? (shellEl && shellEl.querySelector('.cp-window')) || shellEl
      : (shellEl && shellEl.querySelector('.cp-launcher')) || shellEl;
    var r = target.getBoundingClientRect();
    var cs = window.getComputedStyle(hostEl);
    return {
      x: Math.round(r.x),
      y: Math.round(r.y),
      width: Math.round(r.width),
      height: Math.round(r.height),
      right: Math.round(r.right),
      bottom: Math.round(r.bottom),
      viewportWidth: window.innerWidth,
      viewportHeight: window.innerHeight,
      position: cs.position,
      topCss: cs.top,
      rightCss: cs.right,
      leftCss: cs.left,
      zIndex: cs.zIndex,
    };
  }

  function readText() {
    if (!activePane || !activePane.el || !activePane.el.shadowRoot) return '';
    var root = activePane.el.shadowRoot.querySelector('.cp-plugin-root');
    return root ? String(root.innerText || root.textContent || '').replace(/\s+/g, ' ').trim() : '';
  }

  function uiSnapshot() {
    var out = {};
    Object.keys(uiStates).forEach(function (pid) {
      var s = uiStates[pid];
      out[pid] = {
        url: s.url,
        requestedMode: s.requestedMode,
        appliedMode: s.appliedMode,
        status: s.status,
        error: s.error,
        fallbackReason: s.fallbackReason,
        loaded: s.loaded,
        violations: s.violations,
        at: s.at,
      };
    });
    return out;
  }

  function getState() {
    var dataKeys = {};
    dataStore.forEach(function (bucket, pid) {
      dataKeys[pid] = Array.from(bucket.keys());
    });
    var shellInfo = shellEl
      ? {
          theme: shellEl.dataset.theme || null,
          plugin: shellEl.dataset.plugin || null,
          width: shellEl.style.getPropertyValue('--cp-width') || null,
          accent: shellEl.style.getPropertyValue('--cp-accent') || null,
          radius: shellEl.style.getPropertyValue('--cp-radius') || null,
        }
      : null;
    var services = [];
    order.forEach(function (id) {
      var d = plugins.get(id) || {};
      if (d.service || d.ui) {
        services.push({
          id: id,
          baseUrl: d.service ? d.service.baseUrl || null : null,
          allow: d.service ? (d.service.allow || []).slice() : [],
          uiUrl: d.ui ? d.ui.url || null : null,
          uiMode: d.ui ? d.ui.mode || 'auto' : null,
        });
      }
    });
    return {
      version: VERSION,
      mounted: !!(hostEl && hostEl.isConnected),
      mountCount: state.mountCount,
      lastMountAt: state.lastMountAt,
      observerActive: state.observerActive,
      open: state.open,
      minimized: state.minimized,
      activeId: activeId,
      plugins: order.slice(),
      names: order.map(function (id) {
        return (plugins.get(id) || {}).name || id;
      }),
      panePlugin: activePane ? activePane.pluginId : null,
      paneCount: bodyEl ? bodyEl.querySelectorAll('.cp-pane').length : 0,
      tabCount: tabsEl ? tabsEl.querySelectorAll('.cp-tab').length : 0,
      dataKeys: dataKeys,
      requests: Object.assign({}, requests),
      errors: state.errors.slice(),
      shell: shellInfo,
      rect: getRect(),
      text: readText(),
      bridge: {
        queued: bridgeStats.queued,
        resolved: bridgeStats.resolved,
        failed: bridgeStats.failed,
        pending: pendingRequests.length,
        inflight: inflightRequests.size,
        lastError: bridgeStats.lastError ? Object.assign({}, bridgeStats.lastError) : null,
      },
      ui: uiSnapshot(),
      services: services,
      violations: violations.slice(),
      frameMessages: frameMessages.slice(),
      position: pos ? { left: pos.left, top: pos.top, source: posSource } : { left: null, top: null, source: 'default' },
      drag: { count: dragInfo.count, active: dragInfo.active, lastDx: dragInfo.lastDx, lastDy: dragInfo.lastDy },
    };
  }

  // ---- public API (used by plugins, the Node launcher and verify scripts) ----
  window[API] = {
    version: VERSION,
    registerPlugin: registerPlugin,
    configurePlugin: configurePlugin,
    pushData: pushData,
    select: select,
    minimize: function () {
      setMinimized(true);
    },
    restore: function () {
      setMinimized(false);
      state.open = true;
      if (activeId) ensurePane(activeId);
    },
    ensureMounted: ensureMounted,
    drainRequests: drainRequests,
    resolveRequest: resolveRequest,
    getState: getState,
    list: function () {
      return order.map(function (id) {
        var d = plugins.get(id) || {};
        return { id: id, name: d.name || id, icon: d.icon || '', description: d.description || '' };
      });
    },
  };

  function boot() {
    bindWindowListeners();
    startObserver();
    ensureMounted();
  }

  boot();

  // Safety net: React re-renders or a document rewrite can detach the host without
  // a MutationObserver callback; the tick re-mounts it and runs the active plugin's
  // optional onTick hook.
  tickTimer = setInterval(function () {
    ensureMounted();
    var def = currentPlugin();
    if (def && typeof def.onTick === 'function' && activePane && activePane.el && activePane.el.isConnected) {
      try {
        def.onTick(makeCtx(def.id));
      } catch (err) {
        recordError(def.id, err);
      }
    }
  }, 500);

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot, { once: true });
  }
})();
