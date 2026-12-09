/*
 * Host payload builders shared by the Web ops and the desktop routes.
 * Routes must never assume a shape: a partially ready companion runtime (or a
 * test double) answers what it can and the payload degrades instead of throwing.
 */
import { subscribeBus } from './bus.js'

const SENSITIVE_KEYS = new Set(['token', 'bindtoken', 'cookie', 'authorization', 'secret', 'password', 'apikey', 'api_key'])

/** Deep-copy a snapshot while dropping anything that looks like a credential. */
export function redactSecrets(value, depth = 0) {
  if (depth > 6 || value == null) return value == null ? null : value
  if (Array.isArray(value)) return value.map(item => redactSecrets(item, depth + 1))
  if (typeof value !== 'object') return value
  const out = {}
  for (const [key, item] of Object.entries(value)) {
    if (SENSITIVE_KEYS.has(key.toLowerCase())) continue
    out[key] = redactSecrets(item, depth + 1)
  }
  return out
}

function safeSnapshot(companion) {
  try {
    const value = companion && typeof companion.snapshot === 'function' ? companion.snapshot() : null
    return value && typeof value === 'object' && !Array.isArray(value) ? value : {}
  } catch {
    return {}
  }
}

function safeCall(target, name, ...args) {
  try {
    if (target && typeof target[name] === 'function') return target[name](...args)
  } catch {
    return undefined
  }
  return undefined
}

/**
 * music/screen/browser sub-states.
 *
 * Music is special: `music.snapshot()` is a diagnostics envelope
 * (`{music, updatedAt, sets, …}`) while the UI wants the normalized row, so the
 * module's `get()` (→ `{title,artist,status,…}|null`) wins. Screen/browser read
 * the runtime snapshot, then the layer module.
 */
function companionSubState(snapshot, key, companion) {
  const module = companion && companion[key]
  if (key === 'music') {
    const music = safeCall(module, 'get')
    if (music === null || (music && typeof music === 'object')) return music
    const inline = snapshot && snapshot[key]
    if (inline && typeof inline === 'object' && typeof inline.title === 'string') return inline
    return null
  }
  if (snapshot && snapshot[key] && typeof snapshot[key] === 'object') return snapshot[key]
  const state = safeCall(module, 'snapshot')
  if (state && typeof state === 'object') return state
  return null
}

/**
 * Scene descriptor for the UI.
 *
 * `sceneState.snapshot()` (frozen in §2) reports `current`/`previous` as scene
 * *ids*; the panel needs the label/confidence, and `sceneState.get()` has them.
 * The raw snapshot fields are kept and `current`/`previous` are replaced with
 * descriptors so both the desktop tray and the Web panel read one shape.
 */
export function companionScenePayload(companion, snapshot = {}) {
  const raw = snapshot && typeof snapshot.scene === 'object' && snapshot.scene ? snapshot.scene : {}
  const get = safeCall(companion && companion.scene, 'get')
  const descriptor = value => {
    if (value && typeof value === 'object') {
      return {
        scene: value.scene ?? null,
        label: value.label ?? null,
        confidence: Number.isFinite(value.confidence) ? value.confidence : null,
        since: Number.isFinite(value.since) ? value.since : null,
        source: value.source ?? null,
      }
    }
    return { scene: typeof value === 'string' ? value : 'unknown', label: null, confidence: null, since: null, source: null }
  }
  const current = get && typeof get === 'object' && typeof get.scene === 'string'
    ? descriptor(get)
    : descriptor(raw.current)
  const previousValue = get && typeof get === 'object' && get.previous !== undefined
    ? get.previous
    : raw.previous
  return {
    ...raw,
    current,
    previous: previousValue == null ? null : descriptor(previousValue),
  }
}

/**
 * Her home Session facts for `companion.home` in the session-status payload.
 * These are the companion Session (`live2d-companion-…`, "大肥鱼·陪伴"), NOT the
 * bound chat the owner is reading; `transcript` carries the human-mode
 * transcription counters when the bridge reports them.
 */
export function companionHomeOf(snapshot) {
  if (!snapshot || typeof snapshot !== 'object') return null
  const transcript = snapshot.transcript && typeof snapshot.transcript === 'object'
    ? snapshot.transcript
    : snapshot.voice && snapshot.voice.transcript && typeof snapshot.voice.transcript === 'object'
      ? snapshot.voice.transcript
      : null
  return {
    sessionId: typeof snapshot.sessionId === 'string' ? snapshot.sessionId : null,
    title: typeof snapshot.title === 'string' ? snapshot.title : null,
    status: typeof snapshot.status === 'string' ? snapshot.status : null,
    turns: Number.isFinite(snapshot.turns) ? snapshot.turns : 0,
    transcript,
  }
}

/**
 * A9: one payload for the Web `op=session-status` poll and the desktop
 * `/desktop/live2d/session-status` poll. Only the credential differs: the Web
 * route is protected by the DSH login cookie, the desktop route by the shell's
 * bind cookie/bearer.
 */
export function sessionStatusPayload({ result, callState = null, companionSnapshot = null, screenEnabled = true }) {
  const companionPolicy = companionSnapshot && companionSnapshot.policy && typeof companionSnapshot.policy === 'object'
    ? companionSnapshot.policy
    : {}
  return {
    ok: true,
    bound: result.bound,
    session: result.session,
    catalog: result.catalog || null,
    catalogUnavailable: result.catalogUnavailable === true,
    degraded: result.degraded === true,
    reason: result.reason || null,
    call: callState ? callState.call : null,
    missed: callState ? callState.missed : 0,
    screen: { enabled: screenEnabled !== false },
    // R10: the shared 1 Hz store renders "她暂时安静：还需 X 分" from these.
    companion: {
      status: companionSnapshot ? String(companionSnapshot.status || '') : null,
      ignoredUntil: Number.isFinite(companionPolicy.ignoredUntil) ? companionPolicy.ignoredUntil : null,
      ignoredRemainingMs: Number.isFinite(companionPolicy.ignoredRemainingMs) ? companionPolicy.ignoredRemainingMs : 0,
      lastSilent: companionSnapshot ? (companionSnapshot.lastSilent ?? null) : null,
      dnd: companionPolicy.dnd && typeof companionPolicy.dnd === 'object' ? companionPolicy.dnd : null,
      dndAgeMs: companionPolicy.dndAgeMs && typeof companionPolicy.dndAgeMs === 'object'
        ? companionPolicy.dndAgeMs
        : {},
      // B3/B4: the pin/open target is her Session, not the bound chat.
      home: companionHomeOf(companionSnapshot),
    },
    at: result.at,
    serverTime: Date.now(),
  }
}

/**
 * Full companion state for `GET /desktop/live2d/companion/state` and the Web
 * `op=companion-state` poll. `budget` is the policy window snapshot (§4), the
 * same object the panel shows.
 */
export function companionStatePayload(companion, extra = {}) {
  const snapshot = safeSnapshot(companion)
  const policy = snapshot.policy && typeof snapshot.policy === 'object'
    ? snapshot.policy
    : safeCall(companion && companion.policy, 'snapshot') || {}
  const scene = companionScenePayload(companion, snapshot)
  const queue = snapshot.queue && typeof snapshot.queue === 'object'
    ? snapshot.queue
    : { length: 0, max: 0, ttlMs: 0 }
  const status = typeof snapshot.status === 'string'
    ? snapshot.status
    : companion ? 'ready' : 'disabled'
  return redactSecrets({
    ok: true,
    enabled: Boolean(companion),
    status,
    sessionId: snapshot.sessionId ?? null,
    title: snapshot.title ?? null,
    scene,
    policy,
    budget: policy,
    queue,
    lastSpeech: snapshot.lastSpeech ?? null,
    lastSilent: snapshot.lastSilent ?? null,
    // 会说话 2.1: mode/route/ledger summary (never the owner's raw text).
    voice: snapshot.voice ?? null,
    // Vision backend + last failure, so auto-capture problems are visible.
    vision: snapshot.vision ?? null,
    lastObservation: snapshot.lastObservation ?? null,
    lastExternalTurn: snapshot.lastExternalTurn ?? null,
    turns: snapshot.turns ?? 0,
    published: snapshot.published ?? 0,
    timeoutCount: snapshot.timeoutCount ?? 0,
    error: snapshot.error ?? null,
    music: companionSubState(snapshot, 'music', companion),
    screen: companionSubState(snapshot, 'screen', companion),
    browser: companionSubState(snapshot, 'browser', companion),
    capture: companionSubState(snapshot, 'capture', companion),
    // policy.snapshot() uses 0 for "not muted"; the UI wants null vs a stamp.
    mutedUntil: Number.isFinite(policy.mutedUntil) && policy.mutedUntil > 0 ? policy.mutedUntil : null,
    // 陪伴 2.0「说话」分区：安静时段是只读配置，snapshot 不带，单独透出一次。
    quietHours: Array.isArray(companion?.policy?.config?.quietHours) ? companion.policy.config.quietHours : [],
    ...extra,
    serverTime: Date.now(),
  })
}

/**
 * Companion speech/cue feed for the Web overlay.
 *
 * The desktop page reads the SSE stream; the Web overlay must not (that would
 * be a second SSE connection and a second fish). This feed subscribes to the
 * same cue bus and hands the Web poll one speech per `seq`, so a line is
 * spoken exactly once in the browser (§12).
 */
export function createCompanionFeed({ bus = null, now = () => Date.now() } = {}) {
  let seq = 0
  let speech = null // {seq, id, text, at, turn}
  let cue = null // {seq, ...cue}
  let closed = false
  const unsubscribe = subscribeBus(bus, frame => {
    if (closed || !frame || typeof frame.type !== 'string') return
    const data = frame.data && typeof frame.data === 'object' ? frame.data : {}
    // R10 M1: `source:'test'` is the owner's `companion-say` probe. It must
    // reach the Web overlay as well as the desktop SSE so one endpoint can be
    // verified from either surface.
    if (data.source !== 'companion' && data.source !== 'test') return
    if (frame.type === 'speech' && data.phase === 'settle') {
      const text = typeof data.text === 'string' ? data.text : ''
      if (!text.trim()) return
      seq += 1
      speech = {
        seq,
        id: typeof data.id === 'string' ? data.id : `sp-companion-${seq}`,
        text,
        at: Number.isFinite(data.at) ? data.at : now(),
        turn: Number.isFinite(data.turn) ? data.turn : null,
        scene: typeof data.scene === 'string' ? data.scene : null,
        source: data.source,
      }
      return
    }
    if (frame.type === 'cue') {
      seq += 1
      cue = {
        seq,
        emotion: data.emotion,
        intensity: data.intensity,
        motion: data.motion,
        look: data.look,
        outfit: data.outfit,
        at: Number.isFinite(data.at) ? data.at : now(),
      }
    }
  })
  return {
    get seq() { return seq },
    get speech() { return speech },
    get cue() { return cue },
    /** `since` is the last seq the caller saw; each speech/cue is served once. */
    state(since = 0) {
      const mark = Number.isFinite(since) ? since : 0
      return {
        seq,
        speech: speech && speech.seq > mark ? { ...speech } : null,
        cue: cue && cue.seq > mark ? { ...cue } : null,
      }
    },
    snapshot() {
      return { seq, speech: speech ? { ...speech } : null, cue: cue ? { ...cue } : null }
    },
    close() {
      if (closed) return
      closed = true
      try { unsubscribe() } catch {}
    },
  }
}

/**
 * The retained frames of W1's cue bus (`snapshot()` returns `{type, data, seq,
 * at, epoch}[]`, oldest first). Any other shape degrades to an empty backlog.
 */
function busBacklog(bus) {
  if (!bus || typeof bus.snapshot !== 'function') return []
  try {
    const snapshot = bus.snapshot()
    return Array.isArray(snapshot) ? snapshot.filter(frame => frame && typeof frame.type === 'string') : []
  } catch {
    return []
  }
}

export { busBacklog, safeCall, safeSnapshot }
