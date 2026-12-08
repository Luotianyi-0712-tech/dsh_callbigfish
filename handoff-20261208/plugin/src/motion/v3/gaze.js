/**
 * Gaze state machine — who owns the eyes and the head.
 *
 * Port target is DeepFish `PetWindow.cs:903-940` (follow the cursor, flip the
 * head, go back to centre when the mouse rests) plus the owner's 2026-11 review
 * rules in `docs/port/METHOD.md` §5.4:
 *
 *   tracking  eye + head follow the pointer; a small head tilt keeps it alive;
 *             a fast horizontal sweep (>120 px / 400 ms) shakes the head ±4°
 *             two or three times (0.8–1.2 Hz, at most once per 4 s)
 *   action    a performance / cue owns the body: tracking is paused, the eyes
 *             drift back to the authored look (or straight ahead)
 *   speaking  she looks at the user; only speech nods are allowed on top
 *   idle      eyes centre on the authored look, the ambient layer keeps them
 *             darting (see ambient.js)
 *
 * Transitions: pointer movement → tracking; pointer still for 3 s → idle; an
 * action ends tracking immediately and tracking may only come back 1.5 s after
 * the action ended (owner: "动作结束 1.5 秒后恢复").
 *
 * The module is pure JS with a caller-driven clock: `tick(dtMs)` advances it.
 * It never writes parameters — the engine feeds `eye`/`head` into the composer,
 * which adds them before the slew limit and the physics blacklist.
 */

const TAU = Math.PI * 2

function clamp(v, lo, hi) { return Math.min(hi, Math.max(lo, v)) }

function num(v, fallback = 0) {
  const n = Number(v)
  return Number.isFinite(n) ? n : fallback
}

/**
 * Geometry the owner asked for: head ±3–4° while following, ±4° shake. The eye
 * position is the pointer itself, with Y flipped to match the live calibration
 * in `renderer.js` (`GAZE_CONFIG.eyeSignY = -1`: mouse-up must drive the irises
 * up, not down).
 */
export const GAZE_GEOMETRY = Object.freeze({
  headX: 5,
  headY: 3,
  headTilt: 3.5,
  headLimit: 8,
  eyeScale: 1,
  eyeSignY: -1,
})

/** Exponential follow rates (1/s): eyes arrive first, the head follows. */
export const GAZE_RATES = Object.freeze({ eye: 18, head: 8 })

/** Owner rules: 3 s of a still pointer returns to idle; 1.5 s after an action. */
export const POINTER_IDLE_MS = 3000
export const ACTION_RESUME_MS = 1500

/**
 * Fast sweep: the owner said ">120 px / 400 ms". `PetWindow.cs` maps the cursor
 * to pointer space as `(cursor - head) / 500`, so 120 px is 0.24 in this module's
 * units; callers that already have pixels can pass `{ px }` instead.
 */
export const FAST_MOVE = Object.freeze({
  windowMs: 400,
  px: 120,
  units: 120 / 500,
  pxPerUnit: 500,
})

/** Head shake triggered by a fast sweep: 2.5 cycles at 1 Hz, ±4°, 4 s cooldown. */
export const SHAKE = Object.freeze({
  hz: 1.0,
  cycles: 2.5,
  amp: 4,
  cooldownMs: 4000,
})

const EPS = 0.002

/**
 * @param {object} [options] currently unused overrides kept for symmetry with
 *   the other v3 modules (tests may shrink the rates).
 */
export function createGaze(options = {}) {
  const geometry = { ...GAZE_GEOMETRY, ...(options.geometry || {}) }
  const rates = { ...GAZE_RATES, ...(options.rates || {}) }

  let timeMs = 0
  let pointer = { x: 0, y: 0, present: false, lastMoveAt: -Infinity }
  let samples = []                 // { t, px } inside the fast-sweep window
  let explicitLook = { x: 0, y: 0 }
  let speaking = false
  let actionActive = false
  let recovering = false
  let actionEndedAt = -Infinity
  let shake = null                 // { start, until }
  let shakeCount = 0
  let lastShakeAt = -Infinity
  let nextShakeAt = -Infinity
  let eye = { x: 0, y: 0 }
  let head = { x: 0, y: 0, z: 0 }
  let output = { eye: { x: 0, y: 0 }, head: { x: 0, y: 0, z: 0 } }
  let mode = 'idle'
  let suppressAutonomous = false

  function pointerActive() {
    return pointer.present && timeMs - pointer.lastMoveAt < POINTER_IDLE_MS
  }

  function computeMode() {
    if (actionActive || recovering) return 'action'
    if (speaking) return 'speaking'
    if (pointerActive()) return 'tracking'
    return 'idle'
  }

  function triggerShake() {
    shake = {
      start: timeMs,
      until: timeMs + (SHAKE.cycles / SHAKE.hz) * 1000,
    }
    shakeCount += 1
    lastShakeAt = timeMs
    nextShakeAt = timeMs + SHAKE.cooldownMs
  }

  /** Record one pointer sample and look for a fast horizontal sweep. */
  function notePointer(nx, ny, opts = {}) {
    const x = clamp(num(nx, 0), -1, 1)
    const y = clamp(num(ny, 0), -1, 1)
    const px = Number.isFinite(opts.px) ? Number(opts.px) : x * FAST_MOVE.pxPerUnit
    const moved = !pointer.present || Math.abs(x - pointer.x) > EPS || Math.abs(y - pointer.y) > EPS

    pointer.x = x
    pointer.y = y
    if (!moved) return false

    pointer.present = true
    pointer.lastMoveAt = timeMs
    samples.push({ t: timeMs, px })
    while (samples.length > 1 && timeMs - samples[0].t > FAST_MOVE.windowMs) samples.shift()
    let lo = px
    let hi = px
    for (const sample of samples) {
      lo = Math.min(lo, sample.px)
      hi = Math.max(hi, sample.px)
    }
    const fast = hi - lo > FAST_MOVE.px
    if (!fast) return false
    // Only a tracking head shakes; during an action / speech the body is owned.
    if (computeMode() !== 'tracking') return false
    if (timeMs < nextShakeAt) return false
    triggerShake()
    return true
  }

  /** Explicit look target (cue / pose / thinking) — not a pointer, no shake. */
  function setLook(nx, ny) {
    explicitLook = { x: clamp(num(nx, 0), -1, 1), y: clamp(num(ny, 0), -1, 1) }
    return explicitLook
  }

  function setPointer(nx, ny, opts = {}) {
    return notePointer(nx, ny, opts)
  }

  function setTracking(active) {
    const on = Boolean(active)
    if (on) {
      pointer.present = true
      pointer.lastMoveAt = timeMs
    } else {
      pointer.present = false
    }
    return on
  }

  function setAction(active) {
    const next = Boolean(active)
    if (next) {
      actionActive = true
      recovering = false
    } else if (actionActive) {
      actionActive = false
      recovering = true
      actionEndedAt = timeMs
    }
    return next
  }

  function setSpeaking(on) {
    speaking = Boolean(on)
    return speaking
  }

  function shakeOffset() {
    if (!shake) return 0
    if (timeMs >= shake.until) {
      shake = null
      return 0
    }
    const elapsed = Math.max(0, timeMs - shake.start)
    const u = clamp(elapsed / Math.max(1, shake.until - shake.start), 0, 1)
    const envelope = Math.sin(Math.PI * u)      // starts and ends at 0
    return SHAKE.amp * envelope * Math.sin(TAU * SHAKE.hz * (elapsed / 1000))
  }

  /**
   * @param {number} dtMs
   * @returns {{mode:'tracking'|'idle'|'action'|'speaking',
   *            eye:{x:number,y:number}, head:{x:number,y:number,z:number},
   *            suppressAutonomous:boolean}}
   */
  function tick(dtMs) {
    const dt = clamp(num(dtMs, 0), 0, 1000) / 1000
    timeMs += dt * 1000

    if (recovering && timeMs - actionEndedAt >= ACTION_RESUME_MS) recovering = false
    mode = computeMode()
    suppressAutonomous = mode === 'tracking' || mode === 'action'

    // Target position per state. Idle/speaking keep a small head bias towards
    // the authored look (a pose's look direction should tilt the head a little,
    // not only move the irises); action leaves the head to the performance.
    let eyeTX = explicitLook.x
    let eyeTY = explicitLook.y * geometry.eyeSignY
    let headTX = explicitLook.x * 0.8
    let headTY = explicitLook.y * 0.8
    let headTZ = 0
    if (mode === 'tracking') {
      eyeTX = pointer.x * geometry.eyeScale
      eyeTY = pointer.y * geometry.eyeSignY * geometry.eyeScale
      headTX = pointer.x * geometry.headX
      headTY = pointer.y * geometry.headY
      headTZ = pointer.x * geometry.headTilt + (shake ? 0 : Math.sin((timeMs / 1000) * 0.75) * 1.2)
    } else if (mode === 'action') {
      // The action owns the head; the gaze layer only eases the eyes back.
      headTX = 0
      headTY = 0
      headTZ = 0
    }

    // The shake is added after the base ease: it is already an envelope-shaped,
    // continuous signal, and easing it would shave ~20 % off the ±4° the owner
    // asked for.
    const offset = shakeOffset()

    const eyeEase = 1 - Math.exp(-dt * rates.eye)
    const headEase = 1 - Math.exp(-dt * rates.head)
    eye.x += (clamp(eyeTX, -1, 1) - eye.x) * eyeEase
    eye.y += (clamp(eyeTY, -1, 1) - eye.y) * eyeEase
    head.x = clamp(head.x + (clamp(headTX, -geometry.headLimit, geometry.headLimit) - head.x) * headEase, -geometry.headLimit, geometry.headLimit)
    head.y = clamp(head.y + (clamp(headTY, -geometry.headLimit, geometry.headLimit) - head.y) * headEase, -geometry.headLimit, geometry.headLimit)
    head.z = clamp(head.z + (headTZ - head.z) * headEase, -geometry.headLimit, geometry.headLimit)

    output = {
      eye: { x: eye.x, y: eye.y },
      head: {
        x: clamp(head.x + offset, -geometry.headLimit, geometry.headLimit),
        y: head.y,
        z: head.z,
      },
    }
    return {
      mode,
      eye: { ...output.eye },
      head: { ...output.head },
      suppressAutonomous,
    }
  }

  return {
    get timeMs() { return timeMs },
    get mode() { return computeMode() },
    setPointer,
    setLook,
    setTracking,
    setAction,
    setSpeaking,
    tick,
    snapshot() {
      return {
        t: timeMs,
        mode: computeMode(),
        suppressAutonomous: computeMode() === 'tracking' || computeMode() === 'action',
        eye: { ...output.eye },
        head: { ...output.head },
        baseHead: { ...head },
        pointer: { ...pointer },
        look: { ...explicitLook },
        speaking,
        action: { active: actionActive, recovering, endedAt: actionEndedAt },
        shake: {
          active: Boolean(shake && timeMs < shake.until),
          count: shakeCount,
          lastAt: lastShakeAt,
          nextAt: nextShakeAt,
        },
      }
    },
  }
}
