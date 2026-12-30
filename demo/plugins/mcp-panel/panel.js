// Example plugin: 由本地 MCP HTTP 服务提供的面板页面（ui.type = url）。
// host.js 按 ui.url 渲染 iframe；无 CSP 时直接加载，被 CSP 拦截时
// 自动回退为 Node 侧代理抓取 HTML 的 srcdoc 渲染。
// 页面内可通过 window.parent.postMessage({ __codexPluginFrame: true, ... })
// 向面板插件发送事件，插件用 ctx.onFrameMessage(cb) 接收。
(function () {
  'use strict';

  var UI = {
    type: 'url',
    url: 'http://127.0.0.1:23102/panel',
    mode: 'auto',
    title: 'MCP 服务面板',
    height: 300,
  };

  var rootRef = null;

  function renderNote(text) {
    var el = rootRef && rootRef.querySelector('[data-role="ui-note"]');
    if (el) el.textContent = text;
  }

  window.__codexPluginsPanel.registerPlugin({
    id: 'mcp-panel',
    name: 'MCP 面板',
    icon: '🖼️',
    description: '本地 HTTP 服务提供的 URL 面板',
    appearance: {
      theme: 'glass',
      accent: '#f59e0b',
      radius: 14,
      width: 420,
    },
    ui: UI,
    css: [
      '.panel-note { font-size: 11px; color: var(--cp-muted, #94a3b8); margin-top: 8px; }',
    ].join('\n'),
    html: [
      '<div class="panel-note" data-role="ui-note">等待服务面板…</div>',
    ].join(''),
    onMount: function (root, ctx) {
      rootRef = root;
      ctx.onFrameMessage(function (msg) {
        if (msg && msg.type === 'panel-ready') {
          renderNote('面板已就绪 (' + msg.type + ')');
        }
      });
    },
  });
})();
