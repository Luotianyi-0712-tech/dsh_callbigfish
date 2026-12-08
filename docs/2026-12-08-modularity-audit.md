# DSH 插件「大肥鱼 live2d」模块化审计

- **审计对象**：`E:\root\projects\live2d-fatfish\handoff-20261208\plugin`（v0.7.1，git `master` @ `d0ced8a`）
- **快照时间**：2026-12-08 22:56 (+08:00)
- **方式**：只读静态审计。读源码、跑可达性 / 循环依赖分析、给测试断言分类。**未改源码、未提交、未部署、未跑全量测试**。
- **⚠️ 前置事实**：审计期间该 checkout 正被**并发编辑**。22:40–23:05 之间 `src/companion-ui.js`、`src/companion/*`（6 个文件）、`routes.js`、`test/*` 的 mtime 连续推进；`git status` 从审计开始时的 **9 个 `M`** 增长到 23:06 复查时的 **15 个 `M` + 2 个新增未跟踪文件**（`test/companion-cadence.test.mjs`、`shell/`）。本文的行数/行号是 22:56 快照，**会随这位并行实现者继续漂移**；但结构结论（职责数、闭包规模、测试锁）不受影响。

---

## 一句话结论

**这个项目还没到"不适合 AI 修改"的地步，但已经越过"单文件改得动"的临界点。**

好消息是硬的：**0 个循环依赖**、172 条 import 边、fan-in 最高只有 `contract.js` 的 12 次（没有"万物都 import 它"的上帝模块）、68 个测试文件。架构不是烂的，是**被撑大的**。

坏消息也是硬的：**4 个文件 > 2000 行（占源码 23%）、最长单闭包 2019 行、59% 的源码挤在 27 个 ≥500 行的文件里**；更关键的是——

> **测试把源码的"文件布局"钉死了**：13 个测试文件用 `readFileSync` 把源文件当文本夹具，其中 `companion-ui.test.mjs` 甚至用 `UI_SRC.slice(indexOf('export function CallPanelPage'), …)` 按**声明顺序**切源码段落做断言。这意味着"重构"和"改功能"现在被同一把锁闩住：**任何把代码搬出原文件的动作都会以莫名其妙的断言失败收场，而失败信息不会告诉你"是布局变了"，只会说"没匹配到"。**

**三个最大风险：**

| # | 风险 | 实证 | 后果 |
|---|---|---|---|
| 1 | **测试锁定源码文本与声明顺序** | 13 个测试文件读源码；162 条断言直接吃源码字符串；`companion-ui.test.mjs` 350 条断言里 122 条（35%）是源码断言，且有两处 `indexOf(...)` 切片 | AI 一旦拆分文件，测试大面积飘红且**归因错误**，容易误判"改坏了逻辑"而回滚正确改动 |
| 2 | **同一条业务规则有两套实现** | 语音发布有两条路径：`policy.js` 的闸门（预算/冷却/去重/情绪档）与 `routes.js:380 createCompanionSay` 的"直发总线"（只做 200 字 + 10 秒同文去重，强度硬编码 0.6）；Web 与桌面两套传输层各自实现 body 解析/响应/鉴权 | 改一处规则，另一处静默不一致；AI 只改看到的那处，行为在另一条路径上不变 |
| 3 | **2019 行单闭包 + 40 个闭包级可变变量** | `src/desktop-stage.js:975 bootDesktop` 一直到文件尾（2993），内部约 110 个函数、40 个 `let`（`bindToken` / `reauthPromise` / `liveState` / `bus` / `handle` / 12 个 timer 标志…） | AI 做"局部改动"时无法推理影响面：改 `applyFit` 可能踩 `suppressResizeUntil`，改 `startBus` 可能踩 `liveState`；没有组件测试兜底 |

---

## 0. 规模总览（22:56 快照）

| 口径 | 文件数 | 行数 | 占比 |
|---|---:|---:|---|
| **手写源码**（排除生成物） | 117 | **46,116** | 100% |
| 测试（`test/*.mjs`） | 68 | **23,830** | 源码的 52% |
| 生成物（已提交，勿手改） | 3 | 26,207 | — |

生成物三个，**不要把它们算进"项目太大"**，也不要手改：

- `src/content-data.js`（523 行 / 86KB，`scripts/build-content.mjs` 生成）
- `src/motion/v3/vts-data.js`（47 行 / 9.5KB，`scripts/build-vts.mjs` 生成）
- `tools/preview/preview.js`（25,637 行，**esbuild 打包产物**，不是源码）
- 另：`lib/client.js`（110k 行 / 4.2MB）、`lib/desktop-stage.{js,html}` 是构建产物且已在 `.gitignore` 里——**若用"最大文件"排序会严重误判项目规模**，这是本审计最先排除的干扰项。

**分布（手写源码）：**

| 区间 | 文件数 | 说明 |
|---|---:|---|
| > 2000 行 | 4 | routes / desktop-stage / companion-ui / client = 10,407 行 = **23%** |
| 1000–1999 | 3 | renderer / stage / session-bridge |
| 500–999 | 20 | |
| 200–499 | 38 | |
| < 200 | 52 | 大部分是 `motion/v3` 与 `companion/voice` 的细粒度模块 |

> **≥500 行的 27 个文件 = 27,387 行 = 源码的 59%。** 结论：这个项目**已经有两套风格并存**——`src/motion/v3/`（15 个 100–850 行的内聚模块，最健康的区域）和 4 个 2000 行以上的极巨文件。问题不是"整体太大"，是**头部 4 个文件把 23% 的代码和几乎全部装配逻辑吃掉了**。

---

## 1. Top 15 大文件（手写源码）

| # | 文件 | 行数 | KB | 职责（实测，非猜测） | 内部最坏情况 |
|---:|---|---:|---:|---|---|
| 1 | `routes.js` | **3174** | 137 | Host 全部 HTTP 表面：Web `/api/live2d-fatfish`（36 个 `op`）+ 桌面 `/desktop/live2d/*`（30+ 路径）+ 鉴权 / Origin 门 + 静态资源 + SSE 事件流 | `createModelRoute` 514→1397（884 行）；`createDesktopRoutes` 1968→3133（**1166 行**）；两个 `handle()` 各自内联 36 / 30 个分支 |
| 2 | `src/desktop-stage.js` | **2993** | 108 | 桌面壳（Tauri）舞台引导：桥检测、鉴权与重连、窗口尺寸/缩放、遮罩轮询、光标桥与 hover、FPS 与暂停、紧凑模式、面板桥、通话轮询、SSE 总线、离线模式、挂载 React 舞台 | `bootDesktop` 975→2993（**2019 行**），约 110 个内层函数、40 个闭包 `let` |
| 3 | `src/companion-ui.js` | **2222** | 89 | DSH Web 端陪伴 UI：设计令牌 + 图标 + 样式注入 + 30 个纯函数 + 通话页 + 设置页（4 个分区）+ 配对面板 + 扩展 token + 屏幕开关 + 叫醒她 + slot 注册 | 一个文件混 **7 类职责**；61 个 export |
| 4 | `src/client.js` | **2018** | 86 | Web 客户端入口：模块级 store 与轮询、slot 注册、`SessionBridge`、`Toolbar`、`Stage` | `Stage` 593→1939（**1347 行**），单组件 **46 个 useRef / 23 useState / 19 useEffect / 12 useCallback / 6 useMemo = 106 个 hook** |
| 5 | `src/renderer.js` | 1555 | 62 | Pixi + Cubism 渲染器：模型/core 加载、参数写入、表情与口型、遮罩读回、手部/视线、旧 cue API | `createRenderer` 735→1555（820 行）；`createFaceController` 195 行 |
| 6 | `src/stage.js` | 1455 | 55 | 舞台交互 hooks：变换/缩放、指针注视、点击区域、摸头、气泡锚点、UI 命中测试 | `useStageTransform` 342 行、`useGaze` 121、`useHeadStroke` 113（**已按 hook 拆好，最健康的大文件**） |
| 7 | `src/companion/session-bridge.js` | 1396 | 46 | 陪伴会话桥：观察入队与 drain、`turn/end` 出站（幂等）、语音路径、转写落库、workspace 加入、启停 | **1 个 export、约 50 个内层函数共享一个大闭包**；`runVoice` 131 行 |
| 8 | `memory/store.js` | 901 | 33 | 三层记忆（session 内存 / shortTerm 当日 TTL / longTerm 持久）与索引、剪裁 | — |
| 9 | `index.js` | 894 | 35 | Cordis 插件组合根：config 解析、服务装配（memory/voice/ocr/session/call/extension/device/screen）、bridge、companion 启动、路由注册、tool 注册 | `bootCompanion` 263 行；装配代码占主体（**这是它的本职，见 §5**） |
| 10 | `src/motion/v3/body-dsl.js` | 850 | 29 | Body DSL 运行时：`〔〕` 语言的词法、通道占位、overlay、一次性轨道、手部槽、分层进参数模型 | — |
| 11 | `src/companion/runtime.js` | 727 | 24 | 陪伴运行时聚合 facade：装配 session/screen/browser/voice 子系统，对外 `snapshot / setDnd / mute / applySettings` | `createCompanionRuntime` 126 行，其余为 30 个小方法 |
| 12 | `bridge/session-service.js` | 674 | 26 | 绑定会话服务：`bind.json`(0600)、候选列表、5s 缓存、`discover` 默认关的降级 | — |
| 13 | `src/companion/policy.js` | 667 | 25 | 说话闸门：mute / DND / 免打扰时段 / 连击 / cadence / min-gap / 三重预算 / 去重 / 话题冷却 / 情绪档 | 两套判定 `canDeliver`(428) / `canSpeak`(468)，规则高度重叠但各写一遍（§2.2-C） |
| 14 | `src/motion/v3/engine.js` | 665 | 26 | v3 运动引擎唯一入口：`tick(dt)` → `{params, events, state}`、事件合成、弹簧 | — |
| 15 | `bridge/stage-director.js` | 659 | 22 | 舞台导演（Host 侧）：把 assistant-stream 折成 protocol v1 事件流（`turn.start → speech.delta → settle → turn.end`） | — |

**紧随其后**：`src/companion/voice/ledger.js` 611、`src/motion/v3/behavior.js` 596、`src/speech.js` 561、`companion/director.js` 560（**已死**）、`screen/pipeline.js` 552（**已死**）。

---

## 2. 判断：为什么它"大"，而不只是"长"

### 2.1 单文件里混了几种职责（实证口径：能各自独立命名的东西有几个）

**`src/companion-ui.js`（2222 行）= 7 类职责，边界在文件里本来就有注释分隔线，但没人搬出去：**

| 段 | 行范围 | 职责 | 依赖 |
|---|---|---|---|
| 设计令牌 | 39–58, 61–143 | `TOKENS` / `MOTION` / `FONT` / `BTN/PANEL/PILL/CHIP/CARD` 样式常量 | 无 |
| 图标 | 153–238 | `ICONS`、内联 SVG、`WhaleMark`、emoji 字体 | React |
| 纯函数（视图模型） | 240–522 | `badgeFor` / `callStatusText` / `callPhaseFor` / `holdIrisPhase` / `muteRemainingText` / `PASSION_TIERS` / `SPEECH_GAP_PRESETS` / `speechGapSeconds` / `pairingCountdown` … 约 30 个 | **零 DOM、零 React** |
| 样式注入 | 530–579 | `styleSheet()` / `COMPANION_CSS` / `ensureStyles` | DOM |
| hooks | 580–634 | `useCompanionStatus` / `useCompanionSnapshot` / `useCompanionSettings` / `useReducedMotion` / `useCallClock` | React + fetch |
| 通话页 | 635–1045 | `StageBackdrop` / `ConnectingStage` / `CallBar` / `EmptyCallState` / `CallPanelPage` | 上面全部 |
| 设置页 | 1046–1670 | `SETTINGS_SECTION_IDS` + `Speech/Session/Model/Records` 四个 Section + `CompanionSettingsPage` | 上面全部 |
| 面板群 | 1671–2152 | `CompanionBadge` / `CompanionMenuCall` / `ExtensionTokenRow` / `ScreenToggleRow` / `WakeCompanionRow` / `PairingPanel` | 上面全部 |
| 槽位注册 | 2153–2222 | `registerCompanionSlots`（6 个 slot） | ctx.slots |

**这一段的杀伤力在于**：改一个"设置页的分区"要读 2222 行才能确认没漏；而这 7 段**零耦合风险可拆**（见 §4）。

**`routes.js` = 2 个传输层 × 36/30 个 op，全部内联在 2 个函数里**；`src/desktop-stage.js` = 12 个子系统内联在 1 个函数里。这两个不需要论证，`bootDesktop` 从 975 行到文件尾，本身就是证据。

### 2.2 「改一个功能要同时改几处」——3 个真实案例（逐行核对过）

#### 案例 A：加 / 改一个设置项（拿现成的 `minGapSec` 反推）

要改 **5 个源文件 + 4 个测试文件**：

| 文件 | 位置 | 作用 |
|---|---|---|
| `src/companion/settings.js` | 42–46（校验）、93（patch 合并） | 白名单与类型约束 |
| `src/companion/policy.js` | 11 处命中（65, 75, 166, 443, 444, 501, 502, 546, 567, 570, 571） | 真正执行：闸门 + `cadence` + 预算交互 |
| `src/companion/runtime.js` | 554–555 | `applySettings` 生效 |
| `routes.js` | 725（GET payload）、752–753、767（POST 合并） | 传输层 |
| `src/companion-ui.js` | 502–503（读法 `speechGapSeconds`）、1209（取 effective）、1260（写回 `save('gap',{minGapSec})`） | UI 读法与展示 |
| 测试 | `companion-settings(14 处) / companion-settings-routes(13) / companion-policy(4) / companion-ui(5)` | 4 个文件 |

**AI 改错点**：`companion-ui.js:503` 的 `speechGapSeconds()` 是**UI 侧第二套读法**（自己兜底 `0`），而 `policy.js:496` 是**宿主侧第一套**（`cfg.minGapSec > 0 && …`）。加一个"按分钟存"的字段时，很容易只改 UI 或只改 policy，两边口径分叉而测试全绿（因为各自测各自的）。

#### 案例 B：改接通动画（"镜头接通特效"）

要改 **3 个源文件 + 2 个测试文件**，而且常量**定义了两份**：

| 文件 | 位置 | 说明 |
|---|---|---|
| `src/call-fx.js` | 13–15（`CALL_GLITCH_MS = 620`、`CALL_REVEAL_MS = 480`、`CALL_FX_MS` 派生）、CSS keyframes | 真相源 |
| `src/companion-ui.js` | **23 行 import 了 `CALL_FX_MS`**，但 **52–53 行又本地重定义 `CALL_GLITCH_MS/REVEAL_MS`** | 半迁移状态：派生值走 call-fx，原子值留副本 |
| `src/desktop-stage.js` | 4 处命中（桌面侧镜像 `data-call-state` / 特效样式） | 桌面壳也要对上 |
| 测试 | `test/call-fx.test.mjs`（27 处）、`test/companion-ui.test.mjs`（25 处） | 含源码断言 |

**AI 改错点**：把 620 改成 800，`MOTION.iris`（用 `CALL_FX_MS`）会跟着变，但在 `companion-ui.js` 里直接引用 `CALL_GLITCH_MS` 的相位计算**不会变**——`holdIrisPhase` / `callPhaseFor` 的输入仍是旧值，于是"动画 800ms、相位 620ms 切换"，肉眼看起来是"卡一下"，测试却全绿（两者分别被测）。

#### 案例 C：改说话规则

要改 **6 个源文件**，并且存在**两条独立的发布路径**：

| 路径 | 位置 | 强制执行的规则 |
|---|---|---|
| 真实陪伴路径 | `src/companion/policy.js:428 canDeliver` / `:468 canSpeak` → `session-bridge.js:701 runVoice` → 模型 → 发布 | mute / DND / quiet-hours / 连击 / cadence / min-gap / 10min+1h+1d 预算 / 文本预算 / 重复画面 / 话题冷却 / 情绪档 |
| 测试 & 手动路径 | `routes.js:380 createCompanionSay` → 直接 `bus.publish` | **只有**：非空、≤200 字、10 秒同文去重、情绪白名单。强度固定 `0.6`、`motion:'none'` |

另需同步：`src/companion/settings.js`（阈值持久化）、`src/companion/voice/director.js:93`（`passion === 'quiet' → silent`）、`src/companion/voice/index.js:215`、`src/companion-ui.js:1201 SpeechSection`（展示与预设 `PASSION_TIERS`/`SPEECH_GAP_PRESETS`）。

**AI 改错点**：`op=companion-say` 是"文档里写着 `§5 确定性舞台探针`"的路径，AI 读 `routes.js` 时会以为它就是"她说话"的入口，于是把新规则加在这里——**真实路径完全不生效**。这是本仓库最典型的"同名不同义 + 语义分叉"陷阱。

### 2.3 循环依赖 / 隐式共享状态 / 大对象透传

**循环依赖：0 个。** 对 117 个源文件做 DFS（含 `import()` 动态边），无环。这是能安全重构的最强底牌，**必须写进结论**——不要因为"文件大"就假设它一团乱。

**隐式共享状态（模块级 `let`，9 处，均可读改）：**

| 位置 | 内容 | 风险 |
|---|---|---|
| `src/client.js:106,109,110` | `companionClientCtx` / `pinBoundSessionEnabled` / `pinCompanionSessionEnabled` | 由 `apply()`（1940+）写入、组件读取；**和 `client.js` 的 3 个模块级 store（100/101/149）一起构成跨 slot 的隐式连接** |
| `bridge/registry.js:9` | `let bridge = null` | 全局单例，`getBridge()` 随时可能返回 null |
| `planner.js:36` | `let sharedPromise = null` | 共享规划 promise |
| `src/renderer.js:718` | `let coreLoading = null` | core 加载去重 |
| 其余 | `src/companion/observation.js:27`、`src/motion/v3/content.js:133`、`tool.js:9` | 计数器 / 缓存，低风险 |

**闭包内可变状态（比模块级更糟，因为不可枚举）：** `bootDesktop` 里 `let` 至少出现在 984, 995, 1137, 1287–1289, 1485–1493, 1617–1622, 1716, 1717, 1823, 1837, 2053, 2173, 2286, 2348, 2349, 2415 等处（`offlineMode`、`companionBridge`、`retryAction`、`statusTimer`、`bindToken`、`reauthPromise`、`reauthDead`、`liveState`、`root`、`stageNode`、`fitTimer`、`resizeTimer`、`suppressResizeUntil`、`forceMaskOnce`、`maskInterval`、`lastCursor`、`hoverSyncTimer`、`fpsTimer`、`windowPauseTimer`、`lastAutoShownCall`、`callPollTimer`、`callPollFailures`、`bus`…）。这些变量**没有类型、没有命名空间、没有初始化顺序约束**——正是 AI 最容易改出新 bug 的形态。

**大对象透传：** `routes.js:580–605` 的 deps 是一个 15 项可选服务的袋子，甚至允许**惰性 getter**：

```js
// routes.js:599-603
const presenceOf = typeof deps.presence === 'function'
  ? deps.presence
  : () => deps.presence || null
```

同一个 `companion` 运行时对象被 20+ 处 `safeCall(companion, 'xxx')` 鸭子类型调用（`routes.js:104 safeCall`）——**接口不存在于任何契约里，只存在于调用点**。加一个能力要同时改 runtime 和所有消费点，无编译期保护。

### 2.4 重复实现与同名不同义（AI 最容易踩的清单）

**A. 同名不同义（最危险，改错文件看不出来）**

| 名字 | 位置 1 | 位置 2 | 差异 |
|---|---|---|---|
| `createScreenState` | `bridge/screen-state.js:53` — 持久化开关服务（读写 `stateDir` 文件、`syncCompanion`） | `screen/pipeline.js:150` — 纯内存状态对象字面量 | **完全不同东西**，同名 |
| `UI_TARGET_SELECTOR` | `src/desktop-stage.js:122` — `'button, input, textarea, select, a, [role="button"], [contenteditable="true"], [data-fatfish-ui]'` | `src/stage.js:100` — `'[data-testid="live2d-speech-bubble"],…,button,a,input,textarea,[contenteditable="true"]'` | **同名不同值，语义方向相反**（一个是"光标透传"，一个是"别把点击打到模型上"） |
| `CALL_CARD` | `src/companion-ui.js:648` — 样式对象 | `src/companion/voice/registers.js:55` — 台词模板数组 | **同名不同型** |
| `registerDesktopRoutes` | `index.js:378` — 懒加载门面（`await import('./routes.js')`，吞异常） | `routes.js:3134` — 真实现（注册 webServer + 返回 route 表） | 同名两层，调试时容易只看到一层 |
| `director`（5 个） | `plugin/director.js`（活：`foldPerformanceEvent`/`validateCue`）、`companion/director.js`（**死**）、`src/companion/voice/director.js`（活）、`bridge/stage-director.js`（活）、`src/motion/v3/speaking-director.js`（活） | — | **AI 说"改 director 的说话预算"有 1/5 概率改到死文件** |
| `emotion`（2 个） | `companion/emotion.js`（**死**，328 行） | `src/companion/voice/emotion.js`（活，82 行） | 同上 |
| `companion/` 目录（2 个） | `plugin/companion/` — **整目录已死**（`director.js` + `emotion.js`，888 行） | `plugin/src/companion/` — 真正在跑的 | **目录级同名**，`grep companion/director.js` 会命中死代码 |
| `policy` 家族 | `src/companion/policy.js`（说话闸门） | `src/companion/scene-policy.js`（场景描述） / `bridge/screen-state.js` | 名字相近，职责不同 |

**B. 跨文件复制的常量与数据（当前一致，但改一处即分叉）**

| 数据 | 定义处 | 副本 | 现状 |
|---|---|---|---|
| `OUTFIT_PRESETS` / `EMOTION_ATOMS` / `MOTION_PARAMS` / `LOOK_PARAMS` | `contract.js:14–49` | `src/renderer.js:127, 185, 192, …` | **四张表逐字节相同**（已 diff 验证）——纯冗余，一份即可 |
| `CALL_GLITCH_MS` / `CALL_REVEAL_MS` | `src/call-fx.js:13–14` | `src/companion-ui.js:52–53` | 值相同；且同文件 23 行又从 call-fx import 派生值 → **半迁移** |
| `MASK_INTERVAL_MS = 250` | `src/renderer.js:266` | `src/desktop-stage.js:117` | 相同，无 import 关系 |
| `MASK_ALPHA_THRESHOLD = 16` | `src/motion/v3/regions.js:88` | `src/stage.js:58` | 相同 |
| `FRAME_W/FRAME_H = 64/36` | `screen/pipeline.js:15–16` | `screen/capture.js:22–23` | 相同（且两文件都已死） |
| `MODEL_FILE = '大肥鱼.model3.json'` | `routes.js:27` | `src/desktop-stage.js:52` | 相同 |
| `DESKTOP_PREFIX = '/desktop/live2d'` | `routes.js:1454` | `src/desktop-stage.js:50` | 相同 + 24 条路径常量在两边各写一遍 |
| `PROTOCOL_VERSION` | `shared/protocol.js:19` | `routes.js:1499 DESKTOP_PROTOCOL`、`desktop-stage.js:73` | 相同，但有 3 个名字 |

**C. 复制粘贴的函数（clamp 一族）**

| 函数 | 副本数 | 位置（节选） |
|---|---:|---|
| `clamp` | **21** | `src/motion/v3/{body-dsl,behavior,engine,gaze,line,view,ambient,content,expression-layer,compose-v3,hand-controller,pose-player,speaking-director,vts-map}.js`、`src/{renderer,stage}.js`、`shared/plan.js`、`src/companion/policy.js`、`companion/{director,emotion}.js`、`voice/level.js` |
| `textOf` | 5 | `bridge/stage-director.js:37`、`src/companion/voice/{index:92,ledger:66}`、`browser-adapter.js:116`、`vision.js:91` |
| `resolveStateDir` | 5 | `bridge/{session-service:140,call-service:108,device-service:76,extension-service:26,screen-state:22}.js` |
| `sectionOf` | 4 | `src/companion/{runtime:37,screen-loop:37,browser-adapter:104,vision:58}.js` |
| `raceTimeout` | 3 | `browser-adapter.js:121`、`screen-loop.js:50`、`vision.js:74` |
| `positiveOr` / `finiteOr` / `numberOr` / `objectOf` | 3–4 each | `src/companion/*`、`src/session-status.js` |
| `relativeTime` | 2 | `src/companion-ui.js:296`、`src/companion/voice/ledger.js:78` |
| `mulberry32`（PRNG） | 2 | `src/motion/v3/{ambient:83,engine:55}.js` |
| `splitSentences` | 2 | `src/companion/voice/humanize.js:100`、`voice/timeline.js:38` |
| `firstJsonObject` / `cleanBase64` / `resultText` / `normalizeVideo` | 2 each | `src/companion/{voice/reply,vision,capture-client,browser-adapter}`、`bridge/extension-service.js` |

> 说明：`clamp` 21 份**本身不致命**（3 行纯函数，复制成本低于抽象成本），但它是**"这个仓库没有共享 util 层"的体温计**——真正该统一的 `resolveStateDir`（5 份目录/权限/降级逻辑）和 `raceTimeout`（3 份超时竞争）才是 bug 温床。

**D. 双传输层重复（结构性）**

| 能力 | Web 面 | 桌面面 |
|---|---|---|
| body 解析 | `readJsonBody` `routes.js:555` | `readRequestBody` `routes.js:1705` |
| 响应封装 | `json` `routes.js:573` | `sendJson/sendText/sendBytes` `routes.js:1683/1672/1695` |
| Origin/鉴权 | `companionOriginOk` `routes.js:614` | `desktopOriginOk` `routes.js:1909` + `originAllowed` `1938` + `isLoopbackHostHeader` `1888` |
| 同名 3 个变更 | `handleCompanionPost`（679/684/689 调 `companionMute/Scene/Toggle`） | `handleCompanionMute/Scene/Toggle`（`routes.js:2573/2594/2612` 调**同样**的 3 个 helper） |

> **公平地说**：变更 helper（`routes.js:451/474/489/507`）是**共享**的，payload 塑形（`companionStatePayload` 等）也是共享的——**这是这个仓库做对的地方**，必须保留。重复的只是"传输外壳"，正好适合按 §4 抽 `host/http.js`。

### 2.5 注释与实现不一致 / 退役但可达

| 类型 | 证据 | 说明 |
|---|---|---|
| **注释与实现不一致** | `src/companion-ui.js:488–491` 注释说"说话间隔由宿主闸门强制执行（模型调用前后各查一次）" | 实际只在 `policy.canSpeak` 一处执行；`createCompanionSay` 路径完全不查 |
| | `test/companion-ui.test.mjs:2–8` 文件头声称钉住"通话页零设置"，但设置页断言在同一文件 | 文档意图与断言范围已错位（无害，但会误导） |
| | `index.js:127–130` 注释"R2-P2 retires the OCR screen chain…never tesseract" | 但 `screen/ocr.js`（298 行 tesseract 集成）**仍是活代码**，且 `op=screen-ocr` 仍可路由（`routes.js:1326`）——**"已退役但默认关闭"**，AI 不知道就白改 |
| | `.gitignore` 仍列 `lib/stage.js`、`lib/stage.html` | 构建脚本早就不产出这两个文件（现产 `client.js` + `desktop-stage.*`） |
| **退役但仍有代码/测试** | `src/panels.js:334` 注释 `/* screen panel (retired; kept for the old screen-runtime tests) */` | 为一个已死的 runtime 保留一段 UI 面板 |
| | `src/screen-runtime.js`（415 行） | 生产代码**禁止** import 它——`test/companion-client.test.mjs:230` 与 `tools/check-companion-wiring.mjs:137` 用**反向断言**钉住"client.js 不能 import 它"。**它唯一的消费者是自己的测试。** |
| | `screen/{capture,pipeline,srt,spoiler,ocr-client,index}.js` | 只被已死的 `screen-runtime.js` 和测试引用 |
| | `shared/model-params.js`（53 行） | 只有 `test/motion-v3.test.mjs:39` 引用，生产零引用 |
| | `companion/{director,emotion}.js`（888 行，M3-4 时代） | 生产零引用；与活文件同名 |

**死代码合计（可达性分析，从 `src/client.js` / `src/desktop-stage.js` / `index.js` / `tool.js` / `memory-tool.js` / `planner.js` / `director.js` 七个运行时入口出发）：共 10 个文件、2,888 行 = 源码的 6.3%**：

```
companion/director.js        560
companion/emotion.js         327
screen/capture.js            503
screen/pipeline.js           552
screen/srt.js                306
screen/ocr-client.js          88
screen/spoiler.js             37
screen/index.js               47
shared/model-params.js        53
src/screen-runtime.js        415
```

> ⚠️ 注意：`screen/ocr.js`（298 行）**不在这份名单里**——它是活的（`index.js:24` import、`routes.js:15` 使用）。删 `screen/` 时**必须留下 `ocr.js`**。这是最容易误删的一处。

---

## 3. 脆弱测试清单

**判据**：测试若因"代码从 A 文件搬到 B 文件（行为不变）"而失败，即为脆弱。统计方法：`readFileSync` 到 `*_SRC` 夹具 + 断言参数里出现该夹具。

| 测试文件 | 行数 | 源码夹具 | 源码断言 / 总断言 | 脆弱点 |
|---|---:|---|---:|---|
| `test/companion-ui.test.mjs` | 688 | `UI_SRC`、`CLIENT_SRC`、`ROUTES_SRC`、`SESSION_SRC` | **122 / 350（35%）** | **最严重**：`CALL_PAGE_SRC = UI_SRC.slice(UI_SRC.indexOf('export function CallPanelPage'), UI_SRC.indexOf('export const SETTINGS_SECTION_IDS'))`——**按声明顺序切源码字符串**。任一标记换文件 → `indexOf` 返回 -1 → `slice(-1)` → 断言以"内容不符"失败，而非"结构已变" |
| `test/stage-hooks.test.mjs` | 298 | `STAGE_SRC`、`CLIENT_SRC`、`RENDERER_SRC` | 11 / 85 | 3 个夹具 + 5 处 `slice/indexOf` |
| `test/desktop-offline.test.mjs` | 244 | `STAGE_SRC` | 10 / 54 | 断言 `bootOffline` 的实现细节 |
| `test/fps-tier.test.mjs` | 184 | `STAGE_SRC` | 10 / 76 | `assert.match(STAGE_SRC, /clearLegacyManualFps\(true\)/)` 之类，直接钉实现 |
| `test/desktop-compact.test.mjs` | 133 | `STAGE_SRC` | 9 / 43 | 同上 |
| `test/companion-client.test.mjs` | 256 | `CLIENT_SRC`、`PANELS_SRC` | 15 / 84 | 含**反向断言**（`doesNotMatch` 禁止某 import）——拆分时最难改 |
| `test/session-status-poll.test.mjs` | 387 | `CLIENT_SRC` | 5 / 100 | 少量 |
| `test/companion-status.test.mjs` | 105 | `INDEX_SRC` | 3 / 32 | — |
| `test/companion-policy.test.mjs` | 523 | `..//src/companion/runtime.js` 全文 | 3 / 32 | 用源码 grep 代替行为断言 |
| `test/screen-state.test.mjs` | 175 | `..//src/companion/runtime.js` 全文 | 2 / ~30 | 同上 |
| 其余 3 个（`voice` / `no-v2` / `mask-readback`） | — | `source` / `src` 夹具 | 少量 | `mask-readback` 有 5 处 `slice` |

**合计：13 个测试文件用源码文本做夹具（68 个中的 19%），162 条断言直接吃源码字符串**（保守口径；宽口径约 185）。

**被"锁定"的源文件（即：不能自由拆分的目标）**：
`src/companion-ui.js`、`src/client.js`、`routes.js`、`src/session-status.js`、`src/desktop-stage.js`、`src/renderer.js`、`src/panels.js`、`index.js` —— **正好是本次要拆的前 4 名里的全部**。这不是巧合：测试是随着"文件越来越大"逐条长上去的。

**另外两个"反重构守卫"**：

- `test/no-v2.test.mjs:57` — `assert.deepEqual(readdirSync(MOTION), ['v3'])`：`src/motion/` 下**不允许出现任何新目录**。想按 `motion/v3/{pose,expr,hand}/` 再分层会被直接挡住（这是有价值的历史守卫，但会阻止合理演进）。
- `test/no-v2.test.mjs:82` — 全量校验相对 import 都能解析：**这个是好测试，重构时是你的朋友**（能第一时间抓出漏改的 import）。保留。

---

## 4. 拆分方案

**总原则**：不换框架、不改运行时模型、不引入新依赖。以"**先把纯函数搬走，保持原文件 re-export 当门面**"的方式做，让所有 `import` 点与测试夹具零改动。每个目标文件控制在 **≤ 400 行**，单函数 ≤ 150 行。

### 4.1 目标树（只列会动的部分）

```
plugin/
├── routes.js                        # ≈60   兼容门面：re-export 全部现有导出（保测试不动）
├── src/host/
│   ├── http.js                      # ≈130  json/sendJson/sendText/sendBytes/readJsonBody/readRequestBody/desktopHeader
│   ├── auth.js                      # ≈200  companionOriginOk/desktopOriginOk/originAllowed/isLoopback*/bindToken/grantFile
│   ├── desktop-settings.js          # ≈140  desktopSettings/desktopString/DEFAULT_MEETING_PROCESSES/MISSING_STAGE_PAGE
│   ├── desktop-paths.js             # ≈70   DESKTOP_PREFIX/DESKTOP_PATHS/MODEL_FILE/CORE_URL/STAGE_*（stage 与 routes 共用）
│   ├── payloads.js                  # ≈330  redactSecrets/safeSnapshot/companionScenePayload/companionHomeOf/
│   │                                #       sessionStatusPayload/companionStatePayload/foldBusState/frameToSse
│   ├── say.js                       # ≈150  createCompanionSay/createCompanionFeed/COMPANION_SAY_*
│   ├── companion-mutations.js       # ≈90   companionMute/SetScene/Toggle/SetMusic（两传输层共用，勿再复制）
│   ├── model-route.js               # ≈120  createModelRoute 外壳 + op 表（dispatch 表化，不再 if 链）
│   ├── ops/
│   │   ├── plan.js  memory.js  voice.js  companion.js      # 各 ≈60–160
│   │   ├── session-call.js  pairing.js  screen.js  media.js
│   └── desktop-route.js             # ≈180  createDesktopRoutes 外壳 + 路由表
│   └── desktop/
│       ├── stage.js  stream.js  auth-route.js  assets.js   # 各 ≈60–200
│       └── companion.js  video.js  pairing.js  session-call.js
│
├── src/companion/ui/
│   ├── tokens.js                    # ≈60   TOKENS/MOTION/FONT/CALL_*（CALL_* 改为从 call-fx 单一来源）
│   ├── icons.js                     # ≈110  ICONS/VideoCallIcon/SettingsIcon/WHALE_*/WhaleMark
│   ├── controls.js                  # ≈130  BTN/PANEL/PILL/CHIP/CARD/Section/LabelRow/Switch
│   ├── styles.js                    # ≈90   styleSheet/COMPANION_CSS/ensureStyles/useCompanionStyles
│   ├── hooks.js                     # ≈120  useCompanionStatus/Snapshot/Settings/useReducedMotion/useCallClock
│   ├── view-model.js                # ≈300  30 个纯函数 + PASSION_TIERS/SPEECH_GAP_PRESETS（零 DOM、零 React）
│   ├── pages/call.js                # ≈230  StageBackdrop/ConnectingStage/CallBar/EmptyCallState/CallPanelPage
│   ├── pages/settings.js            # ≈460  SETTINGS_SECTION_IDS + 4 个 Section + CompanionSettingsPage
│   ├── panels/pairing.js            # ≈150
│   ├── panels/extension-token.js    # ≈70
│   ├── panels/screen-toggle.js      # ≈60
│   ├── panels/wake.js               # ≈80
│   └── slots.js                     # ≈90   registerCompanionSlots
├── src/companion-ui.js              # ≈40    re-export 门面（client.js 与测试零改动）
│
├── src/desktop/pure.js              # ≈350  已导出的纯函数（nextDesktopLiveState/clampDesktopScale/desktopFpsCap/
│                                    #       parseCompactEvent/compactPlan/bytesToBase64/screenFrameBody/musicBody/dndBody…）
├── src/desktop/boot/
│   ├── tauri.js                     # ≈260  detectBridge/safeInvoke/warnInvoke/reauth/authFromHash
│   ├── fit.js                       # ≈140  applyFit/scheduleFit/onWheel/windowMatches/refitBudget
│   ├── mask.js                      # ≈180  readRendererMask/sampleMaskDiagnostic/maskTick
│   ├── cursor.js                    # ≈160  cursor bridge/hover sync/synthetic pointer
│   ├── fps.js  pause.js             # 各 ≈130
│   ├── bus.js                       # ≈210  startBus/SSE fold
│   ├── call.js  compact.js  panel.js
│   ├── offline.js  mount.js         # 各 ≈120
│   └── context.js                   # ≈60   把 handle + 40 个 let 收成一个显式 ctx 对象
└── src/desktop-stage.js             # ≈250  入口 + 编排
```

**路由/组件之外的三处配套**（低风险、高收益）：

```
src/shared/util/num.js               # clamp/clamp01/finiteOr/positiveOr/numberOr（统一 21+ 份副本）
src/shared/util/fs-state-dir.js      # resolveStateDir（统一 bridge/ 下 5 份 + 0600 权限与降级）
src/shared/util/async.js             # raceTimeout/withDeadline/withTimeout（统一 6 份）
src/shared/desktop-contract.js       # 模型参数表（OUTFIT_PRESETS/EMOTION_ATOMS/MOTION_PARAMS/LOOK_PARAMS）
                                     #   contract.js + renderer.js 各留一行 re-export
```

### 4.2 分步落地（按"收益 / 风险"排序，每步独立可提交、可回滚）

---

#### Step 0 · 解锁测试锁（**前置条件，不做则后面每步都会被误判**）

**动**：只动 `test/`，不动源码。

1. `companion-ui.test.mjs`：`UI_SRC`/`CALL_PAGE_SRC`/`SETTINGS_PAGE_SRC` 的 `slice(indexOf(...))` 改为
   - **行为断言**（直接 import 那些纯函数/组件已经能做到），或
   - 目录级夹具：`readSourceTree('src/companion/ui')` 把目录内所有文件拼起来再 match（对"字符串存在性"类断言最省事，且拆文件不影响）。
2. 其余 12 个源码夹具测试同样处理；`doesNotMatch` 反向断言改为对目录树整体匹配。
3. 顺手把 `no-v2.test.mjs` 的 `deepEqual(readdirSync(MOTION), ['v3'])` 放宽为"只有 v3 一个版本目录"（允许 v3 内部再分层）。

**风险：低**（不动生产代码）。**唯一风险**是把真 bug 一起"放宽"掉——所以要求：改动前后 `node scripts/test-all.mjs` **都是全绿**，且**断言数量不减少**（只换匹配对象，不删断言）。

**验收**：① 全绿；② `grep -c "readFileSync.*src/" test/*.mjs` 里指向**单一源文件**的夹具降为 0（指向目录的不算）；③ 故意把 `src/companion-ui.js` 里一个函数名改掉再改回来，测试应稳定红→绿，不出现"内容不符"式的模糊失败。

---

#### Step 1 · 删死代码（2,888 行，零行为变更）

**动**：`companion/`（2 文件 888 行）、`src/screen-runtime.js`（415）、`screen/{capture,pipeline,srt,spoiler,ocr-client,index}.js`（1,533）、`shared/model-params.js`（53）、`src/panels.js:334` 的退役段，以及**它们对应的测试**（`screen.test.mjs` 460 行中依赖死模块的部分、`screen-runtime.test.mjs` 34 行、`mask-readback.test.mjs` 可能要一起看）。

**必须保留**：`screen/ocr.js`（活的，`index.js:24`）、`shared/model-params.js` 若 `motion-v3.test.mjs` 仍要它则改为随测试删除。

**风险：低–中**。中风险只在"删测试"：这些测试**目前是绿的**（它们测的是死代码），删掉会让人以为"覆盖率下降"。要在提交信息里写明"删除死代码及其测试，非降低覆盖率"。

**验收**：① 全绿；② `npm run build` 成功，`lib/client.js` 体积**下降**（记录 before/after 字节数）；③ `grep -r "screen-runtime\|companion/director\|companion/emotion" --include=*.js --include=*.mjs . | grep -v node_modules` 无命中。

---

#### Step 2 · 抽纯函数（保留门面 re-export，风险最低的一步）

**动**：
- `src/companion-ui.js` 240–522 → `src/companion/ui/view-model.js`（**30 个纯函数，零 DOM/React，最干净的一段**）
- `src/desktop-stage.js` 的**已导出**纯函数 → `src/desktop/pure.js`（它们本来就有独立测试：`fps-tier` / `desktop-compact` / `desktop-offline` 测的就是这些）
- `routes.js` 的 `payloads.js` / `say.js` / `companion-mutations.js`（**这些函数已经 `export`，测试已直接 import，搬运零风险**）
- 统一 `clamp` / `resolveStateDir` / `raceTimeout` 到 `src/shared/util/*`（21 + 5 + 6 份）

**关键手法**：原文件保留 `export { … } from './新路径.js'`，**所有调用点与测试 import 一行不改**。

**风险：低**。**验收**：① 全绿（0 处改动 import）；② 每个新文件 ≤ 400 行；③ `grep -c "^function clamp\|^const clamp" src/**/*.js` 结果从 21 降到 ≤ 3。

---

#### Step 3 · 拆 `routes.js`（3174 → 门面 60 + 12 个文件）

**顺序**（每小步都可独立提交）：
1. `http.js` + `auth.js` + `desktop-settings.js` + `desktop-paths.js`（纯搬运，无逻辑改）
2. `model-route.js` 外壳 + `ops/*` 8 个文件：**把 `handle()` 里的 36 条 `if (op === …)` 换成表**
   ```js
   const POST_OPS = { plan: handlePlan, memory: handleMemoryPost, … }
   const GET_OPS  = { 'companion-state': …, … }
   ```
   这是"改功能要跨几处"的直接解药：加一个 op = 表里加一行。
3. `desktop-route.js` + `desktop/*`：把 30+ 条路径表（`DESKTOP_PATHS`，`routes.js:1455`）与 handler 一一对应，同样表化。
4. `routes.js` 变门面。

**风险：中**。12 个测试文件 import `routes.js` → **靠门面 re-export 保住**。真正的风险是那些测试**直接调 `route.handle(new Request(...))`**（如 `test/host-services.test.mjs:250`），所以 `createModelRoute` 的返回契约（`{ route, handle, modelDir, corePath }`）**必须一字不动**。

**验收**：① 全绿；② op 覆盖断言：写一个临时脚本枚举 `POST_OPS`/`GET_OPS` 的 key，对比拆分前的 36 个 op 名单，**集合完全相等**（这条比"测试绿"更能证明没漏 op）；③ `routes.js` ≤ 80 行。

---

#### Step 4 · 拆 `src/companion-ui.js`（2222 → 门面 40 + 12 个文件）

**顺序**：`tokens` → `icons` → `controls` → `styles` → `hooks` → `view-model` → `pages/call` → `pages/settings` → `panels/*` → `slots`。

**风险：中**（依赖 Step 0）。`src/client.js:36` 从 `companion-ui.js` import 很多东西——**靠门面保住**。
**收益最大的一段**：改"设置页某个分区"从"翻 2222 行"变成"打开 `pages/settings.js`"。

**验收**：① 全绿；② `companion-ui.js` ≤ 50 行且**只含 re-export**；③ 手动验收（按用户路径）：打开通话面板 → 看接通动画 → 打开设置页改说话间隔 → 保存 → 刷新后仍生效（4 个动作，1 段 10–30s 录屏）。

---

#### Step 5 · 拆 `src/desktop-stage.js`（2993 → 入口 250 + 11 个文件）

**前置**：先做 `context.js`——把 `handle` 对象与 40 个闭包 `let` 收成**一个显式 ctx**（`{ handle, state: { bindToken, reauthPromise, bus, liveState, timers… } }`），再按子系统搬函数。

**顺序**：`pure` → `tauri` → `fit` → `mask` → `cursor` → `fps` → `pause` → `call` → `compact`/`panel` → `bus` → `offline`/`mount`。

**风险：高**。理由：40 个闭包变量之间存在隐式时序约定（`offlineMode` 决定 `authenticateFromHash` 走哪条分支；`suppressResizeUntil` 压 `applyFit` 的重入）。**每搬一个子系统，必须先写一条"该子系统单独可测"的断言**（大多数纯函数已有）。

**验收**：① 全绿（含 `desktop-routes` / `desktop-offline` / `fps-tier` / `desktop-compact` 四组）；② **真实桌面壳跑一遍**：启动 → 舞台出现 → 缩放窗口 → FPS 托盘切档 → 通话接通 → 断网走离线页 → 恢复（需截图/录屏）；③ `desktop-stage.js` ≤ 300 行。

---

#### Step 6 · 拆 `src/client.js` 的 `Stage`（1347 → 5 个 hook + 编排 300）

**顺序**：`use-stage-live`（live/bubble/planner 状态）→ `use-stage-cue`（projection → engine）→ `use-stage-loop`（tick/raf/fps/perf）→ `use-stage-bridge`（applyBridgeEvents/drainEventBridge）→ `Stage.js` 只留编排。

**风险：最高**，放最后。理由：46 个 `useRef` / 19 `useEffect` 的副作用顺序敏感；**测试里 React 是 stub**（`src/client.js:18` 的 `REACT_STUB`，`createElement: () => null`），意味着**组件层几乎没有行为测试兜底**；改错的表现是"Live2D 不渲染/不眨眼"，只能靠肉眼。

**验收**：① 全绿；② 真机 Web 面板：会话切换 → 说话 → 气泡 → 点击摸头 → 通话 → 设置（6 个动作，录屏 10–30s）；③ `Stage` 函数 ≤ 350 行。

---

#### Step 7 ·（可选）拆 `src/companion/session-bridge.js`（1396，1 个 export / ~50 个内层函数）

```
session-bridge/index.js     # ≈150 装配
turn.js                     # ≈200 开/合/发布幂等
queue.js                    # ≈120 入队/drain/去重
voice-path.js               # ≈200 runVoice/submitVoice/waitForIdle
transcript.js               # ≈180 转写 flush/queue
workspace.js                # ≈80  加入/重试
lifecycle.js                # ≈200 start/stop/bind/attach
```
**风险：中–高**，但**现在不要动**——该文件正在被另一位实现者编辑（22:53 mtime）。等它冷下来。

---

## 5. 哪些文件「不该拆」

不要为了"所有文件都 < 400 行"去切这些——拆了只会让 AI 更难改：

| 文件 | 行数 | 为什么不拆 |
|---|---:|---|
| `contract.js` | 59 | **协议单一真相源**：10 个情绪 / 6 个服装 / 5 个动作 / 4 个视线 + `SYSTEM_PROMPT`。拆成目录后，"加一个 emotion"要跨 3 个文件找同一个 enum。**保持一处看全**。 |
| `shared/plan.js`（323） / `shared/protocol.js`（138） | 461 | 同上，小契约。`EVENTS`/`EVENT_TYPES` 是跨进程 wire format，散开即灾难。 |
| `src/motion/v3/*` 里的中小模块（`spring.js` 48 / `tempo.js` 49 / `view.js` 91 / `params.js` 111 / `vts-map.js` 112 / `expression-store.js` 146 / `compose-v3.js` 168 / `ambient.js` 199 …） | 100–500 | **已经是本仓库最健康的形态**：一文件一概念、纯函数、单测齐全（`body-dsl.test.mjs` 737 行直接测 DSL 文本）。继续切会打散词法/求值/分层的连贯性。 |
| `src/motion/v3/body-dsl.js` | 850 | 它是一台**编译器**（词法 → 通道占位 → overlay → 一次性轨道 → 分层）。切开后"读一遍就知道一条 DSL 怎么变成参数"这件事就没了；测试也是按 DSL 文本整体断言的。 |
| `src/renderer.js` 的 `createRenderer` | 820 | Pixi + Cubism 的真实耦合（渲染器绑定、遮罩读回、参数写入顺序）。**只抽它外围已独立的 `propKeyFor`(143) / `createFaceController`(195)，不要切 `createRenderer`**。 |
| `src/companion/voice/ledger.js` | 611 | 账本的不变量（`recent`/`threads` 的 TTL、幂等发布、去重键）集中在一处才成立；切开后"为什么这条没被说"要追 3 个文件。 |
| `index.js` | 894 | **组合根**。它的长度是"装配了多少服务"的忠实反映（15 个 optional 服务）。拆开后 AI 要跨文件追装配链，**接线错误的概率上升**。允许的唯一动作：把 `configString`/`desktopOptions`/`companionOptions` 这类**纯配置解析**抽到 `config.js`（约 120 行），主体不动。 |
| `planner-schema.js` / `planner-prompt.js` | 112 / 111 | 已经按关注点分开，且各自是单一职责。 |
| `bridge/*-service.js`（session/call/device/extension/screen-state） | 138–674 | 每个都是"一个持久化服务 + 一个文件"的清晰边界；它们之间共享的只有 `resolveStateDir`（抽 util 即可），**不要合并也不要再切**。 |

---

## 6. 附：建议下一位实现者先做的三件事

### 第一件：先确认"谁在改代码"，再动手

当前 `git status` 在审计期间从 9 个 `M` 长到 **15 个 `M` + 2 个新文件**（`test/companion-cadence.test.mjs`、`shell/`），`src/companion/*` 的 mtime 持续推进到 23:05。**先和那位并行实现者对齐分支/文件所有权**，否则你的第一步提交就会和他的改动打成一片，且 `test/*` 的基线红绿无法归因。

```bash
cd E:\root\projects\live2d-fatfish\handoff-20261208\plugin
git status --porcelain          # 22:56 快照为 9 个 M；23:06 复查已 15 个 M + 2 个 ??
node scripts/test-all.mjs        # 记录基线：__/68 通过，耗时
```

> 顺带提醒：他正在改的正是 `src/companion/{policy,session-bridge,runtime,voice/*}` —— 也就是 §4.2 **Step 7** 的目标区域。**别抢这块**，从 Step 0 / Step 1 / Step 3（`routes.js` 侧）入手，冲突面最小。

**验收**：拿到一份"基线全绿"的输出 + 一份"谁在改哪些文件"的确认。

### 第二件：解锁测试（Step 0）——这是所有拆分的前置条件

先把 `test/companion-ui.test.mjs` 里这两行干掉：

```js
const CALL_PAGE_SRC = UI_SRC.slice(
  UI_SRC.indexOf('export function CallPanelPage'),
  UI_SRC.indexOf('export const SETTINGS_SECTION_IDS'),
)
const SETTINGS_PAGE_SRC = UI_SRC.slice(UI_SRC.indexOf('export function CompanionSettingsPage'))
```

它们是"按声明顺序切源码"的典型，**会让每一次正确的重构都以错误的理由失败**。改成目录级夹具（`readSourceTree('src/companion/ui')`）或行为断言。

**验收**：162 条源码断言全部改为"对目录树/行为"的口径；全绿；**断言总数不减少**。

### 第三件：删掉 2,888 行死代码（Step 1）

从 `companion/`（`director.js` + `emotion.js`，888 行，**且与活文件同名**）开始，它是"AI 改错文件"概率最高的一处；然后 `src/screen-runtime.js` + `screen/` 的 6 个死模块 + `shared/model-params.js`。

**红线**：`screen/ocr.js` 是活的（`index.js:24`），**不要跟着目录一起删**。

**验收**：`npm run build` 前后记录 `lib/client.js` 字节数（应下降）；`grep` 确认无残留引用；全绿。

---

## 附录 A：本次审计的方法与可复现命令

```bash
# 1) 真实行数（排除生成物与构建产物；注意 Measure-Object -Line 会漏掉空行）
node -e "const fs=require('fs');const t=fs.readFileSync('routes.js','utf8');console.log(t.split('\n').length-(t.endsWith('\n')?1:0))"

# 2) 循环依赖 / 可达性（本次结果：0 环；10 个死文件 2888 行）
#    脚本逻辑：解析 from './x' 与 import('./x') → DFS 找环 → 从 7 个运行时入口求可达集

# 3) 源码文本断言普查
#    在 test/*.mjs 中找 (const|let) X = readFileSync(...)，且 X 名字含 SRC/SOURCE/TEXT/CODE，
#    再统计 assert.*(… X …) 的数量

# 4) 幂等性检查：同一常量是否多处定义
#    Select-String -Path **/*.js -Pattern '^(const|export const) (NAME)\s*='
```

## 附录 B：本报告的已知局限

1. **未跑全量测试**：checkout 正被并发编辑，跑出来的红绿无法归因。所有"测试会炸"的结论来自**静态分析**（夹具 + 断言参数），不是运行结果。
2. **行号会漂移**：22:56 快照；`routes.js` 在审计期间已从 3163 → 3174 行。
3. **未做运行时观测**：没有量化"一次改动实际耗时"或"AI 出错的真实频率"——§2.2 的"改一处要动几处"是**逐文件 grep 核对**的结果，不是实验数据。
4. **`clamp` 的 21 份副本不必然是问题**：3 行纯函数复制成本低于抽象成本。本报告把它列为"体温计"，不列为"必修项"。
