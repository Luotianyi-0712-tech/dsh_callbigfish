/**
 * Three-layer companion memory for the Live2D fatfish plugin.
 *
 * Layers
 *  - session: the currently open conversation. Runtime-only (never persisted),
 *    keyed by session id; switching id switches the layer.
 *  - shortTerm: "today" (what we watched/played, how it felt). Persisted,
 *    TTL + retentionDays aware.
 *  - longTerm: confirmed preferences / relationships / works. Persisted and
 *    never garbage-collected by retentionDays; only explicit TTL expires.
 *
 * Hard rules (N6 / M4-1):
 *  - remember() without evidence is rejected with {ok:false, reason:'no-evidence'}.
 *    Evidence sources are user-said | tool-event | screen-observation, each with
 *    an `at` timestamp (ms or ISO) and optional short detail.
 *  - Long-term memory refuses inference: only fact | preference | relationship |
 *    work kinds, and entries flagged `inferred` are rejected.
 *  - TTL-expired entries are filtered from recall/snapshot/mood and pruned.
 *  - Duplicate (same layer + kind + normalized text) updates in place.
 *  - Mood is computed from the most recent N emotional entries, weighted by
 *    recency and confidence; setMood() records an explicit mood that later
 *    emotional remembers may refine.
 *
 * Only memory metadata/text is stored — never private file contents.
 */
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync, existsSync, openSync, fsyncSync, closeSync } from 'node:fs'
import path from 'node:path'

export const MEMORY_SCHEMA = 'dsh.live2d.memory'
export const MEMORY_VERSION = 1
export const LAYERS = ['session', 'shortTerm', 'longTerm']

export const EVIDENCE_SOURCES = ['user-said', 'tool-event', 'screen-observation']
const SOURCE_ALIASES = new Map([
  ['user-said', 'user-said'],
  ['user', 'user-said'],
  ['said', 'user-said'],
  ['用户明说', 'user-said'],
  ['user_said', 'user-said'],
  ['tool-event', 'tool-event'],
  ['tool', 'tool-event'],
  ['工具事件', 'tool-event'],
  ['tool_event', 'tool-event'],
  ['screen-observation', 'screen-observation'],
  ['screen', 'screen-observation'],
  ['observation', 'screen-observation'],
  ['屏幕观察', 'screen-observation'],
  ['screen_observation', 'screen-observation'],
])
const INFERENCE_SOURCES = new Set(['inference', 'inferred', 'model', 'guess', '推测', '推断', 'llm-guess'])

export const LONG_TERM_KINDS = ['fact', 'preference', 'relationship', 'work']
export const ALL_KINDS = [...LONG_TERM_KINDS, 'event', 'observation', 'mood', 'game', 'movie', 'other']

const DEFAULT_SETTINGS = Object.freeze({ enabled: true, retentionDays: 7 })
const MAX_TEXT = 600
const MAX_DETAIL = 300
const MAX_META_BYTES = 1200
const MOOD_WINDOW = 20
const MOOD_HALF_LIFE_MS = 6 * 60 * 60 * 1000
const DAY_MS = 24 * 60 * 60 * 1000

const clone = value => structuredClone(value)

function normalizeSpace(text) {
  return String(text).replace(/\s+/g, ' ').trim()
}

function normKey(text) {
  return normalizeSpace(text)
    .toLowerCase()
    .replace(/[\s\u3000]+/g, '')
    .replace(/[，。！？、,.!?;；:：'"“”‘’（）()【】\[\]…—\-_/\\]+/g, '')
}

function isoNow(now) {
  return new Date(now).toISOString()
}

function normalizeLayer(layer) {
  if (layer == null) return null
  const value = String(layer).toLowerCase()
  if (['session', '会话', 'current'].includes(value)) return 'session'
  if (['short', 'shortterm', 'short-term', '短期'].includes(value)) return 'shortTerm'
  if (['long', 'longterm', 'long-term', '长期'].includes(value)) return 'longTerm'
  return null
}

function normalizeKind(kind, layer) {
  const value = String(kind ?? (layer === 'longTerm' ? 'fact' : 'event')).toLowerCase()
  if (!ALL_KINDS.includes(value)) return null
  if (layer === 'longTerm' && !LONG_TERM_KINDS.includes(value)) return null
  return value
}

function parseAt(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value.trim()) {
    const ms = Date.parse(value)
    if (Number.isFinite(ms)) return ms
  }
  return null
}

/**
 * Validate/normalize evidence. Returns {ok, evidence} or {ok:false, reason}.
 * Inference-like sources are never accepted as evidence.
 */
export function normalizeEvidence(evidence) {
  if (evidence == null) return { ok: false, reason: 'no-evidence' }
  const list = Array.isArray(evidence) ? evidence : [evidence]
  if (list.length === 0) return { ok: false, reason: 'no-evidence' }
  const out = []
  for (const raw of list) {
    if (raw == null) continue
    if (typeof raw === 'string') {
      // A bare "user-said" string has no timestamp: not evidence.
      const source = SOURCE_ALIASES.get(raw.toLowerCase()) || raw.toLowerCase()
      if (INFERENCE_SOURCES.has(source)) return { ok: false, reason: 'inference-source' }
      continue
    }
    if (typeof raw !== 'object') continue
    const rawSource = String(raw.source ?? raw.from ?? '').toLowerCase()
    if (!rawSource) continue
    if (INFERENCE_SOURCES.has(rawSource)) return { ok: false, reason: 'inference-source' }
    const source = SOURCE_ALIASES.get(rawSource) || null
    const at = parseAt(raw.at ?? raw.atMs ?? raw.time)
    if (!source || at == null) continue
    const detail = raw.detail == null ? undefined : normalizeSpace(raw.detail).slice(0, MAX_DETAIL)
    const item = { source, at }
    if (detail) item.detail = detail
    out.push(item)
  }
  if (out.length === 0) return { ok: false, reason: 'no-evidence' }
  // de-dupe identical source/at/detail triples
  const seen = new Set()
  const unique = []
  for (const item of out) {
    const key = `${item.source}|${item.at}|${item.detail || ''}`
    if (seen.has(key)) continue
    seen.add(key)
    unique.push(item)
  }
  return { ok: true, evidence: unique }
}

export function moodLabel(valence, arousal) {
  const v = Number(valence) || 0
  const a = Number(arousal) || 0
  if (v >= 0.15) {
    if (a >= 0.65) return 'excited'
    if (v >= 0.5) return 'happy'
    return 'calm'
  }
  if (v <= -0.15) {
    if (a >= 0.6) return 'tense'
    return 'sad'
  }
  if (a >= 0.6) return 'alert'
  return 'neutral'
}

function clampNumber(value, min, max) {
  return Math.min(max, Math.max(min, value))
}

function copyEntry(entry) {
  return clone(entry)
}

function validateMeta(meta) {
  if (meta == null) return null
  if (typeof meta !== 'object' || Array.isArray(meta)) return null
  let json
  try {
    json = JSON.stringify(meta)
  } catch {
    return null
  }
  if (json.length > MAX_META_BYTES) return null
  return clone(meta)
}

export class MemoryStore {
  constructor(options = {}) {
    const { dir, clock, now, file, filename = 'memory.json', sessionId = null, autoFlush = false } = options
    this.dir = path.resolve(dir || path.join(process.cwd(), '.live2d-fatfish-memory'))
    this.file = file ? path.resolve(file) : path.join(this.dir, filename)
    this.clock = typeof clock === 'function' ? clock : typeof now === 'function' ? now : () => Date.now()
    this.autoFlush = !!autoFlush
    this.activeSessionId = sessionId == null ? null : String(sessionId)
    this.sessions = new Map()
    this.entries = {
      session: [],
      shortTerm: [],
      longTerm: [],
    }
    this.cursors = {}
    this._settings = { ...DEFAULT_SETTINGS }
    this.moodState = { valence: 0, arousal: 0.35, label: 'neutral', source: 'default', updatedAt: this.clock(), samples: 0 }
    this.moodDirty = false
    this.stats = {
      remembered: 0,
      duplicates: 0,
      rejected: {},
      recalls: 0,
      cleared: 0,
      pruned: 0,
      loadedAt: null,
      loadError: null,
      flushedAt: null,
    }
    this._dirty = false
    this.lastLoadError = null
    if (sessionId != null) this.session(sessionId)
  }

  /* ------------------------------------------------------------------ */
  /* time / housekeeping                                                */
  /* ------------------------------------------------------------------ */

  now() {
    const value = this.clock()
    return Number.isFinite(value) ? value : Date.now()
  }

  _sessionBucket(id) {
    const key = String(id)
    if (!this.sessions.has(key)) this.sessions.set(key, { id: key, entries: [] })
    return this.sessions.get(key)
  }

  _activeBucket() {
    if (this.activeSessionId == null) this.activeSessionId = 'default'
    return this._sessionBucket(this.activeSessionId)
  }

  _entriesFor(layer) {
    if (layer === 'session') {
      // Reading the session layer must not fabricate a session id on a fresh
      // store; only an explicit session()/remember() activates one.
      if (this.activeSessionId == null) return []
      return this._sessionBucket(this.activeSessionId).entries
    }
    return this.entries[layer]
  }

  _reject(reason, extra) {
    this.stats.rejected[reason] = (this.stats.rejected[reason] || 0) + 1
    return { ok: false, reason, ...(extra || {}) }
  }

  prune(now = this.now()) {
    let removed = 0
    const retentionCutoff = now - this._settings.retentionDays * DAY_MS
    for (const layer of ['session', 'shortTerm', 'longTerm']) {
      const list = this._entriesFor(layer)
      if (!Array.isArray(list)) continue
      const kept = []
      for (const entry of list) {
        const expired = typeof entry.expiresAt === 'number' && entry.expiresAt <= now
        const staleShort = layer === 'shortTerm' && entry.updatedAt < retentionCutoff
        if (expired || staleShort) {
          removed++
          continue
        }
        kept.push(entry)
      }
      if (kept.length !== list.length) {
        if (layer === 'session') this._activeBucket().entries = kept
        else this.entries[layer] = kept
      }
    }
    if (removed) {
      this.stats.pruned += removed
      this.moodDirty = true
      this._markDirty()
    }
    return removed
  }

  /* ------------------------------------------------------------------ */
  /* remember / recall                                                  */
  /* ------------------------------------------------------------------ */

  remember(input = {}) {
    const now = parseAt(input.now) ?? this.now()
    if (!this._settings.enabled) return this._reject('disabled')
    const layer = normalizeLayer(input.layer ?? 'session')
    if (!layer) return this._reject('invalid-layer')
    const text = normalizeSpace(input.text ?? '')
    if (!text) return this._reject('empty-text')
    if (text.length > MAX_TEXT) return this._reject('text-too-long', { limit: MAX_TEXT })
    if (!normalizeSpace(text)) return this._reject('empty-text')
    const kind = normalizeKind(input.kind, layer)
    if (!kind) {
      // A long-term entry whose kind is not an explicit fact/preference/
      // relationship/work is an inference and is refused.
      if (layer === 'longTerm') return this._reject('inference-rejected', { allowed: LONG_TERM_KINDS })
      return this._reject('invalid-kind', { allowed: ALL_KINDS })
    }
    if (input.inferred === true && layer === 'longTerm') return this._reject('inference-rejected')
    if (layer === 'longTerm' && !LONG_TERM_KINDS.includes(kind)) return this._reject('inference-rejected')

    const evidenceResult = normalizeEvidence(input.evidence)
    if (!evidenceResult.ok) return this._reject(evidenceResult.reason, evidenceResult.reason === 'no-evidence' ? { hint: 'evidence {source, at} required' } : undefined)
    const confidence = input.confidence == null ? 0.6 : Number(input.confidence)
    if (!Number.isFinite(confidence) || confidence < 0 || confidence > 1) return this._reject('invalid-confidence')
    let valence = null
    let arousal = null
    if (input.valence != null) {
      valence = Number(input.valence)
      if (!Number.isFinite(valence) || valence < -1 || valence > 1) return this._reject('invalid-valence')
    }
    if (input.arousal != null) {
      arousal = Number(input.arousal)
      if (!Number.isFinite(arousal) || arousal < 0 || arousal > 1) return this._reject('invalid-arousal')
    }
    let ttlMs = null
    if (input.ttlMs != null && input.ttlMs !== 0) {
      ttlMs = Number(input.ttlMs)
      if (!Number.isFinite(ttlMs) || ttlMs < 0) return this._reject('invalid-ttl')
    }
    const expiresAt = ttlMs && ttlMs > 0 ? now + ttlMs : null
    const meta = validateMeta(input.meta)
    if (layer === 'session' && this.activeSessionId == null) this.activeSessionId = 'default'
    const list = this._entriesFor(layer)
    const key = normKey(text)
    const duplicate = list.find(entry => entry.kind === kind && normKey(entry.text) === key)

    if (duplicate) {
      // Merge evidence and let confidence/affect strengthen, never overwrite text.
      const seen = new Set(duplicate.evidence.map(item => `${item.source}|${item.at}|${item.detail || ''}`))
      for (const item of evidenceResult.evidence) {
        const id = `${item.source}|${item.at}|${item.detail || ''}`
        if (!seen.has(id)) {
          duplicate.evidence.push(item)
          seen.add(id)
        }
      }
      duplicate.confidence = Math.max(duplicate.confidence, confidence)
      duplicate.updatedAt = Math.max(duplicate.updatedAt, now)
      duplicate.seen = (duplicate.seen || 1) + 1
      if (expiresAt != null) duplicate.expiresAt = Math.max(duplicate.expiresAt || 0, expiresAt)
      if (valence != null) duplicate.valence = valence
      if (arousal != null) duplicate.arousal = arousal
      if (meta) duplicate.meta = { ...(duplicate.meta || {}), ...meta }
      if (layer === 'longTerm') duplicate.inferred = false
      this.stats.duplicates++
      this.moodDirty = true
      this._markDirty()
      if (this.autoFlush) this.flush()
      return { ok: true, duplicate: true, entry: copyEntry(duplicate) }
    }

    const entry = {
      id: `mem-${now.toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
      layer,
      kind,
      text,
      evidence: evidenceResult.evidence,
      confidence,
      inferred: input.inferred === true,
      valence,
      arousal,
      createdAt: now,
      updatedAt: now,
      expiresAt,
      seen: 1,
    }
    if (this.activeSessionId != null) entry.sessionId = this.activeSessionId
    if (meta) entry.meta = meta
    list.push(entry)
    this.stats.remembered++
    this.moodDirty = true
    this._markDirty()
    if (this.autoFlush) this.flush()
    return { ok: true, duplicate: false, entry: copyEntry(entry) }
  }

  /**
   * recall(query, {layer, limit}) -> entries, best match first.
   * query: string | string[] | {text?, kind?, layer?, since?, until?, tag?}
   * Expired entries are never returned. With settings.enabled=false this
   * returns [] (closed memory must not leak into prompts).
   */
  recall(query = '', options = {}) {
    this.stats.recalls++
    if (!this._settings.enabled) return []
    const now = this.now()
    this.prune(now)
    const spec = typeof query === 'string' || Array.isArray(query) ? { text: query } : (query || {})
    const optionLayer = normalizeLayer(options.layer)
    const specLayer = normalizeLayer(spec.layer)
    const layerFilter = optionLayer || specLayer
    const tokens = (Array.isArray(spec.text) ? spec.text : String(spec.text ?? ''))
      .toLowerCase()
      .split(/[\s,，、;；]+/)
      .map(token => token.trim())
      .filter(Boolean)
    const full = tokens.join(' ')
    const since = spec.since != null ? parseAt(spec.since) : null
    const until = spec.until != null ? parseAt(spec.until) : null
    const tag = spec.tag == null ? null : String(spec.tag)
    const kind = spec.kind == null ? null : String(spec.kind).toLowerCase()
    const limit = clampNumber(Number.isFinite(options.limit) ? options.limit : 5, 1, 50)
    const candidates = []
    const layers = layerFilter ? [layerFilter] : LAYERS
    for (const layer of layers) {
      for (const entry of this._entriesFor(layer)) {
        if (kind && entry.kind !== kind) continue
        if (since != null && entry.updatedAt < since) continue
        if (until != null && entry.updatedAt > until) continue
        if (tag && entry.meta?.tag !== tag) continue
        const haystack = entry.text.toLowerCase()
        let score = 0
        if (tokens.length === 0) {
          score = 1
        } else {
          if (full && haystack.includes(full)) score += 3
          for (const token of tokens) if (haystack.includes(token)) score += 2
          if (score === 0) continue
        }
        score += entry.confidence
        const age = Math.max(0, now - entry.updatedAt)
        score += 0.75 / (1 + age / (6 * 60 * 60 * 1000))
        if (layer === 'longTerm') score += 0.35
        if (layer === 'session') score += 0.15
        candidates.push({ entry, score })
      }
    }
    candidates.sort((a, b) => b.score - a.score || b.entry.updatedAt - a.entry.updatedAt)
    return candidates.slice(0, limit).map(item => copyEntry(item.entry))
  }

  /* ------------------------------------------------------------------ */
  /* layer handles                                                      */
  /* ------------------------------------------------------------------ */

  session(id) {
    if (id === undefined) {
      if (this.activeSessionId == null) return null
      return this._layerHandle('session', this.activeSessionId)
    }
    if (typeof id === 'object' && id !== null) return this.session(id.id)
    this.activeSessionId = String(id)
    this._sessionBucket(this.activeSessionId)
    return this._layerHandle('session', this.activeSessionId)
  }

  _withSession(id, fn) {
    if (id == null) return fn()
    const previous = this.activeSessionId
    this.activeSessionId = String(id)
    this._sessionBucket(this.activeSessionId)
    try {
      return fn()
    } finally {
      this.activeSessionId = previous
    }
  }

  _layerHandle(layer, boundSessionId = null) {
    const store = this
    const resolveEntries = () => {
      if (layer !== 'session') return store._entriesFor(layer)
      if (boundSessionId == null) return store._entriesFor(layer)
      return store._sessionBucket(boundSessionId).entries
    }
    return {
      layer,
      get id() {
        return layer === 'session' ? (boundSessionId ?? store.activeSessionId) : layer
      },
      get entries() {
        return resolveEntries().map(copyEntry)
      },
      get count() {
        return resolveEntries().length
      },
      get length() {
        return resolveEntries().length
      },
      [Symbol.iterator]() {
        return resolveEntries().map(copyEntry)[Symbol.iterator]()
      },
      remember(options = {}) {
        if (layer === 'session' && boundSessionId != null) {
          return store._withSession(boundSessionId, () => store.remember({ ...options, layer }))
        }
        return store.remember({ ...options, layer })
      },
      recall(query = '', options = {}) {
        if (layer === 'session' && boundSessionId != null) {
          return store._withSession(boundSessionId, () => store.recall(query, { ...options, layer }))
        }
        return store.recall(query, { ...options, layer })
      },
      clear() {
        if (layer === 'session' && boundSessionId != null) {
          return store._withSession(boundSessionId, () => store.clear(layer))
        }
        return store.clear(layer)
      },
    }
  }

  get shortTerm() {
    return this._layerHandle('shortTerm')
  }

  get longTerm() {
    return this._layerHandle('longTerm')
  }

  /* ------------------------------------------------------------------ */
  /* mood                                                               */
  /* ------------------------------------------------------------------ */

  _recomputeMood(now = this.now()) {
    this.prune(now)
    const samples = []
    for (const layer of LAYERS) {
      for (const entry of this._entriesFor(layer)) {
        if (typeof entry.valence !== 'number' || typeof entry.arousal !== 'number') continue
        samples.push(entry)
      }
    }
    samples.sort((a, b) => b.updatedAt - a.updatedAt)
    const recent = samples.slice(0, MOOD_WINDOW)
    if (recent.length === 0) {
      this.moodDirty = false
      return this.moodState
    }
    let vSum = 0
    let aSum = 0
    let wSum = 0
    for (const entry of recent) {
      const age = Math.max(0, now - entry.updatedAt)
      const recency = 0.5 ** (age / MOOD_HALF_LIFE_MS)
      const weight = Math.max(0.05, entry.confidence) * recency
      vSum += entry.valence * weight
      aSum += entry.arousal * weight
      wSum += weight
    }
    const valence = clampNumber(vSum / wSum, -1, 1)
    const arousal = clampNumber(aSum / wSum, 0, 1)
    this.moodState = {
      valence,
      arousal,
      label: moodLabel(valence, arousal),
      source: 'memory',
      samples: recent.length,
      updatedAt: now,
    }
    this.moodDirty = false
    return this.moodState
  }

  mood() {
    const now = this.now()
    this.prune(now)
    if (this.moodDirty) this._recomputeMood(now)
    return clone(this.moodState)
  }

  setMood(input = {}) {
    const now = parseAt(input.now) ?? this.now()
    const valence = Number(input.valence ?? this.moodState.valence)
    const arousal = Number(input.arousal ?? this.moodState.arousal)
    if (!Number.isFinite(valence) || valence < -1 || valence > 1) return this._reject('invalid-valence')
    if (!Number.isFinite(arousal) || arousal < 0 || arousal > 1) return this._reject('invalid-arousal')
    this.moodState = {
      valence,
      arousal,
      label: typeof input.label === 'string' && input.label.trim() ? input.label.trim().slice(0, 32) : moodLabel(valence, arousal),
      source: 'explicit',
      samples: 0,
      updatedAt: now,
    }
    this.moodDirty = false
    this._markDirty()
    if (this.autoFlush) this.flush()
    return { ok: true, mood: clone(this.moodState) }
  }

  /* ------------------------------------------------------------------ */
  /* cursor (movie / game progress)                                     */
  /* ------------------------------------------------------------------ */

  cursor(key, value) {
    if (key === undefined) return clone(this.cursors)
    if (typeof key === 'object' && key !== null) return this._setCursor(key)
    if (value === undefined) {
      const found = this.cursors[String(key)]
      return found ? clone(found) : null
    }
    return this._setCursor({ key, ...(typeof value === 'object' && value !== null ? value : { positionMs: value }) })
  }

  _setCursor(input = {}) {
    const key = normalizeSpace(input.key ?? '')
    if (!key) throw new TypeError('cursor requires a key')
    if (key.length > 160) throw new TypeError('cursor key too long')
    const now = parseAt(input.now) ?? this.now()
    const previous = this.cursors[key] || null
    let positionMs = input.positionMs != null ? Number(input.positionMs) : previous?.positionMs ?? null
    if (positionMs != null && (!Number.isFinite(positionMs) || positionMs < 0)) {
      throw new TypeError('cursor positionMs must be a non-negative number')
    }
    const value = {
      key,
      positionMs,
      label: input.label != null ? normalizeSpace(input.label).slice(0, 160) : previous?.label || null,
      media: input.media != null ? normalizeSpace(input.media).slice(0, 160) : previous?.media || null,
      episode: input.episode != null ? normalizeSpace(input.episode).slice(0, 80) : previous?.episode || null,
      updatedAt: now,
      sessionId: this.activeSessionId,
      source: 'screen-observation',
    }
    if (input.evidence != null) {
      const evidence = normalizeEvidence(input.evidence)
      if (!evidence.ok) return this._reject(evidence.reason)
      value.evidence = evidence.evidence
    } else if (previous?.evidence) {
      value.evidence = previous.evidence
    }
    if (input.meta != null) {
      const meta = validateMeta(input.meta)
      if (meta) value.meta = meta
    }
    this.cursors[key] = value
    this._markDirty()
    if (this.autoFlush) this.flush()
    return clone(value)
  }

  clearCursor(key) {
    if (key === undefined) {
      const count = Object.keys(this.cursors).length
      this.cursors = {}
      this._markDirty()
      return { ok: true, cleared: count }
    }
    const existed = !!this.cursors[String(key)]
    delete this.cursors[String(key)]
    if (existed) this._markDirty()
    return { ok: true, cleared: existed ? 1 : 0 }
  }

  /* ------------------------------------------------------------------ */
  /* settings / clear                                                   */
  /* ------------------------------------------------------------------ */

  settings(patch) {
    if (patch === undefined) return clone(this._settings)
    if (patch === null || typeof patch !== 'object' || Array.isArray(patch)) return clone(this._settings)
    if (patch.enabled != null) {
      if (typeof patch.enabled !== 'boolean') return { ok: false, reason: 'invalid-settings' }
      this._settings.enabled = patch.enabled
    }
    if (patch.retentionDays != null) {
      const days = Number(patch.retentionDays)
      if (!Number.isFinite(days) || days < 1 || days > 365) return { ok: false, reason: 'invalid-settings' }
      this._settings.retentionDays = Math.round(days)
    }
    this._markDirty()
    if (this.autoFlush) this.flush()
    return clone(this._settings)
  }

  clear(layer = 'all') {
    const target = String(layer ?? 'all').toLowerCase()
    let cleared = 0
    if (target === 'all' || target === 'memory') {
      for (const name of LAYERS) {
        const list = this._entriesFor(name)
        if (name === 'session') this._activeBucket().entries = []
        else this.entries[name] = []
        cleared += list.length
      }
      this.cursors = {}
      this.moodState = { valence: 0, arousal: 0.35, label: 'neutral', source: 'default', samples: 0, updatedAt: this.now() }
      this.moodDirty = false
    } else if (target === 'cursor' || target === 'cursors') {
      cleared = Object.keys(this.cursors).length
      this.cursors = {}
    } else if (target === 'mood') {
      this.moodState = { valence: 0, arousal: 0.35, label: 'neutral', source: 'default', samples: 0, updatedAt: this.now() }
      this.moodDirty = false
    } else {
      const normalized = normalizeLayer(target)
      if (!normalized) return { ok: false, reason: 'invalid-layer' }
      const list = this._entriesFor(normalized)
      cleared = list.length
      if (normalized === 'session') this._activeBucket().entries = []
      else this.entries[normalized] = []
    }
    this.stats.cleared += cleared
    this._markDirty()
    if (this.autoFlush) this.flush()
    return { ok: true, cleared, layer: target }
  }

  /* ------------------------------------------------------------------ */
  /* persistence                                                        */
  /* ------------------------------------------------------------------ */

  _markDirty() {
    this._dirty = true
  }

  _payload() {
    return {
      schema: MEMORY_SCHEMA,
      version: MEMORY_VERSION,
      savedAt: isoNow(this.now()),
      settings: clone(this._settings),
      mood: clone(this.moodState),
      cursors: clone(this.cursors),
      layers: {
        shortTerm: clone(this.entries.shortTerm),
        longTerm: clone(this.entries.longTerm),
      },
    }
  }

  flush() {
    this.prune(this.now())
    if (this.moodDirty) this._recomputeMood(this.now())
    const payload = this._payload()
    const body = JSON.stringify(payload, null, 2)
    mkdirSync(path.dirname(this.file), { recursive: true })
    const tmp = `${this.file}.tmp-${process.pid}-${Date.now().toString(36)}`
    let fd = null
    try {
      writeFileSync(tmp, body)
      // Windows: a read-only handle cannot always fsync; r+ is writable and still flushes.
      fd = openSync(tmp, 'r+')
      fsyncSync(fd)
      closeSync(fd)
      fd = null
      renameSync(tmp, this.file)
      this._dirty = false
      this.stats.flushedAt = new Date(this.now()).toISOString()
      return { ok: true, file: this.file, bytes: Buffer.byteLength(body) }
    } catch (error) {
      try {
        if (fd != null) closeSync(fd)
      } catch {}
      try {
        rmSync(tmp, { force: true })
      } catch {}
      return { ok: false, reason: 'flush-failed', error: String(error?.message || error) }
    }
  }

  load() {
    this.stats.loadedAt = new Date(this.now()).toISOString()
    if (!existsSync(this.file)) return this
    let raw
    try {
      raw = JSON.parse(readFileSync(this.file, 'utf8'))
    } catch (error) {
      this.stats.loadError = String(error?.message || error)
      this.lastLoadError = this.stats.loadError
      // Keep the corrupt file for diagnosis instead of silently overwriting it.
      try {
        renameSync(this.file, `${this.file}.corrupt-${Date.now()}`)
      } catch {}
      return this
    }
    if (!raw || raw.schema !== MEMORY_SCHEMA) {
      this.stats.loadError = 'schema-mismatch'
      this.lastLoadError = this.stats.loadError
      return this
    }
    if (raw.settings && typeof raw.settings === 'object') {
      if (typeof raw.settings.enabled === 'boolean') this._settings.enabled = raw.settings.enabled
      const days = Number(raw.settings.retentionDays)
      if (Number.isFinite(days) && days >= 1 && days <= 365) this._settings.retentionDays = Math.round(days)
    }
    if (raw.mood && typeof raw.mood === 'object' && Number.isFinite(Number(raw.mood.valence))) {
      this.moodState = {
        valence: clampNumber(Number(raw.mood.valence), -1, 1),
        arousal: clampNumber(Number(raw.mood.arousal ?? 0.35), 0, 1),
        label: String(raw.mood.label || moodLabel(Number(raw.mood.valence), Number(raw.mood.arousal ?? 0.35))),
        source: String(raw.mood.source || 'memory'),
        samples: Number(raw.mood.samples) || 0,
        updatedAt: Number(raw.mood.updatedAt) || this.now(),
      }
    }
    if (raw.cursors && typeof raw.cursors === 'object' && !Array.isArray(raw.cursors)) {
      this.cursors = {}
      for (const [key, value] of Object.entries(raw.cursors)) {
        if (!value || typeof value !== 'object') continue
        this.cursors[key] = { ...clone(value), key }
      }
    }
    for (const layer of ['shortTerm', 'longTerm']) {
      const list = raw.layers?.[layer]
      if (!Array.isArray(list)) continue
      this.entries[layer] = list.map(entry => this._normalizeLoadedEntry(entry, layer)).filter(Boolean)
    }
    this.prune(this.now())
    this._dirty = false
    return this
  }

  _normalizeLoadedEntry(entry, layer) {
    if (!entry || typeof entry !== 'object') return null
    const text = normalizeSpace(entry.text || '')
    if (!text || text.length > MAX_TEXT) return null
    const kind = normalizeKind(entry.kind, layer)
    if (!kind) return null
    const evidence = normalizeEvidence(entry.evidence)
    if (!evidence.ok) return null
    const confidence = Number(entry.confidence)
    const createdAt = Number(entry.createdAt)
    const updatedAt = Number(entry.updatedAt)
    if (!Number.isFinite(createdAt) || !Number.isFinite(updatedAt)) return null
    if (Number.isFinite(Number(entry.valence)) && (Number(entry.valence) < -1 || Number(entry.valence) > 1)) return null
    if (Number.isFinite(Number(entry.arousal)) && (Number(entry.arousal) < 0 || Number(entry.arousal) > 1)) return null
    return {
      id: String(entry.id || `mem-load-${createdAt}`),
      layer,
      kind,
      text,
      evidence: evidence.evidence,
      confidence: Number.isFinite(confidence) ? clampNumber(confidence, 0, 1) : 0.6,
      inferred: layer === 'longTerm' ? false : entry.inferred === true,
      valence: entry.valence == null ? null : Number(entry.valence),
      arousal: entry.arousal == null ? null : Number(entry.arousal),
      createdAt,
      updatedAt,
      expiresAt: entry.expiresAt == null ? null : Number(entry.expiresAt),
      seen: Number(entry.seen) || 1,
      ...(entry.meta && typeof entry.meta === 'object' ? { meta: clone(entry.meta) } : {}),
      ...(entry.sessionId ? { sessionId: String(entry.sessionId) } : {}),
    }
  }

  /* ------------------------------------------------------------------ */
  /* evidence snapshot                                                  */
  /* ------------------------------------------------------------------ */

  snapshot(now = this.now()) {
    this.prune(now)
    if (this.moodDirty) this._recomputeMood(now)
    const counts = {
      session: this._entriesFor('session').length,
      shortTerm: this.entries.shortTerm.length,
      longTerm: this.entries.longTerm.length,
    }
    counts.total = counts.session + counts.shortTerm + counts.longTerm
    const entries = {
      session: this._entriesFor('session').map(copyEntry),
      shortTerm: this.entries.shortTerm.map(copyEntry),
      longTerm: this.entries.longTerm.map(copyEntry),
    }
    return {
      schema: MEMORY_SCHEMA,
      version: MEMORY_VERSION,
      activeSessionId: this.activeSessionId,
      settings: clone(this._settings),
      mood: clone(this.moodState),
      cursors: clone(this.cursors),
      counts,
      entries,
      stats: { ...this.stats, rejected: { ...this.stats.rejected } },
      savedAt: isoNow(now),
      privacy: 'text/evidence metadata only; no file contents',
    }
  }

  /** Minimal plain-data dump for logs/tests (no functions). */
  toJSON() {
    return {
      dir: this.dir,
      file: this.file,
      settings: clone(this._settings),
      mood: clone(this.moodState),
      cursorKeys: Object.keys(this.cursors),
      counts: {
        session: this._entriesFor('session').length,
        shortTerm: this.entries.shortTerm.length,
        longTerm: this.entries.longTerm.length,
      },
    }
  }
}

/**
 * createMemoryStore({dir, clock, file?, sessionId?, autoFlush?}) -> MemoryStore
 * `clock` is injectable so TTL/restart evidence is deterministic.
 */
export function createMemoryStore(options = {}) {
  const store = new MemoryStore(options)
  if (options.load !== false) store.load()
  return store
}
