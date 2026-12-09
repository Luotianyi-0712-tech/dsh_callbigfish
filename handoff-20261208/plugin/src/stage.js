/**
 * N4A stage interactions for the 大肥鱼 Live2D overlay.
 *
 * Shell model:
 *   <div style={shellStyle}>            // fixed, inset 0, transparent, z 40
 *     <div style={innerStyle}>          // translated + scaled character canvas
 *       <canvas/>
 *     </div>
 *     <grip/>                           // 24px fallback, rendered by client
 *   </div>
 *
 * The shell is `pointer-events:none`; every gesture is decided by hit-testing
 * the renderer's alpha mask on `window` pointer events, so transparent pixels
 * pass clicks through to the chat below. Dragging is 1:1 with the pointer and
 * always leaves at least 48px of the character on screen.
 *
 * Pure helpers (`clampScale`, `nextScale`, `clampPosition`, `pointInMask`,
 * `gazePoint`, `anchorForBounds`, `parseStageState`, `regionAt`,
 * `createTapTracker`) are exported for
 * `test/stage.test.mjs` and contain no DOM access.
 *
 * N4.1 additions:
 *  - `useTapInteraction(rendererRef, { enabled, onTap, onDoubleTap })`:
 *    alpha-mask region taps (head/face/hand/body/tail), drag-priority
 *    (< 6 px and < 700 ms counts as a tap), and optional double-tap so the
 *    client can call `renderer.blink()` on a double click.
 *  - `regionAt` is re-exported from `renderer.js` (WBS §3.1 pure function).
 *  - `useGaze` now uses `dampGaze` so "eye first, head follows" and the 3 s
 *    return-to-neutral are unit-testable.
 *
 * S5b additions (interaction wiring, `docs/port/SLICES.md` S5):
 *  - taps resolve the 11 `regions.js` zones (`faceLeft`, `handRight`, `shoe`…);
 *  - `useHeadStroke` turns a right-button drag on head/face into
 *    `renderer.strokeHead({nx, ny, active})` callbacks and blocks the context
 *    menu on the model only (never on the bubble/input);
 *  - `useHoverZone` reports the zone the pointer rests on so the client can
 *    feed `interaction.hover(zone)`;
 *  - `useStageTransform` reports real stage drags (>= 6 px) through optional
 *    `onDragStart` / `onDragEnd` callbacks, so the client can hand them to the
 *    S5 interaction state machine and sway the view on release;
 *  - the pure S5b helpers (`strokeTierFor`, `interactionCallsFor`,
 *    `pickNamedContent`, `isPrimaryTapPointer`, `isStrokePointer`) are exported
 *    for `test/interaction-wiring.test.mjs` and contain no DOM access.
 *
 * React is resolved lazily: the DSH client bundle provides `require('react')`,
 * while Node (unit tests) has no `react` package and only imports the pure
 * helpers. Hooks throw a clear error if called without React.
 */
import {
  MASK_INTERVAL_MS,
  STAGE_EDGE_MARGIN,
  STAGE_MIN_VISIBLE,
  STAGE_SCALE_MAX,
  STAGE_SCALE_MIN,
} from '../shared/protocol.js'
import { regionAt } from './renderer.js'

export { regionAt }

const STORAGE_KEY = 'live2d-fatfish.stage.v1'
// H4: one clamp contract for both surfaces, in `shared/protocol.js` — the Web
// stage used to keep 48 px visible and allow 2.2x while the shell allowed 64/1.8.
const SCALE_MIN = STAGE_SCALE_MIN
const SCALE_MAX = STAGE_SCALE_MAX
const EDGE_MARGIN = STAGE_EDGE_MARGIN
const MIN_VISIBLE = STAGE_MIN_VISIBLE
const MASK_ALPHA_THRESHOLD = 16
/** Same value as `renderer.js` and the desktop page (`shared/protocol.js`). */
const MASK_POLL_MS = MASK_INTERVAL_MS

export const TAP_MOVE_THRESHOLD = 6
export const TAP_MAX_DURATION_MS = 700
export const TAP_DOUBLE_MS = 320
export const TAP_DOUBLE_RADIUS = 24
export const GAZE_DAMPING = 0.18

/**
 * Desktop window drag (B1): a left-button press that starts on the character
 * becomes an OS window drag once it moves this far. 4 px is deliberately
 * smaller than `TAP_MOVE_THRESHOLD` so a 4–6 px wobble never counts as a tap;
 * `createDragGate` suppresses that tap.
 */
export const WINDOW_DRAG_THRESHOLD = 4

/** Desktop branch: no internal pan/scale; the shell owns the window rect. */
const IDENTITY_STAGE = Object.freeze({ x: 0, y: 0, scale: 1 })

const React = (() => {
  try {
    // eslint-disable-next-line no-undef
    if (typeof require === 'function') return require('react')
  } catch {}
  return null
})()

function needReact(name) {
  if (!React) throw new Error(`${name} requires React (browser bundle only)`)
  return React
}

const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v)

/**
 * One selector for every gesture hook: a pointer on the bubble, toolbar, grip,
 * chat input or any button belongs to the UI, never to the character (the
 * shell is pointer-events:none, so the event target is the element *under* the
 * canvas). Keeping this in one place is why a right-click on the input cannot
 * start a head stroke.
 */
const UI_TARGET_SELECTOR = '[data-testid="live2d-speech-bubble"],[data-testid="live2d-toolbar"],[data-testid="live2d-grip"],button,a,input,textarea,[contenteditable="true"]'

export function isUiTarget(event) {
  return Boolean(event?.target?.closest?.(UI_TARGET_SELECTOR))
}

/* ------------------------------------------------------------------ */
/* pure helpers                                                        */
/* ------------------------------------------------------------------ */

export function clampScale(value) {
  const n = Number(value)
  if (!Number.isFinite(n)) return 1
  return clamp(n, SCALE_MIN, SCALE_MAX)
}

/** Continuous wheel zoom: positive deltaY zooms out. */
export function nextScale(scale, deltaY) {
  const base = clampScale(scale)
  const d = Number.isFinite(deltaY) ? deltaY : 0
  return clampScale(base * Math.exp(-d * 0.0015))
}

/**
 * The browser window's *screen* work area (H7).
 *
 * A page can only paint inside its own viewport, so what the screen adds is the
 * part of that viewport which is actually on the monitor: a window dragged half
 * off a secondary display (negative `availLeft`/`availTop` included) would
 * otherwise park the stage in its invisible half. Pure and injectable so a
 * two-screen layout is testable without one.
 *
 * Returns `{ available: false }` when the platform reports nothing usable
 * (jsdom, old WebView, `screen` missing) — callers then keep the plain viewport.
 */
export function screenWorkArea(win) {
  const screen = win && typeof win === 'object' ? win.screen : null
  if (!screen || typeof screen !== 'object') return { available: false }
  const pick = (primary, secondary) => {
    const a = Number(screen[primary])
    if (Number.isFinite(a) && a >= 0) return a
    const b = Number(screen[secondary])
    return Number.isFinite(b) && b > 0 ? b : NaN
  }
  const width = pick('availWidth', 'width')
  const height = pick('availHeight', 'height')
  const x = Number.isFinite(Number(screen.availLeft)) ? Number(screen.availLeft) : 0
  const y = Number.isFinite(Number(screen.availTop)) ? Number(screen.availTop) : 0
  if (!(width > 0) || !(height > 0)) return { available: false }
  return { available: true, x, y, width, height }
}

/**
 * The part of the document viewport that sits on the current screen, in page
 * coordinates (CSS px). `{ left, top, width, height, source }`.
 *
 * `source: 'viewport'` is the safe fallback (single screen, unknown geometry,
 * a browser that hides `screenX` behind a fingerprinting guard).
 */
export function effectiveViewport(win, options = {}) {
  const inner = (value, fallback) => {
    const n = Number(value)
    return Number.isFinite(n) && n > 0 ? n : fallback
  }
  const width = inner(win?.innerWidth, 0)
  const height = inner(win?.innerHeight, 0)
  const plain = { left: 0, top: 0, width, height, source: 'viewport' }
  const area = options.screen ? options.screen : screenWorkArea(win)
  if (!area.available || width <= 0 || height <= 0) return plain
  const screenX = Number(win.screenX)
  const screenY = Number(win.screenY)
  const outerWidth = Number(win.outerWidth)
  const outerHeight = Number(win.outerHeight)
  if (![screenX, screenY, outerWidth, outerHeight].every(Number.isFinite)) return plain
  if (outerWidth <= 0 || outerHeight <= 0) return plain
  // Where the document's (0,0) sits in screen coordinates. The chrome left of
  // and above the viewport is the only unknown, so split it symmetrically on X
  // and assume it is all above on Y (menu/tab/title bars).
  const docLeft = screenX + Math.max(0, (outerWidth - width) / 2)
  const docTop = screenY + Math.max(0, outerHeight - height)
  const left = Math.max(0, area.x - docLeft)
  const top = Math.max(0, area.y - docTop)
  const right = Math.min(width, area.x + area.width - docLeft)
  const bottom = Math.min(height, area.y + area.height - docTop)
  if (!(right > left) || !(bottom > top)) return plain
  if (right - left >= width && bottom - top >= height) return plain
  return { left, top, width: right - left, height: bottom - top, source: 'screen' }
}

/**
 * Clamp a translation so at least `minVisible` px of the character remains
 * inside the viewport. The character is anchored bottom-right (transform
 * origin 100% 100%), so x/y are offsets from the default bottom-right spot.
 */
export function clampPosition(x, y, options = {}) {
  const {
    viewportWidth = 0, viewportHeight = 0,
    width = 0, height = 0,
    scale = 1, margin = EDGE_MARGIN, minVisible = MIN_VISIBLE,
    bounds = null,
  } = options
  const s = clampScale(scale)
  const w = Math.max(1, width * s)
  const h = Math.max(1, height * s)
  // Visible area in page coordinates (H7): the whole viewport by default, or
  // just the slice of it that is on the current screen.
  const area = bounds && Number(bounds.width) > 0 && Number(bounds.height) > 0
    ? { left: Number(bounds.left) || 0, top: Number(bounds.top) || 0, width: Number(bounds.width), height: Number(bounds.height) }
    : { left: 0, top: 0, width: viewportWidth, height: viewportHeight }
  // The anchor belongs to the *layout* (the host sits at the viewport's
  // bottom-right minus the margin); only the allowed range is screen-aware.
  const baseRight = viewportWidth - margin
  const baseBottom = viewportHeight - margin
  let xMin = area.left + minVisible - baseRight
  let xMax = area.left + area.width - minVisible + w - baseRight
  let yMin = area.top + minVisible - baseBottom
  let yMax = area.top + area.height - minVisible + h - baseBottom
  if (xMin > xMax) { const mid = (xMin + xMax) / 2; xMin = xMax = mid }
  if (yMin > yMax) { const mid = (yMin + yMax) / 2; yMin = yMax = mid }
  const cx = Number.isFinite(x) ? x : 0
  const cy = Number.isFinite(y) ? y : 0
  return { x: clamp(cx, xMin, xMax), y: clamp(cy, yMin, yMax) }
}

/**
 * Alpha hit test. `mask` is `{width,height,alpha,bounds}` from the renderer;
 * `bounds` is the screen rect the mask was sampled from. Samples a 3x3
 * neighborhood so antialiased edges still count as the character.
 */
export function pointInMask(mask, screenX, screenY, threshold = MASK_ALPHA_THRESHOLD) {
  if (!mask || !mask.alpha || !mask.bounds) return false
  const b = mask.bounds
  if (!(b.width > 0) || !(b.height > 0)) return false
  if (screenX < b.x || screenX > b.x + b.width || screenY < b.y || screenY > b.y + b.height) return false
  const u = (screenX - b.x) / b.width
  const v = (screenY - b.y) / b.height
  const px = Math.min(mask.width - 1, Math.max(0, Math.floor(u * mask.width)))
  const py = Math.min(mask.height - 1, Math.max(0, Math.floor(v * mask.height)))
  let best = 0
  for (let dy = -1; dy <= 1; dy++) {
    const yy = py + dy
    if (yy < 0 || yy >= mask.height) continue
    const row = yy * mask.width
    for (let dx = -1; dx <= 1; dx++) {
      const xx = px + dx
      if (xx < 0 || xx >= mask.width) continue
      const a = mask.alpha[row + xx]
      if (a > best) best = a
      if (best >= threshold) return true
    }
  }
  return best >= threshold
}

/** Screen point -> gaze vector in [-1, 1] (y down), centre = (0, 0). */
export function gazePoint(screenX, screenY, bounds) {
  if (!bounds || !(bounds.width > 0) || !(bounds.height > 0)) return { nx: 0, ny: 0 }
  return {
    nx: clamp(((screenX - bounds.x) / bounds.width) * 2 - 1, -1, 1),
    ny: clamp(((screenY - bounds.y) / bounds.height) * 2 - 1, -1, 1),
  }
}

/**
 * One damping step toward `target` (per rAF frame). `k` is the fraction of
 * the remaining distance covered per call; 0.18 at 60 fps reaches <1 % in
 * ~25 frames, and the 3 s idle return is <0.01 after 180 frames.
 */
export function dampGaze(current, target, k = GAZE_DAMPING) {
  const c = {
    nx: Number.isFinite(current?.nx) ? current.nx : 0,
    ny: Number.isFinite(current?.ny) ? current.ny : 0,
  }
  const t = {
    nx: Number.isFinite(target?.nx) ? target.nx : 0,
    ny: Number.isFinite(target?.ny) ? target.ny : 0,
  }
  const f = Number.isFinite(k) ? clamp(k, 0, 1) : GAZE_DAMPING
  return { nx: c.nx + (t.nx - c.nx) * f, ny: c.ny + (t.ny - c.ny) * f }
}

/* ------------------------------------------------------------------ */
/* S5b interaction wiring (pure: no DOM, no React)                     */
/* ------------------------------------------------------------------ */

/** Zones where a right-button drag is a head stroke. */
export const STROKE_ZONES = Object.freeze(['head', 'faceLeft', 'faceRight'])

/** Holding this long during a stroke flushes the cheeks (S5-AC8). */
export const STROKE_BLUSH_MS = 3000

/**
 * Release tiers: how long the head was stroked → reaction (owner: 3 s / 8 s /
 * 20 s). `content` names the stroke.txt line family, `mood` the recipe; the
 * 摸后* moods already include the 脸红 overlay, `flash` adds the extra flush.
 */
export const STROKE_TIERS = Object.freeze([
  Object.freeze({ tier: 1, minMs: 0, content: '抚摸头1', mood: '摸后失落', flash: false }),
  Object.freeze({ tier: 2, minMs: 3000, content: '抚摸头2', mood: '摸后不舍', flash: true }),
  Object.freeze({ tier: 3, minMs: 8000, content: '抚摸头3', mood: '摸后腻歪', flash: true }),
  Object.freeze({ tier: 4, minMs: 20000, content: '抚摸头4', mood: '摸后融化', flash: true }),
])

/** Pick the release tier for a stroke duration in ms. */
export function strokeTierFor(ms) {
  const value = Number(ms)
  const elapsed = Number.isFinite(value) ? Math.max(0, value) : 0
  let tier = STROKE_TIERS[0]
  for (const item of STROKE_TIERS) {
    if (elapsed >= item.minMs) tier = item
  }
  return tier
}

/** Left click / touch: only the primary button may ever become a tap. */
export function isPrimaryTapPointer(event) {
  if (!event) return false
  if (event.pointerType !== 'mouse') return true
  return event.button === 0
}

/** Right mouse button starts a head stroke; touch/pen never do. */
export function isStrokePointer(event) {
  return Boolean(event) && event.pointerType === 'mouse' && event.button === 2
}

/**
 * What the client does for one interaction state-machine event. Pure and
 * declarative, so `test/interaction-wiring.test.mjs` can verify the mapping
 * without a DOM: each call names `target` (`behavior` / `renderer` /
 * `content` / `client`) plus the method and args the client invokes.
 *
 * `content` calls mean "pick a named line"; the client resolves them with
 * `interactionLineFor()` (touch.txt first, then hover.txt).
 */
export function interactionCallsFor(event) {
  if (!event || typeof event.type !== 'string') return []
  if (event.type === 'mood') {
    if (!event.name) return []
    const moodEvent = { type: 'mood', name: event.name }
    if (event.direction === 'left' || event.direction === 'right') moodEvent.direction = event.direction
    if (event.pushed) moodEvent.pushed = true
    return [
      { target: 'behavior', method: 'handle', args: [{ type: 'mood', name: event.name }] },
      { target: 'renderer', method: 'performanceEvent', args: [moodEvent] },
      { target: 'content', method: 'line', args: [{ name: event.name }] },
    ]
  }
  if (event.type === 'flash') {
    if (!event.name) return []
    return [{
      target: 'renderer',
      method: 'performanceEvent',
      args: [{ type: 'flash', name: event.name, ms: Number.isFinite(event.ms) ? event.ms : 3000 }],
    }]
  }
  if (event.type === 'outfit') {
    if (!event.name) return []
    return [{
      target: 'renderer',
      method: 'setOutfit',
      args: [{ [event.name]: Number.isFinite(event.value) ? event.value : 0 }],
    }]
  }
  if (event.type === 'gesture') {
    if (!event.name) return []
    return [{
      target: 'renderer',
      method: 'performanceEvent',
      args: [{ type: 'gesture', name: event.name, holdMs: Number.isFinite(event.holdMs) ? event.holdMs : 2400 }],
    }]
  }
  if (event.type === 'notice' && event.name === 'dragEnd') {
    const sway = Number.isFinite(event.sway) ? event.sway
      : Number.isFinite(event.intensity) ? event.intensity : 0
    const calls = []
    if (sway > 0.02) calls.push({ target: 'renderer', method: 'applyViewSway', args: [sway] })
    calls.push({ target: 'client', method: 'showNotice', args: [{ source: 'drag', sway }] })
    return calls
  }
  // `tap` is counted by the client itself; dragStart/hover notices need no
  // extra bubble (the hover mood owns its line).
  return []
}

/** One named content line (weighted, deterministic with an injected random). */
export function pickNamedContent(content, kind, name, ctx = {}, random = Math.random) {
  if (!content || typeof content.candidates !== 'function' || !name) return null
  const pool = content.candidates(kind, ctx).filter((row) => row && row.name === name)
  if (!pool.length) return null
  const weights = pool.map((row) => (Number(row.weight) > 0 ? Number(row.weight) : 1))
  const total = weights.reduce((sum, value) => sum + value, 0)
  let left = clamp(Number(random()) || 0, 0, 0.999999) * total
  for (let index = 0; index < pool.length; index += 1) {
    left -= weights[index]
    if (left < 0) return normaliseContentRow(pool[index])
  }
  return normaliseContentRow(pool[pool.length - 1])
}

function normaliseContentRow(row) {
  return {
    text: row.text,
    cue: row.cue ?? null,
    prop: row.prop ?? null,
    seconds: row.seconds ?? null,
    name: row.name ?? null,
    kind: row.kind,
  }
}

/**
 * Line for a mood/zone: touch.txt carries the tap reactions (摸头/戳脸/…),
 * hover.txt the hover reactions (悬停头/…) and stroke.txt the head-stroke
 * levels (抚摸头1–4). Returns null when no file has a line for this name (the
 * client then falls back to its short TAP_LINES).
 */
export function interactionLineFor(content, name, ctx = {}, random = Math.random) {
  if (!content || !name) return null
  return pickNamedContent(content, 'touch', name, ctx, random)
    || pickNamedContent(content, 'hover', name, ctx, random)
    || pickNamedContent(content, 'stroke', name, ctx, random)
}

/**
 * Pure tap recognizer (no DOM). Drag priority: a pointer only becomes a tap
 * when it moves < `threshold` px and the press lasts < `maxDurationMs`.
 * `regionFor(x, y)` is injected so tests do not need a renderer.
 */
export function createTapTracker(options = {}) {
  const threshold = Number.isFinite(options.threshold) ? options.threshold : TAP_MOVE_THRESHOLD
  const maxDurationMs = Number.isFinite(options.maxDurationMs) ? options.maxDurationMs : TAP_MAX_DURATION_MS
  const regionFor = typeof options.regionFor === 'function' ? options.regionFor : () => null
  const clock = typeof options.now === 'function' ? options.now : () => Date.now()
  let down = null
  const tracker = {
    enabled: options.enabled !== false,
    start(pointerId, x, y, t = clock()) {
      if (!tracker.enabled) return false
      down = { pointerId, x, y, t, moved: false }
      return true
    },
    move(pointerId, x, y) {
      if (!down || down.pointerId !== pointerId) return false
      if (Math.hypot(x - down.x, y - down.y) >= threshold) down.moved = true
      return down.moved
    },
    cancel(pointerId) {
      if (down && down.pointerId === pointerId) down = null
    },
    end(pointerId, x, y, t = clock()) {
      if (!down || down.pointerId !== pointerId) return null
      const start = down
      down = null
      if (!tracker.enabled) return null
      const dx = x - start.x
      const dy = y - start.y
      const dist = Math.hypot(dx, dy)
      const durationMs = t - start.t
      if (dist >= threshold || durationMs > maxDurationMs) return null
      const region = regionFor(x, y)
      if (!region) return null
      // S8: no legacy `cue` — the client drives interactions by zone
      // (`interaction.tap(zone)`); a dead cue table only invited drift.
      return { region, x, y, dx, dy, distance: dist, durationMs }
    },
    snapshot() {
      return down ? { ...down } : null
    },
  }
  return tracker
}

/**
 * Single-vs-double tap decision (pure). Returns `{ kind, next }`:
 *   - `single`: remember this tap as `next`;
 *   - `double`: it matches `prev` (same region, <= window, within radius) and
 *     clears `next` so a third click starts a new pair;
 *   - `none`: no tap at all.
 * Kept here so the double-click rule is testable without a DOM (the hook only
 * wires the events; the callback identities never live in the effect deps).
 */
export function tapGestureFor(prev, tap, now, options = {}) {
  const windowMs = Number.isFinite(options.doubleTapMs) && options.doubleTapMs >= 0
    ? options.doubleTapMs
    : TAP_DOUBLE_MS
  const radius = Number.isFinite(options.radius) && options.radius >= 0
    ? options.radius
    : TAP_DOUBLE_RADIUS
  if (!tap) return { kind: 'none', next: prev || null }
  const at = Number.isFinite(now) ? now : Date.now()
  if (prev && Number.isFinite(prev.at) && at - prev.at <= windowMs
    && Math.hypot(tap.x - prev.x, tap.y - prev.y) <= radius
    && tap.region === prev.region) {
    return { kind: 'double', next: null }
  }
  return { kind: 'single', next: { at, x: tap.x, y: tap.y, region: tap.region } }
}

/**
 * Tap suppression after a desktop window drag (pure). `onWindowDrag` fires on
 * a 4–6 px move, which is *below* `TAP_MOVE_THRESHOLD`; without this gate that
 * wobble would also end as a tap. Entries expire after `ttlMs` so a missing
 * `pointerup` (window drag steals it) can never eat a later click.
 */
export function createDragGate(options = {}) {
  const ttlMs = Number.isFinite(options.ttlMs) && options.ttlMs > 0 ? options.ttlMs : 1500
  const clock = typeof options.now === 'function' ? options.now : () => Date.now()
  const entries = new Map()
  const prune = () => {
    const at = clock()
    for (const [pointerId, stamp] of entries) {
      if (!(at - stamp <= ttlMs)) entries.delete(pointerId)
    }
  }
  return {
    suppress(pointerId) {
      entries.set(pointerId, clock())
      return pointerId
    },
    isSuppressed(pointerId) {
      prune()
      return entries.has(pointerId)
    },
    release(pointerId) {
      entries.delete(pointerId)
    },
    clear() {
      entries.clear()
    },
    size() {
      prune()
      return entries.size
    },
  }
}

/**
 * `fpsCap` frame gate (pure). The desktop page sets 60 while she talks, 30
 * when idle and 10 while hidden; `stage.js` owns the decision so Web (cap 0)
 * keeps rendering every rAF.
 *
 * `step(now)` returns `{ render, dtMs }`. `dtMs` is the engine time banked
 * since the previous *rendered* frame, so a capped stage still animates at
 * wall-clock speed instead of slowing down. `pause()`/`resume()` implement
 * `document.hidden`: paused frames render nothing and never bank time;
 * `resume()` renders one immediate frame (`dtMs: 0`) so she reappears at once.
 */
export function createFrameGate(options = {}) {
  const toCap = (value) => {
    const n = Number(value)
    return Number.isFinite(n) && n > 0 ? n : 0
  }
  const EPSILON_MS = 1e-6
  let fpsCap = toCap(options.fpsCap)
  let intervalMs = fpsCap > 0 ? 1000 / fpsCap : 0
  let lastAt = null
  let pendingMs = 0
  let paused = false
  let forceNext = false
  return {
    get fpsCap() { return fpsCap },
    get intervalMs() { return intervalMs },
    isPaused() { return paused },
    setFpsCap(value) {
      fpsCap = toCap(value)
      intervalMs = fpsCap > 0 ? 1000 / fpsCap : 0
      return fpsCap
    },
    reset(now) {
      lastAt = Number.isFinite(now) ? now : null
      pendingMs = 0
      paused = false
      forceNext = false
      return this
    },
    pause() {
      if (paused) return false
      paused = true
      pendingMs = 0
      forceNext = false
      return true
    },
    resume(now) {
      paused = false
      lastAt = Number.isFinite(now) ? now : null
      pendingMs = 0
      forceNext = true
      return true
    },
    step(now) {
      if (paused || !Number.isFinite(now)) return { render: false, dtMs: 0 }
      if (lastAt === null) {
        lastAt = now
        return { render: true, dtMs: 0 }
      }
      if (forceNext) {
        forceNext = false
        lastAt = now
        return { render: true, dtMs: 0 }
      }
      const delta = Math.max(0, now - lastAt)
      lastAt = now
      pendingMs += delta
      // Keep the engine clock honest: a skipped frame banks its time for the
      // next rendered one. A 60 Hz display with cap 30 therefore renders every
      // other frame at dtMs ~= 33.3 ms, not half-speed motion.
      if (intervalMs > 0 && pendingMs < intervalMs - EPSILON_MS) return { render: false, dtMs: 0 }
      const dtMs = pendingMs
      pendingMs = 0
      return { render: true, dtMs }
    },
  }
}

/** Bubble anchor above the head; flips below when there is no room. */
export function anchorForBounds(bounds, viewport, options = {}) {
  const { gap = 10, bubbleHeight = 150, minX = 80 } = options
  const vw = Math.max(1, viewport?.width || 0)
  const vh = Math.max(1, viewport?.height || 0)
  if (!bounds) return { x: Math.round(vw / 2), y: Math.round(vh * 0.4), placement: 'top' }
  const x = clamp(bounds.x + bounds.width / 2, minX, Math.max(minX, vw - minX))
  const above = bounds.y - gap
  if (above >= bubbleHeight) return { x, y: above, placement: 'top' }
  return { x, y: bounds.y + bounds.height + gap, placement: 'bottom' }
}

/** A full desktop bubble is at most six lines: 6*20 + 22 = 142 ≈ 150 px. */
export const DESKTOP_BUBBLE_MAX_HEIGHT = 150
/** One-line bubble (46) + tail (12) + viewport margin (8): the minimum that fits above. */
export const DESKTOP_BUBBLE_TOP_MIN = 64
/** Head ends around 32 % down the model (`face` sits at y ≈ bounds.y + h*0.32). */
export const DESKTOP_HEAD_BOTTOM_RATIO = 0.32

/**
 * Desktop speech-bubble anchor (AC2). The desktop window is only slightly
 * taller than the model (e.g. viewport 384x540, model y=46 h=467), so the Web
 * rule (`useBubbleAnchor` passes `bubbleHeight: 1`) always says "top". The
 * bubble then cannot fit above, `placeBubble` flips it to `bottom` at the same
 * hair-top anchor and the body lands over the hair with the tail at the TOP
 * pointing away from the head ("气泡是反的").
 *
 * Desktop rules:
 *  - room for a full bubble above -> Web-like top anchor (tail at the bottom
 *    edge, pointing down at the head);
 *  - room for only a short bubble -> still prefer top, but carry a `fallback`
 *    anchor below the face so long replies never flip over the hair;
 *  - no room above -> anchor below the face (`headBottom`, ~32 % of the model
 *    height) with placement `bottom`: the body starts under the face and the
 *    tail sits on the top edge, pointing up at the head.
 */
export function bubbleAnchorForBounds(bounds, viewport, options = {}) {
  const {
    gap = 10,
    minX = 80,
    bubbleHeight = DESKTOP_BUBBLE_MAX_HEIGHT,
    topMin = DESKTOP_BUBBLE_TOP_MIN,
    headBottomRatio = DESKTOP_HEAD_BOTTOM_RATIO,
  } = options
  const vw = Math.max(1, viewport?.width || 0)
  const vh = Math.max(1, viewport?.height || 0)
  if (!bounds) return { x: Math.round(vw / 2), y: Math.round(vh * 0.4), placement: 'top' }
  const x = clamp(bounds.x + bounds.width / 2, minX, Math.max(minX, vw - minX))
  const above = bounds.y - gap
  // Below the face: still inside the head/body silhouette, never over the hair.
  const below = {
    x,
    y: bounds.y + Math.max(0, bounds.height) * headBottomRatio,
    placement: 'bottom',
  }
  if (above >= bubbleHeight) return { x, y: above, placement: 'top' }
  if (above >= topMin) return { x, y: above, placement: 'top', fallback: below }
  return below
}

/** Validate persisted state; anything odd falls back to defaults. */
export function parseStageState(raw) {
  const fallback = { x: 0, y: 0, scale: 1 }
  if (raw == null) return fallback
  let data
  try {
    data = typeof raw === 'string' ? JSON.parse(raw) : raw
  } catch {
    return fallback
  }
  if (!data || typeof data !== 'object') return fallback
  return {
    x: Number.isFinite(data.x) ? data.x : 0,
    y: Number.isFinite(data.y) ? data.y : 0,
    scale: clampScale(data.scale),
  }
}

export function serializeStageState(state) {
  return JSON.stringify({ v: 1, x: Math.round(state.x || 0), y: Math.round(state.y || 0), scale: clampScale(state.scale) })
}

export function stageTransformStyle(x, y, scale) {
  return {
    transform: `translate3d(${Math.round(x)}px, ${Math.round(y)}px, 0) scale(${clampScale(scale)})`,
    transformOrigin: '100% 100%',
    willChange: 'transform',
  }
}

export const STAGE_SHELL_STYLE = Object.freeze({
  position: 'fixed',
  inset: 0,
  overflow: 'hidden',
  pointerEvents: 'none',
  zIndex: 40,
})

/**
 * Host geometry + chrome for one Stage variant (pure). The Web stage keeps the
 * pre-B1 480x720 bottom-right box and its toolbar/panels/grip; the desktop page
 * asks for `fill` (the window *is* the canvas) and `desktop` (no internal
 * scale/pan UI — the shell owns the window, the desktop page owns the zoom).
 */
export function stageLayout({ fill = false, desktop = false, compact = false } = {}) {
  // Desktop implies fill: the shell window *is* the canvas, so B2 may pass just
  // `desktop` and still get the 100%x100% host.
  const useFill = Boolean(fill || desktop)
  const hostStyle = useFill
    ? { position: 'fixed', inset: 0, width: '100%', height: '100%' }
    : {
      position: 'absolute',
      right: compact ? 12 : 24,
      bottom: compact ? 84 : 120,
      width: compact ? 300 : 480,
      height: compact ? 450 : 720,
    }
  return {
    hostStyle,
    showToolbar: !desktop,
    showPanels: !desktop,
    showGrip: !desktop,
  }
}

export const STAGE_STORAGE_KEY = STORAGE_KEY
export const STAGE_LIMITS = Object.freeze({ SCALE_MIN, SCALE_MAX, EDGE_MARGIN, MIN_VISIBLE })

/* ------------------------------------------------------------------ */
/* hooks                                                               */
/* ------------------------------------------------------------------ */

function loadStored() {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return { x: 0, y: 0, scale: 1 }
    return parseStageState(window.localStorage.getItem(STORAGE_KEY))
  } catch {
    return { x: 0, y: 0, scale: 1 }
  }
}

function store(value) {
  try {
    window.localStorage?.setItem(STORAGE_KEY, serializeStageState(value))
  } catch {}
}

/**
 * @param {{current: HTMLElement|null}} hostRef character host element
 * @param {{getMask?: () => any, enabled?: boolean,
 *          onDragStart?: (drag: {x:number,y:number})=>void,
 *          onDragEnd?: (drag: {dx:number,dy:number,ms:number})=>void,
 *          desktop?: boolean, onWindowDrag?: ()=>void,
 *          dragGate?: ReturnType<typeof createDragGate>}} options
 *
 * `desktop` (B1) turns this hook into a pure hit-test: no localStorage, no
 * clamp, no internal pan/zoom, no wheel — x/y/scale stay `{0,0,1}` because the
 * OS window is the position and the desktop page owns the zoom. A left press
 * on the character that moves >= `WINDOW_DRAG_THRESHOLD` reports
 * `onWindowDrag()` exactly once and then leaves the gesture to the shell;
 * `dragGate` suppresses the tap that the 4–6 px window would otherwise be.
 */
export function useStageTransform(hostRef, {
  getMask,
  enabled = true,
  onDragStart,
  onDragEnd,
  desktop = false,
  onWindowDrag = null,
  dragGate = null,
} = {}) {
  const { useState, useRef, useEffect, useCallback, useMemo } = needReact('useStageTransform')
  const [transform, setTransform] = useState(() => (desktop ? IDENTITY_STAGE : loadStored()))
  const [adjusting, setAdjustingState] = useState(false)
  const transformRef = useRef(transform)
  const maskRef = useRef(null)
  const dragRef = useRef(null)
  const pinchRef = useRef(null)
  const windowDragRef = useRef(null)
  const pointersRef = useRef(new Map())
  const saveTimer = useRef(0)
  // Drag callbacks change identity every render; the window listeners read them
  // through these refs so a re-render never re-binds the gesture handlers.
  const dragCbRef = useRef({ onDragStart, onDragEnd })
  dragCbRef.current = { onDragStart, onDragEnd }
  const windowCbRef = useRef(onWindowDrag)
  windowCbRef.current = onWindowDrag
  const gateRef = useRef(dragGate)
  gateRef.current = dragGate

  transformRef.current = transform

  const persist = useCallback((next) => {
    // Desktop state belongs to the shell (%APPDATA%), never to this page.
    if (desktop) return
    window.clearTimeout(saveTimer.current)
    saveTimer.current = window.setTimeout(() => store(next), 160)
  }, [desktop])

  const commit = useCallback((next) => {
    // Desktop: the transform is fixed; the desktop page scales via fit_window.
    if (desktop) {
      transformRef.current = IDENTITY_STAGE
      return IDENTITY_STAGE
    }
    const host = hostRef.current
    const rect = host?.getBoundingClientRect()
    const baseW = host?.offsetWidth || Math.round(rect?.width || 0)
    const baseH = host?.offsetHeight || Math.round(rect?.height || 0)
    // H7: clamp against the on-screen slice of the viewport, so a window half
    // dragged off a (possibly negative-origin) secondary screen cannot hide
    // the fish in its invisible half.
    const clamped = clampPosition(next.x, next.y, {
      viewportWidth: window.innerWidth,
      viewportHeight: window.innerHeight,
      width: baseW,
      height: baseH,
      scale: next.scale,
      bounds: effectiveViewport(window),
    })
    const value = { ...next, ...clamped, scale: clampScale(next.scale) }
    transformRef.current = value
    setTransform(value)
    persist(value)
    return value
  }, [hostRef, persist, desktop])

  const setAdjusting = useCallback((on) => {
    setAdjustingState(Boolean(on))
  }, [])

  useEffect(() => {
    if (!enabled || typeof window === 'undefined') return
    const refresh = (force = false) => {
      try {
        const mask = getMask?.(force)
        if (mask) maskRef.current = mask
      } catch {}
    }
    const id = window.setInterval(() => refresh(false), MASK_POLL_MS)
    refresh(true)
    return () => window.clearInterval(id)
  }, [enabled, getMask])

  useEffect(() => {
    if (!enabled || typeof window === 'undefined') return

    const hostHit = (sx, sy) => {
      const host = hostRef.current
      if (!host) return false
      const rect = host.getBoundingClientRect()
      return sx >= rect.left && sx <= rect.right && sy >= rect.top && sy <= rect.bottom
    }

    const hit = (sx, sy) => {
      if (adjusting) return true
      // Desktop: a forced re-read costs ~370 ms on software WebGL and pushed a
      // real double click past the 320 ms threshold. The cached mask (<=250 ms
      // old, and the shell's own hit thread uses the page's 4 Hz upload) is
      // plenty for a click; only the Web path still forces on demand.
      const fresh = getMask?.(desktop ? false : true)
      if (fresh) maskRef.current = fresh
      const mask = maskRef.current
      if (mask) return pointInMask(mask, sx, sy)
      // Desktop: never fall back to the host box — with `fill` that would make
      // the whole window draggable. No mask yet means "not the character".
      return desktop ? false : hostHit(sx, sy)
    }

    const onPointerDown = (event) => {
      if (isUiTarget(event)) return
      if (event.button !== undefined && event.button !== 0 && event.pointerType === 'mouse') return
      pointersRef.current.set(event.pointerId, { x: event.clientX, y: event.clientY })
      // Refresh the mask synchronously so a drag right after a zoom/drag still
      // hits. Web only: on desktop this force-read blocks the click for ~370 ms
      // and destroys the double-click interval (B1-fix).
      try {
        const fresh = getMask?.(desktop ? false : true)
        if (fresh) maskRef.current = fresh
      } catch {}
      const gestureStarted = Boolean(dragRef.current || pinchRef.current || windowDragRef.current)
      if (!gestureStarted && !hit(event.clientX, event.clientY)) return
      if (desktop) {
        // Desktop: the shell moves the window. Only record a candidate; the
        // move handler reports it once it crosses 4 px, and the tap hook still
        // sees short presses so a click stays a click.
        if (!windowDragRef.current) {
          windowDragRef.current = {
            pointerId: event.pointerId,
            startX: event.clientX,
            startY: event.clientY,
            reported: false,
          }
          event.preventDefault?.()
        }
        return
      }
      if (pointersRef.current.size >= 2) {
        const pts = [...pointersRef.current.values()]
        pinchRef.current = {
          dist: Math.max(1, Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y)),
          scale: transformRef.current.scale,
        }
        dragRef.current = null
        return
      }
      dragRef.current = {
        pointerId: event.pointerId,
        startX: event.clientX,
        startY: event.clientY,
        originX: transformRef.current.x,
        originY: transformRef.current.y,
        startedAt: performance.now(),
        // A press that never moves is a tap, not a stage drag: only report a
        // drag to the client once it actually crosses the tap threshold.
        reported: false,
      }
      // Keep the gesture; do not let the chat below start a text selection.
      event.preventDefault?.()
    }

    const onPointerMove = (event) => {
      if (pointersRef.current.has(event.pointerId)) {
        pointersRef.current.set(event.pointerId, { x: event.clientX, y: event.clientY })
      }
      if (desktop) {
        const win = windowDragRef.current
        if (!win || win.pointerId !== event.pointerId) return
        const dx = event.clientX - win.startX
        const dy = event.clientY - win.startY
        if (!win.reported && Math.hypot(dx, dy) >= WINDOW_DRAG_THRESHOLD) {
          win.reported = true
          // 4–6 px is below the tap threshold: remember this pointer so the
          // release does not also produce a tap.
          try { gateRef.current?.suppress?.(win.pointerId) } catch {}
          windowCbRef.current?.()
        }
        event.preventDefault?.()
        return
      }
      if (pinchRef.current && pointersRef.current.size >= 2) {
        const pts = [...pointersRef.current.values()]
        const dist = Math.max(1, Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y))
        const scale = clampScale(pinchRef.current.scale * (dist / pinchRef.current.dist))
        commit({ ...transformRef.current, scale })
        return
      }
      const drag = dragRef.current
      if (!drag || drag.pointerId !== event.pointerId) return
      const dx = event.clientX - drag.startX
      const dy = event.clientY - drag.startY
      const next = {
        x: drag.originX + dx,
        y: drag.originY + dy,
        scale: transformRef.current.scale,
      }
      commit(next)
      if (!drag.reported && Math.hypot(dx, dy) >= TAP_MOVE_THRESHOLD) {
        drag.reported = true
        dragCbRef.current.onDragStart?.({ x: event.clientX, y: event.clientY })
      }
      event.preventDefault?.()
    }

    const endPointer = (event) => {
      pointersRef.current.delete(event.pointerId)
      if (pointersRef.current.size < 2) pinchRef.current = null
      // Desktop: never release the drag gate here — the tap hook owns that
      // pointerup and checks the gate before it can emit a tap.
      if (windowDragRef.current?.pointerId === event.pointerId) windowDragRef.current = null
      const drag = dragRef.current
      if (drag?.pointerId === event.pointerId) {
        dragRef.current = null
        if (drag.reported) {
          dragCbRef.current.onDragEnd?.({
            dx: event.clientX - drag.startX,
            dy: event.clientY - drag.startY,
            ms: Math.max(0, performance.now() - drag.startedAt),
          })
        }
      }
    }

    const onWheel = (event) => {
      // Desktop zoom is the desktop page's wheel handler + fit_window; doing it
      // here too would apply the scale twice.
      if (desktop) return
      if (isUiTarget(event)) return
      const overCharacter = hit(event.clientX, event.clientY) || hostHit(event.clientX, event.clientY)
      if (!overCharacter && !event.ctrlKey) return
      event.preventDefault()
      const scale = nextScale(transformRef.current.scale, event.deltaY)
      commit({ ...transformRef.current, scale })
    }

    const onVisibility = () => {
      if (document.hidden) {
        dragRef.current = null
        pinchRef.current = null
        windowDragRef.current = null
        pointersRef.current.clear()
      }
    }

    const opts = { passive: false, capture: true }
    window.addEventListener('pointerdown', onPointerDown, opts)
    window.addEventListener('pointermove', onPointerMove, { passive: false, capture: true })
    window.addEventListener('pointerup', endPointer, true)
    window.addEventListener('pointercancel', endPointer, true)
    if (!desktop) window.addEventListener('wheel', onWheel, opts)
    document.addEventListener('visibilitychange', onVisibility)
    return () => {
      window.removeEventListener('pointerdown', onPointerDown, opts)
      window.removeEventListener('pointermove', onPointerMove, { passive: false, capture: true })
      window.removeEventListener('pointerup', endPointer, true)
      window.removeEventListener('pointercancel', endPointer, true)
      if (!desktop) window.removeEventListener('wheel', onWheel, opts)
      document.removeEventListener('visibilitychange', onVisibility)
    }
  }, [enabled, adjusting, hostRef, commit, desktop])

  useEffect(() => {
    if (desktop || typeof window === 'undefined') return
    const onResize = () => {
      const cur = transformRef.current
      commit(cur)
    }
    window.addEventListener('resize', onResize)
    return () => window.removeEventListener('resize', onResize)
  }, [commit, desktop])

  useEffect(() => {
    // Persisted offsets may be stale after a viewport resize while closed.
    // Desktop never persists or clamps, so there is nothing to restore.
    if (desktop) return
    const host = hostRef.current
    if (!host || !host.offsetWidth) return
    commit(transformRef.current)
  }, [commit, hostRef, desktop])

  useEffect(() => () => window.clearTimeout(saveTimer.current), [])

  const zoomBy = useCallback((factor) => {
    commit({ ...transformRef.current, scale: transformRef.current.scale * factor })
  }, [commit])

  const zoomIn = useCallback(() => zoomBy(1.12), [zoomBy])
  const zoomOut = useCallback(() => zoomBy(1 / 1.12), [zoomBy])
  const reset = useCallback(() => commit({ x: 0, y: 0, scale: 1 }), [commit])

  const style = useMemo(() => ({ ...STAGE_SHELL_STYLE }), [])
  const hostStyle = useMemo(() => ({
    position: 'fixed',
    right: EDGE_MARGIN,
    bottom: EDGE_MARGIN,
    pointerEvents: 'none',
  }), [])
  const innerStyle = useMemo(
    () => stageTransformStyle(transform.x, transform.y, transform.scale),
    [transform.x, transform.y, transform.scale],
  )

  const gripStyle = useMemo(() => ({
    position: 'fixed',
    right: 0,
    bottom: 0,
    width: 24,
    height: 24,
    pointerEvents: 'auto',
    cursor: 'grab',
    opacity: adjusting ? 0.9 : 0.35,
    touchAction: 'none',
  }), [adjusting])
  const gripProps = useMemo(() => ({
    onPointerDown: (event) => {
      event.stopPropagation()
      event.preventDefault()
      setAdjusting(!adjusting)
    },
    role: 'button',
    tabIndex: -1,
    'aria-label': '调整 Live2D 舞台位置',
    title: '调整舞台',
  }), [adjusting, setAdjusting])

  return {
    x: transform.x,
    y: transform.y,
    scale: transform.scale,
    style,
    hostStyle,
    innerStyle,
    gripStyle,
    gripProps,
    zoomIn,
    zoomOut,
    reset,
    adjusting,
    setAdjusting,
    maskRef,
    transformRef,
  }
}

/**
 * Global pointer gaze with rAF damping. Idle for `idleDelayMs` (default 3 s)
 * returns the eyes to the chat area; reduced-motion users get direct mapping.
 */
export function useGaze(rendererRef, hostRef, { enabled = true, idleDelayMs = 2600, idleTarget } = {}) {
  const { useEffect, useRef } = needReact('useGaze')
  // 2.6 s idle delay + the 0.18 damping (~0.3 s) returns to neutral inside
  // 3 s, matching the N4.1 acceptance "离开 3s 回正" (not "look at chat").
  const idleNx = Number.isFinite(idleTarget?.nx) ? idleTarget.nx : 0
  const idleNy = Number.isFinite(idleTarget?.ny) ? idleTarget.ny : 0
  const idleRef = useRef({ nx: idleNx, ny: idleNy })
  idleRef.current = { nx: idleNx, ny: idleNy }
  const targetRef = useRef({ nx: 0, ny: 0 })
  const currentRef = useRef({ nx: 0, ny: 0 })
  // When the pointer is idle the motion layer owns the eyes (saccades);
  // `setGazeActive(false)` hands control back without writing a centre gaze.
  const activeRef = useRef(false)
  const rafRef = useRef(0)
  const idleTimer = useRef(0)
  const runningRef = useRef(false)

  useEffect(() => {
    if (!enabled || typeof window === 'undefined') return
    const reduce = window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches === true
    const renderer = () => rendererRef?.current

    const push = () => {
      const r = renderer()
      if (!r?.setGaze) return
      if (!activeRef.current) {
        r.setGazeActive?.(false)
        return
      }
      const c = currentRef.current
      r.setGazeActive?.(true)
      r.setGaze(c.nx, c.ny, 1)
    }

    const step = () => {
      const t = targetRef.current
      const next = dampGaze(currentRef.current, t, reduce ? 1 : GAZE_DAMPING)
      currentRef.current = next
      push()
      const done = Math.abs(t.nx - next.nx) < 0.002 && Math.abs(t.ny - next.ny) < 0.002
      if (done) {
        runningRef.current = false
        rafRef.current = 0
        return
      }
      rafRef.current = window.requestAnimationFrame(step)
    }

    const kick = () => {
      if (runningRef.current) return
      runningRef.current = true
      rafRef.current = window.requestAnimationFrame(step)
    }

    const bounds = () => {
      const r = renderer()
      const b = r?.getBounds?.()
      if (b && b.width > 0) return b
      const host = hostRef?.current
      return host ? host.getBoundingClientRect() : null
    }

    const onMove = (event) => {
      activeRef.current = true
      renderer()?.setGazeActive?.(true)
      window.clearTimeout(idleTimer.current)
      idleTimer.current = window.setTimeout(() => {
        activeRef.current = false
        targetRef.current = { ...idleRef.current }
        kick()
      }, idleDelayMs)
      const b = bounds()
      if (!b) return
      const p = gazePoint(event.clientX, event.clientY, b)
      targetRef.current = p
      kick()
    }

    const onLeave = () => {
      window.clearTimeout(idleTimer.current)
      idleTimer.current = window.setTimeout(() => {
        activeRef.current = false
        targetRef.current = { ...idleRef.current }
        kick()
      }, Math.min(idleDelayMs, 1200))
    }

    window.addEventListener('pointermove', onMove, { passive: true })
    document.addEventListener('pointerleave', onLeave)
    window.addEventListener('blur', onLeave)
    return () => {
      window.removeEventListener('pointermove', onMove)
      document.removeEventListener('pointerleave', onLeave)
      window.removeEventListener('blur', onLeave)
      window.clearTimeout(idleTimer.current)
      if (rafRef.current) window.cancelAnimationFrame(rafRef.current)
      rafRef.current = 0
      runningRef.current = false
    }
  }, [enabled, rendererRef, hostRef, idleDelayMs])

  return { targetRef, currentRef }
}

/**
 * Alpha-mask tap interaction (N4.1-7). It never calls preventDefault and never
 * listens on the shell (which is pointer-events:none), so a tap does not block
 * the chat input; a drag of >= 6 px is left to `useStageTransform` and is not
 * reported as a tap.
 *
 * B1 bugfix: the callbacks are read through refs and the effect depends only on
 * `enabled` (+ the stable renderer ref). Before this, `onTap` / `onDoubleTap`
 * were inline lambdas in `client.js`, so *every* re-render tore the effect down
 * and cleared `lastTapRef` — a real double click could never match its first
 * tap. The semantics are unchanged (`tapGestureFor` owns the rule).
 *
 * @param {{current: any}} rendererRef
 * @param {{enabled?: boolean, onTap?: (tap:any)=>void,
 *          onDoubleTap?: (tap:any)=>void, doubleTapMs?: number,
 *          dragGate?: ReturnType<typeof createDragGate>}} options
 */
export function useTapInteraction(rendererRef, {
  enabled = true,
  onTap,
  onDoubleTap,
  doubleTapMs = TAP_DOUBLE_MS,
  dragGate = null,
} = {}) {
  const { useEffect, useRef } = needReact('useTapInteraction')
  const lastTapRef = useRef(null)
  const cbRef = useRef({ onTap, onDoubleTap, doubleTapMs })
  cbRef.current = { onTap, onDoubleTap, doubleTapMs }
  const gateRef = useRef(dragGate)
  gateRef.current = dragGate

  useEffect(() => {
    if (!enabled || typeof window === 'undefined') return
    const tracker = createTapTracker({
      regionFor: (x, y) => {
        try { return rendererRef?.current?.getRegionAt?.(x, y) ?? null } catch { return null }
      },
    })

    const onPointerDown = (event) => {
      if (isUiTarget(event)) return
      if (!isPrimaryTapPointer(event)) return
      // A missed pointerup (the shell stole the gesture) must not eat a later
      // click on the same pointer id.
      gateRef.current?.release?.(event.pointerId)
      tracker.start(event.pointerId, event.clientX, event.clientY)
    }
    const onPointerMove = (event) => {
      tracker.move(event.pointerId, event.clientX, event.clientY)
    }
    const onPointerUp = (event) => {
      const gate = gateRef.current
      if (gate?.isSuppressed?.(event.pointerId)) {
        // Desktop window drag (4–6 px): not a tap. See `createDragGate`.
        gate.release(event.pointerId)
        tracker.cancel(event.pointerId)
        return
      }
      const tap = tracker.end(event.pointerId, event.clientX, event.clientY)
      if (!tap) return
      const { kind, next } = tapGestureFor(lastTapRef.current, tap, Date.now(), {
        doubleTapMs: cbRef.current.doubleTapMs,
      })
      lastTapRef.current = next
      if (kind === 'double') cbRef.current.onDoubleTap?.(tap)
      else if (kind === 'single') cbRef.current.onTap?.(tap)
    }
    const onPointerCancel = (event) => tracker.cancel(event.pointerId)

    window.addEventListener('pointerdown', onPointerDown, { capture: true, passive: true })
    window.addEventListener('pointermove', onPointerMove, { capture: true, passive: true })
    window.addEventListener('pointerup', onPointerUp, { capture: true, passive: true })
    window.addEventListener('pointercancel', onPointerCancel, { capture: true, passive: true })
    return () => {
      window.removeEventListener('pointerdown', onPointerDown, { capture: true })
      window.removeEventListener('pointermove', onPointerMove, { capture: true })
      window.removeEventListener('pointerup', onPointerUp, { capture: true })
      window.removeEventListener('pointercancel', onPointerCancel, { capture: true })
      lastTapRef.current = null
    }
    // Only `enabled` may re-bind the listeners: the callbacks live in `cbRef`.
  }, [enabled, rendererRef])

  return { enabled, lastTapRef }
}

/**
 * Right-button head stroke (S5-AC8). A right-button drag that starts on
 * `head`/`faceLeft`/`faceRight` becomes a continuous `strokeHead` input; the
 * context menu is suppressed only when the pointer is over the model, so the
 * chat bubble and input keep their native menu.
 *
 * Calls `onStrokeStart({zone,x,y,at})` once, `onStrokeMove({nx,ny})` per move
 * and `onStrokeEnd({zone,ms})` on release — the client owns the 3 s / 8 s /
 * 20 s reward tiers. The numbers passed to `strokeHead` are the same normalized
 * model coordinates `gazePoint()` uses (nx right, ny down).
 *
 * @param {{current: any}} rendererRef
 * @param {{enabled?: boolean,
 *          onStrokeStart?: (info:any)=>void,
 *          onStrokeMove?: (info:any)=>void,
 *          onStrokeEnd?: (info:any)=>void}} options
 */
export function useHeadStroke(rendererRef, {
  enabled = true,
  onStrokeStart,
  onStrokeMove,
  onStrokeEnd,
} = {}) {
  const { useEffect, useRef } = needReact('useHeadStroke')
  const activeRef = useRef(null)
  // B1 bugfix: callbacks stay in a ref. They used to be effect dependencies,
  // and `client.js` passes inline lambdas, so any re-render (a streaming
  // bubble re-renders every frame) tore the listeners down mid-hold and fired
  // the cleanup's `strokeHead(active:false)` — the stroke ended after a few
  // hundred ms, so the 3 s / 8 s / 20 s tiers were unreachable. The tier
  // semantics themselves live in `strokeTierFor` and are unchanged.
  const cbRef = useRef({ onStrokeStart, onStrokeMove, onStrokeEnd })
  cbRef.current = { onStrokeStart, onStrokeMove, onStrokeEnd }

  useEffect(() => {
    if (!enabled || typeof window === 'undefined') return
    const renderer = () => rendererRef?.current
    const bounds = () => {
      const b = renderer()?.getBounds?.()
      return b && b.width > 0 && b.height > 0 ? b : null
    }
    const zoneAt = (x, y) => {
      try { return renderer()?.getRegionAt?.(x, y) || null } catch { return null }
    }
    const normalise = (x, y) => {
      const b = bounds()
      if (!b) return { nx: 0, ny: 0 }
      return gazePoint(x, y, b)
    }

    const finish = (event) => {
      const active = activeRef.current
      if (!active) return
      if (event && event.pointerId !== undefined && event.pointerId !== active.pointerId) return
      activeRef.current = null
      const ms = Math.max(0, Date.now() - active.at)
      try { renderer()?.strokeHead?.({ nx: 0, ny: 0, active: false }) } catch {}
      cbRef.current.onStrokeEnd?.({ zone: active.zone, ms, at: active.at })
    }

    const onPointerDown = (event) => {
      if (isUiTarget(event)) return
      if (!isStrokePointer(event)) return
      const zone = zoneAt(event.clientX, event.clientY)
      if (!STROKE_ZONES.includes(zone)) return
      const { nx, ny } = normalise(event.clientX, event.clientY)
      activeRef.current = { pointerId: event.pointerId, zone, at: Date.now() }
      try { renderer()?.strokeHead?.({ nx, ny, active: true }) } catch {}
      // Do not let the chat below select text during a right-button drag.
      event.preventDefault?.()
      cbRef.current.onStrokeStart?.({ zone, x: event.clientX, y: event.clientY, at: activeRef.current.at })
    }

    const onPointerMove = (event) => {
      const active = activeRef.current
      if (!active || event.pointerId !== active.pointerId) return
      const { nx, ny } = normalise(event.clientX, event.clientY)
      try { renderer()?.strokeHead?.({ nx, ny, active: true }) } catch {}
      event.preventDefault?.()
      cbRef.current.onStrokeMove?.({ zone: active.zone, nx, ny })
    }

    const onPointerUp = (event) => {
      if (!activeRef.current) return
      event.preventDefault?.()
      finish(event)
    }

    // The shell is pointer-events:none, so the browser would otherwise open
    // the page menu for a right-drag over the model. Only swallow it when the
    // point is actually on the character (UI targets return early).
    const onContextMenu = (event) => {
      if (isUiTarget(event)) return
      if (!zoneAt(event.clientX, event.clientY)) return
      event.preventDefault()
    }

    const onBlur = () => finish(null)

    window.addEventListener('pointerdown', onPointerDown, { capture: true })
    window.addEventListener('pointermove', onPointerMove, { capture: true, passive: false })
    window.addEventListener('pointerup', onPointerUp, { capture: true, passive: false })
    window.addEventListener('pointercancel', onPointerUp, { capture: true, passive: false })
    window.addEventListener('contextmenu', onContextMenu, { capture: true })
    window.addEventListener('blur', onBlur)
    return () => {
      window.removeEventListener('pointerdown', onPointerDown, { capture: true })
      window.removeEventListener('pointermove', onPointerMove, { capture: true })
      window.removeEventListener('pointerup', onPointerUp, { capture: true })
      window.removeEventListener('pointercancel', onPointerUp, { capture: true })
      window.removeEventListener('contextmenu', onContextMenu, { capture: true })
      window.removeEventListener('blur', onBlur)
      if (activeRef.current) {
        activeRef.current = null
        try { renderer()?.strokeHead?.({ nx: 0, ny: 0, active: false }) } catch {}
      }
    }
    // Only `enabled` may re-bind the listeners: the callbacks live in `cbRef`.
  }, [enabled, rendererRef])

  return { enabled, activeRef }
}

/**
 * Report the zone the pointer rests on (or null), for `interaction.hover()`.
 * Throttled to ~10 Hz because resolving a zone may sample the alpha mask.
 *
 * @param {{current: any}} rendererRef
 * @param {{enabled?: boolean, onChange?: (zone:string|null)=>void}} options
 */
export function useHoverZone(rendererRef, { enabled = true, onChange } = {}) {
  const { useEffect, useRef } = needReact('useHoverZone')
  const currentRef = useRef(null)

  useEffect(() => {
    if (!enabled || typeof window === 'undefined') return
    let lastAt = 0
    let zone = null
    const emit = (next) => {
      if (next === zone) return
      zone = next
      currentRef.current = next
      onChange?.(next)
    }
    const onMove = (event) => {
      const now = performance.now()
      if (now - lastAt < 100) return
      lastAt = now
      if (isUiTarget(event)) {
        emit(null)
        return
      }
      let next = null
      try { next = rendererRef?.current?.getRegionAt?.(event.clientX, event.clientY) || null } catch {}
      emit(next)
    }
    const clear = () => emit(null)
    window.addEventListener('pointermove', onMove, { passive: true })
    document.addEventListener('pointerleave', clear)
    document.addEventListener('visibilitychange', clear)
    window.addEventListener('blur', clear)
    return () => {
      window.removeEventListener('pointermove', onMove)
      document.removeEventListener('pointerleave', clear)
      document.removeEventListener('visibilitychange', clear)
      window.removeEventListener('blur', clear)
      if (zone !== null) onChange?.(null)
      currentRef.current = null
    }
  }, [enabled, rendererRef, onChange])

  return { currentRef }
}

/**
 * Bubble anchor that follows drags/resizes at 10 Hz.
 *
 * `desktop` (AC2) selects `bubbleAnchorForBounds`: the desktop window hugs the
 * model, so the Web rule would always flip the bubble over the hair. The Web
 * path keeps the exact pre-fix call (`bubbleHeight: 1`) and is untouched.
 */
export function useBubbleAnchor(hostRef, rendererRef, { desktop = false } = {}) {
  const { useState, useEffect } = needReact('useBubbleAnchor')
  const [anchor, setAnchor] = useState({ x: 0, y: 0, placement: 'top' })

  useEffect(() => {
    if (typeof window === 'undefined') return
    const compute = () => {
      const r = rendererRef?.current
      let bounds = r?.getBounds?.()
      if (!bounds || !(bounds.width > 0)) {
        bounds = hostRef?.current?.getBoundingClientRect?.() || null
      }
      const viewport = { width: window.innerWidth, height: window.innerHeight }
      const next = desktop
        ? bubbleAnchorForBounds(bounds, viewport)
        : anchorForBounds(bounds, viewport, { bubbleHeight: 1 })
      // Identity compare must also notice the desktop `fallback` anchor
      // (including its y: the model height can change without moving the top).
      const sameFallback = (a, b) => {
        if (Boolean(a) !== Boolean(b)) return false
        if (!a) return true
        return a.x === b.x && a.y === b.y && a.placement === b.placement
      }
      setAnchor((prev) => (
        prev.x === next.x && prev.y === next.y && prev.placement === next.placement
        && sameFallback(prev.fallback, next.fallback)
          ? prev : next
      ))
    }
    compute()
    const id = window.setInterval(compute, 100)
    window.addEventListener('resize', compute)
    return () => {
      window.clearInterval(id)
      window.removeEventListener('resize', compute)
    }
  }, [hostRef, rendererRef, desktop])

  return anchor
}
