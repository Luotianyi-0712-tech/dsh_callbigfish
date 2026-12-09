# 重审核：《重复/冗余/死代码/设备硬编码审计》第 1-3、5-6 节

> **性质**：只读复核（未修改任何生产源码/测试，未 commit）。本文可直接当施工单。
> **被复核对象**：`docs/2026-12-09-dup-dead-hardcode-audit.md`（下称「原报告」）第 1、2、3、5、6 节。
> **复核现场**：工作树 `E:/root/projects/live2d-fatfish/.agents/worktrees/dsh-0f6a57f6-e467`，分支 `dsh-0f6a57f6-e467`，HEAD `ee9164e`；`git status` 干净；插件代码最后提交 `5bffefc 2026-12-08 feat(companion): 说话间隔改为节拍必说(0.7.3)`。
> **一句话结论**：**原报告 §3.1 的 11 个不可达文件表逐字节复现（2,706 行 / 98,901 B 完全一致），D1/D2/D3/D4/D5、8 个死形参、onAlphaMask 死分支、ScreenPanel、model-params、根 client.js 全部复现；但有 6 处必须改判**：① `companion/` 不是「0 import」，它与 `src/screen-runtime.js` 连成死岛、且被 `test/companion.test.mjs`（402 行、当前绿）真实引用 → 不能算零风险；② `src/screen-runtime.js` 被 `test/screen-runtime.test.mjs:6` 真实 import 并做 6 条行为断言，不是「只有反向断言」；③ 33 个零引用导出只有 23 个成立（5 个被测试经动态 import 使用）；④ `raceTimeout` 是 3 份不是 2 份；⑤ `clamp` 是 21 份不是 20 份、最大同体组是 10 个不是 13 个；⑥ `weightedPick` 两份默认参数不同，不能直接合并。另有 1 个审计未覆盖的定时炸弹：`scripts/pack-bundle.mjs` 的 REQUIRED 清单要求 7 个「注定不在包里 / 即将被删」的条目。

---

## 0. 复核口径与环境

| 项 | 值 | 复现 |
|---|---|---|
| 生产 `.js` | **108 个 / 42,151 非空行 / 1,780,258 B** | §A.1（Node UTF-8 口径） |
| 加 `tools/*.mjs` | 110 文件 / 42,565 非空行 / 1,800,849 B | 同上 |
| 原报告 41,922 | **口径错误，少算 229 行** | §A.2：Windows PowerShell 5.1 的 `Get-Content` 默认 ANSI 解码吞掉 UTF-8 中文行；加 `-Encoding UTF8` 得 42,151 |
| 测试基线 | **61/68**（7 个失败文件与交接一致） | `cd handoff-20261208/plugin && npm test`，14,657 ms |
| 打包 | `npm pack --dry-run`：123 文件 / 9,659,537 B；`companion/` = **0** 条；`screen/` = 8 条 | §A.5 |
| 可达性 | 8 入口 → 生产可达 97/110；不可达 13（11 `.js` + 2 `tools/*.mjs`） | §A.3 |

> 原报告的 108 是「只数 `.js`」口径（110 − 2 个 `tools/*.mjs`），一致。
> 11 个死文件的逐文件非空行与字节全部对上，所以「6.45%」只需改分母 → **6.42%**（2706 / 42151）。

---

## 1. 第 1 节复核：11 个不可达文件（PASS，逐字节复现）

入口：`index.js`、`src/client.js`、`src/desktop-stage.js`、`tool.js`、`memory-tool.js`、`planner.js`、`director.js`、`routes.js`（解析 `import … from`、`export … from`、`import()`、裸 `import`；相对说明符按 `.js` → `.mjs` → `/index.js` 解析；未解析说明符 **0**）。

| 文件 | 非空行 | 字节 | 在 npm 包？ | 谁引用它（实测） | 与原报告 |
|---|---:|---:|---|---|---|
| `client.js`（根） | 4 | 254 | 是 | 无人 | OK |
| `companion/director.js` | 523 | 20,932 | **否** | `src/screen-runtime.js:22`（同为死文件）+ `test/companion.test.mjs:15` | 原报告「0 import」不成立 |
| `companion/emotion.js` | 301 | 12,019 | 否 | `companion/director.js:21`（死岛内）+ `test/companion.test.mjs:20` | 同上 |
| `screen/capture.js` | 477 | 16,168 | 是 | `screen/index.js:17`、`src/screen-runtime.js:20` | 补 1 个引用者 |
| `screen/pipeline.js` | 522 | 18,053 | 是 | `screen/capture.js:20`、`screen/index.js:31` | OK |
| `screen/srt.js` | 287 | 10,458 | 是 | `screen/spoiler.js:11`、`screen/index.js:41` | OK |
| `screen/spoiler.js` | 33 | 1,040 | 是 | `screen/index.js:43` | OK |
| `screen/ocr-client.js` | 82 | 3,525 | 是 | `screen/index.js:45` | OK |
| `screen/index.js` | 41 | 1,049 | 是 | `src/screen-runtime.js:21` | 原报告「无人」不成立 |
| `shared/model-params.js` | 48 | 1,805 | 是 | 仅 `test/motion-v3.test.mjs:39` | OK |
| `src/screen-runtime.js` | 388 | 13,598 | 是 | 无人（生产 0 import） | OK |
| **合计** | **2,706** | **98,901** | | | **逐字节一致** |

### 1.1 必须改判/补记的三点

1. **死岛是连通的**：`src/screen-runtime.js:20-22` 同时 import `screen/capture.js`、`screen/index.js`、`companion/director.js`。所以「11 个死文件」不是 11 个孤岛，而是一个连通死岛。**删除顺序有硬约束**：先删 `src/screen-runtime.js`，才能让 `companion/director.js` 变成真正 0 引用（否则会留下指向已删文件的 import）。
2. **`companion/` 有活测试**：`test/companion.test.mjs`（402 行）import 了 `COMPANION_STATES/INTERRUPT_STATES/MUTE_REASONS/createCompanionDirector/estimateSpeechMs` 与 `INTENSITY_TIERS/MAX_SAME_EMOTION_RUN/CLICHE_WINDOW/pickCue/tierFor/entropyOf/normalizedEntropy/entropyRatio10/maxEmotionRun/emotionCounts`，该文件当前通过。原报告把 `companion/` 放进「§5 可以立刻删（零风险、不需要改任何测试）」是**错的**，应降级 NEEDS-TEST。
3. **`screen/ocr.js` 确实独立**：只 import `node:module`/`node:url`/`node:path`/`node:os`（`screen/ocr.js:20-23`），与 `screen/` 其余 6 文件无依赖。原报告的「最容易误删的一处」提醒成立。

---

## 2. 第 2 节复核：导出引用面（原报告 547/27/33 不可复现）

### 2.1 我的口径

解析 108 个生产文件的 **908 个导出符号**（843 个 `export function|const|class`、62 个 `export {…}` 具名、3 个 `export default`），用**静态 import 图**（含 `import * as` 的 `NS.x` 属性访问与 `const {a}=NS` 解构）+ **barrel 展平**（`v3/index.js` 这类 `export {x} from` 把用法定回源模块）：

| 桶 | 数量 | 说明 |
|---|---:|---|
| 被生产 import | **220** | 真活 |
| 仅被 test/scripts/tools import | **433** | 生产死、测试活 |
| 未被任何文件 import、仅本文件内用 | **196** | 原报告「内部导出」的主体 |
| 全仓零引用（连本文件都不用） | **59** | 其中 27 在死文件内 → 活文件里 32 |
| **合计** | **908** | |

原文 `547 / 27 / 33` 合计 607，与 908 差 301；且把 5 个「测试经动态 import 使用」的常量算成零引用、把 433 个测试专用导出压成 27。**方向对，数字不能用**（原分桶脚本漏了 `import * as`、动态 `import()`、barrel 再导出三类边）。

### 2.2 原报告 33 个「零引用」逐项对账

| 原报告条目 | 实测 | 证据 |
|---|---|---|
| `shared/protocol.js:41 SSE_RETRY_MS`、`:44 PING_INTERVAL_MS`、`:46 isEventType` | **真零引用**（`isEventType` 一删，`:38 EVENT_SET` 也随之死） | 全仓仅声明行 |
| `src/companion/voice/director.js:22 ACTS` | 真零引用 | 同上 |
| `voice/ledger.js:609 memoryLedger` | 真零引用 | 同上 |
| `registers.js:154 REGISTER_TEXT`、`:163 REGISTER_EXAMPLES` | 真零引用 | 同上 |
| `param-ranges.js:524 defaultParam` | 真零引用 | 同上 |
| `params.js` 7 个（5 张通道表 + `isKnownParam` + `clampMap`） | 7 个全对（`:25/:33/:43/:49/:50/:84/:93`） | 同上 |
| `physics-outputs.js:302 PHYSICS_INPUT_IDS` | 真零引用 | 同上 |
| `renderer.js:76 POSE_KEYS`、`:264 LOOK_HOLD_MS` | 真零引用 | 同上 |
| `voice/level.js:92 peakOfFloat32` | 真零引用 | 同上 |
| `voice/timeline.js:38 splitSentences` | 真零引用（注意：`humanize.js:100` 是另一个同名函数；`screen/srt.js` **没有** `splitSentences`，原文「srt.js 里已有一份同名」错） | 同上 |
| `src/bubble.js` default、`src/panels.js:440` default、`src/voice-panel.js:540` default | 三个 default 都没人 import（`client.js:30/31/32` 全具名） | `Select-String "from '.*(bubble|panels|voice-panel).js'"` |
| `content-data.js:523 CONTENT_COUNTS` | **不是零引用**：`test/port-data.test.mjs:384` 用它断言 | 该测试用 `await import(pathToFileURL(...))` 动态加载，原文漏算 |
| `moods.js:292 PORTED_MOOD_COUNT`、`:295 EXTRA_MOODS` | 仅测试引用：`test/port-data.test.mjs:221-225` | 同上 |
| `vts-map.js:31 VTS_SOURCE_COUNT`、`:49 VTS_MAPPED_COUNT` | 仅测试引用：`test/port-data.test.mjs:294/297` | 同上 |

**对账**：34 项声明中 **23 项成立**（20 个零引用 + 3 个 default），5 项错（测试动态 import 在用），6 项在死文件内（`client.js:4 apply`、`companion/emotion.js:325 pickCueObject`、`shared/model-params.js:10/47`、`screen/index.js:47 SCREEN_MODULE_VERSION`、`screen/index.js:12 CAPTURE_FRAME_W/H` 这 6 个）。

**原文漏报的真零引用（3 个，都在 barrel）**：`src/motion/v3/index.js:17 OVERLAY_KEYS`、`:18 ACTION_CPS`、`:18 DISPLAY_CPS` —— 源模块同名导出仍被 `test/body-dsl.test.mjs:28`、`test/line.test.mjs:23-24` 直接使用，但**没有人从 `v3/index.js` 取这三个名字**，所以这三行 barrel 是纯冗余（删了零风险）。

**必须排除的误报**：`routes.js:3142 registerDesktopRoutes` 静态图零 import，但 `index.js:382-383` 用 `module.registerDesktopRoutes(...)`（动态 import 后取属性）调用它 —— **它是活的，不能删**。

---

## 3. 第 3 节复核：死代码构造

### 3.1 8 个「声明了但从不使用」的形参（8/8 复现，行号精确）

| # | 位置 | 形态 | 零行为变化？ | 备注 |
|---:|---|---|---|---|
| 1 | `src/companion/policy.js:409` | `void sessionId` | 是 | `noteUserActivity({at, sessionId=null})`；`test/companion-policy.test.mjs:395` 传 `sessionId:'main'`，删形参后被忽略 |
| 2 | `policy.js:481` | `void source` | 是 | 签名在 `:468`；4 个生产调用点 `session-bridge.js:324/670/753/852` |
| 3 | `policy.js:482` | `void text` | 是 | 同上 |
| 4 | `src/companion/reply-router.js:99` | `void source` | 是 | 签名 `:86-96` 的 `source='companion'` 一并删 |
| 5 | `reply-router.js:100` | `void observation` | 是 | 同上（`observation=null`） |
| 6 | `src/companion/session-bridge.js:113` | `void random` | 是 | `:106 random=Math.random`；**全仓没有调用方传 random** |
| 7 | `src/companion-ui.js:221` | `void color` | 是（同步改 `:214` 注释） | `WhaleMark` 调用点 `:823 {size:72}`、`:1729 {size:11,color:TOKENS.signal}`；`test/companion-ui.test.mjs:170` 断言的是调用点含 color，删形参不破 |
| 8 | `voice/player.js:254` | `void atMs` | 是 | `sample(atMs=now())` 全仓调用都是 `sample()`（`:229`、`test/voice.test.mjs:393-422`） |

> 「4 个接口占位 void（保留 3 + 随死文件删 1）」也复现：`engine.js:376 void dt`、`humanize.js:186 void total`、`companion-ui.js:2124 void tick`、`screen-runtime.js:383 void nowMs`。

### 3.2 `renderer.js:1539-1547` 死分支（复现）

- 全仓 `onAlphaMask` 只有 3 处（不含构建产物 `lib/client.js`）：`src/renderer.js:736`（解构）、`:1539`（判断）、`:1543`（调用）。
- 唯一 `createRenderer` 调用点 `src/client.js:1358`，选项实测为 `modelUrl/coreUrl/onPerformanceEvent/reducedMotion/onReady`（**无** `onAlphaMask`）→ `:1539` 恒假。
- 连带死代码：`state.maskTimer` 只在 `:1545` 被赋值（`:907` 初始化为 0，`:1503 clearInterval(state.maskTimer)` 对 0 是 no-op）。删 `:1539-1547` 后 `:1503` 仍安全；更干净是三处一起删。
- 桌面端另一份采样 `src/desktop-stage.js:1810`（`MASK_INTERVAL_MS=250` 在 `:117`）不受影响。

### 3.3 `ScreenPanel` / `default`（复现）

- `src/panels.js:337-438` = `STATUS_LABEL`（`:337-340`）+ `ScreenPanel`（`:342-438`）= **102 行**；`:440 export default { MemoryPanel, CompanionPanel, ScreenPanel }`。
- 消费方 `src/client.js:31` 只 `import { MemoryPanel, CompanionPanel }`。
- 反向断言在 `test/companion-client.test.mjs:236`、`tools/check-companion-wiring.mjs:145`，查的是 `src/client.js` 源码 → **删 panels.js 里的实现不会破这两条**。
- 额外：`src/panels.js:8` 的模块头注释也提到 ScreenPanel，删面板时一并改。

### 3.4 `shared/model-params.js`（复现）

48 行 / 1,805 B；导出 `MODEL_PARAMS:10`、`FORBIDDEN_WRITE_IDS:25`、`isForbiddenWrite:32`、`assertWritable:39`、`filterWritable:47`。唯一外部引用 `test/motion-v3.test.mjs:39`（只用后两个函数）；`MODEL_PARAMS`/`filterWritable` 连测试都不用。

### 3.5 根 `client.js`（复现）

4 行 / 254 B，`export function apply(_ctx) {}`；`package.json:8` 的 `"./client": "./lib/client.js"`；全仓 0 import。

### 3.6 `TODO/FIXME` 与注释掉的代码

`TODO|FIXME|XXX|HACK` 原始命中 5 条，**全部假阳性**：`test/p6-contract.test.mjs:27` 与 `test/speech.test.mjs:178` 是 `'hacker'`（含 HACK 子串）；`tools/check-companion-wiring.mjs:16/31/246` 是那段「禁止 TODO 占位」检查器自己拼的 `['TODO','(implement)'].join('')`。所以**真正的 TODO/FIXME 注释 = 0**，原报告成立；连续 ≥3 行 `//` 代码块同为 0（108 文件全扫，不是抽查）。

---

## 4. 第 1 节复核：重复实现（D1-D6 全部成立，细节 5 处需修正）

| # | 原报告结论 | 实测 | 判决 |
|---|---|---|---|
| **D1** | 说话规则两套 | `policy.js:428-466 canDeliver`、`:468-526 canSpeak`、`:528-539 recordSpoken` 行号**全部精确**；`routes.js:357-364` 自认绕过闸门的注释、`:396-447 createCompanionSay` 直发 `cue`+`speech`（`:416-441`）均复现 | 成立 |
| **D2** | 闸门胶水 4 份 | `session-bridge.js:324/670/753/852` 四个 `policy.canSpeak({…})` **全部精确**；`:852` 是单行常量参数 | 成立 |
| **D3** | 两个帧写者 | `reply-router.js:2`「the only writer」、`:129/:137` 真写；`routes.js:598` 与 `:2010` 两个 `createCompanionSay` 实例；`:2009`「one dedupe window per surface」；`routes.js:1851 publishBus` 只发 `screen.state`/`video`（调用点 984/2398/2734/2865）→ 不算第三写者 | 成立（含「publishBus 不算」判断） |
| **D4** | 去重三套 | A：`session-bridge.js:45 MAX_PUBLISHED_IDS=256`、`:288` 淘汰、`:336` id `sp-c-<targetId>:<number>`；B：`reply-router.js:29` 同值、`:79` 淘汰、`:104` id `sp-c-<sessionId>:<turn>`、`:30 DUPLICATE_TEXT_MS=10*60_000`；C：`routes.js:367 10_000ms`、`:366 200 字`、`:387 recent Map` | 成立（补：C 的 id 是第 **3** 种前缀 `sp-test-<at>`，`routes.js:415`） |
| **D5** | `CALL_STATES` 4 份 | `bridge/companion-status.js:17`、`src/bus-client.js:28`、`src/session-status.js:54` 三个 `new Set([...])` **逐字同序**；`index.js:67` `z.enum([...])` 第 4 份 | 成立（行号精确） |
| **D6** | 路径三张表 | `/desktop/live2d/` 字面量 **49 处 / 11 文件**（desktop-stage 15、routes 11、session-status 9、device-service 3、bus-client 3、desktop-presence 3、auth 1、interaction-consumer 1、index 1、capture-client 1、music-state 1）**完全一致**；但表 A `routes.js:1463-1506` 实为 **30 条**（原文 25 条 / :1454-1494）、表 B `desktop-stage.js:50-61` **12 条** OK、表 C `session-status.js:25-33` 实为 **7 条**（原文 10 条 / :24-34） | 结论成立，条数与行号需修正 |

### 4.1 `clamp`：21 份 / 8 种体（原文 20 份 / 「13 个同体」）

| 同体组 | 份数 | 位置 |
|---|---:|---|
| `Math.min(hi, Math.max(lo, v))` 单行 | **10** | `v3/{ambient:24, body-dsl:141, compose-v3:27, engine:52, expression-layer:45, gaze:28, hand-controller:172, line:40, speaking-director:34, view:32}` |
| `Math.min(hi, Math.max(lo, value))` | **3** | `v3/{behavior:113, content:104, pose-player:19}` |
| `Math.min(max, Math.max(min, value))` 箭头 | **2** | `companion/emotion.js:25`、`policy.js:118` |
| `x<lo?lo:x>hi?hi:x` 箭头 | **2** | `renderer.js:314`、`stage.js:91` |
| 其他各 1 | 4 | `companion/director.js:115`、`shared/plan.js:28`、`v3/vts-map.js:51`、`voice/level.js:15` |

→ 最大同体组是 **10 个单行体**，不是 13；`behavior/content/pose-player` 是另一组。**真实可合并空间比原文小**；`renderer/stage` 两份在每帧热路径且跨 bundle，建议只合并 v3 内部 13 份。

### 4.2 `resolveStateDir`：5 份全同（复现）

`bridge/{call-service:108, device-service:76, extension-service:26, screen-state:22, session-service:140}`，函数体 SHA1 相同（含同一段 `~` 展开）。原文行号各小 1（107/75/25/21/139），系原文脚本 0/1-based 混用。**可 100% 合并到 `bridge/state-dir.js`**（5 个 service 都只 import node 内置模块，无循环依赖）。

### 4.3 `raceTimeout`：3 份，2 种语义（原文说 2 份相同）

| 位置 | 语义 |
|---|---|
| `src/companion/browser-adapter.js:121` | 超时 → `resolve(TIMEOUT)` 哨兵；原 promise 拒绝继续 reject |
| `src/companion/vision.js:74` | **与上一份逐字相同** |
| `src/companion/screen-loop.js:54` | 超时 → `resolve(null)`，**永不 reject**（`:64` 吞掉错误） |

→ **不能三合一**；可合并前两份，`screen-loop` 的必须单独保留（或先改调用方）。

### 4.4 `weightedPick`：2 份，函数体同但默认参数不同

- `src/motion/v3/behavior.js:120`：`weightOf = item => item.weight`
- `src/motion/v3/content.js:347`：`weightOf = item => item.weight ?? 1`

缺 `weight` 时前者得 `undefined`（比较恒假 → 永远取第一个候选），后者得 1（等权随机）。**合并会改行为**，必须先统一默认值。

### 4.5 其他逐字重复（复核结论）

| 名称 | 原文 | 实测 | 判决 |
|---|---|---|---|
| `mulberry32` | 2 份同体 | 2 份同体（`ambient:83`、`engine:55`） | OK |
| `sectionOf` | 3 份同体 | **4 份**：3 同体（`browser-adapter:104`、`screen-loop:41`、`vision:58`）+ `runtime.js:39` 另一种 | 补 1 份 |
| `textOf` | 3 份同体 + `music-state.js:22` | **5 份 / 4 种体**：同体只有 2 份（`browser-adapter:116` + `vision:91`）；`voice/index.js:100`、`ledger.js:66`、`stage-director.js:37` 各不相同；`music-state.js:23` 的函数叫 **`text`** 不叫 `textOf` | 原文错 |
| `collectText` | 2 份同体 | 2 份同体（`planner.js:122`、`voice/index.js:79`）+ `session-bridge.js:219` 第三个不同体 | 补 1 |
| `pointInMask` | 2 份 | 2 份、函数体不同（`stage.js:155` vs `regions.js:118`，签名不同） | OK（原文已标两套） |
| `normalizeTextForCompare` | 2 份（`companion/emotion.js:180`、`memory/select.js:57`） | 实为 `companion/emotion.js:181 normalizeTextForCompare` 与 `memory/select.js:58 **normText**`，异名同体；两份都在不可达文件里 | 名字/行号修正，已无意义 |
| `MASK_INTERVAL_MS=250` | 2 份 | `renderer.js:266`、`desktop-stage.js:117` | OK |
| `MODEL_FILE` | 2 份 | `routes.js:27`、`desktop-stage.js:52` | OK |
| 5 个 director / 2 个 companion 目录 | 只有 1 个真重复 | 复核一致：`companion/director.js`（死）与 `policy.js` 两套预算；另 4 个职责不同 | OK |

---

## 5. 第 5 节复核：「可以立刻删（零风险）」逐条判决

| # | 条目 | 实测 | 判决 |
|---:|---|---|---|
| 1 | `plugin/companion/`（824 行） | 打包证据 OK（`npm pack` 里 0 条）；但 `test/companion.test.mjs`（402 行、绿）真实 import 两个文件，且 `src/screen-runtime.js:22` 反向 import | **SAFE → NEEDS-TEST** |
| 2 | `plugin/client.js`（4 行） | 0 import、`package.json:8` 指向 `lib/client.js`、在包里 | SAFE |
| 3 | `screen/{capture,pipeline,srt,spoiler,ocr-client,index}.js`（1,442 行） | 只被彼此 + `src/screen-runtime.js` 引用；`ocr.js` 独立；**但 `scripts/pack-bundle.mjs:67-70` 要求其中 4 个必须在包里** | 插件测试侧 SAFE，但**必须先改 pack-bundle** → 记 NEEDS-TEST |
| 4 | `src/screen-runtime.js`（388 行） | 原文「测试只做源码反向断言」错：`test/screen-runtime.test.mjs:6` 真实 import `pickCueForCaption, captionSimilarity` 并做 6 条行为断言；`scripts/pack-bundle.mjs:64` 也要求它在包里 | **SAFE → NEEDS-TEST** |
| 5 | `src/panels.js:337-438`（102 行） | 无人 import；反向断言查的是 `src/client.js` | SAFE（记得改 `:8` 注释） |
| 6 | `src/renderer.js:1539-1547`（9 行） | `onAlphaMask` 无调用方 | SAFE（连带 maskTimer 共 11 行） |
| 7 | 8 个死参数 + 8 行 `void` | 8/8 | SAFE |
| 8 | `routes.js:368-370 COMPANION_SAY_EMOTIONS` → `contract.js EMOTIONS` | 两边 10 个值、**同序**（`contract.js:7-9`）；改 `new Set(EMOTIONS)` 行为等价 | SAFE |
| 9 | `shared/protocol.js` 3 个导出 | 真零引用（连带 `:38 EVENT_SET`） | SAFE |
| 10 | `shell/src-tauri/capabilities/remote.json:11` | 实测第 11 行 `"https://home-nas.tail4c9a02.ts.net:8444"`，`:12 http://*:*`、`:13 https://*:*` 已覆盖 | SAFE（shell 侧，不在本任务写作用域） |
| 11 | `src/panels.js:440` default | 无人 import | SAFE |

---

## 6. 第 6 节复核：「删之前必须先补测试」逐条判决

| 顺序 | 目标 | 实测补充 | 判决 |
|---:|---|---|---|
| 1 | `bubble.js`/`voice-panel.js` default | 两个 default 都无人 import（prod + test 全查）；`test/speech.test.mjs:29`、`test/voice.test.mjs:51` 全具名 | 可直接删，不必先补测试（**降级 SAFE**） |
| 2 | `shared/model-params.js` | `test/motion-v3.test.mjs:39` 只用 2 个函数；`MODEL_PARAMS`/`filterWritable` 连测试都不用 | NEEDS-TEST |
| 3 | 4 个常量（CONTENT_COUNTS 等） | 实测是 **5 个**（+ `VTS_MAPPED_COUNT`）；`test/port-data.test.mjs:221/294/297/384` 用动态 import | NEEDS-TEST |
| 4 | 547 个 export 关键字 | 实测「仅本文件内用」= **196** 个；8 个文件被源码文本测试锁（`test/companion-ui.test.mjs` 有 122 条） | NEEDS-TEST（分批） |
| 5 | `screen/ocr.js` 整条链 | 活代码：`index.js:24` import、`routes.js:1326` 路由 | 保留（BLOCKED） |
| 6 | 合并三套去重 | 会改返回体；且 `routes.js:598` 用 `deps.bus`、`:2010` 用 `bridge.bus`，**是否同一 bus 实例未证实** | BLOCKED |
| 7 | 统一 640×900 | `desktop-stage.js:67-68` 确认 640/900；跨插件 + 壳 + 测试 | BLOCKED |

---

## 7. 审计未覆盖的新发现

### N1（高）`scripts/pack-bundle.mjs` 的 REQUIRED 清单已经是坏的
`scripts/pack-bundle.mjs:44-77` 要求包里必须有 31 个文件，其中：
- `package/companion/director.js`、`package/companion/emotion.js`（`:72-73`）—— `package.json` 的 `files` 没有 `companion/`，`npm pack` 实测 0 条 → 这 2 条**现在必然 missing**；
- `package/src/screen-runtime.js`（`:64`）、`package/screen/{capture,pipeline,srt,ocr-client}.js`（`:67-70`）—— 恰是本轮要删的文件。

该脚本**未纳入 `npm test`**（`scripts/test-all.mjs` 只跑 `test/*.test.mjs`），所以一直没人发现。**删任何文件前必须先改这 7 条**。

### N2（高）死岛连通：`screen-runtime.js` ↔ `companion/` ↔ `screen/`
见 §1.1。删除顺序必须：`src/screen-runtime.js` → `companion/` → `screen/{6}`（或一次性全删）。单独删 `companion/` 会留悬空 import。

### N3（中）3 个 barrel 再导出零引用
`src/motion/v3/index.js:17-18`：`OVERLAY_KEYS`、`ACTION_CPS`、`DISPLAY_CPS` 无人从 barrel 取（测试直接去源模块拿）。删这 3 个名字零影响。

### N4（中）`routes.js:598` 与 `:2010` 可能不是「两个去重窗口」而是「两个 bus」
`:598 createCompanionSay({ bus: deps.bus })`、`:2010 createCompanionSay({ bus })`（`bus = bridge?.bus`）。若 `deps.bus !== bridge.bus`，D3 的后果比原文更重（同一条 say 可能只在一个 surface 可见）。**合并 D3 前必须先确认**。

### N5（低）`memory/select.js` 是活的，别误删
我第一版 DFS（注释剥离正则损坏）曾把它报成不可达；修正后确认 `routes.js:16 import { buildMemoryBrief } from './memory/select.js'` —— 它在生产链路上。同时 `test/memory.test.mjs:16` 还 import 另外 3 个函数。

### N6（低）`tools/*.mjs` 不在 npm 包内
`tools/check-companion-wiring.mjs`、`tools/voice-demo.mjs` 不可达且不在 `files` 白名单 → 是开发脚本，**不是死代码**，不要按 DFS 结果删。

### N7（低）`src/motion/v3/expression-store.js` 差点被误判
`:42 createExpressionStore` 只被 `src/client.js:38` 经 barrel `v3/index.js:11` 间接 import。**任何零引用扫描必须做 barrel 展平**，否则会误删（同类还有 `createBody`/`createLine` 等 10 个）。

---

## 8. 施工单：SAFE / NEEDS-TEST / BLOCKED

> 回滚点：`git -C . checkout -- <paths>`（HEAD `ee9164e`，工作树干净）。不要 commit。
> 行数为净删除非空行估算（含注释）。

### 8.1 SAFE（零行为变化；除注明外不需要改测试）

| # | 动作 | 净删行数 | 影响测试 | 验证 |
|---:|---|---:|---|---|
| S0 | 先改 `scripts/pack-bundle.mjs:64/67-70/72-73` 的 REQUIRED（删 7 条）——**必须在任何删文件之前** | −7 | 无（不在 npm test） | `node scripts/pack-bundle.mjs --out %TEMP%/pb` 后 `missingRequired` 不再含 companion/、screen-runtime |
| S1 | 删 `src/renderer.js:1539-1547` + `:907 maskTimer:0` + `:1503 clearInterval` | −11 | 无。`renderer.js` 被两份源码文本测试锁（`test/mask-readback.test.mjs:15` 只切 `getAlphaMask` 段、`test/stage-hooks.test.mjs:39` 只断言 ticker 行），本改动不碰这两段 | `npm test` |
| S2 | 删 `renderer.js:76 POSE_KEYS`、`:264 LOOK_HOLD_MS` | −2 | 无 | `npm test` |
| S3 | 删 `shared/protocol.js:38/41/44/46-48`（`EVENT_SET` + 3 导出） | −8 | 无 | `npm test` |
| S4 | 删 `v3/params.js:25-30/33-39/43-46/49/50/84-86/88-101` 7 个零引用 | −36 | 无 | `npm test` |
| S5 | 删 `physics-outputs.js:302`、`param-ranges.js:524`、`voice/level.js:92`、`voice/timeline.js:38`、`ledger.js:609`、`registers.js:154/163`、`voice/director.js:22` | ≈−60 | 无 | `npm test` |
| S6 | 删 `v3/index.js:17-18` 的 3 个 barrel 再导出名 | −3 | 无 | `npm test` |
| S7 | 删 8 个死形参 + 8 行 `void` | −8 | policy / companion-ui 测试仍绿 | `npm test` |
| S8 | `routes.js:368-370` → `new Set(EMOTIONS)` + import | −3 | `test/companion-say.test.mjs` | `npm test` |
| S9 | 删 `src/panels.js:337-438` + `:440 default` + 改 `:8` 注释 | −103 | 无（反向断言查 client.js） | `npm test` |
| S10 | 删 `bubble.js:470`、`voice-panel.js:540` 两个 default | −2 | 无 | `npm test` |
| S11 | 删根 `client.js`（4 行） | −4 | 无 | `npm test`；`npm pack --dry-run` 里 client.js 消失 |
| S12 | `shell/src-tauri/capabilities/remote.json:11` 删个人 Tailscale URL | −1 | 无 | 目视（shell 侧不在本任务范围） |
| | **SAFE 合计** | **−247 行** | | |

### 8.2 NEEDS-TEST（先改测试/脚本，再删）

| # | 动作 | 净删行数 | 必须先改 | 顺序 |
|---:|---|---:|---|---|
| T1 | 删 `src/screen-runtime.js` | −388 | 删 `test/screen-runtime.test.mjs`（33 行 / 6 断言）；改 `pack-bundle.mjs:64` | 第 1 步（死岛根） |
| T2 | 删 `companion/{director,emotion}.js` | −824 | 删 `test/companion.test.mjs`（402 行）；确认 T1 已删 | 第 2 步 |
| T3 | 删 `screen/{capture,pipeline,srt,spoiler,ocr-client,index}.js` | −1,442 | 改 `pack-bundle.mjs:67-70`；改写 `screen/README.md`；确认 T1 已删 | 第 3 步 |
| T4 | 删 `shared/model-params.js` | −48 | 把 `test/motion-v3.test.mjs:39` 的 2 个 import 换成测试内联的常量 + 2 个函数 | 第 4 步 |
| T5 | 删 5 个测试专用常量 | −5 | 改 `test/port-data.test.mjs:221/294/297/384` 为断言真实数据 | 第 5 步 |
| T6 | 196 个「仅本文件内用」的 `export` 关键字 | −0 | 逐文件确认源码文本测试没断言 `export function X`；先做 companion-ui/renderer/stage/desktop-stage | 第 6 步（持续） |
| | **NEEDS-TEST 合计** | **≈ −2,707 行** | | |

> 合计可净删 **2,954 行**（247 + 2,707，≈ 生产源码 7.0%）。与原文「≈2,817 行」量级相近，但**多了 5 个必须先改的测试/脚本**（原文只提 3 个）。

### 8.3 BLOCKED（本轮别动）

| # | 目标 | 为什么不能动 | 前置 |
|---:|---|---|---|
| B1 | D3/D4 合并 | 改返回体（`deduped:true` vs 400）、窗口 10s↔10min；`deps.bus`/`bridge.bus` 是否同一实例未证实（N4） | 补「10 秒内同句重复」「并发同 id」「两 surface 各发一次」三条用例 |
| B2 | D5 `CALL_STATES` → `contract.js` | 跨 host/client 契约；`desktop-stage.js:2295` 与 `:2333` 已把 `dialing` 当合法值（`callish`/`connecting` 判断） | 先在 contract 定义，再同一改动改 4 处 |
| B3 | D6 三张路径表 → `shared/protocol.js` | `desktop-stage.js` 打进 `lib/desktop-stage.js`，改一次要重建；表 A 实为 30 条 | 先定唯一住址 |
| B4 | `clamp` 合并 | 21 份 / 8 体，renderer/stage 在每帧热路径且跨 bundle | 只合 v3 内部 13 份，跑 `test/motion-v3.test.mjs` |
| B5 | `weightedPick` 合并 | 默认值语义不同 | 先决定缺省权重 |
| B6 | `raceTimeout` 合并 | `screen-loop:54` 变体永不 reject | 先改调用方 |
| B7 | 640×900 vs 640×800 | 跨插件 + 壳 + 两侧测试 | 先定唯一值 |
| B8 | `screen/ocr.js` 整条链退役 | 活代码（`index.js:24`、`routes.js:1326`） | 先写「404 + 不注册 tesseract」测试 |

---

## 9. 未决问题

1. **`deps.bus` 与 `bridge.bus` 是否同一实例？**（决定 D3 后果是「两个去重窗口」还是「两个 bus」）—— 需读 `index.js` 的两个 factory 装配处，本轮时间盒内未做完。
2. **`registerDesktopRoutes` 的双层导出**（`index.js:378` 包装 + `routes.js:3142` 实现）：能否把包装内联，少一层间接？
3. **`screen/README.md`** 描述的是即将删除的模块（pipeline/ocr-client/index），删文件后需改写（本轮只读未改）。
4. **`tools/check-companion-wiring.mjs:137/145`** 是「别回潮」的源码文本断言，删完 T1/S9 后仍通过 —— 建议保留并在 README 说明其用途。
5. **删 `test/companion.test.mjs` 后测试数 68 → 67**，基线 61/68 变 60/67；施工时需在说明里写明「总数变化是预期的」。

---

## 10. 附录 A：可复现命令

> `$p` = 工作树里的 `handoff-20261208/plugin`；全部在 `E:/root/projects/live2d-fatfish/.agents/worktrees/dsh-0f6a57f6-e467` 下执行。

### A.1 生产源码规模
```powershell
$p = 'handoff-20261208/plugin'
Get-ChildItem $p -Recurse -File -Include *.js |
  Where-Object { $_.FullName -notmatch 'node_modules|/lib/|tools/preview|/test/|/scripts/' } |
  Measure-Object | Select-Object -ExpandProperty Count   # → 108
```
非空行/字节用 Node 精确统计（`count.mjs`）：`108 / 42151 / 1780258`。

### A.2 原报告的 41,922 与 229 行差
```powershell
# 原命令（Windows PowerShell 5.1，默认 ANSI 解码）→ 41922
Get-ChildItem $p -Recurse -File -Include *.js |
  Where-Object { $_.FullName -notmatch 'node_modules|/lib/|tools/preview|/test/|/scripts/' } |
  ForEach-Object { (Get-Content $_.FullName | Measure-Object -Line).Lines } | Measure-Object -Sum
# 加 -Encoding UTF8 → 42151（= Node 口径）
... | ForEach-Object { (Get-Content -Encoding UTF8 $_.FullName | Measure-Object -Line).Lines } | Measure-Object -Sum
```
单文件证据：`src/call-fx.js` 默认 82 行 / `-Encoding UTF8` 94 行 / Node 94 行。

### A.3 不可达 DFS
```
node dfs2.mjs "<plugin>" "index.js,src/client.js,src/desktop-stage.js,tool.js,memory-tool.js,planner.js,director.js,routes.js"
```
→ `prodCount:110, reachable:97, unreachable:11 个 .js（+2 tools/*.mjs）`，合计 `2706 非空行 / 98901 B`。

### A.4 导出引用面
```
node census.mjs "<plugin>" out.json
```
→ `{ total:908, prod:220, auxOnly:433, localOnly:196, dead:59 }`；活文件真零引用 26 个（含 3 个 barrel 再导出），死文件内 27 个。

### A.5 打包证据（仓库无 0.7.3 tgz，用 dry-run 代替）
```powershell
cd handoff-20261208/plugin
npm pack --dry-run --json
```
→ 123 文件 / 9,659,537 B；`companion/` **0** 条；`screen/` 8 条（capture,index,ocr,ocr-client,pipeline,README,srt,spoiler）；`src/screen-runtime.js` 在包内；`shared/model-params.js` 在包内；根 `client.js` 在包内。

### A.6 零引用导出逐项
```powershell
$files = Get-ChildItem $p -Recurse -File -Include *.js,*.mjs |
  Where-Object { $_.FullName -notmatch 'node_modules|/lib/' }
$files | Select-String -Pattern 'SSE_RETRY_MS|PING_INTERVAL_MS|isEventType|CONTENT_COUNTS|PORTED_MOOD_COUNT|EXTRA_MOODS|VTS_SOURCE_COUNT|VTS_MAPPED_COUNT|splitSentences|peakOfFloat32|memoryLedger|REGISTER_TEXT|REGISTER_EXAMPLES|defaultParam|PHYSICS_INPUT_IDS|POSE_KEYS|LOOK_HOLD_MS|ACTS'
```

### A.7 死形参
```powershell
$files | Select-String -Pattern 'void (color|random|atMs|sessionId|source|text)'
# → 8 行，行号与 §3.1 一致
```

### A.8 死分支 / 死面板 / 死模块
```powershell
$files | Select-String -Pattern 'onAlphaMask'    # → renderer.js:736/1539/1543（lib/ 除外）
$files | Select-String -Pattern 'ScreenPanel'    # → panels.js:8/342/440 + 2 条反向断言
$files | Select-String -Pattern 'maskTimer'      # → renderer.js:907/1503/1545
$files | Select-String -Pattern "from '.*(bubble|panels|voice-panel).js'"   # 全具名，无 default
```

### A.9 重复实现
```
node dups.mjs "<plugin>" clamp resolveStateDir raceTimeout weightedPick mulberry32 sectionOf textOf pointInMask
```
→ `clamp` 21 份/8 体；`resolveStateDir` 5 份/1 体；`raceTimeout` 3 份/2 体；`weightedPick` 2 份/1 体（默认参数不同）；`sectionOf` 4 份/2 体；`textOf` 5 份/4 体。

### A.10 测试基线
```powershell
cd handoff-20261208/plugin; npm test
```
→ `61/68 test files passed in 14657 ms`；FAIL = desktop-presence / desktop-routes / desktop-surface / device-service / extension-video / screen-state / session-service（Windows 上 POSIX 0600 + path.join 断言，与交接一致）。

### A.11 死岛边（本轮关键修正）
```powershell
Get-ChildItem (Join-Path $p 'screen/*.js') | Select-String -Pattern '^import'
Get-Content (Join-Path $p 'src/screen-runtime.js') -TotalCount 22 | Select-Object -Last 3
# → screen-runtime.js:20-22 import ../screen/capture.js、../screen/index.js、../companion/director.js
$files | Select-String -Pattern 'companion/(director|emotion).js'
# → src/screen-runtime.js:22 + test/companion.test.mjs:15/20
```

---

## 11. 附录 B：与原报告的数字对照

| 指标 | 原报告 | 本次实测 | 差异原因 |
|---|---:|---:|---|
| 生产 `.js` 文件 | 108 | 108 | 一致 |
| 非空行 | 41,922 | **42,151** | PS 5.1 ANSI 解码漏计 229 行 |
| 字节 | 1,780,258 | 1,780,258 | 一致 |
| 不可达文件 | 11 / 2,706 行 / 98,901 B | **11 / 2,706 / 98,901** | 逐字节一致 |
| 占比 | 6.45% | **6.42%** | 分母修正 |
| 导出符号总数 | 607（547+27+33） | **908** | 分桶脚本漏 `import * as`/动态 import/barrel |
| 零引用导出 | 33 | 活文件 **26**（含 3 barrel）+ 死文件 27 | 5 个被测试动态 import 使用；漏 3 个 barrel |
| 仅测试引用 | 27 | **433** | 同上 |
| 死形参 | 8 | 8 | 一致 |
| `clamp` | 20 份 / 13 同体 | **21 份 / 10 同体** | 分组错误 |
| `resolveStateDir` | 5 份全同 | 5 份全同 | 一致（行号 -1） |
| `raceTimeout` | 2 份 | **3 份 / 2 种语义** | 漏 `screen-loop.js:54` |
| `/desktop/live2d/` 字面量 | 49 处 / 11 文件 | 49 / 11 | 一致 |
| `DESKTOP_PATHS` 条数 | 25 | **30** | 漏 5 条 |
| `DESKTOP_OP_PATHS` 条数 | 10 | **7** | 多算 3 条 |
| §5 SAFE 条目 | 11 | **7 条真 SAFE + 4 条需先改测试/脚本** | 见 §5 |
| 可净删行数 | ≈2,817 | **2,954**（SAFE 247 + 需测 2,707） | 多出 ScreenPanel/死岛外溢 |
