// Injected floating panel source (runs in the Codex renderer via CDP).
// Self-contained IIFE: no imports, no external resources (page CSP blocks them).
(function () {
  'use strict';

  // Only mount in the top-level document, never in sub-frames.
  if (window.top !== window) return;

  var PANEL_ID = 'codex-spike-panel';
  var VERSION = 1;

  if (window.__codexSpikePanel && window.__codexSpikePanel.version === VERSION) {
    window.__codexSpikePanel.ensureMounted();
    return;
  }

  var state = {
    version: VERSION,
    injectedAt: Date.now(),
    probes: null, // { at:number, results: ProbeResult[] }
    probeRequestId: 0,
    probeRequestedAt: 0,
    mountCount: 0,
    lastMountAt: 0,
    observerActive: false,
  };

  var host = null;
  var observer = null;
  var clockTimer = null;

  function pad2(n) {
    return String(n).padStart(2, '0');
  }

  function fmtClock(d) {
    return (
      d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate()) +
      ' ' + pad2(d.getHours()) + ':' + pad2(d.getMinutes()) + ':' + pad2(d.getSeconds())
    );
  }

  function fmtTime(ts) {
    var d = new Date(ts);
    return pad2(d.getHours()) + ':' + pad2(d.getMinutes()) + ':' + pad2(d.getSeconds());
  }

  function esc(value) {
    return String(value == null ? '' : value).replace(/[&<>"']/g, function (ch) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch];
    });
  }

  function shortLabel(url) {
    try {
      var u = new URL(url);
      return u.host + (u.pathname === '/' ? '' : u.pathname);
    } catch (e) {
      return String(url);
    }
  }

  function isPending() {
    return state.probeRequestedAt > 0 && (!state.probes || state.probes.at < state.probeRequestedAt);
  }

  function renderProbeRow(r) {
    var online = r.reachable && r.ok;
    var status = online ? '在线' : (r.reachable ? '响应 ' + r.status : '离线');
    var cls = online ? 'ok' : (r.reachable ? 'warn' : 'down');
    var detail;
    if (online) {
      detail = [String(r.status), r.latencyMs + ' ms', r.detail || ''].filter(Boolean).join(' · ');
    } else if (r.reachable) {
      detail = ['HTTP ' + r.status, r.latencyMs + ' ms'].join(' · ');
    } else {
      detail = r.error || 'unreachable';
    }
    return (
      '<div class="probe">' +
        '<span class="badge ' + cls + '">' + esc(status) + '</span>' +
        '<span class="target" title="' + esc(r.url) + '">' + esc(shortLabel(r.url)) + '</span>' +
        '<span class="detail" title="' + esc(detail) + '">' + esc(detail) + '</span>' +
      '</div>'
    );
  }

  var CARD_CSS = [
    '.card {',
    '  all: initial; display: block;',
    '  box-sizing: border-box; width: 330px; padding: 10px 12px 12px;',
    '  background: rgba(15, 23, 42, 0.94); color: #e5e7eb;',
    '  border: 1px solid rgba(148, 163, 184, 0.35); border-radius: 12px;',
    '  box-shadow: 0 10px 30px rgba(0, 0, 0, 0.35);',
    '  font: 12px/1.45 system-ui, -apple-system, "Segoe UI", sans-serif;',
    '  user-select: none; -webkit-user-select: none;',
    '  pointer-events: auto;',
    '}',
    '.head { display: flex; align-items: center; justify-content: space-between; margin-bottom: 8px; }',
    '.title { font-size: 12px; font-weight: 600; letter-spacing: 0.02em; color: #f8fafc; }',
    '.tag { font-size: 10px; padding: 1px 6px; border-radius: 999px; background: rgba(56, 189, 248, 0.18); color: #7dd3fc; border: 1px solid rgba(56, 189, 248, 0.35); }',
    '.row { display: flex; align-items: baseline; justify-content: space-between; gap: 8px; padding: 3px 0; }',
    '.k { color: #94a3b8; flex: none; }',
    '.clock { font-variant-numeric: tabular-nums; color: #f1f5f9; font-weight: 500; }',
    '.probes { margin-top: 4px; padding-top: 6px; border-top: 1px solid rgba(148, 163, 184, 0.22); }',
    '.probe { display: grid; grid-template-columns: auto 1fr; gap: 1px 8px; padding: 5px 0; align-items: center; }',
    '.badge { font-size: 10px; font-weight: 600; padding: 1px 6px; border-radius: 4px; white-space: nowrap; }',
    '.badge.ok { background: rgba(34, 197, 94, 0.2); color: #86efac; }',
    '.badge.warn { background: rgba(234, 179, 8, 0.2); color: #fde047; }',
    '.badge.down { background: rgba(239, 68, 68, 0.2); color: #fca5a5; }',
    '.target { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: #e2e8f0; }',
    '.detail { grid-column: 1 / -1; color: #94a3b8; font-size: 11px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }',
    '.muted { color: #94a3b8; }',
    '.foot { display: flex; align-items: center; gap: 8px; margin-top: 8px; padding-top: 8px; border-top: 1px solid rgba(148, 163, 184, 0.22); }',
    'button {',
    '  appearance: none; cursor: pointer; flex: none; padding: 4px 10px; border-radius: 6px;',
    '  border: 1px solid rgba(56, 189, 248, 0.5); background: rgba(56, 189, 248, 0.16);',
    '  color: #e0f2fe; font: inherit; font-weight: 600;',
    '}',
    'button:hover:not(:disabled) { background: rgba(56, 189, 248, 0.28); }',
    'button:disabled { cursor: default; opacity: 0.65; }',
    '.meta { color: #94a3b8; font-size: 10px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }',
  ].join('\n');

  function buildCardHtml() {
    return (
      '<div class="card" role="region" aria-label="Codex Spike 悬浮面板" data-codex-spike="card">' +
        '<div class="head"><span class="title">Codex Spike · 悬浮面板</span><span class="tag">CDP</span></div>' +
        '<div class="row"><span class="k">本地时间</span><span class="clock" data-role="clock">--</span></div>' +
        '<div class="probes" data-role="probes"><div class="probe muted">等待本地服务探测…</div></div>' +
        '<div class="foot">' +
          '<button type="button" data-role="probe-btn">立即探测</button>' +
          '<span class="meta" data-role="meta"></span>' +
        '</div>' +
      '</div>'
    );
  }

  function createHost() {
    var el = document.createElement('div');
    el.id = PANEL_ID;
    el.setAttribute('data-codex-spike', 'panel');
    el.style.cssText = 'position:fixed;top:52px;right:12px;z-index:90;pointer-events:none;';
    var shadow = el.attachShadow({ mode: 'open' });
    shadow.innerHTML = '<style>' + CARD_CSS + '</style>' + buildCardHtml();
    var btn = shadow.querySelector('[data-role="probe-btn"]');
    btn.addEventListener('click', function () {
      state.probeRequestedAt = Date.now();
      state.probeRequestId += 1;
      render();
      setTimeout(function () {
        render();
      }, 3500);
    });
    return el;
  }

  function render() {
    if (!host || !host.isConnected || !host.shadowRoot) return;
    var shadow = host.shadowRoot;
    var clock = shadow.querySelector('[data-role="clock"]');
    if (clock) clock.textContent = fmtClock(new Date());

    var probesEl = shadow.querySelector('[data-role="probes"]');
    if (probesEl) {
      if (!state.probes) {
        probesEl.innerHTML = '<div class="probe muted">等待本地服务探测…</div>';
      } else if (!state.probes.results || state.probes.results.length === 0) {
        probesEl.innerHTML = '<div class="probe muted">未配置探测目标</div>';
      } else {
        probesEl.innerHTML = state.probes.results.map(renderProbeRow).join('');
      }
    }

    var meta = shadow.querySelector('[data-role="meta"]');
    if (meta) {
      meta.textContent = state.probes
        ? '数据 ' + fmtTime(state.probes.at) + ' · 挂载 #' + state.mountCount
        : '已注入 · 挂载 #' + state.mountCount;
    }

    var btn = shadow.querySelector('[data-role="probe-btn"]');
    if (btn) {
      var pending = isPending();
      btn.textContent = pending ? '探测中…' : '立即探测';
      btn.disabled = pending;
    }
  }

  function mount() {
    if (host && host.isConnected) return false;
    if (!document.body) return false;
    host = createHost();
    document.body.appendChild(host);
    state.mountCount += 1;
    state.lastMountAt = Date.now();
    render();
    return true;
  }

  function ensureMounted() {
    if (!host || !host.isConnected) {
      return mount();
    }
    return true;
  }

  function startObserver() {
    if (observer) return state.observerActive;
    try {
      observer = new MutationObserver(function () {
        if (!host || !host.isConnected) {
          ensureMounted();
        }
      });
      observer.observe(document, { childList: true, subtree: true });
      state.observerActive = true;
    } catch (e) {
      state.observerActive = false;
    }
    return state.observerActive;
  }

  function getRect() {
    if (!host || !host.isConnected) return null;
    var r = host.getBoundingClientRect();
    var cs = window.getComputedStyle(host);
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
      top: cs.top,
      rightCss: cs.right,
      zIndex: cs.zIndex,
    };
  }

  function getState() {
    var shadow = host && host.shadowRoot;
    return {
      version: VERSION,
      injectedAt: state.injectedAt,
      probes: state.probes,
      probeRequestId: state.probeRequestId,
      probeRequestedAt: state.probeRequestedAt,
      mountCount: state.mountCount,
      lastMountAt: state.lastMountAt,
      observerActive: state.observerActive,
      mounted: !!(host && host.isConnected),
      hostParent: host && host.parentNode ? host.parentNode.nodeName : null,
      rect: getRect(),
      panelText: shadow
        ? (function () {
            var card = shadow.querySelector('.card') || shadow;
            var raw = card.innerText || card.textContent || '';
            return raw.replace(/\s+/g, ' ').trim();
          })()
        : '',
    };
  }

  window.__codexSpikePanel = {
    version: VERSION,
    ensureMounted: ensureMounted,
    updateProbe: function (payload) {
      state.probes = payload && typeof payload === 'object' ? payload : null;
      render();
      return true;
    },
    getState: getState,
  };

  function boot() {
    startObserver();
    ensureMounted();
    render();
  }

  boot();

  // Safety net: if React or a document rewrite ever detaches the host without a
  // MutationObserver callback, the clock tick re-mounts it and refreshes the clock.
  clockTimer = setInterval(function () {
    ensureMounted();
    render();
  }, 500);

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot, { once: true });
  }
})();
