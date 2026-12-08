/**
 * Damped spring integrator (one axis).
 *
 * Same equation as the old v2 spring module (ported from Project
 * AIRI, MIT):
 *     a = (stiffness * (target - x) - damping * v) / mass
 *
 * Why copy instead of import: the v3 prototype must run in plain Node for
 * tests and inside a Vite page without pulling `plugin/` (read-only for this
 * task). The math is 20 lines; the contract is what matters.
 *
 * Long frames sit between 16 and 50 ms; integrate in 1/120 s sub-steps so a
 * 6 fps device still gets a stable (if coarse) spring.
 */
export const SPRING_MAX_DT = 0.05
export const SPRING_MAX_STEP = 1 / 120

export function stepSpring(position, target, velocity, options = {}) {
  const x0 = Number.isFinite(position) ? position : 0
  const t = Number.isFinite(target) ? target : 0
  const v = velocity && typeof velocity === 'object' ? velocity : { value: 0 }
  const stiffness = Number.isFinite(options.stiffness) ? options.stiffness : 900
  const damping = Number.isFinite(options.damping) ? options.damping : 34
  const mass = Number.isFinite(options.mass) && options.mass > 0 ? options.mass : 1
  const frame = Math.min(Math.max(Number(options.dt) || 0, 0), SPRING_MAX_DT)
  const steps = Math.max(1, Math.ceil(frame / SPRING_MAX_STEP))
  const h = frame / steps

  let x = x0
  for (let i = 0; i < steps; i += 1) {
    const accel = (stiffness * (t - x) - damping * v.value) / mass
    v.value += accel * h
    x += v.value * h
  }
  return x
}

/**
 * Spring constants for an elastic pose transition.
 *
 * We want the *visual* transition (anticipation + travel + overshoot + settle)
 * to last roughly `durationMs`. For a second-order system settling at 2 % takes
 * about 4 / (zeta * omega) seconds, so:
 *     omega = 4 / (zeta * settleSec)
 * and zeta = 0.45 gives ~20 % overshoot — the "有弹性" part of the brief.
 */
export function springForTransition(durationMs, { zeta = 0.45, settleMs } = {}) {
  const settle = Math.max(120, Number(settleMs) || (Number(durationMs) - 80))
  const omega = 4 / (zeta * (settle / 1000))
  return { stiffness: omega * omega, damping: 2 * zeta * omega, mass: 1, zeta, omega }
}
