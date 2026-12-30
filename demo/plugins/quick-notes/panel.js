// Example plugin: 便签。演示交互 + ctx.storage 持久化 + 自定义霓虹主题。
(function () {
  'use strict';

  var rootRef = null;

  function render() {
    if (!rootRef) return;
    var ta = rootRef.querySelector('[data-role="notes"]');
    var count = rootRef.querySelector('[data-role="count"]');
    if (ta && count) count.textContent = ta.value.length + ' 字';
  }

  window.__codexPluginsPanel.registerPlugin({
    id: 'quick-notes',
    name: '便签',
    icon: '📝',
    description: '随手记，存在本机',
    appearance: {
      theme: 'neon',
      accent: '#a78bfa',
      radius: 22,
      width: 330,
    },
    css: [
      '.notes-ta {',
      '  display: block; width: 100%; min-height: 120px; resize: vertical; outline: none;',
      '  background: rgba(255,255,255,.05); color: var(--cp-fg, #ede9fe);',
      '  border: 1px solid color-mix(in srgb, var(--cp-accent, #a78bfa) 40%, transparent);',
      '  border-radius: calc(var(--cp-radius, 22px) - 8px); padding: 8px 10px;',
      '  font: 13px/1.5 system-ui, -apple-system, "Segoe UI", "Microsoft YaHei", sans-serif;',
      '}',
      '.notes-ta:focus { border-color: var(--cp-accent, #a78bfa); box-shadow: 0 0 0 2px color-mix(in srgb, var(--cp-accent, #a78bfa) 25%, transparent); }',
      '.notes-foot { display: flex; align-items: center; justify-content: space-between; margin-top: 8px; font-size: 10px; color: var(--cp-muted, #a5b4fc); }',
      'button.notes-clear { appearance: none; cursor: pointer; border: 1px solid var(--cp-border, rgba(167,139,250,.55)); background: transparent; color: var(--cp-muted, #a5b4fc); font: 600 10px/1 inherit; padding: 4px 8px; border-radius: 6px; }',
      'button.notes-clear:hover { color: var(--cp-fg, #ede9fe); border-color: var(--cp-accent, #a78bfa); }',
    ].join('\n'),
    html: [
      '<textarea class="notes-ta" data-role="notes" placeholder="记点什么…（自动保存在本机）" spellcheck="false"></textarea>',
      '<div class="notes-foot"><span data-role="count">0 字</span><button type="button" class="notes-clear" data-role="clear">清空</button></div>',
    ].join(''),
    onMount: function (root, ctx) {
      rootRef = root;
      var ta = root.querySelector('[data-role="notes"]');
      var clear = root.querySelector('[data-role="clear"]');
      ta.value = ctx.storage.get('notes', '');
      render();
      ta.addEventListener('input', function () {
        ctx.storage.set('notes', ta.value);
        render();
      });
      clear.addEventListener('click', function () {
        ta.value = '';
        ctx.storage.set('notes', '');
        render();
        ta.focus();
      });
    },
  });
})();
