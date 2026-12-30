// Example plugin: 时钟。
// 只用 html/css + onMount/onTick，不申请任何本地数据源。
(function () {
  'use strict';

  var rootRef = null;

  function pad(n) {
    return String(n).padStart(2, '0');
  }

  function fmtClock(d) {
    return pad(d.getHours()) + ':' + pad(d.getMinutes()) + ':' + pad(d.getSeconds());
  }

  function fmtDate(d) {
    return d.getFullYear() + ' 年 ' + (d.getMonth() + 1) + ' 月 ' + d.getDate() + ' 日 · 周' + '日一二三四五六'[d.getDay()];
  }

  function render() {
    if (!rootRef) return;
    var d = new Date();
    var clock = rootRef.querySelector('[data-role="clock"]');
    var date = rootRef.querySelector('[data-role="date"]');
    if (clock) clock.textContent = fmtClock(d);
    if (date) date.textContent = fmtDate(d);
  }

  window.__codexPluginsPanel.registerPlugin({
    id: 'clock',
    name: '时钟',
    icon: '🕒',
    description: '本地时间与日期',
    appearance: {
      theme: 'dark',
      accent: '#38bdf8',
      radius: 14,
      width: 280,
    },
    css: [
      '.clock-wrap { text-align: center; padding: 10px 4px 6px; }',
      '.clock-time { font-size: 30px; font-weight: 700; letter-spacing: .02em; font-variant-numeric: tabular-nums; color: var(--cp-fg, #e5e7eb); line-height: 1.1; }',
      '.clock-date { margin-top: 6px; font-size: 11px; color: var(--cp-muted, #94a3b8); }',
      '.clock-foot { margin-top: 10px; padding-top: 8px; border-top: 1px solid color-mix(in srgb, var(--cp-border, rgba(148,163,184,.35)) 70%, transparent); font-size: 10px; color: var(--cp-muted, #94a3b8); text-align: center; }',
    ].join('\n'),
    html: [
      '<div class="clock-wrap">',
      '  <div class="clock-time" data-role="clock">--:--:--</div>',
      '  <div class="clock-date" data-role="date">--</div>',
      '</div>',
      '<div class="clock-foot">示例插件 · clock</div>',
    ].join(''),
    onMount: function (root) {
      rootRef = root;
      render();
    },
    onTick: function () {
      render();
    },
  });
})();
