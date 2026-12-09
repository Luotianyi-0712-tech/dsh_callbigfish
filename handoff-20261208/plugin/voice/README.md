# N4.2 语音模块 · 接入说明（voice）

写给负责 Host 路由与 client 集成的 Lead。所有接口都是 N4-N6-WBS §3.4 冻结接口的实现，`voice/*` 只依赖 Node 标准库，`src/voice-*` 浏览器安全。

## 1. 文件

| 文件 | 运行侧 | 作用 |
|---|---|---|
| `plugin/voice/wav.js` | 服务端 / lab | RIFF/WAVE 解析、PCM→Float32、时长/格式摘要 |
| `plugin/voice/timeline.js` | 服务端 / lab | 句切分、静音检测、`alignSentences()` 句级 `atSec`、`validateClip()` |
| `plugin/voice/level.js` | 浏览器 / lab | 40 ms RMS 窗、floor/ceiling→0..1、平滑、句索引（无 DOM、无 Node API） |
| `plugin/voice/player.js` | 浏览器 | `createVoicePlayer()`：`<audio>` + AnalyserNode 口型电平 |
| `plugin/voice/service.js` | 服务端 | provider 链 `asset\|sapi\|edge`、错误分类与回退、sha256 校验 |
| `plugin/src/voice-mode.js` | 浏览器 | 三态 `asset\|browser-tts\|off` + localStorage 持久化（纯逻辑） |
| `plugin/src/voice-panel.js` | 浏览器 | React 设置面板（无 JSX），见 §5 |
| `plugin/test/voice.test.mjs` | Node | 15 组单测：时间轴/RMS/播放器错误/服务回退/三态/面板辅助 |

## 2. Host 路由（routes.js 归 Lead）

初始化：

```js
import { createVoiceService } from './voice/service.js'
const voice = createVoiceService({
  dir: config.voiceDir || path.resolve(projectRoot, 'lab', 'voice'), // 或打包后的 voice 目录
})
```

建议暴露三个 op（`POST/GET /api/live2d-fatfish`）：

### `GET ?op=voice-manifest`

当前 Lead 的 `routes.js` 已实现（`handleVoiceGet`），形状：

```json
{
  "ok": true,
  "clips": [
    { "id": "n42-01-morning", "emotion": "morning", "text": "早安主人，…",
      "durationMs": 5730, "atSec": 0,
      "sentences": [{ "text": "早安主人，", "atSec": 0, "endSec": 1.235 }],
      "sha256": "…", "bytes": 275062,
      "audioUrl": "/api/live2d-fatfish?op=voice&id=n42-01-morning" }
  ]
}
```

`audioUrl` 由路由生成，面板优先使用它（没有时才用 `?op=voice&id=` 自己拼）。不要返回绝对路径；`service.list()` 的原始项含 `file`，对外要裁掉。

另有 `GET ?op=voice-info` → `{ ok, info }`（provider 可用性/目录/清单摘要），用于排查。

### `GET ?op=voice&id=<clipId>`

- 200 `audio/wav`（或 `audio/mpeg`），`cache-control: public, max-age=3600`，`accept-ranges: bytes`。
- 400 `{ "ok": false, "reason": "id-required" }`
- 404 `{ "ok": false, "reason": "not_found" }`（id 不存在 / sha256 不符）
- 503 `{ "ok": false, "reason": "voice-unavailable" }`（voice 服务或 voiceDir 未配置）

```js
const got = await voice.read({ id })
if (!got.ok) return Response.json({ error: got.code, code: got.code }, { status: got.code === 'not_found' ? 404 : 400 })
return new Response(got.bytes, {
  headers: { 'content-type': got.contentType, 'cache-control': 'public, max-age=3600' },
})
```

`voice.read()` 只接受 manifest 里的文件名或 `name=` 且经 `safeRelative()` 白名单（拒绝 `..`、绝对路径、反斜杠、非音频扩展名），返回前做 sha256 校验；**不要**把请求参数直接拼进文件系统路径。

### `POST ?op=voice`（可选，LLM/动态文本）

```json
{ "text": "主人，该吃饭啦。", "provider": "sapi" }
```

`voice.synthesize()` → `{ ok, provider:"sapi"|"asset"|"edge", clip:{ id, durationMs, sentences, … }, file }`。sapi 走 `ssh <voice.sapiHost>`（默认**没有**主机：未配置时直接 `provider_unavailable`，不发 ssh）；失败按 `provider_unavailable/network/rate_limited` 等回退 `asset`（按文本匹配现有 clip）。401/402/429 不会抛 500。

当前路由返回 `{ ok, id, provider, durationMs, sentences, audioUrl, fallbacks }`；失败时 HTTP 200 + `{ ok:false, reason, errors }`。注意：sapi/edge 新合成的文件写入 `voiceDir/generated/`，但 **不会** 追加进 manifest，所以随后 `?op=voice&id=gen-…` 会 404；要么在路由里直接用 `result.file` 流式返回，要么把生成结果登记进 manifest。

## 3. 服务端 service API

```js
const voice = createVoiceService({ dir, provider: 'asset' })
voice.info()                        // { ok, dir, provider, providers:{asset,sapi,edge}, manifest }
voice.list()                        // manifest.clips
voice.resolve({ id, text })         // { ok, provider, clip, file, bytes, contentType, durationMs, sentences, fallbacks }
voice.synthesize({ text, provider })// 同上，synthesis 后落盘到 voiceDir/generated
voice.read({ id } | { name })       // { ok, bytes, contentType, clip, integrity }
```

错误码：`not_found | unauthorized | payment_required | rate_limited | server_error | network | timeout | provider_unavailable | bad_request | integrity | unsupported_format | not_applicable`。其中前 8 个为 retryable，会自动尝试 `asset`；`fallbacks` 里保留每个 provider 的失败码。

## 4. 浏览器 player API

```js
import { createVoicePlayer } from './voice/player.js'
const player = createVoicePlayer({ audioUrl, text, sentences, onLevel, onDone, onError })

await player.play()      // Promise<boolean>，失败 false，不抛
player.stop('interrupt') // 停止并回到 0，不触发 onDone
player.level             // 0..1（最近一次采样）
player.durationMs        // 音频 metadata 优先，其次 sentences[last].endSec
player.snapshot          // { playing, done, level, currentTimeMs, durationMs, sentenceIndex, sentence, analyser, lastError, lastStopReason }
player.sample()          // 可选：已有自己的帧循环时手动采样
await player.preload()   // 预取 metadata（拿 durationMs）
player.dispose()
```

- 口型：AnalyserNode 尾窗 **精确 40 ms** RMS → floor 0.006 / ceiling 0.28 → 0..1，attack 0.6 / release 0.18。
- 失败码：`http_401/402/403/404/408/429/5xx/4xx`、`network`、`timeout`、`blocked`、`unsupported`、`decode`、`play_failed`、`audio_error`。
- **首次 `play()` 必须由用户手势触发**（设置开关点击/按钮），否则浏览器返回 `blocked`；`play()` 已在内部吞掉异常，调用方只需看返回值。
- 音频必须与页面同源（Host 路由满足）；跨域且无 CORS 时 MediaElementSource 会静音（level 恒 0）。

## 5. 设置面板（Lead 集成）

```js
import { VoicePanel } from './src/voice-panel.js'

ctx.slots.inject('…settings 区域槽位…', () => ctx.slots.register(
  'live2d.voice.panel',
  () => React.createElement(VoicePanel, {
    endpoint: '/api/live2d-fatfish',
    onModeChange: mode => console.log('[voice] mode ->', mode),
  }),
))
```

Props：`endpoint`（默认 `/api/live2d-fatfish`）、`storage`（默认 `window.localStorage`）、`mode`（受控，可空）、`onModeChange`、`title`、`clips`（跳过 fetch 直接给数组）、`defaultClipId`。clip 里带 `audioUrl` 时优先用它。

- `data-testid="live2d-voice-panel"`；根节点带 `data-mode`、`data-status`（`loading|ready|playing|tts-speaking|error|off`）、`data-clip`、`data-level`、`data-peak`、`data-error`（错误码）、`data-source`。
- 三态：`asset`（默认）→ `browser-tts` → `off`，localStorage key `live2d-fatfish.voice.v1`，值 `{"version":1,"mode":"asset"}`。
- `asset` 拉不到 manifest / 清单为空时自动回退 `off` 并落盘，`data-error` 给 `http_404`/`manifest_empty`/`network` 等。
- 播放测试按钮 `data-testid="live2d-voice-play-test"`，停止按钮 `live2d-voice-stop-test`；错误行 `live2d-voice-error`。
- 面板本身不写任何全局状态，模式变更只通过 `onModeChange` 通知；Lead 的 client 决定 stage 是否用音频时钟（M2-2）。

## 6. 证据与复跑

```bash
node lab/scripts/voice-manifest.mjs        # lab/voice/manifest.json
node lab/scripts/voice-waveform.mjs        # 5 张波形图
node lab/scripts/voice-playback-shot.mjs   # 浏览器播放 + RMS 截图
node lab/scripts/voice-panel-shot.mjs      # 面板三态 + 播放电平截图（真 React DOM）
node lab/scripts/voice-service-http.mjs    # 路由模拟：traversal 拒绝 + WAV 200
node lab/scripts/voice-evidence.mjs        # 汇总 manifest.json（sha256/宽高/checks）
```

面板 harness 用 vendor 的 React 18 UMD（`lab/voice/harness/*.min.js`，MIT，来源 unpkg，sha256 记录在 `panel-shots.json`）。

## 7. 已知限制

- `sapi` provider 的嗓音是老式 SAPI（Huihui Desktop），不是神经语音。
- `edge` provider 需要 `EDGE_TTS_TOKEN` 环境变量，默认禁用；WSS 在部分网络被拦，返回 `provider_unavailable/network` 并回退 `asset`。
- Edge 生成的是 mp3，服务端拿不到可靠时长（`durationMs: 0`），由 `<audio>` metadata 兜底。
- 音频文件位于 `lab/voice`（插件包外），不要把音频/模型打进 npm 包。
