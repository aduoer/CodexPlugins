# CodexPlugins

专攻 Codex 桌面端（Codex Desktop，Electron）插件 / 悬浮窗外挂 的调研、开发与交互设计。

## 目标
- 在 Codex 原生体验里挂上本地服务与自定义面板（悬浮窗形式）
- 调研 Codex Desktop 自带插件机制（`app/resources/plugins`、`plugin-signatures`）以及外部注入方案（CDP / WebSocket / asar patch）
- 参考 [Ghost64847/WorkDaddy](https://github.com/Ghost64847/WorkDaddy)（WorkBuddy / CodeBuddy 桌面端增强层，CDP 注入悬浮面板）的思路

## Demo：CDP 注入的可插拔插件面板（`demo/`）
- 宿主 `demo/host.js` 被注入 Codex 渲染进程，在 `body` 上挂一个 `position:fixed` 的 Shadow DOM 悬浮面板（右上角，可收起成悬浮球）
- 第三方开发者只写一个插件目录（`plugin.json` + `panel.js`），调用 `window.__codexPluginsPanel.registerPlugin({...})` 就能加一个自己的标签页，并用 `appearance` 自定义整个面板的主题、配色、圆角、宽度、字体
- 示例插件：`clock`（时钟，深色紧凑卡片）、`service-ping`（本地 HTTP 探测，玻璃主题）、`quick-notes`（便签，霓虹紫主题，本地持久化）
- 页面 CSP 禁止页面内 fetch/外链脚本：所以由 Node 侧探测本地服务，再经 CDP `pushData` 推给面板
- 详情、插件 API 和运行方式见 [`demo/README.md`](demo/README.md)；浏览器里直接看效果：打开 `demo/preview.html`
- 自检：`node demo/verify.mjs`（无头 Chrome 走真实 CDP 注入路径，最近一次 23/23 PASS，截图在 `demo/screenshots/`）

```bash
node demo/local-service.mjs     # 终端 A：本地探测服务 127.0.0.1:23101
node demo/codex-panel.mjs       # 终端 B：启动/附着 Codex 并注入插件面板
```

## 调研与可行性验证（`spike/`、`docs/`）
- `spike/`：Bravo 的 CDP 注入悬浮窗最小验证（`cdp-inject.mjs`、`panel.js`、`verify.mjs`、证据在 `spike/evidence/`）
- `docs/feasibility.md`：可行性报告（19/19 PASS，三种启动场景）
- `docs/anchors.md`：Codex 26.1215 页面挂载锚点与风险
- `docs/review.md`：独立评审

## 军团
squad `codex-plugins`：commander Alpha（Alma）、scout Foxtrot、engineer Bravo/Charlie/Delta、reviewer Echo。
