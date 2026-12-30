# Codex Desktop CDP 注入悬浮面板 — 可行性验证

> 验证人：Bravo（squad `codex-plugins`）；日期：2026-12-30；本机实测。
> 结论：**可行**。Codex Desktop 26.1215（Electron/MSIX）可用 `--remote-debugging-port=9333` 启动或附着，通过 CDP 向页面注入 `document.body` 上 `position:fixed` 的悬浮面板；刷新后由 `Page.addScriptToEvaluateOnNewDocument` 自动重注入（仅在该 CDP 会话存活期间），面板探测数据由本地回环服务真实提供并由 Node 侧推送。自动化验证 **19/19 PASS**，在 3 种启动场景下各跑通一次（冷启动、带调试端口附着、运行中无端口→结束并重启一次）。

---

## 1. 背景与路线

- Codex Desktop 26.1215 是 MSIX 打包的 Electron 应用，官方无 UI 插件扩展点（见 `docs/anchors.md`）。
- 可行路线：给应用加 `--remote-debugging-port` 启动参数，连上 CDP WebSocket → `Page.addScriptToEvaluateOnNewDocument`（刷新后自动执行）+ `Runtime.evaluate`（立即注入）→ 在 `document.body` 挂 Shadow DOM 悬浮卡片，`MutationObserver` 防移除。
- 页面 CSP 为 `default-src 'none'; script-src 'self'`，页面内 `fetch`/`<script>` 受限；因此探测由 Node 侧做（不受 CSP 限制），再把结果通过 `window.__codexSpikePanel.updateProbe(payload)` 推给面板。

## 2. 实测环境

| 项 | 实际值 |
| --- | --- |
| OS | Windows 11 Pro 10.0.26300 |
| Node | v24.13.0（零依赖，使用内置 `fetch` / `WebSocket`，要求 Node ≥ 22） |
| 安装包 | `OpenAI.Codex_26.1215.5372.0_x64__2p2nqsd0c76g0`（`C:\Program Files\WindowsApps\...`） |
| 主进程 exe | `app\ChatGPT.exe`（安装目录同时有 `Codex.exe`，实际运行的是 `ChatGPT.exe`） |
| AUMID | `OpenAI.Codex_2p2nqsd0c76g0!App` |
| 浏览器内核 | `Chrome/159.0.8154.113` |
| CDP 端口 | `127.0.0.1:9333`（`netstat` 实测仅监听 `127.0.0.1`，未监听 `0.0.0.0`） |
| 探测目标 | 本 spike 自带的回环服务 `127.0.0.1:23101/api/health`（在线）+ `127.0.0.1:23099/`（离线示例，连接被拒） |

> 说明：上一会话的证据（`20261230-221456`、`20261230-221512`）曾探测机器上原有的 `127.0.0.1:23001/api/health`。为让验证自包含、不依赖机器上第三方服务，本次新增 `spike/local-service.mjs`（只绑定 `127.0.0.1`），新证据均使用 23101。

## 3. 文件清单（均在 `spike/`）

| 文件 | 作用 |
| --- | --- |
| `cdp-launcher` → `codex-launcher.mjs` | 找安装包（先读 WindowsApps，EPERM 时回退 `Get-AppxPackage`）；查进程；冷启动/重启一次/附着；`shell:AppsFolder` 激活兜底（`IApplicationActivationManager`） |
| `cdp-client.mjs` | 极简 CDP WebSocket 客户端（`send`/`on`/`waitForEvent`） |
| `cdp-utils.mjs` | `evaluate`、`waitFor`、面板状态读取等 |
| `probe.mjs` | Node 侧 HTTP 探测（1.5s 超时、延迟、HTTP 状态/JSON 摘要） |
| `panel.js` | 注入脚本：Shadow DOM 卡片、本地时间、探测状态、`立即探测` 按钮、`MutationObserver` 重挂、500ms 安全网、同版本去重 |
| `cdp-inject.mjs` | CLI 入口：启动/附着 → 选 `type==='page'` target → 注入 → 交互守护或 `--verify` |
| `verify.mjs` | 自动化验证（19 项检查），写 `evidence.json`、`raw-probes.json`、`screenshot.png`、`run.log` |
| `local-service.mjs` | 可复现的回环 HTTP 探测服务（`/api/health` 返回 JSON） |
| `evidence/<时间戳>/` | 每次运行的原始日志与证据 |

## 4. 可重复跑法

前置：Node ≥ 22；Codex Desktop 已安装；不需要额外 npm 依赖（`package.json` 仅有 `"type":"module"` 与 scripts）。

### 4.1 启动本地探测服务（终端 A）

```bash
node spike/local-service.mjs --port 23101
# 输出：本地探测服务已启动: http://127.0.0.1:23101/api/health
```

另开终端确认：

```bash
curl -s -m 2 http://127.0.0.1:23101/api/health
# {"status":"ok","service":"codex-plugins-spike-local","version":"0.1.0","path":"/api/health","uptimeMs":...,"timestamp":"..."}
```

### 4.2 自动验证（终端 B）

```bash
node spike/cdp-inject.mjs --verify \
  --probe http://127.0.0.1:23101/api/health \
  --probe http://127.0.0.1:23099/
```

行为：
1. 若 9333 上 CDP 已可达 → 附着现有实例（`attached-existing`）。
2. 若 CDP 不可达且 Codex 未运行 → 直接以 `ChatGPT.exe --remote-debugging-port=9333` 启动（`launched`）；若直接启动 8s 内未出现带参数主进程或 spawn 报错，则改走 `shell:AppsFolder` 激活兜底（`apps-folder`）。
3. 若 CDP 不可达且 Codex 正在运行但没开调试端口 → 记日志、`taskkill /F /T` 结束主进程、**只带调试参数重启一次**（`restarted-once`）；若仍未就绪则报错退出，不重试。
4. 取 `/json/list` 中 `type==='page'` 的 target（排除 devtools），连 `webSocketDebuggerUrl`。
5. `Page.addScriptToEvaluateOnNewDocument` + `Runtime.evaluate` 注入；跑 19 项检查（含 `Page.reload` 后重注入、截图）。
6. 输出 `验证结果: PASS (19/19)` 与证据目录 `spike/evidence/<YYYYMMDD-HHMMSS>/`。

### 4.3 常驻/交互模式

```bash
node spike/cdp-inject.mjs \
  --probe http://127.0.0.1:23101/api/health \
  --probe http://127.0.0.1:23099/ \
  --interval-ms 3000
```

面板右上角显示本地时间、探测结果与 `立即探测` 按钮；脚本按间隔探测并回填；`Ctrl+C` 结束。面板留在当前文档中，刷新或重启应用后消失（重注入依赖本脚本的 CDP 会话）。

CLI 选项：`--port <n>`（默认 9333）、`--probe <url>`（可重复）、`--verify`、`--no-restart`、`--interval-ms <ms>`、`-h`。

### 4.4 结束探测服务

终端 A `Ctrl+C`。

## 5. 启动策略实测记录

| 场景 | 命令/准备 | 实际结果 | 证据目录 |
| --- | --- | --- | --- |
| 冷启动（未运行） | 先结束已有实例并确认无 ChatGPT 主进程、9333 不通，再跑 `--verify`（23101/23099） | `launch.action=launched`, `launchMethod=direct-spawn`, 直启 PID 16640，约 0.4s CDP 就绪，`PASS (19/19)` | `spike/evidence/20261230-222507/` |
| 运行中但无调试端口 → 重启一次 | 以无参数直接启动 `ChatGPT.exe`（PID 60440），确认 9333 不通 | 脚本日志识别 “检测到 Codex 正在运行但未开启调试端口 9333（PID: 60440）” → `taskkill` 结束 → 直接启动 PID 54836 → 约 0.4s 就绪；`launch.action=restarted-once`, `restarted=true`, `PASS (19/19)` | `spike/evidence/20261230-222624/` |
| 已有调试端口 → 附着 | 先通过 AppsFolder 兜底方法带参启动（PID 62056），9333 已通 | `launch.action=attached-existing`, `launchMethod` 无（未启动）, `PASS (19/19)` | `spike/evidence/20261230-222532/` |
| `shell:AppsFolder` 兜底方法（单独实测） | 结束 PID 16640 后调用 `activateViaAppsFolder('OpenAI.Codex_2p2nqsd0c76g0!App', 9333)` | `PID=62056`，`waitForCdp` 返回 `Chrome/159.0.8154.113`；证明该激活方式能把 `--remote-debugging-port=9333` 传给 MSIX 应用 | 见第 7 节命令输出，无独立 evidence 目录 |
| 首次冷启动失败 | 第一次跑冷启动 `--verify`（修复前） | 失败：`无法读取 WindowsApps 目录: EPERM: operation not permitted, scandir 'C:\Program Files\WindowsApps'` | `spike/evidence/20261230-222429/run.log`（仅错误日志，无截图） |

修正过程：`findCodexApp()` 原先直接 `readdirSync(WindowsApps)`，本机标准用户无权读取 → 改为读目录失败或为空时回退 `powershell Get-AppxPackage -Name OpenAI.Codex | Select Name,PackageFamilyName,InstallLocation | ConvertTo-Json`，实测返回：

```json
{"Name":"OpenAI.Codex","PackageFamilyName":"OpenAI.Codex_2p2nqsd0c76g0","InstallLocation":"C:\\Program Files\\WindowsApps\\OpenAI.Codex_26.1215.5372.0_x64__2p2nqsd0c76g0","Version":"26.1215.5372.0"}
```

> 注意：早期两次运行（`20261230-221456`、`20261230-221512`）是“CDP 已开着”时跑的，没有触发 `findCodexApp()`，因此没暴露 EPERM 问题；本次补齐了真实冷启动路径才发现并修复。这两次旧证据仍有效（19/19 PASS，使用 23001 既有服务），保留作历史记录。

## 6. 证据链（以冷启动 20261230-222507 与重启场景 20261230-222624 为准）

每次 `--verify` 固定检查 19 项：注入前无面板、body 可访问、注入后挂载、节点父级为 BODY、`position:fixed`、右上角定位、本地时间格式、MutationObserver 激活、面板文本/状态与 Node 探测一致、按钮点击与回填、移除后自动重挂、`Page.reload` 后自动重注入（`injectedAt` 更新 + 仍 fixed 右上角 + observer 仍激活）。注意：刷新后的“仍展示探测数据”**不是**面板自带持久化——`verify.mjs` 在 reload 后重新探测并再次调用 `updateProbe` 推送（`verify.mjs:259-260`），所以该检查证明的是“重新注入 + 再次推送成功”；**「刷新后还在」只在 CDP 会话存活期间成立**。

真实日志节选（`20261230-222507/run.log` 与终端输出）：

```
找到 Codex 安装: C:\Program Files\WindowsApps\OpenAI.Codex_26.1215.5372.0_x64__2p2nqsd0c76g0\app\ChatGPT.exe
已尝试直接启动: "...\app\ChatGPT.exe" --remote-debugging-port=9333 (PID 16640)
CDP 已就绪: Chrome/159.0.8154.113（启动方式: direct-spawn）
选中页面 target: id=34698023BC0D2D7656108CE1BC599146 title="" url=app://-/index.html?restoreLastRoute=1
CDP WebSocket 已连接
注入前: title="ChatGPT" url=app://-/index.html?restoreLastRoute=1 readyState=interactive bodyChildren=26 panelExists=false hasPanelApi=false
[PASS] 注入前页面没有悬浮面板节点 — panelExists=false, hasPanelApi=false
已注册 Page.addScriptToEvaluateOnNewDocument: identifier=1
已通过 Runtime.evaluate 立即注入面板脚本
注入后 DOM: exists=true connected=true bodyHasNode=true parent=BODY position=fixed rect={"x":471,"y":52,"width":330,"height":154,...viewportWidth":813,"viewportHeight":608} shadow=open
Node 侧真实探测: http://127.0.0.1:23101/api/health -> HTTP 200 (3ms, status=ok version=0.1.0) | http://127.0.0.1:23099/ -> 不可达 (ECONNREFUSED)
面板文本: Codex Spike · 悬浮面板 CDP 本地时间 2026-12-30 22:25:09 在线 127.0.0.1:23101/api/health 200 · 3 ms · status=ok version=0.1.0 离线 127.0.0.1:23099 ECONNREFUSED 立即探测 数据 22:25:09 · 挂载 #1
[PASS] 点击按钮记录探测请求 — probeRequestId=1, requestedAt=1798640710232
[PASS] 点击后按钮显示探测中 — {"label":"探测中…","disabled":true}
[PASS] 探测结果回填后按钮恢复就绪 — probeAt=1798640710305, button={"label":"立即探测","disabled":false}
移除节点: {"removed":true,"parentTag":"BODY","stillExists":false}; 500ms 后 remount: exists=true bodyHasNode=true mountCount=1->2
刷新后: exists=true bodyHasNode=true position=fixed rect={"x":471,"y":52,"width":330,"height":215,...} injectedAt=1798640710891 mountCount=1 observerActive=true
[PASS] 刷新后新文档自动重注入并仍在 body 中 — injectedAt 1798640709857 -> 1798640710891
截图已保存: ...\spike\evidence\20261230-222507\screenshot.png (8210 bytes, stat=8210)
验证结果: PASS (19/19)
```

> 关于上段“刷新后: …”与 `[PASS] 刷新后面板仍展示本地服务探测数据`：reload 后新文档中的面板脚本由 `Page.addScriptToEvaluateOnNewDocument` 重新注入（`injectedAt` 更新），随后 `verify.mjs` 重新执行 `probeTargets()` 并调用 `window.__codexSpikePanel.updateProbe()` 再推送了一次结果。面板自身不持久化探测数据、也不在页面内自行 fetch；该条只证明“自动重注入 + 再次推送成功”。“刷新后还在”仅在当前 CDP 会话存活期间成立；CDP 会话结束或脚本退出后再刷新不会再重注入（`addScriptToEvaluateOnNewDocument` 为会话级）。

重启场景（`20261230-222624/run.log`）额外日志：

```
检测到 Codex 正在运行但未开启调试端口 9333（PID: 60440）
处理方式：结束当前进程，然后仅带 --remote-debugging-port 重启一次；若失败不再重试。
已结束进程 PID 60440
已尝试直接启动: "...\ChatGPT.exe" --remote-debugging-port=9333 (PID 54836)
CDP 已就绪: Chrome/159.0.8154.113（启动方式: direct-spawn）
... 19/19 PASS
```

本地数据来源的直接证据（`20261230-222532/raw-probes.json`，Node 侧实际拉到的响应体）：

```json
[
  {
    "url": "http://127.0.0.1:23101/api/health",
    "status": 200,
    "contentType": "application/json; charset=utf-8",
    "bodyExcerpt": "{\"status\":\"ok\",\"service\":\"codex-plugins-spike-local\",\"version\":\"0.1.0\",\"path\":\"/api/health\",\"uptimeMs\":91235,\"timestamp\":\"2026-12-30T14:25:35.511Z\"}"
  },
  { "url": "http://127.0.0.1:23099/", "status": 0, "error": "ECONNREFUSED" }
]
```

面板上显示的 `在线 127.0.0.1:23101/api/health 200 · 1 ms · status=ok version=0.1.0` 与 `离线 127.0.0.1:23099 ECONNREFUSED` 来自同一次探测 payload；`verify.mjs` 校验了页面内 `window.__codexSpikePanel.getState().probes` 与 Node 探测结果逐项一致（`panel.at === node.at`）。

截图校验（**未用图片查看器打开**，只校验字节与 PNG 头）：
- 路径 `spike/evidence/<run>/screenshot.png`，大小 8210 bytes（旧 23001 运行为 16755 bytes）
- PNG 签名 `89504e470d0a1a0a` 有效；IHDR 尺寸 1220×912（CSS 视口 813×608，`devicePixelRatio=1.5`）

### 6.1 与 `docs/anchors.md` 的实测差异/补充

1. **WindowsApps 不可读**：anchors 没提到标准用户无法 `scandir`；本机 EPERM，需走 `Get-AppxPackage`。启动器已加回退并实测。
2. **直接 spawn 可行**：anchors §2 说“直接 CreateProcess `ChatGPT.exe` 会报‘该进程没有程序包标识符’”；但本机 Node `spawn(ChatGPT.exe, ['--remote-debugging-port=9333'], {detached:true})` 两次均成功（冷启动、重启场景，PID 16640/54836/54836…）。推测与调用方式/权限/上下文有关，未深挖；`shell:AppsFolder` 兜底仍保留并单独实测可用（`IApplicationActivationManager.ActivateApplication(aumid, '--remote-debugging-port=9333', 0)` → `PID=62056`，CDP 就绪）。
3. **z-index / 点击穿透（R3 已整改）**：初版面板用 `z-index: 2147483647`；现已按 anchors 建议改为 `z-index: 90`，宿主节点加 `pointer-events:none`，卡片 `.card` 设 `pointer-events:auto`（按钮仍可点击，卡片外区域点击穿透到底下界面）。R3 整改后复验（`spike/evidence/20261230-224730/`）：19/19 PASS，截图 8169 bytes，视口 815×610；CDP 读取计算样式为 `hostZIndex=90, hostPointerEvents=none, cardPointerEvents=auto, btnPointerEvents=auto`。仍未目视检查与原生弹窗/标题栏/菜单的视觉冲突（以及 `pointer-events` 对宿主层级的实际点击穿透只在计算样式层面确认，未用真实鼠标点击验证）。
4. **端口绑定**：`netstat -ano | grep :9333` 实测为 `127.0.0.1:9333 LISTENING`（非 `0.0.0.0`），但仍应遵守 anchors 的端口暴露面要求：用完关闭、不要长期常驻、避免默认 9222。

## 7. `shell:AppsFolder` 兜底单独实测记录

结束 PID 16640 后执行（Codex 无运行实例）：

```bash
node --input-type=module -e "
const m = await import('file:///D:/Programming/Code/CodexPlugins/spike/codex-launcher.mjs');
const app = m.findCodexApp();
console.log('AUMID=', app.packageFamilyName);
const r = m.activateViaAppsFolder(app.packageFamilyName || app.packageName, 9333);
console.log('activate=', JSON.stringify(r));
const v = await m.waitForCdp(9333, { timeoutMs: 15000 });
console.log('cdp=', v ? v.Browser : 'NOT READY');
process.exit(v ? 0 : 1);
"
```

实际输出：

```
AUMID= OpenAI.Codex_2p2nqsd0c76g0!App
activate= {"aumid":"OpenAI.Codex_2p2nqsd0c76g0!App","pid":62056,"raw":"PID=62056"}
cdp= Chrome/159.0.8154.113
```

说明：该兜底仅在直接启动 8s 内未出现带参数主进程（或 spawn 报错）时自动触发；正常运行时因直接启动成功而未走此分支，本次以 standalone 方式验证了该函数本身可用。

## 8. 未验证 / 已知限制（如实说明）

- **未验证“CDP 始终起不来”的失败路径**：`waitForCdp` 超时抛错、不重试的逻辑没有实测触发；`--no-restart` 分支也未实测。
- **未验证真实鼠标点击**：按钮交互是用页面内 `element.click()` 触发的（证明事件/状态链路），没有用 OS 鼠标坐标点击，也没有验证键盘可达性/无障碍。
- **未验证面板与 Codex 原生 UI 的视觉/层级关系**：截图只校验了文件存在、PNG 有效与大小，**没有目视检查**实际渲染效果、遮挡、字体、缩放（本机 DPR 1.5、窗口 813×608 文案换行导致刷新后高度 154→215px）；也没有验证缩小窗口/最大化/多显示器下的表现。
- **未验证持久性边界**：面板仅在当前文档 + 当前 CDP 会话注入期间存在；脚本退出后再刷新是否仍重注入未实测（`addScriptToEvaluateOnNewDocument` 属于会话级），应用重启/升级后显然不保留。
- **未验证页面内 fetch**：按 anchors CSP 结论未尝试在 renderer 内直接 `fetch` 本地服务；探测均由 Node 完成并推送，未对“页面内 fetch 失败”做独立复现。
- **未验证多 target/多窗口**：只取 `/json/list` 中第一个 `page`；devtools target 已按 `type==='page'` 过滤；多窗口、多个 Codex 实例、React 路由切换（`app://-/index.html?restoreLastRoute=1` → 主界面）下的重挂稳定性均未专项验证；`MutationObserver` 重挂只在 `document.body` 下移除节点样本上验证过。
- **未验证升级/版本漂移**：只在 26.1215.5372.0 上验证；docs/anchors.md 所述 zone/锚点漂移风险对新版本仍适用（本方案不依赖 React 内部锚点，只依赖 `document.body`）。
- **未验证与其他本机服务的集成**：`local-service.mjs` 是验证用回环 stub；没有接入真实业务服务。机器上既有 `127.0.0.1:23001` 服务只做过 curl 观察（返回 `status=ok/version=0.4.3205`），本 spike 不启动、不依赖、不修改它。
- **未验证安全评审**：CDP 端口等于 renderer 全权，虽然实测只绑回环，但本 spike 不是常驻安全实现；没有做权限、端口扫描、会话清理的完整安全审计。
- **没有单元测试/覆盖率统计**：只有 `verify.mjs` 的端到端 19 项检查（三次 PASS + 一次失败记录）。

## 9. 建议下一步

1. 按钮/视觉回归：人工看一次截图或用真实鼠标点击；`z-index` 已改为 90，仍需检查与原生浮层、标题栏的视觉关系和点击穿透。
2. 退出清理：脚本结束前调用 `Page.removeScriptToEvaluateOnNewDocument` 并移除节点，避免面板残留到刷新。
3. 启动器：保留 `Get-AppxPackage` 回退与 `shell:AppsFolder` 兜底；对直接 spawn 成功的条件/原因做一次记录（是否与 UAC 提权/elevated shell 有关）。
4. 多窗口/路由切换：增加对 `/json/list` 多个 page target 的选择策略与路由重挂健壮性测试。
5. 安全：显式确认 `--remote-debugging-address=127.0.0.1`、用完即关端口；不要写入常驻配置。
