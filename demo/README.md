# CodexPlugins 插件面板 Demo

把 Codex Desktop 的 CDP 注入悬浮窗做成一个**可插拔面板**：第三方开发者只要写一个插件目录，就能在悬浮面板上加一个自己的标签页，并自定义这个面板长什么样（主题/配色/圆角/宽度/字体/内容）。

宿主仍是 Codex Desktop 的渲染进程，全程不改安装包、不改签名：启动时多带 `--remote-debugging-port`，Node 守护进程经 CDP 注入 `host.js` + 各插件入口。

![时钟插件](screenshots/plugin-clock.png)
![本地服务插件](screenshots/plugin-service-ping.png)
![便签插件](screenshots/plugin-quick-notes.png)

## 快速开始

前置：Node ≥ 22（零 npm 依赖，用内置 `fetch` / `WebSocket`）。

### 1. 不启动 Codex 的浏览器预览

直接双击打开 `demo/preview.html`（或起个静态服务）。它加载的是和实际注入**同一份** `host.js` + 插件入口，只是数据推送换成了页面里的模拟数据。右上角就是悬浮面板。

### 2. 注入真实 Codex Desktop

```bash
node demo/local-service.mjs        # 终端 A：127.0.0.1:23101 的本地探测服务（给「本地服务」插件当数据源）
node demo/codex-panel.mjs          # 终端 B：启动/附着 Codex 并注入面板（Ctrl+C 退出守护）
```

- Codex 已在运行但没开调试端口时，默认会结束它并只带 `--remote-debugging-port=9333` 重启一次（和 `spike/` 的约定一致）；不想这样用 `--no-restart`。
- 只连接已在监听端口的客户端（不启动/不重启）：`node demo/codex-panel.mjs --attach --port 9334`。
- 注入一次就退出：`--once`。换插件目录：`--plugin-dir <dir>`。

### 3. 自检（不碰真实 Codex）

```bash
node demo/verify.mjs
```

它起一台无头 Chrome（页面内容就是 `preview.html`）充当被注入的 Electron 页面，用完全相同的 CDP 路径（`codex-panel.mjs --attach --once`）注入，再驱动面板交互并截图到 `demo/screenshots/`。

最近一次结果：**23/23 PASS**，覆盖：

- CLI 注入成功、3 个插件全部注册、面板挂载、同版本去重（不重复挂载 host）
- 每个插件自己的 `appearance` 生效（clock=dark/280px/#38bdf8，service-ping=glass/340px/#34d399，quick-notes=neon/330px/22px 圆角）
- 节点侧推送的 dataSources 探测结果到达插件（「在线 HTTP 200」）
- 点「立即探测」让 requests 计数 +1（supervisor 立刻重测）
- 便签输入更新 + 写入 localStorage
- 点击标签切换插件、收起为悬浮球 / 展开
- 宿主节点被页面移除后自动重挂（MutationObserver + 500ms 安全网，mountCount 1→2）
- 刷新页面后 `Page.addScriptToEvaluateOnNewDocument` 自动重注入

## 结构

```
demo/
├── host.js            注入到页面里的面板宿主（Shadow DOM + 插件注册表 + 面板壳）
├── loader.mjs         扫描插件目录，拼成一个注入脚本，收集 dataSources
├── codex-panel.mjs    CLI：启动/附着 Codex → 注入 → 守护循环推数据
├── local-service.mjs  回环探测服务（复用 spike/local-service.mjs）
├── preview.html       浏览器预览页
├── verify.mjs         无头 Chrome 端到端自检（写 screenshots/）
├── plugin-template/   新插件模板（复制到 plugins/<id>/ 改 id 就能用）
└── plugins/
    ├── clock/         示例：只写 html/css + onTick
    ├── service-ping/  示例：dataSources + ctx.onData + ctx.request
    └── quick-notes/   示例：交互 + ctx.storage 持久化 + 自定义霓虹主题
```

## 注入链路

```
┌──────────────────────┐   --remote-debugging-port=9333   ┌───────────────────────┐
│ Codex Desktop        │ <──────────────────────────────> │ demo/codex-panel.mjs  │
│ (Electron/Microsoft  │   CDP over WebSocket             │  Node 守护（零依赖）  │
│  Store/MSIX)         │                                  │                       │
│  渲染进程            │ <── Runtime.evaluate ─────────── │  ① 注入 host+插件     │
│  body > div#codex-   │     host.js + plugins/*.js       │  ② Node 侧 fetch 探测 │
│  plugins-panel       │     (addScriptToEvaluateOnNew-   │  ③ pushData 回填      │
│  (Shadow DOM 悬浮)   │      Document 刷新自动重注入)     └───────────────────────┘
└──────────────────────┘
```

1. `codex-panel.mjs` 复用 `spike/codex-launcher.mjs` 确保 Codex 带 `--remote-debugging-port=9333` 运行，`waitForPageTarget` 拿 `type==='page'` 的 `webSocketDebuggerUrl`。
2. 把 `host.js` 与每个插件的入口文件拼成一个脚本，`Page.addScriptToEvaluateOnNewDocument`（刷新自动执行）+ `Runtime.evaluate`（立刻执行）。
3. `host.js` 在 `document.body` 挂 `div#codex-plugins-panel`：`position:fixed; top:52px; right:12px; z-index:2147483000`，内部 Shadow DOM，含悬浮球（收起态）和带标签页的窗口。
4. 页面 CSP 是 `default-src 'none'; script-src 'self'`，页面内不能 `fetch` 本地服务，也不能加载外部脚本；所以探测由 Node 侧做，结果用 `Runtime.evaluate` 调 `window.__codexPluginsPanel.pushData(pluginId, dataId, payload)` 推给插件。

## 插件 API（第三方开发者看这里）

一个插件就是一个目录 `demo/plugins/<name>/`：

### plugin.json

| 字段 | 必填 | 说明 |
| --- | --- | --- |
| `id` | ✅ | 字母数字短横线，必须与 `registerPlugin` 里的 `id` 一致 |
| `entry` | | 入口 JS，默认 `panel.js` |
| `name` / `icon` / `description` / `version` | | 元数据和列表展示 |
| `appearance` | | 面板外观（见下表；实际生效值取插件入口里 `registerPlugin` 的 `appearance`，这里仅作说明/元数据） |
| `dataSources` | | 要 Node 侧探测的本地 HTTP 地址：`[{ "id": "health", "url": "http://127.0.0.1:23101/api/health", "intervalMs": 3000 }]` |

`appearance` 可用字段：`theme`（`dark` / `light` / `glass` / `neon`）、`accent`、`radius`、`width`、`height`、`font`、`background`、`foreground`、`border`、`shadow`。切换标签时宿主把当前插件的外观应用到整个面板壳上。

### panel.js

```js
window.__codexPluginsPanel.registerPlugin({
  id: 'my-plugin',            // 与 plugin.json 的 id 一致
  name: '我的插件', icon: '✨', description: '一句话',
  appearance: { theme: 'glass', accent: '#34d399', radius: 18, width: 340 },
  css: '.greet { font-weight: 700; }',      // 注入到插件自己的 Shadow DOM，不影响宿主/其他插件
  html: '<div class="greet">你好</div>',    // 或 html(ctx) => string
  onMount(root, ctx) { /* root = 插件 Shadow DOM 根，绑事件、初始渲染；可 return cleanup */ },
  onTick(ctx) { /* 可选：面板在前台时每 500ms 调一次（当时钟用）*/ },
});
```

`ctx` 是宿主给的能力：

| 成员 | 作用 |
| --- | --- |
| `ctx.data(dataId)` | 最近一次 Node 推送的 dataSource 结果（没有则 `null`） |
| `ctx.onData(dataId, cb)` | 订阅推送；返回取消函数 |
| `ctx.request(dataId)` | 计数 +1，Node supervisor 看到后会立刻重测该 dataSource |
| `ctx.storage.get(key, fallback)` / `.set(key, value)` | 存在本机 `localStorage`（键名 `codexPlugins:<pluginId>:<key>`） |
| `ctx.pluginId` | 自己的 id |

写新插件最快的路子：把 `demo/plugin-template/` 复制成 `demo/plugins/<id>/`，改 `plugin.json` 和 `panel.js` 里的 `id`，再把 `panel.js` 加进 `preview.html` 的 `<script>` 列表就能在浏览器里看效果。

## 已知边界

- 插件代码与宿主跑在同一个页面上下文（Codex 渲染进程），**没有沙箱/权限隔离**——装第三方插件等于信任它的代码。
- 数据只能通过 Node 侧 `pushData` 进来；页面内直连本地服务会被 CSP 挡（如果插件要对任意地址发请求，需要在 manifest 的 `dataSources` 里声明，走 supervisor）。
- 数据推送是「最近一次结果」，刷新页面后要等 supervisor 下一轮（默认 3s，或点「立即请求」）才会重新有数据。
- 每个页面只挂一个面板宿主（`window.__codexPluginsPanel` 单例、同版本重注入幂等）。
- 只在无头 Chrome 里跑过自检，真实 Codex 的注入路径与 `spike/` 相同（见 `docs/feasibility.md`），但本 Demo 自身还没有在真实 Codex 窗口里截图验证。
