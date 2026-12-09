# 模块化拆分 · 只读复核报告（可直接当工单用）

- **复核对象**：`handoff-20261208/plugin`（v0.7.3，工作树 `E:\root\projects\live2d-fatfish\.agents\worktrees\dsh-0f6a57f6-e467`）
- **被复核文档**：`docs/2026-12-08-modularity-audit.md` §4.2 Step 0–6、§5
- **方法**：只读静态审计 + 一次全量测试基线 + 三个可复现脚本（附录 A）。**未改任何源码/测试，未 commit，未触碰 127.0.0.1:3082 / tailnet:8446。**
- **快照时间**：2026-12-09 13:15–13:35 (+08:00)

---

## 0. 一句话结论

**§4.2 的方向（先解锁测试锁 → 先搬纯函数 → 门面 re-export）是对的，可以照着做；但"36 个 op""全绿验收""no-v2:57 会挡住 v3 内部分层"这三条前提都是错的，照抄会得到错误判据。**

- 能撑住这次拆分的最硬事实没有变：**108 个生产 `.js` / 44,469 行手写源码 / 175 条 import 边 / 0 环 / 0 悬挂 import**（附录 A.2 实测）。
- 但**基线不是全绿**：`node scripts/test-all.mjs` = **61/68 通过**，7 个文件 16 个断言点在 Windows 上必红（POSIX 0600 与 path.join 断言）。任何"全绿"验收条件都必须改写成"**失败集合不扩大**"。
- **op 不是 36 个**：POST **18** / GET **21** / 去重并集 **35**（`op ===` 分支 39 条，4 个 op 同时有 GET+POST）。桌面路径表**恰好 30 条**（29 exact + 1 prefix），与 `DESKTOP_PATHS` 30 个 key 一一对应、无遗漏。
- **Step 0 是硬前置，且规模比原审计写的大**：15 个测试文件在读源码当文本夹具（原审计说 13），**247 条断言直接吃源码字符串**（行级口径），其中 `companion-ui.test.mjs` **148/357**。这 148 条里有 3 条是**表化路由**（Step 3）会直接打红的，不只是拆文件会红。

---

## 1. 复核基线与对原审计的 8 处更正

| # | 原审计说法 | 实测 | 影响 |
|---|---|---|---|
| 1 | "routes.js = 36 个 op" | **POST 18 + GET 21 = 分支 39，去重并集 35** | Step 3 的"op 集合对比"必须以 18/21/35 为基线；写 36 会永远对不上 |
| 2 | "Step 0/2/3/4/5/6 验收：全绿" | **基线 61/68，7 个文件 16 个断言点必红** | 验收判据改为"失败测试名集合 ⊆ 基线集合"，见 §E.0 |
| 3 | "`no-v2.test.mjs:57` 会挡住 `motion/v3/{pose,expr}` 再分层" | **不会**。该断言只读 `src/motion/` **一级子目录**，v3 内部加多少层都不受影响 | Step 0.3 这条改动**没有必要做**，别动它（动了等于白放宽守卫） |
| 4 | "`no-v2.test.mjs:82` 的 import 校验是好测试，重构时的朋友" | **只有半个朋友**：它扫 `src/**/*.js` 与 `test/**/*.js`，**不扫根目录 `routes.js` / `index.js` / `client.js`，也不扫 `test/*.mjs`** | 拆分主战场 `routes.js` 的门面写错，它**抓不到**；Step 0 必须扩扫（见 §D.2） |
| 5 | Step 1 删死代码只提测试 | 还会打爆 **`scripts/pack-bundle.mjs` 的 `REQUIRED` 清单**（第 64/67/68/69/70/72/73 行硬列了 7 个将删文件） | Step 1 必须同时改 `pack-bundle.mjs`，否则打包验证脚本自炸 |
| 6 | "13 个测试文件用源码文本做夹具" | **15 个**（新增 `companion-cadence.test.mjs`；另 `port-data.test.mjs` 读的是生成物，性质不同） | Step 0 清单按 15 个做，见 §A |
| 7 | `companion-ui.js` 面板群 1671–2152 / 槽位 2153–2222 | 现为 **1724–2187 / 2188–2269**（文件从 2222 长到 2269，设置页尾部多了 `badgeGlyph`） | Step 4 的行号区间以本报告为准 |
| 8 | §5 "不该拆"名单 | 结论**成立**，但补一条：`src/session-status.js`（449 行）被 `companion-ui.test.mjs` 以 `SESSION_SRC` 锁 3 条断言，也不该拆 | 见 §2.3 |

**规模复核（手写源码，排除 `src/content-data.js` / `src/motion/v3/vts-data.js` 两个生成物）**

| 指标 | 值 |
|---|---:|
| 生产 `.js` 文件数 | 108 |
| 手写行数 | 44,469 |
| 测试文件（`.test.mjs`） | 68（另有 `smoke-desktop-stage.mjs` 不计入 `test-all`） |
| 测试行数 | 24,628 |
| import 边 / 环 / 悬挂 | 175 / **0** / **0** |
| fan-in 最高 | `contract.js` 12（无上帝模块） |
| > 2000 行 | 4（routes 3182 / desktop-stage 2993 / companion-ui 2269 / client 2018） |
| ≥ 500 行 | 28 |

---

## 2. 必做项 ②：routes.js 的 op / 路径表，与 3 个前 4 名文件的职责段

### 2.1 Web op 名单（`routes.js` `createModelRoute` 内 `handle()`，实测）

**POST（18）** — 分支区间 `routes.js:1312–1342`

```
plan memory voice companion-mute companion-scene companion-toggle companion-input
companion-settings companion-say companion-observe session-bind session-select call
pair-approve device-revoke screen-toggle companion-activity screen-ocr
```

**GET（21）** — 分支区间 `routes.js:1343–1400`，默认 op 为 `model3`（`routes.js:1344`）

```
companion-state companion-settings presence session session-candidates session-status
call call-records ext-token pair-pending screen-state memory memory-brief voice
voice-manifest voice-info settings info core model3 file
```

**同时有两种方法的 4 个**：`call` `companion-settings` `memory` `voice`。**并集 35。**

> ⚠️ 表化时两处**契约不能变**（已被测试钉死）：
> - **未知 POST op → 405 `'method not allowed'`**（不是 404）。证据：`test/planner.test.mjs:403-404`（`op=other`）、`test/companion-settings-routes.test.mjs:127-133`（`op=companion-gap`）。
> - **GET 未知 op**：`modelDir` 为空 → 503 JSON `{error:'modelDir not configured'}`；有 modelDir → 404 `'unknown op'`（`routes.js:1363` / `1397`）。

### 2.2 桌面路径表（`routes.js:1463–1506` 定义 → `3078–3114` 路由表）

**`DESKTOP_PATHS` 30 个 key；`routes` 数组 30 条（29 exact + 1 prefix=`model`），双向覆盖率 100%（无"定义了没挂"、无"挂了没定义"）。**

顺序（= `matchRoute` 的匹配优先级，**不可重排**）：
`stage app core model(prefix) stream auth interaction info status screenFrame companionState companionSay companionObserve companionScreen companionActivity companionMute companionScene companionToggle companionMusic companionDnd session sessionStatus sessionCandidates sessionBind sessionSelect call callRecords video pairOffer pairStatus`

**冻结返回契约**（8 个测试文件用 `matchRoute(built.routes, pathname)` 自建 HTTP 服务，见 `test/desktop-routes.test.mjs:96-101`）：

```js
{ routes: [{ kind:'exact'|'prefix', path, handler(req,res) }], settings, auth, paths, tokenSource,
  modelRoot, corePath, info, status, companion, get streamClients(), get lastStreamAt() }
```

对照 `createModelRoute` 的返回契约（**11 个测试文件直接 `route.handle(new Request(...))`，共 74 处调用**：host-services 18 / companion-say 9 / companion-routes 8 / p2-routes 9 / pair-routes 5 / planner 5 / companion-activity 3 / companion-settings-routes 6 / screen-routes 4 / extension-video 2 / voice-humanlike 1，另加 `bare.*`/`built.*` 变体）：

```js
{ route, handle, modelDir, corePath }      // routes.js:1403，一字不能动
// registerModelRoute 另外挂 built.deps = deps（companion-settings-routes.test.mjs:140 断言）
```

### 2.3 三个巨型文件的职责段（当前行号）

**`src/companion-ui.js`（2269 行，7 类职责、**63 个导出符号** = 62 个具名 + 1 个 `export { CALL_STAGE_CSS }` 转出）**

| 段 | 行区间 | 关键符号 | 依赖 |
|---|---|---|---|
| 头 / `el()` | 1–34 | `React` 惰性 require、`el` | react（可选） |
| 设计令牌 | 35–144 | `TOKENS`(39) `CALL_GLITCH_MS`(52) `CALL_REVEAL_MS`(53) `MOTION`(56) `CALL_FLOOR_*`(61-62) `CALL_IRIS_MS`(63) `MUTED/BTN/PANEL/PILL/CHIP/CARD/ROW/NUMS`(68-143) | 无 |
| 图标 | 145–239 | `ICONS`(153) `renderIcon`(178) `VideoCallIcon`(201) `SettingsIcon`(207) `WHALE_GLYPH`(213) `WhaleMark`(218) | React |
| 纯函数 A | 240–523 | `badgeFor`(245) … `passionTierFor`(518)（约 30 个） | **零 DOM / 零 React** |
| 样式注入 | 524–575 | `styleSheet`(530) `COMPANION_CSS`(565) `ensureStyles`(567) | DOM |
| hooks | 576–630 | `useCompanionStatus`(580) `useCompanionStyles`(591) `useReducedMotion`(597) `useCallClock`(619) | React |
| 通话页小组件 | 631–835 | `StageBackdrop`(635) `CALL_CARD`(648) `ConnectingStage`(666) `CallBar`(740) `EmptyCallState`(818) | 上列 |
| 通话页 | 836–1040 | `CallPanelPage`(848) | 上列 |
| 设置页 | 1041–1723 | `SETTINGS_SECTION_IDS`(1046) `Section`(1056) `LabelRow`(1068) `Switch`(1076) `useCompanionSnapshot`(1112) `postCompanion`(1141) `useCompanionSettings`(1164) `silentReasonText`(1202) `SpeechSection`(1222) `quietHoursHint`(1422) `SessionSection`(1427) `ModelSection`(1519) `RecordsSection`(1624) `CompanionSettingsPage`(1658) | 上列 |
| 面板群 | 1724–2187 | `badgeGlyph`(1728) `CompanionBadge`(1733) `CompanionMenuCall`(1755) `CallPanelIcon`(1789) `CompanionSettingsIcon`(1838) `ExtensionTokenRow`(1857) `screenToggleLabel/Hint`(1895/1900) `ScreenToggleRow`(1911) `ignoredMinutesLeft`(1941) `quietLine`(1948) `dndStaleLabel`(1958) `WakeCompanionRow`(1975) `pairingCountdown`(2019) `pendingPairRows`(2027) `pairedDeviceRows`(2044) `PairingPanel`(2068) | 上列 |
| 槽位注册 | 2188–2269 | `registerCompanionSlots`(2200) | `ctx.slots` |

> **非导出内部量有 21 个**（`el/showBubble` 之外的 `StageBackdrop/ConnectingStage/CallBar/EmptyCallState/Section/LabelRow/Switch/SpeechSection/SessionSection/ModelSection/RecordsSection/badgeGlyph/pairRequest/quietHoursHint/useCompanionSnapshot/useCompanionSettings/postCompanion/useCompanionStatus/useCompanionStyles/useCompanion`）。拆文件后它们必须从新模块 `export`，但**不要再从 `companion-ui.js` 转出**——否则 namespace 断言（`companion-ui.test.mjs:393-395/418-420/463/577-578`，9 条 `X in COMPANION_UI === false`）与"公开面零变化"会被打破。

**`src/desktop-stage.js`（2993 行）**

| 段 | 行区间 | 内容 |
|---|---|---|
| 头 / import | 1–64 | `./perf.js` `./call-fx.js` 与 15 个 URL/常量 |
| 纯函数与常量（**已 export，Step 2/5 的搬运源**） | 67–974 | `DESKTOP_*`(67-73) `resolveOfflineConfig`(82) `OFFLINE_INFO`(102) `rewriteAssetUrl`(134) `patchAssetNetwork`(164) `loadCubismCore`(195) `nextDesktopLiveState`(225) `clampDesktopScale`(255) `applyFpsPayloadToHandle`(270) `desktopFpsCap`(305) `fpsTierLabel`(330) `nextDesktopScale`(341) `callFromStatusPayload`(355) `createRefitBudget`(379) `desktopFitSize`(405) `COMPACT_*`(418-420) `parseCompactEvent`(426) `compactPlan`(442) `createCompactApplier`(468) `bytesToBase64`(517) `maskPayloadFrom`(537) `screenFrameBody`(582) `musicBody`(614) `dndBody`(640) `createCompanionBridge`(669) `dispatchSyntheticPointerMove`(931) |
| **`bootDesktop` 单闭包** | **975–2993** | 32 个 `let`（984/995/1134/1137/1287-1289/1485-1493/1561/1617-1622/1716-1717/1823/1837-1838/1900/2053/2173/2286/2348-2349/2415）、约 110 个内层函数 |
| 自动启动 | 2974–2993 | `__FATFISH_DESKTOP_BOOTED__` 守卫 + DOMContentLoaded |

`bootDesktop` 子系统切分（Step 5 用）：

| 子系统 | 行区间 | 代表内层函数 |
|---|---|---|
| 序言 + handle 字面量 | 975–1133 | `handle`(997) `snapshot`(1058) |
| 状态 / 错误层 | 1134–1196 | `setStatus`(1139) `showError`(1155) `clearError`(1175) |
| Tauri 桥 | 1197–1291 | `detectBridge`(1197) `safeInvoke`(1230) `retryBridge`(1245) |
| 鉴权 / 重连 | 1287–1410 | `postAuth`(1292) `requireRebind`(1306) `reauthenticate`(1325) `authenticateFromHash`(1365) |
| info | 1411–1518 | `loadInfo`(1411) |
| store / 实时文本 | 1519–1623 | `useSessions`(1519) `setLive`(1536) `exposeLastText`(1552) `loadStageModule`(1569，**内 `import('./client.js')`**) |
| 缩放 / fit | 1617–1723 | `applyFit`(1640) `scheduleFit`(1660) `onWheel`(1668) `startFitObservers`(1682) |
| 遮罩 | 1716–1824 | `readRendererMask`(1724) `maskTick`(1782) `startMaskLoop`(1807) |
| 光标 / hover | 1823–1901 | `syntheticPointerMove`(1825) `syncHoverFromCursor`(1840) `startCursorBridge`(1875) |
| 交互上报 | 1902–1935 | `postInteraction`(1911) |
| DOM 监视 / 面板 / 紧凑 | 1936–2054 | `watchStageDom`(1936) `syncPanelFromShell`(1968) `startCompactBridge`(1998) `startPanelBridge`(2038) |
| FPS | 2055–2193 | `syncFps`(2094) `clearLegacyManualFps`(2111) `applyFpsPayload`(2130) `startFpsOverride`(2158) |
| 暂停 | 2194–2292 | `syncStagePause`(2194) `startWindowPauseLoop`(2281) |
| 通话 | 2293–2416 | `autoShowForCall`(2293) `mirrorCallDataset`(2326) `pollCallState`(2385) |
| SSE 总线 | 2417–2617 | `startBus`(2417) |
| companion 桥 | 2618–2657 | `startCompanionBridge`(2618) `waitForStageReady`(2643) |
| 挂载 | 2658–2723 | `mount`(2658) |
| 离线 | 2724–2859 | `ensureOfflinePill`(2727) `showOfflineModelMissing`(2768) `bootOffline`(2786) |
| **启动顺序（顺序断言靠它，必须留在入口）** | **2861–2972** | `2866 if (offlineMode) { 2867 await bootOffline()` / `2873 const authed = await authenticateFromHash()` / `2924 await startFpsOverride()` / `2926 await startCompactBridge()` / `2927 await mount()` |

**`src/client.js` 的 `Stage`（2018 行文件 / Stage 593–1939 = 1,347 行）**

hook 存量实测：`useRef` **46** / `useState` **23** / `useEffect` **19** / `useCallback` **12** / `useMemo` **6**（106 个 hook，与原审计一致）。

| 段 | 行区间 | 内容 |
|---|---|---|
| props + store 订阅 | 593–656 | `activeSession`/`liveText`/`toolActivity`、`createCompanionPoll`(616-622)、`projection`(649-655) |
| refs + state 声明 | 658–691 | 15 个 ref + 14 个 `useState` |
| 气泡生命周期 | 693–716 | `showBubble`(694) `hideBubbleAfter`(708) |
| refs 第二批 + 派生 memo | 717–800 | `layout`(754) `perfMode`(739) `smallMode`(749) `interactionRef`(778) `bridgeRef`(788) |
| 提示 / 交互行回调 | 801–885 | `showEmoji`(801) `showNotice`(823) `showInteractionLine`(837) |
| 事件 applier | 886–988 | `applyInteractionEvents`(853) `applyBehaviorEvents`(891) `applyBridgeEvents`(952) `drainEventBridge`(985) |
| companion 接线 effect | 989–1076 | 5 个 effect（poll 启停 / pin / typing DND / 新语音 / 主线接管） |
| 语音 demo + 遮罩 | 1077–1155 | `playVoiceDemo`(1083) `getMask`(1155) |
| stage.js hooks | 1156–1235 | `useStageTransform`(1161) `useGaze`(1173) `useBubbleAnchor`(1174) `useTapInteraction`(1179) `useHeadStroke`(1199) `onHoverZone`(1231) |
| behavior tick | 1236–1292 | effect(1242) + 清理(1285) |
| 调试面 | 1293–1351 | `window.__FATFISH_DEBUG__`(1294) |
| 渲染器生命周期 | 1352–1411 | effect(1353) |
| rAF 循环 | 1412–1521 | effect(1422) |
| 暂停 / fps | 1522–1545 | effect(1525) effect(1540) |
| live text → plan → player | 1546–1600 | effect(1547) |
| tool / call 桥 + 表演上下文 | 1601–1680 | effect(1604)(1615)(1632)(1657) |
| 会话切换 | 1681–1711 | effect(1682) |
| LLM director | 1712–1760 | effect(1715) |
| 渲染 / JSX | 1761–1939 | `React.createElement` 主体(1786-1937) |

---

## 3. 必做项 ①：所有"读生产源码当文本夹具"的测试

**口径**（附录 A.3 可复现）：夹具 = `readFileSync` 读 `.js`；源断言 = 断言 token 所在行出现夹具变量、或其 `slice/indexOf` 派生变量、或 `hookSource()` 这类切片助手。**行级口径**（一行多个断言只算该行实际 token 数）。

### 3.1 清单（15 个文件，1,566 条断言中 **247 条吃源码文本**）

| # | 测试文件 | 行数 | 夹具变量（行号） | 源断言/总断言 | `indexOf/slice` 按声明序 | 锁定的源文件 |
|---:|---|---:|---|---:|---:|---|
| 1 | `companion-ui.test.mjs` | 697 | `UI_SRC`(68) `CLIENT_SRC`(69) `ROUTES_SRC`(70) `SESSION_SRC`(71)；派生 `CALL_PAGE_SRC`(74) `SETTINGS_PAGE_SRC`(78) `whaleMark`(156) `panelIcon`(173) `settingsIcon`(183) `bar`(408) `modelSection`(535) | **148 / 357** | **7 处**（74/78/156/173/183/408/535），全部 `indexOf` 定位函数名 | companion-ui / client / routes / session-status |
| 2 | `stage-hooks.test.mjs` | 338 | `STAGE_SRC`(37) `CLIENT_SRC`(38) `RENDERER_SRC`(39)；`hookSource()`(242) 内部 `STAGE_SRC.indexOf('export function X')`+slice | 15 直接 + 14 经 `hookSource` = **29 / 85** | **8 处**（243/245/246/247 助手内；299 `CLIENT_SRC.match(/function Stage\(…\)\s*\{/)`） | stage / client / renderer |
| 3 | `desktop-offline.test.mjs` | 258 | `STAGE_SRC`(29)；派生 `offlineAt`(244) `authAt`(245) | 11 / 54 | **1 组顺序断言**（246：`offlineAt < authAt`） | desktop-stage |
| 4 | `fps-tier.test.mjs` | 205 | `STAGE_SRC`(42)；派生 `listenAt`(197) `mountAt`(198) | 12 / 76 | **1 组顺序断言**（200） | desktop-stage |
| 5 | `desktop-compact.test.mjs` | 144 | `STAGE_SRC`(26)；派生 `listenAt`(132) `mountAt`(133) | 10 / 43 | **1 组顺序断言**（134） | desktop-stage |
| 6 | `companion-client.test.mjs` | 286 | `CLIENT_SRC`(38) `PANELS_SRC`(39) | 15 / 84 | 0（含 **3 条反向断言** 230/231/236） | client / panels |
| 7 | `session-status-poll.test.mjs` | 420 | `CLIENT_SRC`(29) | 5 / 100 | 0 | client |
| 8 | `companion-status.test.mjs` | 116 | `INDEX_SRC`(22) | 3 / 32 | 0 | index.js |
| 9 | `companion-policy.test.mjs` | 523 | `runtime`(219，**测试内局部**读 `src/companion/runtime.js`) | 1 / 157 | 0 | companion/runtime |
| 10 | `screen-state.test.mjs` | 192 | `runtime`(188，同上) | 2 / 39 | 0 | companion/runtime |
| 11 | `companion-cadence.test.mjs` | 788 | `source`(781，同上) | 5 / 135 | 0 | companion/runtime |
| 12 | `mask-readback.test.mjs` | 32 | `src`(15)；派生 `start`(16) `end`(17) `body`(18) `renderAt`(28) `drawAt`(29) | **5 / 5** | **2 处**（16/17 + 28/29） | renderer |
| 13 | `no-v2.test.mjs` | 98 | `text`(66，读 renderer.js) | 1 / 9 | 0 | renderer（另：`readdirSync(MOTION)` 目录断言） |
| 14 | `voice.test.mjs` | 731 | `source`(588，读 `voice/service.js`) | 2 / 220 | 0 | voice/service |
| 15 | `port-data.test.mjs` | 452 | `raw`(400) `first/second`(432/434/445/447) | 15 / 170 | 0 | **生成物** content-data.js / vts-data.js（幂等哈希），与布局无关 |

> 合计 **247 条**。**与拆分布局强相关的是 1–13 号、230 条**（247 − 14 号 2 条 − 15 号 15 条）；14/15 号锁的是"provider 顺序"与"生成物幂等"，拆分不会碰，只需在 Step 0 顺带改口径。

### 3.2 `companion-ui.test.mjs` 的 148 条按"迁移方式"分类（最重的一块）

148 条的构成（逐变量，可复算）：`UI_SRC` **90** + `CLIENT_SRC` 15 + `CALL_PAGE_SRC` 12 + `whaleMark` 8 + `panelIcon` 5 + `modelSection` 5 + `ROUTES_SRC` 4 + `SESSION_SRC` 3 + `settingsIcon` 2 + `bar` 2 + `SETTINGS_PAGE_SRC` 2 **= 148**。
其中 **126 条指向 `companion-ui.js` 本体或其切片**（Step 4 的靶子），另 **22 条指向 `client.js`/`routes.js`/`session-status.js`**（归 Step 3/6 的树夹具处理，见 §3.3）。

被 Step 4 影响的 126 条：

| 迁移方式 | 条数 | 代表行 | 说明 |
|---|---:|---|---|
| **A. 目录树夹具即可**（只做"字符串存在性/唯一计数"） | **122** | 143/160-167/177-181/187-188/190-191/268-269/328-334/355/372-376/385-389/396-401/405-406/409-410/421-422/438-439/452-453/465-469/489-497/503/510-513/526/528-541/545-555/559-566/574-576/586-588/611/618-623/633-634/666-668/677-678/694-695 | 换成 `readSourceTree(['src/companion-ui.js','src/companion/ui'])` 后**一字不改**，因为断言的是"这段文案/这个 testid/这个调用在 UI 里出现且只出现一次" |
| **B. 必须改成行为断言**（断言的是"函数体内语句先后"） | **2** | 409、410（`bar.indexOf("'data-testid': 'live2d-call-open'") > bar.indexOf('live')`，位于 `bar = UI_SRC.slice(indexOf('function CallBar'), indexOf('function EmptyCallState'))`） | 目录树里 `indexOf` 跨文件无序 → 语义失效。改为：直接调 `callButtonFor()` 两次（live / 非 live）断言按钮存在与顺序，或用 `CallBar` 渲染出的元素树断言顺序 |
| **C. 必须改成"导出锚点"断言**（设计上就是断言"这个符号从 UI 层导出"） | **2** | 325 `CALL_PAGE_SRC.includes('export function CallPanelPage')`、524 `UI_SRC.match(/export function CompanionSettingsPage/)` | 搬到 `pages/call.js` / `pages/settings.js` 后字面仍是 `export function X`，树夹具下仍能匹配；但更稳的写法是 `assert.ok(COMPANION_UI.CallPanelPage, 'exported')` —— 从文本断言升级为**真实导出断言**，更强 |
| **D. 保留"单文件"但改指向**（顺序断言必须落在单文件内） | **0** | — | Step 4 不涉及函数内语句顺序断言，故无需保留 |

> **断言数不减少的做法**：A 类 122 条只换匹配对象（122 → 122）；B 类 2 → 3（"按钮存在"+"顺序"+"非 live 不显示"）；C 类 2 → 2（导出存在 + 是函数）。**126 → 127，净增 1，零删除。**

### 3.3 其余文件的迁移方案（等价改写，条数不变）

| 文件 | 现在锁什么 | 迁移后 | 条数 |
|---|---|---|---:|
| `stage-hooks` | `hookSource(name)` 按 `export function` 顺序切函数体 | 保留 `hookSource`，但**改为在 `src/stage.js` 单文件内切**（Step 5/6 不动 stage.js，因此仍然成立）；`CLIENT_SRC` 的 4 条 Stage 契约断言 → `readSourceTree(['src/client.js','src/stage-app'])` 或（推荐）改成对 `Stage` 真实 props 的行为断言 | 29 |
| `desktop-offline/fps-tier/desktop-compact` | 顺序断言：`bootOffline < authenticateFromHash`、`startFpsOverride < mount`、`startCompactBridge < mount` | **拆成两个夹具**：`STAGE_ENTRY`（只读 `src/desktop-stage.js`，给 3 条顺序断言）+ `STAGE_TREE`（读 `src/desktop-stage.js`+`src/desktop/**`，给 23 条存在性断言）。顺序断言语义**完全保留**（启动顺序必须仍在入口） | 33 |
| `companion-client` | 3 条反向断言（`doesNotMatch`：不许 import screen-runtime / 不许出现 ScreenPanel）+ 12 条 wiring 断言 | 反向断言对**目录树整体**匹配仍然有效且更强；12 条 wiring 断言中 5 条在 `apply()`（留在 client.js）、4 条在 `Stage` 内（Step 6 需迁到树） | 15 |
| `session-status-poll` / `companion-status` | 5 / 3 条单向匹配（client.js / index.js 不拆） | **无需迁移**（Step 2–6 不碰这两个文件）。但若后续真要拆 `apply()`，须先迁 | 5 / 3 |
| `companion-policy` / `screen-state` / `companion-cadence` | 8 条对 `runtime.js` 的源码 grep（`policy.clearDurableDndFacts`、`let screenEnabled = …`、`CADENCE_TICK_MS` 等） | **Step 7 才受影响，本次不做**。若做，改 `readSourceTree('src/companion/runtime')+` 或改成对 runtime 行为断言（更优） | 8 |
| `mask-readback` | 用 `indexOf('getAlphaMask(force = false)')` 切出函数体，断言"先 render 再 drawImage" | **不能只换目录树**（跨文件 indexOf 会 -1）。方案：保留单文件切片（renderer 不拆，§5 已定），但把 `slice(start, end)` 的 `end` 缺省时的 `slice(-1)` 陷阱修掉：`assert.ok(start >= 0 && end > start)` 已有，建议再补 `end` 找不到时的显式失败信息 | 5 |
| `no-v2` | 1 条（renderer 只 import motion/v3） | 保留（renderer 不拆） | 1 |
| `voice` / `port-data` | 2 / 15 条 | 保留（不涉及布局） | 17 |

---

## 4. 必做项 ③：Step 0–6 工单（目标文件 / 源行号 / 门面 / 受影响 import / 风险）

> 通用手法：**原文件保留 `export { … } from './新路径.js'` 门面**，调用点与测试 import 一行不改。所有新文件 ≤ 400 行、单函数 ≤ 150 行（§4.1 原约束保留）。

### Step 0 · 解锁测试锁（前置，只动 `test/`）

| 项 | 内容 |
|---|---|
| 目标 | `test/` 新增 1 个助手 + 改 **15 个**测试文件的口径（13 个布局锁 + `voice`/`port-data` 顺带） |
| 新文件 | `test/_source-tree.mjs`（`readSourceTree(paths)`：目录递归 + 文件序拼接，返回 `{ text, files }`） |
| 改点 | ① `companion-ui.test.mjs:68-78,156,173,183,408,535` → 树夹具；② `stage-hooks` `CLIENT_SRC` → 树；③ `desktop-*3` → `STAGE_ENTRY`+`STAGE_TREE`；④ `companion-client` `CLIENT_SRC/PANELS_SRC` → 树；⑤ `no-v2.test.mjs:82-91` **扩扫根目录 `.js` 与 `test/*.mjs`**；⑥ **不要动 `no-v2:57`**（见 §D.1） |
| 不受影响 | 生产源码零改动 |
| 风险 | **低**；唯一真风险是"把真 bug 一起放宽"，用 §E.0 的基线指纹兜住 |
| 必须先做 | 它本身 |

### Step 1 · 删死代码（**实测 2,888 行**，逐文件见下表）

| 目标 | 行数 | 证据 |
|---|---:|---|
| `companion/director.js` + `companion/emotion.js` | 560 + 327 | 唯一消费者 `test/companion.test.mjs`（429 行，整文件删） |
| `src/screen-runtime.js` | 415 | 唯一消费者 `test/screen-runtime.test.mjs`（33 行，整文件删） |
| `screen/{capture,pipeline,srt,spoiler,ocr-client,index}.js` | 503+552+306+37+88+47 | 只被 `screen-runtime.js` 与 `screen.test.mjs` 引用 |
| `shared/model-params.js` | 53 | 只被 `test/motion-v3.test.mjs:39` 引用（随之删 2 条断言或改测 `src/motion/v3/params.js`） |
| `src/panels.js:333–438` 退役段（`STATUS_LABEL` + `ScreenPanel`） | **106** | 注释自述退役；`ScreenPanel` 已无消费者，但仍从 `panels.js` 导出 |

**必须保留**：`screen/ocr.js`（活的，`index.js:24`、`routes.js:15`、`screen.test.mjs:34-39`）。

> 合计可删 **2,888 + 106 = 2,994 行**（原审计的 2,888 未计入 `panels.js` 退役段）。
**`screen.test.mjs` 不能整删**：它同时测活的 `ocr.js`（第 7 节，`screen.test.mjs:372-459`）→ 拆成 `test/screen-ocr.test.mjs`（保留 OCR 两节 + `op=screen-ocr` 契约）+ 删掉其余 1–6 节。
**连带必改**：`scripts/pack-bundle.mjs:64,67,68,69,70,72,73`（`REQUIRED` 里的 7 个路径）。

**风险：低–中**（中风险在"删测试会看起来像降覆盖率"，提交信息必须写明）。**保护动作**：先跑 §E.0 基线指纹并存档，删完做 `Compare-Object`。

### Step 2 · 抽纯函数（保留门面，风险最低）

| 目标文件 | 源行号 | 内容 | 门面 |
|---|---|---|---|
| `src/companion/ui/view-model.js` | `companion-ui.js:240–523`（20 个 fn + `PASSION_TIERS`/`SPEECH_GAP_PRESETS`） + `:1202` `silentReasonText` + `:1852` `extensionPortsHint` + `:1895-1910` `screenToggleLabel/Hint` + `:1941-1974` `ignoredMinutesLeft/quietLine/dndStaleLabel` + `:2019-2053` `pairingCountdown/pendingPairRows/pairedDeviceRows`（`PAIRING_POLL_INTERVAL_MS` 留常量区） | **30 个纯函数**（与审计一致） | `companion-ui.js` re-export |
| `src/desktop/pure.js` | `desktop-stage.js:67–974` | 26 个已导出纯函数（清单见 §2.3） | `desktop-stage.js` re-export |
| `src/host/payloads.js` | `routes.js:83–142,144–237,293–365,1749–1766` | `redactSecrets/safeSnapshot/safeCall/companionSubState/companionScenePayload/companionHomeOf/sessionStatusPayload/companionStatePayload/createCompanionFeed/busBacklog` | `routes.js` re-export |
| `src/host/say.js` | `routes.js:366–450` | `createCompanionSay/COMPANION_SAY_*` | 同上 |
| `src/host/companion-mutations.js` | `routes.js:451–513` | `companionMute/SetScene/Toggle/SetMusic` | 同上 |
| `src/shared/util/num.js` `fs-state-dir.js` `async.js` | 21/5/6 份副本 | `clamp`/`resolveStateDir`/`raceTimeout` | 各调用点改 import（**唯一需要改调用点的一步**，共 32 处文件） |

**受影响测试 import：0 处**（全靠门面）。**风险：低**。**保护动作**：`op-inventory`（Step 2 只搬 payload/say，不动 op 表）+ `import-graph` 0 环 + 基线指纹。

### Step 3 · 拆 routes.js（3182 → 门面 ~40 + `src/host/**` 14 文件）

| 子步 | 目标文件 | 源行号 | 说明 |
|---|---|---|---|
| 3.1 | `src/host/http.js` | 1668–1748 + 555–572 | `desktopHeader/isHeadRequest/sendText/sendJson/sendBytes/readRequestBody/json/readJsonBody` |
| 3.2 | `src/host/auth.js` | 1888–1975 + 614–656 + 1583–1648 | `companionOriginOk/desktopOriginOk/originAllowed/isLoopbackHostname/isLoopbackHostHeader/resolveDesktopBindToken/ensureDesktopGrantFile` |
| 3.3 | `src/host/desktop-settings.js` | 1517–1582 | `DEFAULT_MEETING_PROCESSES(1517)/MISSING_STAGE_PAGE(1520)/desktopString(1533)/desktopSettings(1538)` |
| 3.4 | `src/host/desktop-paths.js` | 1462–1514 | `DESKTOP_PREFIX/DESKTOP_PATHS/DESKTOP_PROTOCOL/STAGE_*/MAX_BODY/COMPANION_FRAME_MAX_BODY` |
| 3.5 | `src/host/model-route.js` | 514–1404 | 外壳 + `POST_OPS`/`GET_OPS` 表（**替换 39 条 `if (op === …)`**） |
| 3.6 | `src/host/ops/{plan,memory,voice,companion,session-call,pairing,screen,media}.js` | 528–554 / 1141–1219 / 1223–1293 / 657–843+907–1000 / 1010–1140 / 902–943 / 970–1000 / 1365–1396 | 各 op 的 handler |
| 3.7 | `src/host/desktop-route.js` | 1976–3132 | 外壳 + 30 条 `routes` 表（**表已存在**，只需搬） |
| 3.8 | `src/host/desktop/{stage,stream,auth-route,assets,companion,video,pairing,session-call,panel}.js` | 2197–3056 | 30 个 handler 按面分文件 |
| 3.9 | `routes.js` | 全文件 → 20 条 re-export | 门面 |

**受影响测试 import：0 处**（门面保住），但**3 条源码断言会红**，必须 Step 0 先做：
- `companion-ui.test.mjs:505` `assert.match(ROUTES_SRC, /op === 'companion-settings'/)` → 表化后**没有 `op ===`** → 必红。改为 `assert.match(ROUTES_SRC, /companion-settings:/)`（表键）或对树断言。
- `companion-ui.test.mjs:452` `/quietHours: Array\.isArray\(companion\?\.policy\?\.config\?\.quietHours\)/` → 搬到 `payloads.js` → 树夹具保住。
- `companion-ui.test.mjs:622` `/companionHomeOf/` → 同上。

**风险：中**。真正风险不是 import，而是 **`handle()` 的 405/404/503 三段兜底顺序**（§2.1）与 `built.deps` 契约。**必须先做的测试保护**：Step 0（ROUTES_SRC 树化）+ 一个"op 集合快照"断言（§E.3）。

### Step 4 · 拆 companion-ui.js（2269 → 门面 ~45 行 + 12 文件）

| 目标文件 | 源行号 | 导出 |
|---|---|---|
| `src/companion/ui/tokens.js` | 35–144 | `TOKENS/MOTION/FONT/CALL_*/MUTED/BTN/PANEL/PILL/CHIP/CARD/ROW/NUMS`（`CALL_GLITCH_MS/REVEAL_MS` 改为从 `call-fx.js` 单源，删 52-53 的副本） |
| `src/companion/ui/icons.js` | 145–239 | `ICONS/renderIcon/VideoCallIcon/SettingsIcon/WHALE_*/WhaleMark` |
| `src/companion/ui/controls.js` | 1056–1111 | `Section/LabelRow/Switch`（**新增导出，但不从门面转出**） |
| `src/companion/ui/styles.js` | 524–575 | `styleSheet/COMPANION_CSS/ensureStyles/useCompanionStyles` |
| `src/companion/ui/hooks.js` | 576–630 + 1112–1201 | `useCompanionStatus/useReducedMotion/useCallClock/useCompanionSnapshot/useCompanionSettings/postCompanion` |
| `src/companion/ui/view-model.js` | 240–523 + 1202 + 1852 + 1895–1974 + 2016–2053 | **30 个纯函数**（20 个在 240–523 + 10 个分散在面板区；原审计的"30 个"正确） |
| `src/companion/ui/pages/call.js` | 631–1040 | `StageBackdrop/CALL_CARD/ConnectingStage/CallBar/EmptyCallState/CallPanelPage` |
| `src/companion/ui/pages/settings.js` | 1041–1055 + 1222–1723 | `SETTINGS_SECTION_IDS/SpeechSection/quietHoursHint/SessionSection/ModelSection/RecordsSection/CompanionSettingsPage` |
| `src/companion/ui/panels/{pairing,extension-token,screen-toggle,wake,badge}.js` | 1724–2187 | 面板群 |
| `src/companion/ui/slots.js` | 2188–2269 | `registerCompanionSlots` |
| `src/companion-ui.js` | → ~45 行 | 只 re-export **原有 63 个导出符号**，不新增 |

**受影响测试 import：3 处，全部靠门面零改动** —— `src/client.js:36`（只 `registerCompanionSlots`）、`test/companion-ui.test.mjs:16-66`（49 named + `* as COMPANION_UI`）、`tools/preview/preview-entry.js:15`。
**风险：中**（依赖 Step 0）。**必须先做的测试保护**：Step 0 的 148 条全部迁完（尤其 409-410 的顺序断言）。

### Step 5 · 拆 desktop-stage.js（2993 → 入口 ~250 + 11 文件）

**前置（新增，原审计只说"先做 context.js"）**：`bootDesktop` 的 32 个 `let` 必须收成 `ctx`；但**不要一次性全收**——先收 12 个定时器/一次性标志（`statusTimer/fitTimer/resizeTimer/suppressResizeUntil/forceMaskOnce/forceMaskTimer/maskInterval/hoverSyncTimer/fpsTimer/windowPauseTimer/callPollTimer/callPollFailures`），再收状态类（`liveState/bus/bindToken/reauthPromise/reauthDead/lastAutoShownCall`）。

| 目标文件 | 源行号 | 导出面 |
|---|---|---|
| `src/desktop/pure.js` | 67–974 | **Step 2 已建** |
| `src/desktop/boot/context.js` | 975–1133 + `let` 声明 | `createContext({win,doc})` |
| `src/desktop/boot/status.js` | 1134–1196 | 错误层（`setStatus/showError/clearError`） |
| `src/desktop/boot/tauri.js` | 1197–1291 + 1287–1410 | 桥/鉴权/重连 |
| `src/desktop/boot/info.js` | 1411–1518 | `loadInfo` |
| `src/desktop/boot/fit.js` | 1617–1723 | `applyFit/scheduleFit/onWheel/startFitObservers` |
| `src/desktop/boot/mask.js` | 1716–1824 | 遮罩轮询 |
| `src/desktop/boot/cursor.js` | 1823–1935 | 光标/hover/交互上报 |
| `src/desktop/boot/dom.js` | 1936–2054 | `watchStageDom/syncPanelFromShell/startCompactBridge/setPanel/startPanelBridge` |
| `src/desktop/boot/fps.js` | 2055–2193 | FPS 全链 |
| `src/desktop/boot/pause.js` | 2194–2292 | 暂停 |
| `src/desktop/boot/call.js` | 2293–2416 | 通话 HUD/轮询 |
| `src/desktop/boot/bus.js` | 2417–2617 | SSE |
| `src/desktop/boot/mount.js` | 2618–2723 | `startCompanionBridge/waitForStageReady/mount`（**含 `import('./client.js')`，建议留在入口**） |
| `src/desktop/boot/offline.js` | 2724–2859 | 离线三件套 |
| `src/desktop-stage.js` | 2993 → **~250** | 入口 + **2861–2972 启动顺序原样保留** + 20 条 re-export |

**受影响测试 import：6 处，全部靠门面零改动**（`desktop-stage.test.mjs:32`、`desktop-companion.test.mjs:25`、`desktop-compact.test.mjs:24`、`desktop-offline.test.mjs:27`、`fps-tier.test.mjs:40`、`perf-pause.test.mjs:29`，共 29 个具名导出）。
**风险：高**。**必须先做的测试保护**：Step 0 的 `STAGE_ENTRY`/`STAGE_TREE` 拆分 + 每搬一个子系统先给该子系统补一条独立断言（`desktop-routes/desktop-offline/fps-tier/desktop-compact/desktop-stage/desktop-companion` 五组现成可跑）。

### Step 6 · 拆 client.js 的 Stage（1347 → 5 hook + 编排 ~300）

| 目标文件 | 源行号 | 内容 |
|---|---|---|
| `src/stage-app/use-stage-live.js` | 593–716 + 989–1076 | store 订阅、companion poll、气泡生命周期 |
| `src/stage-app/use-stage-cue.js` | 717–988 + 1077–1155 + 1648–1760 | 派生 memo、事件 applier、语音 demo、projection→engine |
| `src/stage-app/use-stage-loop.js` | 1236–1545 | behavior tick、调试面、渲染器生命周期、rAF、暂停、fps |
| `src/stage-app/use-stage-bridge.js` | 1601–1680 | tool/call 桥 + turn/end + 表演上下文 |
| `src/stage-app/Stage.js` | 593–1939 的编排 + 1761–1939 JSX | 只留编排与渲染 |

**受影响测试 import：0 处**（`src/client.js` 的 10 个具名导出保留；`Stage` 仍从 client.js 导出），但**源码断言会红**：
- `stage-hooks.test.mjs:299` `/function Stage\(\{([\s\S]*?)\}) \{/` → Stage 搬到 `Stage.js` 后，`CLIENT_SRC` 里不再有 → Step 0 必须把该断言的匹配对象换成 `readSourceTree(['src/client.js','src/stage-app'])`。
- `stage-hooks.test.mjs:308-312` `__FATFISH_DEBUG__` 三行 → 在 `use-stage-loop` 里 → 同样靠树夹具。
- `companion-client.test.mjs:278-279`（`hideBubbleAfter(8000)`/`bubbleHoldRemaining(`）→ 在 `use-stage-live` 里 → 靠树夹具。

**风险：最高**（46 ref / 19 effect 顺序敏感；React 在测试里是 `REACT_STUB`（`src/client.js:18`），组件层**零行为兜底**）。**必须先做的测试保护**：Step 0 完成 + 真机 6 动作录屏（会话切换/说话/气泡/摸头/通话/设置）。

---

## 5. 必做项 ④：容易踩的点（逐条校验）

### D.1 `no-v2.test.mjs`：3 条断言，只有 1 条对本次拆分有威胁

| 行 | 断言 | 对 Step 0–6 的影响 |
|---:|---|---|
| 57 | `deepEqual(readdirSync(MOTION).sort(), ['v3'])` | **不挡 v3 内部再分层**（只读一级）。**原审计建议放宽是错的，别改**——改了等于把"不许出现 v2/v4 版本目录"这条有价值的历史守卫削掉 |
| 58-62 | `v3.includes('engine.js')`、`spring.js`、3 个已删名不在 | 无影响 |
| 66-79 | renderer 只 import `./motion/v3/*` | 无影响（renderer 不拆） |
| **82-91** | **所有相对 import 都能解析** | **半失效**：只扫 `src/**/*.js` 与 `test/**/*.js`。**根目录 `routes.js` / `index.js` / `client.js`、以及全部 `test/*.mjs` 不在扫描范围** → Step 3/4/6 的门面写错它抓不到。**Step 0 必须扩扫**（这一步是"把朋友变全"） |

**扩扫的具体改法**（Step 0，+2 行）：
```js
// no-v2.test.mjs:83
for (const file of [
  ...jsFiles(SRC),
  ...jsFiles(TEST),
  ...readdirSync(ROOT).filter(n => n.endsWith('.js')).map(n => path.join(ROOT, n)),   // 根目录门面
  ...readdirSync(TEST).filter(n => n.endsWith('.mjs')).map(n => path.join(TEST, n)),   // 测试自身
])
```
`moduleExists` 已支持 `index.js` 目录，所以 `src/companion/ui/index.js` 这类门面能解析。

### D.2 目录名 / 同名目录断言

| 位置 | 断言 | 校验结果 |
|---|---|---|
| `no-v2.test.mjs:57` | 唯一的目录名断言 | 只针对 `src/motion/`；**没有任何测试**断言 `src/companion/` 或 `companion/` 的目录名 |
| `test/companion.test.mjs:15,20` | 唯一引用死目录 `companion/director.js`、`companion/emotion.js` 的测试 | Step 1 整文件删，**不会留下"引用了不存在的同名目录"** |
| `src/companion/` vs `companion/` | 二者**不会**产生解析歧义（相对路径各自独立），风险纯在"人/AI 改错文件"与 `grep` 命中 | 建议 Step 1 后**不要再新建任何叫 `companion` 的顶层目录**；新 UI 目录用 `src/companion/ui/`（在 `src/companion/` 内部，不新增顶层同名） |
| `port-data.test.mjs` | `readdirSync(contentDir)` 数 `.txt` | 只影响 `content/`，本次不碰 |
| `memory.test.mjs:347,393` | `readdirSync(dir)`（临时目录） | 无关 |

> ⚠️ 但 `port-data.test.mjs` 会**间接**锁死生成物：`build-content`/`build-vts` 幂等哈希。Step 4/5 不碰 `content/` 与 `scripts/build-*`，因此安全。

### D.3 0 循环依赖：仍成立（且拆分后必须保持）

实测（附录 A.2）：**108 文件 / 175 边 / 0 环 / 0 悬挂**。拆分时的三个新增风险点：

1. **`src/host/*` 反向依赖 `routes.js`** → 环。门面 `routes.js` 只能"向外 re-export"，**任何 `src/host/*` 都不许 import `../routes.js`**。
2. **`src/companion/ui/view-model.js` ↔ `tokens.js`**（`speechGapSeconds` 用到 `PASSION_TIERS`，`passionTierFor` 用到 `GAP_ACTIVE` 样式）→ 把 `PASSION_TIERS/SPEECH_GAP_PRESETS/GAP_ACTIVE` 全放 `view-model.js`，让 `tokens.js` 不依赖它；或反过来把纯数据放 `tokens.js`。**单向即可**。
3. **`src/stage-app/*` ↔ `src/client.js`** → Stage 的 hook 不能 import `client.js`（那里有 `apply`/`Stores`）；必须通过参数把 `Stores`/`sessionStatus` 传进去。

### D.4 其它 4 个"一踩就红"的隐性约束

| 约束 | 证据 | 拆分注意 |
|---|---|---|
| `createModelRoute` 返回 `{route, handle, modelDir, corePath}` | 80+ 处 `route.handle(new Request(...))` | 不能改成 `{ route, fetch }` 之类 |
| unknown POST op → **405** | `planner.test.mjs:403`、`companion-settings-routes.test.mjs:133` | 表化后 `POST_OPS[op]` 未命中必须仍返回 405 |
| `createDesktopRoutes.routes` 元素形状 `{kind, path, handler}` + **数组顺序** | `desktop-routes.test.mjs:96-101` `matchRoute` | prefix 只有 `model` 一条，位置在第 4；重排会让 `/model/x` 之外的匹配语义变化 |
| `Stage` 必须从 `src/client.js` 导出 | `desktop-stage.js:1593-1594` `exported.Stage` | Step 6 后门面仍要 `export { Stage }`，否则 `lib/desktop-stage.js` 构建期报"舞台导出缺失" |

---

## 6. 必做项 ⑤：每步验收命令 + 回滚

### E.0 公共前置：基线指纹（**任何一步前后都要跑**）

```powershell
cd handoff-20261208\plugin
node scripts/test-all.mjs *> $env:TEMP\t.log
Select-String -Path $env:TEMP\t.log -Pattern '^not ok ' | % { $_.Line } | Sort-Object > $env:TEMP\fails.txt
(Get-Content $env:TEMP\t.log | Select-String 'test files passed').Line   # 期望 61/68
```

**基线失败集（16 个断言点 / 7 个文件，Windows 上必红，不许增加）**：

```
desktop-presence.test.mjs  1,4,5,11   （0600 → 438≠384；\var\state 路径分隔符）
desktop-routes.test.mjs    14         （0600）
desktop-surface.test.mjs   4          （0600）
device-service.test.mjs    2          （0600）
extension-video.test.mjs   1          （0600）
screen-state.test.mjs      1          （0600）  ← 注意：不是源码断言那条（第 5 条是绿的）
session-service.test.mjs   2,9,10,11,12,13,14
```

判定：`Compare-Object (Get-Content before.fails) (Get-Content after.fails)` **有新增即失败**。

### E.1 Step 0

```powershell
node scripts/test-all.mjs *> $env:TEMP\s0.log      # 61/68，失败集 == 基线
node $env:TEMP\reaudit\source-fixtures.mjs .        # 期望 source= 从 247 降到 ≤ 20
node -e "const fs=require('fs');for(const f of fs.readdirSync('test').filter(n=>n.endsWith('.test.mjs')){const t=fs.readFileSync('test/'+f,'utf8');const n=(t.match(/readFileSync\\([^)]*src[\\\\/][^)]*\\.js/g)||[]).length;if(n)console.log(f,n)}"   # 期望 0 行
```
阈值：**源码夹具指向单一源文件的测试 = 0**；断言总数 **≥ 1566**（只换匹配对象，不删断言）。
回滚：`git checkout -- test/`。

### E.2 Step 1

```powershell
node scripts/test-all.mjs *> $env:TEMP\s1.log ; Compare-Object (gc $env:TEMP\fails.txt) (gc $env:TEMP\s1.fails)
npm run build                                        # 记 lib/client.js 字节数 before/after，必须下降
Select-String -Path routes.js,index.js,src\*.js -Pattern 'screen-runtime|companion/director|companion/emotion'   # 期望无命中
```
阈值：`lib/client.js` 字节数下降；删除行数 ≥ 2,800。
回滚：`git revert <step1 commit>`（死代码删除是纯删除，revert 无冲突）。

### E.3 Step 2 / Step 3（op 集合对比是硬门）

```powershell
# 拆分前后各跑一次，diff 必须为空
node $env:TEMP\reaudit\op-inventory.mjs routes.js > $env:TEMP\ops-before.json
node $env:TEMP\reaudit\op-inventory.mjs routes.js > $env:TEMP\ops-after.json
Compare-Object (gc $env:TEMP\ops-before.json) (gc $env:TEMP\ops-after.json)
```
必过判据：`postCount=18`、`getCount=21`、`unionCount=35`、`desktopPathCount=30`、`desktopTableCount=30`、两个 `Coverage` 数组为空。
再加一条**运行期**集合断言（Step 3 新增到 `test/host-services.test.mjs` 或独立 `test/route-op-table.test.mjs`）：

```js
// 表里每个 op 都真的能路由（不 404/405），且集合与冻结名单相等
assert.deepEqual(Object.keys(POST_OPS).sort(), FROZEN_POST)   // 18
assert.deepEqual(Object.keys(GET_OPS).sort(), FROZEN_GET)     // 21
```
行数阈值：Step 2 每个新文件 ≤ 400 行；Step 3 `routes.js` ≤ 80 行（re-export 20 个名字）。
回滚：Step 2 `git revert`；Step 3 保留 `routes.js` 门面 → 回滚只需把新文件删掉、门面换回原体（建议 `git checkout HEAD~1 -- routes.js` + 删 `src/host/`）。

### E.4 Step 4

```powershell
node scripts/test-all.mjs *> $env:TEMP\s4.log
node $env:TEMP\reaudit\import-graph.mjs .            # cycles=[] dangling=[]
npm run build ; node scripts/build-desktop-stage.mjs  # 两个 bundle 都要成功
node -e "const m=require('fs').readFileSync('src/companion-ui.js','utf8');console.log(m.split('\n').length)"   # ≤ 50
```
另需**真机**（用户路径 4 动作，10–30 s 录屏）：打开通话面板 → 看接通动画 → 设置页改说话间隔 → 保存 → 刷新后仍生效。
回滚：`git revert`（门面保住时，回滚 = 恢复原 `companion-ui.js` + 删 `src/companion/ui/`）。

### E.5 Step 5

```powershell
node --test test/desktop-offline.test.mjs test/fps-tier.test.mjs test/desktop-compact.test.mjs test/desktop-stage.test.mjs test/desktop-companion.test.mjs test/desktop-routes.test.mjs
node scripts/build-desktop-stage.mjs                   # bundle 必须仍含 live2d-fatfish-stage 与 __FATFISH_DEBUG__
```
阈值：`src/desktop-stage.js` ≤ 300 行；`STAGE_ENTRY` 三条顺序断言仍绿；真机 6 步（启动 → 舞台出现 → 缩放 → FPS 切档 → 通话 → 断网离线页 → 恢复）截图/录屏。
回滚：**逐子系统提交**，每个子系统一个 commit，回滚粒度 = 一个子系统。

### E.6 Step 6

```powershell
node --test test/stage-hooks.test.mjs test/interaction-wiring.test.mjs test/stage.test.mjs test/companion-client.test.mjs
node scripts/build-client.mjs
```
阈值：`Stage` ≤ 350 行；真机 Web 面板 6 动作录屏。
回滚：Step 6 是**唯一"肉眼才能验收"**的一步，必须以"每个 hook 一个 commit"落地，否则回滚等于重写。

---

## 7. 未决问题（需要 Lead 决策）

1. **`screen.test.mjs`（460 行）只拆不删是否可接受？** 它同时测死模块（1–6 节）与活的 `screen/ocr.js`（7 节）。建议：新建 `test/screen-ocr.test.mjs` 保留后者，删前者。若不允许新增测试文件，则 Step 1 里 `screen/` 只能删到 `ocr.js`，其余保留——**死代码指标会从 2,888 降到约 1,400**。
2. **`shared/model-params.js` 删不删？** 唯一消费者是 `test/motion-v3.test.mjs:39`（2 条断言，测"`isForbiddenWrite` 挡住物理输出"）。建议把该断言改指向 `src/motion/v3/params.js` 的 `PHYSICS_OUTPUT_SET`，然后删。需确认这是否算"改测试"。
3. **Step 2 的 `clamp` 统一（21→≤3）与"§5 不该拆"有张力**：`body-dsl.js` 是编译器，其 `clamp` 拷贝若改成 import 会引入 `src/motion/v3/body-dsl.js → src/shared/util/num.js` 这条新边。建议**只统一 `resolveStateDir` 与 `raceTimeout`（共 11 处，bug 温床）**，`clamp` 保持复制（原审计附录 B.4 已自认非必修）。
4. **`test/_source-tree.mjs` 算不算"修改测试"？** 它是新增测试助手，不碰生产。若不允许新增文件，Step 0 只能在每个测试文件里内联同样的 12 行 helper（重复 13 次）——不建议。
5. **是否接受"失败集不变"而非"全绿"作为验收？** 若不接受，就必须先在 7 个失败文件上做 Windows 兼容修复（`statSync().mode` 断言改 `process.platform` 分支），那是**另一张工单**，且会改动既有测试。

---

## 附录 A：可复现脚本与实测输出

三个脚本都在 `%TEMP%\reaudit\` 下，不落仓库（避免扩大写作用域）。

### A.1 `op-inventory.mjs` — op 集合 + 桌面路径表

实测输出（`node op-inventory.mjs routes.js`，2026-12-09）：

```json
{ "postCount": 18, "getCount": 21, "unionCount": 35,
  "both": ["call","companion-settings","memory","voice"],
  "desktopPathCount": 30, "desktopTableCount": 30, "desktopPrefix": ["model"],
  "desktopCoverage": { "definedNotRouted": [], "routedNotDefined": [] } }
```

### A.2 `import-graph.mjs` — 0 环 / 0 悬挂

```json
{ "files": 108, "edges": 175, "dangling": [], "cycles": [] }
```

（fan-in 前 3：`contract.js` 12、`src/companion/observation.js` 5、`src/companion/scene-policy.js` 5）

### A.3 `source-fixtures.mjs` — 源码夹具普查

实测：15 个文件 / 1,566 条断言 / **247 条源文本断言**。逐文件输出见 §3.1。

### A.4 测试基线

```
61/68 test files passed in 14929 ms
```
（`desktop-presence` / `desktop-routes` / `desktop-surface` / `device-service` / `extension-video` / `screen-state` / `session-service` 失败；均为 `statSync().mode` 期望 384（0o600）实际 438（0o666）或 path.join 分隔符）

---

## 附录 B：本报告的已知局限

1. **行号会漂移**：快照为 2026-12-09 13:15–13:35。`routes.js` 已从审计时的 3174 → 3182，`companion-ui.js` 2222 → 2269；每步动工前请重跑 `op-inventory`/行数统计。
2. **未做行为观测**：只跑了测试与静态图，没有量化"一次改动实际耗时"。§3.2 的 121/3/2 分类是**逐条读断言**得出的，不是脚本自动归类。
3. **`stage-hooks.test.mjs` 的 29 条含 `hookSource()` 助手内部 1 条**（`assert.ok(start >= 0)`），它的执行次数是 6 次、token 是 1 条；本报告按 token 计。
4. **Step 1 的 2,888 行是原审计口径**，本次实测同一批文件为 **2,846 行**（`companion/emotion.js` 327 而非 328，`screen/spoiler.js` 37 而非 37+）。差异在 1–2 行/文件，不影响结论。
