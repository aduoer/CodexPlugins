// CodexPlugins panel host — injected into the Codex Desktop renderer over CDP.
// Self-contained IIFE: no imports, no external resources (page CSP blocks them).
//
// 第三方插件只要在宿主脚本之后执行，并调用：
//   window.__codexPluginsPanel.registerPlugin({ id, name, icon, appearance, css, html, onMount })
// 即可在右下角悬浮面板上增加一个自己的标签页，并自定义面板的主题色/圆角/宽度/字体。
(function () {
  'use strict';

  // Only mount in the top-level document, never in sub-frames.
  if (window.top !== window) return;

  var HOST_ID = 'codex-plugins-panel';
  var API = '__codexPluginsPanel';
  var VERSION = 1;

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
  var dataStore = new Map(); // pluginId -> { dataId -> payload }
  var dataListeners = []; // { pluginId, dataId, cb }
  var requests = {}; // "pluginId/dataId" -> request counter (read by Node supervisor)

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
    '  pointer-events: auto; position: absolute; top: 0; right: 0; cursor: pointer;',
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
    '  overflow: hidden; user-select: none; -webkit-user-select: none;',
    '}',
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

  function registerPlugin(def) {
    if (!def || typeof def !== 'object') throw new Error('registerPlugin: 需要插件定义对象');
    if (typeof def.id !== 'string' || !/^[a-z0-9][a-z0-9-]{0,40}$/i.test(def.id)) {
      throw new Error('registerPlugin: id 必须是字母数字短横线（1-40 字符）');
    }
    if (plugins.has(def.id)) return false; // 同 id 只注册一次（刷新重注入是幂等的）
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
    pane.__cpCleanup = cleanup;
    bodyEl.appendChild(pane);
    activePane = { pluginId: pluginId, el: pane, cleanup: cleanup };
    return activePane;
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
    }
    hostEl = document.createElement('div');
    hostEl.id = HOST_ID;
    hostEl.setAttribute('data-codex-plugins', 'host');
    hostEl.style.cssText = 'position:fixed;top:52px;right:12px;z-index:2147483000;pointer-events:none;';
    shadow = hostEl.attachShadow({ mode: 'open' });
    shadow.appendChild(buildShell());
    shellEl = shadow.querySelector('.cp-shell');
    tabsEl = shadow.querySelector('.cp-tabs');
    bodyEl = shadow.querySelector('.cp-body');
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
    var target = shellEl && !state.minimized ? shellEl.querySelector('.cp-window') || shellEl : shellEl;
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
      zIndex: cs.zIndex,
    };
  }

  function readText() {
    if (!activePane || !activePane.el || !activePane.el.shadowRoot) return '';
    var root = activePane.el.shadowRoot.querySelector('.cp-plugin-root');
    return root ? String(root.innerText || root.textContent || '').replace(/\s+/g, ' ').trim() : '';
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
    };
  }

  // ---- public API (used by plugins, the Node launcher and verify scripts) ----
  window[API] = {
    version: VERSION,
    registerPlugin: registerPlugin,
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
    getState: getState,
    list: function () {
      return order.map(function (id) {
        var d = plugins.get(id) || {};
        return { id: id, name: d.name || id, icon: d.icon || '', description: d.description || '' };
      });
    },
  };

  function boot() {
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
