/**
 * Numeric helpers shared by the motion engine, the rule planner and the
 * companion policy.
 *
 * This lives in the top-level `shared/` tree (not `src/shared/`) because
 * `shared/plan.js` is imported by both the Host and the client bundle; keeping
 * `shared/` free of `src/` imports means the wire/rule layer never depends on
 * the browser-side tree.
 */

/** Clamp `v` into `[lo, hi]`. NaN stays NaN, matching the old copies. */
export function clamp(v, lo, hi) {
  return Math.min(hi, Math.max(lo, v))
}
