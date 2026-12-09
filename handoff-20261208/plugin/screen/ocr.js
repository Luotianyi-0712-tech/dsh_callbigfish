/**
 * N5 · Host-side OCR adapter (Node only).
 *
 * tesseract.js lives in `lab/node_modules` (7.0.0) and is imported lazily, so
 * a Host without the dependency still boots and simply reports
 * `{ ok: false, reason: 'ocr-unavailable' }`. Nothing here throws on missing
 * dependency, missing language data, corrupt images, or timeouts.
 *
 * Browser convention (mounted by the Lead in routes.js):
 *   POST /api/live2d-fatfish?op=screen-ocr
 *   { "image": "data:image/jpeg;base64,...", "mime": "image/jpeg",
 *     "lang": "chi_sim+eng", "rectangle": {left,top,width,height}? }
 *   200 { "ok": true, "text": "...", "confidence": 87, "ms": 412, "lang": "chi_sim+eng" }
 *   200 { "ok": false, "reason": "timeout" | "ocr-unavailable" | "bad-image" | ... }
 *   400 invalid json / missing image, 413 payload too large, 503 no OCR engine
 *
 * The Host mounts this through `handleScreenOcrRequest` in `routes.js`.
 */

import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import path from 'node:path'
import os from 'node:os'

export const DEFAULT_LANG = 'chi_sim+eng'
export const DEFAULT_CACHE_PATH = path.join(os.tmpdir(), 'n5-tessdata')
export const MAX_IMAGE_BYTES = 8 * 1024 * 1024

const DEFAULT_ROOTS = [
  process.env.N5_TESSERACT_ROOTS || '',
  path.resolve(process.cwd(), 'lab/node_modules'),
  '/home/luo/dsh/projects/live2d-fatfish/lab/node_modules',
]

function pickTesseract(mod) {
  const lib = mod && mod.createWorker ? mod : mod?.default
  if (!lib || typeof lib.createWorker !== 'function') throw new Error('tesseract.js has no createWorker')
  return lib
}

/**
 * Load tesseract.js from a normal install or from the lab dependency tree.
 * Every candidate is tried; the error lists what was attempted.
 */
export async function loadTesseract(options = {}) {
  const roots = (options.roots || DEFAULT_ROOTS).filter(Boolean)
  const attempts = []
  try {
    return pickTesseract(await import('tesseract.js'))
  } catch (error) {
    attempts.push(`module:tesseract.js (${error?.code || error?.message || error})`)
  }
  for (const root of roots) {
    try {
      const requireFromRoot = createRequire(path.join(path.resolve(root), '__n5_require__.cjs'))
      const resolved = requireFromRoot.resolve('tesseract.js')
      return pickTesseract(await import(pathToFileURL(resolved).href))
    } catch (error) {
      attempts.push(`${root} (${error?.code || error?.message || error})`)
    }
  }
  const error = new Error(`tesseract.js not found; tried ${attempts.join('; ')}`)
  error.code = 'ocr-unavailable'
  throw error
}

/**
 * Sniff a real image container so a garbage payload can never reach the
 * tesseract worker (which would raise an uncaught worker error upstream).
 * Returns the detected mime or null.
 */
export function sniffImage(buffer) {
  if (!buffer || buffer.length < 8) return null
  if (buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47) {
    if (buffer.length < 24) return null
    return buffer.subarray(12, 16).toString('ascii') === 'IHDR' ? 'image/png' : null
  }
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff && buffer.length >= 16) return 'image/jpeg'
  if (buffer.length >= 12 && buffer.subarray(0, 4).toString('ascii') === 'RIFF' && buffer.subarray(8, 12).toString('ascii') === 'WEBP') return 'image/webp'
  if (buffer.length >= 10 && buffer.subarray(0, 3).toString('ascii') === 'GIF') return 'image/gif'
  if (buffer[0] === 0x42 && buffer[1] === 0x4d && buffer.length >= 30) return 'image/bmp'
  return null
}

function validImage(buffer, requestedMime) {
  const detected = sniffImage(buffer)
  if (!detected) return { ok: false, reason: 'bad-image' }
  return { ok: true, mime: detected || requestedMime }
}

/** Decode a data URL / raw base64 into bytes without trusting the size. */
export function decodeImagePayload(value, options = {}) {
  const maxBytes = Number.isFinite(options.maxBytes) ? options.maxBytes : MAX_IMAGE_BYTES
  if (value == null) return { ok: false, reason: 'missing-image' }
  if (Buffer.isBuffer(value)) {
    if (value.length > maxBytes) return { ok: false, reason: 'image-too-large' }
    const checked = validImage(value, options.mime)
    return checked.ok ? { ok: true, buffer: value, mime: checked.mime } : checked
  }
  if (value instanceof Uint8Array) {
    if (value.length > maxBytes) return { ok: false, reason: 'image-too-large' }
    const buffer = Buffer.from(value)
    const checked = validImage(buffer, options.mime)
    return checked.ok ? { ok: true, buffer, mime: checked.mime } : checked
  }
  if (typeof value !== 'string' || !value.trim()) return { ok: false, reason: 'missing-image' }
  const match = /^data:([\w.+-]+\/[\w.+-]+);base64,([\s\S]+)$/.exec(value.trim())
  const mime = match ? match[1] : options.mime || 'image/jpeg'
  const base64 = match ? match[2] : value.trim()
  if (!/^[A-Za-z0-9+/=\s]+$/.test(base64)) return { ok: false, reason: 'bad-image' }
  let buffer = null
  try {
    buffer = Buffer.from(base64.replace(/\s+/g, ''), 'base64')
  } catch {
    return { ok: false, reason: 'bad-image' }
  }
  if (!buffer || buffer.length === 0) return { ok: false, reason: 'bad-image' }
  if (buffer.length > maxBytes) return { ok: false, reason: 'image-too-large' }
  const checked = validImage(buffer, mime)
  if (!checked.ok) return checked
  return { ok: true, buffer, mime: checked.mime }
}

function withTimeout(promise, timeoutMs, label) {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return promise
  let timer = null
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => {
        const error = new Error(label)
        error.code = label
        reject(error)
      }, timeoutMs)
      }),
  ]).finally(() => {
    if (timer) clearTimeout(timer)
  })
}

/**
 * Create a reusable OCR engine. Worker creation is lazy and cached; a failed
 * or timed-out worker is terminated so the next call gets a clean one.
 *
 * @param {{lang?:string|string[],oem?:number,cachePath?:string,roots?:string[],logger?:Function,timeoutMs?:number}} [options]
 */
export function createScreenOcr(options = {}) {
  const lang = options.lang || DEFAULT_LANG
  const langs = Array.isArray(lang) ? lang.filter(Boolean) : String(lang).split('+').filter(Boolean)
  const oem = Number.isFinite(options.oem) ? options.oem : 1
  const cachePath = options.cachePath || process.env.N5_TESSDATA_CACHE || DEFAULT_CACHE_PATH
  const roots = options.roots || DEFAULT_ROOTS
  const logger = typeof options.logger === 'function' ? options.logger : undefined
  const timeoutMs = Number.isFinite(options.timeoutMs) ? options.timeoutMs : 120000
  let worker = null
  let workerPromise = null
  let lastError = null
  let workerError = null
  let calls = 0
  let failures = 0

  async function getWorker() {
    if (worker) return worker
    if (!workerPromise) {
      workerPromise = (async () => {
        const lib = await loadTesseract({ roots })
        const created = await lib.createWorker(langs.length === 1 ? langs[0] : langs, oem, {
          cachePath,
          ...(logger ? { logger } : {}),
          // tesseract.js throws worker errors on the event loop unless this is
          // supplied; without it one corrupt image can take down the Host.
          errorHandler: error => {
            workerError = String(error?.message || error)
            lastError = new Error(workerError)
          },
        })
        worker = created
        return created
      })().catch(error => {
        workerPromise = null
        lastError = error
        throw error
      })
    }
    return workerPromise
  }

  async function killWorker() {
    const current = worker
    worker = null
    workerPromise = null
    if (current && typeof current.terminate === 'function') {
      try {
        await current.terminate()
      } catch {
        // ignore
      }
    }
  }

  async function recognize(image, callOptions = {}) {
    const started = Date.now()
    calls += 1
    const decoded = decodeImagePayload(image, { maxBytes: callOptions.maxBytes, mime: callOptions.mime })
    if (!decoded.ok) {
      failures += 1
      return { ok: false, reason: decoded.reason, ms: Date.now() - started, lang }
    }
    try {
      const active = await withTimeout(getWorker(), timeoutMs, 'timeout')
      const result = await withTimeout(
        active.recognize(decoded.buffer, callOptions.rectangle ? { rectangle: callOptions.rectangle } : undefined),
        timeoutMs,
        'timeout',
      )
      const data = result?.data || {}
      if (!data.text && workerError) {
        failures += 1
        const reason = `worker-error:${workerError}`
        await killWorker()
        return { ok: false, reason, ms: Date.now() - started, lang }
      }
      return {
        ok: true,
        text: typeof data.text === 'string' ? data.text : '',
        confidence: Number.isFinite(data.confidence) ? data.confidence : null,
        ms: Date.now() - started,
        lang: Array.isArray(lang) ? lang.join('+') : lang,
      }
    } catch (error) {
      failures += 1
      lastError = error
      const reason = error?.code === 'timeout' ? 'timeout' : String(error?.message || error?.code || 'ocr-error')
      // A wedged worker cannot be reused safely; drop it.
      await killWorker()
      return { ok: false, reason, ms: Date.now() - started, lang }
    }
  }

  async function warm() {
    const started = Date.now()
    try {
      const active = await withTimeout(getWorker(), timeoutMs, 'timeout')
      return { ok: !!(active && typeof active.recognize === 'function'), ms: Date.now() - started, lang }
    } catch (error) {
      return { ok: false, reason: String(error?.message || error), ms: Date.now() - started, lang }
    }
  }

  return {
    lang,
    recognize,
    warm,
    dispose: killWorker,
    get ready() {
      return !!worker
    },
    snapshot() {
      return {
        lang: Array.isArray(lang) ? lang.join('+') : lang,
        ready: !!worker,
        calls,
        failures,
        lastError: lastError ? String(lastError.message || lastError) : null,
        cachePath,
        timeoutMs,
      }
    },
  }
}

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  })
}

/**
 * Host route helper. The Lead only needs:
 *   if (op === 'screen-ocr') return handleScreenOcrRequest(request, { ocr })
 * It always answers JSON; OCR failure is a 200 with ok:false so the client
 * degrades instead of crashing a plan.
 *
 * @param {Request} request
 * @param {{ocr?:object,createOcr?:Function,maxBytes?:number}} [deps]
 */
export async function handleScreenOcrRequest(request, deps = {}) {
  try {
    const ocr = deps.ocr || (typeof deps.createOcr === 'function' ? deps.createOcr() : null)
    if (!ocr || typeof ocr.recognize !== 'function') {
      return jsonResponse({ ok: false, reason: 'ocr-unavailable' }, 503)
    }
    let body = null
    try {
      body = await request.json()
    } catch {
      return jsonResponse({ ok: false, reason: 'invalid-json' }, 400)
    }
    if (!body || typeof body !== 'object') return jsonResponse({ ok: false, reason: 'invalid-body' }, 400)
    if (body.image == null) return jsonResponse({ ok: false, reason: 'missing-image' }, 400)
    const maxBytes = Number.isFinite(deps.maxBytes) ? deps.maxBytes : MAX_IMAGE_BYTES
    const decoded = decodeImagePayload(body.image, { maxBytes, mime: body.mime })
    if (!decoded.ok) {
      return jsonResponse({ ok: false, reason: decoded.reason }, decoded.reason === 'image-too-large' ? 413 : 400)
    }
    const result = await ocr.recognize(decoded.buffer, {
      mime: decoded.mime,
      rectangle: body.rectangle && typeof body.rectangle === 'object' ? body.rectangle : undefined,
    })
    return jsonResponse({ ...result, mime: decoded.mime, bytes: decoded.buffer.length })
  } catch (error) {
    return jsonResponse({ ok: false, reason: `ocr-handler-error:${String(error?.message || error)}` }, 500)
  }
}
