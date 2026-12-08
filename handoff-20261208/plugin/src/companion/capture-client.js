/**
 * R2-P2 · WP-B · Host-side capture client (CONTRACT §7).
 *
 * The desktop shell owns the pixels; the host asks for one frame by publishing
 * `screen.request` on the cue bus, and the desktop page answers with
 * `POST /desktop/live2d/screen-frame`. This module is the pending-promise book
 * between those two: one request id per ask, a hard timeout, and validation of
 * the returned JPEG metadata so a malformed or oversized frame never reaches
 * the vision backend.
 *
 * Contract (frozen):
 *   createCaptureClient({ bus, now, timeoutMs = 8000, logger, maxBytes = 4 MiB })
 *     -> { request({maxSide=1280, at}), resolve(id, payload), setAvailable(v),
 *          available(), snapshot() }
 *
 * `request` is the only companion module allowed to publish on the bus
 * directly (the desktop page is the bus writer for `speech`/`cue`); screen-loop
 * and browser-adapter never touch the bus themselves.
 */

const DEFAULT_MAX_BYTES = 4 * 1024 * 1024
const DATA_URL = /^data:image\/jpe?g;base64,/i

/** Strip an optional data-URL prefix so the vision backend gets raw base64. */
function cleanBase64(value) {
  const raw = typeof value === 'string' ? value.trim() : ''
  return DATA_URL.test(raw) ? raw.slice(raw.indexOf(',') + 1) : raw
}

function positiveNumber(value) {
  const n = Number(value)
  return Number.isFinite(n) && n > 0 ? n : null
}

/**
 * @param {object} options
 * @param {object} options.bus cue-bus ({ publish })
 * @param {() => number} [options.now]
 * @param {number} [options.timeoutMs]
 * @param {object} [options.logger] `{ warn, debug }`
 * @param {number} [options.maxBytes] max jpegBase64 string length
 */
export function createCaptureClient({
  bus,
  now = Date.now,
  timeoutMs = 8000,
  logger = null,
  maxBytes = DEFAULT_MAX_BYTES,
} = {}) {
  if (!bus || typeof bus.publish !== 'function') {
    throw new TypeError('capture-client: bus.publish is required')
  }
  const limit = positiveNumber(maxBytes) || DEFAULT_MAX_BYTES
  const waitMs = positiveNumber(timeoutMs) || 8000

  const pending = new Map()
  let seq = 0
  let availableFlag = false
  let requests = 0
  let timeouts = 0
  let cancelled = 0
  let lastFrameAt = null
  let lastError = null

  function settle(id, frame) {
    const entry = pending.get(id)
    if (!entry) return false
    pending.delete(id)
    if (entry.timer !== null) clearTimeout(entry.timer)
    entry.resolve(frame)
    return true
  }

  /** Ask the desktop shell for one frame. Resolves null when unavailable. */
  function request({ maxSide = 1280, at = now() } = {}) {
    if (!availableFlag) return Promise.resolve(null)
    seq += 1
    const id = `cap-${seq}`
    const frameAt = Number.isFinite(at) ? at : now()
    const side = positiveNumber(maxSide) || 1280
    const promise = new Promise(resolve => {
      const timer = setTimeout(() => {
        if (!pending.has(id)) return
        pending.delete(id)
        timeouts += 1
        lastError = 'timeout'
        logger?.debug?.(`capture-client: ${id} timed out after ${waitMs}ms`)
        resolve(null)
      }, waitMs)
      pending.set(id, { resolve, timer, at: frameAt, maxSide: side })
    })
    requests += 1
    try {
      const frame = bus.publish({ type: 'screen.request', data: { id, maxSide: side, at: frameAt } })
      if (frame === null || frame === undefined) {
        // A closed bus cannot reach the desktop page; do not wait for the timeout.
        const entry = pending.get(id)
        pending.delete(id)
        if (entry) {
          if (entry.timer !== null) clearTimeout(entry.timer)
          entry.resolve(null)
        }
        lastError = 'bus-closed'
        return promise
      }
    } catch (error) {
      lastError = `publish-failed: ${String(error?.message || error)}`
      logger?.warn?.(`capture-client: screen.request failed (${lastError})`)
      const entry = pending.get(id)
      if (entry) {
        pending.delete(id)
        if (entry.timer !== null) clearTimeout(entry.timer)
        entry.resolve(null)
      }
      return Promise.resolve(null)
    }
    return promise
  }

  /**
   * Deliver the desktop's frame for one pending request.
   * Unknown ids and invalid payloads answer false (and leave the request
   * pending, so a corrected retry can still land before the timeout).
   */
  function resolve(id, payload) {
    if (!pending.has(id)) return false
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      lastError = 'invalid-frame: payload'
      return false
    }
    const jpegBase64 = cleanBase64(payload.jpegBase64)
    if (!jpegBase64) {
      lastError = 'invalid-frame: jpegBase64'
      return false
    }
    if (jpegBase64.length > limit) {
      lastError = `invalid-frame: jpegBase64 ${jpegBase64.length} > ${limit}`
      return false
    }
    const width = positiveNumber(payload.width)
    const height = positiveNumber(payload.height)
    if (!width || !height) {
      lastError = 'invalid-frame: width/height'
      return false
    }
    const at = Number.isFinite(payload.at) ? payload.at : now()
    const frame = {
      id,
      jpegBase64,
      width: Math.round(width),
      height: Math.round(height),
      foreground: payload.foreground && typeof payload.foreground === 'object' ? payload.foreground : null,
      fullscreen: payload.fullscreen === true,
      inputIdleMs: Number.isFinite(payload.inputIdleMs) ? payload.inputIdleMs : null,
      music: payload.music && typeof payload.music === 'object' ? payload.music : null,
      at,
    }
    lastFrameAt = now()
    lastError = null
    settle(id, frame)
    return true
  }

  /** Resolve every pending request with null (stop/disable cleanup). */
  function cancel(reason = 'cancelled') {
    let count = 0
    for (const id of [...pending.keys()]) {
      if (settle(id, null)) count += 1
    }
    if (count) {
      cancelled += count
      lastError = reason
      logger?.debug?.(`capture-client: cancelled ${count} pending request(s)`)
    }
    return count
  }

  function setAvailable(value) {
    const next = value === true
    if (!next && availableFlag) cancel('desktop-unavailable')
    availableFlag = next
    return availableFlag
  }

  function available() {
    return availableFlag
  }

  function snapshot() {
    return {
      available: availableFlag,
      pending: pending.size,
      requests,
      timeouts,
      cancelled,
      lastFrameAt,
      lastError,
    }
  }

  // `requests` counts asks; a resolved frame is tracked through lastFrameAt.
  // Keeping it a plain counter keeps snapshot cheap to render in the panel.
  return { request, resolve, cancel, setAvailable, available, snapshot }
}
