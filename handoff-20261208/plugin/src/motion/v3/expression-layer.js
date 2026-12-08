/**
 * Expression stack with fast attack / slow release + automatic flashes.
 *
 * The rig's 13 `key*` switches are binary art toggles, so they combine with
 * max(); the continuous face atoms (EyeSmile, brow, mouth, cheek, jaw) combine
 * additively. That is what lets "脸红 + 笑 + 爱心眼" all read at once: blush is
 * key7, the smile is eye/mouth atoms, heart eyes is key4.
 *
 * Attack 80–150 ms / release 300–800 ms: expression changes should land almost
 * instantly (it reads as intent) but decay slowly (it reads as mood), which is
 * the opposite of the body pose timing. Flashes expire on their own so the
 * director can sprinkle them without bookkeeping.
 *
 * Eye-key exclusivity: key3/4/5/6 are four interchangeable eye arts and
 * key11/12 are two glasses arts. Combining them at max() would draw two eye
 * styles on top of each other; the layer promotes the strongest (then newest)
 * entry per group instead.
 */

export const ATTACK_BASE_MS = 130
export const RELEASE_BASE_MS = 520
export const FLASH_ATTACK_MS = 90
export const FLASH_RELEASE_MS = 620
export const FLASH_MIN_MS = 400
export const FLASH_MAX_MS = 4000

const EYE_KEYS = ['key3', 'key4', 'key5', 'key6']
const GLASSES_KEYS = ['key11', 'key12']
const SWITCH_KEYS = ['key1', 'key2', 'key3', 'key4', 'key5', 'key6', 'key7', 'key8',
  'key9', 'key10', 'key11', 'key12', 'key13']

const ATOM_RANGE = {
  EyeSmile: [-1, 1],
  ParamBrowLY: [-1, 1],
  ParamBrowRY: [-1, 1],
  BrowInnerUp: [0, 1],
  ParamMouthForm: [-1, 1],
  MouthSmile_L: [0, 1],
  MouthSmile_R: [0, 1],
  CheeckPuff: [0, 1],
  JawOpen: [0, 1],
}
const OVERRIDE_PARAMS = ['ParamEyeLOpen', 'ParamEyeROpen']

function clamp(v, lo, hi) { return Math.min(hi, Math.max(lo, v)) }
function num(v, d = 0) { return Number.isFinite(Number(v)) ? Number(v) : d }

/**
 * Named expression recipes. Moods are meant as a base layer; flash atoms are
 * short accents. Values follow docs/FACE-RIG.md §3.1 (5-level intensity table)
 * scaled by `intensity`.
 */
export const EXPRESSIONS = Object.freeze({
  // --- base moods ---------------------------------------------------------
  neutral: {},
  happy: {
    EyeSmile: 0.9, ParamBrowLY: 0.2, ParamBrowRY: 0.2,
    ParamMouthForm: 0.6, MouthSmile_L: 0.8, MouthSmile_R: 0.8,
  },
  excited: {
    EyeSmile: 1, ParamBrowLY: 0.5, ParamBrowRY: 0.5,
    ParamMouthForm: 0.8, MouthSmile_L: 1, MouthSmile_R: 1, key9: 1,
  },
  shy: {
    EyeSmile: 0.55, ParamBrowLY: 0.15, ParamBrowRY: 0.15,
    ParamMouthForm: 0.35, CheeckPuff: 0.25, key5: 1, key7: 1, key13: 1,
  },
  sad: { ParamBrowLY: -0.7, ParamBrowRY: -0.7, ParamMouthForm: -0.9, key2: 1 },
  angry: {
    ParamBrowLY: -0.85, ParamBrowRY: -0.85, ParamMouthForm: -0.6, key6: 1, key1: 1,
  },
  smug: {
    EyeSmile: 0.4, ParamBrowLY: 0.35, ParamBrowRY: -0.1,
    ParamMouthForm: 0.55, MouthSmile_L: 0.4, key6: 1, key9: 1,
  },
  confused: { ParamBrowLY: 0.5, ParamBrowRY: -0.6, ParamMouthForm: -0.25, key3: 1 },
  surprised: {
    ParamBrowLY: 0.9, ParamBrowRY: 0.9, ParamMouthForm: -0.15,
    key5: 1, key13: 1, JawOpen: 0.35,
  },
  love: {
    EyeSmile: 0.6, ParamBrowLY: 0.2, ParamBrowRY: 0.2,
    ParamMouthForm: 0.5, CheeckPuff: 0.35, key4: 1, key7: 1,
  },
  pondering: { ParamBrowLY: 0.45, ParamBrowRY: -0.35, ParamMouthForm: -0.2 },

  // --- flash atoms / props ------------------------------------------------
  blush: { key7: 1 },
  heartEyes: { key4: 1, EyeSmile: 0.4 },
  tears: { key2: 1, ParamBrowLY: -0.4, ParamBrowRY: -0.4, ParamMouthForm: -0.5 },
  sweatDrop: { key13: 1, ParamBrowLY: -0.3, ParamBrowRY: -0.3 },
  bigTeeth: { key9: 1, ParamMouthForm: 0.5 },
  circleEyes: { key3: 1 },
  gtlt: { key5: 1 },
  smugEyes: { key6: 1 },
  blackFace: { key1: 1 },
  glasses: { key11: 1 },
  monocle: { key12: 1 },
  basin: { key10: 1 },
  loading: { key8: 1 },
  laugh: {
    EyeSmile: 1, ParamMouthForm: 0.8, MouthSmile_L: 1, MouthSmile_R: 1, JawOpen: 0.45,
  },
  pout: { ParamMouthForm: -0.55, CheeckPuff: 0.4, ParamBrowLY: -0.2, ParamBrowRY: -0.2 },
  wink: { ParamEyeLOpen: 0.15, EyeSmile: 0.5 },
  gasp: { ParamBrowLY: 0.9, ParamBrowRY: 0.9, JawOpen: 0.55, key5: 1 },
  cry: {
    key2: 1, ParamBrowLY: -0.6, ParamBrowRY: -0.6, ParamMouthForm: -0.7, EyeSmile: -0.3,
  },
})

/** Moods the director may pick as a sustained base. */
export const BASE_EXPRESSIONS = Object.freeze([
  'neutral', 'happy', 'excited', 'shy', 'sad', 'angry', 'smug', 'confused', 'surprised',
  'love', 'pondering',
])

/** Short accents the director may flash. */
export const FLASH_EXPRESSIONS = Object.freeze([
  'blush', 'heartEyes', 'tears', 'sweatDrop', 'bigTeeth', 'circleEyes', 'gtlt',
  'smugEyes', 'laugh', 'pout', 'wink', 'gasp', 'glasses', 'monocle', 'loading',
  'blackFace', 'cry',
])

function mixParams(params, intensity, scale = 1) {
  const out = {}
  for (const [id, value] of Object.entries(params || {})) out[id] = num(value) * intensity * scale
  return out
}

export function createExpressionLayer(options = {}) {
  const definitions = { ...EXPRESSIONS, ...(options.expressions || {}) }
  let elapsed = 0
  let nextId = 1
  let baseEntry = null
  const entries = []
  const events = []

  function findEntry(name) {
    return entries.find(e => e.name === name && e.state !== 'out') || null
  }

  function makeEntry(name, params, { attackMs, releaseMs, flashUntil = null, base = false }) {
    const entry = {
      id: nextId++,
      name,
      params: { ...params },
      attack: Math.max(20, num(attackMs, ATTACK_BASE_MS)),
      release: Math.max(60, num(releaseMs, RELEASE_BASE_MS)),
      state: 'in',
      phase: 0,
      weight: 0,
      flashUntil,
      base,
      createdAt: elapsed,
    }
    entries.push(entry)
    events.push({
      type: 'expression', name, phase: 'start', flash: flashUntil !== null,
      base, t: elapsed,
    })
    return entry
  }

  function retire(entry) {
    if (!entry || entry.state === 'out') return
    entry.state = 'out'
    entry.phase = 0
    events.push({ type: 'expression', name: entry.name, phase: 'release', base: entry.base, t: elapsed })
  }

  function resolveDefinitions(name) {
    const def = definitions[name]
    if (!def) return null
    return def
  }

  return {
    get baseName() { return baseEntry && baseEntry.state !== 'in' ? baseEntry.name : (baseEntry?.name ?? null) },
    get activeNames() { return entries.filter(e => e.state !== 'out').map(e => e.name) },

    /** All defined expression names (for the demo script / tests). */
    definitions() { return Object.keys(definitions) },
    has(name) { return Boolean(definitions[name]) },

    /** Change the sustained mood. The old mood releases slowly under it. */
    setBase(name, { intensity = 1, attackMs, releaseMs } = {}) {
      const def = resolveDefinitions(name)
      if (!def) return false
      if (baseEntry && baseEntry.name === name && baseEntry.state !== 'out') {
        baseEntry.params = mixParams(def, intensity)
        return false
      }
      if (baseEntry) retire(baseEntry)
      baseEntry = makeEntry(name, mixParams(def, intensity), {
        attackMs: attackMs ?? ATTACK_BASE_MS,
        releaseMs: releaseMs ?? RELEASE_BASE_MS,
        flashUntil: null,
        base: true,
      })
      return true
    },

    /** Fire a short accent. Returns false when the same mood already owns it. */
    flash(name, { durationMs = 700, intensity = 1, attackMs = FLASH_ATTACK_MS, releaseMs = FLASH_RELEASE_MS } = {}) {
      const def = resolveDefinitions(name)
      if (!def) return false
      const hold = clamp(num(durationMs, 700), FLASH_MIN_MS, FLASH_MAX_MS)
      const existing = findEntry(name)
      if (existing) {
        existing.flashUntil = Math.max(existing.flashUntil ?? 0, elapsed + hold)
        existing.params = mixParams(def, intensity)
        events.push({ type: 'expression', name, phase: 'flash-extend', t: elapsed })
        return true
      }
      makeEntry(name, mixParams(def, intensity), {
        attackMs, releaseMs, flashUntil: elapsed + hold, base: false,
      })
      return true
    },

    remove(name) {
      const entry = findEntry(name)
      if (!entry) return false
      if (entry === baseEntry) baseEntry = null
      retire(entry)
      return true
    },

    clear() {
      for (const entry of entries) if (entry.state !== 'out') retire(entry)
      baseEntry = null
    },

    tick(dtMs) {
      const dt = Math.max(0, num(dtMs))
      elapsed += dt
      for (const entry of entries) {
        if (entry.state === 'out') {
          entry.phase += dt
          const w = 1 - entry.phase / entry.release
          if (w <= 0) { entry.weight = 0; entry.done = true } else entry.weight = w
          continue
        }
        if (entry.state === 'in') {
          entry.phase += dt
          entry.weight = Math.min(1, entry.phase / entry.attack)
          if (entry.weight >= 1) {
            entry.state = 'hold'
            entry.phase = 0
            entry.weight = 1
            events.push({ type: 'expression', name: entry.name, phase: 'hold', base: entry.base, t: elapsed })
          }
        }
        if (entry.state === 'hold' && entry.flashUntil !== null && elapsed >= entry.flashUntil) retire(entry)
      }
      for (let i = entries.length - 1; i >= 0; i -= 1) {
        if (entries[i].done) {
          events.push({ type: 'expression', name: entries[i].name, phase: 'end', base: entries[i].base, t: elapsed })
          entries.splice(i, 1)
        }
      }
      const out = events.slice()
      events.length = 0
      return { params: this.params(), events: out, snapshot: this.snapshot() }
    },

    /** Composite the stack into a parameter map (see module header). */
    params() {
      const params = {}
      const keyContrib = new Map() // key id -> { weight, value, id }
      const atomSums = {}
      const overrides = new Map() // id -> { weight, id, value }
      for (const entry of entries) {
        if (entry.weight <= 0) continue
        for (const [id, raw] of Object.entries(entry.params)) {
          const value = raw
          if (SWITCH_KEYS.includes(id)) {
            const prev = keyContrib.get(id)
            const cand = { weight: entry.weight * value, value, entryId: entry.id }
            if (!prev || cand.weight > prev.weight || (cand.weight === prev.weight && cand.entryId > prev.entryId)) {
              keyContrib.set(id, cand)
            }
          } else if (OVERRIDE_PARAMS.includes(id)) {
            const prev = overrides.get(id)
            if (!prev || entry.weight > prev.weight || (entry.weight === prev.weight && entry.id > prev.id)) {
              overrides.set(id, { weight: entry.weight, value, id: entry.id })
            }
          } else if (id in ATOM_RANGE) {
            atomSums[id] = (atomSums[id] || 0) + entry.weight * value
          } else {
            // Unknown ids stay additive so external recipes are not silently lost.
            atomSums[id] = (atomSums[id] || 0) + entry.weight * value
          }
        }
      }

      // Group exclusivity: only the strongest eye art / glasses art survives.
      const resolveGroup = (group) => {
        let best = null
        for (const id of group) {
          const c = keyContrib.get(id)
          if (!c || c.weight <= 0) continue
          if (!best || c.weight > best.weight || (c.weight === best.weight && c.entryId > best.entryId)) {
            best = { id, weight: c.weight, entryId: c.entryId }
          }
        }
        for (const id of group) if (!best || id !== best.id) keyContrib.delete(id)
      }
      resolveGroup(EYE_KEYS)
      resolveGroup(GLASSES_KEYS)

      for (const [id, c] of keyContrib) if (c.weight > 0.5) params[id] = clamp(c.value, 0, 1)
      for (const [id, value] of Object.entries(atomSums)) {
        const range = ATOM_RANGE[id]
        params[id] = range ? clamp(value, range[0], range[1]) : value
      }
      for (const [id, o] of overrides) params[id] = o.value
      return params
    },

    snapshot() {
      return {
        base: baseEntry?.name ?? null,
        entries: entries.map(e => ({
          name: e.name, weight: Number(e.weight.toFixed(3)), state: e.state,
          base: e.base, remaining: e.flashUntil === null ? null : Math.max(0, e.flashUntil - elapsed),
        })),
      }
    },
  }
}
