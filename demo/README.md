# CodexPlugins 插件面板 Demo

把 Codex Desktop 的 CDP 注入悬浮窗做成一个**可插拔面板**：第三方开发者只要写一个插件目录，就能在悬浮面板上加一个自己的标签页，并自定义这个面板长什么样（主题/配色/圆角/宽度/字体/内容）。插件的后端可以是**本地 MCP 服务起的 HTTP 服务**：Node 侧把 HTTP 结果推给面板（`dataSources`），面板通过 CSP 桥把请求交给 Node 侧转发（`ctx.service.*`），面板页面本身也可以直接由 HTTP 服务提供（`ui: { type: "url" }`）。

宿主仍是 Codex Desktop 的渲染进程，全程不改安装包、不改签名：启动时多带 `--remote-debugging-port`，Node 守护进程经 CDP 注入 `host.js` + 各插件入口。

![时钟插件](screenshots/plugin-clock.png)
![本地服务插件](screenshots/plugin-service-ping.png)
![便签插件](screenshots/plugin-quick-notes.png)
![MCP 服务插件](screenshots/plugin-mcp-service.png)
![MCP 服务 URL 面板](screenshots/plugin-mcp-panel.png)

## 快速开始

前置：Node ≥ 22（零 npm 依赖，用内置 `fetch` / `WebSocket`）。

### 1. 不启动 Codex 的浏览器预览

直接双击打开 `demo/preview.html`（或起个静态服务）。它加载的是和实际注入**同一份** `host.js` + 插件入口（含 `mcp-service` / `mcp-panel` 两个示例），只是数据推送换成了页面里的模拟数据。右上角就是悬浮面板。

### 2. 注入真实 Codex Desktop

```bash
node demo/mcp-http-service.mjs      # 终端 A：本地 MCP HTTP 示例服务（127.0.0.1:23102，给 MCP 两个插件当后端）
node demo/local-service.mjs         # 终端 B：127.0.0.1:23101 的本地探测服务（给「本地服务」插件当数据源）
node demo/codex-panel.mjs           # 终端 C：启动/附着 Codex 并注入面板（Ctrl+C 退出守护）
```

- Codex 已在运行但没开调试端口时，默认会结束它并只带 `--remote-debugging-port=9333` 重启一次（和 `spike/` 的约定一致）；不想这样用 `--no-restart`。
- 只连接已在监听端口的客户端（不启动/不重启）：`node demo/codex-panel.mjs --attach --port 9334`。
- 注入一次就退出：`--once`。换插件目录：`--plugin-dir <dir>`。
- 面板可**随意拖动**：按住标题栏或面板空白处拖到窗口任意位置，拖动中不会误触按钮/输入框/滚动；松手后位置写入 `localStorage`（`codexPlugins:host:position`），刷新/重注入后自动恢复，始终被夹在视口内；收起成悬浮球也停在拖动后的位置。

### 3. 打包成可直接运行的 EXE

```bash
node demo/build-exe.mjs
# -> demo/dist/CodexPlugins.exe（约 155 MB，已 gitignore，不进仓库）
```

- 原理：生成 `demo/dist/entry.mjs`，把 `host.js` 与 `demo/plugins/` 下全部插件（manifest + 入口源码）内嵌进 `globalThis.__CODEX_PLUGINS_EMBEDDED__`，再用 `bun build --compile`（PATH 里没有 bun 时自动 `npx --yes bun@1.5.0` 临时获取，不改全局配置）编译成单文件 EXE。EXE 不依赖仓库文件即可运行。
- 参数与 `node demo/codex-panel.mjs` 完全一致：

```bash
demo\dist\CodexPlugins.exe --help
demo\dist\CodexPlugins.exe --attach --port 9333
demo\dist\CodexPlugins.exe --once --no-restart --plugin-dir D:\my-plugins
```

- 可选：`--outfile <path>`、`--plugins <dir>`（打包哪些插件）、`--bun <cmd>`（指定 bun）、`--keep-entry`（保留 entry.mjs 便于排查）。

### 4. 快速写一个新插件（脚手架）

```bash
node demo/new-plugin.mjs my-plugin --service http://127.0.0.1:23102 --panel
```

- 生成 `demo/plugins/my-plugin/plugin.json` + `panel.js`：`--service` 写入 `service` 段（`baseUrl` / `healthPath` / `allow` / `dataSources` / `timeoutMs`），`--panel` 追加 `ui` 段（URL 面板指向 `<service>/panel`）。
- 常用选项：`--ui <url>`（只加 URL 面板）、`--panel`（需配合 `--service`）、`--dir <dir>`（输出目录）、`--name`、`--icon`、`--force`。
- 生成后把 `panel.js` 加进 `demo/preview.html` 的 `<script>` 列表，或直接 `node demo/codex-panel.mjs --once --plugin-dir <dir>` 注入。

### 5. 自检（不碰真实 Codex）

```bash
node demo/verify.mjs                      # 含截图，写入 demo/screenshots/
node demo/verify.mjs --no-screenshots     # 不截图，更快
```

它起一台无头 Chrome（页面内容就是 `preview.html`，另起一个带 Codex CSP 的 `/csp.html`）充当被注入的 Electron 页面，用完全相同的 CDP 路径（`codex-panel.mjs --attach`）注入，并驱动面板交互；同时起 `mcp-http-service`（23102）与 `local-service`（23101）作为后端。

最近一次结果：**62/62 PASS**，覆盖：

- 原 23 项回归：CLI 注入、5 个插件注册、面板挂载、同版本去重、三个旧插件外观与交互（clock / service-ping / quick-notes）、便签 localStorage、标签切换、最小化/恢复、宿主被移除自动重挂、刷新自动重注入
- MCP 服务数据推送：supervisor 轮询 `GET /api/health` + `GET /api/items`，面板显示「服务 ok」「Alpha, Beta, Gamma」，外观 light/360px
- 请求桥往返：面板点 `POST /api/echo` → Node 转发 → 回面板显示 `echo: hello bridge`，`bridge.resolved +1`，服务端计数 +1；白名单外 `GET /admin/secret` 被拒（`已拒绝 [NOT_ALLOWED]`），`bridge.failed +1`，服务端请求数 0
- URL 面板（无 CSP）：`iframe src` 直连加载，服务端 `/panel` 计数 +1，iframe `postMessage` 到达插件（`panel-ready`），无 CSP 违规
- 拖动：标题栏拖动位置/`drag.count`/`lastDx/lastDy`/localStorage；输入控件上拖动不移动窗口；拖出视口被 clamp 到 (right≈1280, bottom≈800)；收起为悬浮球后位置一致；刷新后 `source=storage` 恢复
- 脚手架：`new-plugin.mjs` 生成目录与 `plugin.json`（service + ui 段），`--plugin-dir` 注入第 6 个插件，激活后收到 health/items 推送并渲染 URL 面板
- CSP 回退：`/csp.html`（`default-src 'none'; script-src 'self'`）下 iframe 被 `frame-src` 拦截 → 记录 violation + fallbackReason → Node 代理抓取 `/panel` HTML → `appliedMode=srcdoc`（`hasSrc=false`）渲染出 `mcp-panel-html-ok`
- EXE（已构建时）：`--help` 包含 `--attach/--once/--no-restart`；`--attach --once` 注入成功并看到 5 个插件（未构建时标记 SKIP）

## 结构

```
demo/
├── host.js              注入到页面里的面板宿主（Shadow DOM + 插件注册表 + 面板壳 + 拖动 + 请求桥/URL 面板）
├── loader.mjs           扫描插件目录，拼成一个注入脚本，收集 dataSources / service / ui
├── service-runtime.mjs  Node 侧：service 数据源拉取、allow 白名单、桥接请求处理、URL 面板 HTML 代理
├── codex-panel.mjs      CLI：启动/附着 Codex → 注入 → 守护循环推数据 + 处理桥接请求
├── local-service.mjs    回环探测服务（复用 spike/local-service.mjs）
├── mcp-http-service.mjs 本地 MCP HTTP 示例服务（health/items/echo/time/panel）
├── csp-probe.mjs        独立 CSP 实测脚本（iframe/srcdoc/data:/blob:/shadow style）
├── new-plugin.mjs       新插件脚手架 CLI
├── build-exe.mjs        打包 EXE（bun build --compile）
├── preview.html         浏览器预览页
├── verify.mjs           无头 Chrome 端到端自检（写 screenshots/）
├── plugin-template/     新插件模板（复制到 plugins/<id>/ 改 id 就能用）
└── plugins/
    ├── clock/           示例：只写 html/css + onTick
    ├── service-ping/    示例：dataSources + ctx.onData + ctx.request
    ├── quick-notes/     示例：交互 + ctx.storage 持久化 + 自定义霓虹主题
    ├── mcp-service/     示例：service 声明 + 数据推送 + 请求桥（含白名单拒绝）
    └── mcp-panel/       示例：ui.type=url 面板（由 MCP HTTP 服务提供页面）
```

## 注入链路

```
┌──────────────────────┐   --remote-debugging-port=9333   ┌───────────────────────┐
│ Codex Desktop        │ <──────────────────────────────> │ demo/codex-panel.mjs  │
│ (Electron/Microsoft  │   CDP over WebSocket             │  Node 守护（零依赖）  │
│  Store/MSIX)         │                                  │                       │
│  渲染进程            │ <── Runtime.evaluate ─────────── │  ① 注入 host+插件     │
│  body > div#codex-   │     host.js + plugins/*.js       │  ② Node 侧 fetch 数据 │
│  plugins-panel       │     (addScriptToEvaluateOnNew-   │  ③ pushData 回填      │
│  (Shadow DOM 悬浮)   │      Document 刷新自动重注入)     │  ④ 桥接面板请求       │
└──────────────────────┘                                  └───────────────────────┘
```

1. `codex-panel.mjs` 复用 `spike/codex-launcher.mjs` 确保 Codex 带 `--remote-debugging-port=9333` 运行，`waitForPageTarget` 拿 `type==='page'` 的 `webSocketDebuggerUrl`。
2. 把 `host.js` 与每个插件的入口文件拼成一个脚本，`Page.addScriptToEvaluateOnNewDocument`（刷新自动执行）+ `Runtime.evaluate`（立刻执行）。
3. `host.js` 在 `document.body` 挂 `div#codex-plugins-panel`：`position:fixed`（默认 `top:52px; right:12px`），内部 Shadow DOM，含悬浮球（收起态）和带标签页的窗口；拖动后位置存 `localStorage` 并在重注入时恢复。
4. 页面 CSP 是 `default-src 'none'; script-src 'self'`，页面内不能 `fetch` 本地服务，也不能加载外部脚本；所以数据拉取和请求转发都由 Node 侧做，结果用 `Runtime.evaluate` 回填：
   - 数据：`window.<panelApi>.pushData(pluginId, dataId, payload)` 推给插件（`dataSources` 与 `service.dataSources`）。
   - 请求桥：面板 `ctx.service.fetch/get/post` 排队（`window.<panelApi>.drainRequests()` 取出）→ Node 侧按 `service.allow` 校验后 `fetch(service.baseUrl + path)` → `resolveRequest(requestId, payload)` 回面板 Promise。

## 插件 API（第三方开发者看这里）

一个插件就是一个目录 `demo/plugins/<name>/`：

### plugin.json

| 字段 | 必填 | 说明 |
| --- | --- | --- |
| `id` | ✅ | 字母数字短横线，必须与 `registerPlugin` 里的 `id` 一致 |
| `entry` | | 入口 JS，默认 `panel.js` |
| `name` / `icon` / `description` / `version` | | 元数据和列表展示 |
| `appearance` | | 面板外观（见下表；实际生效值取插件入口里 `registerPlugin` 的 `appearance`，这里仅作说明/元数据） |
| `dataSources` | | 旧的本地 HTTP 探测声明：`[{ "id": "health", "url": "http://127.0.0.1:23101/api/health", "intervalMs": 3000 }]`，仍然兼容 |
| `service` | | 本地 MCP HTTP 服务声明（见下） |
| `ui` | | 让面板本身由 HTTP 服务提供（见下） |

`appearance` 可用字段：`theme`（`dark` / `light` / `glass` / `neon`）、`accent`、`radius`、`width`、`height`、`font`、`background`、`foreground`、`border`、`shadow`。切换标签时宿主把当前插件的外观应用到整个面板壳上。

#### `service`：本地 MCP 服务的 HTTP 后端

```json
"service": {
  "baseUrl": "http://127.0.0.1:23102",
  "healthPath": "/api/health",
  "healthIntervalMs": 3000,
  "allow": ["GET /api/*", "POST /api/echo"],
  "timeoutMs": 8000,
  "dataSources": [{ "id": "items", "path": "/api/items", "intervalMs": 3000 }]
}
```

- `baseUrl`（必填）：服务根地址，末尾 `/` 会被去掉。请求桥只能访问这个 origin。
- `healthPath` / `healthIntervalMs`（默认 3000，最小 500）：可选，配置后 Node 侧自动加一个 id 为 `health` 的 dataSource 轮询健康检查。
- `dataSources`：`[{ id, path, method?, intervalMs?, timeoutMs? }]`，Node 侧按周期 `fetch(baseUrl + path)`，结果复用旧的 `pushData` 通道给面板（`ctx.data(id)` / `ctx.onData(id, cb)`）。
- `allow`：请求桥白名单，元素形如 `"METHOD /path/*"`（`*` 为路径通配）；缺省 `["GET /*"]`。不在白名单的请求返回 `NOT_ALLOWED`，不会发到服务端。
- `timeoutMs`：100..60000，默认 10000（同时约束桥接请求与数据源）。

#### `ui`：URL 面板

```json
"ui": { "type": "url", "url": "http://127.0.0.1:23102/panel", "mode": "auto", "title": "MCP 服务面板", "height": 300 }
```

- `type` 仅支持 `"url"`；`mode`：`auto`（默认）/ `iframe` / `srcdoc`；`height` 80..2000（默认 300）；可选 `sandbox`、`title`。
- `auto` 行为：先以 `<iframe src="url">` 直连（无 CSP 时全功能，页面内脚本可 `postMessage({ __codexPluginFrame: true, pluginId, type })` 通知插件，插件用 `ctx.onFrameMessage(cb)` 接收）；若 document 级 `securitypolicyviolation` 显示 `frame-src`/`child-src`/`default-src` 拦截了该 URL，则回退为 Node 侧 `fetch(url)`（只允许与声明的 `ui.url` 同源）拿到 HTML 后 `iframe.srcdoc = html` 渲染。
- **CSP 实测结论**（`node demo/csp-probe.mjs [port]`）：真实 Codex CSP 为 `default-src 'none'; script-src 'self'`。实测：`<iframe src="http://127.0.0.1:...">` 被 `frame-src` 拦截；`srcdoc` 无 sandbox 能渲染静态 HTML 但内联 `<style>` 被拦、内联 `<script>` 不执行；`srcdoc sandbox="allow-scripts"` 时 `contentDocument=null`；`data:`/`blob:` iframe 被拦；Shadow DOM 内 `<style>` 被拦。所以回退模式（srcdoc）是**静态 HTML 渲染**，内联脚本/postMessage 不会运行（要交互请用插件自己的 `panel.js` + `ctx.service.*` 请求桥）。无 CSP（浏览器预览）时直连 iframe 一切正常。

### panel.js

```js
window.__codexPluginsPanel.registerPlugin({
  id: 'my-plugin',            // 与 plugin.json 的 id 一致
  name: '我的插件', icon: '✨', description: '一句话',
  appearance: { theme: 'glass', accent: '#34d399', radius: 18, width: 340 },
  service: { baseUrl: 'http://127.0.0.1:23102' },   // 可选；与 plugin.json 的 service 一致即可（Node 侧以 plugin.json 为准）
  ui: { type: 'url', url: 'http://127.0.0.1:23102/panel' }, // 可选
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
| `ctx.service.baseUrl` | 当前插件的 service 根地址（未声明为 `''`） |
| `ctx.service.fetch(path, opts)` | 经 CSP 桥让 Node 侧代发 HTTP 请求；`opts = { method, body, headers, timeoutMs }`；返回 Promise，resolve `{ status, statusText, ok, url, contentType, headers, data, text }`，reject `Error`（带 `err.code`，如 `NOT_ALLOWED` / `BAD_PATH` / `TIMEOUT` / `NO_SERVICE`） |
| `ctx.service.get(path, opts)` / `ctx.service.post(path, body, opts)` | 上者的便捷方法（`path` 必须以 `/` 开头，且命中 `service.allow` 白名单） |
| `ctx.onFrameMessage(cb)` | 接收 URL 面板 iframe 发来的 `postMessage({ __codexPluginFrame: true, pluginId, type, ... })` |
| `ctx.storage.get(key, fallback)` / `.set(key, value)` | 存在本机 `localStorage`（键名 `codexPlugins:<pluginId>:<key>`） |
| `ctx.pluginId` | 自己的 id |

写新插件最快的路子：`node demo/new-plugin.mjs <id> [--service URL] [--panel]` 生成目录，或把 `demo/plugin-template/` 复制成 `demo/plugins/<id>/`，改 `plugin.json` 和 `panel.js` 里的 `id`，再把 `panel.js` 加进 `preview.html` 的 `<script>` 列表就能在浏览器里看效果。

### 本地 MCP HTTP 示例服务

`node demo/mcp-http-service.mjs [--port 23102] [--host 127.0.0.1]`（零依赖 `node:http`）提供：

| 路由 | 返回 |
| --- | --- |
| `GET /api/health` | `{ status: "ok", service: "codex-plugins-mcp-http", version, timestamp }` |
| `GET /api/items` | `{ items: ["Alpha","Beta","Gamma"], count: 3, source }` |
| `POST /api/echo` | `{ ok: true, echo: body.msg ?? null, receivedAt }`（JSON 非法 400，超限 413） |
| `GET /api/time` | 当前时间 |
| `GET /panel` | URL 面板 HTML（含 `data-role="url-panel-marker"` 的 `mcp-panel-html-ok` 标记 + 内联脚本 `postMessage` `panel-ready`） |

## 已知边界

- 插件代码与宿主跑在同一个页面上下文（Codex 渲染进程），**没有沙箱/权限隔离**——装第三方插件等于信任它的代码。
- 数据只能通过 Node 侧 `pushData` 进来、请求只能通过 `ctx.service.*` 走桥；页面内直连本地服务会被 CSP 挡。请求桥只能访问插件自己 `service.baseUrl` 且命中 `service.allow` 的路径；URL 面板的 HTML 代理只能访问声明的 `ui.url` 同源地址。
- 真实 Codex CSP 下 URL 面板回退为 `srcdoc` **静态 HTML**（内联脚本不执行）；只有无 CSP 的直连 iframe 模式下页面脚本与 `postMessage` 才能工作。
- 数据推送是「最近一次结果」，刷新页面后要等 supervisor 下一轮（默认 3s，或点「立即请求」）才会重新有数据。
- 每个页面只挂一个面板宿主（`window.<panelApi>` 单例、同版本重注入幂等）。
- EXE 约 155 MB（bun 运行时内嵌），已 gitignore，不入库；用 `node demo/build-exe.mjs` 自行构建。
- 只在无头 Chrome 里跑过自检（含 `preview.html` 模拟 CSP 与真实 Codex CSP 的 `/csp.html`），真实 Codex 注入路径与 `spike/` 相同（见 `docs/feasibility.md`），但本 Demo 自身还没有在真实 Codex 窗口里截图验证。
