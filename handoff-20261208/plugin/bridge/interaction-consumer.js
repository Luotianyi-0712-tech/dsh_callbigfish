/**
 * W2 · host interaction consumer.
 *
 * Closes the v1 "dead loop": the desktop page POSTs `/desktop/live2d/interaction`,
 * `routes.js` publishes a `{type:'interaction', ...}` frame on the cue bus, and
 * before this module nothing subscribed to it (DIAGNOSIS.md §"互动闭环是死闭环").
 *
 * Contract (WBS §3.4):
 *   createInteractionConsumer({ bus, logger }) -> { start(), stop(), last() }
 *
 * `last()` returns the newest interaction record
 * `{ kind, zone, x, y, from, at, seq }` (or null before the first event).
 * `start()` is idempotent and safe on a missing bus (returns false); `stop()`
 * unsubscribes. The bus stays the single source of truth — this module never
 * publishes unless the caller explicitly asks for the optional notice echo.
 */

const KINDS = Object.freeze(['tap', 'drag', 'stroke', 'gaze', 'hover'])

function finiteOrNull(value) {
  return Number.isFinite(value) ? value : null
}

/** Normalise a bus frame into the frozen interaction record (or null). */
export function normalizeInteractionFrame(frame, now = () => Date.now()) {
  if (!frame || typeof frame !== 'object') return null
  if (frame.type !== 'interaction') return null
  const data = frame.data && typeof frame.data === 'object' ? frame.data : {}
  const kind = typeof data.kind === 'string' ? data.kind : ''
  if (!kind) return null
  return {
    kind,
    zone: typeof data.zone === 'string' && data.zone ? data.zone : null,
    x: finiteOrNull(data.x),
    y: finiteOrNull(data.y),
    from: typeof data.from === 'string' && data.from ? data.from : 'desktop',
    at: Number.isFinite(data.at) ? data.at : Number.isFinite(frame.at) ? frame.at : now(),
    seq: Number.isFinite(frame.seq) ? frame.seq : null,
  }
}

/**
 * @param {object} [options]
 * @param {object|null} [options.bus] W1 cue bus (`publish/subscribe/snapshot`)
 * @param {object|null} [options.logger] `{ info?, warn?, debug? }`
 * @param {boolean} [options.publishNotice] echo a `notice` frame (default off)
 * @param {() => number} [options.now] clock seam (tests)
 */
export function createInteractionConsumer({ bus = null, logger = null, publishNotice = false, now = () => Date.now() } = {}) {
  let unsubscribe = null
  let latest = null
  let count = 0
  let startedAt = 0
  let lastError = null

  function record(frame) {
    const normalized = normalizeInteractionFrame(frame, now)
    if (!normalized) return null
    latest = normalized
    count += 1
    try {
      logger?.info?.(
        `live2d-fatfish: interaction ${normalized.kind}` +
        `${normalized.zone ? ` zone=${normalized.zone}` : ''} from=${normalized.from} at=${normalized.at}`,
      )
    } catch {
      /* logging must never break the bus */
    }
    if (publishNotice && bus && typeof bus.publish === 'function') {
      try {
        bus.publish({
          type: 'notice',
          text: `桌面互动：${normalized.kind}${normalized.zone ? `/${normalized.zone}` : ''}`,
          ms: 1800,
          source: 'desktop-interaction',
          at: normalized.at,
        })
      } catch {}
    }
    return normalized
  }

  /** Subscribe once; idempotent. Returns false when there is no bus to use. */
  function start() {
    if (unsubscribe) return true
    if (!bus || typeof bus.subscribe !== 'function') {
      logger?.warn?.('live2d-fatfish: interaction consumer not started (bus missing)')
      return false
    }
    startedAt = now()
    try {
      unsubscribe = bus.subscribe(frame => {
        try {
          record(frame)
        } catch (error) {
          lastError = String(error?.message || error)
          logger?.warn?.(`live2d-fatfish: interaction consumer failed (${lastError})`)
        }
      })
    } catch (error) {
      lastError = String(error?.message || error)
      logger?.warn?.(`live2d-fatfish: interaction consumer subscribe failed (${lastError})`)
      return false
    }
    logger?.info?.('live2d-fatfish: interaction consumer started')
    return true
  }

  function stop() {
    const off = unsubscribe
    unsubscribe = null
    if (typeof off === 'function') {
      try { off() } catch {}
    }
    return true
  }

  /** Newest record, or null before the first interaction. */
  function last() {
    return latest
  }

  function stats() {
    return { count, startedAt, lastError, running: Boolean(unsubscribe), last: latest }
  }

  return {
    start,
    stop,
    last,
    stats,
    kinds: KINDS,
    get running() { return Boolean(unsubscribe) },
    get count() { return count },
  }
}
