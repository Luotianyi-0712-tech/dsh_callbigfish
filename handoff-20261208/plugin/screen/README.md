# N5 screen module (M3-1/M3-2/M3-3)

真实可跑的看屏幕管线：浏览器 `getDisplayMedia` → 1 fps 内存 ring buffer → 帧差/关键帧 → Host
OCR → SRT 对齐 → 剧透闸门。所有实现按 `docs/N4-N6-WBS.md §3.5` 冻结接口，Host 路由由 Lead 挂。

## 文件

| 文件 | 运行侧 | 作用 |
|---|---|---|
| `capture.js` | 浏览器 | 屏幕/窗口采集、1 fps 采样、ring buffer、pause/resume/stop、onended/onmute |
| `pipeline.js` | 浏览器 | `scoreFrame` / `pickKeyframes` / `createScreenPipeline`，帧→关键帧→OCR→screenState |
| `srt.js` | 两侧纯函数 | `parseSrt` / `alignSrt` / `spoilerGate` / `createSpoilerGate` |
| `spoiler.js` | 两侧纯函数 | 剧透策略常量与 `assertNoSpoilers` |
| `ocr-client.js` | 浏览器 | POST Host `op=screen-ocr`，失败返回 `{ok:false}` |
| `ocr.js` | **Node only** | 动态加载 `lab/node_modules/tesseract.js@7`，chi_sim+eng；Host 请求处理器 |
| `index.js` | 浏览器 barrel | 不含 Node OCR，避免把 `node:module` 打进 client bundle |

## 冻结 API

```js
// browser
const capture = createScreenCapture({ onFrame, onEnded, onError, onMute, onUnmute, onState })
await capture.start()            // getDisplayMedia({video:{frameRate:2}, audio:true})
capture.pause(); capture.resume(); capture.stop(); capture.restart()
capture.snapshot()
// {status,frames,lastFrameAt,paused,displaySurface,sourceName,avgChange,lastScore,
//  ringSize,ringCapacity,audio,audioMuted,videoMuted,error,reason,videoWidth,videoHeight,...}
capture.grabImage({ crop: {x,y,width,height}, mime:'image/png' })   // crop 可为函数
capture.setFrameHandler(fn); capture.setStateHandler(fn)

const state = createScreenState()
const pipeline = createScreenPipeline({
  capture, ocr: createRemoteOcr(), state,
  onKeyframe(frame), onFrame(frame, keyframe), onState(state, snapshot),
  grabImageOptions: { crop: () => subtitleBand, maxWidth: 1600, quality: 0.92 },
  keyframeEveryMs: 5000, sceneThreshold: 0.12, ocrTimeoutMs: 30000,
})
await pipeline.start(); pipeline.pause(); pipeline.resume(); pipeline.stop()
pipeline.ingest(frame)            // 也可手动喂帧（测试/回放）
await pipeline.flush()            // 等待 OCR 队列清空
pipeline.snapshot(); pipeline.setAlignment(alignSrt(cues, nowMs))

// pure
scoreFrame(prevGray, nextGray) -> 0..1
pickKeyframes(frames, {everyMs=5000, sceneThreshold=0.12, max}) -> keyframes
parseSrt(text) -> [{id,startMs,endMs,text}]
alignSrt(cues, nowMs, {leadMs=2000}) -> {current,next,at}
spoilerGate(cues, nowMs, {leadMs=0}) -> 只含 startMs<=nowMs+leadMs 的台词
createSpoilerGate({leadMs=0}).tick({nowMs,playing,ended}).visible(cues)
```

`ocr` 适配器既接受函数，也接受 `{ recognize(input) }`（`createRemoteOcr` / `createScreenOcr`
都返回对象）。OCR 失败、超时、缺依赖都只更新 `state.subtitle={ok:false,reason}`，不抛出。

## Host 路由约定（Lead 挂）

```
POST /api/live2d-fatfish?op=screen-ocr
Content-Type: application/json
{ "image": "data:image/jpeg;base64,...", "mime": "image/jpeg", "lang": "chi_sim+eng",
  "rectangle": { "left":0, "top":0, "width":1200, "height":150 }? }

200 { "ok": true, "text": "...", "confidence": 87, "ms": 412, "lang": "chi_sim+eng", "bytes": 12345 }
200 { "ok": false, "reason": "timeout" | "ocr-unavailable" | "bad-image" | "image-too-large" }
400 invalid json / missing image    413 payload > 8 MiB    503 no engine
```

挂法（只改 Lead 自己的 routes.js）：

```js
import { createScreenOcr, handleScreenOcrRequest } from './screen/ocr.js'

const screenOcr = createScreenOcr({ cachePath: '/tmp/n5-tessdata' })  // 可懒加载/预热
// POST 分支：
if (op === 'screen-ocr') return handleScreenOcrRequest(request, { ocr: screenOcr })
```

依赖在 `lab/node_modules/tesseract.js@7`，`ocr.js` 会自动尝试 `tesseract.js` bare import 和
`lab/node_modules`。语言数据首次从 jsDelivr 下载到 `/tmp/n5-tessdata`（约 7 MB），之后离线可用；
缺依赖/下载失败返回 `{ok:false,reason:'ocr-unavailable'}`，Host 不崩。

## 隐私与约束

- 采集帧只存在 JS 内存 ring buffer（64×36 灰度，默认 180 帧 = 3 分钟）；不写磁盘、不写
  `localStorage/indexedDB`、不保留全帧 data URL。OCR 只在关键帧时向 Host 发一张 JPEG。
- 默认 `spoilerGate` 的 `leadMs=0`：未来时间轴的台词物理不可见。`alignSrt` 的 `leadMs=2000`
  只用于内部“下一句”上下文，不用于展示。
- 暂停/回看/结束状态机由 `createSpoilerGate` 处理；暂停与回看期间 `visible()` 永远为空。
- 浏览器不允许无用户手势重启：track `ended` 后 `restart()` 会重新弹授权面板；无手势时返回
  `NotAllowedError`，这是浏览器规则，模块不绕过。

## 单测

```bash
node plugin/test/screen.test.mjs   # PASS · 7 sections
```

覆盖：BOM/CRLF/多行/缺序号/点分隔/倒序时间容错、±2s 对齐、未来台词 0、暂停/回看/结束禁言、
帧差与关键帧策略、暂停 0 帧 0 OCR、OCR 失败/超时降级、无 DOM 环境采集降级、源文件无落盘 API。

## 真实证据

```bash
node lab/scripts/n5-movie.mjs     # 生成 20 分钟合成电影 + 400 条 SRT
N5_RUN_ID=<id> node lab/scripts/n5-capture.mjs   # 真 Chrome + Xvfb + 原生授权面板，30s 采集
N5_RUN_ID=<id> node lab/scripts/n5-ocr.mjs       # Node tesseract 复算 + OCR 对照报告
N5_RUN_ID=<id> node lab/scripts/n5-align.mjs     # 20x 跑完 20 分钟片 + 对齐/剧透审计
```

证据在 `lab/evidence/N5/<id>/`：采集面板/暂停/恢复截图、关键帧、OCR 对照 97.6%（9/9 ≥80%）、
t=0/300/900s 对齐图、20 分钟片 p90=0ms（播放器时钟）、未来泄漏 0、暂停/回看/结束可见 0。
