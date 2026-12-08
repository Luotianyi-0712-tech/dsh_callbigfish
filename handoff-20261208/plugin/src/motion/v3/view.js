/**
 * View layer — `ViewX/ViewY/ViewRoll/ViewSquash` from DeepFish's body DSL.
 *
 * These four names never name a model parameter: in DeepFish they feed the
 * whole-body matrix (`main.cpp:552-566, 646-651`), which is why `叹气` can make
 * her sag and `吓一跳` can lift her without touching the head. Here they are a
 * camera transform applied by the renderer to the model container, on top of
 * the resize anchor:
 *
 *   width  = 1 + 0.6 * squash        (positive squash flattens her wider)
 *   height = 1 - squash
 *   offset = x/y * modelWidth/Height (x/y are fractions, like DeepFish)
 *   roll   = degrees around the feet
 *
 * The layer only smooths: the body DSL's keyframes are already curved, this is
 * the small 80 ms lag that keeps a snap from reading as a jolt. It is pure JS
 * with a caller-driven clock so the renderer and the tests use the same code.
 */

/** Time constant for the camera follow; DeepFish's matrix has no filter, so
 *  this is deliberately short — it hides frame jitter, not motion. */
export const VIEW_TAU_MS = 80

/** Safe screen-space limits. `吓一跳`/`叹气` stay well inside these. */
export const VIEW_LIMITS = Object.freeze({
  x: 0.12,
  y: 0.12,
  roll: 8,
  squash: 0.12,
})

function clamp(v, lo, hi) { return Math.min(hi, Math.max(lo, v)) }
function num(v, fallback = 0) {
  const n = Number(v)
  return Number.isFinite(n) ? n : fallback
}
/** Smoothstep, the same shape the body tracks use. */
function smoothstep(p) {
  const t = clamp(p, 0, 1)
  return t * t * (3 - 2 * t)
}

const AXES = ['x', 'y', 'roll', 'squash']

function sanitize(target, fallback) {
  const out = {}
  for (const axis of AXES) {
    out[axis] = clamp(num(target?.[axis], fallback?.[axis] ?? 0), -VIEW_LIMITS[axis], VIEW_LIMITS[axis])
  }
  return out
}

export function createView(options = {}) {
  const tau = Math.max(1, num(options.tauMs, VIEW_TAU_MS))
  let target = sanitize(options.target || {}, {})
  let current = { ...target }
  let timeMs = 0

  /** Set the target without advancing the clock. */
  function set(next = {}) {
    target = sanitize(next, target)
    return { ...current }
  }

  /**
   * Advance toward the target and return the smoothed transform.
   * @param {number} dtMs
   * @param {object} [next] new target (a body frame's `view`)
   */
  function tick(dtMs, next) {
    const dt = clamp(num(dtMs, 0), 0, 1000)
    timeMs += dt
    if (next && typeof next === 'object') target = sanitize(next, target)
    const raw = dt > 0 ? 1 - Math.exp(-dt / tau) : 0
    const alpha = smoothstep(raw)
    for (const axis of AXES) {
      current[axis] += (target[axis] - current[axis]) * alpha
      if (Math.abs(target[axis] - current[axis]) < 1e-5) current[axis] = target[axis]
    }
    return { ...current }
  }

  /** Back to rest instantly (renderer switch, resize, `恢复`). */
  function reset() {
    target = { x: 0, y: 0, roll: 0, squash: 0 }
    current = { ...target }
    return { ...current }
  }

  return {
    get timeMs() { return timeMs },
    get target() { return { ...target } },
    get value() { return { ...current } },
    set,
    tick,
    reset,
    snapshot() {
      return { t: timeMs, tauMs: tau, current: { ...current }, target: { ...target } }
    },
  }
}
