# 壳「连不上 DSH 就变成回退页」调研（2026-12-09）

> 只读调研，未改任何代码、未 commit、未启停进程。
> 代码基线：`E:\root\projects\live2d-fatfish\handoff-20261208\shell`（与 `E:\root\projects\live2d-fatfish\shell` 逐文件 SHA256 相同）
> 运行基线：`E:\apps\FatFish\fatfish-shell.exe`（2.1.0，2026-12-07 23:00:13）
> 宿主：DSH `127.0.0.1:3082`（外卖 `https://node.tail4c9a02.ts.net:8446/`）

---

## 一句话结论

**主人看到的「回退页」就是壳自带的 `dist/index.html`（`<title>FatFish · 回退/诊断面板</title>`）：M6 本该在离线时导航到内置舞台 `offline-stage.html`，但 2.1.0 这次构建的 `dist/` 里根本没有这个页面（也没有 22 MB 的离线模型），Tauri 的资产解析器找不到文件就**静默回退到 `index.html`**；同时壳每次启动的第一个文档也是 `index.html`，所以「断连」和「刚启动」都会先亮一下诊断面板。离线鱼（`bootOffline`/`mountOfflineStage`）代码是完整的、能独立渲染呼吸/眨眼/追视，只是从来没被喂到资源。**

---

## 0. 证据速览（先钉死「哪个 exe、哪份 dist、哪一行日志」）

| # | 事实 | 证据 |
|---|---|---|
| E1 | 正在跑的 exe 就是 12-07 23:00 那次构建，三份文件字节相同 | `E:\apps\FatFish\fatfish-shell.exe`、`handoff-20261208\artifacts\fatfish-shell-2.1.0-EF84.exe`、`shell\src-tauri\target\release\fatfish-shell.exe` 三者 **5,208,064 B**，SHA256 全为 `EF8406A6…94BE4` |
| E2 | 本次构建的 `dist/` 只有 4 个页面，**没有离线舞台、没有离线模型** | `handoff-20261208\shell\dist\` = `config.html 18452`、`index.html 17623`、`offline.html 13321`、`spike.html 13093`；`shell\dist\` 内容相同 |
| E3 | exe 里确实没有离线资源 | 二进制串扫描（Latin1）：`offline/model` 0 次、`offline/core` 0 次、`moc3` 0 次、`ubism` 0 次、`offline-stage` 1 次（只是 `conn.rs:44` 的常量） |
| E4 | **上一版 2.0.0 是带离线鱼的**（回归点） | `E:\apps\FatFish\fatfish-shell.exe.bak-2.0.0-20261207-211911`（19,133,952 B）里 `offline-stage` 2 次、`offline/model` **63 次**、`ubism` 1 次 |
| E5 | 生成物在旧工作区还活着（22.0 MB） | `E:\root\projects\legacy\r10\shell\dist\offline-stage.html` 1,813,622 B；`dist\offline\{core\live2dcubismcore.min.js 207,155, model\大肥鱼.moc3 16,498,560, model\大肥鱼.png 682,204, …}`；`dist\offline` 合计 **22.0 MB** |
| E6 | 这两个生成物被 `.gitignore` 排除，且生成脚本已丢失 | `shell\.gitignore:10-14`（注释写明由 `bin/r10-build-shell.sh` 生成）；该脚本在 `handoff-20261208\shell\bin\`、`live2d-fatfish\shell\bin\`、`legacy\r10\bin\` **均不存在**；`shell\tools\build.ps1` 与 `package.json` 里也没有任何准备步骤 |
| E7 | Tauri 2.13.0 找不到资产时**静默回退 index.html** | `tauri-2.13.0/src/manager/mod.rs:417-444`：`get(path)` → `get(path.html)` → `get(path/index.html)` → `get("index.html")`，全都不中才报错 |
| E8 | 日志证明真的发生了这条回退 | `%TEMP%\fatfish-shell.log`（35,438 行）里 `navigate ok host=tauri.localhost path=/offline-stage.html` **89 次**，`conn: panel mode=connecting` 20 次、`mode=offline` 94 次；`bundled url unavailable` 0 次（壳自己完全没意识到页面缺失） |
| E9 | 启动第一帧就是诊断面板 | 最近一次启动：`1796777956106 report_ready: first after 68.8995ms` → `1796777956120 window visible=true reason=report_ready`（第 1.5 秒才发生第一次探测、第 2 秒才导航） |
| E10 | 断连瞬间的完整时序（2026-12-09 09:28） | `conn: probe failed attempt=1 cold=false err=timeout` → `attempt=2` → `navigate ok host=tauri.localhost path=/offline-stage.html` → `conn: panel mode=offline` → **12 ms 后** `report_ready: repeated`（这是 `index.html` 自己的握手）→ 5.7 s 后宿主恢复、导航回真舞台 |

---

## 1. 主人看到的到底是哪个页面（结论 + 三段证据）

**是 `dist/index.html`。** 它的 `<title>` 就是 `FatFish · 回退/诊断面板`（`dist/index.html:6`），页面正文标题 `FatFish · 回退 / 诊断`（`:163`），副标题写着「此页不是舞台，只用于回退与诊断」（`:250`）。主人说的「xx 回退的页面」在字面上就是这个页面。

三段独立证据互相咬合：

1. **代码路径**：`conn.rs:50-56` 的 `offline_page_for(kind)` 对 `Connecting` / `Offline` 返回 `OFFLINE_STAGE_PAGE = "offline-stage.html"`（`conn.rs:44`）→ `show_panel()`（`conn.rs:667-695`）→ `offline_url()`（`conn.rs:698-730`）→ `bundled_page(app, "offline-stage.html")`（`main.rs:2485-2493`）→ `http://tauri.localhost/offline-stage.html`。该文件不在嵌入资产里（E2/E3），于是落入 E7 的兜底链，最终 **返回 `index.html` 的内容，HTTP 200，无任何错误**。
2. **日志**：E10 那次时序里 `navigate ... /offline-stage.html` 之后 12 ms 出现 `report_ready: repeated`。`offline-stage.html` 若真被加载，`desktop-stage.html` 会在 `mount()` 里调 `report_ready`（`plugin/src/desktop-stage.js:2684`）并随后打出 `fit_window` / `set_stage_scale` / 连续 `update_mask`；而实际那 5.7 秒里这三样**一个都没有**，只有一次 `report_ready`，随后 5.7 s 宿主恢复、导航回 `http://127.0.0.1:3082/desktop/live2d/stage` 后才出现 `fit_window: css=448.0x630.0 …` 和 `update_mask`。→ 中间那个文档不是舞台。
3. **体积**：M6 文档自己写了「Tauri 再整体嵌入 exe（约 +25 MB）」（`shell/docs/R10-M6.md:43`）。当前 exe 只有 **5.2 MB**，而 2.0.0 是 **19.1 MB**（E4）且二进制里带 63 处 `offline/model` 资产键。5.2 MB 装不下 16.5 MB 的 `大肥鱼.moc3`，物理上不可能有离线鱼。

**附带发现（同一个 bug 的另一半）**：`tauri.conf.json:7` 的 `frontendDist: "../dist"` 决定窗口的**默认文档**就是 `index.html`。所以即使宿主完全正常，每次冷启动也会先显示 1.5–2 秒的「回退 / 诊断」面板再被导航走（E9）。主人对「回退页」的印象因此被双重强化。

---

## 2. 状态机（连接 / 在线 / 离线 / 错误 / 回退）

### 2.1 现有的枚举（`conn.rs:74-110`）

```
Kind = Connecting | Online | Offline | NeedsPair | NeedsConfig | Selfcheck
```

写进 `stage-state.json` 的是字符串：`connecting|online|offline|needs-pair|needs-config|selfcheck`（`conn.rs:88-97`），托盘 tooltip 是 `连接中|在线|离线|需配对|配置读取失败|自检`（`conn.rs:100-109`）。

### 2.2 判定顺序（启动 → 落地页面的 8 步）

下面的每一步都标了「失败后屏幕会变成什么」：

| 步 | 代码 | 成功 | 失败 → 屏幕 |
|---|---|---|---|
| 1 | `main.rs:3520-3597` 单实例 / Session 检测 / `Registry::load()` | 继续 | Session 0：直接 `exit(2)`（无窗口，只有日志）；hosts.json 读不出 → `Target::NeedsConfig` → **`offline.html` 卡片** |
| 2 | `main.rs:3164-3181` 抓 `diag_url = index.html` | 记下内置页面基准 | `about:blank` 时用平台常量兜底（`main.rs:2475-2481`），不会失败 |
| 3 | `main.rs:3298-3303` `startup_target()` | `Target::Url(stage#t=token)` | `Target::Diagnostic` → **`index.html`**（这是唯一「合法」显示诊断页的路径） |
| 4 | `main.rs:2501-2524` `apply_target()` → `conn::start()` | 起看门狗线程 | 无（线程起不来只写日志，窗口停在 `index.html`） |
| 5 | `conn.rs:482` `probe::probe_status(base, 2s)` | `Kind::Online` → `navigate_stage()` 到宿主舞台 | 失败 → `Kind::Connecting`（前 8 s，`COLD_BUDGET`）或 `Offline`，**导航到 `offline-stage.html`** |
| 6 | `conn.rs:638-663` `navigate_stage()` | WebView2 拉宿主页面 | 宿主在探测与导航之间死掉 → **WebView2 自己的错误页**（Chrome 系「无法访问此页面」），无兜底 |
| 7 | 页面 `desktop-stage.js:2861-2971` 在线分支 | `authenticateFromHash()` → `loadInfo()` → `loadCubismCore()` → `mount()` | 见 §3 的表格：**页内错误卡片**（auth / info / rebind / core / 模型超时 / 桥 / SSE） |
| 8 | `guards.rs:367-384` ready 兜底 | 页面 `report_ready` → 显示窗口 | 10 s 内没有 `report_ready` → **强制显示窗口**（可能是全透明 / 空白） |

### 2.3 四态 + 回退的正式状态机（文字版）

```
                    ┌──────────────────────────────┐
   启动 ──────────► │ BOOT  (默认文档 = index.html) │  ← 第一帧就是「回退/诊断面板」
                    └──────┬───────────────────────┘
                           │ apply_target / conn::start
                           ▼
                    ┌──────────────┐   probe 200 && ok:true   ┌──────────────┐
                    │ CONNECTING   │ ───────────────────────► │   ONLINE     │
                    │ (≤8 s 冷启动) │                          │ 宿主 stage 页 │
                    └──────┬───────┘                          └──────┬───────┘
                           │ probe 失败(任何 code)                   │ 连续 2 次失败
                           ▼                                         ▼
        ┌──────────────────────────────────────────────────────────────────┐
        │ OFFLINE  → 目标页 offline-stage.html（内置舞台，鱼待机 + 离线 pill）│
        │             实际页 index.html（资源缺失 → Tauri 回退）★当前故障★    │
        │             每 5 s 重探；成功 → 回 ONLINE（导航宿主 stage）          │
        └──────────────────────────────────────────────────────────────────┘
                           │
        ┌──────────────────┴───────────────────┬────────────────────────────┐
        ▼                                      ▼                            ▼
  ERROR/需人工(NEEDS-CONFIG / NEEDS-PAIR)   PAGE-ERROR(页内卡片)         FALLBACK(其它)
  → offline.html 状态卡片 ✔正确             auth/info/rebind/core/        Selfcheck、spike、
                                            模型超时/桥/SSE               WebView2 自身错误页
                                            （不导航，鱼不出现）
```

要点：

- **只有 `NeedsPair` / `NeedsConfig` 该显示卡片**，这两条今天是对的（`conn.rs:787-793` 单测钉住）。
- **`Connecting` / `Offline` 该显示的是鱼**，但今天 100% 落到 `index.html`（E7/E8）。
- **`ERROR` 态是「页内」的，壳完全不知道**：`/status` 仍然 200 ok，看门狗判定 `Online`，永远不会把窗口拉回离线舞台。页面自己把整窗换成一张错误卡片（见 §3），壳的 `stage-state.json` 里仍然写着 `state=online`——**这正是「可观测性最差」的一格**。

---

## 3. 逐场景：每种失败屏幕上到底是什么（问题 1 的正面回答）

| # | 触发条件 | 壳动作 | 屏幕实际内容 | 代码证据 |
|---|---|---|---|---|
| 1 | 冷启动，`baseUrl` 连不上（refused/timeout/dns） | 导航 `offline-stage.html` | **`index.html` 回退/诊断面板** ★ | `conn.rs:511-541` + `:710`；E7 |
| 2 | 冷启动，端口是死的 8080 | 同上（`refused`，2 s 内失败） | 同上 ★ | `probe.rs:78-84`；`hosts.json` 现指向 3082，但 `main.rs:1188` 的预设仍在教用户填 8080 |
| 3 | 在线后掉线（连续 2 次探测失败） | 导航 `offline-stage.html` | 同上 ★ | `conn.rs:526`（`failures < 2` 才忽略）、`:528` |
| 4 | presence 文件缺失/过期（`Waiting`） | 导航 `offline-stage.html` | 同上 ★ | `conn.rs:590-621` |
| 5 | `hosts.json` 读不出 / `baseUrl` 非法 | 导航 `offline.html` | **离线状态卡片**（正确） | `conn.rs:565-589`、`:710-712` |
| 6 | 需要配对（presence 无 grant） | 导航 `offline.html` | 卡片（正确） | `conn.rs:544-564` |
| 7 | 探测 200 但 `/desktop/live2d/stage` 返回 503（插件没构建） | 导航宿主 stage | **「大肥鱼 · 桌面舞台（未构建）」占位页** | `routes.js:1520-1531`、`:2197-2213` |
| 8 | `/desktop/live2d/auth` 401（bind token 不匹配） | **不导航** | 页内错误卡片「桌面绑定失败（HTTP 401）」，鱼不出现 | `desktop-stage.js:1392-1402` |
| 9 | `/info` 401 → 续期失败 | 不导航 | 卡片「需要重新绑定（重启壳）」+ 停止 SSE 重连 | `:1425-1446`、`:1306-1318` |
| 10 | `/core` 401 / 404 / 超时 15 s | 不导航 | 卡片「Cubism Core 加载失败」（`routes.js:2240` 现在是 cookie **或** bearer，但页面用的是 `<script src>`，只能带 cookie） | `desktop-stage.js:2884-2895`、`:195-218` |
| 11 | `/model/*` 401 / 404 / 慢 → `data-status=ready` 30 s 不到 | 不导航 | 卡片「模型加载超时」/「模型加载失败」 | `:2689-2702` |
| 12 | SSE 断开，且**曾经连上过** | 不导航 | 鱼继续动 + 底部状态行「事件流重连中…」，自动重连 | `:2474-2477` |
| 13 | SSE 从未连上（2 次失败） | 不导航 | 卡片「事件流断开」盖在舞台上 | `:2478-2492` |
| 14 | 桌面桥不可用（capability 漂移） | 不导航 | 卡片「桌面桥不可用」，舞台仍渲染 | `:1267-1280` |
| 15 | 10 s 内没 `report_ready` | 无 | 窗口被强制显示 → 可能全透明/空白 | `guards.rs:28`、`:367-384` |
| 16 | 卡片上点「重试」（`showError` 默认动作是 `location.reload()`） | **整窗导航** | 宿主若仍不可用 → **WebView2 原生错误页**（Chrome 系），彻底脱离产品 UI | `desktop-stage.js:1171` |

**结论**：只有 5/6 是正确的卡片；1/2/3/4 全变成回退面板（本次主诉）；8–14 是「鱼消失 + 整窗错误卡片」（同一个诉求的另一面：主人要的是「安静待机」，不是「被错误卡片顶掉」）；16 是唯一会露出 WebView2 原生错误页的路径。

---

## 4. 本地待机动作到底有没有（问题 2 的正面回答）

**有，而且实现是完整的；只是从来没被加载过。**

| 能力 | 位置 | 状态 |
|---|---|---|
| 离线开关 | `window.__FATFISH_OFFLINE__ = {assetBase,label}` → `resolveOfflineConfig()` `desktop-stage.js:82-99` | ✔ 代码就绪；**注入这一步只存在于丢失的构建脚本里**（`R10-M6.md:39-40`） |
| 离线启动引导 | `bootOffline()` `:2786-2859`：不发 `/auth`、`/info`、`/stream`、companion、screen、voice 任何请求 | ✔ |
| 资源改写 | `patchAssetNetwork()` `:164-186` + `rewriteAssetUrl()` `:134-157`：把 `/api/live2d-fatfish?op=model3|core|file` 映射到 `/offline/model/*`、`/offline/core/*` | ✔ |
| 内置模型 URL | `:96-97`：`${assetBase}/model/${encodeURIComponent(MODEL_FILE)}`、`${assetBase}/core/live2dcubismcore.min.js` | ✔ |
| 真的挂载舞台（呼吸/眨眼/追视都在 Stage 里） | `:2846-2858`：`mount()` → `startFpsLoop()` → `startWindowPauseLoop()`；`startHoverSync()`/`startMaskLoop()` 在 `mount()` 内部（`:2703-2712`） | ✔ |
| 离线 pill | `ensureOfflinePill()` `:2727-2765`：「离线 · 等待 DSH 恢复」+ 本地 `retry_conn` 按钮 | ✔ |
| 缺资源时的表现 | `showOfflineModelMissing()` `:2768-2779`：卡片「离线模型缺失」+ 提示安装包需要 `offline/model` 与 `offline/core` | ✔（但只在页面**存在**时才谈得上） |
| 单测 | `plugin/test/desktop-offline.test.mjs:160-236`（`resolveOfflineConfig`、pill） | ✔ 绿 |

**为什么主人看到的是错误页而不是这个鱼**：`bootOffline()` 只有在 `offlineMode === true`（即 `window.__FATFISH_OFFLINE__` 存在，`:983`）时才走。这个标志由 `bin/r10-build-shell.sh` 在复制 `desktop-stage.html` → `dist/offline-stage.html` 时注入 `<head>`（`R10-M6.md:39-40`）。**页面没被复制进 dist ⇒ 标志不存在 ⇒ 这条分支在 2.1.0 里从未被执行过。** 即使手动把 `desktop-stage.html` 塞进 dist 而不注入标志，页面也会走在线分支，然后因为 `/auth` 400/401 打出一张「桌面绑定失败」卡片——仍然不是鱼。

---

## 5. 根因候选（按可能性排序，问题 4 的正面回答）

### R1（≈95%，**已实锤**）构建流水线丢了离线舞台资源，Tauri 静默用它兜底成 `index.html`

- **位置**：`shell/.gitignore:10-14`（生成物被忽略）+ 缺失的 `bin/r10-build-shell.sh` + `shell/tools/build.ps1`（全文 90 行，只有 `cargo build` / `npx tauri build`，**没有一行准备资源**）+ `tauri.conf.json:7`（`frontendDist: ../dist`）
- **触发条件**：任何一次「干净检出后直接 `cargo build --release`」的构建。2.1.0 就是这么打出来的。
- **后果**：`offline_page_for()` 指向一个不存在的资产 → `tauri 2.13.0 manager/mod.rs:417-444` 回退到 `index.html` → HTTP 200，页面正常渲染，**壳、日志、托盘全都报告「已导航到离线舞台」，没有人能发现错了**。
- **证据**：E2/E3/E4/E5/E6/E7/E8/E10。
- **为什么之前没暴露**：`conn.rs:677-680` 只处理「内置 base 取不到」（`about:blank` 类），不处理「base 取到了但文件不存在」；Tauri 侧也没有 404，只有 200。

### R2（≈70%，**同日已发生**）探测预算过紧 + 无迟滞，瞬时抖动就把鱼拉下舞台

- **位置**：`probe.rs:26`（`TIMEOUT = 2000ms`）、`conn.rs:526`（第二次连续失败就切页）、`conn.rs:62`（`RETRY_INTERVAL = 5s`）
- **触发条件**：宿主在同一台机器上跑大模型，`/status` 偶发 2 s 内答不上来。日志里 `probe failed … err=timeout (os error 10060)` 出现在宿主**其实活着**的时刻——5.7 s 后就 `conn: online` 了。
- **后果**：一次 3 秒的抖动 = 一次整页卸载 + 重新加载（鱼失踪 5 s + 模型重载）。叠加 R1，变成一次回退面板闪现。
- **证据**：E10 全序列；`mode=connecting 20` + `mode=offline 94` 的分布说明高频翻转。

### R3（≈50%）窗口默认文档就是 `index.html`，冷启动必闪回退页

- **位置**：`tauri.conf.json:7`（frontendDist）+ `main.rs:3164-3181`（`diag_url` 以 `index.html` 为基准）+ `dist/index.html:482`（立刻 `invoke('report_ready')`）
- **触发条件**：每一次启动。
- **后果**：`report_ready: first after 68ms` → `window visible=true` 显示诊断面板 → 1.5 s 后才被舞台替换（首次探测成功时），失败时**永远停在这里**（R1）。
- **证据**：E9；E10 的前半段。
- **注**：这条本身不算 bug（诊断页必须先可见），但它让「回退页」的出现频率从「偶发」变成「每次启动」。

### R4（≈35%）页面级错误把整窗顶成卡片，而壳对此完全无感

- **位置**：`desktop-stage.js:1155-1173`（`showError` 直接把 `#fatfish-error` 设成 `data-visible=true`，卡片是全窗遮罩）+ `:2884-2895`（core）+ `:2689-2702`（模型超时）+ `:1171`（默认重试 = `location.reload()`）
- **触发条件**：`/core` 401/超时、`/model` 401/超时、`/info` 401 且续期失败、桥不可用。**注意 `routes.js:2240/2256` 已放宽成 cookie-or-bearer，但页面加载 core 用的是 `<script src>`（`:207-216`），带不了 Authorization，只能靠 cookie**——壳的 `#t=` → `POST /auth` 拿 cookie 这条链上任何一步没跟上（跨端口重开、cookie 过期 12 h、`originAllowed` 403），整页就变成「Cubism Core 加载失败」。
- **后果**：鱼不出现、`/status` 仍 200、壳永远不切离线态 → 主人看到一张错误卡片而不是待机鱼；点「重试」若宿主没起来，还会跳到 WebView2 原生错误页。
- **证据**：`routes.js:2360`（`POST /auth` 还要过 `originAllowed`）、`:1946-1965`（Origin 必须等于 Host）；`desktop-stage.js:1374`（无 `#t=` 时假装成功，靠旧 cookie）。

### R5（≈20%）`baseUrl` 指到已死端口 8080 时会「安静地」落到回退页

- **位置**：`main.rs:1188`（配置页预设「本机 8080」→ `http://127.0.0.1:8080`）、`hosts.example.json:3,8`（`activeHost: sister` + `100.86.115.47:3098`）、`presence.rs:9`（文档样例 8080）、现网 `hosts.json` 的 label 仍写着「妹妹 · 本机 DSH · **8080**」（URL 已是 3082）
- **触发条件**：照抄预设 / 旧配置 / 没改 label 的人以为连的是 8080。
- **后果**：`probe` → `refused`（2 s 内）→ `Offline` → 回退页；**与「宿主没起」完全无法区分**，用户没有任何「你填的端口是死的」提示（`offline.html` 卡片本来能显示 `config` 路径，但 `offline-stage` 分支根本不会显示卡片）。
- **证据**：`config.rs:205`（`127.0.0.1:8080` 被当作「本地 http」的规范示例）、`main.rs:1188`。

### R6（≈10%）M6 的资源复制路径本身就脆：非 ASCII 文件名 + 手工 tar

- **位置**：`R10-M6.md:41-43`（cp `lab/public/core`、`cp lab/public/model`、`tar 整个 dist`）；模型名 `大肥鱼.moc3` / `大肥鱼.model3.json`（`routes.js:27`、`desktop-stage.js:52,96`）
- **触发条件**：在非 UTF-8 文件系统、或 GBK 解压工具、或 `cp`/`tar` 处理非 ASCII 名时出错 → `offline/model/大肥鱼.*` 缺失或名字坏掉 → `showOfflineModelMissing`「离线模型缺失」。
- **后果**：即使 R1 修好，也可能只显示一张「离线模型缺失」卡片。
- **证据**：E5 里同一目录下 `举手切默认手.motion3.json` 与 `榛樿鎵嬪垏涓炬墜.motion3.json`（GBK 乱码同名文件）**同时存在**，说明复制过程已经产生过重复/乱码文件。

### 顺带排除的两条

- **「SSE 断开会把整页变成错误」**：不成立。`desktop-stage.js:2474-2477` 在「曾经连上过」之后只打状态行「事件流重连中…」，鱼继续动；只有**从未连上**且连错 2 次才出卡片（`:2478-2492`）。
- **「401 直接整页变错误」**：部分成立但不是主因。`/auth` 401 → 卡片（不导航）；`/core` 401 → 卡片；`/model` 401 → 卡片或 30 s 超时卡片。这些都不会让壳进入 `offline`，因此和主人描述的「连不上就回退」不是同一条路径——它们属于 R4。

---

## 6. 静默待机改造方案（问题 5：只给方案，不实现）

### 6.1 设计原则（先把语义定死）

| 场景 | 应该发生什么 | 不该发生什么 |
|---|---|---|
| 宿主可达、页面正常 | 鱼在桌面，SSE 事件驱动 | 不切页 |
| 宿主不可达（refused/timeout/dns/tls/5xx） | **鱼继续在桌面待机**（本地模型 + 呼吸/眨眼/追视 + 离线 pill） | 不切页面、不出错误卡片、不闪白 |
| 宿主不可达但本地资源也没装 | 鱼仍不出现时，**保持上一次的页面/透明待机**，只在托盘+pill 报告 | 不能落到诊断页；不能是 WebView2 错误页 |
| 配置类问题（token 不匹配 / hosts.json 坏 / 需配对） | 允许出卡片（人要修） | 不要每小时重试时反复弹 |
| 页内 400/401/超时 | 小状态条 + 托盘 tooltip，鱼保持上一帧 | 整窗遮罩卡片 |
| 恢复 | ≤15 s 内自动回到宿主舞台 | 需要人工重启壳 |

### 6.2 分步改动（每步独立可验收）

**S1 · 构建期硬保证（治 R1，最高优先级）**

1. 新增 `shell/scripts/prepare-offline.mjs`（Node，跨平台，替掉丢失的 `bin/r10-build-shell.sh`）：
   - 输入：`plugin/lib/desktop-stage.{html,js}`、`lab/public/core/`、`lab/public/model/`；
   - 输出：`shell/dist/offline-stage.html`（`<head>` 最前注入 `window.__FATFISH_OFFLINE__={assetBase:"/offline",label:"离线"}`）、`shell/dist/offline/{core,model}`；
   - `--assert` 模式：缺任何输入 → **非零退出**并打印缺什么。
2. `tauri.conf.json` 加 `"build": {"beforeBuildCommand": "node scripts/prepare-offline.mjs --assert"}`。
3. `src-tauri/build.rs` 里检查 `../dist/offline-stage.html` 与 `../dist/offline/model/*.moc3`，生成 `cargo:rustc-env=FATFISH_OFFLINE_ASSETS=1|0`；`conn.rs` 用 `option_env!` 读它。
4. `conn.rs` 新增 `fn offline_stage_available() -> bool`；`show_panel()` 在 `page == OFFLINE_STAGE_PAGE && !available` 时**不导航**，改为「保持当前页面 + 托盘 tooltip 离线 + 日志 `conn: offline stage missing; staying`」。这条即使 S1 之后也不会退化到诊断页。
5. 备选（若不想让 exe 涨 22 MB）：用 `bundle.resources` 外置 + `app.security.assetProtocol`，页面用相对路径取；同样要在 `--assert` 里保证存在。

**S2 · 迟滞与退避（治 R2）**

1. `probe.rs:26` `TIMEOUT` 2000 → **3500 ms**（宿主与模型同机时的正常抖动区间之上）；探测失败重试用 `500 ms` 间隔再补一次，两次都失败才算一次 failure。
2. `conn.rs` 引入 `failures_required`：在线状态下需 **连续 3 次** 失败（约 10 s）才切离线；冷启动首帧仍用 1 次（用户还没看到鱼，等不起）。
3. 退避：`RETRY_INTERVAL` 固定 5 s → `1.5 s → 3 s → 5 s → 10 s → 30 s`（封顶），成功立刻归零；`retry_conn` 打断退避。
4. 新增 `Kind::Degraded`：探测失败但 `on_stage.is_some()` 且失败次数 < 3 → 只更新 `Snapshot` + tooltip + `stage-state.json`，**不导航**。

**S3 · 不再用整窗渲染诊断页（治 R1/R3）**

1. `tauri.conf.json` 给主窗口加 `"url": "offline-stage.html"`：有资源时第一帧就是鱼；无资源时 Tauri 仍会回退到 `index.html`（S1 的 assert 保证不会走到）。
2. `index.html` 只做「诊断窗口」用：从托盘「自检 / 诊断」和 `open_diagnostic` 打开（现在是 external browser 快照，保持不变）；主窗不再把它当默认文档。
3. 卡片降级：`desktop-stage.js` 的 `showError()` 增加 `surface: 'overlay' | 'status' | 'tray'`：
   - 网络类（auth/网络、info 网络、SSE、core 超时、model 超时）→ `status`（底部小状态条）+ `invoke('page_error', {...})` 上报壳；
   - 需要人修的（`protocol` 不匹配、`rebind`、`offline-model` 缺失、hosts.json 坏）→ 仍 `overlay`。
4. `showError` 的默认重试动作从 `location.reload()` 改成「先 `retry_conn`，由壳决定是否重载页面」，杜绝 WebView2 原生错误页（表 16）。

**S4 · 壳侧吸收页内错误（补可观测性）**

1. 新命令 `page_error { key, message, hint, at }`：写入 `stage-state.json.conn.page`，更新托盘 tooltip 为 `FatFish · <host>（离线：core）`，并限流写日志（同一 key 60 s 一次）。
2. 托盘常驻两项（`docs/TRAY-2.0.md` 里被删过，现以命令形式存在）：**「重新连接」→ `retry_conn`**、**「离线状态页（诊断）」→ 打开 `offline.html` 到浏览器**（不占主窗）。
3. `stage-state.json` 追加字段：
   ```jsonc
   "conn": {
     "state": "online|degraded|offline|needs-config|needs-pair|selfcheck",
     "reason": "timeout", "host": "…", "lastOkAt": 0, "updatedAt": 0,
     "offlineSince": 0, "failStreak": 0,
     "lastNavigate": { "page": "offline-stage.html", "reason": "timeout", "at": 0 },
     "page": { "state": "ready|error", "error": "core", "at": 0 }
   }
   ```
4. 日志新增：`conn: degraded stay (fail=1/3)`、`conn: offline stage missing; staying`、`conn: backoff ms=…`、`page: error key=core`。

**S5 · hosts.json 新字段（全部可选，缺省即新行为）**

```jsonc
{
  "probe": { "timeoutMs": 3500, "failuresToOffline": 3 },
  "retry": { "minMs": 1500, "maxMs": 30000, "multiplier": 2 },
  "offline": { "mode": "fish", "showPill": true, "keepLastPage": true }  // fish | card | silent
}
```

`offline.mode = "card"` 保留旧行为（给需要诊断的人）；`"silent"` = 连 pill 都不显示，只留托盘。

### 6.3 验收标准（可机械判定）

| # | 验收点 | 判据（命令 / 证据） |
|---|---|---|
| AC1 | 构建不会再悄悄丢离线鱼 | `node scripts/prepare-offline.mjs --assert` 退出码 0；`Get-Item dist\offline-stage.html` 存在；`Get-Item dist\offline\model\大肥鱼.moc3` = 16,498,560 B；产物 exe **≥ 20 MB**；把 `dist\offline*` 删掉后 `cargo build --release` **失败**并打印 `offline-stage assets missing` |
| AC2 | 断连即静默待机 | 关掉 DSH（或把 `baseUrl` 指到 3999），启动壳 → 截图里是鱼（含呼吸帧差 ≥ 2 帧/2 s）；日志**不得**出现 `path=/index.html` 与 `path=/offline-stage.html` 之外的内置页导航；出现 `conn: offline`（不是 `mode=connecting` 后立刻切页）；tooltip 含「离线」 |
| AC3 | 抖动不闪 | 用 `netsh`/防火墙丢 3 s 包或 `Stop-Process` 3 s 后立刻起回 DSH：全程无页面导航日志，只有 `conn: degraded`，鱼不消失（录屏 10 s，帧间无空白） |
| AC4 | 首帧就是鱼 | 冷启动日志顺序为 `report_ready` ← 舞台（`fit_window` 紧随其后），**不得**出现「`report_ready` 后再 1.5 s 才 `navigate`」的诊断面板时序 |
| AC5 | 恢复 ≤15 s | DSH 起回后 ≤15 s 出现 `conn: online` + `navigate ... /desktop/live2d/stage`；鱼恢复（截图） |
| AC6 | 页内错误不再顶掉整窗 | 造 401：把 `hosts.json` 的 token 改错 → 运行；窗口仍显示离线鱼 + 状态条「需要重新绑定」，`stage-state.json.conn.page.error=rebind`，**无全窗遮罩**（截图 + 状态文件） |
| AC7 | 不再出现 WebView2 原生错误页 | 卡片上连点 3 次「重试」且宿主不可达 → 截图仍是鱼/状态条，`window.url()` 不含 `chrome-error://` |
| AC8 | 回归 | `cargo test --release` 全绿（含 `conn::tests` 三条 + 新增 degraded/退避用例）；`node --test plugin/test/desktop-offline.test.mjs` 全绿 |

### 6.4 风险与可观测性（会不会掩盖真问题）

| 风险 | 评估 | 对策 |
|---|---|---|
| 静默待机让「宿主真的挂了」没人知道 | **中**。鱼在动 = 用户以为一切正常 | ① 托盘 tooltip 必带状态与 reason（`FatFish · 妹妹（离线 · timeout）`）；② 离线 pill 常显（`showPill:true`）；③ `stage-state.json.conn` 保留完整历史（`failStreak`/`offlineSince`/`lastNavigate`）；④ 连续离线 > 10 min 时托盘弹一次气泡（不重复） |
| 页内错误降级成状态条后更难发现 | **中**。core 401 这类「鱼永远不来」的问题会变成一条小字 | 只有「网络类可自愈」的降级；`core`/`model`/`protocol`/`rebind` 一律保持在 `page.error` + 托盘 tooltip 前缀「⚠」；新增 `page_error` 落盘并进诊断页 |
| exe 从 5 MB 涨回 20 MB | **低**。2.0.0 就是 19 MB，用户已经接受 | 另一条路是 `bundle.resources` 外置（exe 仍小，安装包不变） |
| 迟滞让恢复变慢 | **低**。退避封顶 30 s，且 `retry_conn` 可打断 | 托盘「重新连接」+ pill 上的「重试」都接 `retry_conn` |
| 模型授权/分发 | **低**。2.0.0 已内嵌同一份 | 不动 |

---

## 7. 其它「换设备/换环境就坏」的硬编码（问题 6）

> 全仓 30 条设备硬编码见同日 `docs/2026-12-09-dup-dead-hardcode-audit.md` §4（H1–H30）。下表只列**壳侧**、与本次故障直接相关或该文档未覆盖的条目。

| # | 硬编码 | 位置 | 在什么环境下坏 |
|---|---|---|---|
| K1 | 配置页预设写死 **`http://127.0.0.1:8080`「本机 8080」** | `shell/src-tauri/src/main.rs:1188` | DSH 早已在 3082/3083/3091…；照抄预设 = 指向死端口，与「宿主没起」无法区分（R5） |
| K2 | 探测超时 **2000 ms**、重试 **5 s**、冷启动预算 **8 s**、切页阈值 **2 次** | `probe.rs:26`、`conn.rs:58-62`、`conn.rs:526` | 宿主与模型同机（本机就是）时 `/status` 偶发 >2 s → 误判离线（R2，已发生） |
| K3 | 窗口默认文档 = `dist/index.html`（诊断面板） | `tauri.conf.json:7` + `dist/index.html:6,163` | 任何机器、每次启动都先闪 1.5–2 s 回退页（R3） |
| K4 | `--remote-debugging-port=9222` 写死 | `tauri.conf.json:25` | 端口被占则窗口起不来或调试不可用；且本机任意进程可连 CDP 控制桌宠 |
| K5 | 无显示器时兜底 **1920×1080@100%** | `main.rs:2966-2976` | RDP / 虚拟显示器 / 720p 设备 → 鱼按 1080p 摆到屏外 |
| K6 | 诊断时间戳写死 **UTC+8** | `main.rs:2206` | 非中国时区机器的诊断页时间全错（排障误导） |
| K7 | `stage-state.json` 里 `\\.\DISPLAY5` / `dpi: 144` 被当成输入 | `core/src/state.rs:54-59`；现网 `%APPDATA%\fatfish-shell\stage-state.json:3-4`；写入 `main.rs:720/1662/1748` | 换显示器/换接口 → `DISPLAY5` 不存在（有 primary 兜底）；换 100% DPI 屏 → `dpi` 只在 `bootstrap` 里被 `note_dpi` 覆盖（`main.rs:3259`），跨机拷贝状态文件时短暂错 |
| K8 | `x=1888,y=583, 672×945` 这种绝对坐标持久化 | 同上 + `stage.rs:186-243`（`bootstrap` 只保证 ≥64 px 可见） | 单屏 1920×1080 笔记本上，鱼 90% 在屏外，只剩 64 px |
| K9 | 首启窗口 **640×800**（`stage.rs:28-29`）vs 页面基准 **640×900**（`desktop-stage.js:67-68`） | 两处 | 每次启动一次可见跳变；1366×768 上 900 CSS 必被截断（详见 H1） |
| K10 | `MIN_VISIBLE` 壳 64 / 网页 48、缩放上限 1.8 / 2.2 | `stage.rs:25`、`core/src/state.rs:19`；`desktop-stage.js:70` | 两种 surface 吸边/放大手感不一致（详见 H2/H4） |
| K11 | 10 s 无 `report_ready` 就强制显示窗口 | `guards.rs:28`、`:367-384` | 页面卡在加载/白屏时，用户看到一个透明空窗（「鱼没了但不是崩溃」） |
| K12 | 只认 `%APPDATA%`（`hosts.json`）与 `%LOCALAPPDATA%`（presence） | `hosts.rs:525-526/579-580`、`presence.rs:147-152` | Linux/macOS 走 temp 目录，重启丢位置（详见 H21/H24） |
| K13 | 单实例名 `Local\FatFishShell.SingleInstance.v1`（无用户名/版本） | `single_instance.rs:18-19` | 同会话里跑两个不同版本/两个安装目录的壳 → 第二个被当成「叫醒第一个」直接退出 |
| K14 | Session 0 判断 + 中文提示 | `main.rs:3572-3577` | 非 Windows 无 Session 概念；SSH/服务会话下结论正确但文案误导 |
| K15 | `WDA_EXCLUDEFROMCAPTURE`（Win10 2004+） | `capture.rs:43`、`:157-178` | Win7/8.1、旧 Win10、macOS/Linux：录屏里会出现桌宠（隐私能力静默缺失） |
| K16 | `https://` 探测只走 WinHTTP | `probe.rs:10-14` | 非 Windows 上 HTTPS 一律报 `tls`（「离线」），HTTPS 宿主在 Linux 上永远连不上 |
| K17 | capability 写死个人 tailnet origin | `shell/src-tauri/capabilities/remote.json:11` | 对别人永远匹配不到（且紧邻的 `http://*:*` / `https://*:*` 已覆盖它，属冗余 + 泄露内网名） |
| K18 | 示例配置写死 `activeHost: "sister"` + `http://100.86.115.47:3098` | `hosts.example.json:3,8` | 照抄示例 → 连不上；泄露内网地址 |

---

## 8. 复现与取证命令（本报告数字来源）

```powershell
# E1 三份 exe 同源
Get-FileHash E:\apps\FatFish\fatfish-shell.exe, `
  E:\root\projects\live2d-fatfish\shell\src-tauri\target\release\fatfish-shell.exe, `
  E:\root\projects\live2d-fatfish\handoff-20261208\artifacts\fatfish-shell-2.1.0-EF84.exe -Algorithm SHA256

# E2/E5 dist 对比（缺 vs 有）
Get-ChildItem E:\root\projects\live2d-fatfish\shell\dist
Get-ChildItem E:\root\projects\legacy\r10\shell\dist -Recurse -File | Measure-Object Length -Sum

# E3/E4 二进制资产键（Latin1 扫描）
$b=[IO.File]::ReadAllBytes('E:\apps\FatFish\fatfish-shell.exe')
([regex]::Matches([Text.Encoding]::GetEncoding(28591).GetString($b),'offline/model')).Count   # 0
$o=[IO.File]::ReadAllBytes('E:\apps\FatFish\fatfish-shell.exe.bak-2.0.0-20261207-211911')
([regex]::Matches([Text.Encoding]::GetEncoding(28591).GetString($o),'offline/model')).Count   # 63

# E8/E10 日志取证
Get-Content $env:TEMP\fatfish-shell.log | Select-String 'offline-stage|conn: panel|report_ready: repeated'
```

---

## 9. 待确认（需要主人或 Lead 拍板，不影响上述结论）

1. **22 MB 模型是内嵌还是外置**？内嵌 = 改回 2.0.0 的 19 MB exe（最少改动）；外置 = exe 保持 5 MB + `bundle.resources`（多一次安装包资源校验）。
2. **`offline.mode` 默认值**：`fish`（本次诉求）/ `card`（保留诊断面板）/ `silent`（只留托盘）。
3. **是否允许壳在宿主长期离线时弹一次 Windows 气泡**（可观测性 vs 打扰）。
4. `index.html` 是否彻底退化为「仅诊断窗口用」（主窗默认文档改成 `offline-stage.html`）。
