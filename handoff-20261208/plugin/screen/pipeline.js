/**
 * N5 · Frame diff, keyframe selection, and the screen pipeline.
 *
 * The pipeline is deliberately transport-agnostic: `capture` supplies frames
 * (see capture.js) and `ocr` turns a keyframe image into text. In the browser
 * `ocr` is a thin POST to the Host (`op=screen-ocr`); in tests it is a stub.
 * Nothing here touches the network by itself and nothing is persisted.
 *
 * Frozen interface (docs/N4-N6-WBS.md §3.5):
 *   scoreFrame(prev, next) -> 0..1
 *   pickKeyframes(frames, opts) -> keyframes
 *   createScreenPipeline({ capture, ocr, state })
 */

export const FRAME_W = 64
export const FRAME_H = 36
export const DEFAULT_SCENE_THRESHOLD = 0.12
export const DEFAULT_KEYFRAME_MS = 5000

function clamp01(value) {
  if (!Number.isFinite(value)) return 0
  if (value <= 0) return 0
  if (value >= 1) return 1
  return value
}

/**
 * Rec.601 grayscale, full resolution. `rgba` is the usual 4 bytes per pixel
 * output of CanvasRenderingContext2D.getImageData().
 */
export function toGray(rgba, width, height) {
  const w = Math.max(0, Math.floor(width) || 0)
  const h = Math.max(0, Math.floor(height) || 0)
  if (!rgba || !w || !h || rgba.length < w * h * 4) return new Uint8Array(Math.max(0, w * h))
  const out = new Uint8Array(w * h)
  for (let i = 0, p = 0; i < out.length; i += 1, p += 4) {
    out[i] = Math.round(rgba[p] * 0.299 + rgba[p + 1] * 0.587 + rgba[p + 2] * 0.114)
  }
  return out
}

/**
 * Box-filter downscale straight from RGBA to a small grayscale frame. This is
 * the only image work done per sample: 64x36 bytes in memory, no data URL and
 * no disk.
 *
 * @param {Uint8ClampedArray|Uint8Array|number[]} rgba
 * @param {number} srcW
 * @param {number} srcH
 * @param {{width?:number,height?:number}} [options]
 * @returns {Uint8Array} width*height grayscale bytes
 */
export function downscaleGray(rgba, srcW, srcH, options = {}) {
  const dw = Math.max(1, Math.floor(Number(options.width) || FRAME_W))
  const dh = Math.max(1, Math.floor(Number(options.height) || FRAME_H))
  const sw = Math.max(1, Math.floor(Number(srcW) || 0))
  const sh = Math.max(1, Math.floor(Number(srcH) || 0))
  const out = new Uint8Array(dw * dh)
  if (!rgba || rgba.length < sw * sh * 4) return out
  for (let dy = 0; dy < dh; dy += 1) {
    const y0 = Math.floor((dy * sh) / dh)
    const y1 = Math.max(y0 + 1, Math.floor(((dy + 1) * sh) / dh))
    for (let dx = 0; dx < dw; dx += 1) {
      const x0 = Math.floor((dx * sw) / dw)
      const x1 = Math.max(x0 + 1, Math.floor(((dx + 1) * sw) / dw))
      let sum = 0
      let count = 0
      for (let y = y0; y < y1; y += 1) {
        let p = (y * sw + x0) * 4
        for (let x = x0; x < x1; x += 1, p += 4) {
          sum += rgba[p] * 0.299 + rgba[p + 1] * 0.587 + rgba[p + 2] * 0.114
          count += 1
        }
      }
      out[dy * dw + dx] = count ? Math.round(sum / count) : 0
    }
  }
  return out
}

/**
 * Mean absolute grayscale difference mapped to 0..1. Identical frames are 0,
 * black-vs-white is 1. Both inputs must be the same small frame size.
 *
 * @param {Uint8Array|number[]|null|undefined} prev
 * @param {Uint8Array|number[]|null|undefined} next
 * @returns {number}
 */
export function scoreFrame(prev, next) {
  if (!prev || !next) return 0
  if (prev.length !== next.length) return 0
  const length = prev.length
  if (!length) return 0
  let sum = 0
  for (let i = 0; i < length; i += 1) sum += Math.abs((next[i] | 0) - (prev[i] | 0))
  return clamp01(sum / length / 255)
}

/** A big mean jump means a scene cut (or a full-screen flash). */
export function sceneChange(score, options = {}) {
  const threshold = typeof options === 'number'
    ? options
    : Number.isFinite(options.threshold) ? Math.max(0, options.threshold) : DEFAULT_SCENE_THRESHOLD
  return clamp01(Number(score) || 0) >= threshold
}

/**
 * Pick representative frames: the first frame, every large change, and a
 * heartbeat frame each `everyMs` so a static screen still gets understood.
 * `max` keeps the newest keyframes (rolling window).
 *
 * @param {{at:number,score?:number,scene?:boolean}[]} frames
 * @param {{everyMs?:number,sceneThreshold?:number,minChange?:number,max?:number,includeFirst?:boolean}} [options]
 */
export function pickKeyframes(frames, options = {}) {
  const everyMs = Number.isFinite(options.everyMs) ? Math.max(0, options.everyMs) : DEFAULT_KEYFRAME_MS
  const sceneThreshold = Number.isFinite(options.sceneThreshold)
    ? Math.max(0, options.sceneThreshold)
    : DEFAULT_SCENE_THRESHOLD
  const minChange = Number.isFinite(options.minChange) ? Math.max(0, options.minChange) : 0
  const max = Number.isFinite(options.max) ? Math.max(1, Math.floor(options.max)) : Infinity
  const includeFirst = options.includeFirst !== false
  const list = (Array.isArray(frames) ? frames : [])
    .filter(frame => frame && Number.isFinite(Number(frame.at)))
    .slice()
    .sort((a, b) => a.at - b.at)
  const picked = []
  let lastKeyAt = -Infinity
  for (let i = 0; i < list.length; i += 1) {
    const frame = list[i]
    const at = Number(frame.at)
    const score = clamp01(Number(frame.score) || 0)
    let reason = null
    if (i === 0 && includeFirst) {
      reason = 'start'
    } else if (frame.scene === true || score >= sceneThreshold) {
      reason = 'scene'
    } else if (at - lastKeyAt >= everyMs && score >= minChange) {
      reason = 'interval'
    }
    if (!reason) continue
    lastKeyAt = at
    picked.push({ ...frame, at, score, keyReason: reason })
    if (picked.length > max) picked.shift()
  }
  return picked
}

/** Minimal, serialisable screen state shared by the pipeline and the UI. */
export function createScreenState(overrides = {}) {
  return {
    mode: 'idle', // idle|starting|live|paused|ended|stopped|error
    paused: false,
    frames: 0,
    lastFrameAt: null,
    lastKeyframeAt: null,
    avgChange: 0,
    lastScore: 0,
    subtitle: null, // { text, confidence, at, keyframeAt, ok, reason }
    alignment: null, // { current, next, at } once the player clock is known
    ocr: {
      attempts: 0,
      ok: 0,
      failures: 0,
      lastMs: null,
      lastAt: null,
      lastReason: null,
      inFlight: false,
      pending: 0,
    },
    ...overrides,
  }
}

function withTimeout(promise, timeoutMs, label = 'timeout') {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return promise
  let timer = null
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const error = new Error(label)
      error.code = label
      reject(error)
    }, timeoutMs)
  })
  return Promise.race([promise, timeout]).finally(() => {
    if (timer) clearTimeout(timer)
  })
}

function keyframeMeta(frame) {
  return {
    at: frame.at,
    index: frame.index,
    score: frame.score,
    reason: frame.reason,
    width: frame.width ?? null,
    height: frame.height ?? null,
  }
}

/**
 * Browser-side pipeline: 1 fps frames -> change score -> keyframes -> OCR ->
 * `screenState`. The OCR callback is the only I/O boundary.
 *
 * @param {object} options
 * @param {object} options.capture createScreenCapture() instance (or a stub with setFrameHandler)
 * @param {Function} [options.ocr] async ({image, at, mime}) -> {ok,text,confidence,ms,reason}
 * @param {object} [options.state] createScreenState() object to mutate (shared with UI)
 * @param {Function} [options.now] clock for stats (defaults to Date.now)
 * @param {Function} [options.onKeyframe] callback for evidence/keyframe consumers
 * @param {Function} [options.onState] called after every state change
 */
export function createScreenPipeline(options = {}) {
  const capture = options.capture
  if (!capture) throw new TypeError('createScreenPipeline requires a capture')
  const ocrAdapter = options.ocr
  const ocr = typeof ocrAdapter === 'function'
    ? ocrAdapter
    : ocrAdapter && typeof ocrAdapter.recognize === 'function'
      ? input => ocrAdapter.recognize(input)
      : null
  const screenState = options.state || createScreenState()
  if (!screenState.ocr) screenState.ocr = createScreenState().ocr
  const now = typeof options.now === 'function' ? options.now : () => Date.now()
  const onKeyframe = typeof options.onKeyframe === 'function' ? options.onKeyframe : null
  const onState = typeof options.onState === 'function' ? options.onState : null
  const onFrame = typeof options.onFrame === 'function' ? options.onFrame : null
  const keyframeEveryMs = Number.isFinite(options.keyframeEveryMs)
    ? Math.max(0, options.keyframeEveryMs)
    : DEFAULT_KEYFRAME_MS
  const sceneThreshold = Number.isFinite(options.sceneThreshold)
    ? Math.max(0, options.sceneThreshold)
    : DEFAULT_SCENE_THRESHOLD
  const maxFrames = Number.isFinite(options.maxFrames) ? Math.max(1, Math.floor(options.maxFrames)) : 180
  const ocrTimeoutMs = Number.isFinite(options.ocrTimeoutMs) ? Math.max(0, options.ocrTimeoutMs) : 20000
  const grabImageOptions = options.grabImageOptions && typeof options.grabImageOptions === 'object'
    ? options.grabImageOptions
    : {}

  const ring = []
  const keyframes = []
  const changeWindow = []
  let frameIndex = 0
  let lastGray = null
  let lastKeyAt = -Infinity
  let inFlight = null
  let pendingKeyframe = null
  let destroyed = false

  function emit() {
    if (onState) {
      try {
        onState(screenState, snapshot())
      } catch {
        // a UI listener must not break capture
      }
    }
  }

  function syncFromCapture(snapshot) {
    if (!snapshot) return
    if (typeof snapshot.status === 'string') {
      if (snapshot.status === 'live') screenState.mode = 'live'
      else if (snapshot.status === 'paused') screenState.mode = 'paused'
      else if (snapshot.status === 'ended') screenState.mode = 'ended'
      else if (snapshot.status === 'stopped') screenState.mode = 'stopped'
      else if (snapshot.status === 'error') screenState.mode = 'error'
      else if (snapshot.status === 'requesting' || snapshot.status === 'starting') screenState.mode = 'starting'
    }
    screenState.paused = !!snapshot.paused
    emit()
  }

  function grabImage(frame) {
    if (frame.image) return frame.image
    if (typeof capture.grabImage === 'function') {
      try {
        return capture.grabImage(grabImageOptions) || null
      } catch {
        return null
      }
    }
    return null
  }

  function recordOcrFailure(at, reason) {
    screenState.ocr.failures += 1
    screenState.ocr.lastAt = now()
    screenState.ocr.lastReason = reason || 'ocr-failed'
    screenState.subtitle = {
      text: '',
      confidence: 0,
      ok: false,
      reason: reason || 'ocr-failed',
      at,
      keyframeAt: at,
    }
    emit()
  }

  async function runOcr(keyframe) {
    const startedAt = now()
    screenState.ocr.attempts += 1
    screenState.ocr.inFlight = true
    let result = null
    try {
      const image = grabImage(keyframe)
      if (!image) {
        recordOcrFailure(keyframe.at, 'no-image')
        return
      }
      result = await withTimeout(
        Promise.resolve().then(() => ocr({ image, at: keyframe.at, mime: keyframe.mime || 'image/jpeg', source: 'screen' })),
        ocrTimeoutMs,
        'timeout',
      )
    } catch (error) {
      result = { ok: false, reason: error?.code === 'timeout' ? 'timeout' : String(error?.message || error || 'ocr-error') }
    } finally {
      screenState.ocr.inFlight = false
    }
    const ms = Math.max(0, Math.round(now() - startedAt))
    screenState.ocr.lastMs = ms
    screenState.ocr.lastAt = now()
    if (result && result.ok === true && typeof result.text === 'string') {
      const text = result.text.trim()
      screenState.ocr.ok += 1
      screenState.ocr.lastReason = null
      screenState.subtitle = {
        text,
        confidence: Number.isFinite(result.confidence) ? result.confidence : null,
        ok: true,
        reason: null,
        at: keyframe.at,
        keyframeAt: keyframe.at,
        ocrMs: ms,
      }
    } else {
      const reason = result && typeof result.reason === 'string' ? result.reason : 'ocr-failed'
      screenState.ocr.failures += 1
      screenState.ocr.lastReason = reason
      screenState.subtitle = {
        text: '',
        confidence: 0,
        ok: false,
        reason,
        at: keyframe.at,
        keyframeAt: keyframe.at,
        ocrMs: ms,
      }
    }
    emit()
  }

  function pump() {
    if (destroyed || inFlight || !pendingKeyframe) return
    if (!ocr) return
    if (screenState.mode === 'paused' || screenState.mode === 'stopped' || screenState.mode === 'ended') return
    const keyframe = pendingKeyframe
    pendingKeyframe = null
    screenState.ocr.pending = 0
    inFlight = runOcr(keyframe)
      .catch(() => {})
      .finally(() => {
        inFlight = null
        screenState.ocr.inFlight = false
        if (pendingKeyframe && screenState.mode !== 'paused' && screenState.mode !== 'stopped') pump()
        else emit()
      })
  }

  function ingest(frame) {
    if (!frame || destroyed) return null
    if (screenState.mode === 'paused' || screenState.mode === 'stopped') return null
    const at = Number.isFinite(frame.at) ? Number(frame.at) : now()
    const gray = frame.gray instanceof Uint8Array
      ? frame.gray
      : frame.gray ? Uint8Array.from(frame.gray)
        : frame.rgba ? downscaleGray(frame.rgba, frame.width, frame.height) : null
    const score = Number.isFinite(frame.score) ? clamp01(frame.score) : scoreFrame(lastGray, gray)
    frameIndex += 1
    const record = {
      at,
      wallAt: Number.isFinite(frame.wallAt) ? Number(frame.wallAt) : Date.now(),
      index: frameIndex,
      score,
      scene: score >= sceneThreshold,
      gray,
      image: typeof frame.image === 'string' ? frame.image : null,
      mime: frame.mime || 'image/jpeg',
      width: frame.width ?? null,
      height: frame.height ?? null,
    }
    if (gray) lastGray = gray
    ring.push(record)
    while (ring.length > maxFrames) ring.shift()
    changeWindow.push(score)
    while (changeWindow.length > 30) changeWindow.shift()
    const avgChange = changeWindow.reduce((sum, value) => sum + value, 0) / Math.max(1, changeWindow.length)
    screenState.frames = frameIndex
    screenState.lastFrameAt = at
    screenState.lastScore = score
    screenState.avgChange = avgChange
    screenState.mode = screenState.mode === 'idle' || screenState.mode === 'starting' ? 'live' : screenState.mode

    const isFirst = keyframes.length === 0
    const isScene = score >= sceneThreshold
    const isInterval = at - lastKeyAt >= keyframeEveryMs
    let reason = null
    if (isFirst) reason = 'start'
    else if (isScene) reason = 'scene'
    else if (isInterval) reason = 'interval'
    let keyframe = null
    if (reason) {
      lastKeyAt = at
      keyframe = { ...record, reason, keyReason: reason }
      keyframes.push(keyframe)
      screenState.lastKeyframeAt = at
      if (screenState.ocr) screenState.ocr.pending = 1
      if (onKeyframe) {
        try {
          onKeyframe(keyframe)
        } catch {
          // evidence listeners are not allowed to break the pipeline
        }
      }
      if (ocr) {
        pendingKeyframe = keyframe
        pump()
      }
    }
    emit()
    if (onFrame) {
      try {
        onFrame(record, keyframe)
      } catch {
        // instrumentation listeners must not break the pipeline
      }
    }
    return { frame: record, keyframe }
  }

  function attach() {
    if (typeof capture.setFrameHandler === 'function') capture.setFrameHandler(ingest)
    if (typeof capture.setStateHandler === 'function') capture.setStateHandler(syncFromCapture)
    return api
  }

  async function flush() {
    while (inFlight || pendingKeyframe) {
      if (inFlight) {
        try {
          await inFlight
        } catch {
          // already normalised
        }
      } else {
        pump()
        if (!inFlight) break
      }
    }
  }

  function snapshot() {
    const captureSnapshot = typeof capture.snapshot === 'function' ? capture.snapshot() : null
    return {
      mode: screenState.mode,
      paused: !!screenState.paused,
      frames: screenState.frames,
      lastFrameAt: screenState.lastFrameAt,
      lastKeyframeAt: screenState.lastKeyframeAt,
      avgChange: screenState.avgChange,
      lastScore: screenState.lastScore,
      subtitle: screenState.subtitle,
      alignment: screenState.alignment,
      ocr: { ...screenState.ocr, inFlight: !!inFlight, pending: pendingKeyframe ? 1 : 0 },
      keyframes: keyframes.slice(-20).map(keyframeMeta),
      ring: { size: ring.length, capacity: maxFrames, frameSize: { width: FRAME_W, height: FRAME_H } },
      capture: captureSnapshot,
    }
  }

  async function start(opts) {
    attach()
    screenState.mode = 'starting'
    if (typeof capture.start === 'function') {
      const result = await capture.start(opts)
      syncFromCapture(result)
      return result
    }
    return null
  }

  function pause() {
    pendingKeyframe = null
    screenState.ocr.pending = 0
    if (typeof capture.pause === 'function') capture.pause()
    screenState.mode = 'paused'
    screenState.paused = true
    emit()
    return snapshot()
  }

  function resume() {
    if (typeof capture.resume === 'function') capture.resume()
    screenState.mode = 'live'
    screenState.paused = false
    emit()
    return snapshot()
  }

  function stop() {
    pendingKeyframe = null
    screenState.ocr.pending = 0
    if (typeof capture.stop === 'function') capture.stop()
    screenState.mode = 'stopped'
    screenState.paused = true
    emit()
    return snapshot()
  }

  function setAlignment(alignment) {
    screenState.alignment = alignment || null
    emit()
    return screenState.alignment
  }

  function destroy() {
    destroyed = true
    pendingKeyframe = null
    stop()
  }

  const api = {
    ingest,
    attach,
    flush,
    start,
    pause,
    resume,
    stop,
    destroy,
    snapshot,
    setAlignment,
    state: screenState,
    get keyframes() {
      return keyframes.slice()
    },
  }
  attach()
  return api
}
