/**
 * S6 · speaking director (pure logic).
 *
 * The speaking half of the old v2 performance director, extracted so it can be wired and
 * tested on its own before the rest of that file is retired
 * (docs/port/SLICES.md S6). While she talks the body must not hold still:
 *
 *   speaking  nod every 1.2–2.4 s, small hand gesture every 5–9 s
 *   silent    no body events at all, and the spoken clock is dropped
 *
 * Rules:
 *   - No gesture repeats within the last two (`recentGestures`), so all five
 *     small holds rotate instead of the same wave every pause.
 *   - Events never stack: a tick emits at most one event, a new nod waits for
 *     the previous nod envelope (320 ms) to finish, and a gesture never starts
 *     on top of an in-flight nod.
 *   - Stop → start restarts the clocks instead of replaying stale due times:
 *     the next sentence gets a full 1.2–2.4 s before its first nod.
 *   - Seedable through `random`, so the same seed replays the same acting.
 *
 * The module is pure JS with a caller-driven clock (`tick(dtMs, { speaking })`)
 * and returns engine-shaped events; it never imports the engine, touches the
 * DOM, or schedules timers of its own.
 */

import { clamp } from '../../../shared/util/num.js'

/** Nod envelope length in `engine.js` (`NOD_MS`). */
const NOD_MS = 320
/** Default hold of a hand lane gesture in `engine.js`.
 *  The shared clamp lives at the top of this module. */
const GESTURE_HOLD_MS = 2400
/** Small holds the hand lane supports without a motion3 clip. */
export const SPEAKING_GESTURES = Object.freeze(['chest', 'point', 'grass', 'wave', 'chin'])

function between(rand, min, max) { return min + rand() * (max - min) }

/**
 * @param {object} [options]
 * @param {() => number} [options.random]  random source, default Math.random
 * @param {object} [options.config]        test overrides for the intervals
 */
export function createSpeakingDirector(options = {}) {
  const rand = typeof options.random === 'function' ? options.random : Math.random
  const cfg = {
    nod: [1200, 2400],
    gesture: [5000, 9000],
    gestures: SPEAKING_GESTURES,
    recentGestures: 2,
    nodMs: NOD_MS,
    gestureHoldMs: GESTURE_HOLD_MS,
    ...(options.config || {}),
  }
  const pool = Array.isArray(cfg.gestures) && cfg.gestures.length
    ? [...cfg.gestures]
    : [...SPEAKING_GESTURES]

  let elapsed = 0
  let speaking = false
  let nextNodAt = null
  let nextGestureAt = null
  let nodBusyUntil = 0
  let gestureBusyUntil = 0
  /** Remembered names, oldest first; only the last two matter. */
  const recent = []

  function scheduleNod() { nextNodAt = elapsed + between(rand, ...cfg.nod) }
  function scheduleGesture() { nextGestureAt = elapsed + between(rand, ...cfg.gesture) }

  function pickGesture() {
    const excluded = recent.slice(-cfg.recentGestures)
    const candidates = pool.filter(name => !excluded.includes(name))
    const from = candidates.length ? candidates : pool
    return from[Math.floor(rand() * from.length)]
  }

  function emitNod(events) {
    nodBusyUntil = elapsed + cfg.nodMs
    events.push({ type: 'nod', size: 0.6 + rand() * 0.4 })
    scheduleNod()
  }

  function emitGesture(events) {
    const name = pickGesture()
    recent.push(name)
    while (recent.length > cfg.recentGestures) recent.shift()
    gestureBusyUntil = elapsed + cfg.gestureHoldMs
    events.push({ type: 'gesture', name })
    scheduleGesture()
  }

  function clearClock() {
    speaking = false
    nextNodAt = null
    nextGestureAt = null
  }

  return {
    /** Forget the spoken clock and the recent-gesture memory. */
    reset() {
      elapsed = 0
      nodBusyUntil = 0
      gestureBusyUntil = 0
      recent.length = 0
      clearClock()
    },

    /**
     * Advance one frame.
     *
     * @param {number} dtMs
     * @param {{speaking?: boolean|number}} [ctx]
     * @returns {Array<{type: string, size?: number, name?: string}>}
     */
    tick(dtMs, ctx = {}) {
      const dt = clamp(Number(dtMs) || 0, 0, 1000)
      elapsed += dt
      const events = []
      if (!(ctx && ctx.speaking)) {
        clearClock()
        return events
      }
      if (!speaking) {
        // Starting (or restarting) speech anchors both timers from now.
        speaking = true
        nodBusyUntil = 0
        gestureBusyUntil = 0
        scheduleNod()
        scheduleGesture()
        return events
      }

      // One event per tick: a nod is checked first, and because a gesture has
      // to wait for the nod envelope, the two lanes can never land together.
      if (nextNodAt !== null && elapsed >= nextNodAt && elapsed >= nodBusyUntil) {
        emitNod(events)
      } else if (nextGestureAt !== null && elapsed >= nextGestureAt
        && elapsed >= gestureBusyUntil && elapsed >= nodBusyUntil) {
        emitGesture(events)
      }
      return events
    },
  }
}
