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

/**
 * How often a stage re-samples the character's hit mask (ms): the Web stage's
 * poll, the desktop page's poll and `renderer.js`'s own `regionAt` cache all
 * tested this value by hand (§H5). One constant, so a sampling-rate change is
 * one line.
 */
export const MASK_INTERVAL_MS = 250

/* ------------------------------------------------------------------ */
/* stage geometry contract (CSS px)                                    */
/* ------------------------------------------------------------------ */

/**
 * The desktop stage's frozen window box at scale 1 (CSS px). One source for
 * three consumers that used to disagree (H1: 640x900 page / 640x800 shell /
 * 720x900 tauri.conf):
 *
 *   - the desktop page sizes the window   (`desktopFitSize`),
 *   - the Tauri shell bootstraps it        (`stage.rs`, `core/src/state.rs`),
 *   - the packaged initial window          (`tauri.conf.json`).
 *
 * The Rust mirrors are `stage::BASE_WIDTH_CSS` / `stage::BASE_HEIGHT_CSS`; both
 * sides have a unit test that pins the same numbers.
 */
export const STAGE_BASE_WIDTH = 640
export const STAGE_BASE_HEIGHT = 800

/** Stage scale band. `STAGE_SCALE_MAX` is the *hard* cap; the desktop page
 * derives a lower per-screen cap (`maxStageScaleForWork`) so the window can
 * never be taller than the work area (H2). */
export const STAGE_SCALE_MIN = 0.6
export const STAGE_SCALE_MAX = 1.8
export const STAGE_SCALE_STEP = 0.1

/** How much of the character must stay inside the work area when clamped
 * (shell `clamp_rect`, Web stage `clampPosition`). */
export const STAGE_MIN_VISIBLE = 64
/** Inset from the browser viewport edge for the Web stage box/bubble. */
export const STAGE_EDGE_MARGIN = 24

/** Compact (picture-in-picture) window height as a share of the work area,
 * clamped to [min,max] scales of the base box (H3). */
export const STAGE_COMPACT_RATIO = 0.32
export const STAGE_COMPACT_MIN_SCALE = 0.3
export const STAGE_COMPACT_MAX_SCALE = 0.6

/** Canvas resolution cap (device pixels per CSS px). Above this the renderer
 * draws at the cap and the compositor upscales; 2 was a literal (H6). */
export const STAGE_MAX_RENDER_DPR = 2

/** Quantisation step for a derived scale (keeps the wheel grid at 0.1). */
export const STAGE_SCALE_QUANTUM = 0.05

/**
 * Fold a scale into [min, max]; a non-finite value becomes 1 (the neutral
 * scale). `max` is the *effective* cap — the desktop page passes the per-screen
 * value from `maxStageScaleForWork`.
 */
export function clampStageScale(value, {
  min = STAGE_SCALE_MIN,
  max = STAGE_SCALE_MAX,
} = {}) {
  const n = Number(value)
  if (!Number.isFinite(n)) return 1
  const hi = Number.isFinite(max) && max > 0 ? max : STAGE_SCALE_MAX
  const lo = Number.isFinite(min) && min > 0 ? Math.min(min, hi) : STAGE_SCALE_MIN
  return Math.min(hi, Math.max(lo, n))
}

/**
 * The largest scale whose window still fits the work area's height (H2).
 *
 * `workHeightCss` is the work area height in CSS px (physical / device scale
 * factor). The result is floored to `quantum` so a derived cap is a stable,
 * human-scale number, and never drops below `min` (a screen shorter than
 * `min * base` cannot be served better — the window then matches the screen
 * and the shell clamps the overflow).
 *
 * 1080p @150% (work 693 CSS) -> 0.85 ; 2560x1600 @150% (1019) -> 1.25.
 */
export function maxStageScaleForWork(workHeightCss, {
  baseHeight = STAGE_BASE_HEIGHT,
  min = STAGE_SCALE_MIN,
  max = STAGE_SCALE_MAX,
  quantum = STAGE_SCALE_QUANTUM,
} = {}) {
  const height = Number(workHeightCss)
  if (!Number.isFinite(height) || height <= 0 || !(baseHeight > 0)) return max
  const raw = height / baseHeight
  const capped = Math.min(max, raw)
  const stepped = Math.floor(capped / quantum + 1e-9) * quantum
  const rounded = Math.round(stepped * 100) / 100
  return Math.min(max, Math.max(min, rounded))
}

/** Compact scale for a work area height (H3: same visual weight on every
 * screen instead of a fixed 220x300 box). */
export function compactScaleForWork(workHeightCss, {
  baseHeight = STAGE_BASE_HEIGHT,
  ratio = STAGE_COMPACT_RATIO,
  min = STAGE_COMPACT_MIN_SCALE,
  max = STAGE_COMPACT_MAX_SCALE,
} = {}) {
  const height = Number(workHeightCss)
  if (!Number.isFinite(height) || height <= 0) return min
  const raw = (height * ratio) / baseHeight
  return Math.min(max, Math.max(min, Math.round(raw * 100) / 100))
}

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
