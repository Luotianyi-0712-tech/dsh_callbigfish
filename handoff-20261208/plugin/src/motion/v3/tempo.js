/**
 * Tempo — the one table for "how fast she moves".
 *
 * DeepFish's own numbers, collected from the owner's review (docs/port/CONTENT.md
 * §4) and the port slices, so a behaviour module never invents its own rhythm:
 *
 *   transition  420–600 ms   pose/expression transition (METHOD §5.3)
 *   idle        12–24 s      one complete idle draw (owner 2026-11-29: livelier)
 *   flash       15–25 s      one short expression accent
 *   mood        30–60 s      a sustained mood between changes
 *   gesture     25–45 s      a random hand gesture while idle
 *   tilt        90 s         head-tilt cooldown (owner: "左右歪头自然一点")
 *
 * The module also carries the `reducedMotion` switch: the **caller** reads
 * localStorage (`fatfish.reducedMotion === '1'`) and passes the boolean to
 * `createEngine({ reducedMotion })`, which hands ambient a gain scale of
 * `{ big: 0, saccade: 0.25 }` — the head stops drifting and the eye darts are
 * quartered, while breathing keeps going (breathing is not motion sickness).
 *
 * Pure data + one storage read: no DOM, no clock, no engine import.
 */

/** The owner's tempo table (docs/port/CONTENT.md §4 rows 1/2/3/4/8/17). */
export const TEMPO = Object.freeze({
  transitionMs: Object.freeze({ min: 420, max: 600 }),
  idle: Object.freeze({ minSec: 12, maxSec: 24 }),
  flash: Object.freeze({ minSec: 25, maxSec: 40 }),
  mood: Object.freeze({ minSec: 30, maxSec: 60 }),
  gesture: Object.freeze({ minSec: 25, maxSec: 45 }),
  tiltCooldownSec: 90,
})

/** localStorage key the caller probes; the helper below returns the boolean. */
export const REDUCED_MOTION_KEY = 'fatfish.reducedMotion'

/** Ambient gain scale when `reducedMotion` is on (breath deliberately absent). */
export const REDUCED_MOTION_GAINS = Object.freeze({ big: 0, saccade: 0.25 })

/**
 * Read the reduced-motion switch from a Storage-like object.
 *
 * @param {{getItem?: (key: string) => string | null}|null} [storage]
 *        `window.localStorage` in the page; tests pass a fake
 * @returns {boolean} true only for the exact string `'1'`
 */
export function readReducedMotion(storage) {
  try {
    return storage?.getItem?.(REDUCED_MOTION_KEY) === '1'
  } catch {
    // Private mode / disabled storage: motion stays on rather than throwing.
    return false
  }
}
