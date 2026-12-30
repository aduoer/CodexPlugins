// Example plugin: 本地 MCP HTTP 服务（service 段声明）。
// Node 侧按 plugin.json 的 service 段轮询 health/items 并通过 pushData 推送；
// 面板内的请求不直接 fetch，而是走 ctx.service.get/post → Node 侧 CSP 桥转发。
(function () {
  'use strict';

  var SERVICE = {
    baseUrl: 'http://127.0.0.1:23102',
    healthPath: '/api/health',
    allow: ['GET /api/*', 'POST /api/echo'],
    timeoutMs: 8000,
  };

  var rootRef = null;
  var ctxRef = null;

  function esc(v) {
    return String(v == null ? '' : v).replace(/[&<>"']/g, function (ch) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch];
    });
  }

  function renderHealth(payload) {
    var el = rootRef && rootRef.querySelector('[data-role="health"]');
    if (!el) return;
    if (!payload) {
      el.textContent = '等待健康检查…';
      return;
    }
    if (payload.ok && payload.data) {
      el.textContent = '服务 ' + (payload.data.status || 'ok') + ' · v' + (payload.data.version || '?');
    } else if (payload.reachable) {
      el.textContent = 'HTTP ' + payload.status + ' · ' + (payload.detail || '');
    } else {
      el.textContent = '离线 · ' + (payload.error || 'unreachable');
    }
  }

  function renderItems(payload) {
    var el = rootRef && rootRef.querySelector('[data-role="items"]');
    if (!el) return;
    if (!payload) {
      el.textContent = '等待条目推送…';
      return;
    }
    if (payload.ok && payload.data && Array.isArray(payload.data.items)) {
      el.textContent = payload.data.items.join(', ');
    } else if (payload.reachable) {
      el.textContent = 'HTTP ' + payload.status + ' · ' + (payload.detail || '');
    } else {
      el.textContent = '离线 · ' + (payload.error || 'unreachable');
    }
  }

  function setResult(role, text, ok) {
    var el = rootRef && rootRef.querySelector('[data-role="' + role + '"]');
    if (!el) return;
    el.textContent = text;
    el.className = 'mcp-result ' + (ok ? 'ok' : 'err');
  }

  function onEchoClick() {
    var input = rootRef.querySelector('[data-role="echo-input"]');
    var msg = input ? input.value.trim() : '';
    if (!msg) msg = 'hello bridge';
    setResult('echo-result', '请求中…', true);
    ctxRef.service
      .post('/api/echo', { msg: msg })
      .then(function (res) {
        var body = res && res.data ? res.data : {};
        setResult('echo-result', 'echo: ' + (body.echo == null ? JSON.stringify(body) : body.echo), true);
      })
      .catch(function (err) {
        setResult('echo-result', '失败 [' + (err && err.code) + '] ' + (err && err.message ? err.message : String(err)), false);
      });
  }

  function onDenyClick() {
    setResult('deny-result', '请求中…', true);
    ctxRef.service
      .get('/admin/secret')
      .then(function () {
        setResult('deny-result', '意外通过：请求未被白名单拦住', false);
      })
      .catch(function (err) {
        setResult('deny-result', '已拒绝 [' + (err && err.code) + '] ' + (err && err.message ? err.message : String(err)), false);
      });
  }

  window.__codexPluginsPanel.registerPlugin({
    id: 'mcp-service',
    name: 'MCP 服务',
    icon: '🔗',
    description: '本地 MCP HTTP 服务（数据推送 + 请求桥）',
    appearance: {
      theme: 'light',
      accent: '#0ea5e9',
      radius: 16,
      width: 360,
    },
    service: SERVICE,
    css: [
      '.mcp-block { margin-bottom: 8px; }',
      '.mcp-label { font-size: 10px; font-weight: 700; letter-spacing: .04em; text-transform: uppercase; color: var(--cp-muted, #64748b); }',
      '.mcp-value { font-size: 12px; color: var(--cp-fg, #0f172a); word-break: break-all; font-variant-numeric: tabular-nums; }',
      '.mcp-row { display: flex; gap: 6px; align-items: center; margin-top: 4px; }',
      'input.mcp-input { flex: 1; min-width: 0; border: 1px solid var(--cp-border, rgba(15,23,42,.18)); background: transparent; color: var(--cp-fg, #0f172a); border-radius: 6px; padding: 4px 7px; font: 12px/1.4 inherit; }',
      'button.mcp-btn { appearance: none; cursor: pointer; border: 1px solid color-mix(in srgb, var(--cp-accent, #0ea5e9) 55%, transparent); background: color-mix(in srgb, var(--cp-accent, #0ea5e9) 14%, transparent); color: var(--cp-fg, #0f172a); font: 600 11px/1 inherit; padding: 5px 9px; border-radius: 7px; white-space: nowrap; }',
      'button.mcp-btn:hover { background: color-mix(in srgb, var(--cp-accent, #0ea5e9) 26%, transparent); }',
      '.mcp-result { margin-top: 4px; font-size: 11px; word-break: break-all; }',
      '.mcp-result.ok { color: #0369a1; }',
      '.mcp-result.err { color: #b91c1c; }',
    ].join('\n'),
    html: [
      '<div class="mcp-block"><div class="mcp-label">health</div><div class="mcp-value" data-role="health">等待健康检查…</div></div>',
      '<div class="mcp-block"><div class="mcp-label">items</div><div class="mcp-value" data-role="items">等待条目推送…</div></div>',
      '<div class="mcp-block">',
      '  <div class="mcp-label">POST /api/echo（走 CSP 桥）</div>',
      '  <div class="mcp-row"><input class="mcp-input" data-role="echo-input" type="text" value="hello bridge" aria-label="echo 消息"><button type="button" class="mcp-btn" data-role="echo-btn">发送</button></div>',
      '  <div class="mcp-result" data-role="echo-result">尚未请求</div>',
      '</div>',
      '<div class="mcp-block">',
      '  <div class="mcp-label">GET /admin/secret（白名单外）</div>',
      '  <div class="mcp-row"><button type="button" class="mcp-btn" data-role="deny-btn">尝试请求</button></div>',
      '  <div class="mcp-result" data-role="deny-result">尚未请求</div>',
      '</div>',
    ].join(''),
    onMount: function (root, ctx) {
      rootRef = root;
      ctxRef = ctx;
      var echoBtn = root.querySelector('[data-role="echo-btn"]');
      var denyBtn = root.querySelector('[data-role="deny-btn"]');
      if (echoBtn) echoBtn.addEventListener('click', onEchoClick);
      if (denyBtn) denyBtn.addEventListener('click', onDenyClick);
      renderHealth(ctx.data('health'));
      renderItems(ctx.data('items'));
      ctx.onData('health', renderHealth);
      ctx.onData('items', renderItems);
    },
  });
})();
