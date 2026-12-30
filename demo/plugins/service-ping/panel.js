// Example plugin: 本地服务探测。
// manifest 的 dataSources 声明要探测的 URL；Node 侧探测后调用
// window.__codexPluginsPanel.pushData(pluginId, dataId, payload) 把结果推进来。
// 插件自身不 fetch（Codex 页面 CSP 禁止页面内直连本地服务）。
(function () {
  'use strict';

  var rootRef = null;
  var lastPayload = null;
  var pending = false;

  function esc(v) {
    return String(v == null ? '' : v).replace(/[&<>"']/g, function (ch) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch];
    });
  }

  function shortUrl(url) {
    try {
      var u = new URL(url);
      return u.host + (u.pathname === '/' ? '' : u.pathname);
    } catch (e) {
      return String(url);
    }
  }

  function render() {
    if (!rootRef) return;
    var badge = rootRef.querySelector('[data-role="badge"]');
    var detail = rootRef.querySelector('[data-role="detail"]');
    var meta = rootRef.querySelector('[data-role="meta"]');
    var btn = rootRef.querySelector('[data-role="probe-btn"]');
    var target = rootRef.querySelector('[data-role="target"]');
    if (!badge) return;

    if (btn) {
      btn.disabled = pending;
      btn.textContent = pending ? '探测中…' : '立即探测';
    }
    if (!lastPayload) {
      badge.textContent = '等待探测';
      badge.className = 'ping-badge wait';
      detail.textContent = '还没有收到 Node 侧推送的结果';
      if (meta) meta.textContent = '—';
      return;
    }
    if (target) target.textContent = shortUrl(lastPayload.url);
    var online = lastPayload.reachable && lastPayload.ok;
    if (online) {
      badge.textContent = '在线';
      badge.className = 'ping-badge ok';
      detail.textContent = 'HTTP ' + lastPayload.status + ' · ' + lastPayload.latencyMs + ' ms' + (lastPayload.detail ? ' · ' + lastPayload.detail : '');
    } else if (lastPayload.reachable) {
      badge.textContent = '响应 ' + lastPayload.status;
      badge.className = 'ping-badge warn';
      detail.textContent = 'HTTP ' + lastPayload.status + ' · ' + lastPayload.latencyMs + ' ms';
    } else {
      badge.textContent = '离线';
      badge.className = 'ping-badge down';
      detail.textContent = lastPayload.error || 'unreachable';
    }
    if (meta && lastPayload.checkedAt) {
      var t = new Date(lastPayload.checkedAt);
      meta.textContent = '检查于 ' + t.toLocaleTimeString('zh-CN', { hour12: false });
    }
    pending = false;
    var btn2 = rootRef.querySelector('[data-role="probe-btn"]');
    if (btn2) {
      btn2.disabled = false;
      btn2.textContent = '立即探测';
    }
  }

  window.__codexPluginsPanel.registerPlugin({
    id: 'service-ping',
    name: '本地服务',
    icon: '📡',
    description: '本地 HTTP 健康检查',
    appearance: {
      theme: 'glass',
      accent: '#34d399',
      radius: 18,
      width: 340,
    },
    css: [
      '.ping-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-bottom: 8px; }',
      '.ping-target { font-size: 11px; color: var(--cp-muted, #94a3b8); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }',
      '.ping-badge { font-size: 10px; font-weight: 700; padding: 2px 8px; border-radius: 999px; white-space: nowrap; }',
      '.ping-badge.ok { background: rgba(52,211,153,.2); color: #6ee7b7; border: 1px solid rgba(52,211,153,.45); }',
      '.ping-badge.warn { background: rgba(234,179,8,.2); color: #fde047; border: 1px solid rgba(234,179,8,.45); }',
      '.ping-badge.down { background: rgba(239,68,68,.2); color: #fca5a5; border: 1px solid rgba(239,68,68,.45); }',
      '.ping-badge.wait { background: rgba(148,163,184,.18); color: var(--cp-muted, #94a3b8); border: 1px solid var(--cp-border, rgba(148,163,184,.35)); }',
      '.ping-detail { font-size: 11px; color: var(--cp-fg, #e5e7eb); font-variant-numeric: tabular-nums; word-break: break-all; }',
      '.ping-foot { display: flex; align-items: center; gap: 8px; margin-top: 10px; padding-top: 8px; border-top: 1px solid color-mix(in srgb, var(--cp-border, rgba(255,255,255,.24)) 65%, transparent); }',
      'button.ping-btn { appearance: none; cursor: pointer; border: 1px solid color-mix(in srgb, var(--cp-accent, #34d399) 55%, transparent); background: color-mix(in srgb, var(--cp-accent, #34d399) 18%, transparent); color: var(--cp-fg, #f1f5f9); font: 600 11px/1 inherit; padding: 5px 10px; border-radius: 7px; }',
      'button.ping-btn:hover:not(:disabled) { background: color-mix(in srgb, var(--cp-accent, #34d399) 30%, transparent); }',
      'button.ping-btn:disabled { opacity: .6; cursor: default; }',
      '.ping-meta { font-size: 10px; color: var(--cp-muted, #94a3b8); margin-left: auto; }',
    ].join('\n'),
    html: [
      '<div class="ping-head">',
      '  <span class="ping-target" data-role="target">127.0.0.1:23101/api/health</span>',
      '  <span class="ping-badge wait" data-role="badge">等待探测</span>',
      '</div>',
      '<div class="ping-detail" data-role="detail">还没有收到 Node 侧推送的结果</div>',
      '<div class="ping-foot">',
      '  <button type="button" class="ping-btn" data-role="probe-btn">立即探测</button>',
      '  <span class="ping-meta" data-role="meta">—</span>',
      '</div>',
    ].join(''),
    onMount: function (root, ctx) {
      rootRef = root;
      var btn = root.querySelector('[data-role="probe-btn"]');
      btn.addEventListener('click', function () {
        pending = true;
        render();
        ctx.request('health'); // supervisor 看到计数变化会立刻重新探测
        setTimeout(function () {
          pending = false;
          render();
        }, 3500);
      });
      var initial = ctx.data('health');
      if (initial) lastPayload = initial;
      render();
      ctx.onData('health', function (payload) {
        lastPayload = payload;
        pending = false;
        render();
      });
    },
  });
})();
