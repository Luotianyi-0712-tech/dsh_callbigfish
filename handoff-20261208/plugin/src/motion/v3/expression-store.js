/**
 * Expression / mood persistence.
 *
 * Why this exists: a cue is an event, but "she is happy with you" is a *state*.
 * Without a store, every page reload or turn boundary snaps her face back to
 * neutral — the same reason the old `apply(cue)` felt like a pose swap instead
 * of a mood.
 *
 * What is persisted (and what is not):
 *   persisted   mood name + intensity + updatedAt, active expression modifiers,
 *               outfit id, schema version.
 *   NOT saved   raw parameter values, poses, gestures, text, user content.
 *               Poses are re-derived by the director; raw values are model
 *               specific and would rot when the rig changes.
 *
 * Decay on restore: intensity halves every `intensityHalfLifeMs`; a mood older
 * than `moodTtlMs` restores as neutral. So a reload 5 s later keeps the smile,
 * a reload next morning does not.
 */
const VERSION = 1

function clamp01(v) { return Math.min(1, Math.max(0, Number(v) || 0)) }

function neutralState(nowMs = 0) {
  return {
    version: VERSION,
    mood: { name: 'neutral', intensity: 0.5, updatedAt: nowMs },
    modifiers: [],
    outfit: 'P1',
    updatedAt: nowMs,
  }
}

/**
 * @param {object} [options]
 * @param {{getItem(k:string):string|null,setItem(k:string,v:string):void}|null} [options.storage]
 * @param {() => number} [options.now]
 * @param {number} [options.moodTtlMs]      default 30 min
 * @param {number} [options.halfLifeMs]     default 10 min
 * @param {string} [options.key]            default 'fatfish.mood.v1'
 */
export function createExpressionStore(options = {}) {
  const storage = options.storage || null
  const now = typeof options.now === 'function' ? options.now : () => Date.now()
  const moodTtlMs = Number.isFinite(options.moodTtlMs) ? options.moodTtlMs : 30 * 60 * 1000
  const halfLifeMs = Number.isFinite(options.halfLifeMs) ? options.halfLifeMs : 10 * 60 * 1000
  const key = options.key || 'fatfish.mood.v1'
  let state = neutralState(now())
  // Decay is applied incrementally: `lastDecayAt` is how far the mood's
  // intensity has already been decayed, so reading the state twice (debug HUD,
  // renderer polling) decays it exactly once. Without the cursor every read
  // multiplies by 2^(-age/halfLife) again and a mood collapses in a few reads.
  let lastDecayAt = state.mood.updatedAt

  function decayMood(at) {
    const totalAge = Math.max(0, at - state.mood.updatedAt)
    const stepAge = Math.max(0, at - Math.max(state.mood.updatedAt, lastDecayAt))
    const factor = Math.pow(0.5, stepAge / halfLifeMs)
    const intensity = clamp01(state.mood.intensity * factor)
    if (totalAge >= moodTtlMs || intensity < 0.15) {
      state.mood = { name: 'neutral', intensity: 0.5, updatedAt: at }
    } else {
      state.mood.intensity = Math.round(intensity * 1000) / 1000
    }
    lastDecayAt = Math.max(lastDecayAt, at)
    state.modifiers = state.modifiers.filter(m => m.until > at)
  }

  function snapshot() {
    decayMood(now())
    return {
      version: VERSION,
      mood: { ...state.mood },
      modifiers: state.modifiers.map(m => ({ ...m })),
      outfit: state.outfit,
      updatedAt: state.updatedAt,
    }
  }

  return {
    get mood() { decayMood(now()); return { ...state.mood } },
    get outfit() { return state.outfit },
    snapshot,

    setMood(name, intensity = 0.8) {
      const at = now()
      state.mood = { name: String(name || 'neutral'), intensity: clamp01(intensity), updatedAt: at }
      state.updatedAt = at
      // A new mood is fully fresh: its decay clock starts here.
      lastDecayAt = at
      return snapshot()
    },

    /** A timed expression accent (blush 1.1 s, heart eyes 0.9 s …). */
    flash(name, ttlMs = 1000, weight = 1) {
      const at = now()
      // Settle the mood before moving the clock forward, so a flash at t does
      // not make the next decay skip (t - lastDecayAt).
      decayMood(at)
      state.modifiers = state.modifiers.filter(m => m.until > at && m.name !== name)
      state.modifiers.push({ name: String(name), weight: clamp01(weight), until: at + Math.max(0, ttlMs) })
      state.updatedAt = at
      lastDecayAt = at
      return snapshot()
    },

    setOutfit(id) {
      state.outfit = String(id || 'P1')
      state.updatedAt = now()
      return snapshot()
    },

    /** Force a decay pass (tests / on focus). */
    decay(at = now()) { decayMood(at); return snapshot() },

    serialize() { return JSON.stringify(snapshot()) },

    restore(json, at = now()) {
      let parsed = null
      try { parsed = typeof json === 'string' ? JSON.parse(json) : json } catch { parsed = null }
      if (!parsed || parsed.version !== VERSION || !parsed.mood || typeof parsed.mood.name !== 'string') {
        state = neutralState(at)
        lastDecayAt = at
        return snapshot()
      }
      state = {
        version: VERSION,
        mood: {
          name: parsed.mood.name,
          intensity: clamp01(parsed.mood.intensity),
          updatedAt: Number.isFinite(parsed.mood.updatedAt) ? parsed.mood.updatedAt : at,
        },
        modifiers: Array.isArray(parsed.modifiers)
          ? parsed.modifiers
            .filter(m => m && typeof m.name === 'string' && Number.isFinite(m.until))
            .map(m => ({ name: m.name, weight: clamp01(m.weight), until: m.until }))
          : [],
        outfit: typeof parsed.outfit === 'string' ? parsed.outfit : 'P1',
        updatedAt: Number.isFinite(parsed.updatedAt) ? parsed.updatedAt : at,
      }
      // The serialized intensity is anchored at `mood.updatedAt`, so replay the
      // decay from there exactly once.
      lastDecayAt = state.mood.updatedAt
      decayMood(at)
      return snapshot()
    },

    load(at = now()) {
      if (!storage) return snapshot()
      let raw = null
      try { raw = storage.getItem(key) } catch { raw = null }
      return raw ? this.restore(raw, at) : snapshot()
    },

    save() {
      if (!storage) return false
      try { storage.setItem(key, this.serialize()); return true } catch { return false }
    },
  }
}
