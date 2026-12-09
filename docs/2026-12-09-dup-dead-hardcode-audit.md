# DSH「大肥鱼 live2d」重复实现 / 冗余 / 死代码 / 设备硬编码审计（2026-12-09）

> 范围：`handoff-20261208/plugin`（主）、`handoff-20261208/shell`（壳）、`handoff-20261208/outer/ext`（扩展）。
> 与 `2026-12-08-modularity-audit.md` 的分工：那份回答「文件为什么大、怎么拆」；本报告只回答四件事——**同一逻辑有几份实现、哪些东西没人用、哪些代码永远不执行、哪些常量只对一台机器成立**，并全部给到 `文件:行` 级证据。凡与 12-08 报告重叠处，本报告只补它没有的部分（行号、份数、打包证据、设备后果），不重复拆分方案。
> 统计口径：`plugin` 下生产 `.js` 共 **108 个文件 / 41,922 非空行 / 1,780,258 字节**（排除 `lib/`、`tools/preview/`、`node_modules/`、`test/`、`scripts/`）。`lib/*` 是构建产物：1.7 MB `desktop-stage.js`、4.2 MB `client.js`、1.9 MB `desktop-stage.html`。

---

## 一句话结论

**这套代码的功能是活的，但「同一件事写两到四遍」已经渗到主干：说话闸门 2 套、发帧写者 2 个且去重窗口按 surface 各一份、去重 3 套、窗口尺寸 3 套且已经分叉（900 vs 800）、`CALL_STATES` 4 份、`clamp` 20 份、`/desktop/live2d/` 路径字面量 49 处；另有 11 个文件 2,706 行永远不加载，却仍被 npm 打进包里；设备相关常量里 6 条会在非作者机器上必坏（`D:/deng/voice`、`gpu-win`、中文音色、`lab/node_modules`、扩展固定端口表、macOS 上两端 presence 路径不一致）。**

### 数量统计

| 类别 | 组 / 条数 | 可量化部分 |
|---|---:|---|
| **1 重复实现** | **28 组** | 结构性 6 组（D1-D6）+ 常量/工具逐字复制 20 组（1.4 表）+ 命名重叠 2 组（5 个 director、2 个 companion 目录）。机械比对另得：23 组函数体逐字相同、共 68 个定义点；`clamp` 20 处、`resolveStateDir` 5 处（每份 442 字节全同） |
| **2 冗余** | **10 组 / 607 个符号** | 导出但生产零 import：547 个（仅本文件内用）；仅测试引用：27 个；完全零引用：33 个（含 6 个在死文件内）；`console.log` 级残留 **0**，`console.warn/error` 5 处；同 ID 样式注入 2 处 |
| **3 死代码** | **11 个整文件 + 5 类死构造** | 不可达文件 2,706 非空行 / 98,901 字节 = 源码 **6.45%**；退休面板 102 行；死分支 1 处 9 行；死参数 8 处；`TODO/FIXME` **0** 处、连续注释代码块 **0** 处 |
| **4 硬编码/设备假设** | **30 条**（29 条问题 + 1 条排除项） | **6 条在非作者机器上必坏/必失效**（H11-H13、H15、H16、H21）；**5 条在特定屏幕或缩放下错误/受限**（H1 截断、H3 权重差、H6 画布发虚、H7 多屏受限、H10 舍入）；**2 条把作者内网地址带进发布物**（H17、H18） |

---

## 1. 类 1：重复实现（28 组）

### 1.1 结构性重复（6 组）

| # | 问题 | 位置（文件:行） | 证据 | 影响 | 建议 |
|---|---|---|---|---|---|
| D1 | **说话规则两套并存**：`policy` 闸门 vs 直接发总线 | 闸门：`src/companion/policy.js:428-466`（canDeliver）、`:468-526`（canSpeak）、`:528-539`（recordSpoken）；发总线：`routes.js:396-447`（createCompanionSay） | `createCompanionSay` 头注释自认绕过：`routes.js:357-364`「without an LLM turn, observation, budget, DND or quiet-hours gate」、`:791-795`「Bypasses the companion runtime's budget/DND/quiet gates on purpose」；闸门只在 `src/companion/session-bridge.js:324/670/753/852` 四个点被手工调用 | 任何新入口只要走 `op=companion-say`（`routes.js:1323`）或桌面 `companion/say`（`routes.js:3091`）就**不经过** mute/quiet-hours/DND/预算；两条路径的差别只写在注释里 | 保留 `createCompanionSay` 作为「显式测试探针」，但在返回体标注 `gated:false`；其余发帧路径统一改走 `reply-router`（见 D3） |
| D2 | **闸门调用胶水复制 4 份** | `src/companion/session-bridge.js:324-330`、`:670-676`、`:753-759`、`:852` | 四处都是手写 `{ source:'companion', text, intensity: Number.isFinite(...) ? ... : 5, hash, at }`，四处各自兜底 `intensity=5` / `hash=null`；`canSpeak` 收到后 `void source; void text`（`policy.js:481-482`） | 改一次闸门入参要改 4 处；任一处漏改就出现「同一条规则两个判定」 | 抽 `gateSpeak({text, observation, at})` 包装，4 处改调它；`canSpeak` 删掉 `source/text` 形参 |
| D3 | **`speech`/`cue` 帧有 2 个写者，「唯一写者」注释与事实不符；探针的 dedupe 还是每 surface 一份** | 写者 1：`src/companion/reply-router.js:2`（注释 *the only writer*）、`:129/:137`（真写）；写者 2：`routes.js:396-447`（`createCompanionSay`），在 `routes.js:596` 与 `routes.js:2001` 各实例化一次 | `reply-router.js:2` 写着 "the only writer of companion `speech`/`cue` frames"，但 `createCompanionSay` 同样直发 `bus.publish({type:'cue'})` 与 `{type:'speech'}`（`routes.js:416-441`）；两个实例各自带一个 `recent` Map（`:387`），`routes.js:2000` 注释自认「one dedupe window per surface」 | 同一句话分别经 `op=companion-say`（`routes.js:1323`）与桌面 `companion/say`（`routes.js:3091`）各发一次时，**两个 dedupe 窗口互不知情**，舞台收到 2 组 cue+speech；`routes.js:357-364` 的「exactly one event pair」只对单 surface 成立。注：`routes.js:1851 publishBus` 只发 `screen.state`/`video`，不是帧写者，不算重复 | 让 `reply-router` 暴露 `say()` 并持有唯一 dedupe，两个 route 表都调它；复用 `buildCue`（`:58-75`） |
| D4 | **去重/幂等三套实现** | A：`src/companion/session-bridge.js:45`（`MAX_PUBLISHED_IDS=256`）、`:140`、`:282-288`、id 格式 `:336`；B：`src/companion/reply-router.js:29`（同值 256）、`:77-80`、`:104-115`、id 格式 `:104`、文本去重 `:30/:82-84/:111-115`；C：`routes.js:366-367`（`10_000`ms / 200 字）、`:386-414` | 三份都实现「id 上限淘汰 + 同文本窗口内不重复」，A 与 B 连 `MAX_PUBLISHED_IDS = 256` 和淘汰写法都逐字相同；id 前缀同为 `sp-c-` 但格式不同（`sp-c-<targetId>:<number>` vs `sp-c-<sessionId>:<turn>`） | 同一个 id 在 A 里判重、在 B 里也判重，语义重叠；调窗口要改 3 处，且 `10_000` 与 `10*60_000` 相差 60 倍 | 统一到 `reply-router`（保留 10 分钟窗口），`session-bridge` 只保留「本轮是否已发」的布尔；删 `routes` 内的 Map，改由 router 返回 `deduped` |
| D5 | **通话状态枚举 4 份** | `bridge/companion-status.js:17`、`src/bus-client.js:28`、`src/session-status.js:54`、`index.js:67`（schema） | 三个 `new Set(['idle','ringing','active','ended','missed'])` 逐字相同；`index.js:67` 的 `z.enum(['idle','ringing','active','ended','missed'])` 是第 4 份字面量 | 加一个状态（例如 `dialing`，`desktop-stage.js:2330` 已经当它是合法值在判断）要改 4 处，漏一处就被归一化成 `idle` | 在 `contract.js` 定义 `CALL_STATES`，四处 import；schema 用 `z.enum(CALL_STATES)` |
| D6 | **`/desktop/live2d/*` 路径三张表** | 表 A：`routes.js:1454-1494`（`DESKTOP_PATHS`，25 条）；表 B：`src/desktop-stage.js:49-61`（12 条常量）；表 C：`src/session-status.js:24-34`（`DESKTOP_OP_PATHS`，10 条） | 全仓 `/desktop/live2d/` 字面量共 **49 处**，分布在 11 个生产文件；同名节点在 A/B/C 各写一遍（`stream`、`auth`、`info`、`interaction`、`session-status`、`call`…）；三张表之间没有任何生成关系 | 改一个路由要在 2-3 处手改，漏一处只在运行期 404 才暴露 | 把路由表提到 `shared/protocol.js`（host 与 client 都 import 它），`routes`/`desktop-stage`/`session-status` 只做取值 |

### 1.2 五个 director：各自干什么、谁重叠

| 文件 | 入口导出 | 职责 | 是否活 | 与谁重叠 |
|---|---|---|---|---|
| `plugin/director.js` | `validateCue` `:5`、`PerformanceDirector` `:16`、`foldPerformanceEvent` `:60` | Host 侧校验 + 把 `tool/call\|result` 折成 projection | **活**：`index.js:4`、`tool.js:3,14,20,27,33`、`test/p6-contract.test.mjs:3` | 与客户端 `renderer.js` 的 cue 归一化重叠（同一条 cue 在 host 与 client 各校验一次） |
| `plugin/companion/director.js` | `CompanionDirector`、`COMPANION_STATES:23`、预算常量 `:27-33` | 第二套「说话预算 + 打断配额 + 4 种硬静音」（`:25`） | **死**：0 个 import；tgz 里 `companion/` 条目数 **0** | **与 `policy.js:508-519` 的 `speakPer10Min/Hour/Day` 预算、`:484-495` 的 mute/quiet/DND 直接重复**——两套预算制度，一套死一套活 |
| `src/companion/voice/director.js` | `ACTS:22`、`planAct:67`、`actInstruction:150` | 决定「这一轮是哪类话」（reply/continue/react/open/backchannel/silent） | **活**（`voice/index.js` 调用） | 与 `policy.canSpeak` 的「该不该说」边界重叠：`canSpeak` 直接 `void source`（`policy.js:481`）把「谁在说」丢掉，而 director 又用 source 判 act |
| `bridge/stage-director.js` | `createStageDirector:166`、`isCompanionSessionId:127` | 主对话文本 → `turn/speech/cue` 帧，SSE 单一出口 | **活**（`index.js:26`） | 与 `reply-router.js` 的帧构造重复（都拼 `speech.settle` / `cue`），差异只在 `sessionId` 前缀 |
| `src/motion/v3/speaking-director.js` | `createSpeakingDirector:41`、`SPEAKING_GESTURES:31` | 说话时的点头/手势节拍（纯逻辑，无定时器） | **活**（`src/client.js:46`） | 不重叠；但 `SPEAKING_GESTURES:31` 的 5 个手势名与 `renderer.js` 的 `MOTION_TO_V3_GESTURE` 表是同一套词表的第二份 |

> **结论**：5 个 director 里 4 个职责不同、可以共存；唯一真重复是**死的 `companion/director.js` 与活的 `policy.js` 各有一套说话预算**。名字全叫 director 是最大的认知成本——按名字找「说话规则」有 1/5 概率打开死文件。

### 1.3 两个 `companion/` 目录

| 路径 | 内容 | 状态 | 证据 |
|---|---|---|---|
| `plugin/companion/` | `director.js`（523 行 / 20,932 B）、`emotion.js`（301 行 / 12,019 B） | **整目录死** | 全仓 0 个 `from './companion/...'` 或 `../companion/...`；`package.json` 的 `files` 列表里没有 `companion/`；`tar -tzf dsh-live2d-fatfish-0.7.3.tgz` 中 `package/companion/` 条目数 = 0 |
| `plugin/src/companion/` | 18 个文件（runtime / session-bridge / policy / voice/* …） | 真正在跑 | `index.js:553` 动态 import `./src/companion/runtime.js`；`bridge/*` 多处引用 |

### 1.4 常量 / 正则 / 工具函数的逐字复制

机械比对（去掉注释、字符串字面量、空白后对函数体做 SHA1）结果：**23 组函数体逐字相同，共 68 个定义点**。下表列影响最大的 20 组；「份数」= 完全相同的定义点数。

| 函数 / 常量 | 份数 | 位置（文件:行） | 证据 / 差异 |
|---|---:|---|---|
| `clamp(v, lo, hi)` | **20** | `src/motion/v3/{ambient:23, body-dsl:140, compose-v3:26, engine:51, expression-layer:44, gaze:27, hand-controller:171, line:39, speaking-director:33, view:31, behavior:112, content:103, pose-player:18}`、`src/{renderer,stage}.js`、`shared/plan.js`、`src/companion/policy.js:118`、`voice/level.js` | 13 个块体逐字相同（40 B），7 个单行体；仓库没有共享 `util.js`（`src/util.js`、`shared/util.js` 均不存在） |
| `resolveStateDir(...)` | **5** | `bridge/{call-service:107, device-service:75, extension-service:25, screen-state:21, session-service:139}` | 每份 442 字节逐字相同，含同一段 `~` 展开：`path.join(process.env.HOME \|\| process.env.USERPROFILE \|\| '', expanded.slice(1))` |
| `weightedPick` | 2 | `src/motion/v3/behavior.js:119`、`src/motion/v3/content.js:346` | 443 B 逐字相同（含同样的 `weightOf` 默认值写法） |
| `mulberry32` | 2 | `src/motion/v3/ambient.js:82`、`src/motion/v3/engine.js:54` | 207 B 逐字相同 |
| `TAU = Math.PI * 2` | 3 | `ambient.js:21`、`engine.js:49`、`gaze.js:25` | 同值同名三份 |
| `raceTimeout` | 2 | `src/companion/browser-adapter.js:120`、`src/companion/vision.js:73` | 339 B 逐字相同，连 `Symbol('timeout')` 的写法都一样 |
| `sectionOf` | 3 | `browser-adapter.js:103`、`screen-loop.js:40`、`vision.js:57` | 210 B 逐字相同 |
| `textOf` | 3（另 3 份写法不同） | `browser-adapter.js:115`、`music-state.js:22`、`vision.js:90`；不同体：`stage-director.js:37`、`voice/index.js:92`、`ledger.js:66` | 92 B 逐字相同 |
| `collectText` | 2 | `planner.js:121`、`src/companion/voice/index.js:78` | 241 B 逐字相同 |
| HTML 去标签正则 | 2 | `screen/srt.js:17`、`src/companion/voice/humanize.js:34` | 同义两种写法 |
| `data:image` base64 正则 | 2 | `capture-client.js:21`、`vision.js:40` | 同值同义 |
| `pointInMask` | 2 | `src/stage.js:155`、`src/motion/v3/regions.js:118` | 两套 alpha 遮罩命中测试；`renderer.js:309` 的 `regionAt` 又包一层 |
| `MASK_ALPHA_THRESHOLD = 16` | 2 | `src/stage.js:58`、`src/motion/v3/regions.js:88` | 同值，无 import 关系 |
| `MASK_INTERVAL_MS = 250` | 2 | `src/renderer.js:266`、`src/desktop-stage.js:117` | 同值，两套 250 ms 采样循环（见 3.3 死分支） |
| `MODEL_FILE = '大肥鱼.model3.json'` | 2 | `routes.js:27`、`src/desktop-stage.js:52` | 同值，非 ASCII 文件名 |
| 协议版本 | 4 个名字同值 | `shared/protocol.js:19`、`routes.js:1507`（`DESKTOP_PROTOCOL`）、`src/desktop-stage.js:73`、`OFFLINE_INFO.protocol`（`desktop-stage.js:105`） | 同值 `1` |
| `relativeTime` | 2 | `src/companion-ui.js:296`、`src/companion/voice/ledger.js:78` | 12-08 报告已点名，此处补行号 |
| `normalizeTextForCompare` | 2 | `companion/emotion.js:180`、`memory/select.js:57` | 102 B 逐字相同（其中一份在死文件） |
| 双传输外壳 | 2 套 | `readJsonBody routes.js:555` / `readRequestBody routes.js:1705`；`json :573` / `sendJson :1683`、`sendText :1672`、`sendBytes :1695` | 12-08 报告 §2.4D 已列，本报告不重复展开 |
| CSS 注入（同 ID） | 2 | `src/call-fx.js:65-73`、`src/desktop-stage.js:2311-2323` | 两处都是 `createElement('style') + id=CALL_FX_STYLE_ID + textContent=CALL_STAGE_CSS`；`call-fx.js:13` 注释自认「由两端各自注入一次」，靠同 ID 幂等 |

---

## 2. 类 2：冗余

统计方法：解析所有 `import/export ... from`（含 `export {} from` 与 `import()`），把「被谁引用」分成三类；`test/`、`scripts/`、`tools/` 算测试侧。

| # | 问题 | 位置 | 证据 | 影响 | 建议 |
|---|---|---|---|---|---|
| R1 | **547 个导出只在本文件里用，外部零 import** | 前五：`src/companion-ui.js` 59、`src/renderer.js` 53、`src/desktop-stage.js` 34、`src/stage.js` 29、`src/motion/v3/behavior.js` 21 | 例：`src/renderer.js:76 POSE_KEYS`、`:264 LOOK_HOLD_MS` 全仓仅出现 1 次（声明行）；`src/companion/voice/registers.js:154/163 REGISTER_TEXT/REGISTER_EXAMPLES` 同 | 伪造「这是公共 API」的假象；重命名时编辑器无法安全改 | 先对 `companion-ui/renderer/stage/desktop-stage` 四个文件把纯内部 helper 去掉 `export` 关键字（不删代码、零行为变化）；这 4 个文件也是源码文本测试的锁点，逐文件改、每次跑 `npm test` |
| R2 | 27 个导出只被测试引用 | `src/stage.js` 4、`src/companion-ui.js` 3、`src/motion/v3/body-words.js` 3、`humanize.js` 2、`renderer.js` 2、`voice-mode.js` 2、`voice/level.js` 2 等 | 例：`shared/model-params.js` 仅 `test/motion-v3.test.mjs:39` import；`src/panels.js:342 ScreenPanel` 无任何 import，`test/companion-client.test.mjs:236` 只是**反向断言** `doesNotMatch(CLIENT_SRC, /ScreenPanel/)` | 生产死、测试活，删之前必须动测试（见第 6 节） | 按第 6 节顺序处理 |
| R3 | 33 个导出完全零引用 | 可达文件里 27 个：`shared/protocol.js:41 SSE_RETRY_MS`、`:44 PING_INTERVAL_MS`、`:46 isEventType`；`src/companion/voice/director.js:22 ACTS`（同名 `engine.js:19` 是另一个 ACTS）；`ledger.js:609 memoryLedger`；`registers.js:154/163`；`content-data.js:523 CONTENT_COUNTS`（`scripts/build-content.mjs:228` 用字面量而非该导出）；`moods.js:292 PORTED_MOOD_COUNT`、`:295 EXTRA_MOODS`；`param-ranges.js:524 defaultParam`；`params.js` 7 个通道表；`physics-outputs.js PHYSICS_INPUT_IDS`；`vts-map.js:31 VTS_SOURCE_COUNT`、`VTS_MAPPED_COUNT`；`bubble.js default`、`panels.js:440 default`、`voice-panel.js default`；`voice/level.js:92 peakOfFloat32`；`voice/timeline.js:38 splitSentences`；`renderer.js:76/264` | 名字在全仓出现次数 = 1（仅声明） | 纯噪音；`srt.js` 里已有一份同名 `splitSentences` 被 `humanize` 用另一份替代 | 直接删 / 去 export；`PORTED_MOOD_COUNT`、`EXTRA_MOODS`、`VTS_SOURCE_COUNT`、`CONTENT_COUNTS` 先改 `test/port-data.test.mjs` 的源码文本断言 |
| R4 | **重复轮询/计时器 5 组** | ① 遮罩 250 ms：`renderer.js:1545`（死分支，不启动）、`desktop-stage.js:1810`、`stage.js:776`（网页模式）；② 通话状态 1 Hz + 事件流：`desktop-stage.js:2373` `CALL_POLL_MS` 与 `bus-client` SSE 双通道；③ 设置面板 2 s：`companion-ui.js:1134`、`:1187`；④ 悬浮面板 4 s / 2 s：`panels.js:116`、`:253`；⑤ 时钟 250 ms + 1 s：`companion-ui.js:624`、`:1244` | ③④ 是两套面板各自轮询，取的是同一个宿主 `companion-state` | 同一份 `companion-state` 被 4 个组件各起一个定时器；SSE 与 1 Hz 轮询同时活跃 | ①删 `renderer.js:1539-1547`（死分支，见 3.3）；②保留 SSE 为主、轮询只在 `busStatus!=="open"` 时开（`desktop-stage.js:2357-2368` 的 `callPollNeeded()` 已这样做，补注释即可）；③④合并成一个 `useHostPoll` |
| R5 | 调试残留：**`console.log` 0 处** | — | 全生产 108 文件 `console.log/debug/trace` 匹配数 0 | 无 | 不动 |
| R5b | `console.warn/error` 5 处 | `src/motion/v3/content.js:396-397`（数据告警）、`src/client.js:495`（错误边界 `componentDidCatch`）、`src/client.js:1467`（speaking director 异常）、`src/desktop-stage.js:2985`（boot 失败） | 全为错误路径，无逐帧日志 | 无 | **保留**（错误边界必须留） |
| R6 | CSS keyframes：**无跨文件重复** | `src/call-fx.js:30/46`（glitch/scan）、`src/companion-ui.js:532-539`（breathe/ring/dot/bar-in/live/scan） | 9 条 keyframes，名字无重复（`fatfish-call-scan` 与 `fatfish-scan` 不同名） | 无 | 不动 |
| R7 | 同 ID 样式注入 2 处 | `src/call-fx.js:65-73`、`src/desktop-stage.js:2311-2323` | 见 1.4 最后一行；CSS 文本本身是共享常量 `CALL_STAGE_CSS`（`call-fx.js:14`），只有「建 style 标签」这段重复（12 行） | 第二次是 no-op（同 ID 已存在） | 抽 `ensureStyle(doc, id, css)` 放 `call-fx.js`，`desktop-stage` 调它 |
| R8 | 3 个 `default` 导出无人用 | `src/bubble.js`（default）、`src/panels.js:440`（`{MemoryPanel,CompanionPanel,ScreenPanel}`）、`src/voice-panel.js`（default） | 消费方全部用具名 import：`client.js:30/31/32` | 打包器无法 tree-shake 掉整个 default 对象（尤其 panels 的 default 拖着 ScreenPanel） | 删 default，只留具名导出 |
| R9 | 只在测试里用的**生产函数**（除 R2 外） | `companion/director.js` 13 个导出（文件本身死）、`companion/emotion.js` 9 个（死）、`src/screen-runtime.js:383`、`shared/model-params.js` 4 个 | 用「反查 import」列出的清单 | 已死代码里的导出不构成风险，风险在于它们看起来可用 | 随文件一起删 |
| R10 | 注释里的「下一轮 / 暂时」共 40+ 处，`TODO` 为 0 | 代表：`src/client.js:140`「下一轮生效」、`companion-ui.js:1417/1441/1618`（用户可见的「暂时」文案）、`speaking-director.js:5`「before the rest of that file is retired」 | `TODO\|FIXME\|XXX\|HACK` 全仓 **0** 处 | 「暂时」只在 UI 文案里，不是技术债标记 | 不动文案；把 `speaking-director.js:5` 的「retired」改成事实描述 |

---

## 3. 类 3：死代码

### 3.1 证据链：从入口出发的不可达集合

入口共 8 个：`package.json` 的 `exports`（`.`→`index.js`，`./client`→`lib/client.js`，`./contract`→`contract.js`）、`cordis.patch.yml`（insert `live2d-fatfish` → 宿主加载 `index.js`）、`index.js` 的静态/惰性 import（`:13-29`、`:223`、`:271`、`:381`、`:553`）、构建入口 `scripts/build-client.mjs`（→ `src/client.js`）、`scripts/build-desktop-stage.mjs`（→ `src/desktop-stage.js`）。

从这 8 个入口做 DFS（解析 `import`、`export ... from`、`import()`），得到 **11 个生产文件不可达**：

| 文件 | 非空行 | 字节 | 还在 npm 包里？ | 谁引用它 |
|---|---:|---:|---|---|
| `companion/director.js` | 523 | 20,932 | **否**（tgz 里 `package/companion/` = 0 条） | 无人（0 import） |
| `companion/emotion.js` | 301 | 12,019 | **否** | 无人 |
| `screen/capture.js` | 477 | 16,168 | 是（`package/screen/` 8 条） | `screen/index.js:17`（自身死） |
| `screen/pipeline.js` | 522 | 18,053 | 是 | `screen/capture.js:20`、`screen/index.js:31` |
| `screen/srt.js` | 287 | 10,458 | 是 | `screen/spoiler.js:11,18`、`screen/index.js:41` |
| `screen/spoiler.js` | 33 | 1,040 | 是 | `screen/index.js:43` |
| `screen/ocr-client.js` | 82 | 3,525 | 是 | `screen/index.js:45` |
| `screen/index.js` | 41 | 1,049 | 是 | 无人 |
| `shared/model-params.js` | 48 | 1,805 | 是 | 仅 `test/motion-v3.test.mjs:39` |
| `src/screen-runtime.js` | 388 | 13,598 | 是 | 无人（测试只做源码反向断言） |
| `client.js`（根） | 4 | 254 | 是 | 无人；`package.json:8` 的 `./client` 指向 `lib/client.js` |
| **合计** | **2,706** | **98,901** |    | **= 生产源码 41,922 行的 6.45%** |

> 12-08 报告给的是「2,888 行（含空行）」；本报告按非空行口径为 **2,706 行 / 98,901 字节**，文件集合一致。
> **最容易误删的一处**：`screen/ocr.js`（298 行）不在名单里——它被 `index.js:24` import、`routes.js:1326` 路由 `op=screen-ocr` 使用，且只 import Node 内置模块，与 `screen/` 其余文件无任何依赖。删 `screen/{capture,pipeline,srt,spoiler,ocr-client,index}.js` 不会碰到它。

### 3.2 整文件死

| 问题 | 位置 | 证据 | 影响 | 建议 |
|---|---|---|---|---|
| 死目录 | `plugin/companion/*` | 见 1.3 | 824 行 + 与活文件同名 | 连目录删 |
| 死 `screen` 运行时 | `screen/{capture,pipeline,srt,spoiler,ocr-client,index}.js` | 只被彼此引用；`test/companion-client.test.mjs:230-231` 与 `tools/check-companion-wiring.mjs:137` 用**反向断言**禁止 `client.js` import / 实例化 `screen-runtime.js` | 1,442 行随包发布 | 删这 6 个文件，保留 `ocr.js` + 改 `screen/README.md` |
| 死运行时 | `src/screen-runtime.js` | 0 生产 import；`panels.js:334` 注释「retired; kept for the old screen-runtime tests」 | 388 行 + 拖着一个 UI 面板 | 删文件 + 删 `panels.js` 的 ScreenPanel |
| 死根文件 | `plugin/client.js` | 4 行 / 254 字节 `export function apply(_ctx) {}`；`package.json:8` 的 `./client` 指向 `./lib/client.js`；无任何 import | 「假入口」，新人会以为它是客户端入口 | 删（或把 P6 骨架注释搬进 `src/client.js` 头） |
| 死面板 | `src/panels.js:337-438`（`STATUS_LABEL` + `ScreenPanel`）+ `:440` 的 default | `client.js:31` 只 import `MemoryPanel, CompanionPanel`；`test/companion-client.test.mjs:236` 反向断言 client 不得出现 `ScreenPanel` | 102 行 UI + 7 条状态文案 | 删 337-438，`default` 改成只剩两个面板或直接删 |
| 死模块 | `shared/model-params.js` | 仅测试 import | 48 行；测试侧还要保留断言 | 删文件 + 把断言改成字面量常量（见第 6 节） |

### 3.3 死导出 / 死参数 / 死分支

| 问题 | 位置 | 证据 | 影响 | 建议 |
|---|---|---|---|---|
| 33 个零引用导出 | 见 R3 | 名称全仓出现 1 次 | 见 R3 | 删 |
| **8 个「声明了但从不使用」的形参** | `policy.js:409 void sessionId`、`:481 void source`、`:482 void text`；`reply-router.js:99 void source`、`:100 void observation`；`session-bridge.js:113 void random`；`companion-ui.js:221 void color`；`voice/player.js:254 void atMs` | 每个都是 `void x` 显式吞掉；`canSpeak` 的调用方仍在传 `text`/`source`（`session-bridge.js:325-327`） | API 说谎：调用方以为 `text` 参与判定，实际不参与；`random` 注入后无效，使「可复现测试」的 DI 假象 | 删形参与 `void` 行，同步改调用方；`random` 若确实不用就从 `createCompanionSession` 参数表删掉 |
| 4 个「接口占位」`void`（3 个保留 + 1 个随死文件删） | `engine.js:376 void dt`、`humanize.js:186 void total`、`companion-ui.js:2124 void tick`、`screen-runtime.js:383 void nowMs` | 前三个是接口形状占位（回调签名） | 无 | 保留，加注释说明「签名占位」 |
| **死分支 1 处** | `src/renderer.js:1539-1547` | 整段被 `if (typeof onAlphaMask === 'function')` 包住；全仓 `onAlphaMask` 只出现 2 次：`renderer.js:736`（解构）与 `:1539`（判断）。唯一调用方 `src/client.js:1356-1362` 传的选项是 `modelUrl/coreUrl/onPerformanceEvent/reducedMotion/onReady`，**没有** `onAlphaMask` | 250 ms 遮罩采样循环永远不会启动；桌面端真正的采样在 `desktop-stage.js:1810`（另一份实现） | 删 1539-1547 与 `state.maskTimer` 相关代码（见第 8 节第 1 步） |
| 注释掉的大段实现 | — | 扫描「连续 ≥3 行以 `//` 开头的代码行」结果 **0** | 无 | 不动 |
| TODO / FIXME / 下一轮接入 | — | 全仓 `TODO\|FIXME\|XXX\|HACK` **0** 处（`下一轮` 仅出现在 `src/client.js:140` 注释与 3 处 UI 文案） | 无 | 不动 |

### 3.4 「退役但可达」清单（不是死代码，但语义已过期）

| 位置 | 注释 / 现实 | 证据 | 处置 |
|---|---|---|---|
| `src/panels.js:334` | `/* screen panel (retired; kept for the old screen-runtime tests) */` | 面板仍被 `default` 导出（`:440`），但无人 import | 随 ScreenPanel 一起删 |
| `src/motion/v3/speaking-director.js:5` | 「before the rest of that file is retired」（指 v2 director） | v2 director 已删，这句话指向的文件不存在 | 改注释 |
| `src/client.js:10` | 「The retired …」 | 描述的是已完成的迁移 | 改注释 |
| `index.js:127-130` | 「R2-P2 retires the OCR screen chain … never tesseract」 | `screen/ocr.js` 仍是活代码，`op=screen-ocr` 仍可路由（`routes.js:1326`） | 要么删 OCR（含 `index.js:24`、`createScreenOcr`、路由），要么改注释 |
| `routes.js:357-364` | 「without … budget, DND or quiet-hours gate」 | 有意保留的测试探针 | 保留，见 D1 |

---

## 4. 类 4：不适配不同设备的硬定义（30 条：29 条问题 + 1 条排除项）

> 判定标准：这条常量/假设在**哪种具体设备或配置**上产生错误行为或能力缺失（列名「坏 / 受限」中的受限 = 不崩溃但功能达不到）。不做推测性表述。
> 已核实「做对了」的两处不列入：壳的 `select_monitor` 三级回退（`main.rs:2933-2939`）、`clamp_visible` 的负坐标用例（`core/src/state.rs:150` 的 `x:-120`）。

### 4.1 尺寸 / DPI / 窗口 fit

| # | 问题 | 位置 | 在什么设备上会坏 / 受限 | 建议 |
|---|---|---|---|---|
| H1 | 桌面窗口基准 **640×900**，与壳的 **640×800** 已经分叉 | 插件 `src/desktop-stage.js:67-68`；壳 `shell/src-tauri/src/stage.rs:28-29`、`shell/core/src/state.rs:16-17` | 首次启动壳按 800 建窗、页面 ready 后 `fit_window(640×900)` → 每次启动一次可见跳变；在 1366×768（工作区约 1366×728）上 900 CSS 必被壳截断（`main.rs:620` `size capped`），页面 `windowMatches()`（`desktop-stage.js:1633-1636`，容差 ±2 px）永远不成立 → `createRefitBudget`（`:116` `REFIT_MAX=3`）耗尽后停止重排，模型被裁 | 二选一：壳默认改 900 或页面改 800；基准尺寸放进 `shared/protocol.js` 由两端 import；`test/desktop-stage.test.mjs:108-111` 是锁点，改值必须同步改测试 |
| H2 | 缩放上限 **1.8 vs 2.2** | `desktop-stage.js:70` `DESKTOP_SCALE_MAX=1.8`、壳 `stage.rs:32`；网页 `src/stage.js:55` `SCALE_MAX=2.2` | 网页舞台可到 2.2；桌面无论走哪条路径，壳最后用 `fold_scale` clamp 回 1.8（`stage.rs:53-59`）→ 同样的「滚轮放大」在网页能到 2.2、桌面到 1.8 就停 | 统一 1.8（壳是硬约束），删网页侧 2.2 |
| H3 | 紧凑态窗口 **220×300 / scale 0.6** 写死，不由基准派生 | `src/desktop-stage.js:418-420`；`COMPACT_SCALE=0.6` 与 `DESKTOP_SCALE_MIN=0.6`（`:69`）同值两份 | 1366×768 上紧凑窗占 39% 屏高（300/768），2560×1440 上占 21% —— 同一画中画功能视觉权重差近 2 倍；尺寸与 `desktopFitSize()` 无关，改基准尺寸不会带着它一起改 | 用 `desktopFitSize(COMPACT_SCALE)` 派生，并复用 `DESKTOP_SCALE_MIN` |
| H4 | 窗口可见边距 **48 vs 64**、边缘边距 24 | `src/stage.js:56-57`（`EDGE_MARGIN=24`、`MIN_VISIBLE=48`）；壳 `stage.rs:25`、`core/src/state.rs:19`（`MIN_VISIBLE=64`） | 网页模式拖到边上留 48 px 可见，桌面模式留 64 px；两种 surface 吸边力度不同，无功能损坏 | 统一到一个常量，网页侧放宽 |
| H5 | 遮罩节流 250 ms 的常量写了 **3 份** | `renderer.js:266`、`desktop-stage.js:117`、`stage.js:59`（`MASK_POLL_MS`） | 实际只有 2 个循环会跑（`renderer` 那份因 `onAlphaMask` 无调用方不启动，见 3.3）；改采样率要改 3 处，漏一处出现两种刷新率 | 合并为 `shared/protocol.js` 一个常量 |
| H6 | **画布分辨率上限写死 2** | `src/renderer.js:757`（`resolution: Math.min(window.devicePixelRatio \|\| 1, 2)`） | 300% 缩放的 4K/5K 屏（`devicePixelRatio = 3`）上画布只按 2x 渲染，再被系统放大 1.5 倍 → 模型边缘发虚；100% 屏无影响 | 上限提成配置（`MAX_RENDER_DPR`），或按设备像素预算而不是固定 2 |
| H7 | **插件侧完全没有屏幕几何 API**，多屏/竖屏/负坐标只能靠壳 | 全仓生产代码 `screen.width`/`screen.availWidth`/`screenX`/`screenY` 匹配数 **0**；`src/` 下只有 `window.innerWidth/Height`（`stage.js:132-160`、`desktop-stage.js:1633-1636`）；气泡锚点用固定比例 `stage.js:554-558`（150 px / 64 px / 0.32） | 网页模式（DSH 页面内 overlay）只能待在浏览器窗口所在那块屏，双屏用户无法把桌宠放到副屏；副屏在负坐标时插件算不出边界（壳侧已处理，桌面模式不受影响） | 网页模式读 `window.screen.availLeft/availTop/availWidth/availHeight` 做边界与锚点；README 写明「网页模式跟随浏览器窗口」 |
| H8 | 壳在拿不到任何显示器时兜底 **1920×1080@100%** | `shell/src-tauri/src/main.rs:2962-2971` | 远程桌面/虚拟显示器驱动异常（`available_monitors()` 返回空）时窗口按 1080p 放在 (0,0)，在 720p 设备上出屏 | 兜底改为「保持当前位置 + 800×600」 |
| H9 | `stage-state.json` 的 `monitorName: "\\.\DISPLAY5"` / `dpi: 144` | 写入 `shell/src-tauri/src/main.rs:1662/1748/720`；结构 `shell/core/src/state.rs:54-59`；现网实例 `outer/evidence/r10-accept-m6/20261203-150046/07-M6-5-after-state.json:3-4` | `\\.\DISPLAY5` 是 Windows 设备名：换显示器/换接口会变成 DISPLAY3，文件里的名字失效（`select_monitor` 有 primary 兜底，`main.rs:2933-2939`）；`dpi` 每次启动被 `note_dpi` 覆盖（`:3255`），文件里的 144 只是历史值；macOS/Linux 上该字段无意义 | 读取时按「名字 → 工作区/相对位置 → primary」三级回退（现有前两级，补第三级）；`dpi` 标注为「上次观测值，不作为输入」 |
| H10 | 持久化 `scale` 与窗口尺寸在页面/壳两侧各自 round | `desktop-stage.js:405-411`（尺寸由 scale 派生）；`stage.rs:212-213`；容差在 `desktop-stage.js:1633-1636` | scale=0.9/1.25（DPI 感知 fit 的常见值）时两侧 `round` 最多差 1 px，被 ±2 px 容差挡住；但基准不同（H1，900 vs 800）时误差 100 px 级，容差失效 | 尺寸只在页面算、壳只执行 `fit_window`（现状），把壳的 `DEFAULT_*` 降级为「仅首帧」 |

### 4.2 端口 / 主机 / 路径

| # | 问题 | 位置 | 在什么设备上会坏 / 受限 | 建议 |
|---|---|---|---|---|
| H11 | 语音 SAPI 工作目录写死 **`D:/deng/voice`** | `voice/service.js:120` | 任何没有 D 盘的机器（多数笔记本、所有 Linux/macOS）→ SAPI provider 直接失败；这是作者机器的路径 | 默认改 `os.tmpdir()/fatfish-voice` 或 `stateDir/voice`，`VOICE_SAPI_DIR` 仍可覆盖 |
| H12 | SAPI 主机名写死 **`gpu-win`** | `voice/service.js:121` | 没有这台主机的安装 → SAPI 合成超时；跨网络时 DNS 失败 | 默认 `null`（禁用该 provider），只在配置显式给出时启用 |
| H13 | 默认音色 **`Microsoft Huihui Desktop` / `zh-CN-XiaoxiaoNeural`** | `voice/service.js:122-123` | 非中文 Windows 没装 Huihui → 报 `voice_unavailable`；英文用户听到中文发音 | 默认按 `navigator.language`/`LANG` 选择，配置可覆盖 |
| H14 | SSML 写死 **`xml:lang='zh-CN'`** | `voice/service.js:276` | 任何非中文文本：韵律/分词按中文处理，英文长句读破 | 用请求语言或配置 |
| H15 | OCR 依赖 **`CWD/lab/node_modules`** | `screen/ocr.js:30-31`（`path.resolve(process.cwd(), 'lab/node_modules')`） | npm 包里没有 `lab/`（`package.json files` 无此目录，tgz 亦无）→ 除作者工作区外任何安装都会走到 `tesseract.js not found; tried ...`（`:62`）；CWD 不是仓库根时同样失败 | 把 `tesseract.js` 列入 optionalDependencies 并只走 `import('tesseract.js')`；删 CWD 猜测 |
| H16 | 扩展固定 **10 个 loopback origin**（8080/3080/3082/3000/5173） | `outer/ext/lib.js:32-43`（`DEFAULT_ORIGINS`） | DSH 跑在别的端口时（本机 Web GUI 是 `:8446`）自动探测全部落空，必须在 popup 手工填地址；`test/manifest.test.mjs:108-110` 把 8080/3080/3082 写成**必须存在**的断言，扩端口要同时改测试；`test/payload.test.mjs:235-277` 也把 `:3082` 当固定样例 | 保留为候选，但优先读 `chrome.storage` 里上次成功的 origin；新端口加入时同步改这两条断言 |
| H17 | 壳 capability 写死个人 Tailscale 主机 **`https://home-nas.tail4c9a02.ts.net:8444`** | `shell/src-tauri/capabilities/remote.json:11` | 其他用户这条 URL 永远匹配不到；同时把作者内网主机名发布进安装包。**紧随其后两行是 `http://*:*` / `https://*:*`，这条完全冗余**。扩展侧有测试专门禁止 `tail4c9a02`（`outer/ext/test/manifest.test.mjs:92-102`），壳侧没有同类检查 | 直接删该行（零功能影响），并把扩展那条测试的检查范围扩到 `shell/`；要收紧就删通配、改成运行期从 `hosts.json` 生成 |
| H18 | 示例配置写死作者 tailnet IP **`http://100.86.115.47:3098`**，`activeHost: "sister"` | `shell/hosts.example.json:8`、`:3` | 照抄示例的用户会把「姐姐的 Linux 主机」当默认目标，连接必然失败；泄露内网地址 | 示例改成 `http://192.168.1.10:3080` 类占位 + `<token>` |
| H19 | 插件假设 DSH 状态目录是 **`~/.dsh`** | `routes.js:1546`（`path.join(os.homedir(), '.dsh', 'state', 'live2d-fatfish', profile)`） | DSH 换 profile / 用 `DSH_HOME` / 容器里 `HOME=/` 时 token 落到错误位置 → 桌面壳绑定 401 | 优先读 `DSH_STATE_DIR`/`DSH_HOME`，再退回 `~/.dsh` |
| H20 | 5 份 `resolveStateDir` 的 `~` 展开在 **HOME 为空**时退化为相对路径 | `bridge/{call-service:113, device-service:81, extension-service:31, screen-state:27, session-service:145}` | Windows 服务账号/计划任务、容器里 `HOME` 与 `USERPROFILE` 都为空 → `path.join('', 'x')` = 相对路径，状态文件落到 CWD；CWD 为只读目录（服务默认 `C:\Windows\System32`）时写入 `EACCES` | 合并成一份，`home` 为空时抛明确错误或退回 `os.tmpdir()` |
| H21 | presence 路径在 Linux 走 `~/.local/state`、Windows 走 `%LOCALAPPDATA%`、**macOS 走 `~/Library/Application Support`**，但壳按 `%LOCALAPPDATA%` 写 | 插件 `bridge/presence.js:77-91`；壳 `shell/src-tauri/src/presence.rs:147-152` | macOS 上插件读 `~/Library/...`、壳写 `%LOCALAPPDATA%`（macOS 不存在 → 回落 `~/AppData/Local`），两端**永远读不到同一个文件** | 单一函数决定路径并让壳/插件共用同一规则 |

### 4.3 只对 Windows 成立的前提

| # | 问题 | 位置 | 后果 | 建议 |
|---|---|---|---|---|
| H22 | **`WDA_EXCLUDEFROMCAPTURE`**（Win10 2004+ 专有） | `shell/src-tauri/src/capture.rs:43`（常量）、`:157-178`（`SetWindowDisplayAffinity`） | macOS/Linux 上整段 Windows API 不可用：录屏/共享屏幕时桌宠会**出现在画面里**（隐私能力静默缺失），且无替代实现 | 抽 `exclude_from_capture()` 平台接口；非 Windows 用 `#[cfg]` 明确返回 unsupported 并在 UI 标注 |
| H23 | **Session 1（交互桌面）** 假设与错误文案 | `shell/src-tauri/src/main.rs:3574`、`shell/tools/verify-window.ps1:3` | Linux/macOS 没有 Session 概念，文案会误导排障；Windows 服务/SSH 会话下确实无法建窗（结论正确） | 文案按平台分支；`#[cfg(windows)]` 外的检查删掉 |
| H24 | `%APPDATA%` / `%LOCALAPPDATA%` / `USERPROFILE` 三套环境变量 | 壳 `stage.rs:38-46`、`presence.rs:147-152`、`hosts.rs:525/579/831`；插件 `presence.js:77-91` | 非 Windows 上 `stage.rs` 退回 **temp 目录**（`:45`）→ 重启后窗口位置丢失（temp 会被清理）；插件与壳选的目录不同（见 H21） | 用 XDG Base Directory（`XDG_CONFIG_HOME`/`XDG_STATE_HOME`）实现，三端共用 |
| H25 | 反斜杠 / 设备名出现在**状态文件字段** | `core/src/state.rs:54`（注释 `\\.\DISPLAY1`）、`:148/:181`（测试夹具） | 字段名是 `monitorName`，值只在 Windows 有意义；跨平台同步该文件会带过去一个永远匹配不到的名字（有 primary 兜底，不致命） | 文档标注 Windows-only；非 Windows 写 `null` |
| H26 | 注册表/计划任务名：**未发现** | — | 全仓无 `schtasks`/`RegisterTaskDefinition`/注册表 API（自启动走 `current_exe` + 快捷方式，`main.rs:3221`） | 不动 |

### 4.4 字体 / emoji / 语言

| # | 问题 | 位置 | 在什么设备上会坏 / 受限 | 建议 |
|---|---|---|---|---|
| H27 | 字体栈 **6 种写法**，`"PingFang SC"` 在 Windows 不存在、`"Microsoft YaHei"` 在 macOS 不存在 | `bubble.js:433`、`companion-ui.js:58`、`panels.js:31`、`panels.js:36`（**缺中文回退**）、`voice-panel.js:66`、`desktop-stage.js:2743`、`routes.js:1523`（只有 `system-ui`） | `panels.js:36` 的小标题在 Windows 上没有 `Microsoft YaHei` 回退，中文落到系统默认衬线字体（宋体类），与同面板其他行不一致；`desktop-stage.js:2743` 的离线提示在 macOS 上落到不存在的 YaHei → 系统兜底 | 一处定义 `FONT_STACK = system-ui, "Segoe UI", "Microsoft YaHei", "PingFang SC", "Noto Sans CJK SC", sans-serif`，6 处引用 |
| H28 | 用系统 emoji **🐳** 当品牌图形 | `companion-ui.js:213`（`WHALE_GLYPH`）、`:215`（`WHALE_EMOJI_FONT`）、`:218-237`（`WhaleMark` 用 `fontSize` 定尺寸） | Windows 是 Segoe UI Emoji 的扁鲸；macOS 是 Apple Color Emoji 的立体鲸；无 Noto Color Emoji 的 Linux（最小化容器）显示**豆腐块**；三平台同一 `size=96` 的实际占位不同 | 换成内联 SVG 或打包一张 PNG（`content/`、`lib/` 已有资产通道），`WhaleMark` 改画图标 |
| H29 | 默认中文（提示词 / 台词 / OCR 语言 / TTS） | `src/companion/vision.js:54`（`gist ≤60 字`）、`screen/ocr.js:23`（`DEFAULT_LANG`）、`voice/service.js:123`；`contract.js:58-62`（`SYSTEM_PROMPT`，英文） | 非中文用户：视觉描述、OCR、语音全是中文；英文用户听到中文音色（H13） | 把「陪伴语言」提成配置项，默认跟随 DSH 语言 |
| H30 | 非 ASCII 模型文件名 **`大肥鱼.model3.json`** | `routes.js:27`、`desktop-stage.js:52`、`:96`（`encodeURIComponent`） | 不支持 UTF-8 文件名的文件系统 / 旧 zip 工具（GBK）解压后文件名损坏 → 模型 404 | 构建产物用 ASCII 名（`fatfish.model3.json`），显示名另存 |

---

## 5. 可以立刻删（零风险）

> 判据：删掉后生产行为字节级不变，且不需要改任何测试。

1. **`plugin/companion/`（`director.js` + `emotion.js`，824 行）** — 0 import，且不在 npm `files` 里，tgz 证实未发布。
2. **`plugin/client.js`（4 行）** — 无 import；`package.json:8` 的 `./client` 指向 `./lib/client.js`。
3. **`screen/{capture,pipeline,srt,spoiler,ocr-client,index}.js`（1,442 行）** — 只被彼此引用；`ocr.js` 独立，不受影响。
4. **`src/screen-runtime.js`（388 行）** — 0 生产 import。
5. **`src/panels.js:337-438`（ScreenPanel 102 行）** — 无人 import；测试是反向断言（要求它别出现）。
6. **`src/renderer.js:1539-1547`（死分支 9 行）** — `onAlphaMask` 无任何调用方。
7. **8 个死参数 + 对应 `void` 行**（`policy.js:409/481/482`、`reply-router.js:99/100`、`session-bridge.js:113`、`companion-ui.js:221`、`voice/player.js:254`）。
8. **`routes.js:368-370` 的 `COMPANION_SAY_EMOTIONS`** → 改用 `contract.js:7-9` 的 `EMOTIONS`（同值同序，行为不变）。
9. **3 个零引用导出**：`shared/protocol.js:41 SSE_RETRY_MS`、`:44 PING_INTERVAL_MS`、`:46 isEventType`。
10. **`shell/src-tauri/capabilities/remote.json:11`**（个人 Tailscale URL）—— 下一行 `http://*:*` 已覆盖，删掉零影响。
11. **`src/panels.js:440` 的 default 导出**（配合第 5 条一起改）。

---

## 6. 删之前必须先补测试（按改测试成本排序）

| 顺序 | 目标 | 为什么不能直接删 | 先做什么 |
|---:|---|---|---|
| 1 | `src/bubble.js` default、`src/voice-panel.js` default（R8） | 客户端产物 `lib/client.js` 由 `scripts/build-client.mjs` 从源码重建，删 default 需确认打包后没有 `exports.default` 消费方 | 跑 `npm run build && npm test`，确认 `lib/client.js` 的 diff 只有删掉的字节 |
| 2 | `shared/model-params.js`（48 行） | `test/motion-v3.test.mjs:39` 真实 import 它；`assertWritable/isForbiddenWrite` 是行为断言 | 把这 2 个函数的断言迁到 `renderer` 侧等价 API，或先内联成 `test/` 内的 fixture，再删文件 |
| 3 | `PORTED_MOOD_COUNT`、`EXTRA_MOODS`、`VTS_SOURCE_COUNT`、`CONTENT_COUNTS` | `test/port-data.test.mjs:221-225/294/384` 用它们做断言；`scripts/build-content.mjs:228` 用字面量 | 先确认这 4 个断言测的是「数据形状」还是「常量存在」；若是后者，改成断言 `CONTENT.length` 等真实数据 |
| 4 | 547 个内部导出的 `export` 关键字 | 8 个文件被源码文本测试锁住（`companion-ui`/`client`/`routes`/`session-status`/`desktop-stage`/`renderer`/`panels`/`index`），`test/companion-ui.test.mjs` 有 122 条断言吃源码字符串 | 先 `grep -c "export \(function\|const\) <name>" test/*.mjs` 确认有没有断言 `export` 关键字本身；没有才批量去 export |
| 5 | `screen/ocr.js` 整条链（若要按 3.4 退役） | `index.js:24` 静态 import、`routes.js:1326` 路由、`routes.js:15` 使用；删了会 404 但不会崩 | 先写「op=screen-ocr 返回 404 + 不注册 tesseract」的测试，再删 |
| 6 | 合并三套去重（D4） | 去重是行为（10 分钟窗口），合并会改变「同一句在 10 秒内重复」的返回体（`deduped:true` vs 400） | 给 `reply-router.handleTurn` 补「重复文本 / 重复 id / 并发同 id」三条用例，再让 `routes` 探针走它 |
| 7 | 统一 640×900 vs 640×800（H1） | `test/desktop-stage.test.mjs:108-111` 直接断言 `DESKTOP_BASE_WIDTH=640`、`DESKTOP_BASE_HEIGHT=900`；壳侧 `stage.rs:212-213` 用 `DEFAULT_WIDTH_CSS/HEIGHT_CSS` 计算首帧窗口，两侧没有共享常量 | 先决定唯一值，再同一次改动里改插件常量、壳常量与两侧测试 |

---

## 7. 保留不删 + 理由

| 保留对象 | 位置 | 理由 |
|---|---|---|
| `PerformanceDirector` 类 | `director.js:16-58`，被 `tool.js:14/20/27/33` 使用 | 看起来「只有测试用」，实际是 `createTool` 的默认导演实例；删了工具退化成无状态 |
| `screen/ocr.js` | 298 行 | 活的：`index.js:24` import、`routes.js:1326` 路由、只依赖 Node 内置模块；与死掉的 `screen/` 其余文件无耦合 |
| `reply-router.js` | 199 行 | 正确的单写者目标：id 幂等、文本去重、cue 先行、plan 透传；应让别的路径改走它，而不是删它 |
| `src/companion/policy.js` | 668 行 | 唯一的闸门实现；4 个调用点都在生产链路上。要删的是「死文件里的第二套预算」（`companion/director.js:27-33`），不是它 |
| `shared/plan.js` | 323 行 | host 与 client 共享的节拍计划；两个 surface 必须看到同一份 plan（`stage-director.js:11-13`） |
| 壳的显示器回退链 | `main.rs:2933-2939` | 已做对：`saved name → primary → first` 三级回退，多屏/换屏不会把窗口丢到不可见处 |
| `core/src/state.rs` 的 `clamp_visible` | `state.rs:76-89` + `geometry.rs` | 纯函数、有测试、负坐标（`x:-120`，`state.rs:150`）已覆盖；问题在「与插件的 48/64 不统一」，不在实现 |
| 5 处 `console.warn/error` | `client.js:495/1467`、`desktop-stage.js:2985`、`content.js:396` | 全是错误边界/数据告警；删了排障会失明 |
| `test/no-v2.test.mjs:82`（全量 import 解析） | 82 行 | 唯一能一次抓出「漏改 import」的守卫 |
| `src/motion/v3/speaking-director.js` | 130 行 | 与其它 4 个 director 职责不同（说话时的点头/手势节拍），不是重复实现 |
| `CALL_STAGE_CSS`（CSS 文本） | `call-fx.js:14-...` | 文本本身已是单一来源；重复的只是「建 style 标签」那 12 行 |

---

## 8. 五步清理计划（按收益 / 风险排序）

> 原则：先删「不执行的东西」（零行为风险），再收「值」（小行为风险），最后才动「行为」（需要测试保护）。每步独立可提交、可回滚。

**第 1 步（半天，风险 0）：删不可达代码，把「6.45% 的假代码」清零。**
第 5 节第 1-6 条 + 第 11 条 → 预期 `plugin` 减少 **2,706 + 102 + 9 ≈ 2,817 行**、源文件减少约 97 KB（98,901 字节未压缩）；验证：`npm test`（69 个测试文件）、`npm run build` 后 `git diff --stat lib/` 只应出现被删模块对应的字节；`tar -tzf` 复查 `package/companion/` 与 `package/screen/` 条目数（应为 0 / 1）。

**第 2 步（1 天，风险低）：把结构性重复里的 5 组收敛到单一来源。**
D5（`CALL_STATES` → `contract.js`）、D6（路径表 → `shared/protocol.js`）、R7（`ensureStyle`）、R3（删 33 个零引用导出）、H1/H2/H4（尺寸与缩放常量一处定义）。
产出：`contract.js` 与 `shared/protocol.js` 成为「值」的唯一住址；`test/desktop-stage.test.mjs` 与壳侧 `stage.rs` 的默认值同一次改完。

**第 3 步（2 天，风险中）：合并说话 / 发帧 / 去重三条链。**
先补测试（第 6 节第 6 条），再：`routes.createCompanionSay` 改成走 `router.say()`（复用 `buildCue` + 幂等），删自己那份 Map；`session-bridge` 的 4 处闸门调用抽 `gateSpeak()`；`canSpeak` 删 `source/text` 形参；`reply-router.js:2` 的「唯一写者」注释变成事实。验收：`test/companion-say.test.mjs`、`companion-routes`、`companion-cadence` 全绿 + 新增「探针不发预算」用例。

**第 4 步（2-3 天，风险中高）：设备无关化，优先修「必坏」6 条。**
① `voice/service.js:120-123` 去作者路径/主机/中文音色（H11-H14）；② `screen/ocr.js:30-31` 去掉 CWD 猜测（H15）；③ 扩展 origin 表加「上次成功地址优先」（H16）；④ 删 `remote.json:11` 个人域名、`hosts.example.json:8` 个人 IP（H17-H18）；⑤ 统一 presence 路径（H21）。随后做尺寸/DPI/字形：H1/H3/H6/H27/H28。验收：在 100%/150%/200% 缩放 + 1366×768 + 副屏负坐标四种现场各录一段（存 `E:\root\evidence\`）。

**第 5 步（持续，风险低）：加护栏防止回潮。**
① 一个 `scripts/check-reachability.mjs`（把本次 DFS 固化成 CI 步骤，新增不可达文件即失败）；② `547 个内部导出` 按文件分批去 `export`（第 6 节第 4 条，先在 `companion-ui/renderer/stage/desktop-stage` 四个文件上做，每次跑测试）；③ 在 `AGENTS.md`/`README` 写清「帧只能由 `reply-router` 发、值只能住在 `contract.js` / `shared/protocol.js`、窗口尺寸只能由页面算」。

---

## 附录 A：可复现命令（本报告数字来自这些命令）

```powershell
$p = 'E:\root\projects\live2d-fatfish\handoff-20261208\plugin'
# 1) 生产源码规模（排除构建产物/预览/测试）
Get-ChildItem $p -Recurse -File -Include *.js |
  Where-Object { $_.FullName -notmatch '\\node_modules\\|\\lib\\|\\tools\\preview\\|\\test\\|\\scripts\\' } |
  ForEach-Object { (Get-Content $_.FullName | Measure-Object -Line).Lines } | Measure-Object -Sum

# 2) 不可达文件（DFS 入口：index.js / src/client.js / src/desktop-stage.js / tool.js /
#    memory-tool.js / planner.js / director.js / routes.js）；结果 11 文件 / 2,706 行
# 3) 导出引用面（import 解析分三桶：本文件内用 547 / 仅测试 27 / 零引用 33）
# 4) 函数体逐字重复（去注释+字符串+空白后 SHA1）：23 组 / 68 定义点
# 5) 打包证据
tar -tzf "$p\dsh-live2d-fatfish-0.7.3.tgz" | Where-Object { $_ -match 'package/(companion|screen)/' }
#    → companion/ = 0 条；screen/ = 8 条（capture,index,ocr,ocr-client,pipeline,README,srt,spoiler）

# 6) 设备常量全仓扫描
Select-String -Path "$p\**\*.js","E:\...\shell\**\*.rs","E:\...\outer\ext\*.js" -Pattern 'DESKTOP_BASE_(WIDTH|HEIGHT)|SCALE_MAX|MIN_VISIBLE|DISPLAY\d|dpi|zh-CN|PingFang|🐳|127\.0\.0\.1|3082'
```

## 附录 B：已知局限

- 可达性按**静态 import** 判定：本次所有动态 import 都是静态字面量（`routes.js:381`、`index.js:553`），已计入。全部 11 个死文件另用「全仓 grep 文件名」+「tgz 内容」做了二次确认。
- 「逐字重复」比较的是去注释后的函数体，**语义相同但写法不同**的复制（如 `textOf` 的多份副本里就有改过的版本）不会命中，因此 23 组是**下限**。
- 设备后果按代码路径推导：H7/H9/H17 的「坏」指「该分支给出错误坐标/匹配失败」，已标注具体 fallback。现有现场证据只有一台 **Windows + 150% 缩放**（`outer/evidence/r10-accept-m6/20261203-150046/07-M6-5-after-window.json:1` 的 `scaleFactor:1.5`）；Linux/macOS、200% 缩放、多屏负坐标未实测，需在第 4 步验收时补。
- `lib/*`（7.9 MB 构建产物）未做逐字节比对，由第 1 步的重新构建间接验证。
