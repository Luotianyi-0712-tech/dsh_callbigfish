# 接手成本审查（2026-12-09，W9）

> 目的：假设明天一位能力强、但完全不了解本项目的工程师接手，评估他理解/修改这个仓库要付出的认知成本，并给出**可直接执行的简化项**（不写"加强文档"这类空话）。
> 方式：**只读扫描**当前工作树（HEAD `75b9dfa` + W6 在飞），没有改任何代码；行号/文件数均为 2026-12-09 18:00 左右实测。
> 范围：`handoff-20261208/plugin`、`handoff-20261208/shell`、`handoff-20261208/outer/ext`、根目录文档。
> **W6 的 desktop-stage 拆分在本次审查期间收口**：入口 `src/desktop-stage.js` 已降到 283 行（原 ~3,000），`src/desktop/{pure,boot}/*` 共 25 个文件全部 ≤359 行并已接线；因此 §3/§4 按收口后状态记录（收口前的临时重复导出已清零，57 组 → 17 组）。
> 相关：本片已落地的护栏见 `docs/2026-12-09-w9-report.md`；历史审计见 `docs/2026-12-09-reaudit-*.md`，本报告只写**现在仍然成立**的成本项。

## 0. 数据快照（可复现）

| 指标 | 数值 | 口径 |
|---|---|---|
| 生产 JS | 182 个可达文件 / src 146 文件 35,222 行 | `node scripts/check-reachability.mjs`（8 入口 DFS） |
| 测试 | 68 个 `.test.mjs`（+3 个非测试助手） | `test/` 目录；`npm test` 逐文件跑 |
| 最大文件 | renderer 1548、stage 1544、session-bridge 1420、body-dsl 851；desktop-stage 收口后 283 | `fs.readFileSync().split(/\r?\n/).length` |
| 文档 | `docs/` 19 个 .md ≈340 KB | 含 3 份重审核 103 KB、9 份 W 报告 ≈100 KB、原始审计 2 份 43 KB |
| 顶层入口文档 | 5 份"先读我"：根 `START-HERE.md` / `PROJECT.md` / `HANDOFF-20261208-ui.md`，`handoff-20261208/{START-HERE,HANDOFF,QUICKSTART}.md` | 内容互相矛盾（见 §5） |
| 重名概念 | "director" 4 个模块、"presence" 2 个模块、"panel" 3 层 | 见 §1 |
| 重复导出名 | 17 组（W6 收口前 57 组；桌面拆分带来的 40 组已清零） | 正则统计 `export function/const/class` |

## 1. 命名：同名不同义，读代码要反复确认"哪一个"

### 1.1 "director" 有 4 个互不相关的模块（P1）

| 模块 | 实际职责 | 消费者 |
|---|---|---|
| `director.js`（根，113 行） | cue 校验 + `PerformanceDirector` + `foldPerformanceEvent`（纯函数） | `index.js:4`、`tool.js:3`、`test/p6-contract.test.mjs` |
| `bridge/stage-director.js`（549 行） | 宿主事件流（turn/speech/cue 折叠成 SSE 帧） | `index.js:26`、桌面/网页总线 |
| `src/companion/voice/director.js` | 语音 act 计划 `planAct` | `voice/index.js:19`、`voice/prompt.js:15` |
| `src/motion/v3/speaking-director.js` | 说话时的手势节奏 | `motion/v3/index.js:24`、`stage-app/use-stage-cue.js:17` |

**改法**：根模块改名 `performance-director.js`（或 `cue.js`），保留其余三个的领域前缀。改动面 3 个 import + 1 个测试 import，**预计 10 分钟**。
**验证**：`node test/p6-contract.test.mjs`、`node scripts/check-reachability.mjs`。

### 1.2 "presence" 有两套（P1）

- `bridge/presence.js`（549 行）：宿主写心跳文件，供壳自动发现。
- `src/desktop-presence.js`（143 行）：网页端轮询 `/desktop/live2d/status`，判断"桌面壳接管了舞台吗" → 自身注释就叫 desktop handover。

**改法**：`src/desktop-presence.js` → `src/desktop-handover.js`（注释、测试文件名同为 handover）。改动面：`src/client.js:21` + `test/desktop-presence-poll.test.mjs:14`。**10 分钟**。

### 1.3 "panel" 指三种东西（P2）

`src/panels.js`（MemoryPanel/CompanionPanel 浮层）、`src/voice-panel.js`（设置页里的声音面板）、`src/companion/ui/pages/settings*.js`（设置页）、`src/companion/ui/panels/*`（设置页内小组件）。
**改法**：不急着改文件名；先在 `plugin/README.md` 放一张 6 行"术语表"（stage / overlay panel / settings page / companion panel / desktop page / shell），并在 `src/panels.js` 头注释写明它只服务 web overlay。**半小时，零代码风险**。

### 1.4 模型文件名的三个叫法（P2）

`shared/model-file.js` 有 `MODEL_FILE_NAME` / `MODEL_FILE_LEGACY`；`src/host/model-assets.js:19` 又本地起别名 `const MODEL_FILE = MODEL_FILE_NAME`；W6 的 `src/desktop/pure/constants.js` 里还有一个 `MODEL_FILE` URL 常量。
**改法**：删本地别名，直接用 `MODEL_FILE_NAME`；W6 收口时让 desktop 常量从 `shared/model-file.js` 取。**10 分钟**。

## 2. 抽象与单源：W2 没扫到的重复（P1，收益最高的一批）

> 判定方法：同名导出对比 + 逐字符比较对象字面量。以下全部**当前仍存在**。

| # | 重复内容 | 证据（行） | 后果 | 改法 | 风险/验证 |
|---|---|---|---|---|---|
| 2.1 | `EMOTION_ATOMS` / `OUTFIT_PRESETS` / `MOTION_PARAMS` / `LOOK_PARAMS` 各两份，**逐字符相同** | `contract.js:33-75` vs `src/renderer.js:77-192` | `contract.js` 头注释自称 "Single source of truth … must be generated from this file"，实际两份并存：改一边就漂移 | renderer 改为 `import { … } from '../contract.js'` 并原样 `export`（保持 46 导出面）；`test/stage.test.mjs` 的 import 不用改 | 低；`node test/p6-contract.test.mjs` + `node test/stage.test.mjs`；建议顺手加一条 `assert.equal(renderer.EMOTION_ATOMS, contract.EMOTION_ATOMS)` 防回归 |
| 2.2 | `HAND_HOLD_PARAMS` / `HAND_NEUTRAL_PARAMS` 两份，值相同 | `src/renderer.js:234-254` vs `src/motion/v3/hand-controller.js:29-45` | 抬手后的静态参数（Movement1/2/3、Param36-62）改一处、另一条渲染路径就掉手 | 以 `motion/v3/hand-controller.js` 为准，renderer import+re-export；先加一条深比较测试再删副本 | 中；`node test/stage.test.mjs` + 真机抬手截图（verify harness） |
| 2.3 | `DISPLAY_CPS = 12` 两份 | `src/speech.js:49` vs `src/motion/v3/line.js:35` | 气泡吐字速度 vs v3 视线/口型节奏会分叉 | 提到 `shared/protocol.js`（或新 `shared/timing.js`）两处 import | 低；`node test/speech.test.mjs test/line.test.mjs` |
| 2.4 | `COMPANION_STATE_URL` 两份 | `src/stage-app/use-stage-bridge.js:25` vs `src/stage-app/use-stage-live.js:92` | 轮询 URL 改一处漏一处 | 放进 `src/stage-app/constants.js`（新 5 行文件）或 `shared/protocol.js` | 低；companion-client 测试 |
| 2.5 | `mulberry32` 完全相同两份 | `src/motion/v3/engine.js:55` vs `src/motion/v3/ambient.js:84` | v3 随机源两份 | 由 engine 导出、ambient import（10 行删除） | 低；`node test/motion-v3.test.mjs` |
| 2.6 | `relativeTime` 两份**语义不同** | `src/companion/ui/view-model.js:69`（1 分钟/小时/天） vs `src/companion/voice/ledger.js:78`（20 秒/分钟/小时/日期） | 同一个"多久以前"在两个 UI 显示不同格式，读代码无法判断哪个是产品口径 | 先定口径（建议 ledger 的细粒度），收进 `shared/util/time.js` 加 `granularity` 参数；或至少改名 `relativeTimeCoarse`/`relativeTimeFine` | 中；会改 UI 文案 → `test/companion-ui.test.mjs` + `test/voice-humanlike.test.mjs` + 截图 |
| 2.7 | `pointInMask` 三套命中判定 | `src/stage.js:239`（3×3 采样）、`src/motion/v3/regions.js:118`（单点+阈值）、`src/renderer.js:308`（adapter） | 透明像素穿透/点击区域两套算法；阈值或采样半径一改就出现"点了没反应/点穿" | `stage.js` 调 `regions.pointInMask`，把 3×3 采样做成显式选项；先补边界单测 | 中；`test/stage.test.mjs` + UI 点击录屏 |
| 2.8 | `MODEL_URL` / `CORE_URL` **同名不同值** | `src/desktop/pure/constants.js`（桌面直连 `/desktop/live2d/model/...`、`/desktop/live2d/core`） vs `src/renderer.js:47-48`（Web `/api/live2d-fatfish?op=model3|core`） | 两套运行面各有一套 URL 构建，同名常量 grep 时会误判成同一个；改错一处就整页 404 | desktop 侧改名 `DESKTOP_MODEL_URL` / `DESKTOP_CORE_URL`（W6 刚收口的文件，建议随 W6 的下一次小改一起） | 低；`node test/desktop-stage.test.mjs` + `node test/stage.test.mjs` |

## 3. 职责与上下文：三个"必须整读才能改"的文件

### 3.1 `src/stage.js`：1544 行、46 导出、4 类职责（P1，收益/风险比最好）

一个文件同时装：窗口几何（`screenWorkArea`/`clampPosition`/`anchorForBounds`）、命中与手势（`pointInMask`/`createTapTracker`/`createDragGate`）、内容抽取（`pickNamedContent`/`interactionLineFor`）、5 个 React hook（`useStageTransform` 346 行、`useGaze` 121、`useTapInteraction` 86、`useHeadStroke` 113、`useHoverZone`/`useBubbleAnchor` 90）。
**改法（保持 `stage.js` 为门面，不动调用方）**：

```
src/stage/geometry.js   ≈320 行  screenWorkArea/effectiveViewport/clampPosition/pointInMask/gaze/damp
src/stage/gesture.js    ≈350 行  tap/stroke/drag/frame gate + STROKE_*/TAP_* 常量
src/stage/content.js    ≈120 行  pickNamedContent/normaliseContentRow/interactionLineFor
src/stage/hooks.js      ≈700 行  5 个 use*（有状态，保持原样搬运）
src/stage.js            ≈40 行   export { … } from './stage/*.js'
```

**收益**：接手者改"点击/位置"不必读 5 个 hook；单文件 ≤400 行。**风险**：测试大量按名 import（门面可保）；真机点击要复验。**预计 4 小时**。
**验证**：`node test/stage.test.mjs test/stage-hooks.test.mjs` + verify harness 截图。

### 3.2 `src/renderer.js`：1548 行（P2，只做低风险前半）

结构：参数常量表（47-263）+ 纯数学（`resolveCue`/`gazeParams`/`blinkPhaseAt`/`faceParamsFor` + `createFaceController`，308-658）+ Cubism 参数 API/`createRenderer`（681-1548）。
**改法（分两步）**：
1. 把 47-263 的常量表搬到 `src/renderer/constants.js`（renderer 再 export），**纯搬运、零行为变化**；
2. 把 308-658 的纯函数搬到 `src/renderer/math.js`。

**不要**动 `createRenderer`/`makeParamApi`（Pixi/Cubism 生命周期，风险高、收益低）。
**预计 2 小时**；验证 `node test/stage.test.mjs test/behavior.test.mjs` + 一张 stage 截图。

### 3.3 `src/companion/session-bridge.js`：≈1420 行，单个 `createSessionBridge` 工厂（**建议不拆**）

内部全是闭包状态（DERIVED 投影、transcript、ledger、inbox、turn flags…）。按行数拆只会把闭包变成 30 个参数，上下文成本反而上升。**只做两件低成本事**：①文件头补 10 行状态机图（哪些事件改哪些字段）；②已导出的纯函数（`resolveSessionCwd`）保持导出。**不建议**本轮动。

### 3.4 `index.js`：904 行，入口同时做服务组装/桌面桥/companion boot（P2）

可执行拆分：`createServices` + `attachDesktopServices`（90-298）→ `bridge/services.js`；`attachCompanionObservers`/`bootCompanion`/`stopCompanionRuntime`（446-817）→ `bridge/companion-boot.js`；`index.js` 只留 apply + 注册（≈250 行）。
**注意**：`tools/check-companion-wiring.mjs` 有 5 条断言直接读 `index.js` 文本（如 `createCompanionFeed`、`ownedBus`、`attachCompanionObservers`），拆分时必须同步改断言到新文件——否则护栏会红。**预计 4 小时**，建议 W6 之后再做。

## 4. 抽象层：哪些是"好抽象"（别动），哪些是"假入口"

**保留**：`routes.js`（26 行门面）、`src/client.js`（284 行门面）、`src/companion-ui.js`（38 行门面）、`src/motion/v3/index.js`（25 行门面）——四个门面让调用方零改动，是本轮拆分最成功的模式。
**假入口**：根的 4 行 `plugin/client.js` 已由 W1 删除（`package.json` 的 `./client` 指向构建产物 `lib/client.js`），现在没有假入口残留。
**W6 已收口（18:1x 复查）**：`src/desktop-stage.js` 283 行，只剩启动编排 + 门面 re-export；`src/desktop/pure.js` 91 行纯 re-export；`src/desktop/{pure,boot}/` 25 个文件全部 ≤359 行；拆分带来的 40 组重复导出已清零。W6 的临时基线文件 `src/desktop-stage.w6baseline.js` 被本片新加的可达性护栏当场抓红（122 KB、不在 import 图里），收尾前已删除——这是护栏第一次真实拦截。

## 5. 上下文成本：文档与入口（P0，零代码风险，收益最大）

### 5.1 五份"先读我"，三份在说 12-08 的旧状态（P0）

| 文件 | 现在写的状态 | 与事实的差距 |
|---|---|---|
| 根 `START-HERE.md` | "测试 65/65"、"B 页面内鱼未通"、"0.6.10 未部署" | 现在 68 个测试文件全绿、W8 真机 UI 已 PASS、版本 0.7.3 |
| `handoff-20261208/START-HERE.md` / `HANDOFF.md` | 同上（0.6.9/0.6.10、8444 页内鱼未通） | 同上；还有作者 Linux 主机部署步骤 |
| 根 `PROJECT.md` | 作者机器路径 `~/dsh/projects/live2d-fatfish`、`home-nas.tail4c9a02.ts.net:8444`、旧回滚包名 | 换机后这些路径/主机不存在；PROJECT.md 是全局规则要求的"一页纸" |
| `HANDOFF-20261208-ui.md` | 0.7.0 通话/设置改版 | 相对最新，但仍缺 W0-W9 清理线 |

**改法**：根 `START-HERE.md` 重写成唯一"当前状态"：HEAD、测试数、`npm run check`、UI 证据路径（`E:\root\evidence\live2d-fatfish\20261209-1741-cleanup-baseline`）、W0-W9 一览表；把 3 份 12-08 文档移到 `handoff-20261208/docs/archive/`（或标题前缀"历史 2026-12-08"）；`PROJECT.md` 重写为 Windows 现行流程，作者机器路径明确标注"示例"。**预计 1 小时，零代码风险**。

### 5.2 `docs/` 340 KB、两代审计并存（P1）

- 现行（应读）：`2026-12-09-cleanup-plan.md`、3 份 `reaudit-*`（103 KB）、`verify-harness.md`、9 份 `w*-report.md`。
- 已被重审核推翻/取代：`2026-12-08-modularity-audit.md`、`2026-12-09-dup-dead-hardcode-audit.md`（合计 67 KB；reaudit 报告逐条列出"哪条要改判"）。

**改法**：新增 `docs/README.md` 索引表（文件 → 状态 current/superseded → 一句话用途，按 W0-W9 排），superseded 移入 `docs/archive/`。新接手阅读量 340 KB → ~120 KB。**预计 1 小时**。

### 5.3 验证路径没有"一条命令"（P2）

当前分散：`npm test`（68 文件）、`node tools/check-companion-wiring.mjs`、`node scripts/check-reachability.mjs`、`node scripts/check-hardcodes.mjs`、W8 的 `tools/verify/run-all.mjs`（在**根** `tools/verify`，不在 plugin 里）。
**改法**：把前四条收进 `npm run check`（本片已加：reachability + hardcodes + op-inventory），再在 `PROJECT.md` 写清 UI 验收命令（`node tools/verify/run-all.mjs`）与独立 profile/端口。**半小时**。

## 6. 建议的派单顺序（Lead 可直接用）

| 顺序 | 事项 | 成本 | 风险 | 验收 |
|---|---|---|---|---|
| 1 | §5.1 根目录"当前状态"文档 + §5.2 docs 索引/归档 | 2h | 无 | 新读者 15 分钟内说出入口/测试/验收命令；grep 65/65、8444 等旧状态为 0 |
| 2 | §2.1 contract 四对象单一来源；§2.2-2.5 重复常量批量收口 | 3h | 低 | `npm test` 68/68；再加一条"renderer re-export === contract"断言 |
| 3 | §1.1/§1.2 重命名（director ×4、presence ×2） | 1h | 低 | `npm run check` 绿 + 相关测试 |
| 4 | §3.1 `stage.js` 门面拆分 | 4h | 中 | `npm test` + verify harness 截图 |
| 5 | §3.2 `renderer.js` 常量/纯函数两步搬 | 2h | 中 | 同上 |
| 6 | §2.6 relativeTime 口径统一 | 2h | 中 | UI 截图 + 两个测试 |
| 7 | §3.4 `index.js` boot 拆分（同时改 wiring 断言） | 4h | 中 | wiring 13/13 + npm test |
| — | §3.3 session-bridge 拆分 | 不建议 | 高 | — |
| — | ~~W6 收口~~（已于 18:1x 完成） | 已做 | — | 入口 283 行、0 重复定义、reachability 182 文件绿 |

## 7. 本片已顺手修掉的"护栏噪音"（避免重复报告）

1. `tools/check-companion-wiring.mjs` 的 routes 断言还在找 `op === 'companion-state'`（W3 表化后不存在）→ 改为匹配 POST/GET 表的 key。
2. 同一脚本的 "lib/client.js 过期" 检查原来扫 `src/*.js` 全部文件（包括不属于 Web bundle 的 `desktop-stage.js`），会把 W6 的正常编辑误报成 stale → 改为沿 `src/client.js` 的真实 import 图检查（73 个 bundled 文件）。
3. 壳 `build.rs` AppManifest 缺 12 条已注册命令（详见 `docs/2026-12-09-w9-report.md` §1），已补齐并锁进 wiring 检查。
4. 可达性护栏第一次真实拦截：W6 收口时遗留在 `src/` 的 122 KB 临时基线 `desktop-stage.w6baseline.js` 被判不可达（npm run check 红），W6 删除后复跑全绿（182 文件）。

## 附：复现命令

```powershell
cd handoff-20261208/plugin
node scripts/check-reachability.mjs --json
node scripts/check-hardcodes.mjs --json
node test/op-inventory.test.mjs
node tools/check-companion-wiring.mjs
npm test
# 结构统计（只读）
Get-ChildItem -Recurse -File -Filter *.js src | ForEach-Object { (Get-Content $_.FullName | Measure-Object -Line).Lines }
```