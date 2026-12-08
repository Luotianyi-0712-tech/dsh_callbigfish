/**
 * Desktop stage protocol v1 — shared by the host bridge (cue-bus / director),
 * the desktop routes and every stage client (Web stage + Tauri shell).
 *
 * Pure JS, no Node built-ins: the same module can be imported by the host and
 * by a client bundle.
 *
 * Transport shape (SSE):
 *
 *   id: <epoch>:<seq>
 *   event: <type>
 *   data: {"...":"..."}
 *
 * `epoch` is the bus epoch (one per plugin process); `seq` is the bus frame
 * sequence, starting at 1 and strictly +1. A client dedupes on
 * `(epoch, seq)` and resumes with `Last-Event-ID`.
 */

export const PROTOCOL_VERSION = 1

/** Event names of protocol v1. Frozen: rename only with a version bump. */
export const EVENTS = Object.freeze({
  hello: 'hello',
  turn: 'turn',
  speech: 'speech',
  plan: 'plan',
  cue: 'cue',
  mood: 'mood',
  outfit: 'outfit',
  interaction: 'interaction',
  ping: 'ping',
  bye: 'bye',
})

/** All event names, in the order the contract documents them. */
export const EVENT_TYPES = Object.freeze(Object.values(EVENTS))

const EVENT_SET = new Set(EVENT_TYPES)

/** Reconnect delay advertised to SSE clients. */
export const SSE_RETRY_MS = 3000

/** Heartbeat cadence for an idle SSE connection. */
export const PING_INTERVAL_MS = 15000

export function isEventType(type) {
  return typeof type === 'string' && EVENT_SET.has(type)
}

/** Build the SSE `id:` payload for a frame. Returns null when it cannot. */
export function formatEventId(epoch, seq) {
  if (typeof epoch !== 'string' || epoch.length === 0) return null
  if (!Number.isInteger(seq) || seq < 0) return null
  return `${epoch}:${seq}`
}

/** Parse an SSE `Last-Event-ID` value into `{ epoch, seq }`. */
export function parseEventId(id) {
  if (typeof id !== 'string') return { epoch: null, seq: null }
  const cut = id.lastIndexOf(':')
  if (cut <= 0 || cut === id.length - 1) return { epoch: null, seq: null }
  const epoch = id.slice(0, cut)
  const seq = Number(id.slice(cut + 1))
  if (!Number.isInteger(seq) || seq < 0) return { epoch: null, seq: null }
  return { epoch, seq }
}

/**
 * Encode one bus frame as an SSE block:
 * `sseData({type, data, epoch, seq}) -> "id: ...\nevent: ...\ndata: ...\n\n"`.
 *
 * A frame without `epoch`/`seq` (e.g. an out-of-band `hello` written by a
 * route before the bus exists) still encodes; only the `id:` line is dropped.
 */
export function sseData(frame) {
  if (!frame || typeof frame !== 'object' || Array.isArray(frame)) {
    throw new TypeError('sseData(frame) requires an object')
  }
  const type = typeof frame.type === 'string' ? frame.type : typeof frame.event === 'string' ? frame.event : null
  const lines = []
  const id = formatEventId(frame.epoch, frame.seq)
  if (id) lines.push(`id: ${id}`)
  if (type) lines.push(`event: ${type}`)
  let body
  try {
    body = JSON.stringify(frame.data === undefined ? {} : frame.data)
  } catch (error) {
    body = JSON.stringify({ error: `unserializable payload (${String(error?.message || error)})` })
  }
  lines.push(`data: ${body}`)
  return `${lines.join('\n')}\n\n`
}

/**
 * Parse one SSE block back into `{ id, epoch, seq, event, data, retry }`.
 * Comment lines (`: ping`) are ignored; unknown fields are ignored; a block
 * with no recognised field (a bare heartbeat) returns null.
 */
export function parseEvent(block) {
  if (typeof block !== 'string') return null
  const out = { id: null, epoch: null, seq: null, event: null, data: null, retry: null }
  const dataLines = []
  let sawField = false
  for (const rawLine of block.split(/\r?\n/)) {
    if (rawLine.length === 0) continue
    if (rawLine.startsWith(':')) continue
    const colon = rawLine.indexOf(':')
    const field = colon < 0 ? rawLine : rawLine.slice(0, colon)
    let value = colon < 0 ? '' : rawLine.slice(colon + 1)
    if (value.startsWith(' ')) value = value.slice(1)
    switch (field) {
      case 'id': {
        out.id = value
        const parsed = parseEventId(value)
        out.epoch = parsed.epoch
        out.seq = parsed.seq
        sawField = true
        break
      }
      case 'event':
        out.event = value
        sawField = true
        break
      case 'data':
        dataLines.push(value)
        sawField = true
        break
      case 'retry': {
        const retry = Number(value)
        out.retry = Number.isFinite(retry) ? retry : null
        sawField = true
        break
      }
      default:
        break
    }
  }
  if (!sawField) return null
  if (dataLines.length > 0) {
    const text = dataLines.join('\n')
    try {
      out.data = JSON.parse(text)
    } catch {
      out.data = null
      out.rawData = text
    }
  }
  return out
}
