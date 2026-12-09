# 陪伴通话 · 「主人 → 小鱼」交互链调研

- 日期：2026-12-09
- 调研对象：`handoff-20261208/plugin`（源码，**0.7.3**）
- 线上现场：DSH `http://127.0.0.1:3082`，加载 `C:\Users\luo\.dsh\profiles\web\node_modules\dsh-live2d-fatfish`（`package.json` → `0.7.3`）
- 线上配置：`C:\Users\luo\.dsh\profiles\web\cordis.patch.yml`；运行态：`C:\Users\luo\.dsh\state\live2d-fatfish\web\*`
- 性质：**只读调研**。未改任何代码、未 commit、未部署。本文只给结论与改法建议。
- 方法：全链路静态通读 + 线上运行态文件取证（`dialogue-ledger.json` / `companion-settings.json` / `calls.jsonl`）。`op=companion-state` 需要 DSH 登录态（实测返回 401），故 HTTP 侧以代码路径 + 落盘状态为准；凡未实测的点在文中标注。

---

## 一句话结论

**「主人 → 小鱼」这条链在通话页这一端是断的**：`CallBar` 里没有任何输入框、语音按钮或快捷键，通话页唯一能点的「打开会话」跳到的是她的**家会话**（`live2d-companion-*`），而这条会话的 `user/message` 在全局观察者第一行就被 `isCompanionSessionId` 过滤掉了（`index.js:484`）。主人真正说的话只能写进 ledger（`noteUser`），**不会触发任何一次生成**——她的回话永远是「屏幕观察 / 节拍」的副产品，且必须恰好落在 `replyWindowMs=45s` 内；一旦超时，她说的就不是回应而是自言自语。叠加线上 `minGapSec=300`（5 分钟一条）这条硬闸门，通话体验实际是**单向广播**：她在说，主人说不上话，说的也不算数。

---

## 一、线上的真实快照（先看事实，再看代码）

### 1.1 生效配置（`cordis.patch.yml`，`live2d-fatfish` 段）

| 键 | 值 | 对通话的意义 |
|---|---|---|
| `companion.enabled` | `true` | 陪伴层在跑 |
| `companion.session.sessionId` | `live2d-companion-green` | 她的家会话（前缀命中过滤） |
| `companion.voice.mode` | `human` | 走 voice 引擎（`voice/index.js`），不是会话 Agent |
| `companion.voice.timeoutMs` | `15000` | 单次模型调用 15 s 上限 |
| `companion.voice.retryOnBadStyle` | `1` | 坏稿重写 1 次 → 单句最多 2×15 s |
| `companion.voice.call.enabled` | **`false`** | 「通话期给绑定会话注入 call 语气」**没开**（`call-voice.js:97`） |
| `companion.screen.enabled` | `true`，`intervalSec: 12`，`pSample: 40`，`pSpeak: 100` | 每 12 s 一次屏幕采样，节拍模式下不看骰子 |
| `companion.policy.minGapSec` | `15` | 出厂值 15 s |

### 1.2 用户设置覆盖（`state/live2d-fatfish/web/companion-settings.json`，写于今日 09:28:25）

```json
{ "minGapSec": 300, "passion": "warm", "model": null }
```

`minGapSec=300` 覆盖出厂 15 s（`runtime.js:588-590` → `policy.setMinGap`）。**这是当前最致命的现场配置**：她每说一句，接下来 5 分钟任何话都被 `min-gap` 挡回（`policy.js:497-499`）。

> 生效性的说明：若这行是通过「陪伴设置」页写入的，宿主会在同一次请求里 `applySettings`（`routes.js:783-788` → `index.js:652`），**无需重启即生效**；若是直接改文件，则要等下一次启动或下一次设置写入。文件 mtime 与`calls.jsonl` 的最后一条只差 5 s，倾向于前者。

### 1.3 ledger 里正在发生什么（`state/live2d-fatfish/web/dialogue-ledger.json`）

- `lastUser.text` = 「1.现在我们继续审计报告，使用子智能体审核有哪些重复/冗余/死代码……」（一条发给主智能体的**任务指令**）
- 紧接着 `role:"her"` = 「行，你派吧。 就一条，重复的先标出来，别又堆成一屏红字。」（09:26:53.8，距那条指令 **4.9 s**）
- 其余她的台词全是屏幕吐槽：「诶，右边出来了。 插件给自己列的风险，比代码还长。」
- `counters`: `spoken 124 / userMessages 24 / silent 71`

**这就是链条的真实形态**：主人的工作指令被当成「跟她说话」，她在下一个屏幕拍子里接了话；但这属于「恰好赶上了拍子」，不是「他说了 → 她必须回」。

### 1.4 通话记录（`calls.jsonl`，最近 12 条）

| 时长 | 条数 | 解读 |
|---|---|---|
| ≤5 s | 7 条 | 进页自动拨号（`companion-ui.js:871-878`）→ 立刻挂断/离开，全是噪声记录 |
| 9 s | 1 条 | 同上，只是手慢一点 |
| 20 s / 99 s / 176 s / 228 s | 4 条 | 真正停留过的通话 |

全部 `caller:"user"`、全部绑到同一个**绑定会话**（不是她家会话）、`model:null`。说明通话的 `sessionId` 语义是「他正在读的那条聊天」。

---

## 二、链路图（文字版）

```
[主人] ──?── (通话页 CallBar 里没有任何输入控件)          ← 断点 ①
   │
   └─ 只能去 DSH 聊天窗口打字（必须离开通话页）
        │
        ├─(A) 在「绑定会话」里打字 ──┐
        ├─(B) 在「她家会话 live2d-companion-*」打字 ──→ index.js:484 直接 return ← 断点 ②
        └─(C) 在任意别的会话打字 ──┘（也照收，无会话白名单）
                                   │
                    ctx.on('session/event', {global:true})            index.js:481
                                   │  event.type === 'user/message'
                                   │  ownerTextOf() → 取 text，截 200 字    index.js:459-476
                                   ▼
                    companion.noteUserMessage({text, at, sessionId})   index.js:497-503
                                   ▼
                    runtime.noteUserMessage → voice.noteUser           runtime.js:548-555
                                   ▼
                    ledger.noteUser()                                  ledger.js:369-390
                     · 写 recent[role:'user']（200 字上限）
                     · 写 lastUser{text, at, sessionId, repliedToHer}
                     · repliedToHer = 她上一句在 90 s 内（ledger.js:39,374-377）
                                   │
                    ╳ 到此为止：没有任何 turn 被触发                 ← 断点 ③
                                   │
        ┌──────────────────────────┴───────────────────────────┐
        │  唯一能让她开口的两条路（都不看「他刚说话」这个事实）        │
        │                                                      │
        │  ① 屏幕拍子：screen-loop 每 12s 采一帧 → vision →      │
        │     bridge.submit → submitVoice → canSpeak 闸门        │
        │     → runVoice                                        │
        │  ② 节拍到点：runtime 每 1s cadenceTick → due? →        │
        │     最近一条观察 → runVoice                            │
        └──────────────────────────┬───────────────────────────┘
                                   ▼
                    canSpeak()  policy.js:468-526
                     muted / dnd / quiet-hours / ignored-streak /
                     **[min-gap 300s]** / budget…
                                   ▼
                    runVoice(observation)                      session-bridge.js:711-822
                     · voice.speak({mode:'call' if 通话中})
                     · 内部先跑 planAct()：lastUser 在 45s 内且他后说
                       → act='reply'，否则 act='react'/'continue'  ← 断点 ④
                     · LLM（deepseek-flash，15s×2 次）
                     · waitForIdle(主会话忙则最多等 20s，超时丢句)
                     · 再查一次 canSpeak
                     · router.handleTurn → cue + speech.settle
                                   ▼
                    cue bus（`bridge/cue-bus.js:54-70`）
                     ├─ 桌面壳 SSE `/desktop/live2d/stream`（routes.js:2289）
                     └─ 网页 `GET ?op=companion-state&since=N`（routes.js:657-670）
                                   ▼
                    ┌────────────────────────────┬───────────────────────────┐
                    │ 舞台气泡（1s 轮询，带 since）  │ 通话页 CallBar 的 line      │
                    │ client.js:244-346           │ companion-ui.js:1112-1139  │
                    │ 20s 新鲜度 + 主回复在流则压制  │ 2s 轮询，**不带 since**，     │
                    │ client.js:161-182           │ 读 lastSpeech（永不复位）    │
                    └────────────────────────────┴───────────────────────────┘
```

---

## 三、逐环结论表

| # | 环节 | 现状 | 证据（文件:行） | 判定 | 用户会感觉到什么 |
|---|---|---|---|---|---|
| 1 | 通话页入口 | `CallBar` 只有「挂断 / 打开会话 / 再打一次」三个按钮；`CallPanelPage` 只有背景 + 卡片。全文件无 `input`/`textarea`/`getUserMedia`/`MediaRecorder`/`onKeyDown` | `companion-ui.js:740-816`（按钮 788-815）、`:848-1039`、`:774-787` | **不通** | 「我在打电话，但没地方说话」。卡片还写着「她在听。你说话，她会接。」（`:787`）——这是**假承诺** |
| 2 | 通话页的语音 | 无麦克风、无录音、无 STT；全插件 Web 端只有一次性「真实语音口型演示」会播预置音频 | `companion-ui.js` 全文无 audio；`client.js:1085-1144`（demo 才播） | **不通** | 接通文案「接起来就能听到她」（`:711`）→ 实际只有文字，没有声音 |
| 3 | 「打开会话」去哪 | 打开**她的家会话**（`companion.home.sessionId` = `live2d-companion-green`），不是通话绑定的那条聊天 | `companion-ui.js:272-278`（`conversationTargetOf`）、`:2244`；`routes.js:178-192,226` | **不通（死路）** | 点「打开会话」→ 进「大肥鱼·陪伴」→ 打的话她一句都收不到（见 #4） |
| 4 | 主人消息 → ledger（她家会话） | 全局观察者开头就 `if (id && isCompanionSessionId(id)) return`，整段跳过，连 `noteUserActivity` 都不跑 | `index.js:483-484`；`stage-director.js:125-129` | **不通** | 在「大肥鱼·陪伴」里打字，她像没听见；主会话 Agent 会正常回，但那是聊天，不是她 |
| 5 | 主人消息 → ledger（绑定会话 / 其他会话） | 都能进 ledger：写 `recent[]` + `lastUser`，原文保留（200 字上限） | `index.js:490-505`（`text.slice(0,200)`）、`ledger.js:378-389` | **半通（写进去了，但没用）** | 说了；记录里也有；但她不一定回 |
| 6 | 任意会话都会算「主人刚才说」 | 除 `live2d-companion-*` 和 subagent 之外**没有会话白名单**；`lastUser.sessionId` 记了但从未被使用 | `index.js:484-494`、`ledger.js:380-386`（sessionId 只存不判） | **半通（串味）** | 你在别的项目窗口派活，5 分钟后她突然接你的工作指令——线上 ledger 里正在发生这件事（§1.3） |
| 7 | 「他说了 → 她必须回」 | **不存在**这条路径。`noteUserMessage` 只写盘，不 `speak`；`runVoice` 的唯一调用点是 `submitVoice`（观察到来）和 `cadenceTick`（节拍到点） | `session-bridge.js:895-903`（纯写）、`:655-684`、`:842-891`、`:711-822`（无 `noteUser` 订阅） | **不通** | 「我说完她没反应」，而且没有任何提示 |
| 8 | `planAct` 的 reply 分支 | 分支存在且正确：`lastUser` 晚于她上一句且 `userAge ≤ 45s` → `act:'reply'`；通话中另有 `call-reply` 分支 | `voice/director.js:86-99`（45s 见 `:72`） | **半通（要看运气）** | 说得巧，她 5 秒内接你（线上 09:26:48.9 → 09:26:53.8 就是这种）；说晚了，她回的是屏幕 |
| 9 | 她的回复 → 舞台气泡 | `speech.phase='settle'` 入 bus；网页 1 s 轮询带 `since`，20 s 新鲜度，主回复在流时**压制** | `reply-router.js:129-159`、`routes.js:293-355`、`client.js:155-182,244-346` | **通（有条件）** | 能看到气泡；但你正在看主智能体回答时气泡不出现 |
| 10 | 她的回复 → 通话页卡片 | `line` 取自 `op=companion-state` 的 `lastSpeech`；轮询 **2000 ms**，**不传 since** | `companion-ui.js:861,967,1112-1139`（`:1134` = 2000） | **半通** | 最多晚 2 s；且新开一次通话，卡片里可能先显示**上一次通话的那句旧台词**（`lastSpeech` 全进程不复位：`session-bridge.js:149,807-813`） |
| 11 | 「她正在想」 | `voice.inFlight` 在 payload 里（`routes.js:263`），但网页端**没有任何组件读它** | `session-bridge.js:1359-1367`；grep：`src/*` 里 `inFlight` 只有后端口 | **不通** | 说完话后界面完全静止，无法区分「在生成」/「没听见」/「被闸门挡了」 |
| 12 | 丢句与并发 | `voiceInFlight` 时新观察直接丢弃（不排队）并记 `voice-busy`；`voice.speak` 自身 `inFlight` 时返回 `busy` | `session-bridge.js:662-666`、`voice/index.js:233` | **半通（会丢）** | 12 s 一拍 vs 单句最长 30 s 生成 → 常丢；她答的往往是 20–30 s 前的画面 |
| 13 | 等主回复 | `waitForIdle({maxMs:20000, stepMs:500})`，主会话在流就把她这句压着，20 s 后丢弃 | `session-bridge.js:699-709,745-750` | **半通** | 你越是在聊天窗口里跟她说，她越容易被主回复挤掉 |
| 14 | min-gap / 节拍 | `minGapSec>0` 即节拍模式；`canSpeak` 里 min-gap 是**硬闸门**，在她被判为 `reply` 时也不放行；到点才跳过预算/去重 | `policy.js:291-297,497-502`；线上 300 s（§1.2） | **不通（现场配置下）** | 说一句之后 5 分钟内她一句不吭；等能吭了，45 s 回复窗口早过，她说的是屏幕 |
| 15 | digest（记忆） | 主人原话保留（digest 内 60 字、ledger 内 200 字）；含最近 2 条主人话 + 3 条她的话 + 话题 + 梗 + 上次通话 + 通话时长 | `ledger.js:485-552`（主人原话 `:507,512,514,520`） | **通** | 她会引用你刚才的话——前提是那句还在 `recent`（8 条）里 |
| 16 | 跨会话不断片 | ledger 是**全局一份**，跨会话共享；但「他刚说」的窗口只有 45 s，跨窗口打字基本赶不上拍子 | `voice/index.js:134-140`（单例 store）、`director.js:93` | **半通** | A 会话说话、C 会话里她可能接上；也可能接上别人的任务指令 |
| 17 | `call` 模式提示词 | `call.state==='active'` 时 `mode:'call'` → `CALL_CARD`；`call.since` 有用（两条路径：prompt 与 digest） | `session-bridge.js:721-731`、`prompt.js:122-125`、`ledger.js:490-494`、`registers.js:55-68` | **通** | 语气确实切成「视频里说话」 |
| 18 | 绑定会话的 call 语气 | `call-voice.js` 能把 call 段注入绑定会话的 Agent，但配置 `call.enabled:false` → 未启用 | `call-voice.js:97,174-204`；配置见 §1.1 | **不通（默认关）** | 你在绑定聊天里打字，主 Agent 用的是普通工作人格，不是「通话人格」 |
| 19 | 通话中屏幕节拍是否插话 | screen-loop 完全不看 call 状态；`submitVoice` 也不看；只有 `runVoice` 里把 `mode` 换成 `call` | `screen-loop.js:175-277`（无 call 判据）、`session-bridge.js:655-684` | **不通（会插话）** | 你正说着话，她突然来一句「诶右边那个……」（吐槽屏幕），把对话打断 |
| 20 | 挂断后 noteCall | `frame.state==='ended'` → `noteCall({at, durationMs})` → `ledger.lastCall`；digest 里「上次通话：X 前，聊了 N」保留 **7 天** | `index.js:677-680`、`ledger.js:400-406,532-538`、`ledger.js:32`（`retentionDays:7`） | **通** | 下次通话她能提「上次我们聊了 3 分 48 秒」 |
| 21 | 失败原因可见性 | `lastSilent` 有全套 reason；但只在**陪伴设置页**「说话」分区显示，且仅当 `gapSeconds>0` | `policy.js:474-525`、`companion-ui.js:1202-1220,1291-1311` | **不通（通话页没有）** | 「她没说」到底为什么，通话页一个字都不给 |
| 22 | 通话开始/结束 | 进页**自动拨号**（bound 且不在通话中即 `startCall`）；无 unmount 挂断 | `companion-ui.js:871-878`；`:926-929` 只清 dataset | **半通** | 点开面板就是一次通话记录；≤5 s 的噪声记录已堆了 7 条（§1.4） |

---

## 四、最严重的 5 个问题（按影响排序）

### P1 · 通话页根本没有「说话」的入口（链在起点就断）

**现象**：打开「陪伴通话」，接通后只有一块卡片：状态 + 计时 + 她那句 + 三个按钮。想说话只能离开通话页去 DSH 聊天窗口；卡片却写着「她在听。你说话，她会接。」

**根因**：
1. `CallBar` 只实现了一个只读展示组件（`companion-ui.js:740-816`），从 2.0 重构起就没有 composer；
2. 通话页是 `main` 槽面板（`companion-ui.js:2261`），会顶掉会话视图，所以「在通话页里说话」这件事在产品上**无处发生**；
3. 唯一的入口「打开会话」跳的是她家会话（`companion-ui.js:272-278,2244`），而那条会话的消息被 `index.js:484` 直接丢弃；
4. 接通文案「接起来就能听到她」（`companion-ui.js:711`）也没有音频通道支撑（Web 端只有 demo 会播，`client.js:1085-1144`）。

**建议改法（不实现）**：
- 在 `CallBar` 下方加一个真 composer：`textarea` + Enter 发送 + Shift+Enter 换行 + 一个「按住说话」按钮（第一版可只做文本）；
- 发送走新的同源 op（例：`POST ?op=companion-turn`，body `{text, clientTurnId}`），由宿主**同时**做两件事：`noteUserMessage({text, at, sessionId, isReply:true})` + 立刻 `voice.speak({act:'reply', forced:true})`；
- 「打开会话」的语义二选一：要么改成打开**绑定会话**（能说话的那条），要么在通话页内联一个只读回显区，并把按钮降级为「看完整聊天记录」；
- 删掉两句不可兑现的文案（`:711`「能听到她」、`:787`「你说话，她会接」），改成能兑现的（「在这儿打字，她会回你」），或补上音频通道再谈「听到」。

---

### P2 · 「他说话了」不会触发任何一次生成（回复是屏幕拍子的副产品）

**现象**：说一句，她可能 5 秒内接（赶上了屏幕拍子），也可能半分钟、几分钟不理；不理的时候界面毫无变化，主人无法判断「她没听见」还是「她在做别的事」。

**根因**：
1. `noteUserMessage` 是一条**纯写盘**路径：`index.js:497-503 → runtime.js:548-555 → voice.noteUser → ledger.noteUser`，全链没有任何 `speak`/`submit`（`ledger.js:369-390`）；
2. `runVoice` 全仓库只有两个调用点：`submitVoice`（`session-bridge.js:682`，观察到来）和 `cadenceTick`（`:866`，节拍到点）；
3. 因此 `planAct` 的 `reply` 分支（`director.js:93-95`）只有在**恰好有拍子**时才被求值，且要求 `userAge ≤ 45s`；
4. 45 s 之后同样的拍子会走到 `react`/`continue`（`director.js:101-146`），她的输出就变成对屏幕的反应——语义上已不是「回应」，但主人看到的是同一张卡片、同一个气泡。

**建议改法（不实现）**：
- 增加一条**主人回合（owner turn）**通道：`noteUserMessage` 之后立即 `queueMicrotask` 触发一次 `runVoice({act:'reply', source:'owner'})`，并把「主人回合」标记成可打断当前 in-flight 的高优先级（见 P5 的 single-flight 设计）；
- 把「主人回合」与「拍子回合」在数据上分开：日志/状态里区分 `trigger:'owner'|'cadence'|'screen'`，便于以后做「他说话必须回」的 SLO；
- 45 s 窗口只保留给「拍子要不要接他的话」，「主人回合」不设窗口（或设 30 min 的会话内有效窗口）。

---

### P3 · 说话闸门与「回复」语义互相打架（现场配置下等于单向广播）

**现象**：说一句之后，最长 5 分钟她一句话都不说（线上 `minGapSec=300`）；等闸门开了，她已经不认为这是「接你的话」。

**根因**：
1. `min-gap` 位于 `canSpeak` 的最前面（`policy.js:497-499`），**先于**任何「这是 reply」的判断；而这个闸门在一次回合里被查两次——`submitVoice` 生成前（`session-bridge.js:670-680`）和 `runVoice` 拿到稿子后（`:753-764`），命中即 `voiceDropped++` + `lastSilent='min-gap'`；
2. 回复窗口是 45 s（`director.js:72`），闸门可能长达 300 s → 两者**结构性冲突**：能说话时已不该说；
3. ledger 侧的「他接了你的话」用另一个常量 90 s（`ledger.js:39`），三处时间尺度（15/45/90/300）没有统一口径；
4. 现场 `minGapSec` 被设置页写成 300（`companion-settings.json`），而宿主配置是 15（`cordis.patch.yml`）——用户很可能以为「说话间隔」控制的是「主动搭话的频率」，实际它会**连带静音所有回话**。

**建议改法（不实现）**：
- 在 `canSpeak` 里给「被主人直接触发的回合」开一条显式旁路：`source:'owner-reply'` 只受 `muted / approvalPending / fullscreen / meeting / quiet-hours` 约束，**不受** `min-gap / 预算 / ignored-streak / 话题冷却`；
- `minGapSec` 的语义收窄为「主动搭话间隔」，在设置页文案里写清「不影响你问话时她的回答」；
- 三个窗口常量统一进 `policy.config`（`replyWindowMs` 目前只在 voice 引擎里有默认值 45 s，ledger 另有 90 s），并在设置页给一处读数。

---

### P4 · 全过程零反馈（失败不可见，丢句无痕）

**现象**：她没回。界面：卡片照旧「她在听」、计时在走、上一个气泡还挂着。主人唯一的感受是「她不理我」。

**根因**：
1. 后端有完整的原因集合：`muted / quiet-hours / min-gap / voice-busy / dnd:* / budget:* / voice-silent / main-busy / cadence-no-observation`（`policy.js:474-525`、`session-bridge.js:662-666,732-782,842-891`）；
2. 但渲染它们的 `silentReasonText` 只在**陪伴设置页**用（`companion-ui.js:1202-1220` 被 `:1235,1310` 使用），通话页没有任何一处读 `lastSilent`；
3. `voice.inFlight` / `voice.dropped` 已进 `op=companion-state`（`routes.js:263` ← `session-bridge.js:1359-1367`），但网页端没有任何组件消费（grep 证实 `inFlight` 只出现在后端）；
4. 丢句是静默的：`voice-busy` 只写 `lastSilent`，不写日志、不推帧（`session-bridge.js:662-666`）。

**建议改法（不实现）**：
- 通话页加一行**状态条**（就在 `line` 下面）：
  - 生成中 → 「她在想…」（读 `voice.inFlight`，或 P5 新增的 `pendingOwnerTurn`）；
  - 被闸门挡住 → 「她现在说不了话：间隔没到（还剩 X 秒）」（读 `lastSilent.reason` + `policy.nextSpeakAt`，转成人话用现成的 `silentReasonText`）；
  - 生成失败 → 「她没接上，再说一次」，并把 `voice:llm:*` 归并成一句人话，不暴露原始错误；
- `lastSilent` 增加 `at` 的展示（现有字段已有，`ledger.js:392-398`），只在**本回合**（`at > 上次主人消息`）才显示，避免挂一串陈年原因；
- 前端加本地超时兜底：发起主人回合后若 20 s 没有 `settle`，自动落到「没接上」状态，允许重发。

---

### P5 · 状态与内容都不可信（串味 / 迟滞 / 旧台词 / 无音频）

**现象**（四件事同源，都是「状态没被正确绑定到一个具体回合」）：
1. 你在**别的会话**派活，她过一会儿接你的工作指令（线上 ledger 正在发生，§1.3）；
2. 她答的常常是 20–30 s 前的画面（`voice-busy` 丢掉了最新观察，而在飞的那句是旧观察生成的）；
3. 新开一次通话，卡片先显示**上一次通话**的那句台词；
4. 文案说「能听到她」，实际静音。

**根因**：
1. ledger 是**全局单例**（`voice/index.js:134-140`），而观察者没有会话白名单，只排除了陪伴会话和 subagent（`index.js:484-494`）；`lastUser.sessionId` 存了但**从不参与判断**（`ledger.js:380-386`）；
2. `submitVoice` 遇到 `voiceInFlight` 直接丢观察，不排队、不 supersede（`session-bridge.js:662-666`）；
3. `lastSpeech` 在 `session-bridge.js:149` 声明后**只被赋值、从不清空**（`:807-813`），`op=companion-state` 又不带 `since`（`companion-ui.js:1120`），于是旧台词永远可见；
4. Web 端没有为「她的实时台词」建音频通道（`client.js:1085-1144` 只服务 demo）。

**建议改法（不实现）**：
- ledger 的「他刚才说」加**会话归属**：`lastUser.sessionId` 与「当前通话绑定的会话 + 她家会话」比对，不匹配就只入 `recent` 不设 `lastUser`（或加 `scope:'conversation'|'owner'` 字段）；
- 把 `voiceKick` 改成 single-flight + supersede：新观察到达时把在飞那次的 `requestId` 标记为过期，生成回来直接丢，并用最新观察立刻重开一条（限制 1 次连环重开）；
- 通话开始（`call.state==='active'`）时清 `lastSpeech`，或让 CallBar 走带 `since` 的轮询（直接复用 `createCompanionPoll`，`client.js:244-346`），语义上「只显示这次通话里出现的句子」；
- 音频先做决策（见待决策 §6.7）：要么接 TTS 并把它挂到 `speech.settle` 上，要么把「听到」的文案全部去掉。

---

## 五、时序与并发：最坏要等多久

### 5.1 单条路径的耗时预算（全部取配置上限）

| 段 | 上限 | 证据 |
|---|---|---|
| 等下一拍 | 12 s | `screen-loop.js:96`（`intervalSec:12`）、`:184-192`（节拍模式不看骰子） |
| 抓帧 | 15 s | `screen-loop.js:101`（`timeoutMs` 默认 15000）、`:199` |
| 视觉模型 | 15 s | 同上 `:227-234`（`vision.timeoutMs:45000` 在配置里，但 loop 用 15 s race） |
| 她的 LLM 单次 | 15 s | `voice/index.js:196` + 配置 `timeoutMs:15000` |
| 坏稿重写 | +15 s | `voice/index.js:269-286`（`retryOnBadStyle:1` → 2 次尝试） |
| 等主回复停 | 20 s | `session-bridge.js:699-709`（`maxMs:20000`） |
| 发布 → 气泡 | 1 s | `client.js:155`（1 s 轮询）+ 20 s 新鲜度 |
| 发布 → 通话卡片 | 2 s | `companion-ui.js:1134`（2000 ms） |

**典型路径**（拍子恰好在你说完后 1–2 s 到，抓帧/视觉/生成都正常）：**5–15 s** 就能出气泡——线上 ledger 里 09:26:48.9 → 09:26:53.8 就是这种 4.9 s 的好运气。

**最坏路径（全部取上限）**：12 + 15 + 15 + 30 + 20 + 2 ≈ **94 s**。

### 5.2 加上闸门之后

- `minGapSec=15`（宿主配置）：再等最多 **15 s**，总额 ~**109 s**；而 `reply` 窗口只有 45 s，早过期 → 出来的是 `react`。
- `minGapSec=300`（**线上现役**）：最多 **300 s**；此时 `userAge` 是 5 分钟，`planAct` 走 `cadence → react`（`director.js:104-111`），**她说的一定不是对你的回应**。

### 5.3 「他说了但她没回，且没有任何提示」——会发生，且是常态

以下任一条件成立即触发，界面上**零提示**：

| 触发条件 | 代码位置 | 可见性 |
|---|---|---|
| `min-gap`（线上 300 s） | `policy.js:497-499` → `session-bridge.js:760-764` | 无 |
| `voice-busy`（12 s 拍子 > 30 s 生成，必丢） | `session-bridge.js:662-666` | 无 |
| `main-busy`（你正在看主智能体回答） | `session-bridge.js:745-750` | 无 |
| LLM 超时/坏稿两次 | `voice/index.js:276-306`（`llm:*` / `parse-failed` / `register:*`） | 无 |
| 模型自己选 `silent` | `voice/index.js:295-299` | 无 |
| 发布失败（去重 / 空稿 / 无 bus） | `reply-router.js:102-124` | 无 |
| `muted` / `quiet-hours` / `dnd:*` / `budget:*` | `policy.js:484-523` | 无 |

**结论**：在「主人说一句马上等回复」这个场景下，**最坏不是等多久的问题，而是「永远等不到且不知道」**。

### 5.4 一个补充风险（当前配置下未触发）

`ignoredUntil` 会在她连续开口 ≥2 次而主人没有回应时给她自我静音 5–10 分钟（`policy.js:277-281,494-495`，默认 `ignored2QuietMin:5 / ignored3QuietMin:10`）。通话里主人往往只是听着、不打字，正好满足「连续两次没被回应」。当前因为 `minGapSec>0` 进入了节拍模式，这段被 `!cadence.enabled` 旁路了（`:495`）——**一旦把说话间隔改回「关闭」，这条会立刻变成通话中的隐形静音源**。

---

## 六、上下文：`buildVoicePrompt` 里到底有什么

`voice/index.js:249-261` 组装 → `prompt.js:105-136` 拼接，顺序即优先级（越靠后越强）：

```
system  = IDENTITY + CALL_CARD（通话）/WATCH_CARD + OUTPUT_CONTRACT + 例子
          ↑ registers.js:145-152, 55-68
user    = [通话] 已经聊了 N 分钟（call.since）          prompt.js:122-125
        + digest（ledger.digest，≤600 字）               ledger.js:485-552
        + [此刻] 时间 · 来源 · 场景（置信度）· 强度 n/10   prompt.js:46-77
        + 画面 / 字幕 / 页面 / 前台 / 音乐 / 进度
        + [状态] 热情档（quiet/warm）                    prompt.js:80-83
        + [节拍] 到点必须开口（仅 cadence）              prompt.js:89
        + [这一轮] actInstruction(act)                   director.js:150-166
```

digest 具体包含（`ledger.js:485-552`）：

| 内容 | 是否原文 | 上限 | 行号 |
|---|---|---|---|
| `[现在] 视频通话中，已经 N 分钟` | — | `call.since` | `:490-494` |
| `主人刚才说：「…」（X 秒前）` | **原文** | 60 字 | `:504-508,520` |
| `你 X 秒前说：「…」（这是接他那句）` | 原文 | 60 字 | `:509-511` |
| `主人回你：「…」（他接了）` | **原文** | 60 字 | `:512` |
| `主人后来说：「…」（不是回你）` | **原文** | 60 字 | `:513-515` |
| 再往前你说的（最多 2 条） | 原文 | 40 字 | `:516-518` |
| 开着的话题（最多 2 条） | 摘要 | 24 字 | `:523-527` |
| 你们的梗（最多 3 条） | 摘要 | 20 字 | `:528-531` |
| 上次通话：X 前，聊了 N（7 天内） | — | — | `:532-538` |

**结论**：
- **原文保留** ✅ —— `noteUser` 存 200 字（`ledger.js:371`），digest 取 60 字（`:507`），带「（X 秒前）」的时间标记，也明确区分「他接了你」/「他后来说，不是回你」（`:512-515`）。这一点做得比预期好。
- **跨会话会断片** ⚠️ —— digest 只有最近 2 条主人话 + 3 条她的话（`ledger.js:496-497`）；超过 8 条 `recent` 的旧话直接滚出（`:28`）。所以「A 会话说话 → C 会话」能不能接上，取决于中间有没有别的会话写入；中间只要插进来 3 条别人的任务指令，你的话就没了。
- **会串味** ❌ —— 见 P5：任意会话的任务指令都会变成「主人刚才说」。

---

## 七、通话特有行为

| 项 | 结论 | 证据 |
|---|---|---|
| `call` 模式走 `CALL_CARD` | ✅ 生效。触发条件 `call.state==='active'`（不是 `ringing`） | `session-bridge.js:723`、`registers.js:55-68` |
| `call.since` 有没有用 | ✅ 用了两处：`[通话] 已经聊了 N 分钟`（prompt）+ `[现在] 视频通话中，已经 N 分钟`（digest） | `prompt.js:122-125`、`ledger.js:490-494` |
| 挂断后 `noteCall` 记多久 | `lastCall{at,durationMs}` 落盘；digest 里呈现 **7 天**（`retentionDays`），超过 7 天不再显示但字段仍在（`prune` 不清 `lastCall`） | `index.js:677-680`、`ledger.js:400-406,532-538,32` |
| 通话中还会不会因屏幕节拍插话 | **会**。screen-loop 与 `submitVoice` 都不看 call 状态，只有 `runVoice` 换了 `mode`；因此「她吐槽屏幕」照旧发生，只是语气变成通话语气 | `screen-loop.js:175-277`、`session-bridge.js:655-684,721-731` |
| 会不会打断对话 | 会。两条打断源：①屏幕拍子 12 s 一次；②`voice-busy` 丢最新观察 → 她说的是旧画面 | 同上 + `session-bridge.js:662-666` |
| 绑定会话的 call 人格 | ❌ 关闭（`companion.voice.call.enabled:false`） | `call-voice.js:97`、配置文件 |
| 通话结束后的语气回退 | ✅ 收到 `ended` 帧 → `setVoiceMode('watch')` + `noteCall` | `index.js:676-680` |

---

## 八、理想通话交互的最小方案（只给设计，不实现）

目标：**主人在通话页里说一句话，5 秒内看见「她在想」，15 秒内看见/听到她的回应；任何失败都有话说。** 不做 ASR、不做真音频也能达成 80% 体验。

### 8.1 界面（只加三样东西，都在 `CallBar` 内）

```
┌────────────────────────────────────────┐
│ ● 通话中            02:13  大肥鱼·<标题>│
│ ┌────────────────────────────────────┐ │
│ │ 她的上一句（= 现有 line 字段）        │ │  ← 保留
│ └────────────────────────────────────┘ │
│ 她在想…（三点动画 / 或「间隔没到，还剩 42s」）│  ← 新增：状态条
│ ┌────────────────────────────────────┐ │
│ │ 说点什么…                     [↑] │ │  ← 新增：composer（textarea）
│ └────────────────────────────────────┘ │
│ [按住说话]        [挂断]   [打开会话]     │  ← 「按住说话」可选（第二期）
└────────────────────────────────────────┘
```

- **输入框**：单行自增高 textarea；Enter 发送、Shift+Enter 换行；空串不发送；发送后立即本地回显「你说：…」（乐观渲染，不等服务端）。
- **按住说话**（可选）：`mousedown` 开始录音、`mouseup` 停止 → 走宿主 STT（若宿主没有 STT，则**先不做**，别放一个假按钮）。
- **状态条**：三种态（在想 / 说不了 / 没接上），对应下面的事件。

### 8.2 需要的事件（新增最小集合）

| 事件 | 方向 | 载荷 | 用途 |
|---|---|---|---|
| `companion-turn`（新 op，POST） | 前端 → 宿主 | `{text, clientTurnId}` | 主人回合入口；宿主做 noteUser + 强制 reply |
| `turn/phase`（新 bus 帧） | 宿主 → 前端 | `{clientTurnId, phase:'thinking'\|'speaking'\|'silent'\|'failed', reason?, at}` | 驱动状态条；`reason` 直接复用 `silentReasonText` 的词汇表 |
| `speech.settle`（已有） | 宿主 → 前端 | `{id, text, at, beats}` | 气泡 + 卡片 `line`；用 `clientTurnId` 关联 |
| `op=companion-state&since=N`（已有，改用法） | 前端 → 宿主 | 带 `since` | 把 CallBar 从「读 lastSpeech」改成「读 feed」，顺带解决旧台词 |

**服务端一次主人回合的最小实现路径**（伪流程，不落地）：

```
onCompanionTurn(text, clientTurnId):
  noteUserMessage({ text, at: now, sessionId: call.sessionId, isReply: true })
  emit turn/phase { clientTurnId, phase:'thinking' }
  if inFlight: mark superseded(inFlight.requestId)   // 不丢，supersede
  r = await voice.speak({ act:'reply', source:'owner',
                          observation: latestObservation, mode:'call',
                          call:{active:true, since:call.startedAt} })
  emit turn/phase { phase: r.ok && !r.silent ? 'speaking' : (r.ok ? 'silent':'failed'),
                    reason: r.reason }
```

要点：
1. **`act` 覆写**：`voice.speak` 已支持传 `act` 跳过导演（`voice/index.js:235-237`），可以直接传 `'reply'`，不改 `director.js`；
2. **闸门旁路**见 P3：`canSpeak` 需要一个 `source:'owner-reply'` 分支，只保留 `muted/approval/fullscreen/meeting/quiet-hours`；
3. **不能只改前端**：当前 `noteUserMessage` 与 `speak` 在 `session-bridge` 里是两个互不相干的方法（`:895`、`:711`），必须在 bridge 里补一个把两者串起来的方法。

### 8.3 防抖（三层，缺一不可）

| 层 | 规则 | 解决什么 |
|---|---|---|
| 客户端 | 300 ms 合并连击；同文本 3 s 内去重；发送中禁用发送键但**允许排队 1 条**（新的覆盖旧的） | 手抖/连按 Enter 发 5 次 |
| 服务端 single-flight | 同一 `callId` 同时只允许 1 个主人回合在飞；新回合把旧的标 `superseded`，旧结果**丢弃且不写 ledger** | 12 s 拍子 vs 30 s 生成造成的错位（P5-2） |
| 频率上限 | 主人回合之间最小 1.5 s；每 10 s 最多 6 次 | 刷屏打爆模型与预算 |

### 8.4 「她正在想」怎么显示

- **数据源优先级**：`turn/phase.thinking`（最准，带 clientTurnId） > `voice.inFlight`（已有，全局布尔，`session-bridge.js:1365`） > 本地乐观计时；
- **呈现**：状态条换成三点脉动 + 「她在想…」；同时把鱼的表演上下文切到 `thinking`（`client.js:1645` 已有 `setPerformanceContext('thinking')` 的先例，可直接复用）；
- **上限**：本地 20 s（= 15 s 模型 + 5 s 余量）。到点没有 `settle` 就落「没接上，再说一次」，并给一个重发按钮（把刚才那句的 `clientTurnId` 带上重试）；
- **不要**用「她正在输入」这种打字隐喻——通话页的隐喻应该是「对面有呼吸声/停顿」，三点足够。

### 8.5 顺带要砍掉的三处

1. 进页自动拨号（`companion-ui.js:871-878`）→ 改成显式「打给她」；否则每次点开面板就多一条 ≤5 s 的垃圾通话记录（§1.4）；
2. `CallBar` 里不带 `since` 的 2 s 轮询（`:1112-1139`）→ 换成已有的 `createCompanionPoll`（1 s、带 since、endpoint 相同）；
3. 「接起来就能听到她」（`:711`）/「你说话，她会接」（`:787`）→ 在音频通道就绪前删掉。

---

## 九、待决策项清单（需要主人拍板，实现前必须定）

| # | 决策 | 选项 | 我的建议 |
|---|---|---|---|
| 1 | 通话页要不要自己的输入框 | A 加 composer（通话页内闭环） / B 不加，把入口改成「打开绑定会话」并删掉假文案 | **A**：通话页是沉浸场景，跳出去打字等于打断 |
| 2 | 语音输入做不做、怎么做 | A 不做（只有文本） / B 浏览器 Web Speech API / C 录音上传宿主 STT | **A → C 二期**：先闭环文本，B 在 DSH 的 https 域下可用性不确定 |
| 3 | 主人问话是否绕过 `min-gap` | A 绕过（只留硬静音） / B 不绕过 | **A**：否则「间隔」这个词会吃掉整个通话 |
| 4 | 她家会话（`live2d-companion-*`）里打字算什么 | A 继续完全忽略（现状） / B 也算主人说话并触发回复 / C 只聊天不进 ledger | **B**：家会话是产品里最自然的「找她」入口 |
| 5 | 通话中要不要暂停屏幕节拍 | A 暂停（她只听你说） / B 保留（她可以聊屏幕） / C 降频 | **C**：降频到 60 s 且强度阈值抬高，保留「陪你看」的味道但不抢话 |
| 6 | 线上 `minGapSec=300` 是刻意还是误设 | A 刻意（想让她少说） / B 误设/误改 | 需确认。**建议立刻回 15，并把「说话间隔」在设置页的文案改成「主动搭话间隔（不影响回你话）」** |
| 7 | 要不要 TTS（「听到她」） | A 接语音合成，挂到 `speech.settle` / B 明确不做，全站改文案为文字 | **A 二期 / 先 B**：音频链路是另一个量级的工程（`voice/player.js` 已有播放器，缺合成与排队） |
| 8 | ledger 的作用域 | A 全局一份（现状，会串味） / B 按会话隔离 / C 全局但只让「绑定会话 + 家会话」写 `lastUser` | **C**：成本最低、直接把 P5-1 掐掉 |
| 9 | 通话结束后她的说话节奏 | A 立刻回到 watch 节拍 / B 冷却 60 s 不主动开口 | **B**：刚挂断就吐槽屏幕，很出戏（现在就是这样） |

---

## 附录 A · 关键常量（口径不一，建议统一）

| 常量 | 值 | 位置 | 用途 |
|---|---|---|---|
| `replyWindowMs`（导演） | 45 000 | `voice/director.js:72` | 判 `act:'reply'` |
| `replyWindowMs`（ledger） | 90 000 | `voice/ledger.js:39` | 判 `repliedToHer` |
| `duplicateWindowMs` | 30 000 | `voice/ledger.js:37` | 同一句不许重说 |
| `maxRecent` | 8 | `voice/ledger.js:29` | digest 的原料池 |
| `maxDigestChars` | 600 | `voice/ledger.js:33` | digest 截断 |
| `retentionDays` | 7 | `voice/ledger.js:32` | 历史/上次通话可见期 |
| `VOICE_DEFAULTS.timeoutMs` | 6 000 | `voice/index.js:29` | 线上覆盖为 15 000 |
| `voice.timeoutMs`（线上） | 15 000 | `cordis.patch.yml` | 单次模型调用 |
| `CADENCE_TICK_MS` | 1 000 | `runtime.js:33` | 节拍心跳 |
| `screen.intervalSec`（线上） | 12 | `cordis.patch.yml` | 屏幕拍子周期 |
| `minGapSec`（线上生效） | 300 | `companion-settings.json` | 硬闸门 |
| `minGapSec`（宿主配置） | 15 | `cordis.patch.yml` | 被上者覆盖 |
| `waitForIdle.maxMs` | 20 000 | `session-bridge.js:699` | 等主回复 |
| `CALL_TIMEOUT_MS` | 12 000 | `companion-ui.js:64` | 客户端「没接通」判定 |
| `CALL_RING_TIMEOUT_MS` | 20 000 | `bridge/call-service.js:25` | 无人接听自动 missed |
| `CALL_AUTO_IDLE_MS` | 60 000 | `bridge/call-service.js:27` | ended → idle |
| `COMPANION_POLL_INTERVAL_MS` | 1 000 | `src/client.js:155` | 舞台气泡 |
| `useCompanionSnapshot` | **2 000** | `companion-ui.js:1134` | 通话卡片 |
| `SESSION_STATUS_INTERVAL_MS` | 1 000 | `session-status.js:21` | 通话状态/计时 |

## 附录 B · 复现/核对方式（只读）

1. 入口：打开 DSH 侧边栏「陪伴通话」→ 接通后数一下页面上有几个可点元素（应为 2–3 个，无输入）。
2. 消息入账：在「大肥鱼·陪伴」里发一句 → 看 `state/live2d-fatfish/web/dialogue-ledger.json` 的 `counters.userMessages` **是否 +1**（预期：不变）。
3. 在任意普通会话发一句 → 同上（预期：+1，且 `lastUser.sessionId` 是那条会话）。
4. 无回复现场：把 `companion-settings.json` 的 `minGapSec` 设成 300，说一句后立刻看 `lastSilent.reason`（预期 `min-gap`），而通话页无任何变化。
5. 旧台词：挂断后等 10 分钟再进通话页（不发任何消息）→ 卡片 `line` 仍是上次那句（`lastSpeech` 不复位）。

> 注：`op=companion-state` 走 DSH 登录态，直接 `Invoke-WebRequest` 会 401；上述 2–5 用落盘文件即可核对，不需要登录。
