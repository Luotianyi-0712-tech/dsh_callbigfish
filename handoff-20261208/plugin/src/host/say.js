/*
 * R10 M1 (5) - the deterministic speech probe. One instance per surface, so
 * the 10 s same-text dedupe window is per surface.
 */
import { EMOTIONS } from '../../contract.js'

/**
 * R10 M1 (§5) · the owner's deterministic speech probe.
 *
 * `POST /desktop/live2d/companion/say` and the same-origin
 * `POST /api/live2d-fatfish?op=companion-say` must make the stage speak *now*,
 * without an LLM turn, observation, budget, DND or quiet-hours gate. The cue and
 * the settled speech go straight onto the shared bus, so the desktop SSE and
 * the Web companion feed both observe exactly one event pair.
 */
export const COMPANION_SAY_MAX_CHARS = 200
export const COMPANION_SAY_DEDUPE_MS = 10_000
const COMPANION_SAY_EMOTIONS = new Set(EMOTIONS)

/**
 * Build the `say` function once per route table (so the 10 s same-text dedupe
 * is shared by every call through that surface).
 *
 * @param {object} options
 * @param {object|null} options.bus W1 cue bus
 * @param {Function} [options.now] injectable clock (tests)
 */
export function createCompanionSay({
  bus = null,
  now = () => Date.now(),
  dedupeMs = COMPANION_SAY_DEDUPE_MS,
  maxChars = COMPANION_SAY_MAX_CHARS,
} = {}) {
  // text -> { id, at }; pruned on every call, so it cannot grow without bound.
  const recent = new Map()
  // Two different lines may share the injected clock's millisecond (the test
  // harness calls say() back-to-back). Keep the `sp-test-<number>` shape but
  // make the id strictly increasing so the 10 s dedupe cannot collapse them.
  let lastIdAt = 0
  const windowMs = Number.isFinite(dedupeMs) && dedupeMs >= 0 ? dedupeMs : COMPANION_SAY_DEDUPE_MS
  const limit = Number.isInteger(maxChars) && maxChars > 0 ? maxChars : COMPANION_SAY_MAX_CHARS

  /**
   * @param {object} input `{ text, emotion? }`
   * @returns {{ok: boolean, id?: string, at?: number, deduped?: boolean,
   *            reason?: string, status: number}}
   */
  return function say(input = {}) {
    const raw = typeof input?.text === 'string' ? input.text : ''
    const text = raw.trim()
    if (!text) return { ok: false, reason: 'text-required', status: 400 }
    // "≤200 字" counts characters, not UTF-16 units (emoji are one 字).
    if ([...text].length > limit) return { ok: false, reason: 'text-too-long', status: 400 }
    const emotion = typeof input?.emotion === 'string' ? input.emotion.trim().toLowerCase() : ''
    if (emotion && !COMPANION_SAY_EMOTIONS.has(emotion)) {
      return { ok: false, reason: 'invalid-emotion', status: 400 }
    }
    if (!bus || typeof bus.publish !== 'function') {
      return { ok: false, reason: 'bus-unavailable', status: 503 }
    }
    const at = now()
    for (const [key, entry] of recent) {
      if (at - entry.at >= windowMs) recent.delete(key)
    }
    const previous = recent.get(text)
    if (previous) return { ok: true, deduped: true, id: previous.id, at: previous.at, status: 200 }
    lastIdAt = Math.max(at, lastIdAt + 1)
    const id = `sp-test-${lastIdAt}`
    const cue = {
      type: 'cue',
      data: {
        emotion: emotion || 'neutral',
        intensity: 0.6,
        motion: 'none',
        look: 'user',
        outfit: 'keep',
        at,
        source: 'test',
      },
    }
    const speech = {
      type: 'speech',
      data: {
        phase: 'settle',
        id,
        text,
        at,
        source: 'test',
        companion: true,
      },
    }
    try {
      bus.publish(cue)
      bus.publish(speech)
    } catch (error) {
      return { ok: false, reason: 'publish-failed', status: 500, error: String(error?.message || error) }
    }
    recent.set(text, { id, at })
    return { ok: true, id, at, status: 200 }
  }
}
