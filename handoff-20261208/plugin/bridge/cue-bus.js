/**
 * Host cue bus — the single writer of the desktop stage event stream.
 *
 * Contract (frozen, see TASK-IMPL.md):
 *   createCueBus({ ringSize = 512 }) ->
 *     { publish(event), subscribe(fn), snapshot(), since(seq), close() }
 *
 * A published event is `{ type, ... }`; `data` may be supplied explicitly and
 * otherwise the remaining own fields become the payload. Every stored frame is
 * `{ type, data, seq, at, epoch }`:
 *   - `seq` starts at 1 and is strictly +1 per bus process (no reordering);
 *   - `at` is a Unix epoch millisecond stamp;
 *   - `epoch` is stable per bus and lets SSE clients resume (`<epoch>:<seq>`).
 *
 * The ring keeps the most recent `ringSize` frames for reconnect backfill. A
 * slow or broken subscriber is isolated: it is dropped from that publish (and
 * later ones keep flowing), the error is logged, and it never stalls the host.
 */

const DEFAULT_RING = 512
const MAX_RING = 32768

function createEpoch() {
  return Math.random().toString(36).slice(2, 10)
}

function payloadOf(event) {
  if (!event || typeof event !== 'object' || Array.isArray(event)) {
    throw new TypeError('cue-bus: publish(event) requires an object')
  }
  const type = event.type
  if (typeof type !== 'string' || type.length === 0) {
    throw new TypeError('cue-bus: publish(event) requires a non-empty event.type')
  }
  if (event.data !== undefined) return { type, data: event.data }
  const data = {}
  for (const key of Object.keys(event)) {
    if (key === 'type' || key === 'data') continue
    data[key] = event[key]
  }
  return { type, data }
}

export function createCueBus({ ringSize = DEFAULT_RING, now = () => Date.now(), epoch = null, logger = null } = {}) {
  const capacity = Number.isInteger(ringSize) && ringSize > 0 ? Math.min(ringSize, MAX_RING) : DEFAULT_RING
  const busEpoch = typeof epoch === 'string' && epoch.length > 0 ? epoch : createEpoch()
  const ring = []
  const subscribers = new Set()
  let seq = 0
  let closed = false
  let subscriberErrors = 0

  /** Append one frame to the ring and fan it out. Returns the frame (null when closed). */
  function publish(event) {
    if (closed) return null
    const { type, data } = payloadOf(event)
    seq += 1
    const frame = { type, data, seq, at: now(), epoch: busEpoch }
    ring.push(frame)
    if (ring.length > capacity) ring.splice(0, ring.length - capacity)
    for (const listener of [...subscribers]) {
      try {
        listener(frame)
      } catch (error) {
        subscriberErrors += 1
        logger?.warn?.(`live2d bridge: cue-bus subscriber threw (${String(error?.message || error)})`)
      }
    }
    return frame
  }

  /** Subscribe to every future frame. Returns an idempotent unsubscribe. */
  function subscribe(listener) {
    if (typeof listener !== 'function') throw new TypeError('cue-bus: subscribe(listener) requires a function')
    if (closed) return () => {}
    subscribers.add(listener)
    let active = true
    return () => {
      if (!active) return
      active = false
      subscribers.delete(listener)
    }
  }

  /** Copy of the retained frames, oldest first. */
  function snapshot() {
    return ring.slice()
  }

  /** Retained frames with `seq > cursor` (backfill for an SSE resume). */
  function since(cursor) {
    const from = typeof cursor === 'number' ? cursor : Number(cursor)
    if (!Number.isFinite(from)) return snapshot()
    return ring.filter(frame => frame.seq > from)
  }

  /** Stop publishing and drop every subscriber. Safe to call twice. */
  function close() {
    if (closed) return
    closed = true
    subscribers.clear()
    ring.length = 0
  }

  return {
    publish,
    subscribe,
    snapshot,
    since,
    close,
    get epoch() {
      return busEpoch
    },
    get seq() {
      return seq
    },
    get closed() {
      return closed
    },
    get size() {
      return ring.length
    },
    get subscriberCount() {
      return subscribers.size
    },
    get subscriberErrors() {
      return subscriberErrors
    },
  }
}
