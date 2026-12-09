/**
 * W2 · Stage bus client (browser, no DSH dependencies).
 *
 * One `EventSource` over `/desktop/live2d/stream` (cookie-authenticated) that
 * folds the host's stage event stream into the small amount of state the
 * desktop page needs:
 *
 *   hello        → session/host identity + state snapshot (always first frame)
 *   speech       → start/delta/settle, accumulated into one growing string
 *   plan         → LLM (or rule) beat plan for that string
 *   cue / mood / outfit / notice / interaction / turn → passed through
 *
 * Reconnection is manual so it can back off (1 s → 2 s → 4 s → 8 s) and pause
 * while the OS reports offline; the server answers every reconnect with a fresh
 * `hello` snapshot, so no cursor bookkeeping is needed here.
 *
 * `onText` is the seam `SpeechPlayer` uses: it fires on every text change with
 * `{ text, done, plan }`, and the page keeps the reveal position via
 * `player.updateText()` (the prefix-growing path).
 */

import { CALL_STATES } from '../contract.js'

/** Event names we subscribe to by name (everything else is ignored). */
const EVENTS = Object.freeze([
  'hello', 'turn', 'speech', 'plan', 'cue', 'mood', 'outfit', 'notice',
  'interaction', 'screen.request', 'call', 'video', 'screen.state', 'ping', 'bye',
])

/** Wire-value membership; the list itself is `contract.js`'s CALL_STATES. */
const CALL_STATE_SET = new Set(CALL_STATES)

/** Normalise one host `call` frame/payload (CONTRACTS-P2P3 §P2-B). */
function normalizeCall(value) {
  const call = value && typeof value === 'object' ? value : {}
  return {
    state: CALL_STATE_SET.has(call.state) ? call.state : 'idle',
    callId: typeof call.callId === 'string' ? call.callId : null,
    sessionId: typeof call.sessionId === 'string' ? call.sessionId : null,
    since: Number.isFinite(call.since) ? call.since : null,
    startedAt: Number.isFinite(call.startedAt) ? call.startedAt : null,
    endedAt: Number.isFinite(call.endedAt) ? call.endedAt : null,
    durationMs: Number.isFinite(call.durationMs) ? Math.max(0, call.durationMs) : 0,
    endReason: typeof call.endReason === 'string' ? call.endReason : null,
    missed: call.missed === true,
    title: typeof call.title === 'string' ? call.title : null,
    model: typeof call.model === 'string' ? call.model : null,
    reasoningEffort: typeof call.reasoningEffort === 'string' ? call.reasoningEffort : null,
    serverTime: Number.isFinite(call.serverTime) ? call.serverTime : null,
  }
}

const DEFAULT_RETRY = Object.freeze([1000, 2000, 4000, 8000])

function defaultEventSource() {
  return typeof globalThis !== 'undefined' && typeof globalThis.EventSource === 'function'
    ? globalThis.EventSource
    : null
}

function parseFrame(event) {
  if (!event || typeof event.data !== 'string' || !event.data) return null
  try {
    const data = JSON.parse(event.data)
    return data && typeof data === 'object' ? data : null
  } catch {
    return null
  }
}

/**
 * @param {object} [options]
 * @param {string} [options.url] SSE endpoint (default `/desktop/live2d/stream`)
 * @param {Function} [options.EventSource] injectable constructor (tests)
 * @param {number[]} [options.retryDelays] reconnect backoff in ms
 * @param {object} [options.logger] optional `{ warn }`
 */
export function createBusClient({
  url = '/desktop/live2d/stream',
  EventSource: EventSourceImpl = null,
  retryDelays = DEFAULT_RETRY,
  logger = null,
  // Companion 2.0: a silent stream is not a live stream. The host pings every
  // 15 s; three missed periods means the TCP path is half-open (sleep/NAT) and
  // EventSource will never fire `onerror` — force a close + redial.
  staleAfterMs = 45_000,
} = {}) {
  const Ctor = EventSourceImpl || defaultEventSource()
  const delays = Array.isArray(retryDelays) && retryDelays.length ? retryDelays : DEFAULT_RETRY
  const listeners = new Map()
  let source = null
  let timer = 0
  let watchdog = 0
  let attempt = 0
  let closed = false
  let onlineHandler = null

  const state = {
    status: Ctor ? 'idle' : 'unsupported',
    sessionId: null,
    epoch: null,
    seq: 0,
    hostId: null,
    label: null,
    protocol: null,
    emotion: 'neutral',
    intensity: 0.5,
    outfit: 'P1',
    lastCue: null,
    done: true,
    lastEventAt: 0,
    error: null,
    call: normalizeCall(null),
    // R10 P3-A: the latest browser-extension video fact (P3 renders later).
    video: null,
    /** R10: latest 「让 DSH 看屏幕」 state pushed over SSE. */
    screenEnabled: true,
  }
  // R10 M1 (§6): `companion`/`source` travel with the text so the stage keeps
  // the speaking posture for a companion/test line even though it already
  // arrived settled (`done:true`) — H8's "bubble but idle body" bug.
  const textState = { text: '', done: true, plan: null, companion: false, source: null }

  /** §6: a line is a companion line when flagged or sourced from companion/test. */
  function isCompanionFrame(data) {
    if (!data || typeof data !== 'object') return false
    if (data.companion === true) return true
    return data.source === 'companion' || data.source === 'test'
  }

  function emit(type, payload) {
    const set = listeners.get(type)
    if (!set) return
    for (const fn of [...set]) {
      try {
        fn(payload)
      } catch (error) {
        logger?.warn?.(`live2d-fatfish: bus listener failed (${String(error?.message || error)})`)
      }
    }
  }

  function emitText() {
    emit('text', {
      text: textState.text,
      done: textState.done,
      plan: textState.plan,
      companion: textState.companion,
      source: textState.source,
    })
  }

  function setStatus(status, error = null) {
    state.status = status
    state.error = error
    emit('status', { status, error, attempt })
  }

  function applyHello(data) {
    state.sessionId = typeof data.hostId === 'string' ? data.hostId : data.sessionId ?? null
    state.hostId = typeof data.hostId === 'string' ? data.hostId : null
    state.label = typeof data.label === 'string' ? data.label : null
    state.protocol = Number.isFinite(data.v) ? data.v : null
    state.epoch = typeof data.epoch === 'string' ? data.epoch : null
    state.seq = Number.isFinite(data.seq) ? data.seq : 0
    const snap = data.state && typeof data.state === 'object' ? data.state : {}
    if (typeof snap.emotion === 'string') state.emotion = snap.emotion
    if (Number.isFinite(snap.intensity)) state.intensity = snap.intensity
    if (typeof snap.outfit === 'string' && snap.outfit !== 'keep') state.outfit = snap.outfit
    if (snap.lastCue && typeof snap.lastCue === 'object') state.lastCue = snap.lastCue
    if (snap.call && typeof snap.call === 'object') state.call = normalizeCall(snap.call)
    if (snap.video && typeof snap.video === 'object') state.video = snap.video
    const speech = snap.speech && typeof snap.speech === 'object' ? snap.speech : null
    if (speech && typeof speech.text === 'string' && speech.text) {
      textState.text = speech.text
      textState.done = speech.done !== false
      textState.companion = isCompanionFrame(speech)
      textState.source = typeof speech.source === 'string' ? speech.source : null
    }
    state.lastEventAt = Date.now()
    emit('hello', data)
    if (textState.text) emitText()
  }

  function handleSpeech(data) {
    const phase = typeof data.phase === 'string' ? data.phase : ''
    if (typeof data.text === 'string') {
      if (phase === 'delta') textState.text += data.text
      else if (phase === 'start') textState.text = data.text
      else if (phase === 'settle' && data.text) textState.text = data.text
    }
    if (phase === 'start') textState.done = false
    if (phase === 'settle') textState.done = true
    // §6: recomputed per frame — a normal turn clears a previous companion line,
    // a companion/test settle flags the bubble it is about to create.
    textState.companion = isCompanionFrame(data)
    textState.source = typeof data.source === 'string' ? data.source : null
    state.done = textState.done
    state.lastEventAt = Date.now()
    emit('speech', data)
    emitText()
  }

  function handleEvent(type, event) {
    if (closed) return
    armWatchdog()
    const data = parseFrame(event)
    if (!data) return
    if (Number.isFinite(data.seq)) state.seq = data.seq
    switch (type) {
      case 'hello':
        applyHello(data)
        return
      case 'speech':
        handleSpeech(data)
        return
      case 'plan':
        textState.plan = data.plan || data
        emit('plan', data)
        emitText()
        return
      case 'cue': {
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
        state.lastEventAt = Date.now()
        emit('cue', cue)
        return
      }
      case 'call': {
        const call = normalizeCall(data.call || data)
        state.call = call
        state.lastEventAt = Date.now()
        emit('call', call)
        return
      }
      case 'screen.state': {
        const enabled = data.enabled !== false
        state.screenEnabled = enabled
        state.lastEventAt = Date.now()
        emit('screen.state', { enabled })
        return
      }
      case 'video': {
        const video = data.video && typeof data.video === 'object' ? data.video : data
        state.video = video
        state.lastEventAt = Date.now()
        emit('video', video)
        return
      }
      case 'turn':
        if (data.phase === 'start') {
          textState.text = ''
          textState.done = false
          textState.plan = null
          textState.companion = false
          textState.source = null
          emitText()
        }
        emit('turn', data)
        return
      default:
        state.lastEventAt = Date.now()
        emit(type, data)
    }
  }

  /** Disarm; every accepted frame (including the named `ping`) re-arms. */
  function armWatchdog() {
    if (watchdog) {
      clearTimeout(watchdog)
      watchdog = 0
    }
    if (!Number.isFinite(staleAfterMs) || staleAfterMs <= 0 || closed) return
    watchdog = setTimeout(() => {
      watchdog = 0
      if (closed) return
      // A half-open SSE keeps `readyState === OPEN` forever, so `onerror`
      // never runs. Treat silence as a drop and let the normal backoff redial.
      setStatus('error', 'stale')
      try { source?.close?.() } catch {}
      source = null
      scheduleRetry()
    }, staleAfterMs)
    if (typeof watchdog.unref === 'function') watchdog.unref()
  }

  function scheduleRetry() {
    if (closed || !Ctor) return
    if (typeof navigator !== 'undefined' && navigator && navigator.onLine === false) {
      setStatus('offline')
      if (!onlineHandler && typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
        onlineHandler = () => {
          onlineHandler = null
          attempt = 0
          open()
        }
        window.addEventListener('online', onlineHandler, { once: true })
      }
      return
    }
    const delay = delays[Math.min(attempt, delays.length - 1)]
    attempt += 1
    timer = setTimeout(() => {
      timer = 0
      open()
    }, delay)
    setStatus('reconnecting', state.error)
  }

  function open() {
    if (closed || !Ctor) return
    try {
      source = new Ctor(url)
    } catch (error) {
      setStatus('error', String(error?.message || error))
      scheduleRetry()
      return
    }
    setStatus('connecting')
    armWatchdog()
    source.onopen = () => {
      attempt = 0
      setStatus('open')
      armWatchdog()
    }
    source.onerror = () => {
      setStatus('error', 'disconnected')
      try { source?.close?.() } catch {}
      source = null
      scheduleRetry()
    }
    source.onmessage = event => {
      // Named events never reach `onmessage`; a default `event:`-less frame is
      // treated as a `message` type so an older bus still delivers something.
      handleEvent('message', event)
    }
    for (const type of EVENTS) {
      source.addEventListener(type, event => handleEvent(type, event))
    }
  }

  function connect() {
    if (!Ctor) {
      setStatus('unsupported')
      return false
    }
    if (source) return true
    closed = false
    open()
    return true
  }

  function close() {
    closed = true
    if (timer) {
      clearTimeout(timer)
      timer = 0
    }
    if (watchdog) {
      clearTimeout(watchdog)
      watchdog = 0
    }
    if (onlineHandler && typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
      window.removeEventListener('online', onlineHandler)
    }
    onlineHandler = null
    try { source?.close?.() } catch {}
    source = null
    setStatus('closed')
  }

  function on(type, fn) {
    if (typeof type !== 'string' || typeof fn !== 'function') return () => {}
    let set = listeners.get(type)
    if (!set) {
      set = new Set()
      listeners.set(type, set)
    }
    set.add(fn)
    return () => {
      set.delete(fn)
    }
  }

  /** Snapshot of everything folded so far (debug HUD / diagnostics). */
  function snapshot() {
    return {
      ...state,
      text: textState.text,
      done: textState.done,
      plan: textState.plan,
      companion: textState.companion,
      source: textState.source,
      call: state.call,
      video: state.video,
      screenEnabled: state.screenEnabled,
      attempt,
    }
  }

  return {
    url,
    connect,
    close,
    on,
    onText: fn => on('text', fn),
    onCue: fn => on('cue', fn),
    snapshot,
    get state() { return state },
    get text() { return textState.text },
    get source() { return source },
  }
}
