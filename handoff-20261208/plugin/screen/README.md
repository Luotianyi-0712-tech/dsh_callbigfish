# N5 screen module — Host OCR only

这个目录现在只剩**一个活的模块**：`ocr.js`（Node only）。`index.js` 创建 OCR 引擎，
`routes.js` 用它服务 `op=screen-ocr`。

> 2026-12-09 死代码清理：浏览器侧的 `capture.js` / `pipeline.js` / `srt.js` / `spoiler.js` /
> `ocr-client.js` / `index.js` 与 `src/screen-runtime.js` 一并删除（唯一消费者是它们彼此与
> 已删的 `test/screen-runtime.test.mjs` / `test/screen.test.mjs`）。活着的「看屏幕」链路是
> `src/companion/screen-loop.js` + `bridge/screen-state.js`（见 `test/screen-state.test.mjs`、
> `test/screen-routes.test.mjs`），与这里的 Host OCR 适配器无关。

## 文件

| 文件 | 运行侧 | 作用 |
|---|---|---|
| `ocr.js` | **Node only** | 惰性加载 `tesseract.js`（chi_sim+eng），图片嗅探/解码、超时与 worker 回收、Host 请求处理器 |

## Host 路由约定

```
POST /api/live2d-fatfish?op=screen-ocr
Content-Type: application/json
{ "image": "data:image/jpeg;base64,...", "mime": "image/jpeg", "lang": "chi_sim+eng",
  "rectangle": { "left":0, "top":0, "width":1200, "height":150 }? }

200 { "ok": true, "text": "...", "confidence": 87, "ms": 412, "lang": "chi_sim+eng", "bytes": 12345 }
200 { "ok": false, "reason": "timeout" | "ocr-unavailable" | "bad-image" | ... }
400 invalid json / missing image / bad image    413 payload > 8 MiB    503 no engine
```

挂法（`routes.js` 已实现）：

```js
import { createScreenOcr, handleScreenOcrRequest } from './screen/ocr.js'

const screenOcr = createScreenOcr({ cachePath: '/tmp/n5-tessdata' })
if (op === 'screen-ocr') return handleScreenOcrRequest(request, { ocr: screenOcr })
```

## 降级与隐私

- 缺 `tesseract.js`、缺语言数据、坏图、超时都只返回 `{ ok: false, reason }`，从不抛异常，
  Host 永远能启动。
- 图片只在内存里解码；`MAX_IMAGE_BYTES` 默认 8 MiB，超过即 413，不落盘、不写日志正文。
- 语言数据缓存在 `N5_TESSDATA_CACHE`（默认系统临时目录），首次下载后离线可用。

## 单测

```bash
node test/screen-ocr.test.mjs   # PASS · 3 sections
```

覆盖：坏图/缺引擎降级、data URL 与尺寸护栏、`op=screen-ocr` 的 200/400/503 契约。
