# Codex Desktop 26.1215 悬浮窗挂载锚点与风险（侦察）

- 本机版本：`OpenAI.Codex_26.1215.5372.0_x64__2p2nqsd0c76g0`（Store MSIX），日期 2026-12-30。
- 证据来源：`<P>/app/resources/webview.asar`（渲染进程，`P=C:\Program Files\WindowsApps\OpenAI.Codex_26.1215.5372.0_x64__2p2nqsd0c76g0`）与 `app.asar`（主进程）。偏移/行号为 minified 文件内位置，可用 Temp 下 `foxtrot_scan.mjs <asar> <regex>` 复现。
- 结论摘要：**26.1215 的稳定钩子主要是 `data-*` 属性（不是 data-testid）**；全量 `data-testid` 唯一值实测 272 个（Echo R4 口径），且多为旧 Web 端残留，composer/sidebar 均无 testid（本侦察脚本粗算 341 个唯一字符串，其中 62 个是含 `${...}` 的动态模板片段，纯字面量 279；341 为含模板片段的偏高口径，以 272 为准）。渲染层没有 `getElementById("root")` 依赖，但自有代码按 `body > :not(#root)` 查门户（`107989.8613830b65.js` off=19122 L1），故 **body 直挂固定层是官方惯例**。

## 1. 锚点实测（存在性 + 证据）

| 锚点 / 选择器 | 存在 | 证据（webview.asar 内） | 备注 |
|---|---|---|---|
| `#root` | ✅ | `webview/index.html` L188（`#startup-logo-shape` L194；静态 `data-codex-window-type="electron"` L41 等；CSP `default-src 'none'; script-src 'self'`） | 唯一 React 根 |
| `[data-testid="app-shell-floating-left-panel"]` + `[data-app-shell-floating-left-panel]` + `[data-pip-obstacle="app-shell-floating-left-panel"]` | ✅ 条件渲染 | `assets/async/542412.b1f606efa5.js` L49 @off≈608118（函数 `tv`）：`fixed bottom-0 left-0 z-[42]`，`top-[calc(var(--app-shell-root-banner-height,0px)+var(--app-shell-application-menu-height,0px))]`，仅 `I=f\|\|b`（侧栏可见/拖拽）时渲染 | 不常驻；宽 `floatingLeftPanelWidth` |
| `[data-app-shell-frame]`（布尔）、`[data-app-shell-page-surface]` | ✅ 常驻 | `542412.b1f606efa5.js` @off=603433 L49；`257176.65d328e193.js` @off=93603 L1；CSS `342393.aabb54adb8.js` @off≈1541441 L1（`[data-codex-window-type=electron]:not([data-codex-window-chrome=application-menu]) :is([data-app-shell-frame],[data-app-shell-page-surface=true])`） | 外壳根节点，最稳的结构锚 |
| `[data-app-shell-header-toolbar]` | ✅ fallback 分支 | `233563.ee66d46904.js` @off=4871 L1（另见 `245439.82b2e0151f.js` @off≈1314、`249280.baa6744ac7.js` @off≈15735 L15） | 有自定义 `HeaderToolbar` context 时被替换，不保证在 DOM |
| `[data-sidebar-primary-navigation]`、`[data-sidebar-nav-list]` | ✅ fallback 分支 | `246460.6eba4d1f9d.js` @off=73430 L1；`368455.aec014128d.js` @off≈765151/774235 L1；`382214.ebe6d1dc35.js` @off≈117726 L1 | 同上，自定义 `NavigationList` 时缺失 |
| composer 外壳 `[data-composer-layout]`（及 `data-composer-floating-surface`、`data-composer-surface-variant`、`data-composer-dark`、`data-composer-attachments`、`data-composer-radius-variant`…） | ✅ | `464366.8b48755208.js` @off=12009 / 26491 L1 | 数百个 `data-composer-*` 属性；无 testid |
| `[data-above-composer-portal]` + `[data-above-composer-conversation-id]` | ✅，多生产者、条件渲染 | 查询 helper `BjWL()`：`107318.2dfab9a9e9.js` @off=30625 L1；生产者：`142029.cf69fbecf6.js` @off=56745 L1（`data-above-composer-fixed-content-portal`）、`232066.d0c4283c9b.js` @off=67665 L2（`absolute bottom-full`，表单内）、`278626.a877c488cf.js` @off≈2758/3636/4987 L1（env-setup 槽）、`575193.c0f2e6faea.js` @off=34020 L1；共 62 个文件引用 | 取全部再按 `conversation-id` 筛，别用单次 `querySelector` |
| `[data-above-composer-attached-portal]`（+ `data-composer-rail` / `data-composer-rail-item` / `data-occupies-composer-rail`） | ✅ | `113159.8b2eb55992.js` @off=39186 L2（查 `[data-above-composer-attached-portal]`）、@off=44216 L2（`Portal`/`Target` 渲染 `data-above-composer-attached-portal:!0`） | 输入框挂耳/导轨槽 |
| `[data-thread-scroll-footer]` / `[data-thread-scroll-footer='true']` | ✅ | `0eb91555b5de.css` @off≈26564 L1；`126466.db366e8d01.js` @off≈200902/583098/655301；`107989.8613830b65.js` @off=11311 L1；`16798.7086727938.js` @off=111367 L1 | explodex `threadFooter` zone 同款 |
| `[data-mcp-app-portal-target="true"]` | ✅ | `171141.e11ccc6bdb.js` @off=31635 L1 | explodex `mcpAppPortal` 同款 |
| `[data-home-ambient-suggestions]` | ✅ 仅首页 | `299930.d54f2ae93a.js` @off=115889 L1 | explodex `homeAmbient` 同款 |
| `[data-right-panel-composer-overlay-content="true"]` | ✅ | `226237.a149ba24d6.js` @off=4178 L1 | 右栏叠层 |
| `[data-quick-chat-host]`、`[data-floating-chat-dock-position]`、`data-pip-obstacle="quick-chat"` | ✅ | `393845.94804252cd.js` @off≈10721/11931 L1（`fixed/absolute inset-0 z-50`、`pointer-events-none`、`data-quick-chat-host`） | 原生最高 z 层 |
| `[data-overlay-owner]`、`data-codex-window-chrome`、`data-codex-window-type`、`data-app-shell-active-page`、`data-app-shell-pane-content-viewport`、`data-app-shell-tabs` | ✅ | 属性扫描（`foxtrot_attrs.mjs`）：158 / 22 / 784 / 27 / 54 / 8 个文件 | 可用于按窗口类型/页面分流 |
| explodex zone `[data-above-composer-queue-portal]`、`[data-testid="browser-sidebar-top-banner-portal"]` | ❌ 0 命中 | 全包扫描 hits=0 | explodex 以 26.609 为基线，26.1215 已改名/移除 → 升级会掉锚点的实证 |

## 2. 三个推荐悬浮窗挂载位置

### A. `statusOverlay` — `document.body` 直挂 `position:fixed`（全局 HUD/状态条）
- **锚点**：`document.body`（`#root` 之外；同 explodex `statusOverlay → body, fixed`；codex-hud 也 `document.body.appendChild(root)` 见 `hud.js` L954，`position:fixed; z-index:2147483000` L482-485）。
- **适配**：全局状态条、用量/费用 HUD、悬浮胶囊、无会话语义的通知。不受页面/会话切换影响。
- **注意**：z 取 60–100 即可（原生最高 `z-50` quick-chat、`z-[42]` floating-left-panel），别用 2147483000 压死 DevTools/原生弹窗；容器 `pointer-events:none`，子元素再 `auto`；顶部要叠加 `--app-shell-root-banner-height + --app-shell-application-menu-height`（`542412` L49）避免压住 banner/菜单；建议加 `data-pip-obstacle`（同 `542412`）；renderer 刷新即丢，需重注入。

### B. `sidebar` — 侧栏/导航槽（插件入口、项目徽章、侧栏面板）
- **锚点**：首选 `[data-testid="app-shell-floating-left-panel"]`（或 `[data-sidebar-primary-navigation]` / `[data-sidebar-nav-list]`），追加到 `[data-app-shell-floating-left-panel]` 容器内。
- **适配**：插件入口按钮、项目/用量徽章、侧栏内小面板。
- **注意**：floating-left-panel **仅展开或拖拽时渲染**（`542412` off≈608118，`I=f||b`），fixed z-42，宽受 `floatingLeftPanelWidth` 控制 → 必须 `waitFor`/MutationObserver 重挂（explodex 文档：“Sidebar/composer DOM is recreated; wrap mounts in `waitFor`/`observeZone`”）；`data-sidebar-primary-navigation`/`data-sidebar-nav-list` 只在 fallback 分支；explodex 的 `sidebarNav` 用文本匹配（`"Plugins"`, `"Settings"`，中文界面即失效），优先 `data-*`。

### C. `aboveComposer` — 输入框上方会话级条（当前会话 HUD/操作条）
- **锚点**：`[data-above-composer-portal]`，按会话筛 `[data-above-composer-conversation-id="<id>"]`；或 `[data-above-composer-attached-portal]`。兜底：在 `[data-composer-layout]` 前插兄弟节点 / 贴 `contenteditable` 的 `[role="textbox"]`（codex-hud `composerMount()`：`editor.closest('[class*="_ComposerLayoutRoot_"]')`，并依赖 `aria-label="Do anything"`、`"Chat actions"`/`"聊天操作"` —— 英文/中文硬编码，最脆）。
- **适配**：当前线程的 HUD/状态条/快捷操作（codex-hud 模板 2 “固定在底部输入框上方”；explodex `aboveComposer` zone，默认 `append`）。
- **注意**：同一属性有 4+ 生产者（`142029`/`232066`/`278626`/`575193`），且多带 `empty:hidden`（空则隐藏）；`232066` 的槽是 `absolute bottom-full` 定位，形态不同；切换线程/导航重建 → 监听并重挂。

## 3. 风险清单

1. **React 重排/刷新掉落**：不要往 `#root` 内塞 React 不认识的节点（reconcile 会移除或抛错）；用 `body > :not(#root)` 或官方 `data-*` 槽。导航/切线程重建 composer、sidebar DOM（explodex sdk-api L706-707）。renderer reload、窗口重开、应用更新后注入全部丢失；CDP 断开也丢失。
2. **Electron 单实例 → 调试参数要整套重启**：`app.asar` `.vite/build/early-bootstrap-733-ce8a5d7f2c185922.js` @off=10998/11173 L135：`o.app.requestSingleInstanceLock(...)` + `o.app.on("second-instance", ...)`；`early-bootstrap-134-333fe1a914b3e06c.js` @off=4930216 L2369 日志 `"second-instance-open-window-failed"`。再次带 `--remote-debugging-port` 启动会被已运行实例吞掉、端口不监听（plugin-manager README 实测；codex-hud 要求先完全退出）。MSIX 必须经 AppX 激活 `shell:AppsFolder\OpenAI.Codex_2p2nqsd0c76g0!App` 传参，直接 CreateProcess `WindowsApps\...\app\ChatGPT.exe` 会报“该进程没有程序包标识符”。本机 `app.asar` 无 `remote-debugging-port` 字面量 → 参数只能走命令行。
3. **调试端口暴露面**：`--remote-debugging-port` 建议显式绑回环（`127.0.0.1:9335` 等非默认端口，避开 9222 被扫描）；任何本机进程 / 浏览器页面若可达 CDP 即等于拥有 renderer 全权（读对话、token、执行脚本）；勿绑 `0.0.0.0`，用完即关，勿写进常驻配置。`webview/index.html` CSP `default-src 'none'; script-src 'self'`，注入 `<script>` 标签受限，直接 DOM 构造；`Runtime.evaluate` 不受 CSP 限制。
4. **版本升级后锚点变更**：chunk 文件名/hash/模块号随构建变（`542412.b1f606efa5.js`…）；`data-testid` 覆盖极低，composer/sidebar 无 testid；header toolbar / sidebar 两个属性在 fallback 分支。explodex 脆弱性分级（`docs/sdk-fragility.md`）：`data-testid`/`data-*` portal zones = **Low**，Tailwind/class 选择器 = **High**，sidebar 文本锚点 = **高（i18n）**。本机 26.1215 相对 explodex 26.609 已丢 2 个 zone（§1 末行）→ Store 自动升级后必须重跑锚点表。
5. **与原生 UI 视觉冲突**：z 序 `z-[42]` floating-left-panel、`z-50` quick-chat host（均 `pointer-events-none` 包裹 + 内部 `auto`）；`data-pip-obstacle` 会被 PiP 避让；顶部 `--app-shell-root-banner-height`、`--app-shell-application-menu-height`；窗口缩放 `--codex-window-zoom`；`data-codex-window-type` / `data-codex-window-chrome` 切换深浅与表面（`342393` CSS）；`data-composer-dark` / `data-composer-floating-surface` 使 composer 背景透明；`[data-overlay-owner]` 叠层归属。容器不设 `pointer-events:none` 会挡输入/拖拽/滚动。

## 4. 参考可用项目（2026-12-30 经 `gh` 核实）

| 项目 | 要点 | 对本方案的直接价值 |
|---|---|---|
| [dan-dr/explodex](https://github.com/dan-dr/explodex)（main，12★，2026-12-24） | “extension SDK for Codex desktop app”；`bun run dev` 打包 → 带 remote debugging 启动 → 注入 SDK+插件；`~/.explodex/plugins/`；`api.mount("aboveComposer", …)`、`api.waitFor(zone, render)`、`api.components.*`。zone 表：`aboveComposer=[data-above-composer-portal]`、`aboveComposerQueue`、`mcpAppPortal=[data-mcp-app-portal-target="true"]`、`threadFooter=[data-thread-scroll-footer]`、`browserSidebarBanner`、`homeAmbient`、`sidebar=[data-testid="app-shell-floating-left-panel"]`、`composerActions`（`.ProseMirror` 周边）、`statusOverlay=body/fixed`。`docs/sdk-fragility.md` / `docs/sdk-api.md` / `docs/codex-root-runtime.md` / `docs/early-injection-and-inspect-brk.md` | `aboveComposer` 槽 + `waitFor` 重挂范式的直接先例；脆弱性分级；**26.609 基线，2 个 zone 在 26.1215 已不存在** |
| [Kurisunyanyan/codex-desktop-plugin-manager](https://github.com/Kurisunyanyan/codex-desktop-plugin-manager)（main，0★，2026-09-27） | README（中文）：Codex 单实例，运行中重带 `--remote-debugging-port=9222` 会被吞；`src/supervisor.js` 每 10s 轮询并以 `--remote-debugging-port=9222` 重启；MSIX 须 `ShellExecuteEx("shell:AppsFolder\OpenAI.Codex_2p2nqsd0c76g0!App", "--remote-debugging-port=9222")`；`Get-AppxPackage -Name OpenAI.Codex` 动态取路径；CDP 注入 renderer；右下角可拖浮动胶囊 `🧩 插件: 2/2`、`Alt+P` 插件中心，热启停 | 单实例/MSIX 启动坑的实测；浮动胶囊 UI 先例 |
| [codecnmc/codex-theme-inject](https://github.com/codecnmc/codex-theme-inject)（默认分支 `clean-version`，23★，2026-12-14） | Windows 下纯 CDP 注入主题、不改 asar；覆盖侧栏/会话/输入区/弹窗/代码块/终端；自动启动连接 Codex；侧栏基线 300px | CDP 注入（非打包）路线在 Windows 可行；侧栏宽度基线 |
| [cultureship/codex-hud](https://github.com/cultureship/codex-hud)（main，1★，2026-10-03） | CDP 注入 Token/Cost HUD，无外窗/托盘/HTTP；loopback 默认端口 9335（`config.json.debugPort` 1024–65535）；模板 1 可拖浮动 HUD（位置存 Codex localStorage），模板 2 固定在输入框上方；`hud.js` 热重载、`codex-hud.ps1`、`attach-codex-hud.vbs`、`start-codex-hud.vbs`、`tray/`；README 要求 Codex 未带 CDP 时先完全退出 | `aboveComposer` 固定条 + body 浮动 HUD 两个模板的现实实现；`hud.js` L954 `body.appendChild`，L482-485 `fixed z-index 2147483000` |

## 未核实 / 留待后续
- 未做运行时 CDP attach（需重启用户正在用的 Codex，违反只读侦察约束）；锚点存在性均为 26.1215 静态打包源码证据，非 DOM 实测。
- explodex / codex-hud 仓库内部 JS 未逐行审计（只读 README、docs、`hud.js` 关键函数）。
- `[data-above-composer-queue-portal]`、`[data-testid="browser-sidebar-top-banner-portal"]` 在 26.1215 的替代物未定位。
