// 插件模板：把它复制到 demo/plugins/<id>/ 改掉 id/name 即可成为新插件。
// 注意：loader 要求 registerPlugin 的 id 与 plugin.json 的 id 一致。
(function () {
  'use strict';

  var rootRef = null;

  window.__codexPluginsPanel.registerPlugin({
    id: 'my-plugin', // ← 与 plugin.json 的 id 改为同一个值
    name: '我的插件',
    icon: '✨',
    description: '一句话说明',
    appearance: {
      // theme: 'dark' | 'light' | 'glass' | 'neon'
      // accent / radius / width / height / font / background / foreground / border / shadow 都可选
      theme: 'dark',
      accent: '#38bdf8',
      radius: 14,
      width: 320,
    },
    css: [
      '.hello { padding: 8px 4px; }',
      '.hello-title { font-weight: 700; color: var(--cp-fg, #e5e7eb); }',
      '.hello-sub { margin-top: 4px; font-size: 11px; color: var(--cp-muted, #94a3b8); }',
    ].join('\n'),
    html: '<div class="hello"><div class="hello-title">你好，插件面板</div><div class="hello-sub">这里是插件自己的内容</div></div>',
    onMount: function (root, ctx) {
      // root: 插件自己的 Shadow DOM 根（隔离样式），ctx: 见 demo/README.md 的插件 API
      rootRef = root;
      // ctx.onData('health', (payload) => {...})  // 接收 plugin.json dataSources 推送的数据
      // ctx.request('health')                      // 让 Node supervisor 立刻重新探测
      // ctx.storage.get('key', fallback) / ctx.storage.set('key', value)  // 本机 localStorage
    },
    onTick: function (ctx) {
      // 面板处于前台时每 500ms 调用一次（可选）
      if (!rootRef) return;
    },
  });
})();
