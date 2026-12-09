# 换机/换屏适配 30 条 · 只读复核（2026-12-09）

> 复核对象：`docs/2026-12-09-dup-dead-hardcode-audit.md` §4「H1-H30」。
> 复核代码：`handoff-20261208/plugin`（提交内）、`handoff-20261208/shell`（本地复制，未入 git）、`handoff-20261208/outer/ext`。
> 方法：逐条回到源码读原始行；7 个失败测试逐个单独跑；`presence-error.log` 定量统计 + 在本机用 Node 复现写盘竞态；用 PowerShell + Win32 API 枚举显示器/DPI；用插件自身的 `desktopFitSize()` 加一份「按 geometry.rs 逐行复刻并自检」的几何模型算验收矩阵。
> 约束遵守：未改任何生产源码/测试，未 commit，未重启/未注入用户正在用的 DSH（:3082 / tailnet:8446），未扫描 E: 盘。

## 0. 一句话结论

**30 条里 25 条原判成立、5 条需降级为 PARTIAL、0 条完全看错；但原文有 6 处机制/归因错误会误导修法，另有 4 条新证据原文没写。**

最需要纠正的一句在摘要里：「**6 条在非作者机器上必坏（H11-H13、H15、H16、H21）**」——这 6 条在**默认安装、默认配置下一条都不会触发**：语音服务的 SAPI 分支要用户显式配 `voice.dir` + `provider: "sapi"` 才可达（`plugin/index.js:110-124` + `voice/service.js:81-89`，默认 provider 回落 `asset`）；OCR 只在真的调 OCR 时加载；扩展端口表不是白名单（`ext/lib.js:31-43` 自述），只是零配置便利项；H21 只在 macOS 上才两端不一致。它们损坏的是「换机 / 换平台 / 零配置」路径，不是一台干净的 Windows 机器。

第二句要纠正的是 H1 的后果链：「1366×768 上 900 CSS 必被壳截断（`main.rs:620` size capped）」——**不成立**。`:616-617` 的 cap 是工作区的 **4 倍**（1366×768 → 4912×2912），900 永远碰不到它；页面也不会因此 refit 耗尽。真实后果是另一种：窗口比屏幕高时，右下角钉住 + `clamp_rect` 只保 64 px，导致**头顶被裁**，且**每次启动固定跳变一次**（800→900）。本报告用可复算的矩阵给出确切门槛：本机（2560×1600@150%）超过 stage scale **1.13** 就开始裁头，而产品允许 1.8。

### 判定统计

| 判定 | 条数 | 条目 |
|---|---:|---|
| **CONFIRMED**（证据与后果都对） | 24 | H2-H8、H11-H20、H23-H26、H28-H30 |
| **PARTIAL**（事实成立，机制/归因/行号有错） | 6 | H1、H9、H10、H21、H22、H27 |
| **FALSE** | 0 | — |

### 原文偏差清单（复核的净增量）

| # | 原文说法 | 实际 |
|---|---|---|
| 1 | H1：1366×768 上 900 CSS 被 `main.rs:620` 截断 → `windowMatches()` 永远不成立 → refit 预算耗尽 | cap 是工作区 4 倍（`main.rs:615-626`），不触发；`windowMatches` 比的是 `window.innerWidth/Height`（`desktop-stage.js:1633-1637`），窗口超出屏幕时 client 尺寸仍是 900，**匹配成立**；真实故障是头顶被裁 |
| 2 | H1 只提两个尺寸（壳 800 / 页面 900） | 实际有第三个：`shell/src-tauri/tauri.conf.json:15-16` 初始窗 **720×900**（visible:false，show 前被 `bootstrap` 改成 640×800×scale） |
| 3 | H9：`main.rs:1662/1748/720` 是「写入」 | 这三行是 JSON **输出**（`stage-state.json` 快照 / diagnose 报告）；真正的写入在 `stage.rs:206-227`（bootstrap）与 `note_dpi` 调用点 `main.rs:3259/3399/3410` |
| 4 | H21：macOS 上「壳按 `%LOCALAPPDATA%` 写 → 回落 `~/AppData/Local`」 | `presence.rs:144-174` 的 `%LOCALAPPDATA%` 分支在 `#[cfg(windows)]` 里，macOS 走 `#[cfg(not(windows))]` → `$XDG_STATE_HOME` 或 `~/.local/state`（和 Linux 同一套）。**结论（两端读不到同一文件）对，归因错** |
| 5 | H22：「隐私能力静默缺失」 | 不静默：非 Windows 整个 capture 模块是 `Err("windows only")` 桩（`capture.rs:15/92-94/151-153/426-428`），页面拿不到屏幕层。但 `WDA_EXCLUDEFROMCAPTURE` 缺席确实会让**用户在 OBS/QuickTime 里录到桌宠**，这条后果成立 |
| 6 | H26 括注「自启动走 `current_exe` + 快捷方式（`main.rs:3221`）」 | 全仓 grep 无 `IShellLink` / `.lnk` / `Startup` 创建代码，只有 `current_exe()`；「无注册表/计划任务」的结论对，括注的机制无据 |
| 7 | H15 只列 `ocr.js:30-31` | `ocr.js:32` 还有一条**作者 Linux 机器绝对路径** `/home/luo/dsh/projects/live2d-fatfish/lab/node_modules`（原文漏了，比 CWD 猜测更难解释） |
| 8 | H27：「`panels.js:36` 缺中文回退 → 中文落到宋体类衬线」 | 缺回退是事实；「落到宋体/衬线」无证据——Windows 上 `font-family: sans-serif` 的 CJK 走系统回退，zh-CN 默认通常是微软雅黑（Chrome 的 standard/sans-serif 映射）。降级为「与同面板其他行不一致」 |
| 9 | H11/H12/H13「必坏」 | 默认 `provider=asset`，三行都不可达；且 `D:/deng/voice` 是 **SSH 远端** gpu-win 上的路径（`voice/service.js:214` `ssh ... gpu-win powershell`），不是本机 D 盘 |

---

## 1. H1-H30 逐项表

列说明：「判定」= 对**这一条问题存在性**的判定；「本机后果」= 在复核机（Windows 11 26300 / 单屏 2560×1600@150% / 工作区 2560×1528 / DPI 144 / Node 22.19.0）上的实际后果；「修复位置」= 具体文件:函数/常量。

### 1.1 尺寸 / DPI / 窗口 fit（H1-H10）

| # | 现状证据（已核对） | 判定 | 本机后果 | 换机/换屏后果 | 修复位置 | 验证方法 |
|---|---|---|---|---|---|---|
| **H1** | 页面 `desktop-stage.js:67-68` `BASE 640×900`；壳 `stage.rs:28-29` `DEFAULT_WIDTH/HEIGHT_CSS 640/800`；`core/src/state.rs:16-17` 同 640/800；第三值 `tauri.conf.json:15-16` 720×900 | **PARTIAL** | 每次启动先把 720×900 的隐藏窗改成 640×800（`main.rs:3261-3266`），页面 ready 后 `fit_window(640×900)`（`desktop-stage.js:405-411/1650`）→ **一次可见跳变 + 两次无效 resize**。150% 下 900 CSS=1350 物理 ≤ 工作区 1528，不裁 | 1080p@150%：工作区 693 CSS，900 装不下，窗口顶部出屏 310 px（见 §4 矩阵），头顶被裁且不自动缩小 | 基准进 `shared/protocol.js` 单一常量，页面与壳同源；`DESKTOP_BASE_HEIGHT`/`DEFAULT_HEIGHT_CSS`/`tauri.conf.json` 三处改一处 | 启动日志 `startup geometry` + `fit_window:` 两行；矩阵脚本复算 |
| **H2** | `desktop-stage.js:70` `DESKTOP_SCALE_MAX=1.8`；壳 `stage.rs:31-32` `SCALE_MIN/MAX 0.6/1.8` + `fold_scale:53-59`；网页 `src/stage.js:54-55` `0.6/2.2` | **CONFIRMED** | 桌面侧上限 1.8（壳 fold 会把它压回 1.8，页面自报 2.2 无效）；本机 1.13 以上就开始裁头（§4），所以 1.8 本身已过大 | 同左；网页模式能到 2.2，两种 surface 手感不同 | 上限统一为「与窗口高/屏高相关」的派生值（`min(K, workCss.h/BASE_HEIGHT)`），或全部降到 1.0；`src/stage.js:55` 与 `desktop-stage.js:70`、`stage.rs:32` 三处同步 | `clampDesktopScale` 单测 + §4 矩阵 |
| **H3** | `desktop-stage.js:418-420` `COMPACT_SCALE=0.6 / WIDTH=220 / HEIGHT=300`；`COMPACT_SCALE` 与 `:69` `DESKTOP_SCALE_MIN=0.6` 同值两处 | **CONFIRMED** | 本机紧凑窗 220×300 CSS → 330×450 物理，占工作区高 450/1528=29% | 768 高屏占 39%，2560×1440@100% 占 21%——同一功能视觉权重差近 2 倍；改基准不会带着它改 | `COMPACT_WIDTH/HEIGHT` 改由 `desktopFitSize(COMPACT_SCALE)` 派生，`COMPACT_SCALE` 直接复用 `DESKTOP_SCALE_MIN` | `desktop-compact.test.mjs:1-6`（`compactPlan enters with set_stage_scale(0.6) then fit_window(220,300)` 是锁点，会一起改） |
| **H4** | 网页 `src/stage.js:56-57` `EDGE_MARGIN=24 / MIN_VISIBLE=48`；壳 `stage.rs:25` `MIN_VISIBLE=64` + `core/src/state.rs:19` `DEFAULT_MIN_VISIBLE=64` | **CONFIRMED** | 无功能损坏（只影响吸边留白） | 两种 surface 吸边力度不同：网页留 48、桌面留 64 | 定义 `MIN_VISIBLE` 一处给两端；网页侧放宽到 64 即可 | 手动拖到四边 |
| **H5** | `renderer.js:266` `MASK_INTERVAL_MS=250`；`desktop-stage.js:117` `MASK_INTERVAL_MS=250`；`src/stage.js:59` `MASK_POLL_MS=250` | **CONFIRMED** | 三份同值，当前行为一致；改采样率必须改三处 | 同左 | 并入 `shared/protocol.js` 一个常量 | grep 常量名（`MASK_INTERVAL_MS` 或 `MASK_POLL_MS`）应为 1 处 |
| **H6** | `renderer.js:757` `resolution: Math.min(window.devicePixelRatio \|\| 1, 2)` | **CONFIRMED** | 本机 DPR=1.5 → 未触顶（1.5<2），无影响 | 300% 缩放的 4K/5K（DPR=3）只按 2x 渲染再被放大 1.5 倍 → 边缘发虚 | 上限提成 `MAX_RENDER_DPR`（配置项），或按像素预算（`min(dpr, sqrt(budget/(w*h)))`） | 在 200%/300% 下截图看边缘；或断言 `app.renderer.resolution` |
| **H7** | 全仓 `screen.width` / `screen.height` / `screen.avail*` / `availLeft` / `availTop` 匹配 **0**（grep 结果只有 `screenX/screenY` 形参名，是指针坐标）；`desktop-stage.js:1633-1637` 只用 `innerWidth/innerHeight`；气泡锚点 `stage.js:554-558` 固定 150/64/0.32 | **CONFIRMED** | 网页模式只能在浏览器窗口所在那块屏；本机单屏，无感 | 双屏用户无法把桌宠/气泡放到副屏；副屏在负坐标时算不出边界（桌面模式由壳处理，不受影响） | 网页模式读 `window.screen.availLeft/availTop/availWidth/availHeight`；README 写清「网页模式跟随浏览器窗口」 | 单测注入假 `window.screen`；双屏真机 |
| **H8** | `main.rs:2965-2977`：`None => 1920×1080@scale 1.0`，注释 `monitor: none reported` | **CONFIRMED** | 不触发（本机有 1 块屏） | 远程桌面/虚拟显示器驱动异常返回空列表时，按 1080p 放在 (0,0)：720p 设备出屏 | 兜底改「保持当前 rect + 800×600」，或直接失败并在 UI 报 `no-monitor` | 单测 `select_monitor(None)`；或临时禁用显示适配器 |
| **H9** | 现网文件 `%APPDATA%\fatfish-shell\stage-state.json` 实读：`"monitorName": "\\\\.\\DISPLAY5"`、`"dpi": 144`、`scale:0.7`、`width:672 height:945`；代码 `core/src/state.rs:54-59`（字段）、`stage.rs:206-227`（bootstrap 写入）、`main.rs:3259/3399/3410`（note_dpi） | **PARTIAL**（行号错，问题对） | 本机 DISPLAY5 与 144 都是当前真实值；`width/height=672/945` = 448×630 CSS × 1.5，证明「页面送 CSS、壳乘 scale」这条链路是通的 | 换显示器/换口 → DISPLAY3 之类，`select_monitor` 有 primary 兜底（`main.rs:2933-2943`）；`dpi` 每次启动被 `note_dpi` 覆盖；macOS/Linux 上该字段无意义 | 读取按「名字 → 相对位置 → primary」三级回退（前两级已有，补第三级）；`dpi` 注释为「上次观测值」 | 改 `monitorName` 为假名重启，看日志 `monitor: name=... work=...` 是否回退 |
| **H10** | 页面 `desktop-stage.js:405-411` round；壳 `stage.rs:212-213` `(CSS*scale).round()`；容差 `desktop-stage.js:1633-1637`（±2） | **PARTIAL** | 本机 0.7 → 448/630 CSS → 672/945 物理，两侧整除无误差 | DPI 感知的常见 scale（0.9/1.25）两侧 round 最多差 1 px，被 ±2 容差吃掉；真正的误差来自 H1 基准分叉（100 px 级），不是 round | 尺寸只在页面算、壳只执行（现状已如此）；壳的 `DEFAULT_*` 降级为「仅首帧」 | 日志对比 `css=`/`physical=` 两值 |
### 1.2 端口 / 主机 / 路径（H11-H21）

| # | 现状证据（已核对） | 判定 | 本机后果 | 换机后果 | 修复位置 | 验证方法 |
|---|---|---|---|---|---|---|
| **H11** | `voice/service.js:120` `sapiWorkDir = config.sapiWorkDir \|\| env.VOICE_SAPI_DIR \|\| 'D:/deng/voice'` | **CONFIRMED**（值）/ 严重性降级 | 不触发：`index.js:110-124` 只有配了 `voice.dir` 才创建服务，且 `normalizeProvider` 默认 `asset`（`voice/service.js:81-89`），SAPI 分支要显式 `provider:"sapi"` | 该路径是 **SSH 远端** gpu-win 的工作目录（`:214` `ssh ... gpu-win powershell`），本机无 D 盘不受影响；但只要有人照抄配置，就会往远端不存在的目录写 | 默认改 `path.join(os.tmpdir(),'fatfish-voice')`，`VOICE_SAPI_DIR` 仍可覆盖；`index.js` 增加透传 `sapiWorkDir` | 单测：`createVoiceService({provider:'sapi', exec:fake})` 断言 exec 参数里的 out 路径 |
| **H12** | `voice/service.js:121` `sapiHost = ... \|\| 'gpu-win'` | **CONFIRMED**（值）/ 严重性降级 | 同上不触发 | 配了 sapi 但没这台主机 → `ssh -o ConnectTimeout=10` 每句卡 10 s 后 `provider_unavailable`（`:214` + `:59-67` 错误分类） | 默认 `null`；`provider==='sapi' && !sapiHost` → 直接 `provider_unavailable:'sapi 未配置主机'`，不发 ssh | 同上；断言未配置时不调用 exec |
| **H13** | `voice/service.js:122-123` `'Microsoft Huihui Desktop'` / `'zh-CN-XiaoxiaoNeural'` | **CONFIRMED** | 不触发（默认 asset）；本机是中文环境，即便启用也「碰巧对」 | 非中文 Windows 没装 Huihui → `voice_unavailable`；英文用户听到中文音色；edge 还需 `EDGE_TTS_TOKEN`（`:253`） | 默认按 `env.LANG \|\| Intl.DateTimeFormat().resolvedOptions().locale` 选（zh→Xiaoxiao/Huihui，其余→`en-US-AriaNeural`/`Microsoft Zira Desktop`），配置项 `voice.name` 覆盖 | 单测注入 `env.LANG=en_US.UTF-8` 断言 voice 名 |
| **H14** | `voice/service.js:276` SSML `xml:lang='zh-CN'` 写死 | **CONFIRMED** | 英文文本也按中文韵律处理 | 任何非中文长句读破（分词/停顿错） | 用请求语言（`synthesize({lang})`）或配置；SSML 里 `xml:lang` 与 `voice` 取自同一来源 | 抓 `path:ssml` 帧断言 lang |
| **H15** | `screen/ocr.js:29-33` `DEFAULT_ROOTS = [env.N5_TESSERACT_ROOTS, path.resolve(process.cwd(),'lab/node_modules'), '/home/luo/dsh/projects/live2d-fatfish/lab/node_modules']`；`:62` 抛 `tesseract.js not found; tried ...`；`package.json:45-48` 无 tesseract 依赖、`files:49-61` 无 `lab/` | **CONFIRMED**（且比原文更糟：`:32` 是作者 Linux 绝对路径） | 本机装了 tesseract 也无用——不在依赖里；OCR 恒 `ocr-unavailable`（本机没跑过 OCR 路径） | 任何 npm 安装都无 `lab/`，除作者工作区外 100% 失败；CWD 不是仓库根也失败 | 删 `DEFAULT_ROOTS`（3 项全删），`tesseract.js` 进 `optionalDependencies`，只走 `import('tesseract.js')`；失败文案改成「可选依赖未安装」 | 打包后 `npm pack` → 装到空目录 → 调 OCR 断言 `ocr-unavailable` 而不是 `lab/node_modules` 字样 |
| **H16** | `ext/lib.js:44-55` 10 个 loopback origin；`:263` 只用于跳过运行时 `permissions.contains`；默认 endpoint `:21 'http://127.0.0.1:8080'`；`reader.js:88-95` 只有「endpoint 的 origin == 当前页 origin」才取 token；测试锁点 `test/manifest.test.mjs:108-110`、样例 `test/payload.test.mjs:235-277` | **CONFIRMED** | 本机 DSH 在 `127.0.0.1:3082`（presence 里 `baseUrl=http://127.0.0.1:3082`）→ **恰好在清单里**，自动取 token 可用；tailnet `:8446` 不在清单也不与 endpoint 同源 → 必须手填 | 任意别的端口（如本机 GUI 的 :8446）：零配置自动发现失败，必须 popup 手填 endpoint + token；功能不坏（`DEFAULT_ORIGINS` 不是白名单，manifest `host_permissions` 是 `http://127.0.0.1/*` 端口不限） | 保留清单但加「读 `chrome.storage` 上次成功的 origin 优先」；把 `PROBE_PORTS` 提成常量让测试循环它，去掉 `:3082` 硬编码样例 | 换端口后不填 popup，看 background 是否自己找到 |
| **H17** | `shell/src-tauri/capabilities/remote.json:11` `https://home-nas.tail4c9a02.ts.net:8444`，紧跟 `:12-13` `http://*:*` / `https://*:*` | **CONFIRMED** | 无影响（通配已覆盖） | 把作者内网主机名打进安装包；对别人永远匹配不到 | 删 `:11`（零功能影响）；`ext/test/manifest.test.mjs:92-102` 的 `tail4c9a02` 断言扩到 `shell/` | grep 全仓 `tail4c9a02` = 0 |
| **H18** | `hosts.example.json:3` `activeHost:"sister"`、`:8` `http://100.86.115.47:3098`；`:15` 又出现 `%LOCALAPPDATA%\\dsh\\fatfish-presence.json` | **CONFIRMED** | 本机 `%APPDATA%\\fatfish-shell\\hosts.json` 是真实配置（1339 B），示例不参与运行 | 照抄示例的用户默认连「姐姐的 Linux 主机」→ 必然失败；泄露内网 IP | 示例改 `http://192.168.1.10:3080` + `<token>`，`activeHost` 改 `"selfcheck"` | 用示例文件启动，看是否落在 needs-config 而不是无限重连 |
| **H19** | `routes.js:1544-1546` `profile = desktop.profile \|\| DSH_PROFILE \|\| 'web'`；`stateDir = desktop.stateDir \|\| path.join(os.homedir(),'.dsh','state','live2d-fatfish',profile)`；现网确实是 `C:\\Users\\luo\\.dsh\\state\\live2d-fatfish\\web` | **CONFIRMED** | 本机与现状吻合（`~/.dsh` 就是 DSH 状态根） | 换 profile / `DSH_HOME` / 容器里 `HOME=/` → token 落到错误位置 → 桌面壳绑定 401 | 先读 `DSH_STATE_DIR` / `DSH_HOME`，再退回 `~/.dsh` | 改 `DSH_HOME` 启动，断言 token 路径跟着变 |
| **H20** | 5 份逐字相同：`call-service.js:108`、`device-service.js:76`、`extension-service.js:26`、`session-service.js:140`、`screen-state.js:22`（都是 `path.join(process.env.HOME \|\| process.env.USERPROFILE \|\| '', expanded.slice(1))` 后 `path.resolve`） | **CONFIRMED** | 本机 HOME/USERPROFILE 都有值，不触发 | `HOME` 与 `USERPROFILE` 都空（服务账号/计划任务/容器）→ `path.join('','x')='x'` → `path.resolve` 相对 CWD；CWD 为 `C:\\Windows\\System32` 时写 `EACCES` | 合并成 `bridge/state-dir.js` 一份；`home` 为空时显式抛错或退 `os.tmpdir()` | 单测 `resolveStateDir('~/x', {env:{}})` 断言 |
| **H21** | 插件 `bridge/presence.js:74-92`：win32 `%LOCALAPPDATA%`、darwin `~/Library/Application Support`、其余 `$XDG_STATE_HOME` 或 `~/.local/state`；壳 `presence.rs:144-174`：win32 `%LOCALAPPDATA%`/`USERPROFILE`，`not(windows)` 一律 XDG/HOME，最后回落**相对路径** `PathBuf::from(FILE)`（`:173`） | **PARTIAL**（结论对、归因错） | Windows 两端都是 `%LOCALAPPDATA%\\dsh\\fatfish-presence.json` → **当前一致**（现网文件 441 B，2 s 心跳） | macOS 上插件写 `~/Library/Application Support/dsh/...`、壳读 `~/.local/state/dsh/...` → 永远发现不到 | 二选一：①删插件 darwin 分支（非 Windows 统一 XDG，零壳改动）；②壳加 `#[cfg(target_os="macos")]` 走 Apple 目录（要重建壳）。建议 ① | 单测 `defaultPresenceFile({platform:'darwin'})` 与壳 `default_path()` 用同一期望值表 |
### 1.3 只对 Windows 成立的前提（H22-H26）

| # | 现状证据（已核对） | 判定 | 本机后果 | 换平台后果 | 修复位置 | 验证方法 |
|---|---|---|---|---|---|---|
| **H22** | `capture.rs:41-43` `WDA_EXCLUDEFROMCAPTURE=0x11`；`:156-180` `ensure_excluded()` → `SetWindowDisplayAffinity`；非 Windows 全模块 `Err("windows only")` 桩（`:15/92-94/131-133/151-153/337-339/426-428/459-466`） | **PARTIAL** | 本机 Win11 26300 ≥ 2004，`SetWindowDisplayAffinity` 可用；日志 `capture_screen: window excluded from capture` 只有真截图时才打 | macOS/Linux：屏幕层整体不可用（有明确报错，不是静默），但**桌宠不会被排除在 OBS/QuickTime 录制之外** → 用户录屏会录到鱼 | 抽 `exclude_from_capture()` 平台接口；非 Windows 明确返回 `unsupported` 并在 UI 标注「录屏可见」 | 本机：开 OBS 窗口采集/显示器采集，确认鱼不在画面；非 Windows 走接口单测 |
| **H23** | `main.rs:3572-3576` `if session == Some(0) { log_now("...FATAL session=0（SSH/服务会话）没有交互桌面...") }`；`shell/tools/verify-window.ps1:3` 「在**已登录的交互桌面**（Session 1）里运行；Session 0 直接拒绝」 | **CONFIRMED** | 本机有交互桌面，不触发 | Linux/macOS 没有 Session 概念，文案误导排障；结论（服务/SSH 下建不了窗）本身对 | 文案按 `cfg!(windows)` 分支；`verify-window.ps1` 头部注明 Windows-only | 单测文案选择函数 |
| **H24** | 壳 `stage.rs:38-46`（win：`APPDATA`，否则 `temp_dir/fatfish-shell`）；`presence.rs:144-174`；`hosts.rs:521-532/575-590`（`APPDATA` → exe 同目录）；插件 `presence.js:74-92` | **CONFIRMED** | 本机都取到 `%APPDATA%` / `%LOCALAPPDATA%`，不触发 | 非 Windows：窗口位置落 temp（重启丢位置，temp 会被清）；插件与壳选的目录不同（见 H21） | 非 Windows 用 XDG（`XDG_CONFIG_HOME`/`XDG_STATE_HOME`），三端共用一份 `state_dir()` 规则 | 单测三平台期望表 + 真机重启看位置是否保留 |
| **H25** | `core/src/state.rs:54-56` 注释 `(\\.\\DISPLAY1)` + `monitor_name: Option<String>`；夹具 `:148` `Some(r"\\.\\DISPLAY1")`、`:178-186` snake_case 回退 | **CONFIRMED** | 现网文件就是 `\\.\\DISPLAY5`（本机真实设备名） | 跨平台同步该文件会带过去一个永远匹配不到的名字；`select_monitor` 有 primary 兜底（`main.rs:2942-2943`），不致命 | 文档标 Windows-only；非 Windows 写 `null` | serde 单测（已有） |
| **H26** | 全仓 grep：`schtasks\|RegisterTaskDefinition\|winreg\|IShellLink\|\.lnk\|Startup` → **无**；只有 `current_exe()`（`main.rs:2694/3216/3589`、`hosts.rs:528/585`） | **CONFIRMED**（排除项） | 不需要动 | 同左 | 不动 | grep 应为 0 |

### 1.4 字体 / emoji / 语言（H27-H30）

| # | 现状证据（已核对） | 判定 | 本机后果 | 换机后果 | 修复位置 | 验证方法 |
|---|---|---|---|---|---|---|
| **H27** | 6 处写法不同：`bubble.js:433` `-apple-system,"PingFang SC","Microsoft YaHei",sans-serif`；`companion-ui.js:58` `FONT`（PingFang 在前）；`panels.js:31` 同上**但** `:36` `H` 只有 `-apple-system,"PingFang SC",sans-serif`（**缺 YaHei**）；`voice-panel.js:66` `system-ui,...,"Noto Sans CJK SC","PingFang SC"`（缺 YaHei）；`desktop-stage.js:2743` `"PingFang SC","Microsoft YaHei"`；`routes.js:1523` 只有 `system-ui,sans-serif` | **PARTIAL** | Windows 上 `panels.js:36` 的小标题没有名字体 → 走 `sans-serif` 系统回退；与同面板 `:31` 可能不同字形 | macOS 上 `desktop-stage.js:2743` 的 YaHei 不存在 → 系统兜底；同一面板两行字体不同 | 定义 `FONT_STACK`（`system-ui,"Segoe UI","Microsoft YaHei","PingFang SC","Noto Sans CJK SC",sans-serif`）一处，6 处引用；`panels.js:36` 必须改 | 截图对比 `:31` 与 `:36` 同屏渲染；或断言 `getComputedStyle` |
| **H28** | `companion-ui.js:213` `WHALE_GLYPH='🐳'`、`:215` `WHALE_EMOJI_FONT`、`:218-237` `WhaleMark` 用 `fontSize:size` 定尺寸 | **CONFIRMED** | Windows 是 Segoe UI Emoji 的扁鲸 | macOS 立体鲸；无 Noto Color Emoji 的 Linux 显示豆腐块；同 `size=96` 三平台占位不同 | 换内联 SVG（`content/`、`lib/` 已有资产通道），`WhaleMark` 改画图标 | 三平台同尺寸截图对齐；或断言 `data-fatfish-whale` 不是 emoji |
| **H29** | `src/companion/vision.js:47-56` 中文提示词（`gist ≤60 字` 在 `:54`）；`screen/ocr.js:25` `DEFAULT_LANG='chi_sim+eng'`（原文写 :23，行号偏 2）；`voice/service.js:123` 中文音色；`contract.js:58-63` `SYSTEM_PROMPT` 反而是英文 | **CONFIRMED** | 本机中文环境，全部合适 | 非中文用户：视觉描述/OCR/语音全中文；英文用户听到中文音色（叠加 H13） | 「陪伴语言」提成配置项，默认跟随 DSH 语言；OCR 语言随文本语言 | 注入 `LANG=en_US` 断言提示词与 lang |
| **H30** | `routes.js:27` 与 `desktop-stage.js:52` 都写 `'大肥鱼.model3.json'`；`desktop-stage.js:53` `encodeURIComponent`；`routes.js:1650/1664` 逐段 `encodeURIComponent`、`:2263` `decodeURIComponent`；磁盘实况 `C:\\dsh\\workspace\\lab\\public\\model` 下 `大肥鱼.model3.json`/`.cdi3`/`.moc3`/`.physics3`/`.png` 全中文名，另有 `大肥鱼.model3.json.orig`（550 B，疑似打补丁留下的备份，**新发现**） | **CONFIRMED** | 本机 UTF-8 正常，`encodeURIComponent` 处理正确 | 不支持 UTF-8 名的文件系统 / GBK 旧 zip 解压后文件名损坏 → 模型 404 | 构建产物用 ASCII 名（`fatfish.model3.json`），显示名另存；`readModel3` 的 FileReferences 同步 | `npm pack` 后解压到非 UTF-8 zip 环境；或断言路由对 ASCII 名也通 |

---
## 2. 7 个失败测试：到底是不是「Windows 假设」

基线复跑（`cd plugin; node scripts/test-all.mjs`）：**61/68 个测试文件通过，用时 14.8 s**，失败集合与任务书给的 7 个**完全一致**。逐文件单跑后，真实失败点如下（不是 7 个问题，是 **3 类**）：

| 文件 | 用例数 | 失败/取消 | 断言位置 | 实际 vs 期望 | 类别 |
|---|---:|---|---|---|---|
| desktop-presence | 13 | 4 失败 | `:51` 目录 mode；`:53` 文件 mode；`:133`/`:150` 路径分隔符；`:348` 日志 mode | `438 !== 448`(0o666 vs 0o700)、`438 !== 384`(0o666 vs 0o600)、`\\var\\state\\...` vs `/var/state/...` | A + B |
| desktop-routes | 16 | 1 失败 | `:731` `statSync(file).mode & 0o777` | `438 !== 384` | A |
| desktop-surface | 6 | 1 失败 | `:171` 同上 | `438 !== 384` | A |
| device-service | 7 | 1 失败 | `:96` 同上 | `438 !== 384` | A |
| extension-video | 6 | 1 失败 | `:123` 同上 | `438 !== 384` | A |
| screen-state | 5 | 1 失败 | `:67` 同上 | `438 !== 384` | A |
| session-service | 14 | 1 失败 + 6 取消 | `:158` 同上（可见）；`:178` `degraded`（被 `:158` 挡住） | `438 !== 384`；`false !== true` | A + C + D |

类别 A = POSIX 0600 断言（**测试 bug**，且暴露一个真实产品缺口）；B = `path.join` 平台化（**生产代码 bug**，潜在）；C = `degraded` 期望过期（**测试 bug**，与平台无关）；D = `runWithTimeout` 的 unref 计时器让用例被判 cancelled（**测试可测性 bug**，与平台无关）。

### 2.1 类别 A：`mode & 0o777 === 0o600` 在 Windows 上永不可能成立（6 文件 / 7 处）

证据：Windows 上 Node 的 `stat().mode` 是**合成值**，只有两种取值 —— 可写文件 `0o666`（十进制 **438**）、只读文件 `0o444`；目录同样 `0o666`。所以 `mode & 0o777` 恒为 `438`，`=== 0o600`（384）或 `=== 0o700`（448）永远 false。实测：

```
node -e "const fs=require('fs');const p=require('os').tmpdir()+'/m.tmp';fs.writeFileSync(p,'x',{mode:0o600});console.log((fs.statSync(p).mode&0o777).toString(8), fs.statSync(p).mode&0o777)"
# 输出：666 438
```

**判定：测试 bug，不是功能 bug。** 生产代码三处都正确表达了意图（`writeFileSync(..., {mode:0o600})` + `chmodSync(0o600)`）：`presence.js:337-338`、`session-service.js:232-233`、以及 grant/device/ext/screen 各自的写盘点。要断言的是**意图**（POSIX 私有权限），而 Windows 没有 POSIX mode 位。

**但顺带暴露一个真实产品缺口**（原文与任务书都没提）：Windows 上这些 token 文件**并不是私有的** —— 没有 POSIX 0600 等价物，ACL 从 `%LOCALAPPDATA%` 继承，同机其他本地用户可读。`desktop-token`（28 B）、`ext-token`（44 B）、`devices.json` 都在这个目录（实测 `C:\\Users\\luo\\.dsh\\state\\live2d-fatfish\\web\\`）。这不是本任务要修的，但应当记一条 issue。

**正确修法（跨平台私有文件权限）**

1. 生产侧抽 `bridge/private-file.js`：
   ```js
   export function writePrivate(file, data) {            // POSIX: 0600 ; Windows: ACL 收紧
     writeFileSync(file, data, { mode: 0o600 })
     try { chmodSync(file, 0o600) } catch {}
     if (process.platform === 'win32') hardenWindowsAcl(file)   // 见下
   }
   ```
   `hardenWindowsAcl` 用 `icacls "<file>" /inheritance:r /grant:r "%USERNAME%:F" /grant:r "SYSTEM:F"`（一次性 spawn，写 token 时各调用 1 次，不在心跳路径上）。
2. 测试侧抽 `test/helpers/mode.mjs`：
   ```js
   export function assertPrivate(t, file) {
     const mode = statSync(file).mode & 0o777
     if (process.platform === 'win32') {
       // Node 只报 0o666 / 0o444：能断言的是「可写且没被误设只读」+ ACL（若实现了 harden）
       t.equal(mode & 0o200, 0o200, 'Windows: 文件应可写')
       if (hardenEnabled) t.match(execFileSync('icacls',[file]).toString(), /luo.*\(F\)/)
       return
     }
     t.equal(mode, 0o600, 'POSIX: 0600')
   }
   ```
3. 7 处断言全部改成 `assertPrivate(t, file)`；`desktop-presence.test.mjs:51` 的目录断言改 `0o700`→ `assertPrivateDir`。
4. 若不想动 7 个文件：至少 `t.skip(process.platform === 'win32', 'POSIX mode')`，但那会让 CI 在 Windows 上永远不验这件事 —— **不推荐**。

### 2.2 类别 B：`path.join` 在 Windows 上给 POSIX 目标拼出反斜杠（生产代码 bug）

`bridge/presence.js:86-91`：
```js
if (platform === 'darwin') return path.join(home, 'Library', 'Application Support', 'dsh', 'fatfish-presence.json')   // ← path.join
const xdg = ...; const stateRoot = xdg && path.posix.isAbsolute(xdg) ? xdg : path.join(home, '.local', 'state')       // ← path.join
return path.join(stateRoot, 'dsh', 'fatfish-presence.json')                                                          // ← path.join
```
`path` 是**宿主**平台的 flavor：在 Windows 上跑 `platform:'linux'` 分支，得到 `\\var\\state\\luo\\...`。这是**函数本身的缺陷**（它声称返回目标平台的路径，却用宿主的分隔符），不是测试苛刻 —— 该函数被设计成「纯函数、可在 Linux 上断言 Windows 布局」（`:70-73` 注释），反过来也必须成立。

**修法（POSIX 路径构造）**：`defaultPresenceFile` 内按目标平台选 joiner ——
```js
const posix = path.posix;                     // darwin / linux 分支
if (platform === 'darwin') return posix.join(home, 'Library', 'Application Support', 'dsh', 'fatfish-presence.json')
const stateRoot = xdg && posix.isAbsolute(xdg) ? xdg : posix.join(home, '.local', 'state')
return posix.join(stateRoot, 'dsh', 'fatfish-presence.json')
```
`expandPresencePath`（`:99-116`）同理：`~` 展开后按「输入串风格」选 joiner（含 `\\` 或盘符 → `path.win32.join`，否则 `path.posix.join`），或干脆只做字符串拼接 `home + text.slice(1)`（`~` 展开本质是字符串替换，不需要 join）。后者更简单、也更符合它 `%VAR%`/$VAR 的字符串替换语义。

注意：**`routes.js:1546` 的 `path.join(os.homedir(), '.dsh', ...)` 是对的**（那是宿主真实路径），不要一起改成 posix。

### 2.3 类别 C：`session-service.test.mjs:178` 的 `degraded` 期望已过期（与平台无关）

把 `:158` 的 mode 断言临时换成恒真后单跑（在 `%TEMP%` 里跑副本，不动仓库），失败前移到 `:178`：
```
not ok 2 - bind persists the follow target without list(); current() fills in after a refresh
  Expected values to be strictly equal:  false !== true     # fromDisk.degraded
```
实现 `session-service.js:395-412`：`if (!cache) { scheduleRefresh(); return { ..., degraded: false, reason: discovery ? 'no-cache' : 'discover-off' } }`，`:408` 的注释明说「会话发现默认关闭是设计选择，不是故障：别把它报成接口超时」。重开的服务没有 controller → `cache` 为 null → 必然 `degraded:false`。

**判定：测试 bug（期望过期），与操作系统无关。** 修法：`assert.equal(fromDisk.degraded, false)` + `assert.equal(fromDisk.reason, 'discover-off')`；若产品真想要「冷缓存算降级」，就带 `discover:true` 再断言 `'no-cache'`。

### 2.4 类别 D：`runWithTimeout` 的 unref 计时器把 6 个用例变成 cancelled（与平台无关）

`session-service.js:246-271` 的 `runWithTimeout` 在 `:257` 起 `setTimeout(apiTimeout)`，紧接 `:267` `timer.unref()`。测试 `:364-395` 用 `list: () => new Promise(() => {})` 制造永不返回的 list，然后 `await ctx.service.refresh()` —— 此时事件循环里**只剩这个被 unref 的计时器**，Node 判定「loop 已排空」，node:test 把该用例标成 `cancelledByParent: Promise resolution is still pending but the event loop has already resolved`，**后面 5 个用例一起被取消**（`:430/:457/:495/:522` 等，全部 `duration_ms: 0`）。

复现（只跑这一个用例，撇开 mode 断言）：
```
node --test --test-name-pattern "custom circuit settings" test/session-service.test.mjs
# not ok 1 - custom circuit settings still work (2 failures / 60 s)  → cancelled 1
```

**判定：可测性 bug（生产行为合理、测试无法驱动）。** `unref()` 的意图是「挂死的宿主 API 不能吊住进程」，这没错；错在**计时器不可注入**。修法：`createSessionService({ timers = { setTimeout, clearTimeout } })`，`runWithTimeout` 用它；测试传假计时器手动 `tick()`，断言稳定且毫秒级。备选（更小改动）：测试里在 `await refresh()` 前后各 `await new Promise(r => setTimeout(r, 40))` 保活 —— 能过，但仍依赖真实时间，不推荐。

### 2.5 一句话回答「是不是只是 Windows 假设」

**不是。** 7 个文件里 **6 个**是同一个 POSIX mode 断言（测试 bug）+ 1 个路径分隔符（生产代码小 bug）；**session-service 混进了 2 个与平台完全无关的真问题**（过期期望 + unref 计时器），只是被 mode 断言挡在后面，从来没被看见。修完 A+B 后 Windows 上应是 68/68，但 session-service 还会红 —— 必须同时修 C+D。

---
## 3. presence 心跳在当前 Windows 上到底坏没坏

结论先说：**没坏，现在是活的。** 日志里那 126 行 EPERM 全部是**瞬态失败且下一拍就恢复**，把它们读成「presence 坏死」是误读。

### 3.1 现网事实（2026-12-09 13:19 实测）

| 观测 | 值 |
|---|---|
| `%LOCALAPPDATA%\\dsh\\fatfish-presence.json` | 存在，441 B，**mtime 距采样 0.8 s** |
| `updatedAt` | `1796793584351` = `2026-12-09T05:19:44.351Z`，与 `Date.now()` 差 < 1 个心跳（2 s） |
| 内容 | 合法 UTF-8 JSON，`JSON.parse` 通过；`hostId=win-local`、`label=妹妹 · 本机`、`baseUrl=http://127.0.0.1:3082`、`port=3082`、`pid=12840`、`heartbeatMs=2000`、`grantFile=C:\\Users\\luo\\.dsh\\state\\live2d-fatfish\\web\\desktop-token` |
| `presence-error.log` | 55,285 B / **252 行**：`stage=write-failed code=EPERM` **126** 行 + `stage=recovered code=EPERM` **126** 行，**严格 1:1 配对**；最早 `2026-12-03T03:19:20Z`，最晚 `2026-12-08T15:42:32Z`（本地 23:42），此后 **13.5 小时零新增** |
| 失败路径 | **唯一一个**：`C:\\Users\\luo\\AppData\\Local\\dsh\\fatfish-presence.json`，code 恒为 `EPERM`，`message` 恒为 `EPERM: operation not permitted, rename '<target>.<pid>.<hrtime>.tmp' -> '<target>'` |
| 涉及进程 | 19 个不同 pid（30032…39268），即 19 次宿主重启；每个 pid 0-10 次失败 |
| 副作用残留 | `%LOCALAPPDATA%\\dsh\\` 下 **130 个 `fatfish-presence.json.<pid>.<n>.tmp`** 垃圾文件（12-03 至 12-08），全部 440/441 B 的「写好了但没改名成功」的快照 |

### 3.2 根因（已在本机复现，不是猜测）

`write()`（`bridge/presence.js:329-351`）是「写临时文件 → `renameSync` 覆盖目标」的原子写。**POSIX 上 rename 覆盖被打开的文件是合法的；Windows 上不是**：目标文件只要被任何句柄以「不允许删除共享」的方式打开着，`MoveFileEx(MOVEFILE_REPLACE_EXISTING)` 就返回 `ERROR_ACCESS_DENIED`，Node 侧表现为 `EPERM`。

本机三个对照实验（都在 `%TEMP%` 的独立目录，不碰真实 presence 文件）：

| 实验 | 操作 | 结果 |
|---|---|---|
| 1 | 无竞争，连续 50 次 write+rename | **50/50 成功**，0 失败 |
| 2 | 同进程用 `fs.openSync(target,'r')` 拿着目标句柄，再连续 50 次 | **50/50 EPERM** |
| 3 | worker 线程持续 `readFileSync(target)`，主线程连续 3000 次 | **2992/3000 EPERM**，8 成功（1.7 s 内） |

实验 2/3 精确复刻了日志里的错误码与文案。**所以根因是：读方与 2 s 心跳撞车**，而不是权限、不是杀软、也不是「presence 路径不可写」（写临时文件那一步从未失败过，失败的一定是 rename）。

谁在读？本机能读该文件的至少三类：①桌面壳 `presence.rs:177-179 discover()`；②插件自己的诊断/`routes.js` `/info`、`op=presence`；③任何第二次启动的 DSH 副本。日志里失败集中在 12-08 22:30–23:42（用户在用桌面舞台/诊断的时段），之后安静，符合「有读才有失败」的模型。**具体是哪一个读方无法从日志区分**（日志不记对端），需要 `handle.exe -a fatfish-presence.json` 或 Process Monitor 抓 `CreateFile` 才能钉死 —— 但对修法没有影响，因为修法是让写方不依赖「没人读」。

### 3.3 判定与修法

| 项 | 判定 |
|---|---|
| 心跳是否坏死 | **否**（2 s 一跳，文件新鲜；`tick()` 的 interval 不依赖上一次成功，`:387`） |
| 是否有真实故障 | **是**，两种：①**每次失败留一个 tmp 垃圾**（无清理，已积 130 个）；②失败窗口内 2 s 一次的文件更新中断（读者可能拿到旧 `updatedAt`，`presence.rs` 的 stale 判定是「3× 心跳、封顶 10 s」，所以**不会误判离线**——除非连续 5 拍都撞车，概率极低） |
| 日志本身的可读性 bug | `:342-345` 在**恢复时**写 `stage=recovered code=<上次的错误码>`，于是出现「126 条 recovered 也带 EPERM」的假象 —— 正是这一点让人误读成两倍故障 |

**修法（`bridge/presence.js:329-351`，小改、零新依赖）**

```js
function write() {
  if (!target) { ... }
  const temp = `${target}.${pid}.${process.hrtime.bigint()}.tmp`
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    writeFileSync(temp, `${JSON.stringify(payload(), null, 2)}\n`, { mode: 0o600 })
    try { chmodSync(temp, 0o600) } catch {}
    try { renameSync(temp, target) }
    catch (error) {
      if (!RETRYABLE_WIN_RENAME.has(error.code)) throw error          // EPERM/EBUSY/EACCES
      // 读者句柄让 replace 失败：退化为原地覆盖（同一路径、单次 write，最多 441 B）
      writeFileSync(target, `${JSON.stringify(payload(), null, 2)}\n`, { mode: 0o600 })
    }
    writes += 1; lastWriteAt = now()
    if (lastError) { logError('recovered', null, `after ${failures} failure(s)`); lastError = null }
    return true
  } catch (error) { recordFailure('write-failed', error); return false }
  finally { try { unlinkSync(temp) } catch {} }                           // ← 不再漏 tmp
}
```
要点：①`finally` 删 tmp（顺带把已有的 130 个清掉，需一次性清理脚本）；②rename 遇 `EPERM/EBUSY/EACCES` 退化为原地写（Windows 上 441 B 的单次 write 几乎不可能被读者看到半截，且下一拍 2 s 内自愈）；③`recovered` 行不再携带旧 code。

同族风险（同一个「POSIX rename-over-open」假设，审计没归到 H 系列，**新发现**）：`session-service.js:231-234` 写 `bind.json`、`routes.js` 写 `desktop-token`/`ext-token`、`bridge/presence.js` 写 `presence` 全是同一个模式，都可能撞同一个坑。建议把「原子写」收成一个 `bridge/atomic-write.js`，一次修完。

---
## 4. 本机显示器事实 + 可执行验收矩阵

### 4.1 枚举结果（PowerShell + Win32 API，2026-12-09 13:2x）

```
SCREEN \\.\\DISPLAY5 primary=True physical_bounds=2560x1600 at (0,0) work=2560x1528 dpiX=144 dpiY=144 scale=1.5
MONITOR_COUNT=1
AppliedDPI=144
GPU Intel(R) UHD Graphics        cur=2560x1600@240Hz
GPU NVIDIA GeForce RTX 5060 ...  cur=2560x1600@240Hz
GPU GameViewer Virtual Display Adapter cur=(空)   ← 存在但未激活（远程串流虚拟屏）
WMIMON DISPLAY\\BOE0CD1\\4&3385884a&0&UID8388688_0 / ...5&12638813&0&UID4353_0
OS=Microsoft Windows NT 10.0.26300.0   Node v22.19.0
```

要点：**单屏、2560×1600、240 Hz、150% 缩放（DPI 144）**、工作区 2560×1528（任务栏 72 物理 px = 48 CSS）。`GetDpiForMonitor` 必须在**进程已声明 per-monitor-v2 感知**后才有意义：默认（unaware）返回 96，会误导成 100%。正确做法：先 `SetProcessDpiAwarenessContext(-4)` 再查（本报告的数值就是这么取的）。

`C:\\Users\\luo\\.dsh\\...` 与插件内的中文字符串用 Node 读是合法 UTF-8；PowerShell `Get-Content -Raw` 显示成 `濡瑰 路 鏈満` 是**管道代码页**问题，不是文件损坏。

### 4.2 验收矩阵（数值由插件 `desktopFitSize()` + 复刻 `geometry.rs` 算出，复刻件已用 `geometry.rs` 自带单测自检通过）

自检：`clampVisible`/`clampRect` 复刻件在 `clamp_visible_keeps_min_visible_on_every_edge`（期望 x=1856,y=1016）、`clamp_visible_handles_negative_work_origin`（-576,-736）、`fully_inside_clamp_*`（y+h=1040）四组用例上逐值一致。

| 屏幕 / 缩放 | 工作区(CSS) | stage scale | CSS 盒 | 物理盒 | 装得下? | 最终 y | 头顶出屏 | 该屏最大可用 scale |
|---|---|---:|---|---|---|---|---|---:|
| **1366×768 @100%** | 1366×728 | 1.0 | 640×900 | 640×900 | **NO** | −172 | **172 px** | **0.80** |
| 1366×768 @100% | 1366×728 | 1.8 | 1152×1620 | 1152×1620 | NO | −892 | 892 px | 0.80 |
| 1920×1080 @100% | 1920×1040 | 1.0 | 640×900 | 640×900 | yes | 140 | no | 1.15 |
| 1920×1080 @100% | 1920×1040 | 1.8 | 1152×1620 | 1152×1620 | NO | −580 | 580 px | 1.15 |
| **1920×1080 @150%** | 1280×693 | **1.0** | 640×900 | 960×1350 | **NO** | −310 | **310 px** | **0.77** |
| 1920×1080 @150% | 1280×693 | 0.8 | 512×720 | 768×1080 | NO | −40 | 40 px | 0.77 |
| 1920×1080 @150% | 1280×693 | 0.7 | 448×630 | 672×945 | yes | 95 | no | 0.77 |
| **本机 2560×1600 @150%** | 1707×1019 | **1.0** | 640×900 | 960×1350 | yes | 178 | no | **1.13** |
| 本机 2560×1600 @150% | 1707×1019 | 0.7（现网值） | 448×630 | 672×945 | yes | 583 | no | 1.13 |
| 本机 2560×1600 @150% | 1707×1019 | **1.8** | 1152×1620 | 1728×2430 | **NO** | −902 | **902 px** | 1.13 |
| 2560×1600 @200% | 1280×748 | 1.0 | 640×900 | 1280×1800 | **NO** | −304 | **304 px** | **0.83** |
| 2560×1600 @200% | 1280×748 | 0.8 | 512×720 | 1024×1440 | yes | 56 | no | 0.83 |
| 3840×2160 @150% | 2560×1392 | 1.0 | 640×900 | 960×1350 | yes | 738 | no | 1.54 |
| 3840×2160 @150% | 2560×1392 | 1.8 | 1152×1620 | 1728×2430 | **NO** | −342 | 342 px | 1.54 |

读法（这三行就是 H1/H2 的真正门槛，比原文的 1366×768 说法有用得多）：

1. **本机默认就踩线**：默认 scale=1.0 时 900 CSS 装得下（工作区 1019 CSS），但**允许的最大 1.8 远大于「装得下的最大 1.13」** —— 用户把滚轮推到 1.2 以上就开始裁头，而 UI 不阻止。
2. **最常见的笔记本屏（1080p@150%）默认就坏**：工作区只有 693 CSS，`scale=1.0` 时头顶出屏 310 px；要 0.77 才能整窗可见。
3. **1366×768@100%** 确如原文所说「装不下」，但机制不是 refit 循环，而是**底部钉住后上衣顶出屏 172 px**（`y=-172`），页面 `innerHeight` 仍是 900，`windowMatches()` 返回 true → 不会自愈、也不会报错。

### 4.3 本机可执行的验收矩阵（含模拟手段与替代方案）

| # | 验收项 | 本机怎么执行 | 断言 |
|---|---|---|---|
| A1 | 150%（本机原生） | 直接启动壳 | `startup geometry` 日志 `scale=1.5 dpi=144`；窗口物理盒 = CSS×1.5；`fit_window:` 行 `css=640.0x900.0 scale=1.5 physical=960x1350` |
| A2 | 100% / 200% | **三种手段**（按可信度降序）：① `--force-device-scale-factor=1.0/2.0` 加进 `tauri.conf.json:25` 的 `additionalBrowserArgs`（只影响**页面侧** CSS/DPR/canvas，不改壳用的 OS `monitor.scale_factor()`）；② WebView2 devtools 的 device emulation（同上）；③ 真机改缩放（会影响用户正在用的 DSH，**本任务禁止**，交由用户单独窗口期） | ①看 `renderer.resolution`、`devicePixelRatio`、CSS 断点；②看 `desktopFitSize`→`fit_window` 的 css 值 |
| A3 | 1366×768 | 用 §4.2 的**纯函数表**做回归（`desktopFitSize` + 复刻 clamp），再用 `tauri.conf.json` 临时把初始窗设 1366×728 跑一次——**不推荐**；正解是给页面加「按工作区高度自动降 scale」后用单测锁 | 表格 14 行逐值一致；`maxStageThatFits` 与窗口实际 `y` 一致 |
| A4 | 负坐标 / 多屏 | **无法在本机真机复现**（1 块屏）。替代：`cargo test -p fatfish-core`（已有 `clamp_visible_handles_negative_work_origin`、`screen_to_viewport_handles_negative_coordinates`、`test_existing` 里 `x:-120,y:240` 用例）；Rust 可用（`C:\\Users\\luo\\.cargo\\bin\\cargo.exe`）。真机路线：`GameViewer Virtual Display Adapter` 已在设备列表里，激活后可在「显示设置→扩展」造第二块屏并把主屏拖到右侧产生负坐标（**需用户同意**，会改显示拓扑） | 4 个 Rust 单测全绿；再补一条 `select_monitor` 用假 `available_monitors` 的单测 |
| A5 | 任务栏高度变化（48/72/96 物理） | 改任务栏位置/自动隐藏后重启壳体，看 `monitor: ... work=(0, 0) WxH` 是否随之变；`clamp_rect` 用新 work | 日志 work 高度变化，窗口 y 跟着变 |
| A6 | 高 DPI 下鼠标坐标 | 本机 150% 已覆盖：`screen_to_viewport` 用 `1.5` 除；点四个角看 hit-test 是否准 | `verify-window.ps1 -Attach`（Windows-only 工具，需交互桌面） |
| A7 | compact 220×300 在 768 高屏 | 用 A3 的纯函数算比例（300/768=39%） | 仅数值验收 |

**无法真机模拟的项 → 一律降级为「纯函数/几何单测 + 日志断言」**，这是本仓库已有的成熟做法（`core/src/geometry.rs` 33 个单测、`desktop-stage.test.mjs` 的 `createRefitBudget`/`desktopFitSize` 直测）。具体替代清单：

* 多屏/负坐标/竖屏 → `cargo test -p fatfish-core`（几何 + state 的 clamp），外加给 `select_monitor` 抽纯函数 `choose_monitor(list, wanted) -> Option<Monitor>` 后单测（现在它直接吃 `&WebviewWindow`，不可测）。
* 100/150/200% → `--force-device-scale-factor` 验页面 + 纯函数表验壳侧；壳的 `monitor.scale_factor()` 只能真机或 mock 掉 `select_monitor`。
* 1366×768 → 纯函数表 + 一条「窗口高度不得超过工作区，超了就降 scale」的回归测试（这条测试**现在还不存在**，是 H1 修法的验收点）。

---
## 5. 六条「必坏项」的代码级修复方案（H11-H13 / H15 / H16 / H21）

先说总判断（与原文不同）：**这 6 条在默认安装、默认配置下没有一条会触发**。所以修法不是「救火」，而是「把作者机器/零配置假设从默认值里赶出去」，成本都很低。

### 5.1 H11 硬编码 SAPI 工作目录 D:/deng/voice

* 位置：`plugin/voice/service.js:120`（`createVoiceService()` 内）。
* 改法：`const sapiWorkDir = config.sapiWorkDir || env.VOICE_SAPI_DIR || path.join(os.tmpdir(), 'fatfish-voice')`。当前文件只 import 了 `path`/`fs` 等，需补 `import os from 'node:os'`。
* 配置项：`voice.sapiDir`。注意 `index.js:114-119` 目前**没有透传** `sapiWorkDir/sapiHost/sapiVoice`，必须补，否则用户除了改代码没有别的入口。
* 测试：`plugin/test/voice*.test.mjs` 加一条 `createVoiceService({ provider:'sapi', sapiWorkDir: undefined, exec: fakeExec })`，断言 `fakeExec` 收到的命令里 out 路径以 `os.tmpdir()` 开头、且不含 `D:`。
* 重建壳：**不需要**。

### 5.2 H12 硬编码 SAPI 主机名 gpu-win

* 位置：`plugin/voice/service.js:121`。
* 改法：`const sapiHost = config.sapiHost || env.VOICE_SAPI_HOST || null`；在 `sapiProvider` 入口（`:188-192` 一带）加前置门：未配置就返回 `{ ok:false, code:'provider_unavailable', message:'sapi host not configured (VOICE_SAPI_HOST / voice.sapiHost)' }` —— **不要**对着不存在的 DNS 名跑 `ssh -o ConnectTimeout=10`（`:214`）。
* 配置项：`voice.sapiHost`（透传同上）。
* 测试：断言「未配置 sapiHost 时 exec 不被调用」；`providerOrder('sapi')` 仍为 `['sapi','asset']`，保持 `RETRYABLE` 语义（`voice/service.js:43-47`）。
* 重建壳：**不需要**。

### 5.3 H13 中文默认音色

* 位置：`plugin/voice/service.js:122-123`。
* 改法：抽 `pickDefaultVoices(locale)`：
  ```js
  const locale = String(env.LANG || env.LC_ALL || Intl.DateTimeFormat().resolvedOptions().locale || 'en-US')
  const zh = /^zh/i.test(locale)
  const sapiVoice = config.sapiVoice || env.VOICE_SAPI_VOICE || (zh ? 'Microsoft Huihui Desktop' : 'Microsoft Zira Desktop')
  const edgeVoice = config.edgeVoice || env.VOICE_EDGE_VOICE || (zh ? 'zh-CN-XiaoxiaoNeural' : 'en-US-AriaNeural')
  ```
* 配置项：沿用 `config.edgeVoice` / `config.sapiVoice`，新增 `voice.name`。
* 测试：注入 `env.LANG='en_US.UTF-8'` 断言 `edgeVoice==='en-US-AriaNeural'`；zh 环境断言 Xiaoxiao。
* 重建壳：**不需要**。

### 5.4 H15 OCR 依赖 CWD/lab/node_modules

* 位置：`plugin/screen/ocr.js:29-33`（`DEFAULT_ROOTS` 三项）、`:53-64`（`loadTesseract` 的 fallback 循环）、`plugin/package.json:40-48`。
* 改法：
  1. 删 `DEFAULT_ROOTS` 整个常量与 `:53-61` 的 require-from-root 循环（`createRequire`/`pathToFileURL` 若只此处用也删）；
  2. `loadTesseract` 只留 `await import('tesseract.js')`，失败时 `code='ocr-unavailable'`，文案改「可选依赖 tesseract.js 未安装（npm i tesseract.js）」；
  3. `package.json` 增加 `optionalDependencies`，内容只有一项 `tesseract.js: ^7.0.0`（optional 装不上不影响主安装）。
* 配置项：**建议连 `N5_TESSERACT_ROOTS` 一起删**——它是同一假设的通用化（到别的目录捞 node_modules），保留就是留后门。真要自定义让用户 `npm link`。
* 测试：加「无 lab/ 时 `loadTesseract()` 抛 `code==='ocr-unavailable'` 且 message 不含 `lab/node_modules`」；把现有断言反转。
* 重建壳：**不需要**；但**要让改动生效必须重新打包发布插件**（`files` 清单本身不用改）。

### 5.5 H16 固定 10 个 loopback origin

* 位置：`outer/ext/lib.js:44-55`（`DEFAULT_ORIGINS`）、`:259-270`（`isEndpointAllowed`）、`outer/ext/popup.js:17/122/365`、测试锁点 `outer/ext/test/manifest.test.mjs:108-110` 与 `test/payload.test.mjs:235-277`。
* 改法（三刀，都不改语义）：
  1. `DEFAULT_ORIGINS` 改名 `COMMON_LOOPBACK_ORIGINS`，新增 `export const PROBE_PORTS = [8080, 3080, 3082, 3000, 5173]`，由 `PROBE_PORTS.flatMap(p => ['http://127.0.0.1:' + p, 'http://localhost:' + p])` 生成 —— 端口只写一份。
  2. `background.js` 的 `getSettings()` 加「首次运行且 storage 无 endpoint 时读 `chrome.storage.local.lastGoodOrigin`」，popup 保存成功时写回；这样换端口只需成功一次，不再依赖清单。
  3. 清单**保留**（它只省一次 `permissions.contains`），注释里已写清「不是白名单」（`lib.js:31-43`），保留即可。
* 测试改动：`manifest.test.mjs:108-110` 的 `for (const port of ['8080','3080','3082'])` 改成 `for (const port of PROBE_PORTS)`；`payload.test.mjs` 里把 `:3082` 当固定样例的 3 处改成 `PROBE_PORTS[2]`，或直接用非清单端口 `8081`（`:317-318` 已在用）验证「走 optional」。
* 重建壳：**不需要**（扩展重载即可）。

### 5.6 H21 presence 路径两端不一致

两个方案，只能选一个，**不要双写**（项目规则禁止兼容垫片）：

| 方案 | 改动 | 代价 | 建议 |
|---|---|---|---|
| **① 删插件的 darwin 分支**（非 Windows 一律 XDG） | `bridge/presence.js:86-88` 删 3 行，darwin 与 linux 合流；壳不动 | 0 行壳改动；背离 Apple 目录约定（该文件只给本机壳用，不参与 macOS 工具链） | **推荐** |
| ② 壳补 macOS 分支 | `presence.rs:144-174` 加 `#[cfg(target_os = "macos")]` 走 `~/Library/Application Support`；`stage.rs:38-46`（现在 mac 落 temp）、`hosts.rs` 同步 | 要改壳 + **重建**（cargo build → nsis → 重装/重签名），且必须在 macOS 上验 | 确定要发 macOS 版才做 |

* 测试：`desktop-presence.test.mjs:119-146` 的路径表加 `platform:'darwin'` 一行，期望值取方案 ① 的 XDG 路径；若走 ②，壳侧 `#[cfg(test)]` 断言 `default_path()` 与插件同一张表。
* 重建壳：①**不需要**；②**需要**。

### 5.7 「哪些要重建壳」总表

| 改动 | 重建壳? | 生效方式 |
|---|---|---|
| H11 / H12 / H13 / H15 | 否 | 重装/重载插件 + 重启宿主（**需用户操作，不要替他重启**） |
| H16 | 否 | Chrome 扩展页「重新加载」 |
| H21 方案 ① | 否 | 同插件 |
| H21 方案 ② | **是** | cargo build → nsis → 覆盖安装；`presence.rs` + `stage.rs` + `hosts.rs` 三处必须一起改 |
| （参考）H1/H2/H8/H9/H10/H22/H23/H24/H25 | **是** | 都在 `shell/src-tauri` 或 `shell/core` |

---

## 6. 复核中新发现的问题（原文没有）

| # | 问题 | 证据 | 影响 |
|---|---|---|---|
| N1 | **`screen/ocr.js:32` 硬编码作者 Linux 绝对路径** `/home/luo/dsh/projects/live2d-fatfish/lab/node_modules` | 源码直读 | 原文只写 `:30-31`；这条比 CWD 猜测更露骨，任何机器上都是死路径 |
| N2 | **session-service 藏着 2 个与平台无关的真问题**（`:178` 过期 `degraded` 期望；`runWithTimeout` 的 unref 计时器导致 6 用例 cancelled） | §2.3 / §2.4 实测 | 修完 Windows 断言仍会红；原文把它们一并归因成「Windows 0600/path.join」 |
| N3 | **presence 每次写失败漏一个 `.tmp`**，已积 **130 个**（440/441 B，含 hostId/hostname/端口，不含 token） | `%LOCALAPPDATA%\\dsh` 实测；`presence.js:329-351` 无 cleanup | 磁盘垃圾 + 信息残留；原文只诊断「心跳坏没坏」 |
| N4 | **`recovered` 日志行携带上次错误码**，造成「126 条 recovered 也带 EPERM」的假象 | `presence.js:342-345` | 这是本次误判的直接源头 |
| N5 | **窗口基准有第三个值**：`tauri.conf.json:15-16` 720×900 | 源码直读 | H1 的「两个尺寸分叉」实为三处（720/800/900），改的时候容易漏 |
| N6 | **模型目录里有 `大肥鱼.model3.json.orig`（550 B）** | `C:\\dsh\\workspace\\lab\\public\\model` 实列（正常 model3 为 3,954 B） | 疑似打补丁留下的备份；构建脚本若按前缀/扩展名挑文件有误读风险 |
| N7 | **Windows 上 token 文件不是私有的**（无 0600 等价物，ACL 继承 `%LOCALAPPDATA%`） | §2.1 实测 + 目录实列（`desktop-token` 28 B、`ext-token` 44 B、`devices.json`） | 同机多用户可读；建议记 issue，本次不改 |
| N8 | **`bind.json` / token / presence 三处都是「rename 覆盖」写盘** | `session-service.js:231-234`、`presence.js:339`、routes 的 token 写盘 | 同一个 Windows 陷阱（§3.2 实验 2/3 已复现），建议收成 `bridge/atomic-write.js` |

---

## 7. 未决问题（需要用户/Lead 决定）

1. **H21 选哪个方案**（删 darwin 分支 vs 改壳重建）—— 取决于是否要发 macOS 版。本报告推荐 ①。
2. **H1/H2 的修法方向**：把基准降到装得下（800 或按屏派生），还是引入「按工作区高度自动降 scale」？后者才真正解决 1080p@150%（默认 1.0 就裁 310 px）和本机 scale>1.13 的情况；前者只解决跳变。§4.2 已把两种方案的门槛算出来。
3. **谁在读 presence 文件**（§3.2）：日志不足以定论，需 `handle.exe` / Procmon 抓一次；若确认是壳的 `discover()`，可让壳只在窗口激活时读（降低撞车概率，但**不能替代** §3.3 的写方修复）。
4. **本机无法真机验的项**：100%/200% 缩放、1366×768、负坐标多屏。需要用户给窗口期改缩放/显示拓扑，或接受「纯函数 + Rust 单测」替代验收（§4.3）。
5. **session-service 的 `degraded` 语义**以哪边为准（`:408` 注释说「不是故障」，测试说 true）—— 属产品语义，需作者确认后改一侧。
6. 未验证项：Linux/macOS 上 session-service 的 6 个 cancelled 是否同样出现（推断同样，因为只依赖 unref 计时器）；H27 的「落到宋体」视觉结论；H22 的 macOS 录屏后果。

---

## 附录 A：本次复核跑过的命令与结果

| 命令 | 结果 |
|---|---|
| `cd plugin; node scripts/test-all.mjs` | **61/68 文件通过，14,761 ms**；FAIL 集合 = desktop-presence / desktop-routes / desktop-surface / device-service / extension-video / screen-state / session-service |
| `node --test test/desktop-presence.test.mjs` | 13 用例：9 过 / **4 失败**（`:51` 438≠448、`:53` 438≠384、`:133` 与 `:150` 路径分隔符、`:348` 438≠384） |
| `node --test test/desktop-routes\|desktop-surface\|device-service\|extension-video\|screen-state` | 各 **1 失败**，全部是 `mode & 0o777 === 0o600`（`:731` / `:171` / `:96` / `:123` / `:67`） |
| `node --test test/session-service.test.mjs` | 14 用例：7 过 / **1 失败（`:158` mode）/ 6 cancelled** |
| `node --test --test-name-pattern "custom circuit settings" test/session-service.test.mjs` | **cancelled 1**（`Promise resolution is still pending but the event loop has already resolved`）→ 证明与 mode 断言无关 |
| 把 `:158` 断言在 `%TEMP%` 副本里改成恒真后重跑 | 失败前移到 **`:178` `false !== true`**（`fromDisk.degraded`）→ 暴露第二个真问题 |
| `node -e` 写一个 0600 文件/0700 目录再 stat | `file 666 438`、`dir 666 438` → Windows 上该断言恒不可能成立 |
| 写盘竞态实验 1/2/3（`%TEMP%` 独立目录） | 无竞争 **50/50 成功**；持读句柄 **50/50 EPERM**；并发读 **2992/3000 EPERM** → 精确复刻日志错误 |
| `presence-error.log` 统计 | 252 行 = 126 `write-failed/EPERM` + 126 `recovered/EPERM`（1:1），19 个 pid，单一路径 |
| `%LOCALAPPDATA%\\dsh` 列表 | `fatfish-presence.json`（mtime 差 0.8 s）+ **130 个 `.tmp` 残留** |
| Node 读 `fatfish-presence.json` | 441 B，UTF-8 合法，`JSON.parse` 通过，`updatedAt` 与当前只差 0.5 s |
| PowerShell `SetProcessDpiAwarenessContext(-4)` + `GetDpiForMonitor` | 1 屏 `\\.\\DISPLAY5` 2560×1600@240Hz，工作区 2560×1528，DPI 144 / 150% |
| 矩阵脚本（`desktopFitSize` + 复刻 `geometry.rs`） | 14 行矩阵（§4.2），复刻件对 4 组 Rust 单测期望值逐值一致 |
| `cargo --version` | 可用（`C:\\Users\\luo\\.cargo\\bin\\cargo.exe`）；本次**未跑** `cargo test`（避免在 worktree 生成 target/，留到验收阶段） |

## 附录 B：判定口径

* **CONFIRMED**：原文的「位置 + 数值 + 后果」三样都能在源码/实测里复现。
* **PARTIAL**：核心事实（常量/路径/端口确实写死）成立，但原文给的**机制、归因或行号**至少一处错，照它修会修错地方。
* **FALSE**：核心事实不成立（本次无）。
* 「必坏」= 默认安装、默认配置、不额外设置就会失败。按此口径，原文 6 条必坏项实际是 **0 条**；换成「换机 / 换平台 / 零配置」口径才是 6 条。
