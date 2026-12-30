# 评审：Codex Desktop CDP 注入悬浮面板可行性（Echo / reviewer）

- 日期：2026-12-30
- 被评审物：`docs/feasibility.md`、`docs/anchors.md`、`spike/`（代码 + `spike/evidence/*`）
- 方法：只读核对。重跑了锚点 grep 抽样（`webview.asar` / `app.asar`）、逐份核对 `evidence.json`/`run.log`/`raw-probes.json`、读取 `verify.mjs`/`panel.js`/`codex-launcher.mjs`/`local-service.mjs`、`netstat` 看端口；PNG 仅用 PIL 验字节头与 IHDR 尺寸，**未目视看任何截图，也未重新执行 spike 的 verify**（本机 Codex 正带着调试端口运行，见 R1）。

## 1. 结论（先说）

**判定：通过（核心完成标准成立）。** 三条完成标准均有原始证据，不是只靠文档文字：

| 完成标准 | 实测证据 | 判定 |
|---|---|---|
| 连上 CDP | `evidence/20261230-222507/evidence.json` → `launch.version.Browser = Chrome/159.0.8154.113`、`pageTarget.url = app://-/index.html?restoreLastRoute=1`；`run.log` 有 `CDP 已就绪`、`CDP WebSocket 已连接`、`选中页面 target` | ✅ |
| Codex 界面 DOM 出现悬浮节点 | 同 run `run.log`：`body 中存在 #codex-spike-panel 悬浮节点 — parentTag=BODY`、`悬浮节点 computed position = fixed — computed=fixed`、`面板位于右上角 — rect=(x=471, y=52, w=330, h=154)`；`evidence.json.checks` 19 条全 `pass:true` | ✅ |
| 刷新后还在 | `verify.mjs:157` 调 `Page.addScriptToEvaluateOnNewDocument`，`:248` 调 `Page.reload`；`evidence.json.afterReload` 中 `injectedAt` 更新、`mounted` 为真、`computedPosition=fixed`、`observerActive=true`（`run.log:34-38`）。**但只在同一 CDP 会话存活期间成立**（文档 §8 已如实声明） | ✅（有边界） |

5 份 `evidence.json` 逐份解析：`checks.length=19，fail=0，result=PASS`；`run.log` 均 19 条 `[PASS]`、0 条 `[FAIL]`（`grep -c FAIL = 0`）。`20261230-222429` 仅 1 行 EPERM 失败日志，与文档「首次冷启动失败」吻合，是真实失败记录而非补写。

## 2. `docs/feasibility.md` 逐条核对

| 文档声明 | 核对结果 | 证据位置 |
|---|---|---|
| 文件清单 8 个文件均在 `spike/` | ✅ 全部存在；`wc -l`：cdp-client 129、cdp-inject 300、cdp-utils 61、codex-launcher 411、local-service 65、probe 86、verify 308、panel.js 296 | `spike/` 目录 |
| Node v24.13.0、零依赖、`package.json` 只有 `type:module` + scripts | ✅ | `spike/package.json`、`node -v` |
| 安装包 `26.1215.5372.0`、主进程 `app\ChatGPT.exe` | ✅ `Get-AppxPackage` 返回 `InstallLocation=...26.1215.5372.0_x64__2p2nqsd0c76g0`，`app/ChatGPT.exe` 存在（4.9M），同目录有 `Codex.exe` | 本机查询 |
| 冷启动：`launched`/`direct-spawn`/PID 16640/约 0.4s/PASS 19/19 | ✅ `run.log` 14:25:07.752 spawn → 14:25:08.150 CDP 就绪（≈0.4s）；`evidence.json.launch={action:"launched",launchMethod:"direct-spawn",pid:16640}` | `evidence/20261230-222507/` |
| 运行中无端口→重启一次：PID 60440 → 54836，`restarted-once`、`restarted:true` | ✅ `run.log:2-6` 记录识别、taskkill、重启；`evidence.json.launch={action:"restarted-once",launchMethod:"direct-spawn",pid:54836,restarted:true}` | `evidence/20261230-222624/` |
| 已有端口→附着：`attached-existing` | ✅ `evidence.json.launch.action="attached-existing"`、`restarted:false` | `evidence/20261230-222532/` |
| `raw-probes.json` 中 23101 返回 HTTP 200、23099 `ECONNREFUSED`，body 与文档引用一致（uptimeMs 91235、time 14:25:35.511Z） | ✅ 逐字一致 | `evidence/20261230-222532/raw-probes.json` |
| 旧两次运行使用 `23001` 已有服务 | ✅ `20261230-221456/raw-probes.json` 首条 url 为 `http://127.0.0.1:23001/api/health`，200，body 为另一服务 | 对应目录 |
| `local-service.mjs` 只绑 `127.0.0.1`、输出文案「本地探测服务已启动: ...」 | ✅ `local-service.mjs:11,33,36` | 代码 |
| 启动器有 `Get-AppxPackage` 回退、`activateViaAppsFolder`、`taskkill /F /T`、`--no-restart`、`--interval-ms` 等 CLI | ✅ `codex-launcher.mjs:21,46,64,237,290,317-385`；`cdp-inject.mjs:35-39,71-91` | 代码 |
| 截图 PNG 头有效、IHDR 1220×912（旧 2094×1410），字节数 8210 / 16755 | ✅ 5 份 PNG：`89504e470d0a1a0a` 有效；222507/222532/222624 均 8210 bytes、1220×912；221456/221512 均 16755 bytes、2094×1410 | PIL + `struct` 校验 |

**核对中发现的偏差/需修正处：**

1. **「刷新后仍展示探测数据」表述偏强**（`docs/feasibility.md:114`、`:135`）。`verify.mjs:258-261` 在 `Page.reload` 之后**重新做了一次 Node 探测并 `updateProbe(...)` 推给面板**，然后才检查「刷新后面板仍展示本地服务探测数据」。所以该检查证明的是「刷新后脚本自动重注入 + 面板能再次接收并展示数据」，**不是**面板自身把刷新前数据持久化保留。交互模式下 supervisor 定时轮询会很快补上数据，行为上没问题，但证据链措辞要改准确（返工项 R2）。
2. **`shell:AppsFolder` 兜底（PID 62056）没有独立证据文件**，仅在文档 §5/§7 的终端输出文本中；我在本次评审中**未复验**该路径（重跑会再次带调试端口启动/改动正在运行的 Codex）。`codex-launcher.mjs:237-385` 代码路径真实存在，`launchMethod='apps-folder'` 分支可读，但「实测可用」目前只有作者口述级证据，建议下次把输出落盘成 evidence 目录（非阻塞）。
3. **直接 `spawn(ChatGPT.exe)` 成功 vs `anchors.md:47` 说会报「该进程没有程序包标识符」**：文档 §6.1 已如实标为差异并说明未深挖，不算隐瞒；正式实现前应确认在普通（非提权）终端下是否同样成功，避免只在提权 shell 成立（列入后续迭代）。
4. **直接启动失败路径、`--no-restart`、真实鼠标点击、视觉/层级、多 target/多窗口、升级漂移、页面内 fetch 等**文档 §8 已逐条声明未验证，核对属实（代码里确有 `--no-restart` 分支但无对应证据目录）。属于已披露限制，不扣「造假分」，但正式交付前要补。

## 3. `docs/anchors.md` 锚点抽样核对（本机 26.1215.5372.0，静态 `webview.asar` 426.4M / `app.asar` 28.1M）

grep 一次流过 `webview.asar`，命中数（字符串出现次数，不等于 DOM 实测）：

| 锚点 | 文档结论 | 实测 | 一致？ |
|---|---|---|---|
| `data-app-shell-frame` | 存在/常驻 | 198 | ✅ |
| `data-app-shell-page-surface` | 存在 | 167 | ✅ |
| `data-app-shell-header-toolbar` | fallback 分支存在 | 44 | ✅ |
| `data-sidebar-primary-navigation` / `data-sidebar-nav-list` | fallback 分支存在 | 7 / 16 | ✅ |
| `data-composer-layout` | 存在 | 430 | ✅ |
| `data-above-composer-portal` / `-conversation-id` | 存在、多生产者 | 54 / 52 | ✅ |
| `data-above-composer-attached-portal` | 存在 | 12 | ✅ |
| `data-thread-scroll-footer` | 存在 | 444 | ✅ |
| `data-mcp-app-portal-target` | 存在 | 18 | ✅ |
| `data-home-ambient-suggestions` | 存在、仅首页 | 1 | ✅ |
| `data-right-panel-composer-overlay-content` | 存在 | 11 | ✅ |
| `data-quick-chat-host` | 存在 | 5 | ✅ |
| `data-overlay-owner` / `data-codex-window-type` / `data-codex-window-chrome` | 存在 | 86 / 4279 / 57 | ✅ |
| `data-testid="app-shell-floating-left-panel"` + `data-pip-obstacle="app-shell-floating-left-panel"` | 存在、条件渲染 | 源码里有 `"data-testid":"app-shell-floating-left-panel"`、`"data-pip-obstacle":"app-shell-floating-left-panel"`、`"data-app-shell-floating-left-panel":!0`（同一 `jsxs` 片段） | ✅（注意 minified 写法是 `":"` 不是 `=`） |
| `data-above-composer-queue-portal` | ❌ 0 命中 | 0 | ✅ |
| `browser-sidebar-top-banner-portal` | ❌ 0 命中 | 0 | ✅ |
| `#root` / CSP `default-src 'none'; script-src 'self'` / `data-codex-window-type="electron"` | `webview/index.html` 中存在 | 均命中（CSP 2 处、`id="root"` 2 处、`data-codex-window-type="electron"` 2 处） | ✅ |
| 文档引用的 chunk 文件名（`542412.b1f606efa5.js`、`107989.8613830b65.js`、`113159.8b2eb55992.js`、`171141.e11ccc6bdb.js`、`299930.d54f2ae93a.js`、`393845.94804252cd.js`、`342393.aabb54adb8.js`、`464366.8b48755208.js`） | 存在 | 8 个全部命中 | ✅ |
| 自有代码 `body > :not(#root)` | 存在 | 62 处 | ✅ |
| `app.asar` 无 `remote-debugging-port` 字面量、有 `requestSingleInstanceLock` | 文档结论 | 前者 0 命中、后者 2 命中 | ✅ |

**偏差：** `anchors.md:5` 称「全量 `data-testid` 只有 341 个」。我按 `"data-testid":"<值>"` 去重统计为 **272 个唯一值**（另有 167 处无引号形式）。统计口径不同会有差异，但 341 与 272 差 69，请作者注明口径或修正数字（返工项 R4，不影响「testid 覆盖极低」的结论）。

**未核实的 anchors 项（如实说明）：** chunk 内的精确偏移/行号（如 `@off=608118 L49`、`off=19122 L1`）未逐一解析 asar 头定位校验，仅核了文件名与关键字符串存在；`explodex`/`codex-hud` 等外部仓库数据只做了文档内一致性阅读，未联网复核星数/日期；anchors 的「fallback 分支」运行时是否真的缺失未做 DOM 实测（与文档自述一致，属静态证据）。

## 4. 交互建议（用户关心「怎么交互让用户比较好」）

以下为评审建议，当前 `panel.js` 只实现了常驻卡片 + `立即探测` 按钮（`panel.js:142` 写死 `position:fixed;top:52px;right:12px;z-index:2147483647`），尚未具备开关/多面板/收起/紧急关闭。

### 4.1 开关面板
- **默认最小化为右上角胶囊**（直径约 28–32px 或「状态点 + 服务名」小条），悬停/点击展开卡片，再次点击或 `Esc` 折叠；不要默认展开挡住内容。
- **热键切换**：一个全局热键（如 `Alt+Shift+P` 或 `Ctrl+Shift+\``，避开 Codex 已用的 `Ctrl+K`/`Ctrl+O` 等；需实测冲突后定稿），在设置里可改；**当焦点在 `contenteditable` / 输入框 / 终端时不拦截按键**，只留面板按钮可点。
- **面板头部「×」= 折叠**（不是退出）；折叠状态用 `localStorage` 或 supervisor 侧配置持久化，重注入后恢复上次展开/折叠状态。
- **真正的退出放在托盘/菜单**：提供「隐藏面板」「退出面板并恢复 Codex（关闭调试端口）」「打开日志」三项，避免用户误以为关掉卡片就释放了调试端口。
- **键盘可达**：胶囊/按钮有 `aria-label`、`tabindex`、焦点环；`Esc` 折叠；折叠后焦点还给 Codex 原输入处。

### 4.2 默认位置 / 大小
- 默认**右上角**：`top = --app-shell-root-banner-height + --app-shell-application-menu-height + 8px`（`anchors.md` §3 已指出 banner/菜单遮挡问题），`right: 12px`，与当前 471/52 的实测不冲突；不要放左上（窗口图标/菜单）或右下（composer / quick-chat 附近）。
- 尺寸：宽 **300–340px**（当前 330 合适），高自适应但**上限 40% 视口**、内部滚动；正文 12–13px、单行省略，避免 813×608 小窗下刷新后高度从 154 涨到 215px 的换行膨胀（`feasibility.md:210` 已记录此现象）。
- 小窗（< ~720px 宽）自动折叠为胶囊；最大化/多显示器维持右上角吸附；`--codex-window-zoom` 缩放时按 CSS 像素计算避免错位。
- 支持拖到四角吸附，位置保存按 `(显示器/窗口尺寸)` 归一化，避免换分辨率后飘出屏幕。
- 外层容器 `pointer-events:none`，卡片本体 `auto`；不挡原生滚动条、输入区拖拽。

### 4.3 多面板怎么排
- **右上角垂直停靠栈**：一个 `fixed` 容器（`display:flex; flex-direction:column; gap:8px; width:320px; align-items:stretch`），多个面板依次堆放；同一时刻**最多 1 个展开**，其余显示为单行标题条（名称 + 状态点 + 折叠箭头），点击标题展开并自动折叠上一个，防止几张卡片叠成「墙」。
- 面板顺序可拖动并持久化；超出视口高度时容器自身滚动，而不是压缩每张卡片。
- 每个面板带独立 `data-pip-obstacle` 标识和稳定 `id`，方便 PiP/原生避让与去重（`panel.js` 已有同版本去重，扩展到按 id 去重）。
- 不横向并排铺开（会遮住对话区）；若将来要「侧栏式」面板，按 `anchors.md` 方案 B 挂 `[data-app-shell-floating-left-panel]`，**不要**再在 body 顶部堆第二套布局。
- 会话级条状信息（当前会话 HUD/操作条）优先用 `aboveComposer` 槽 `[data-above-composer-portal]`（按 `conversation-id` 筛、`waitFor` 重挂），全局状态/HUD 才用 `body` 直挂（`anchors.md` §2 A/C 的分工）。

### 4.4 与 Codex 原生界面协调不突兀
- **z-index 按 `anchors.md:32` 取 60–100**，不要 `2147483647`（`panel.js:142` 目前是 2147483647，压在原生弹窗/DevTools 上，返工项 R3）；如需避让原生 quick-chat（z-50），可在 `[data-quick-chat-host]` 出现时临时降到 40 或半透明收起。
- **配色跟随原生**：读 `data-codex-window-type` / `data-codex-window-chrome` / `data-composer-dark` / `prefers-color-scheme` 自动切深浅；背景用半透明面板色 + `backdrop-filter` 轻模糊、1px 边框、圆角 10–12px、阴影克制，与 Codex 卡片风格同源；不要纯白高对比卡片。
- **字体与密度**：`system-ui` 同原生 UI 字体栈；标题 12–13px 半粗、正文 12px；状态色只用一个小圆点（绿/黄/红）+ 弱色文字，不整块红绿大色块。
- **不抢焦点/不抢内容**：注入节点不触碰 `#root` React 树（`anchors.md` §3.1）；不覆盖标题栏按钮、右栏溢出菜单、输入框；原生打开设置/菜单/命令面板时面板可自动淡化或隐藏（监听 `data-overlay-owner` 变化）；不要用阻塞式对话框/Toast 打断输入。
- **动效克制**：展开/折叠 120–160ms，只做 opacity/translate；跟随 `prefers-reduced-motion` 关闭。
- **首次出现的位置预期**：首次连接用右上角胶囊 + 一次性轻提示（3s 自动消失），说明「悬浮面板已连接（CDP 127.0.0.1:9333）」，让用户知道这不是 Codex 官方 UI。

### 4.5 让用户知道它在跑
- 胶囊常驻**状态点**：绿=服务在线/黄=探测中或降级/红=离线或注入异常；展开后显示最后探测时间、探测地址、supervisor PID、CDP 端口。
- 悬停 tooltip 与托盘菜单显示「Codex 调试端口已开启（127.0.0.1:9333）」这个敏感状态，避免用户忘记它开着。
- 可选系统通知：首次挂载、断线重连、supervisor 即将重启 Codex 前（需用户确认或至少 3s 可取消）；通知可一键静音。
- 写结构化日志（连接/注入/探测失败），面板底部「查看日志」入口；失败时不静默吞错（符合全局错误处理规范）。

### 4.6 出问题一键关闭（kill switch）
- **面板内按钮「紧急关闭」+ 全局热键 + 托盘菜单三处入口**，最终调用统一 `shutdown()`：
  1. `Page.removeScriptToEvaluateOnNewDocument(identifier)`（`feasibility.md` §9.2 已建议，目前未实现）；
  2. `Runtime.evaluate` 移除 `#codex-spike-panel` 节点并断开 observer；
  3. 关闭 CDP WebSocket，supervisor 退出（端口随之关闭）；
  4. **重启 Codex 为无调试端口状态**（仅当本工具是带 `--remote-debugging-port` 启动 Codex 的一方时；若用户自己启动则提示用户手动重启）；
  5. 清理临时配置/注入状态，托盘提示「面板已关闭，调试端口已释放」。
- 自动化兜底：supervisor 崩溃/被强杀时，用 `process.on('exit')` 或外壳脚本在杀进程后立即以无参数重启 Codex，避免「面板没了但 9333 还开着」；也可在托盘提供「只关端口（重启 Codex）」独立按钮。
- 若注入脚本抛错或 10s 未挂载：面板显示失败态 + 重试按钮，同时托盘气泡提示；连续失败 N 次自动走 `shutdown()` 不留半残会话。

## 5. 安全边界

1. **端口必须只绑回环**：`netstat -ano | grep :9333` 实测 `TCP 127.0.0.1:9333 LISTENING`（无 `0.0.0.0`），`codex-launcher.mjs` 也只访问 `127.0.0.1`、`local-service.mjs:11` 绑定 `127.0.0.1`。**但**这是 Chromium 默认行为，不等于被显式约束：建议启动参数显式加 `--remote-debugging-address=127.0.0.1`（若该 Chromium 版本支持），并在 supervisor 启动后断言监听地址是 `127.0.0.1`/`::1`，不是则立即关停；**绝不**绑 `0.0.0.0`、不开防火墙例外、不做端口转发、不放进常驻配置/开机自启。
2. **端口选择**：避开 `9222`（常见扫描目标），用高位随机/配置端口（如 9335 等，anchors 与 codex-hud 先例），并处理端口占用冲突；用完即关、不做长期常驻。
3. **CDP = renderer 全权**：任何本机进程/浏览器页面连上 9333 即可读对话/token/执行任意脚本。面板方案必须向用户明示这个风险等级；不要把 CDP 端口暴露给不可信页面，不要把它当 IPC 给业务服务用；不要在面板里放敏感凭据；定期「用完即关」。当前实例在评审时仍开着 9333（PID 54836），违反文档 §9.5「用完即关」，见 R1。
4. **单实例/MISX 启动**：运行中 Codex 再带调试参数会被单实例锁吞掉（`anchors.md:47`，`app.asar` 有 `requestSingleInstanceLock` 实测 2 处命中），spike 的 `restarted-once` 会 `taskkill /F /T` 结束用户正在用的 Codex。**正式交互不应静默强杀**：先给用户确认/可取消倒计时，提示会话会中断但 Codex 会恢复；优先让用户主动完全退出 Codex 后再以调试端口启动，或提供「现在重启 / 稍后」选择。
5. **注入面收窄**：只对 `type==='page'` 且 URL 以 `app://-/` 开头的 target 注入，跳过 devtools、其他窗口、非预期 Host；注入前校验 target，防止把脚本打错页面（`verify.mjs` 已按 `type==='page'` 过滤，正式版再加 URL 白名单）。
6. **CSP**：页面 `default-src 'none'; script-src 'self'` 实测存在；不要为了「注入方便」去改 `webview.asar`/放宽 CSP；走 `Runtime.evaluate` 的现状不触碰原包，但任何持久化/本地文件读写留在 Node 侧。
7. **依赖与权限**：spike 零 npm 依赖、Node ≥22 内置 WebSocket（`package.json` 核实），供应链面小，建议保持；正式版锁定 Node 版本/校验 hash，不引入远程加载脚本。`local-service.mjs` 只是回环 stub，正式接入真实业务服务时沿用回环 + 独立鉴权/CSRF 防护，不把 23101 变成无鉴权写接口。
8. **评审时现状（必须处理）**：`netstat -ano | grep :9333` 显示 `127.0.0.1:9333 LISTENING PID 54836`，正是 `evidence/20261230-222624` 重启场景拉起的 Codex 实例，评审时刻仍存活并带调试端口。评审未擅自结束该进程（只读约束），需由 Bravo/使用者关闭并重启为无调试端口状态。

## 6. 返工项与责任人

| # | 项 | 级别 | 责任人 | 说明 |
|---|---|---|---|---|
| R1 | 关闭残留的 `127.0.0.1:9333` 调试实例（PID 54836），恢复无调试端口运行；用 PID 核实端口已释放 | **必须，立即** | Bravo | 评审时实测仍在监听，违反文档自身安全边界与 §9.5 |
| R2 | 修正 `docs/feasibility.md:114`、`:135` 措辞：刷新后的探测数据是 `verify.mjs:259-260` 重新探测并 `updateProbe` 推送的，不是面板持久化；「刷新后还在」注明仅限 CDP 会话存活期 | 必须（文档准确性） | Bravo | 不改结论，只改证据表述 |
| R3 | `spike/panel.js:142` z-index `2147483647` 改为 `anchors.md:32` 的 60–100；容器加 `pointer-events:none`、卡片 `auto`；改完重跑 `--verify` 留新 evidence | 后续迭代（正式版前必须） | Bravo / 面板实现负责人 | 当前 `anchors.md:32` 与实测面板不一致，文档 §6.1 已自认 |
| R4 | `docs/anchors.md:5` 「data-testid 341 个」与实测去重 272 不符，补统计口径或更正数字 | 必须（文档准确性） | Bravo（anchors 作者） | 不影响「testid 覆盖低」结论 |
| R5 | 补 `shell:AppsFolder` 兜底实测的证据落盘（目前仅终端文本）；核实普通非提权终端下直接 spawn 是否仍成功 | 后续迭代 | Bravo | 文档 §6.1 已标差异 |
| R6 | 真实鼠标/键盘交互、截图目视检查、多窗口/多 page target、路由切换、升级漂移、退出清理（`removeScriptToEvaluateOnNewDocument`）纳入下一轮验证；按 §4 设计开关/多面板/一键关闭再实现 | 后续迭代 | 面板实现负责人 | 这些是 §8 已声明的未验证项，不阻塞本轮「可行性」结论 |
| R7 | 安全基线落地：显式 `--remote-debugging-address=127.0.0.1` + 启动后监听地址断言、随机高位端口、退出即关、禁止静默强杀用户 Codex（改为确认/可取消）、target URL 白名单 | 后续迭代（正式版前必须） | 面板实现负责人 + 安全评审 | 当前 spike 只证明了「只绑回环」这一观测事实 |

**总评：** 可行性结论成立、证据真实可复现（CDP 连通、DOM 悬浮节点、同会话刷新重注入均有原始日志与 19/19 检查支撑，失败记录也如实保留）；anchors 抽样核对基本准确，只有 testid 计数等小偏差；主要短板在交互设计、视觉/真实点击验证和端口生命周期管理（R1 是当前确实存在的裸端口暴露，需先关掉）。不推翻本轮交付，按上表收尾即可。

---

### 附：本次评审跑过的命令/检查
- `ls -la docs/`（此前无 `review.md`，本次新建）、`find spike` 文件清单
- 解析 5 份 `evidence.json`（node 脚本读取 checks/launch/rawProbes）、`grep` 核对各份 `run.log` 的 PASS/FAIL 与关键行
- `powershell Get-AppxPackage -Name OpenAI.Codex` 取安装路径
- 对 `webview.asar`（426.4M）做受限 grep：锚点属性出现次数、`data-testid` 唯一值、chunk 文件名、CSP、`id="root"`、`body > :not(#root)`、缺失锚点 0 命中；对 `app.asar`（28.1M）grep `remote-debugging-port` 与 `requestSingleInstanceLock`
- `netstat -ano | grep :9333`（发现 PID 54836 仍监听 127.0.0.1）
- Python PIL/`struct` 仅读 PNG 头与 IHDR 尺寸（未看图）
- 读取 `verify.mjs`、`panel.js`、`codex-launcher.mjs`、`local-service.mjs`、`cdp-inject.mjs`、`package.json` 相关片段
- **未查**：未重启/未重跑 `--verify`；未目视截图；未解析 asar 校验每个精确偏移/行号；未联网复核 anchors §4 外部仓库数据；未复验 `shell:AppsFolder` 实机路径。
