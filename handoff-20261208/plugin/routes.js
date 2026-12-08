// Host-side model asset route. One exact /api route keeps the model out of the
// plugin package: the user supplies a model directory and we only read it.
//
// W2 adds a second, independent surface under `/desktop/live2d/*` for the
// desktop shell: it cannot use DSH's `/api` cookie (different client, no DSH
// session), so it binds a long-lived token once and then rides its own
// HttpOnly cookie. See `registerDesktopRoutes` at the bottom of this file.
import { chmodSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { readFile, stat } from 'node:fs/promises'
import { randomBytes } from 'node:crypto'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createPlanner } from './planner.js'
import { handleScreenOcrRequest } from './screen/ocr.js'
import { buildMemoryBrief } from './memory/select.js'
import { MEMORY_VERSION } from './memory/store.js'
import { createDesktopAuth } from './bridge/desktop-auth.js'
import { PASSION_IDS } from './src/companion/policy.js'
import { MIN_GAP_MAX_SEC } from './src/companion/settings.js'
import { PRESENCE_HEARTBEAT_MS, readPresenceFile, resolvePresenceFile } from './bridge/presence.js'
import { isExtensionOrigin, normalizeVideo } from './bridge/extension-service.js'
import { PROTOCOL_VERSION } from './shared/protocol.js'
import { perfFromConfig } from './src/perf.js'

const ROUTE = '/api/live2d-fatfish'
const MODEL_FILE = '大肥鱼.model3.json'
const MAX_MEMORY_BODY = 64 * 1024
const MAX_PLAN_BODY = 64 * 1024

const TYPES = {
  '.json': 'application/json; charset=utf-8',
  '.moc3': 'application/octet-stream',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.wav': 'audio/wav',
  '.mp3': 'audio/mpeg',
  '.js': 'text/javascript; charset=utf-8',
}

function safeName(name) {
  if (typeof name !== 'string' || name.length === 0 || name.length > 300) return null
  if (name.includes('\\') || name.includes('\0') || name.startsWith('/')) return null
  if (name.split('/').some(part => part === '..' || part === '.')) return null
  if (!Object.hasOwn(TYPES, path.extname(name).toLowerCase())) return null
  return name
}

async function readModel3(root, modelFile, toUrl = name => `${ROUTE}?op=file&name=${encodeURIComponent(name)}`) {
  const file = path.resolve(root, modelFile)
  if (!file.startsWith(path.resolve(root) + path.sep)) throw new Error('model file escapes modelDir')
  const json = JSON.parse(await readFile(file, 'utf8'))
  const fileUrl = toUrl
  const refs = json.FileReferences || {}
  if (refs.Moc) refs.Moc = fileUrl(refs.Moc)
  if (Array.isArray(refs.Textures)) refs.Textures = refs.Textures.map(fileUrl)
  for (const key of ['Physics', 'DisplayInfo', 'Pose', 'UserData']) {
    if (typeof refs[key] === 'string') refs[key] = fileUrl(refs[key])
  }
  for (const group of Object.values(refs.Motions || {})) {
    for (const motion of group) if (motion && typeof motion.File === 'string') motion.File = fileUrl(motion.File)
  }
  for (const expression of refs.Expressions || []) {
    if (expression && typeof expression.File === 'string') expression.File = fileUrl(expression.File)
  }
  return json
}

/* ==================================================================== */
/* P2 companion state — shared by the desktop routes and `/api`         */
/* ==================================================================== */

/**
 * The companion runtime (§15) is assembled from several modules. Routes must
 * never assume a shape: a partially ready runtime (or a test double) answers
 * what it can and the route degrades instead of throwing.
 */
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
const COMPANION_SAY_EMOTIONS = new Set([
  'neutral', 'happy', 'excited', 'shy', 'sad', 'angry', 'smug', 'confused', 'surprised', 'love',
])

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
    const id = `sp-test-${at}`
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

/** §14-adjacent: companion mute/scene/toggle, tolerating a partial runtime. */
function companionMute(companion, body, at = Date.now()) {
  const minutes = Number(body && body.minutes)
  const until = Number(body && body.until)
  let ms = null
  if (Number.isFinite(minutes)) ms = Math.max(0, minutes) * 60_000
  else if (Number.isFinite(until)) ms = Math.max(0, until - at)
  if (ms == null) return { ok: false, reason: 'minutes-or-until-required' }
  const mutedUntil = ms > 0 ? at + ms : null
  if (ms > 0) {
    const applied = safeCall(companion, 'muteFor', ms, 'user')
    if (applied === undefined) {
      if (safeCall(companion && companion.policy, 'muteFor', ms, 'user') === undefined) {
        return { ok: false, reason: 'companion-unavailable' }
      }
    }
  } else {
    const unmuted = safeCall(companion, 'unmute')
    if (unmuted === undefined) return { ok: false, reason: 'companion-unavailable' }
    return { ok: true, mutedUntil: null }
  }
  return { ok: true, mutedUntil }
}

function companionSetScene(companion, body) {
  const value = typeof (body && body.scene) === 'string' ? body.scene.trim() : ''
  if (!value) return { ok: false, reason: 'scene-required' }
  const force = body && body.force === true
  const result = safeCall(companion, 'setScene', value, { force })
  if (result === undefined) return { ok: false, reason: 'companion-unavailable' }
  const snapshot = safeSnapshot(companion)
  return {
    ok: true,
    changed: Boolean(result && result.changed),
    current: companionScenePayload(companion, snapshot).current,
    result: redactSecrets(result ?? null),
  }
}

function companionToggle(companion, body) {
  const patch = {}
  if (typeof body?.screen === 'boolean') patch.screen = body.screen
  if (typeof body?.browser === 'boolean') patch.browser = body.browser
  if (Object.keys(patch).length === 0) return { ok: false, reason: 'screen-or-browser-required' }
  const result = safeCall(companion, 'toggle', patch)
  if (result === undefined) return { ok: false, reason: 'companion-unavailable' }
  const snapshot = safeSnapshot(companion)
  return {
    ok: true,
    enabled: result && typeof result === 'object' && result.enabled ? result.enabled : {
      screen: snapshot.screen?.enabled ?? patch.screen ?? null,
      browser: snapshot.browser?.enabled ?? patch.browser ?? null,
    },
    result: redactSecrets(result ?? null),
  }
}

function companionSetMusic(companion, body) {
  const music = companion && companion.music
  const applied = safeCall(music, 'set', body)
  if (applied === undefined) return { ok: false, reason: 'companion-unavailable' }
  return { ok: true }
}

export function createModelRoute(config = {}, deps = {}) {  const modelDir = typeof config.modelDir === 'string' ? path.resolve(config.modelDir) : null
  const modelFile = typeof config.modelFile === 'string' ? config.modelFile : MODEL_FILE
  const corePath = typeof config.corePath === 'string'
    ? path.resolve(config.corePath)
    : modelDir ? path.resolve(modelDir, '..', 'core', 'live2dcubismcore.min.js') : null
  // N4B: optional Host LLM director. Absent in unit tests and in hosts without
  // an LLM; the POST branch then answers 503 and GET is unaffected.
  const planner = deps.planner || null

  /**
   * POST ?op=plan — {"text": "...", "sessionId": "..."} -> planner result.
   * Never lets a planner failure escape: the client always receives JSON and
   * falls back to its own rules timing.
   */
  async function handlePlan(request) {
    if (!planner) return Response.json({ error: 'planner unavailable' }, { status: 503 })
    let body = null
    try {
      body = await request.json()
    } catch {
      return Response.json({ error: 'invalid json body' }, { status: 400 })
    }
    const text = typeof body?.text === 'string' ? body.text : ''
    if (!text.trim()) return Response.json({ error: 'text required' }, { status: 400 })
    if (text.length > 8000) return Response.json({ error: 'text too long', limit: 8000 }, { status: 413 })
    let result
    try {
      result = await planner.plan(text, {
        sessionId: typeof body.sessionId === 'string' ? body.sessionId : undefined,
        provider: typeof body.provider === 'string' ? body.provider : undefined,
        model: typeof body.model === 'string' ? body.model : undefined,
        signal: request.signal,
      })
    } catch (error) {
      result = { plan: null, planSource: 'rules', latencyMs: 0, reason: `planner-error:${String(error?.message || error)}` }
    }
    return Response.json({ ...result, schemaVersion: 1 }, {
      headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
    })
  }

  async function readJsonBody(request, limit) {
    let text
    try {
      text = await request.text()
    } catch {
      return { ok: false, reason: 'unreadable-body' }
    }
    if (text.length > limit) return { ok: false, reason: 'body-too-large' }
    if (!text.trim()) return { ok: true, body: {} }
    try {
      const body = JSON.parse(text)
      if (!body || typeof body !== 'object' || Array.isArray(body)) return { ok: false, reason: 'invalid-body' }
      return { ok: true, body }
    } catch {
      return { ok: false, reason: 'invalid-json' }
    }
  }

  function json(body, status = 200) {
    return Response.json(body, {
      status,
      headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
    })
  }

  const memory = deps.memory || null
  const voice = deps.voice || null
  // P2 companion (§12/§15): the runtime is optional — a host with companion
  // disabled answers `companion-disabled` for its ops instead of failing boot.
  const companion = deps.companion || null
  const companionFeed = deps.companionFeed || null
  // R10 P2: bound-session + call services (same instances the desktop routes use).
  const sessionService = deps.session || null
  const callService = deps.call || null
  // R10 P3-A: extension token for the settings copy + latest video fact.
  const extensionService = deps.extension || null
  // R10 M5: pairing approvals + device revocation for the DSH panel.
  const deviceService = deps.device || null
  // R10: persistent screen-observation toggle.
  const screenState = deps.screen || null
  // 陪伴设置（说话间隔 / 热情程度 / 自选模型），由 index.js 注入。
  const companionSettings = deps.settings || null
  // R10 M1: the owner's deterministic line shares the desktop bridge's bus.
  const say = createCompanionSay({ bus: deps.bus || null })
  // `op=presence` diagnostics: the heartbeat instance may be attached after the
  // routes are built, so the dep is a getter when the host has one.
  const presenceOf = typeof deps.presence === 'function'
    ? deps.presence
    : () => deps.presence || null
  const presenceFile = desktopSettings(config).presenceFile
  const publicUrl = typeof config?.publicUrl === 'string' ? config.publicUrl : null

  /* ---------------- P2 companion (Web ops) ---------------- */

  function companionUnavailable() {
    return json({ ok: false, reason: 'companion-disabled' }, 503)
  }

  /** Same-origin gate for companion POSTs (`Origin` absent = non-browser). */
  function companionOriginOk(request) {
    // Browsers label the request itself; that survives proxies that rewrite
    // `Origin`/`Host` and is the cheapest reliable same-origin signal.
    let fetchSite = ''
    try { fetchSite = String(request.headers.get('sec-fetch-site') || '').toLowerCase() } catch {}
    if (fetchSite === 'cross-site') return false
    if (fetchSite === 'same-origin' || fetchSite === 'same-site') return true

    let origin = ''
    try { origin = request.headers.get('origin') || '' } catch { origin = '' }
    if (!origin || origin === 'null') return !origin
    let parsed
    try {
      parsed = new URL(origin)
    } catch {
      return false
    }
    // The `/api` route is served by DSH itself, so the page's origin is the
    // request URL's origin. `Host` is a forbidden fetch header and is not
    // reliably readable from a Request, hence this comparison comes first.
    try {
      const self = new URL(request.url)
      if (self.origin === parsed.origin) return true
      if (self.host === parsed.host) return true
    } catch {}
    let host = ''
    try { host = request.headers.get('host') || '' } catch { host = '' }
    if (host && parsed.host === host) return true
    if (publicUrl) {
      try {
        if (new URL(publicUrl).host === parsed.host) return true
      } catch {}
    }
    return false
  }

  /**
   * `GET ?op=companion-state&since=<seq>`: the Web overlay's 1 s poll.
   *
   * `since` is the last seq the page rendered; the feed hands back a speech
   * (and/or cue) exactly once. The rest of the payload is the same panel state
   * the desktop tray sees, so the browser panel and the shell never disagree.
   */
  function handleCompanionState(url) {
    if (!companion) return companionUnavailable()
    const raw = url.searchParams.get('since')
    const since = raw != null && raw !== '' && Number.isFinite(Number(raw)) ? Number(raw) : 0
    const feed = companionFeed ? companionFeed.state(since) : { seq: 0, speech: null, cue: null }
    const snapshot = safeSnapshot(companion)
    const payload = companionStatePayload(companion, {
      seq: feed.seq,
      speech: feed.speech,
      cue: feed.cue,
      lastSpeech: snapshot.lastSpeech ?? null,
    })
    return json(payload)
  }

  async function handleCompanionPost(request, op) {
    if (!companion) return companionUnavailable()
    if (!companionOriginOk(request)) return json({ ok: false, reason: 'cross-origin' }, 403)
    const parsed = await readJsonBody(request, COMPANION_JSON_MAX_BODY)
    if (!parsed.ok) return json({ ok: false, reason: parsed.reason }, 400)
    const body = parsed.body
    if (op === 'companion-mute') {
      const result = companionMute(companion, body)
      if (!result.ok) return json(result, result.reason === 'companion-unavailable' ? 503 : 400)
      return json({ ok: true, mutedUntil: result.mutedUntil })
    }
    if (op === 'companion-scene') {
      const result = companionSetScene(companion, body)
      if (!result.ok) return json(result, result.reason === 'companion-unavailable' ? 503 : 400)
      return json({ ok: true, changed: result.changed, current: result.current })
    }
    if (op === 'companion-toggle') {
      const result = companionToggle(companion, body)
      if (!result.ok) return json(result, result.reason === 'companion-unavailable' ? 503 : 400)
      return json({ ok: true, enabled: result.enabled })
    }
    if (op === 'companion-input') {
      // Web typing is a producer for the same DND key the shell feeds from
      // Win32 input idle. The policy expires it by TTL, so a missed "stopped
      // typing" event cannot silence the companion forever.
      const typing = body.typing !== false
      try {
        if (typeof companion.setDnd === 'function') companion.setDnd({ inputActive: typing }, 'web')
        else return json({ ok: false, reason: 'companion-unavailable' }, 503)
      } catch (error) {
        return json({ ok: false, reason: 'dnd-failed', error: String(error?.message || error) }, 500)
      }
      return json({ ok: true, typing })
    }
    return json({ ok: false, reason: 'unknown-op' }, 404)
  }

  /**
   * `GET ?op=companion-settings` —— 设置页一次拿齐：写进磁盘的设置、当前真正
   * 生效的值、说话间隔闸门读数，以及可选模型目录。
   */
  async function handleCompanionSettingsGet() {
    if (!companionSettings) return json({ ok: false, reason: 'settings-unavailable' }, 503)
    const catalog = await companionSettings.catalog()
    const snapshot = safeSnapshot(companion)
    const policy = snapshot.policy && typeof snapshot.policy === 'object' ? snapshot.policy : {}
    const route = snapshot.voice && snapshot.voice.route && typeof snapshot.voice.route === 'object'
      ? snapshot.voice.route
      : null
    return json({
      ok: true,
      settings: companionSettings.get(),
      effective: {
        minGapSec: Number.isFinite(policy.minGapSec) ? policy.minGapSec : 0,
        passion: PASSION_IDS.includes(policy.passion) ? policy.passion : 'normal',
        model: route && route.provider && route.model
          ? { provider: String(route.provider), model: String(route.model), reasoningEffort: route.reasoningEffort ?? null }
          : null,
      },
      gate: {
        lastSpokenAt: Number.isFinite(policy.lastSpokenAt) ? policy.lastSpokenAt : null,
        nextSpeakAt: Number.isFinite(policy.nextSpeakAt) ? policy.nextSpeakAt : 0,
        gapRemainingMs: Number.isFinite(policy.gapRemainingMs) ? policy.gapRemainingMs : 0,
        // 节拍模式（说话间隔 > 0）：到点了就必须说一句。设置页据此显示
        // 「每 N 秒一句 / 下次到点」；`due=false` 表示还在间隔里。
        cadence: policy.cadence && typeof policy.cadence === 'object'
          ? {
              enabled: policy.cadence.enabled === true,
              dueAt: Number.isFinite(policy.cadence.dueAt) ? policy.cadence.dueAt : null,
              due: policy.cadence.due === true,
            }
          : { enabled: false, dueAt: null, due: false },
        // 「上一次为什么没说」：节拍没有可用观察（cadence-no-observation）、静音、
        // 安静时段、硬 DND … 设置页据此解释「到点了却没出声」。
        lastSilent: snapshot.lastSilent && typeof snapshot.lastSilent === 'object'
          ? {
              reason: typeof snapshot.lastSilent.reason === 'string' ? snapshot.lastSilent.reason : '',
              at: Number.isFinite(snapshot.lastSilent.at) ? snapshot.lastSilent.at : null,
            }
          : null,
      },
      catalog: catalog.catalog || null,
      catalogUnavailable: catalog.catalogUnavailable === true,
      catalogReason: catalog.reason || null,
    })
  }

  /**
   * `POST ?op=companion-settings` —— 写设置并立刻生效（说话间隔 / 热情程度 /
   * 模型）。`model: null` 表示改回跟随宿主配置。
   */
  async function handleCompanionSettingsPost(request) {
    if (!companionSettings) return json({ ok: false, reason: 'settings-unavailable' }, 503)
    if (!companionOriginOk(request)) return json({ ok: false, reason: 'cross-origin' }, 403)
    const parsed = await readJsonBody(request, COMPANION_JSON_MAX_BODY)
    if (!parsed.ok) return json({ ok: false, reason: parsed.reason }, 400)
    const body = parsed.body
    if (body.minGapSec !== undefined) {
      const seconds = Number(body.minGapSec)
      if (!Number.isFinite(seconds) || seconds < 0 || seconds > MIN_GAP_MAX_SEC) {
        return json({ ok: false, reason: 'bad-seconds' }, 400)
      }
    }
    if (body.passion !== undefined && body.passion !== null && !PASSION_IDS.includes(body.passion)) {
      return json({ ok: false, reason: 'bad-passion' }, 400)
    }
    if (body.model !== undefined && body.model !== null) {
      const provider = typeof body.model?.provider === 'string' ? body.model.provider.trim() : ''
      const model = typeof body.model?.model === 'string' ? body.model.model.trim() : ''
      if (!provider || !model) return json({ ok: false, reason: 'bad-model' }, 400)
    }
    const result = await companionSettings.patch({
      ...(body.minGapSec === undefined ? {} : { minGapSec: Number(body.minGapSec) }),
      ...(body.passion === undefined ? {} : { passion: body.passion }),
      ...(body.model === undefined ? {} : { model: body.model }),
    })
    return json(result, result.ok === false ? 400 : 200)
  }

  /**
   * R10 M1 (§5): `POST ?op=companion-say` — same-origin, no credential (the Web
   * page itself is already authenticated by DSH). Bypasses the companion
   * runtime's budget/DND/quiet gates on purpose: it is a stage test.
   */
  async function handleCompanionSayPost(request) {
    if (!companionOriginOk(request)) return json({ ok: false, reason: 'cross-origin' }, 403)
    const parsed = await readJsonBody(request, COMPANION_JSON_MAX_BODY)
    if (!parsed.ok) return json({ ok: false, reason: parsed.reason }, 400)
    const result = say(parsed.body)
    if (!result.ok) return json({ ok: false, reason: result.reason }, result.status || 400)
    return json({ ok: true, id: result.id, at: result.at, ...(result.deduped ? { deduped: true } : {}) })
  }

  /**
   * Owner-only observation probe (`POST ?op=companion-observe`).
   *
   * Feeds one manual observation through the real companion path, so the
   * dialogue engine (ledger + voice card + beats) can be verified end-to-end
   * without waiting for a screen sample. Same-origin only, like `companion-say`;
   * it is a probe, not a product surface.
   */
  async function handleCompanionObservePost(request) {
    if (!companion) return json({ ok: false, reason: 'companion-unavailable' }, 503)
    if (!companionOriginOk(request)) return json({ ok: false, reason: 'cross-origin' }, 403)
    const parsed = await readJsonBody(request, COMPANION_JSON_MAX_BODY)
    if (!parsed.ok) return json({ ok: false, reason: parsed.reason }, 400)
    const body = parsed.body
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return json({ ok: false, reason: 'invalid-body' }, 400)
    }
    try {
      const result = typeof companion.submit === 'function'
        ? companion.submit({ ...body, source: 'manual' })
        : null
      if (!result) return json({ ok: false, reason: 'submit-unavailable' }, 503)
      return json({
        ok: true,
        accepted: result.accepted === true,
        reason: result.reason || null,
        observationId: result.observationId || null,
        sceneChanged: result.sceneChanged === true,
      })
    } catch (error) {
      return json({ ok: false, reason: 'submit-failed', error: String(error?.message || error) }, 500)
    }
  }

  /**
   * R10 M1 (§1) read-only heartbeat diagnostics. No credential is required (it
   * exposes no secret, only the presence path/pid/timestamps), so the owner can
   * check a running host without restarting it.
   */
  function handlePresenceGet() {
    const presence = presenceOf()
    const diagnostics = presence && typeof presence.diagnostics === 'function'
      ? presence.diagnostics()
      : {
        path: presence?.path ?? null,
        running: Boolean(presence?.running),
        heartbeatMs: PRESENCE_HEARTBEAT_MS,
      }
    const file = readPresenceFile(diagnostics.path || presenceFile)
    const value = file.value || {}
    const heartbeatMs = Number.isFinite(value.heartbeatMs) ? value.heartbeatMs : diagnostics.heartbeatMs
    const staleAfterMs = Math.min(10_000, Math.max(1, heartbeatMs || PRESENCE_HEARTBEAT_MS) * 3)
    return json({
      ok: true,
      // Same field names as `/info.presence`, so one diagnosis reads both.
      presence: {
        file: diagnostics.path || presenceFile,
        running: Boolean(diagnostics.running ?? presence?.running),
        heartbeatMs: diagnostics.heartbeatMs ?? PRESENCE_HEARTBEAT_MS,
        writes: diagnostics.writes ?? 0,
        failures: diagnostics.failures ?? 0,
        retries: diagnostics.retries ?? 0,
        deferred: Boolean(diagnostics.deferred),
        originReady: Boolean(diagnostics.originReady),
        startedAt: diagnostics.startedAt ?? null,
        lastWriteAt: diagnostics.lastWriteAt ?? null,
        updatedAt: diagnostics.lastWriteAt ?? (Number.isFinite(value.updatedAt) ? value.updatedAt : null),
        error: diagnostics.lastError ?? null,
        errorLog: diagnostics.errorLog ?? null,
        pid: diagnostics.pid ?? process.pid,
      },
      file: {
        path: file.path || presenceFile,
        exists: file.exists,
        ok: file.ok,
        error: file.error,
        ageMs: file.ageMs,
        mtimeMs: file.mtimeMs,
        size: file.size,
        staleAfterMs,
        stale: file.exists ? !(file.ageMs != null && file.ageMs <= staleAfterMs) : null,
        // Only the non-secret fields are echoed; the token never enters this
        // payload (presence only carries `grantFile`, a path).
        hostId: typeof value.hostId === 'string' ? value.hostId : null,
        baseUrl: typeof value.baseUrl === 'string' ? value.baseUrl : null,
        port: Number.isFinite(value.port) ? value.port : null,
        grantFile: typeof value.grantFile === 'string' ? value.grantFile : null,
        pid: Number.isFinite(value.pid) ? value.pid : null,
        updatedAt: Number.isFinite(value.updatedAt) ? value.updatedAt : null,
        heartbeatMs: Number.isFinite(value.heartbeatMs) ? value.heartbeatMs : null,
      },
      serverTime: Date.now(),
    })
  }

  /* ---------------- R10 M5 · pairing (Web ops) ---------------- */

  function pairingUnavailable() {
    return json({ ok: false, reason: 'pairing-unavailable' }, 503)
  }

  /** `GET ?op=pair-pending` — devices + waiting codes (no secrets/tokens). */
  function handlePairPendingGet() {
    if (!deviceService) return pairingUnavailable()
    const view = deviceService.pendingList()
    return json({
      ok: true,
      available: true,
      devices: view.devices,
      pending: view.pending,
      serverTime: Date.now(),
    })
  }

  /** `POST ?op=pair-approve {code, allow}` — same-origin DSH operator action. */
  async function handlePairApprovePost(request) {
    if (!companionOriginOk(request)) return json({ ok: false, reason: 'cross-origin' }, 403)
    if (!deviceService) return pairingUnavailable()
    const parsed = await readJsonBody(request, COMPANION_JSON_MAX_BODY)
    if (!parsed.ok) return json({ ok: false, reason: parsed.reason }, 400)
    const result = deviceService.approve({ code: parsed.body.code, allow: parsed.body.allow })
    if (!result.ok) return json({ ok: false, reason: result.reason }, result.status || 400)
    return json({ ok: true, denied: result.denied === true, device: result.device || null })
  }

  /** `POST ?op=device-revoke {deviceId}`. */
  async function handleDeviceRevokePost(request) {
    if (!companionOriginOk(request)) return json({ ok: false, reason: 'cross-origin' }, 403)
    if (!deviceService) return pairingUnavailable()
    const parsed = await readJsonBody(request, COMPANION_JSON_MAX_BODY)
    if (!parsed.ok) return json({ ok: false, reason: parsed.reason }, 400)
    const result = deviceService.revoke({ deviceId: parsed.body.deviceId })
    if (!result.ok) return json({ ok: false, reason: result.reason }, result.status || 400)
    return json({ ok: true, revoked: result.revoked === true })
  }

  /* ---------------- R10 · owner activity (Web op) ---------------- */

  /** `POST ?op=companion-activity` — same reset as the desktop route. */
  async function handleCompanionActivityPost(request) {
    if (!companionOriginOk(request)) return json({ ok: false, reason: 'cross-origin' }, 403)
    if (!companion) return json({ ok: false, reason: 'companion-disabled' }, 503)
    const at = Date.now()
    try {
      if (typeof companion.noteUserActivity === 'function') companion.noteUserActivity({ at })
      else if (typeof companion.policy?.noteUserActivity === 'function') companion.policy.noteUserActivity({ at })
      if (typeof companion.setDnd === 'function') companion.setDnd({ subagentRunning: false }, 'host')
      else if (typeof companion.policy?.setDnd === 'function') companion.policy.setDnd({ subagentRunning: false })
    } catch (error) {
      return json({ ok: false, reason: 'activity-failed', error: String(error?.message || error) }, 500)
    }
    const snapshot = safeSnapshot(companion)
    const policy = snapshot.policy && typeof snapshot.policy === 'object' ? snapshot.policy : {}
    return json({
      ok: true,
      ignoredUntil: Number.isFinite(policy.ignoredUntil) ? policy.ignoredUntil : null,
      ignoredRemainingMs: Number.isFinite(policy.ignoredRemainingMs) ? policy.ignoredRemainingMs : 0,
      dnd: policy.dnd && typeof policy.dnd === 'object' ? policy.dnd : null,
      serverTime: Date.now(),
    })
  }

  /* ---------------- R10 · screen observation (Web ops) ---------------- */

  /** `GET ?op=screen-state` — the shared 1 Hz store reads this. */
  function handleScreenStateGet() {
    if (!screenState) return json({ ok: false, reason: 'screen-state-unavailable' }, 503)
    return json({ ok: true, enabled: screenState.enabled, applied: screenState.snapshot().applied })
  }

  /** `POST ?op=screen-toggle {enabled}` — same-origin DSH UI. */
  async function handleScreenTogglePost(request) {
    if (!companionOriginOk(request)) return json({ ok: false, reason: 'cross-origin' }, 403)
    if (!screenState) return json({ ok: false, reason: 'screen-state-unavailable' }, 503)
    const parsed = await readJsonBody(request, COMPANION_JSON_MAX_BODY)
    if (!parsed.ok) return json({ ok: false, reason: parsed.reason }, 400)
    if (typeof parsed.body.enabled !== 'boolean') return json({ ok: false, reason: 'enabled-required' }, 400)
    const result = screenState.setEnabled(parsed.body.enabled)
    try {
      publishBus(deps.bus, { type: 'screen.state', data: { enabled: result.enabled, changed: result.changed } })
    } catch {
      /* the SSE frame is advisory */
    }
    return json({ ok: true, enabled: result.enabled, changed: result.changed, applied: result.applied })
  }

  /* ---------------- R10 P3-A · extension token (settings copy) ---------------- */

  /**
   * Same-origin only: the DSH page (and only it) may read the extension token so
   * the settings row can copy it into the extension's popup. No CORS headers, and
   * the token is never logged.
   */
  function handleExtTokenGet() {
    if (!extensionService) return json({ ok: false, reason: 'extension-unavailable' }, 503)
    return json({
      ok: true,
      token: extensionService.token,
      extIdHint: extensionService.extIdHint || null,
      tokenFile: extensionService.tokenFile || null,
    })
  }

  /* ---------------- R10 P2 · session + call (Web ops) ---------------- */

  const sessionUnavailableJson = () => json({ ok: false, reason: 'session-unavailable' }, 503)
  const callUnavailableJson = () => json({ ok: false, reason: 'call-unavailable' }, 503)

  async function handleSessionGet() {
    if (!sessionService) return sessionUnavailableJson()
    const result = await sessionService.current()
    if (!result.ok) return json({ ok: false, reason: result.reason }, 503)
    return json({
      ok: true,
      bound: result.bound,
      session: result.session,
      catalog: result.catalog || null,
      catalogUnavailable: result.catalogUnavailable === true,
      degraded: result.degraded === true,
      reason: result.reason || null,
      at: result.at,
    })
  }

  async function handleSessionCandidatesGet(url) {
    if (!sessionService) return sessionUnavailableJson()
    const rawLimit = url.searchParams.get('limit')
    const result = await sessionService.candidates({ limit: rawLimit == null || rawLimit === '' ? 20 : Number(rawLimit) })
    if (!result.ok) return json({ ok: false, reason: result.reason }, 503)
    return json({
      ok: true,
      sessions: result.sessions,
      degraded: result.degraded === true,
      catalogUnavailable: result.catalogUnavailable === true,
      reason: result.reason || null,
    })
  }

  /**
   * Combined 1 Hz poll for the DSH-side badges/HUD/panel: one request returns
   * the bound session, the call state and the missed count from the same host
   * clock. (`op=session` + `op=call` remain available individually.)
   */
  async function handleSessionStatusGet() {
    if (!sessionService) return sessionUnavailableJson()
    const result = await sessionService.current()
    if (!result.ok) return json({ ok: false, reason: result.reason }, 503)
    const callState = callService ? callService.state() : null
    const companionSnapshot = companion && typeof companion.snapshot === 'function' ? companion.snapshot() : null
    return json(sessionStatusPayload({
      result,
      callState,
      companionSnapshot,
      screenEnabled: screenState ? screenState.enabled : true,
    }))
  }

  async function handleSessionBindPost(request) {
    if (!companionOriginOk(request)) return json({ ok: false, reason: 'cross-origin' }, 403)
    if (!sessionService) return sessionUnavailableJson()
    const parsed = await readJsonBody(request, COMPANION_JSON_MAX_BODY)
    if (!parsed.ok) return json({ ok: false, reason: parsed.reason }, 400)
    // §lead: auto-bind is the DSH client's active chat; no list() validation.
    const result = await sessionService.bind(parsed.body.sessionId, {
      title: parsed.body.title,
      model: parsed.body.model,
      reasoningEffort: parsed.body.reasoningEffort,
    })
    if (!result.ok) return json({ ok: false, reason: result.reason }, result.status || 400)
    return json({ ok: true, session: result.session, degraded: result.degraded === true })
  }

  async function handleSessionSelectPost(request) {
    if (!companionOriginOk(request)) return json({ ok: false, reason: 'cross-origin' }, 403)
    if (!sessionService) return sessionUnavailableJson()
    const parsed = await readJsonBody(request, COMPANION_JSON_MAX_BODY)
    if (!parsed.ok) return json({ ok: false, reason: parsed.reason }, 400)
    const result = await sessionService.select({
      sessionId: parsed.body.sessionId,
      provider: parsed.body.provider,
      model: parsed.body.model,
      reasoningEffort: parsed.body.reasoningEffort,
    })
    if (!result.ok) return json({ ok: false, reason: result.reason }, result.status || 400)
    return json({ ok: true, session: result.session, selected: result.selected })
  }

  function handleCallGet() {
    if (!callService) return callUnavailableJson()
    return json(callService.state())
  }

  function handleCallRecordsGet(url) {
    if (!callService) return callUnavailableJson()
    const rawLimit = url.searchParams.get('limit')
    return json(callService.records({ limit: rawLimit == null || rawLimit === '' ? 50 : Number(rawLimit) }))
  }

  async function handleCallPost(request) {
    if (!companionOriginOk(request)) return json({ ok: false, reason: 'cross-origin' }, 403)
    if (!callService) return callUnavailableJson()
    const parsed = await readJsonBody(request, COMPANION_JSON_MAX_BODY)
    if (!parsed.ok) return json({ ok: false, reason: parsed.reason }, 400)
    const action = typeof parsed.body.action === 'string' ? parsed.body.action : ''
    if (action === 'start') {
      const result = await callService.start({ sessionId: parsed.body.sessionId, source: 'user' })
      if (!result.ok) return json({ ok: false, reason: result.reason }, result.status || 400)
      return json({
        ok: true,
        callId: result.callId,
        startedAt: result.startedAt,
        serverTime: result.serverTime,
        call: result.call,
      })
    }
    if (action === 'end') {
      const result = await callService.end({ callId: parsed.body.callId, reason: parsed.body.reason })
      if (!result.ok) return json({ ok: false, reason: result.reason }, result.status || 400)
      return json({ ok: true, record: result.record, call: result.call })
    }
    if (action === 'answer') {
      const result = callService.answer()
      if (!result.ok) return json({ ok: false, reason: result.reason }, result.status || 400)
      return json({ ok: true, call: result.call })
    }
    if (action === 'decline') {
      const result = await callService.decline()
      if (!result.ok) return json({ ok: false, reason: result.reason }, result.status || 400)
      return json({ ok: true, call: result.call })
    }
    if (action === 'ack') return json(callService.acknowledgeMissed())
    return json({ ok: false, reason: 'unknown-action' }, 400)
  }

  /* ---------------- N6 memory ---------------- */

  function memoryUnavailable() {
    return json({ ok: false, reason: 'memory-unavailable' }, 503)
  }

  async function handleMemoryPost(request) {
    if (!memory) return memoryUnavailable()
    const parsed = await readJsonBody(request, MAX_MEMORY_BODY)
    if (!parsed.ok) return json({ ok: false, reason: parsed.reason }, 400)
    const body = parsed.body
    const action = String(body.action || '')
    try {
      if (action === 'remember') {
        const result = memory.remember({
          layer: body.layer,
          kind: body.kind,
          text: body.text,
          evidence: body.evidence,
          confidence: body.confidence,
          valence: body.valence,
          arousal: body.arousal,
          ttlMs: body.ttlMs,
          meta: body.meta,
        })
        return json({ ok: !!result.ok, reason: result.reason, duplicate: !!result.duplicate, entry: result.entry })
      }
      if (action === 'recall') {
        const entries = memory.recall(body.query ?? '', { layer: body.layer, limit: 20 })
        return json({ ok: true, count: entries.length, entries })
      }
      if (action === 'mood') {
        const result = memory.setMood({ valence: body.valence, arousal: body.arousal, label: body.label })
        return json({ ok: !!result.ok, reason: result.reason, mood: result.mood || memory.mood() })
      }
      if (action === 'cursor') {
        const result = memory.cursor(body.key, {
          positionMs: body.positionMs,
          label: body.label,
          media: body.media,
          episode: body.episode,
          evidence: body.evidence,
        })
        if (result && result.ok === false) return json({ ok: false, reason: result.reason }, 400)
        return json({ ok: true, cursor: result })
      }
      if (action === 'settings') {
        const result = memory.settings(body.settings || body.patch || {})
        if (result && result.ok === false) return json({ ok: false, reason: result.reason }, 400)
        return json({ ok: true, settings: result })
      }
      if (action === 'clear') {
        const result = memory.clear(body.layer || 'all')
        return json({ ok: true, cleared: result.cleared, layer: body.layer || 'all' })
      }
      if (action === 'session') {
        const id = typeof body.sessionId === 'string' ? body.sessionId.slice(0, 120) : ''
        if (!id) return json({ ok: false, reason: 'session-required' }, 400)
        memory.session(id)
        return json({ ok: true, sessionId: memory.snapshot().activeSessionId })
      }
      if (action === 'flush') {
        memory.flush()
        return json({ ok: true })
      }
      return json({ ok: false, reason: 'unknown-action' }, 400)
    } catch (error) {
      return json({ ok: false, reason: `memory-error:${String(error?.message || error)}` }, 500)
    }
  }

  function handleMemoryGet(url) {
    if (!memory) return memoryUnavailable()
    const op = url.searchParams.get('op') || ''
    if (op === 'memory') return json({ ok: true, version: MEMORY_VERSION, snapshot: memory.snapshot() })
    if (op === 'memory-brief') {
      const brief = buildMemoryBrief(memory, {})
      return json({ ok: true, ...brief })
    }
    return json({ ok: false, reason: 'unknown-op' }, 404)
  }

  /* ---------------- N4.2 voice ---------------- */

  async function handleVoiceGet(url) {
    if (!voice) return json({ ok: false, reason: 'voice-unavailable' }, 503)
    const op = url.searchParams.get('op')
    if (op === 'voice-manifest') {
      const clips = await voice.list().catch(() => [])
      const safe = (clips || []).map(clip => ({
        id: clip.id,
        emotion: clip.emotion,
        text: clip.text,
        durationMs: clip.durationMs,
        atSec: clip.atSec,
        sentences: clip.sentences,
        sha256: clip.sha256,
        bytes: clip.bytes,
        audioUrl: `${ROUTE}?op=voice&id=${encodeURIComponent(clip.id)}`,
      }))
      return json({ ok: true, clips: safe })
    }
    if (op === 'voice-info') return json({ ok: true, info: await voice.info().catch(() => null) })
    const id = url.searchParams.get('id') || ''
    const name = url.searchParams.get('name') || ''
    if (!id && !name) return json({ ok: false, reason: 'id-required' }, 400)
    const found = await voice.read({ id: id || undefined, name: name || undefined }).catch(error => ({ ok: false, code: 'read-error', message: String(error?.message || error) }))
    if (!found.ok) {
      return json({ ok: false, reason: found.code || 'not_found' }, found.code === 'provider_unavailable' ? 503 : 404)
    }
    return new Response(found.bytes, {
      headers: {
        'content-type': found.contentType || 'audio/wav',
        'content-length': String(found.bytes.length),
        'cache-control': 'public, max-age=3600',
        'accept-ranges': 'bytes',
      },
    })
  }

  async function handleVoicePost(request) {
    if (!voice) return json({ ok: false, reason: 'voice-unavailable' }, 503)
    const parsed = await readJsonBody(request, 16 * 1024)
    if (!parsed.ok) return json({ ok: false, reason: parsed.reason }, 400)
    const { text, id, provider, voice: voiceName } = parsed.body
    const result = await voice.synthesize({ text, id, provider, voice: voiceName }).catch(error => ({
      ok: false,
      code: 'synthesize-error',
      message: String(error?.message || error),
    }))
    if (!result.ok) {
      return json({ ok: false, reason: result.code || 'not_found', errors: result.errors }, 200)
    }
    // A freshly synthesized clip lives in `voiceDir/generated/` and is not in
    // the manifest yet; serve it by its safe relative path instead of a 404 id.
    let viaName = null
    if (voice.dir && result.file) {
      const relative = path.relative(path.resolve(voice.dir), path.resolve(result.file))
      if (relative && !relative.startsWith('..') && !path.isAbsolute(relative)) viaName = relative.split(path.sep).join('/')
    }
    const audioUrl = viaName
      ? `${ROUTE}?op=voice&name=${encodeURIComponent(viaName)}`
      : result.clip?.id
        ? `${ROUTE}?op=voice&id=${encodeURIComponent(result.clip.id)}`
        : id ? `${ROUTE}?op=voice&id=${encodeURIComponent(id)}` : null
    return json({
      ok: true,
      id: result.clip?.id || id || null,
      provider: result.provider,
      durationMs: result.durationMs ?? result.clip?.durationMs ?? null,
      sentences: result.sentences || result.clip?.sentences || [],
      audioUrl,
      fallbacks: result.fallbacks || [],
    })
  }

  /* ---------------- settings ---------------- */

  function handleSettingsGet() {
    const snapshot = memory ? memory.snapshot() : null
    return json({
      ok: true,
      memory: snapshot
        ? { version: MEMORY_VERSION, enabled: snapshot.settings.enabled, retentionDays: snapshot.settings.retentionDays, counts: snapshot.counts, mood: snapshot.mood }
        : { available: false },
      voice: voice ? { available: true, dir: Boolean(voice.dir), provider: voice.provider } : { available: false },
      screen: { ocr: Boolean(deps.screenOcr || deps.createOcr) },
      model: { configured: Boolean(modelDir) },
    })
  }

  async function handle(request) {
    const url = new URL(request.url)
    if (request.method === 'POST') {
      const op = url.searchParams.get('op') || ''
      if (op === 'plan') return handlePlan(request)
      if (op === 'memory') return handleMemoryPost(request)
      if (op === 'voice') return handleVoicePost(request)
      if (op === 'companion-mute' || op === 'companion-scene' || op === 'companion-toggle' || op === 'companion-input') {
        return handleCompanionPost(request, op)
      }
      if (op === 'companion-settings') return handleCompanionSettingsPost(request)
      // §5: the deterministic stage probe works with or without the companion
      // runtime (it only needs the cue bus).
      if (op === 'companion-say') return handleCompanionSayPost(request)
      if (op === 'companion-observe') return handleCompanionObservePost(request)
      // R10 P2 (§P2-A/B) mutations.
      if (op === 'session-bind') return handleSessionBindPost(request)
      if (op === 'session-select') return handleSessionSelectPost(request)
      if (op === 'call') return handleCallPost(request)
      // R10 M5 · pairing approvals / device revocation.
      if (op === 'pair-approve') return handlePairApprovePost(request)
      if (op === 'device-revoke') return handleDeviceRevokePost(request)
      if (op === 'screen-toggle') return handleScreenTogglePost(request)
      if (op === 'companion-activity') return handleCompanionActivityPost(request)
      if (op === 'screen-ocr') {
        return handleScreenOcrRequest(request, {
          ocr: deps.screenOcr || null,
          createOcr: typeof deps.createOcr === 'function' ? deps.createOcr : undefined,
          maxBytes: deps.maxOcrBytes,
        })
      }
      return new Response('method not allowed', { status: 405 })
    }
    if (request.method !== 'GET') return new Response('method not allowed', { status: 405 })
    const op = url.searchParams.get('op') || 'model3'
    if (op === 'companion-state') return handleCompanionState(url)
    if (op === 'companion-settings') return handleCompanionSettingsGet()
    // §1: heartbeat diagnostics that never need a credential.
    if (op === 'presence') return handlePresenceGet()
    // R10 P2 (§P2-A/B): bound Session + call, for the DSH-side UI.
    if (op === 'session') return handleSessionGet()
    if (op === 'session-candidates') return handleSessionCandidatesGet(url)
    if (op === 'session-status') return handleSessionStatusGet()
    if (op === 'call') return handleCallGet()
    if (op === 'call-records') return handleCallRecordsGet(url)
    if (op === 'ext-token') return handleExtTokenGet()
    // R10 M5 · pairing panel.
    if (op === 'pair-pending') return handlePairPendingGet()
    // R10 · screen-observation toggle.
    if (op === 'screen-state') return handleScreenStateGet()
    if (op === 'memory' || op === 'memory-brief') return handleMemoryGet(url)
    if (op === 'voice' || op === 'voice-manifest' || op === 'voice-info') return handleVoiceGet(url)
    if (op === 'settings') return handleSettingsGet()
    if (!modelDir) return Response.json({ error: 'modelDir not configured' }, { status: 503 })
    try {
      if (op === 'info') {
        const model3 = path.resolve(modelDir, modelFile)
        const core = corePath ? await stat(corePath).then(() => true, () => false) : false
        return Response.json({
          ok: true,
          configured: true,
          modelFile,
          core,
          route: ROUTE,
          model3: await stat(model3).then(() => true, () => false),
        })
      }
      if (op === 'core') {
        if (!corePath) return new Response('core not configured', { status: 503 })
        const bytes = await readFile(corePath)
        return new Response(bytes, { headers: { 'content-type': TYPES['.js'], 'cache-control': 'no-store' } })
      }
      if (op === 'model3') {
        return new Response(JSON.stringify(await readModel3(modelDir, modelFile)), {
          headers: { 'content-type': TYPES['.json'], 'cache-control': 'no-store' },
        })
      }
      if (op === 'file') {
        const name = safeName(url.searchParams.get('name'))
        if (!name) return new Response('bad file name', { status: 400 })
        const file = path.resolve(modelDir, name)
        if (!file.startsWith(modelDir + path.sep)) return new Response('bad file name', { status: 400 })
        const bytes = await readFile(file)
        return new Response(bytes, {
          headers: { 'content-type': TYPES[path.extname(name).toLowerCase()], 'cache-control': 'public, max-age=3600' },
        })
      }
      return new Response('unknown op', { status: 404 })
    } catch (error) {
      return Response.json({ error: String(error?.message || error) }, { status: 500 })
    }
  }

  return { route: ROUTE, handle, modelDir, corePath }
}

export function registerModelRoute(ctx, config, services = {}, extra = {}) {
  // N4B: build the Host director once per plugin apply. A host without an LLM
  // service keeps `planner: null`; GET is unaffected and POST answers 503.
  // N4.2/N5/N6: memory, voice and screen OCR are optional services; the route
  // answers 503 for the op instead of failing plugin boot when absent.
  // P2: `extra.companion` + `extra.companionFeed` add the `companion-*` ops.
  const deps = {
    planner: null,
    memory: services.memory || null,
    voice: services.voice || null,
    screenOcr: services.screenOcr || null,
    createOcr: typeof services.createOcr === 'function' ? services.createOcr : undefined,
    companion: extra.companion || services.companion || null,
    companionFeed: extra.companionFeed || services.companionFeed || null,
    // R10 M1: `op=companion-say` publishes onto the shared cue bus;
    // `op=presence` reads the (possibly later-attached) heartbeat instance.
    bus: extra.bus || services.bus || null,
    presence: extra.presence || services.presence || null,
    // R10 P2: the same bound-session/call services the desktop routes use.
    session: extra.session || services.session || null,
    call: extra.call || services.call || null,
    extension: extra.extension || services.extension || null,
    device: extra.device || services.device || null,
    screen: extra.screen || services.screen || null,
    // 陪伴设置（说话间隔 / 热情程度 / 自选模型）：`op=companion-settings` 用。
    settings: extra.settings || services.settings || null,
  }
  try {
    if (ctx && ctx.llm && typeof ctx.llm.stream === 'function') {
      deps.planner = createPlanner({ ctx, config })
    }
  } catch {
    deps.planner = null
  }
  const built = createModelRoute(config, deps)
  built.deps = deps
  // Unit tests use a bare mock context; a real Host always provides inject.
  if (typeof ctx.inject !== 'function') return built
  ctx.inject(['connection'], scoped => {
    scoped.effect(
      () => scoped.connection.fetch.register({
        path: built.route,
        methods: ['GET', 'POST'],
        requestBody: 'buffered',
        fetch: built.handle,
      }),
      'live2d fatfish model route',
    )
  })
  return built
}

/* ==================================================================== */
/* W2 · desktop surface `/desktop/live2d/*`                             */
/* ==================================================================== */

const DESKTOP_PREFIX = '/desktop/live2d'
const DESKTOP_PATHS = Object.freeze({
  stage: `${DESKTOP_PREFIX}/stage`,
  app: `${DESKTOP_PREFIX}/app.js`,
  core: `${DESKTOP_PREFIX}/core`,
  model: `${DESKTOP_PREFIX}/model`,
  stream: `${DESKTOP_PREFIX}/stream`,
  auth: `${DESKTOP_PREFIX}/auth`,
  interaction: `${DESKTOP_PREFIX}/interaction`,
  info: `${DESKTOP_PREFIX}/info`,
  status: `${DESKTOP_PREFIX}/status`,
  // P2 companion surface (§12). The shell posts a captured frame and the
  // desktop page's tray reads/mutates the companion state.
  screenFrame: `${DESKTOP_PREFIX}/screen-frame`,
  companionState: `${DESKTOP_PREFIX}/companion/state`,
  // R10 M1 §5: the deterministic "say this line" probe.
  companionSay: `${DESKTOP_PREFIX}/companion/say`,
  // 会说话 2.1: owner-only observation probe (feeds the real voice path).
  companionObserve: `${DESKTOP_PREFIX}/companion/observe`,
  // R10: "让 DSH 看屏幕" toggle (observation only; companion stays on).
  companionScreen: `${DESKTOP_PREFIX}/companion/screen`,
  // R10: owner "I'm here" — resets the ignored streak / stale DND facts.
  companionActivity: `${DESKTOP_PREFIX}/companion/activity`,
  // R10 P2 (§P2-A/B): bound session + call control.
  session: `${DESKTOP_PREFIX}/session`,
  // A9: the desktop panel's 1 Hz poll. The Web `/api` op needs a DSH login
  // cookie; the desktop page only has the shell's bind cookie, so it needs the
  // same payload behind desktop auth.
  sessionStatus: `${DESKTOP_PREFIX}/session-status`,
  sessionCandidates: `${DESKTOP_PREFIX}/session/candidates`,
  sessionBind: `${DESKTOP_PREFIX}/session/bind`,
  sessionSelect: `${DESKTOP_PREFIX}/session/select`,
  call: `${DESKTOP_PREFIX}/call`,
  callRecords: `${DESKTOP_PREFIX}/call/records`,
  // R10 P3-A: one video fact per second from the browser extension.
  video: `${DESKTOP_PREFIX}/video`,
  // R10 M5: server pairing code (no existing token required).
  pairOffer: `${DESKTOP_PREFIX}/pair/offer`,
  pairStatus: `${DESKTOP_PREFIX}/pair/status`,
  companionMute: `${DESKTOP_PREFIX}/companion/mute`,
  companionScene: `${DESKTOP_PREFIX}/companion/scene`,
  companionToggle: `${DESKTOP_PREFIX}/companion/toggle`,
  companionMusic: `${DESKTOP_PREFIX}/companion/music`,
  companionDnd: `${DESKTOP_PREFIX}/companion/dnd`,
})
const DESKTOP_PROTOCOL = PROTOCOL_VERSION
/** Desktop page/build generation: the shell asserts this on `/info`. */
export const DESKTOP_STAGE_VERSION = 2
const STAGE_HTML_FILE = 'desktop-stage.html'
const STAGE_BUNDLE_FILE = 'desktop-stage.js'
const DESKTOP_MAX_BODY = 16 * 1024
/** §12: one 1280px JPEG frame is a few hundred KB; the hard cap is 4 MB. */
export const COMPANION_FRAME_MAX_BODY = 4 * 1024 * 1024
const COMPANION_JSON_MAX_BODY = 64 * 1024
/** Default meeting/voice apps whose foreground window silences the companion. */
const DEFAULT_MEETING_PROCESSES = Object.freeze([
  'Teams.exe', 'ms-teams.exe', 'Zoom.exe', 'zoom.us', 'slack.exe', 'Webex.exe', 'webexmta.exe',
])
const MISSING_STAGE_PAGE = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8">
<title>大肥鱼 · 桌面舞台（未构建）</title>
<style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#08111f;color:#dcecff;font:15px/1.7 system-ui,sans-serif}code{color:#7fd1ff;background:#12233a;padding:1px 5px;border-radius:5px}</style>
</head><body><main>
<h1>舞台资源还没构建</h1>
<p>主机上运行 <code>node scripts/build-desktop-stage.mjs</code>（或 <code>npm run build</code>），
然后刷新本页。</p>
<p>本文件由 <code>plugin/scripts/build-desktop-stage.mjs</code> 生成（<code>plugin/lib/desktop-stage.html</code>）；
这条占位页说明路由已经接通，但没有构建产物。</p>
</main></body></html>
`

function desktopString(value, fallback = null) {
  return typeof value === 'string' && value.trim() ? value.trim() : fallback
}

/** Normalise `config.desktop` (+ the model fields it reuses) once per boot. */
export function desktopSettings(config = {}) {
  const desktop = config && typeof config.desktop === 'object' && !Array.isArray(config.desktop)
    ? config.desktop
    : null
  const configured = Boolean(desktop)
  const desktopValue = desktop || {}
  const profile = desktopString(desktopValue.profile) || desktopString(process.env.DSH_PROFILE) || 'web'
  const stateDir = desktopString(desktopValue.stateDir)
    || path.join(os.homedir(), '.dsh', 'state', 'live2d-fatfish', profile)
  return {
    // Same rule as `index.js` desktopOptions(): a `desktop` block opts in, and
    // only an explicit `enabled: false` turns the surface (and rollback) off.
    // A config without any `desktop` block stays fully off.
    configured,
    enabled: configured && desktopValue.enabled !== false,
    bindToken: desktopString(desktopValue.bindToken),
    cookieTtlMs: Number.isFinite(desktopValue.cookieTtlMs) ? desktopValue.cookieTtlMs : undefined,
    hostId: desktopString(desktopValue.hostId) || os.hostname(),
    label: desktopString(desktopValue.label) || '姐姐·DSH',
    identity: desktopString(desktopValue.identity) || 'host',
    publicUrl: desktopString(desktopValue.publicUrl),
    stateDir,
    tokenFile: desktopString(desktopValue.tokenFile) || path.join(stateDir, 'desktop-token'),
    // §1: an unconfigured host still advertises itself on the platform default
    // path, so `/info` and the actual heartbeat always agree.
    presenceFile: resolvePresenceFile(desktopValue.presenceFile),
    // P3-A: optional extension id used only for the settings copy/allow hint.
    extId: desktopString(desktopValue.extId) || null,
    // P2: session discovery is opt-in. On Windows `sessionQuery.listSessions`
    // can block the event loop for seconds, so the default is "follow the DSH
    // active session" (client auto-bind) and the host never lists sessions.
    sessionDiscover: desktopValue.session && typeof desktopValue.session === 'object'
      ? desktopValue.session.discover === true
      : false,
    modelDir: desktopString(config.modelDir),
    modelFile: desktopString(config.modelFile) || MODEL_FILE,
    corePath: desktopString(config.corePath),
  }
}

/**
 * Bind token resolution: config first, then the 0600 state file, else a new
 * 32-byte token persisted to that file. The token is never logged and never
 * returned to a client.
 */
export function resolveDesktopBindToken(settings, logger = null) {
  if (settings.bindToken) return { token: settings.bindToken, source: 'config', file: null }
  const file = settings.tokenFile
  try {
    const text = readFileSync(file, 'utf8').trim()
    if (text.length >= 16) return { token: text, source: 'file', file }
  } catch (error) {
    if (error && error.code !== 'ENOENT') {
      logger?.warn?.(`live2d-fatfish: desktop token file unreadable (${String(error?.message || error)})`)
    }
  }
  const token = randomBytes(32).toString('base64url')
  try {
    mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
    writeFileSync(file, `${token}\n`, { mode: 0o600 })
    try { chmodSync(file, 0o600) } catch {}
    return { token, source: 'generated', file }
  } catch (error) {
    logger?.warn?.(`live2d-fatfish: desktop token not persisted (${String(error?.message || error)})`)
    return { token, source: 'ephemeral', file: null }
  }
}

/**
 * Ensure the grant file the presence JSON advertises exists (0600) and holds
 * the token the desktop routes actually accept.
 *
 * `resolveDesktopBindToken` prefers a configured `desktop.bindToken` and then
 * leaves `file: null` — a same-machine shell that only reads the presence file
 * would have nothing to bind with. Persisting the effective token to the state
 * file (the frozen §1 `grantFile` mechanism) keeps config-first hosts
 * discoverable without asking the owner to copy a token into hosts.json.
 *
 * The path is returned even when the token is already persisted, so callers can
 * advertise it. The token is never logged.
 */
export function ensureDesktopGrantFile(settings, resolved, logger = null) {
  const file = settings && typeof settings.tokenFile === 'string' && settings.tokenFile.trim()
    ? settings.tokenFile
    : null
  const token = resolved && typeof resolved.token === 'string' && resolved.token.length >= 16
    ? resolved.token
    : null
  if (!file || !token) return null
  try {
    let current = null
    try {
      current = readFileSync(file, 'utf8').trim()
    } catch (error) {
      if (error && error.code !== 'ENOENT') {
        logger?.warn?.(`live2d-fatfish: desktop grant file unreadable (${String(error?.message || error)})`)
      }
    }
    if (current !== token) {
      mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
      writeFileSync(file, `${token}\n`, { mode: 0o600 })
    }
    try { chmodSync(file, 0o600) } catch {}
    return file
  } catch (error) {
    logger?.warn?.(`live2d-fatfish: desktop grant file not written (${String(error?.message || error)})`)
    return null
  }
}

/** A model reference under the desktop prefix (`sub/dir/name.ext` kept). */
function desktopModelUrl(name) {
  return `${DESKTOP_PATHS.model}/${String(name).split('/').map(encodeURIComponent).join('/')}`
}

/** Relative path that cannot escape its root; null when unsafe. */
function safeRelativePath(name) {
  if (typeof name !== 'string' || !name || name.length > 400) return null
  if (name.includes('\\') || name.includes('\0') || name.startsWith('/')) return null
  const parts = name.split('/')
  if (parts.some(part => part === '' || part === '.' || part === '..')) return null
  return parts.join('/')
}

/** `a/b/c.png` -> `a/b/c.png` with each segment percent-encoded. */
function encodeModelPath(name) {
  return String(name).split('/').map(encodeURIComponent).join('/')
}

/** Read one header from a node request (string, trimmed). */
function desktopHeader(req, name) {
  const headers = req && req.headers && typeof req.headers === 'object' ? req.headers : null
  if (!headers) return ''
  const value = headers[name] ?? headers[name.toLowerCase()]
  if (Array.isArray(value)) return value.join(', ').trim()
  return typeof value === 'string' ? value.trim() : ''
}

function isHeadRequest(req) {
  return Boolean(req && req.method === 'HEAD')
}

function sendText(req, res, status, text, headers = {}) {
  const body = String(text)
  res.writeHead(status, {
    'content-type': 'text/plain; charset=utf-8',
    'content-length': String(Buffer.byteLength(body)),
    'cache-control': 'no-store',
    ...headers,
  })
  res.end(isHeadRequest(req) ? undefined : body)
}

function sendJson(req, res, status, value, headers = {}) {
  const body = JSON.stringify(value)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': String(Buffer.byteLength(body)),
    'cache-control': 'no-store',
    ...(status === 401 ? { 'www-authenticate': 'Bearer realm="live2d-fatfish"' } : {}),
    ...headers,
  })
  res.end(isHeadRequest(req) ? undefined : body)
}

function sendBytes(req, res, status, bytes, headers = {}) {
  res.writeHead(status, {
    'content-length': String(bytes.length),
    'cache-control': 'public, max-age=3600',
    ...headers,
  })
  res.end(isHeadRequest(req) ? undefined : bytes)
}

/** Read a request body with a hard cap; rejects oversized/invalid bodies. */
function readRequestBody(req, limit) {
  return new Promise(resolve => {
    let size = 0
    const chunks = []
    let done = false
    const finish = (ok, reason, text) => {
      if (done) return
      done = true
      resolve({ ok, reason, text })
    }
    req.on('data', chunk => {
      if (done) return
      size += chunk.length
      if (size > limit) {
        // Do not destroy the socket here: the handler still owes the caller a
        // 413. Pausing stops the flood; the response closes the connection.
        finish(false, 'body-too-large')
        try { req.pause() } catch {}
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => finish(true, null, Buffer.concat(chunks).toString('utf8')))
    req.on('error', () => finish(false, 'unreadable-body'))
  })
}

/**
 * Bus adapters. `bridge.bus` is W1's cue bus (`publish/subscribe/snapshot`);
 * every call is defensive so W2 boots and answers 503-class errors when the
 * host half is absent or shaped slightly differently.
 */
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

/**
 * Fold the bus backlog into the state a freshly connected client needs.
 *
 * Per ARCH.md §5.5 the snapshot restores *current* state only: an unfinished
 * line is replayed from its start so a reopened window joins mid-sentence, and
 * a finished line is deliberately dropped so opening the shell never re-speaks
 * an old reply.
 */
export function foldBusState(frames) {
  const state = {
    emotion: 'neutral',
    intensity: 0.5,
    outfit: 'P1',
    lastCue: null,
    speech: { text: '', done: true },
    // R10 P2: the hello snapshot carries the last call state so a reconnecting
    // desktop page does not show a stale "idle" HUD.
    call: null,
    video: null,
    screen: null,
  }
  const chunks = []
  let speechOpen = false
  for (const frame of Array.isArray(frames) ? frames : []) {
    const data = frame && frame.data && typeof frame.data === 'object' ? frame.data : {}
    // P2: companion speech/cues share the bus but never restore the main stage
    // (a reopened desktop window must not replay a Web companion line).
    if (data.source === 'companion') continue
    if (frame.type === 'cue') {
      const cue = {
        emotion: typeof data.emotion === 'string' ? data.emotion : 'neutral',
        intensity: Number.isFinite(data.intensity) ? data.intensity : 0.6,
        motion: typeof data.motion === 'string' ? data.motion : 'none',
        look: typeof data.look === 'string' ? data.look : 'user',
        outfit: typeof data.outfit === 'string' ? data.outfit : 'keep',
      }
      state.lastCue = cue
      state.emotion = cue.emotion
      state.intensity = cue.intensity
      if (cue.outfit !== 'keep') state.outfit = cue.outfit
    } else if (frame.type === 'mood') {
      if (typeof data.emotion === 'string') state.emotion = data.emotion
      if (Number.isFinite(data.intensity)) state.intensity = data.intensity
    } else if (frame.type === 'outfit') {
      if (typeof data.preset === 'string' && data.preset !== 'keep') state.outfit = data.preset
    } else if (frame.type === 'speech') {
      if (data.phase === 'start') {
        chunks.length = 0
        if (typeof data.text === 'string') chunks.push(data.text)
        speechOpen = true
      } else if (data.phase === 'delta') {
        if (typeof data.text === 'string') chunks.push(data.text)
      } else if (data.phase === 'settle') {
        speechOpen = false
        chunks.length = 0
      }
    } else if (frame.type === 'call') {
      if (data.call && typeof data.call === 'object') state.call = data.call
    } else if (frame.type === 'screen.state') {
      state.screen = { enabled: data.enabled !== false }
    } else if (frame.type === 'video') {
      if (data.video && typeof data.video === 'object') state.video = data.video
      else if (typeof data.url === 'string') state.video = data
    } else if (frame.type === 'turn' && data.phase === 'end') {
      speechOpen = false
      chunks.length = 0
    }
  }
  state.speech = speechOpen
    ? { text: chunks.join(''), done: false }
    : { text: '', done: true }
  return state
}

function subscribeBus(bus, fn) {
  if (!bus || typeof bus.subscribe !== 'function') return () => {}
  let subscription = null
  try {
    subscription = bus.subscribe(fn)
  } catch {
    return () => {}
  }
  return () => {
    try {
      if (typeof subscription === 'function') subscription()
      else if (subscription && typeof subscription.unsubscribe === 'function') subscription.unsubscribe()
      else if (subscription && typeof subscription.close === 'function') subscription.close()
      else if (typeof bus.unsubscribe === 'function') bus.unsubscribe(fn)
    } catch {}
  }
}

function publishBus(bus, event) {
  if (!bus || typeof bus.publish !== 'function') return false
  try {
    bus.publish(event)
    return true
  } catch {
    return false
  }
}

/** Bus frame -> SSE (`type`, `data`, `id`). Accepts both flat and enveloped. */
export function frameToSse(frame) {
  if (!frame || typeof frame !== 'object') return null
  const type = typeof frame.type === 'string' ? frame.type : ''
  if (!type) return null
  const { type: _ignored, seq, epoch, at, data, ...rest } = frame
  const payload = data && typeof data === 'object' ? { ...data } : { ...rest }
  if (Number.isFinite(seq)) payload.seq = seq
  if (Number.isFinite(at)) payload.at = at
  return {
    type,
    data: payload,
    id: Number.isFinite(seq) ? `${typeof epoch === 'string' ? epoch : 'x'}:${seq}` : null,
  }
}

function writeSseEvent(res, type, data, id = null) {
  let chunk = ''
  if (id) chunk += `id: ${id}\n`
  chunk += `event: ${type}\ndata: ${JSON.stringify(data === undefined ? {} : data)}\n\n`
  try {
    res.write(chunk)
    return true
  } catch {
    return false
  }
}

/** Loopback hostname (`localhost`, `127.x`, `::1`), brackets stripped. */
function isLoopbackHostname(hostname) {
  const name = String(hostname || '').trim().toLowerCase().replace(/^\[|\]$/g, '')
  return name === 'localhost' || name === '::1' || name === '0:0:0:0:0:0:0:1' || /^127\./.test(name)
}

/** `127.0.0.1:8080` / `[::1]:8080` -> the loopback verdict of the bare host. */
function isLoopbackHostHeader(host) {
  const text = String(host || '').trim().toLowerCase()
  if (!text) return false
  if (text.startsWith('[')) {
    const end = text.indexOf(']')
    return end > 0 ? isLoopbackHostname(text.slice(1, end)) : false
  }
  return isLoopbackHostname(text.split(':')[0])
}

/**
 * R10 follow-up (code-review B2): Origin / `Sec-Fetch-Site` gate for desktop
 * POSTs, mirroring the Web API's `companionOriginOk`.
 *
 * - a browser-labelled `cross-site` request is rejected;
 * - `same-origin`/`same-site` is accepted;
 * - no `Origin` at all is a non-browser caller (curl) and stays allowed;
 * - otherwise the origin must be the same host (directly or via a proxy's
 *   forwarded host / the configured publicUrl), or a loopback origin talking
 *   to a loopback listener ("同源或本机").
 */
function desktopOriginOk(req, settings) {
  const fetchSite = desktopHeader(req, 'sec-fetch-site').toLowerCase()
  if (fetchSite === 'cross-site') return false
  if (fetchSite === 'same-origin' || fetchSite === 'same-site') return true
  const origin = desktopHeader(req, 'origin')
  if (!origin || origin === 'null') return !origin
  let parsed
  try {
    parsed = new URL(origin)
  } catch {
    return false
  }
  const host = desktopHeader(req, 'host')
  const forwarded = desktopHeader(req, 'x-forwarded-host')
  for (const candidate of [host, forwarded]) {
    if (candidate && parsed.host === candidate) return true
  }
  if (isLoopbackHostname(parsed.hostname) && (isLoopbackHostHeader(host) || isLoopbackHostHeader(forwarded))) {
    return true
  }
  if (settings.publicUrl) {
    try {
      if (new URL(settings.publicUrl).host === parsed.host) return true
    } catch {}
  }
  return false
}

/** Same-origin gate for state-changing POSTs (no Origin = non-browser client). */
function originAllowed(req, settings) {
  const origin = desktopHeader(req, 'origin')
  if (!origin || origin === 'null') return !origin
  let parsed
  try {
    parsed = new URL(origin)
  } catch {
    return false
  }
  const host = desktopHeader(req, 'host')
  if (host && parsed.host === host) return true
  if (settings.publicUrl) {
    try {
      if (new URL(settings.publicUrl).host === parsed.host) return true
    } catch {}
  }
  // A WebView2/Tauri page loaded from the host's own loopback origin is the
  // normal case; anything else is a cross-origin caller and gets 403.
  return false
}

/**
 * Build the desktop route table without touching cordis.
 *
 * @param {object} config plugin config (`config.desktop`, `modelDir`, `modelFile`)
 * @param {object|null} bridge W1 bridge `{bus, director, presence, auth, config}`
 * @param {{logger?: object, libDir?: string}} [deps]
 * @returns {{routes: Array<{kind: string, path: string, handler: Function}>,
 *            settings: object, auth: object, paths: object, tokenSource: string}}
 */
export function createDesktopRoutes(config = {}, bridge = null, deps = {}) {
  const logger = deps.logger || null
  const settings = desktopSettings(config)
  // P2 companion surface (§12). Optional: without it the companion routes
  // answer `companion-disabled` and the W2 surface is unchanged.
  const companion = deps.companion || null
  const companionFeed = deps.companionFeed || null
  // R10 P2: bound-session + call services. Optional: without them the P2 routes
  // answer 503 `session-unavailable` / `call-unavailable` instead of failing boot.
  const sessionService = deps.session || null
  const callService = deps.call || null
  // R10 P3-A: extension token + latest video fact.
  const extensionService = deps.extension || null
  // R10 M5: pairing + per-device tokens (the bind token stays valid).
  const deviceService = deps.device || null
  // R10: screen-observation toggle (persistent, independent of the companion).
  const screenState = deps.screen || null
  const here = deps.libDir || path.resolve(path.dirname(fileURLToPath(import.meta.url)), 'lib')
  const stageHtmlPath = path.join(here, STAGE_HTML_FILE)
  const stageBundlePath = path.join(here, STAGE_BUNDLE_FILE)
  // A disabled surface must not touch the filesystem at all (rollback is
  // `desktop.enabled=false`, not a cleanup job), so the token is resolved only
  // when the routes can actually answer.
  const resolved = settings.enabled
    ? resolveDesktopBindToken(settings, logger)
    : { token: null, source: 'disabled', file: null }
  const auth = deps.auth || createDesktopAuth({
    token: resolved.token,
    cookieTtlMs: settings.cookieTtlMs,
    // M5: a paired device's token authenticates exactly like bindToken.
    getTokens: () => (deviceService && typeof deviceService.tokens === 'function' ? deviceService.tokens() : []),
  })
  const bus = bridge && bridge.bus ? bridge.bus : null
  // §5: one dedupe window per surface (the Web op has its own instance).
  const say = createCompanionSay({ bus })
  // §1: `grantFile` is the token *path* the shell binds with; never the token.
  const grantFile = resolved.file || (settings.enabled
    ? ensureDesktopGrantFile(settings, resolved, logger)
    : null)
  // AC6: the desktop page holds one SSE stream; the Web overlay polls this
  // counter to know it should yield. Counted on stream open/close only.
  let streamClients = 0
  let lastStreamAt = null
  const modelRoot = settings.modelDir ? path.resolve(settings.modelDir) : null
  const corePath = settings.corePath
    ? path.resolve(settings.corePath)
    : modelRoot ? path.resolve(modelRoot, '..', 'core', 'live2dcubismcore.min.js') : null

  /**
   * §1 diagnostics: the *real* heartbeat outcome, not the config. A host whose
   * presence cannot start must be diagnosable from `/info` alone (`running`,
   * `error`, `errorLog`) without restarting it (Lead R10 ask).
   */
  function presencePayload() {
    const presence = bridge && bridge.presence ? bridge.presence : null
    const diagnostics = presence && typeof presence.diagnostics === 'function'
      ? presence.diagnostics()
      : null
    const file = readPresenceFile(settings.presenceFile)
    const value = file.value || {}
    const heartbeatMs = diagnostics?.heartbeatMs || (Number.isFinite(value.heartbeatMs)
      ? value.heartbeatMs
      : PRESENCE_HEARTBEAT_MS)
    return {
      file: settings.presenceFile,
      running: Boolean(presence && presence.running),
      heartbeatMs,
      writes: diagnostics?.writes ?? 0,
      failures: diagnostics?.failures ?? 0,
      retries: diagnostics?.retries ?? 0,
      // Deferred first write: `running` can be true while the file is still
      // waiting for the listener origin (so the shell never sees baseUrl:null).
      deferred: Boolean(diagnostics?.deferred),
      originReady: Boolean(diagnostics?.originReady),
      startedAt: diagnostics?.startedAt ?? null,
      lastWriteAt: diagnostics?.lastWriteAt ?? null,
      updatedAt: diagnostics?.lastWriteAt
        ?? (Number.isFinite(value.updatedAt) ? value.updatedAt : null),
      error: diagnostics?.lastError ?? null,
      errorLog: diagnostics?.errorLog ?? null,
      grantFile,
      pid: process.pid,
      // A second, filesystem-level truth: is the file there and fresh right now?
      onDisk: {
        exists: file.exists,
        ok: file.ok,
        ageMs: file.ageMs,
        error: file.error,
      },
    }
  }

  function infoPayload() {
    return {
      ok: true,
      protocol: DESKTOP_PROTOCOL,
      hostId: settings.hostId,
      label: settings.label,
      identity: settings.identity,
      surface: 'desktop',
      hostname: os.hostname(),
      pid: process.pid,
      publicUrl: settings.publicUrl,
      enabled: settings.enabled,
      model: {
        file: settings.modelFile,
        url: desktopModelUrl(settings.modelFile),
        configured: Boolean(modelRoot),
      },
      presence: presencePayload(),
      auth: { cookie: true, bearer: auth.enabled },
      bus: Boolean(bus && typeof bus.subscribe === 'function'),
      // W2 build generation: the shell asserts protocol===1 and may gate on
      // stageVersion; `/info` is the only version probe the shell runs.
      stageVersion: DESKTOP_STAGE_VERSION,
      stage: {
        version: DESKTOP_STAGE_VERSION,
        protocol: DESKTOP_PROTOCOL,
        url: DESKTOP_PATHS.stage,
      },
      // P2: the desktop stage reads its fps tiers from here (one source of
      // truth shared with the host/web bundle).
      perf: perfFromConfig(config),
      // W3 closure: the newest interaction the host actually consumed. Proof
      // that a desktop tap did not disappear into a dead loop.
      lastInteractionAt: interactionLastAt(),
      interactionCount: interactionCount(),
      // P2: the shell only starts capturing when the host says a companion
      // capture client exists (otherwise frames have nowhere to go).
      companion: Boolean(companion),
      // R10 P2: bound-session + call availability (the panel gates on these).
      session: {
        available: Boolean(sessionService),
        bound: Boolean(sessionService?.binding?.sessionId),
        discover: settings.sessionDiscover === true,
        // Bounded-call evidence: a timed-out controller is visible without a restart.
        diagnostics: sessionService && typeof sessionService.diagnostics === 'function'
          ? sessionService.diagnostics()
          : null,
      },
      call: { available: Boolean(callService), state: callService ? callService.phase : 'unavailable' },
      // M5: counts only — device names/tokens never appear in /info.
      pairing: deviceService && typeof deviceService.snapshot === 'function'
        ? deviceService.snapshot()
        : null,
      // P3-A availability only: the token itself never appears in /info.
      extension: {
        available: Boolean(extensionService),
        tokenFile: extensionService ? extensionService.tokenFile : null,
        extIdHint: extensionService ? extensionService.extIdHint : null,
      },
      build: {
        html: fileExists(stageHtmlPath),
        bundle: fileExists(stageBundlePath),
      },
      serverTime: Date.now(),
    }
  }

  function interactionLastAt() {
    try {
      const last = bridge?.interactions?.last?.()
      return last && Number.isFinite(last.at) ? last.at : null
    } catch {
      return null
    }
  }

  function interactionCount() {
    try {
      const value = bridge?.interactions
      return value && Number.isFinite(value.count) ? value.count : 0
    } catch {
      return 0
    }
  }

  function fileExists(file) {
    try {
      return statSync(file).isFile()
    } catch {
      return false
    }
  }

  /** AC6: no-auth liveness probe for the Web overlay handover poll. */
  function statusPayload() {
    return {
      ok: true,
      connected: streamClients > 0,
      clients: streamClients,
      hostId: settings.hostId,
      stageVersion: DESKTOP_STAGE_VERSION,
      protocol: DESKTOP_PROTOCOL,
      lastStreamAt,
      serverTime: Date.now(),
    }
  }

  function guard(handler) {
    return async (req, res) => {
      if (!settings.enabled) {
        return sendJson(req, res, 404, {
          error: 'desktop disabled',
          reason: 'desktop.enabled-false',
          hint: 'set desktop.enabled: true to serve /desktop/live2d/*',
        })
      }
      try {
        await handler(req, res)
      } catch (error) {
        logger?.warn?.(`live2d-fatfish: desktop route failed (${String(error?.message || error)})`)
        if (res.headersSent) {
          try { res.end() } catch {}
          return
        }
        sendJson(req, res, 500, { error: 'desktop route failed', reason: String(error?.message || error) })
      }
    }
  }

  async function handleStage(req, res) {
    if (req.method !== 'GET' && req.method !== 'HEAD') return sendText(req, res, 405, 'method not allowed')
    let html = null
    try {
      html = await readFile(stageHtmlPath, 'utf8')
    } catch {
      html = null
    }
    if (!html) {
      // A missing build is a host setup error, not a blank 200: the shell (and
      // a curl check) must see 503 with a human-readable hint.
      return sendText(req, res, 503, MISSING_STAGE_PAGE, {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'no-store',
        'x-frame-options': 'SAMEORIGIN',
        'referrer-policy': 'no-referrer',
      })
    }
    return sendText(req, res, 200, html, {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
      // The page is meant for a WebView/shell; never let a proxy rewrite it.
      'x-frame-options': 'SAMEORIGIN',
      'referrer-policy': 'no-referrer',
    })
  }

  async function handleApp(req, res) {
    if (req.method !== 'GET' && req.method !== 'HEAD') return sendText(req, res, 405, 'method not allowed')
    try {
      const bundle = await readFile(stageBundlePath)
      return sendBytes(req, res, 200, bundle, { 'content-type': TYPES['.js'], 'cache-control': 'no-store' })
    } catch {
      return sendText(req, res, 503, 'desktop stage bundle missing: run `node scripts/build-desktop-stage.mjs` on the host')
    }
  }

  async function handleCore(req, res) {
    if (req.method !== 'GET' && req.method !== 'HEAD') return sendText(req, res, 405, 'method not allowed')
    // AC14: Cubism Core is licensed runtime data, not page code. It is only
    // served to a client that already bound the bind token into its cookie.
    // cookie 或者 bind bearer 都算已绑定：壳的 cookie 流程在换端口/重启后可能没跟上，
    // 但手里一定有 bind token，不该因此整页起不来（Cubism framework startup failed）。
    if (!auth.checkCookie(req) && !auth.checkBearer(req)) {
      return sendJson(req, res, 401, { error: 'unauthorized', reason: 'cookie-or-bearer-required', path: DESKTOP_PATHS.auth })
    }
    if (!corePath) return sendText(req, res, 404, 'cubism core not configured')
    try {
      const bytes = await readFile(corePath)
      return sendBytes(req, res, 200, bytes, { 'content-type': TYPES['.js'] })
    } catch {
      return sendText(req, res, 404, 'cubism core missing (set modelDir or corePath)')
    }
  }

  async function handleModel(req, res, pathname) {
    if (req.method !== 'GET' && req.method !== 'HEAD') return sendText(req, res, 405, 'method not allowed')
    // AC14: model files are licensed assets (the red line in TASK-V2 §3) and
    // must never be readable before the bind handshake.
    if (!auth.checkCookie(req) && !auth.checkBearer(req)) {
      return sendJson(req, res, 401, { error: 'unauthorized', reason: 'cookie-or-bearer-required', path: DESKTOP_PATHS.auth })
    }
    if (!modelRoot) return sendJson(req, res, 503, { error: 'modelDir not configured' })
    const raw = pathname.slice(`${DESKTOP_PATHS.model}/`.length)
    let name
    try {
      name = decodeURIComponent(raw)
    } catch {
      return sendJson(req, res, 400, { error: 'bad path encoding' })
    }
    const safe = safeRelativePath(name)
    if (!safe) return sendJson(req, res, 400, { error: 'bad file name' })
    const file = path.resolve(modelRoot, safe)
    if (file !== modelRoot && !file.startsWith(modelRoot + path.sep)) {
      return sendJson(req, res, 400, { error: 'bad file name' })
    }
    try {
      if (safe === settings.modelFile || safe.endsWith('.model3.json')) {
        const json = await readModel3(modelRoot, safe, desktopModelUrl)
        return sendJson(req, res, 200, json)
      }
      const bytes = await readFile(file)
      const type = TYPES[path.extname(safe).toLowerCase()] || 'application/octet-stream'
      return sendBytes(req, res, 200, bytes, { 'content-type': type })
    } catch (error) {
      if (error && (error.code === 'ENOENT' || error.code === 'EISDIR')) {
        return sendJson(req, res, 404, { error: 'model file not found', name: safe })
      }
      return sendJson(req, res, 500, { error: String(error?.message || error) })
    }
  }

  async function handleStream(req, res) {
    if (req.method !== 'GET') return sendText(req, res, 405, 'method not allowed')
    if (!auth.checkCookie(req)) {
      return sendJson(req, res, 401, { error: 'unauthorized', reason: 'cookie-required', path: DESKTOP_PATHS.auth })
    }
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-store, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    })
    if (typeof res.flushHeaders === 'function') res.flushHeaders()
    try { res.write('retry: 3000\n\n') } catch {}
    streamClients += 1
    lastStreamAt = Date.now()
    syncCaptureAvailability()

    const backlog = busBacklog(bus)
    const epoch = bus && typeof bus.epoch === 'string' ? bus.epoch : 'desktop'
    const seq = bus && Number.isFinite(bus.seq)
      ? bus.seq
      : backlog.length ? Number(backlog[backlog.length - 1].seq) || 0 : 0
    writeSseEvent(res, 'hello', {
      v: DESKTOP_PROTOCOL,
      sessionId: settings.hostId,
      epoch,
      seq,
      serverTime: Date.now(),
      resync: true,
      hostId: settings.hostId,
      label: settings.label,
      identity: settings.identity,
      limits: { cps: 12, maskIntervalMs: 250 },
      state: foldBusState(backlog),
      backlog: backlog.length,
    })

    const unsubscribe = subscribeBus(bus, frame => {
      const event = frameToSse(frame)
      if (event) writeSseEvent(res, event.type, event.data, event.id)
    })
    // Named heartbeat, not an SSE comment frame. A `: ping` comment keeps the
    // socket warm but is *never dispatched to JavaScript* by EventSource, so a
    // browser/WebView client cannot tell "stream is alive but quiet" from
    // "stream is half-open and silently dead" — which is exactly the failure a
    // Tailscale/WebView2 path produces after a sleep or a NAT rebind. The named
    // frame is inert for older clients (they just see a `ping` event they do
    // not subscribe to) and lets a client watchdog close + redial.
    const ping = setInterval(() => {
      writeSseEvent(res, 'ping', { at: Date.now() })
    }, 15000)
    if (typeof ping.unref === 'function') ping.unref()

    let closed = false
    const cleanup = () => {
      if (closed) return
      closed = true
      streamClients = Math.max(0, streamClients - 1)
      syncCaptureAvailability()
      clearInterval(ping)
      unsubscribe()
      try { res.end() } catch {}
    }
    req.on('close', cleanup)
    req.on('aborted', cleanup)
    res.on('close', cleanup)
    res.on('error', cleanup)
  }

  async function handleAuth(req, res) {
    if (req.method !== 'POST') return sendText(req, res, 405, 'method not allowed')
    if (!originAllowed(req, settings)) return sendJson(req, res, 403, { error: 'forbidden', reason: 'cross-origin' })
    if (!auth.checkBearer(req)) {
      return sendJson(req, res, 401, { error: 'unauthorized', reason: 'bearer-required' })
    }
    auth.issueCookie(res, req)
    return sendJson(req, res, 200, infoPayload())
  }

  async function handleInteraction(req, res) {
    if (req.method !== 'POST') return sendText(req, res, 405, 'method not allowed')
    if (!auth.checkCookie(req)) return sendJson(req, res, 401, { error: 'unauthorized', reason: 'cookie-required' })
    if (!originAllowed(req, settings)) return sendJson(req, res, 403, { error: 'forbidden', reason: 'cross-origin' })
    const body = await readRequestBody(req, DESKTOP_MAX_BODY)
    if (!body.ok) {
      return sendJson(req, res, body.reason === 'body-too-large' ? 413 : 400, { error: body.reason })
    }
    let parsed = null
    try {
      parsed = body.text.trim() ? JSON.parse(body.text) : {}
    } catch {
      return sendJson(req, res, 400, { error: 'invalid-json' })
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return sendJson(req, res, 400, { error: 'invalid-body' })
    }
    const kind = typeof parsed.kind === 'string' ? parsed.kind : ''
    if (!['tap', 'drag', 'stroke', 'gaze', 'hover'].includes(kind)) {
      return sendJson(req, res, 400, { error: 'kind-required', kinds: ['tap', 'drag', 'stroke', 'gaze', 'hover'] })
    }
    const event = {
      type: 'interaction',
      kind,
      zone: desktopString(parsed.zone, null),
      x: Number.isFinite(parsed.x) ? parsed.x : null,
      y: Number.isFinite(parsed.y) ? parsed.y : null,
      at: Number.isFinite(parsed.at) ? parsed.at : Date.now(),
      from: desktopString(parsed.from) || 'desktop',
    }
    const broadcasted = publishBus(bus, event)
    // A real desktop interaction is owner activity: an ignored streak must not
    // keep her silent after the owner has touched her.
    try {
      if (typeof companion?.noteUserActivity === 'function') companion.noteUserActivity({ at: event.at })
      else if (typeof companion?.policy?.noteUserActivity === 'function') companion.policy.noteUserActivity({ at: event.at })
    } catch {
      /* policy is advisory */
    }
    return sendJson(req, res, 200, { ok: true, broadcasted, event })
  }

  async function handleStatus(req, res) {
    if (req.method !== 'GET' && req.method !== 'HEAD') return sendText(req, res, 405, 'method not allowed')
    // Deliberately no cookie: the Web page must be able to ask "is the desktop
    // pet connected?" at connect time, exactly like a health probe.
    return sendJson(req, res, 200, statusPayload())
  }

  async function handleInfo(req, res) {
    if (req.method !== 'GET' && req.method !== 'HEAD') return sendText(req, res, 405, 'method not allowed')
    if (!auth.checkCookie(req) && !auth.checkBearer(req)) {
      return sendJson(req, res, 401, { error: 'unauthorized', reason: 'cookie-or-bearer-required' })
    }
    return sendJson(req, res, 200, infoPayload())
  }

  /* ---------------- P2 companion (§12) ---------------- */

  /**
   * The desktop capture path is only "available" while a desktop page holds the
   * SSE stream — `screen-loop` then samples; with no shell the Web-only mode
   * never asks for frames it cannot get (§7/§15).
   */
  function syncCaptureAvailability() {
    if (!companion || !companion.capture) return
    try {
      const capture = companion.capture
      if (typeof capture.setAvailable === 'function') capture.setAvailable(streamClients > 0)
    } catch {
      /* capture is best-effort; a broken one must not break the stream */
    }
  }

  function companionUnavailable(req, res) {
    return sendJson(req, res, 503, {
      ok: false,
      reason: 'companion-disabled',
      hint: 'enable `companion.enabled: true` in the plugin config',
    })
  }

  /** `POST /desktop/live2d/screen-frame` — resolves the waiting capture client. */
  async function handleScreenFrame(req, res) {
    if (req.method !== 'POST') return sendText(req, res, 405, 'method not allowed')
    if (!auth.checkCookie(req)) return sendJson(req, res, 401, { error: 'unauthorized', reason: 'cookie-required' })
    if (!originAllowed(req, settings)) return sendJson(req, res, 403, { error: 'forbidden', reason: 'cross-origin' })
    if (!companion || !companion.capture || typeof companion.capture.resolve !== 'function') {
      return companionUnavailable(req, res)
    }
    const body = await readRequestBody(req, COMPANION_FRAME_MAX_BODY)
    if (!body.ok) {
      return sendJson(req, res, body.reason === 'body-too-large' ? 413 : 400, { ok: false, error: body.reason })
    }
    let parsed = null
    try {
      parsed = body.text.trim() ? JSON.parse(body.text) : null
    } catch {
      return sendJson(req, res, 400, { ok: false, error: 'invalid-json' })
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return sendJson(req, res, 400, { ok: false, error: 'invalid-body' })
    }
    const id = desktopString(parsed.id)
    if (!id) return sendJson(req, res, 400, { ok: false, error: 'id-required' })
    let accepted = false
    try {
      accepted = Boolean(companion.capture.resolve(id, parsed))
    } catch (error) {
      logger?.warn?.(`live2d-fatfish: screen-frame resolve failed (${String(error?.message || error)})`)
      accepted = false
    }
    if (!accepted) return sendJson(req, res, 404, { ok: false, reason: 'unknown-id', id })
    return sendJson(req, res, 200, { ok: true, accepted: true })
  }

  async function handleCompanionState(req, res) {
    if (req.method !== 'GET' && req.method !== 'HEAD') return sendText(req, res, 405, 'method not allowed')
    if (!auth.checkCookie(req) && !auth.checkBearer(req)) {
      return sendJson(req, res, 401, { error: 'unauthorized', reason: 'cookie-or-bearer-required' })
    }
    if (!companion) return companionUnavailable(req, res)
    const feed = companionFeed ? companionFeed.snapshot() : null
    return sendJson(req, res, 200, companionStatePayload(companion, feed ? { feed } : {}))
  }

  /**
   * R10 M1 §5: `POST /desktop/live2d/companion/say`.
   *
   * Bearer or bind cookie (exactly the `/info` gate). The cue and the settled
   * speech are published straight onto the bus — no budget, DND or quiet-hours
   * check — so the owner can verify "host → SSE → bubble + mouth" at any time.
   * Returns `{ok,id,at}`; failures are `{ok:false,reason}`.
   */
  async function handleCompanionSay(req, res) {
    if (req.method !== 'POST') return sendText(req, res, 405, 'method not allowed')
    if (!auth.checkCookie(req) && !auth.checkBearer(req)) {
      return sendJson(req, res, 401, { ok: false, error: 'unauthorized', reason: 'cookie-or-bearer-required' })
    }
    // B2: a stage probe is state-changing; reject cross-site browsers even when
    // they somehow carry the cookie.
    if (!desktopOriginOk(req, settings)) {
      return sendJson(req, res, 403, { ok: false, reason: 'cross-origin' })
    }
    const body = await readRequestBody(req, COMPANION_JSON_MAX_BODY)
    if (!body.ok) {
      return sendJson(req, res, body.reason === 'body-too-large' ? 413 : 400, { ok: false, reason: body.reason })
    }
    let parsed = {}
    try {
      parsed = body.text.trim() ? JSON.parse(body.text) : {}
    } catch {
      return sendJson(req, res, 400, { ok: false, reason: 'invalid-json' })
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return sendJson(req, res, 400, { ok: false, reason: 'invalid-body' })
    }
    const result = say(parsed)
    if (!result.ok) return sendJson(req, res, result.status || 400, { ok: false, reason: result.reason })
    return sendJson(req, res, 200, {
      ok: true,
      id: result.id,
      at: result.at,
      ...(result.deduped ? { deduped: true } : {}),
    })
  }

  /**
   * 会说话 2.1: `POST /desktop/live2d/companion/observe`.
   *
   * Bearer/cookie + same origin, like `companion/say`. Hands one manual
   * observation to `companion.submit()`; in human voice mode this is the
   * deterministic way to verify the ledger → prompt → beats → bubble chain.
   */
  async function handleCompanionObserve(req, res) {
    if (req.method !== 'POST') return sendText(req, res, 405, 'method not allowed')
    if (!auth.checkCookie(req) && !auth.checkBearer(req)) {
      return sendJson(req, res, 401, { ok: false, error: 'unauthorized', reason: 'cookie-or-bearer-required' })
    }
    if (!desktopOriginOk(req, settings)) {
      return sendJson(req, res, 403, { ok: false, reason: 'cross-origin' })
    }
    if (!companion) return companionUnavailable(req, res)
    const body = await readRequestBody(req, COMPANION_JSON_MAX_BODY)
    if (!body.ok) {
      return sendJson(req, res, body.reason === 'body-too-large' ? 413 : 400, { ok: false, reason: body.reason })
    }
    let parsed = {}
    try {
      parsed = body.text.trim() ? JSON.parse(body.text) : {}
    } catch {
      return sendJson(req, res, 400, { ok: false, reason: 'invalid-json' })
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return sendJson(req, res, 400, { ok: false, reason: 'invalid-body' })
    }
    try {
      const result = typeof companion.submit === 'function'
        ? companion.submit({ ...parsed, source: 'manual' })
        : null
      if (!result) return sendJson(req, res, 503, { ok: false, reason: 'submit-unavailable' })
      return sendJson(req, res, 200, {
        ok: true,
        accepted: result.accepted === true,
        reason: result.reason || null,
        observationId: result.observationId || null,
        sceneChanged: result.sceneChanged === true,
      })
    } catch (error) {
      return sendJson(req, res, 500, { ok: false, reason: 'submit-failed', error: String(error?.message || error) })
    }
  }

  async function handleCompanionMute(req, res) {
    if (req.method !== 'POST') return sendText(req, res, 405, 'method not allowed')
    if (!auth.checkCookie(req)) return sendJson(req, res, 401, { error: 'unauthorized', reason: 'cookie-required' })
    if (!originAllowed(req, settings)) return sendJson(req, res, 403, { error: 'forbidden', reason: 'cross-origin' })
    if (!companion) return companionUnavailable(req, res)
    const body = await readRequestBody(req, COMPANION_JSON_MAX_BODY)
    if (!body.ok) return sendJson(req, res, body.reason === 'body-too-large' ? 413 : 400, { ok: false, error: body.reason })
    let parsed = {}
    try {
      parsed = body.text.trim() ? JSON.parse(body.text) : {}
    } catch {
      return sendJson(req, res, 400, { ok: false, error: 'invalid-json' })
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return sendJson(req, res, 400, { ok: false, error: 'invalid-body' })
    }
    const result = companionMute(companion, parsed)
    if (!result.ok) return sendJson(req, res, result.reason === 'companion-unavailable' ? 503 : 400, result)
    return sendJson(req, res, 200, { ok: true, mutedUntil: result.mutedUntil })
  }

  async function handleCompanionScene(req, res) {
    if (req.method !== 'POST') return sendText(req, res, 405, 'method not allowed')
    if (!auth.checkCookie(req)) return sendJson(req, res, 401, { error: 'unauthorized', reason: 'cookie-required' })
    if (!originAllowed(req, settings)) return sendJson(req, res, 403, { error: 'forbidden', reason: 'cross-origin' })
    if (!companion) return companionUnavailable(req, res)
    const body = await readRequestBody(req, COMPANION_JSON_MAX_BODY)
    if (!body.ok) return sendJson(req, res, body.reason === 'body-too-large' ? 413 : 400, { ok: false, error: body.reason })
    let parsed = {}
    try {
      parsed = body.text.trim() ? JSON.parse(body.text) : {}
    } catch {
      return sendJson(req, res, 400, { ok: false, error: 'invalid-json' })
    }
    const result = companionSetScene(companion, parsed)
    if (!result.ok) return sendJson(req, res, result.reason === 'companion-unavailable' ? 503 : 400, result)
    return sendJson(req, res, 200, { ok: true, changed: result.changed, current: result.current })
  }

  async function handleCompanionToggle(req, res) {
    if (req.method !== 'POST') return sendText(req, res, 405, 'method not allowed')
    if (!auth.checkCookie(req)) return sendJson(req, res, 401, { error: 'unauthorized', reason: 'cookie-required' })
    if (!originAllowed(req, settings)) return sendJson(req, res, 403, { error: 'forbidden', reason: 'cross-origin' })
    if (!companion) return companionUnavailable(req, res)
    const body = await readRequestBody(req, COMPANION_JSON_MAX_BODY)
    if (!body.ok) return sendJson(req, res, body.reason === 'body-too-large' ? 413 : 400, { ok: false, error: body.reason })
    let parsed = {}
    try {
      parsed = body.text.trim() ? JSON.parse(body.text) : {}
    } catch {
      return sendJson(req, res, 400, { ok: false, error: 'invalid-json' })
    }
    const result = companionToggle(companion, parsed)
    if (!result.ok) return sendJson(req, res, result.reason === 'companion-unavailable' ? 503 : 400, result)
    return sendJson(req, res, 200, { ok: true, enabled: result.enabled })
  }

  async function handleCompanionDnd(req, res) {
    if (req.method !== 'POST') return sendText(req, res, 405, 'method not allowed')
    if (!auth.checkCookie(req)) return sendJson(req, res, 401, { error: 'unauthorized', reason: 'cookie-required' })
    if (!originAllowed(req, settings)) return sendJson(req, res, 403, { error: 'forbidden', reason: 'cross-origin' })
    if (!companion || typeof companion.setDnd !== 'function') return companionUnavailable(req, res)
    const body = await readRequestBody(req, COMPANION_JSON_MAX_BODY)
    if (!body.ok) return sendJson(req, res, body.reason === 'body-too-large' ? 413 : 400, { ok: false, error: body.reason })
    let parsed = {}
    try {
      parsed = body.text.trim() ? JSON.parse(body.text) : {}
    } catch {
      return sendJson(req, res, 400, { ok: false, error: 'invalid-json' })
    }
    if (typeof parsed !== 'object' || parsed == null || Array.isArray(parsed)) {
      return sendJson(req, res, 400, { ok: false, error: 'invalid-body' })
    }
    const idle = Number(parsed.inputIdleMs)
    const processName = typeof parsed.foreground?.process === 'string'
      ? parsed.foreground.process.toLowerCase()
      : ''
    const configured = Array.isArray(config?.companion?.policy?.meetingProcesses)
      ? config.companion.policy.meetingProcesses
      : DEFAULT_MEETING_PROCESSES
    const meeting = Boolean(processName) && configured.some(name => {
      if (typeof name !== 'string' || !name) return false
      const needle = name.replace(/\.exe$/i, '').toLowerCase()
      return needle.length > 0 && (processName === name.toLowerCase() || processName.includes(needle))
    })
    const patch = {
      fullscreen: parsed.fullscreen === true,
      inputActive: Number.isFinite(idle) && idle > 0 && idle < 15000,
      meeting,
    }
    try {
      companion.setDnd(patch, 'host')
    } catch (error) {
      return sendJson(req, res, 500, { ok: false, error: 'dnd-failed', reason: String(error?.message || error) })
    }
    return sendJson(req, res, 200, { ok: true, dnd: patch })
  }

  /* ---------------- R10 P3-A · browser-extension video ingest ---------------- */

  /** CORS preamble for the extension origins only (§P3-A). */
  function extensionCors(req) {
    const origin = desktopHeader(req, 'origin')
    if (!origin || !isExtensionOrigin(origin)) return null
    return {
      'access-control-allow-origin': origin,
      'access-control-allow-methods': 'POST, OPTIONS',
      'access-control-allow-headers': 'X-FatFish-Ext, Content-Type',
      'access-control-max-age': '600',
      vary: 'Origin',
    }
  }

  async function handleVideo(req, res) {
    // Preflight: only extension origins are answered (403 keeps a web page out).
    if (req.method === 'OPTIONS') {
      const cors = extensionCors(req)
      if (!cors) return sendText(req, res, 403, 'cross-origin')
      res.writeHead(204, { ...cors, 'content-length': '0' })
      return res.end()
    }
    const cors = extensionCors(req)
    const origin = desktopHeader(req, 'origin')
    // A browser page (http/https Origin) must never reach the ingest.
    if (origin && !cors) return sendJson(req, res, 403, { ok: false, reason: 'cross-origin' })
    if (req.method === 'GET' || req.method === 'HEAD') {
      // Desktop diagnostics: cookie/bearer, never the extension token.
      if (!auth.checkCookie(req) && !auth.checkBearer(req)) {
        return sendJson(req, res, 401, { ok: false, error: 'unauthorized', reason: 'cookie-or-bearer-required' })
      }
      if (!extensionService) return sendJson(req, res, 503, { ok: false, reason: 'extension-unavailable' })
      const snapshot = extensionService.snapshot()
      return sendJson(req, res, 200, { ok: true, video: snapshot.latest, stale: snapshot.stale, latestAt: snapshot.latestAt })
    }
    if (req.method !== 'POST') return sendText(req, res, 405, 'method not allowed')
    if (!extensionService) return sendJson(req, res, 503, { ok: false, reason: 'extension-unavailable' })
    if (!extensionService.authorize(desktopHeader(req, 'x-fatfish-ext'))) {
      return sendJson(req, res, 401, { ok: false, reason: 'bad-token' }, cors || {})
    }
    const body = await readRequestBody(req, COMPANION_JSON_MAX_BODY)
    if (!body.ok) {
      return sendJson(req, res, body.reason === 'body-too-large' ? 413 : 400, { ok: false, reason: body.reason }, cors || {})
    }
    let parsed = null
    try {
      parsed = body.text.trim() ? JSON.parse(body.text) : {}
    } catch {
      return sendJson(req, res, 400, { ok: false, reason: 'invalid-json' }, cors || {})
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return sendJson(req, res, 400, { ok: false, reason: 'invalid-body' }, cors || {})
    }
    const video = extensionService.ingest(parsed)
    publishBus(bus, { type: 'video', data: { video } })
    return sendJson(req, res, 200, { ok: true, video }, cors || {})
  }

  /* ---------------- R10 M5 · pairing code + device tokens ---------------- */

  /** The desktop shell is a Tauri page: those two origins, or no Origin (curl). */
  function pairCors(req) {
    const origin = desktopHeader(req, 'origin')
    if (!origin) return { allowed: true, headers: {} }
    const normalized = origin.toLowerCase()
    if (normalized !== 'tauri://localhost' && normalized !== 'http://tauri.localhost') {
      return { allowed: false, headers: {} }
    }
    return {
      allowed: true,
      headers: {
        'access-control-allow-origin': origin,
        'access-control-allow-methods': 'GET, POST, OPTIONS',
        'access-control-allow-headers': 'content-type',
        vary: 'Origin',
      },
    }
  }

  function pairPreflight(req, res, cors) {
    res.writeHead(204, { ...cors.headers, 'content-length': '0' })
    res.end()
  }

  async function handlePairOffer(req, res) {
    const cors = pairCors(req)
    if (!cors.allowed) return sendJson(req, res, 403, { ok: false, reason: 'cross-origin' })
    if (req.method === 'OPTIONS') return pairPreflight(req, res, cors)
    if (req.method !== 'POST') return sendText(req, res, 405, 'method not allowed')
    if (!deviceService) return sendJson(req, res, 503, { ok: false, reason: 'pairing-unavailable' }, cors.headers)
    const parsed = await readJsonRequest(req, 16 * 1024)
    if (!parsed.ok) return sendJson(req, res, parsed.status, { ok: false, reason: parsed.reason }, cors.headers)
    const ip = req.socket && req.socket.remoteAddress ? req.socket.remoteAddress : 'unknown'
    const result = deviceService.offer({
      code: parsed.body.code,
      secret: parsed.body.secret,
      deviceName: parsed.body.deviceName,
    }, { ip })
    if (!result.ok) {
      return sendJson(req, res, result.status || 400, { ok: false, reason: result.reason }, cors.headers)
    }
    return sendJson(req, res, 200, { ok: true, expiresAt: result.expiresAt }, cors.headers)
  }

  async function handlePairStatus(req, res) {
    const cors = pairCors(req)
    if (!cors.allowed) return sendJson(req, res, 403, { ok: false, reason: 'cross-origin' })
    if (req.method === 'OPTIONS') return pairPreflight(req, res, cors)
    if (req.method !== 'GET' && req.method !== 'HEAD') return sendText(req, res, 405, 'method not allowed')
    if (!deviceService) return sendJson(req, res, 503, { ok: false, reason: 'pairing-unavailable' }, cors.headers)
    const url = new URL(req.url || '/', 'http://x')
    const result = deviceService.status({
      code: url.searchParams.get('code') || '',
      secret: url.searchParams.get('secret') || '',
    })
    if (!result.ok) {
      return sendJson(req, res, result.status || 403, { ok: false, reason: result.reason }, cors.headers)
    }
    return sendJson(req, res, 200, {
      ok: true,
      state: result.state,
      ...(result.token ? { token: result.token } : {}),
      hostId: result.hostId || null,
      label: result.label || null,
    }, cors.headers)
  }

  /* ---------------- R10 · 「叫醒她」/ owner activity ---------------- */

  /**
   * `POST /desktop/live2d/companion/activity` — the owner says "I'm here".
   * Resets the ignored streak and drops this plugin's stale background DND
   * facts (`subagentRunning`), without touching real live state (mainBusy,
   * approvals, fullscreen …).
   */
  async function handleCompanionActivity(req, res) {
    if (req.method !== 'POST') return sendText(req, res, 405, 'method not allowed')
    if (!auth.checkCookie(req) && !auth.checkBearer(req)) {
      return sendJson(req, res, 401, { ok: false, error: 'unauthorized', reason: 'cookie-or-bearer-required' })
    }
    if (!desktopOriginOk(req, settings)) return sendJson(req, res, 403, { ok: false, reason: 'cross-origin' })
    if (!companion) return companionUnavailable(req, res)
    const at = Date.now()
    try {
      if (typeof companion.noteUserActivity === 'function') companion.noteUserActivity({ at })
      else if (typeof companion.policy?.noteUserActivity === 'function') companion.policy.noteUserActivity({ at })
      if (typeof companion.setDnd === 'function') companion.setDnd({ subagentRunning: false }, 'host')
      else if (typeof companion.policy?.setDnd === 'function') companion.policy.setDnd({ subagentRunning: false })
    } catch (error) {
      return sendJson(req, res, 500, { ok: false, reason: 'activity-failed', error: String(error?.message || error) })
    }
    const snapshot = safeSnapshot(companion)
    const policy = snapshot.policy && typeof snapshot.policy === 'object' ? snapshot.policy : {}
    return sendJson(req, res, 200, {
      ok: true,
      ignoredUntil: Number.isFinite(policy.ignoredUntil) ? policy.ignoredUntil : null,
      ignoredRemainingMs: Number.isFinite(policy.ignoredRemainingMs) ? policy.ignoredRemainingMs : 0,
      dnd: policy.dnd && typeof policy.dnd === 'object' ? policy.dnd : null,
      serverTime: Date.now(),
    })
  }

  /* ---------------- R10 · screen observation toggle ---------------- */

  /** `GET/POST /desktop/live2d/companion/screen`. */
  async function handleCompanionScreen(req, res) {
    if (req.method === 'GET' || req.method === 'HEAD') {
      if (!auth.checkCookie(req) && !auth.checkBearer(req)) {
        return sendJson(req, res, 401, { ok: false, error: 'unauthorized', reason: 'cookie-or-bearer-required' })
      }
      if (!screenState) return sendJson(req, res, 503, { ok: false, reason: 'screen-state-unavailable' })
      return sendJson(req, res, 200, { ok: true, enabled: screenState.enabled, applied: screenState.snapshot().applied })
    }
    if (req.method !== 'POST') return sendText(req, res, 405, 'method not allowed')
    if (!auth.checkCookie(req) && !auth.checkBearer(req)) {
      return sendJson(req, res, 401, { ok: false, error: 'unauthorized', reason: 'cookie-or-bearer-required' })
    }
    if (!desktopOriginOk(req, settings)) return sendJson(req, res, 403, { ok: false, reason: 'cross-origin' })
    if (!screenState) return sendJson(req, res, 503, { ok: false, reason: 'screen-state-unavailable' })
    const parsed = await readJsonRequest(req, COMPANION_JSON_MAX_BODY)
    if (!parsed.ok) return sendJson(req, res, parsed.status, { ok: false, reason: parsed.reason })
    if (typeof parsed.body.enabled !== 'boolean') {
      return sendJson(req, res, 400, { ok: false, reason: 'enabled-required' })
    }
    const result = screenState.setEnabled(parsed.body.enabled)
    publishBus(bus, { type: 'screen.state', data: { enabled: result.enabled, changed: result.changed } })
    return sendJson(req, res, 200, { ok: true, enabled: result.enabled, changed: result.changed, applied: result.applied })
  }

  /* ---------------- R10 P2 · session + call (host is the truth) ---------------- */

  /** Same credential gate as `/info`; writes the 401 response itself. */
  function sessionAuth(req, res) {
    if (auth.checkCookie(req) || auth.checkBearer(req)) return true
    sendJson(req, res, 401, { ok: false, error: 'unauthorized', reason: 'cookie-or-bearer-required' })
    return false
  }

  /** Parse one desktop JSON body; returns `{ok, body}` or a ready `{status, reason}`. */
  async function readJsonRequest(req, limit = COMPANION_JSON_MAX_BODY) {
    const body = await readRequestBody(req, limit)
    if (!body.ok) return { ok: false, status: body.reason === 'body-too-large' ? 413 : 400, reason: body.reason }
    let parsed = null
    try {
      parsed = body.text.trim() ? JSON.parse(body.text) : {}
    } catch {
      return { ok: false, status: 400, reason: 'invalid-json' }
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { ok: false, status: 400, reason: 'invalid-body' }
    }
    return { ok: true, body: parsed }
  }

  function sessionUnavailable(res, req) {
    return sendJson(req, res, 503, { ok: false, reason: 'session-unavailable' })
  }

  function callUnavailable(res, req) {
    return sendJson(req, res, 503, { ok: false, reason: 'call-unavailable' })
  }

  async function handleSession(req, res) {
    if (req.method !== 'GET' && req.method !== 'HEAD') return sendText(req, res, 405, 'method not allowed')
    if (!sessionAuth(req, res)) return
    if (!sessionService) return sessionUnavailable(res, req)
    const result = await sessionService.current()
    if (!result.ok) return sendJson(req, res, 503, { ok: false, reason: result.reason })
    return sendJson(req, res, 200, {
      ok: true,
      bound: result.bound,
      session: result.session,
      // Extra (contract-friendly): the selector's model groups.
      catalog: result.catalog || null,
      // A null catalog is never silent: the panel shows why.
      catalogUnavailable: result.catalogUnavailable === true,
      degraded: result.degraded === true,
      reason: result.reason || null,
      at: result.at,
    })
  }

  /**
   * A9 · the desktop panel's 1 Hz poll. Same payload as the Web
   * `op=session-status`, protected by the desktop cookie/bearer instead of the
   * DSH login cookie (the shell page has no DSH session).
   */
  async function handleSessionStatus(req, res) {
    if (req.method !== 'GET' && req.method !== 'HEAD') return sendText(req, res, 405, 'method not allowed')
    if (!sessionAuth(req, res)) return
    if (!sessionService) return sessionUnavailable(res, req)
    const result = await sessionService.current()
    if (!result.ok) return sendJson(req, res, 503, { ok: false, reason: result.reason })
    const callState = callService ? callService.state() : null
    const companionSnapshot = companion && typeof companion.snapshot === 'function' ? safeSnapshot(companion) : null
    return sendJson(req, res, 200, sessionStatusPayload({
      result,
      callState,
      companionSnapshot,
      screenEnabled: screenState ? screenState.enabled : true,
    }))
  }

  async function handleSessionCandidates(req, res) {
    if (req.method !== 'GET' && req.method !== 'HEAD') return sendText(req, res, 405, 'method not allowed')
    if (!sessionAuth(req, res)) return
    if (!sessionService) return sessionUnavailable(res, req)
    const url = new URL(req.url || '/', 'http://x')
    const rawLimit = url.searchParams.get('limit')
    const result = await sessionService.candidates({ limit: rawLimit == null || rawLimit === '' ? 20 : Number(rawLimit) })
    if (!result.ok) return sendJson(req, res, 503, { ok: false, reason: result.reason })
    return sendJson(req, res, 200, {
      ok: true,
      sessions: result.sessions,
      // A cold cache / slow host controller answers 200 immediately + this flag.
      degraded: result.degraded === true,
      catalogUnavailable: result.catalogUnavailable === true,
      reason: result.reason || null,
    })
  }

  async function handleSessionBind(req, res) {
    if (req.method !== 'POST') return sendText(req, res, 405, 'method not allowed')
    if (!sessionAuth(req, res)) return
    if (!desktopOriginOk(req, settings)) return sendJson(req, res, 403, { ok: false, reason: 'cross-origin' })
    if (!sessionService) return sessionUnavailable(res, req)
    const parsed = await readJsonRequest(req)
    if (!parsed.ok) return sendJson(req, res, parsed.status, { ok: false, reason: parsed.reason })
    // §lead: auto-bind is the DSH client's active chat; no list() validation.
    // The client also forwards the modelSelection projection so the panel shows
    // model/effort even with host-side discovery off.
    const result = await sessionService.bind(parsed.body.sessionId, {
      title: parsed.body.title,
      model: parsed.body.model,
      reasoningEffort: parsed.body.reasoningEffort,
    })
    if (!result.ok) return sendJson(req, res, result.status || 400, { ok: false, reason: result.reason })
    return sendJson(req, res, 200, { ok: true, session: result.session, degraded: result.degraded === true })
  }

  async function handleSessionSelect(req, res) {
    if (req.method !== 'POST') return sendText(req, res, 405, 'method not allowed')
    if (!sessionAuth(req, res)) return
    if (!desktopOriginOk(req, settings)) return sendJson(req, res, 403, { ok: false, reason: 'cross-origin' })
    if (!sessionService) return sessionUnavailable(res, req)
    const parsed = await readJsonRequest(req)
    if (!parsed.ok) return sendJson(req, res, parsed.status, { ok: false, reason: parsed.reason })
    const result = await sessionService.select({
      sessionId: parsed.body.sessionId,
      provider: parsed.body.provider,
      model: parsed.body.model,
      reasoningEffort: parsed.body.reasoningEffort,
    })
    if (!result.ok) {
      return sendJson(req, res, result.status || 400, {
        ok: false,
        reason: result.reason,
        ...(result.message ? { message: result.message } : {}),
      })
    }
    return sendJson(req, res, 200, { ok: true, session: result.session, selected: result.selected })
  }

  async function handleCall(req, res) {
    if (req.method === 'GET' || req.method === 'HEAD') {
      if (!sessionAuth(req, res)) return
      if (!callService) return callUnavailable(res, req)
      return sendJson(req, res, 200, callService.state())
    }
    if (req.method !== 'POST') return sendText(req, res, 405, 'method not allowed')
    if (!sessionAuth(req, res)) return
    if (!desktopOriginOk(req, settings)) return sendJson(req, res, 403, { ok: false, reason: 'cross-origin' })
    if (!callService) return callUnavailable(res, req)
    const parsed = await readJsonRequest(req)
    if (!parsed.ok) return sendJson(req, res, parsed.status, { ok: false, reason: parsed.reason })
    const action = typeof parsed.body.action === 'string' ? parsed.body.action : ''
    if (action === 'start') {
      const result = await callService.start({ sessionId: parsed.body.sessionId, source: 'user' })
      if (!result.ok) return sendJson(req, res, result.status || 400, { ok: false, reason: result.reason })
      return sendJson(req, res, 200, {
        ok: true,
        callId: result.callId,
        startedAt: result.startedAt,
        serverTime: result.serverTime,
        call: result.call,
      })
    }
    if (action === 'end') {
      const result = await callService.end({ callId: parsed.body.callId, reason: parsed.body.reason })
      if (!result.ok) return sendJson(req, res, result.status || 400, { ok: false, reason: result.reason })
      return sendJson(req, res, 200, { ok: true, record: result.record, call: result.call })
    }
    if (action === 'answer') {
      const result = callService.answer()
      if (!result.ok) return sendJson(req, res, result.status || 400, { ok: false, reason: result.reason })
      return sendJson(req, res, 200, { ok: true, call: result.call })
    }
    if (action === 'decline') {
      const result = await callService.decline()
      if (!result.ok) return sendJson(req, res, result.status || 400, { ok: false, reason: result.reason })
      return sendJson(req, res, 200, { ok: true, call: result.call })
    }
    if (action === 'ack') {
      return sendJson(req, res, 200, callService.acknowledgeMissed())
    }
    return sendJson(req, res, 400, { ok: false, reason: 'unknown-action' })
  }

  async function handleCallRecords(req, res) {
    if (req.method !== 'GET' && req.method !== 'HEAD') return sendText(req, res, 405, 'method not allowed')
    if (!sessionAuth(req, res)) return
    if (!callService) return callUnavailable(res, req)
    const url = new URL(req.url || '/', 'http://x')
    const rawLimit = url.searchParams.get('limit')
    return sendJson(req, res, 200, callService.records({ limit: rawLimit == null || rawLimit === '' ? 50 : Number(rawLimit) }))
  }

  async function handleCompanionMusic(req, res) {
    if (req.method !== 'POST') return sendText(req, res, 405, 'method not allowed')
    if (!auth.checkCookie(req)) return sendJson(req, res, 401, { error: 'unauthorized', reason: 'cookie-required' })
    if (!originAllowed(req, settings)) return sendJson(req, res, 403, { error: 'forbidden', reason: 'cross-origin' })
    if (!companion) return companionUnavailable(req, res)
    const body = await readRequestBody(req, COMPANION_JSON_MAX_BODY)
    if (!body.ok) return sendJson(req, res, body.reason === 'body-too-large' ? 413 : 400, { ok: false, error: body.reason })
    let parsed = {}
    try {
      parsed = body.text.trim() ? JSON.parse(body.text) : {}
    } catch {
      return sendJson(req, res, 400, { ok: false, error: 'invalid-json' })
    }
    if (typeof parsed !== 'object' || parsed == null || Array.isArray(parsed)) {
      return sendJson(req, res, 400, { ok: false, error: 'invalid-body' })
    }
    const result = companionSetMusic(companion, parsed)
    if (!result.ok) return sendJson(req, res, result.reason === 'companion-unavailable' ? 503 : 400, result)
    return sendJson(req, res, 200, { ok: true })
  }

  const routes = [
    { kind: 'exact', path: DESKTOP_PATHS.stage, handler: guard(handleStage) },
    { kind: 'exact', path: DESKTOP_PATHS.app, handler: guard(handleApp) },
    { kind: 'exact', path: DESKTOP_PATHS.core, handler: guard(handleCore) },
    { kind: 'prefix', path: DESKTOP_PATHS.model, handler: guard((req, res) => handleModel(req, res, new URL(req.url || '/', 'http://x').pathname)) },
    { kind: 'exact', path: DESKTOP_PATHS.stream, handler: guard(handleStream) },
    { kind: 'exact', path: DESKTOP_PATHS.auth, handler: guard(handleAuth) },
    { kind: 'exact', path: DESKTOP_PATHS.interaction, handler: guard(handleInteraction) },
    { kind: 'exact', path: DESKTOP_PATHS.info, handler: guard(handleInfo) },
    { kind: 'exact', path: DESKTOP_PATHS.status, handler: guard(handleStatus) },
    // P2 companion surface.
    { kind: 'exact', path: DESKTOP_PATHS.screenFrame, handler: guard(handleScreenFrame) },
    { kind: 'exact', path: DESKTOP_PATHS.companionState, handler: guard(handleCompanionState) },
    { kind: 'exact', path: DESKTOP_PATHS.companionSay, handler: guard(handleCompanionSay) },
    { kind: 'exact', path: DESKTOP_PATHS.companionObserve, handler: guard(handleCompanionObserve) },
    { kind: 'exact', path: DESKTOP_PATHS.companionScreen, handler: guard(handleCompanionScreen) },
    { kind: 'exact', path: DESKTOP_PATHS.companionActivity, handler: guard(handleCompanionActivity) },
    { kind: 'exact', path: DESKTOP_PATHS.companionMute, handler: guard(handleCompanionMute) },
    { kind: 'exact', path: DESKTOP_PATHS.companionScene, handler: guard(handleCompanionScene) },
    { kind: 'exact', path: DESKTOP_PATHS.companionToggle, handler: guard(handleCompanionToggle) },
    { kind: 'exact', path: DESKTOP_PATHS.companionMusic, handler: guard(handleCompanionMusic) },
    { kind: 'exact', path: DESKTOP_PATHS.companionDnd, handler: guard(handleCompanionDnd) },
    // R10 P2 · bound session + call.
    { kind: 'exact', path: DESKTOP_PATHS.session, handler: guard(handleSession) },
    // A9 · the desktop panel's session/call poll (desktop auth, no DSH cookie).
    { kind: 'exact', path: DESKTOP_PATHS.sessionStatus, handler: guard(handleSessionStatus) },
    { kind: 'exact', path: DESKTOP_PATHS.sessionCandidates, handler: guard(handleSessionCandidates) },
    { kind: 'exact', path: DESKTOP_PATHS.sessionBind, handler: guard(handleSessionBind) },
    { kind: 'exact', path: DESKTOP_PATHS.sessionSelect, handler: guard(handleSessionSelect) },
    { kind: 'exact', path: DESKTOP_PATHS.call, handler: guard(handleCall) },
    { kind: 'exact', path: DESKTOP_PATHS.callRecords, handler: guard(handleCallRecords) },
    // R10 P3-A · browser-extension video facts (preflight + POST/GET).
    { kind: 'exact', path: DESKTOP_PATHS.video, handler: guard(handleVideo) },
    // R10 M5 · pairing (no existing token required; Tauri-origin CORS only).
    { kind: 'exact', path: DESKTOP_PATHS.pairOffer, handler: guard(handlePairOffer) },
    { kind: 'exact', path: DESKTOP_PATHS.pairStatus, handler: guard(handlePairStatus) },
  ]

  syncCaptureAvailability()

  return {
    routes,
    settings,
    auth,
    paths: DESKTOP_PATHS,
    tokenSource: resolved.source,
    modelRoot,
    corePath,
    info: infoPayload,
    status: statusPayload,
    companion: companion ? companionStatePayload(companion) : null,
    get streamClients() { return streamClients },
    get lastStreamAt() { return lastStreamAt },
  }
}

/**
 * Register the desktop surface on the host web server.
 *
 * `webServer.register` hands us raw node:http request/response ownership, so
 * every handler writes its own status, headers and body. Registration is one
 * cordis effect: disabling the plugin (or `desktop.enabled=false`) disposes
 * all routes together.
 */
export function registerDesktopRoutes(ctx, config = {}, bridge = null, options = {}) {
  const built = createDesktopRoutes(config, bridge, {
    logger: ctx && ctx.logger ? ctx.logger : null,
    companion: options.companion || null,
    companionFeed: options.companionFeed || null,
    // R10 P2: bound-session + call services.
    session: options.session || null,
    call: options.call || null,
    // R10 P3-A: extension ingest (token + latest video fact).
    extension: options.extension || null,
    // R10 M5: pairing + per-device tokens.
    device: options.device || null,
    // R10: screen-observation toggle persistence.
    screen: options.screen || null,
  })
  // Unit tests (and any host without a web server service) get the built
  // table back and can drive it over a temp HTTP server themselves.
  if (!ctx || typeof ctx.inject !== 'function') return built
  try {
    ctx.inject(['webServer'], scoped => {
      scoped.effect(() => {
        const disposers = []
        for (const route of built.routes) {
          disposers.push(scoped.webServer.register({
            kind: route.kind,
            path: route.path,
            handler: route.handler,
          }))
        }
        return () => {
          for (const dispose of disposers) {
            try { dispose() } catch {}
          }
        }
      }, 'live2d fatfish desktop routes')
    })
  } catch (error) {
    ctx.logger?.warn?.(`live2d-fatfish: desktop routes not registered (${String(error?.message || error)})`)
  }
  return built
}
