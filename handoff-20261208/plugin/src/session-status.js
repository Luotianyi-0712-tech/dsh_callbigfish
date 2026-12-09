/**
 * R10 P2 · client-side session/call status store (browser + desktop page).
 *
 * One 1 Hz poll of `GET /api/live2d-fatfish?op=session-status` feeds every P2
 * surface (sidebar badges, HUD, call page, desktop panel) so the whole UI sees
 * the same host truth and the host's `sessionController.list()` is never called
 * per component. Call timing is read from the host's `since`/`durationMs` —
 * the client never accumulates seconds itself (CONTRACTS-P2P3 §3.8).
 *
 * Actions post to the same same-origin `/api` route; the store refreshes right
 * after a mutation so a badge does not wait a full second.
 */

import { CALL_STATES } from '../contract.js'

export const SESSION_STATUS_URL = '/api/live2d-fatfish?op=session-status'
/**
 * A9: the desktop shell page has the shell's bind cookie, never a DSH login
 * cookie, so the Web `/api` op answers 401 and the panel is stuck on
 * 「未绑定」. The host serves the same payload at this desktop route.
 */
export const SESSION_STATUS_DESKTOP_URL = '/desktop/live2d/session-status'
export const SESSION_STATUS_INTERVAL_MS = 1000

const DESKTOP_PAGE_PREFIX = '/desktop/live2d'
/** Desktop equivalents of every op this store mutates/reads (`null` = unsupported). */
const DESKTOP_OP_PATHS = Object.freeze({
  'session-bind': '/desktop/live2d/session/bind',
  'session-select': '/desktop/live2d/session/select',
  call: '/desktop/live2d/call',
  'call-records': '/desktop/live2d/call/records',
  'session-candidates': '/desktop/live2d/session/candidates',
  'screen-toggle': '/desktop/live2d/companion/screen',
  'companion-activity': '/desktop/live2d/companion/activity',
})

/** Is this page served by the desktop shell (`/desktop/live2d/stage`)? */
export function isDesktopSurface(loc = typeof location !== 'undefined' ? location : null) {
  try {
    return Boolean(loc && typeof loc.pathname === 'string' && loc.pathname.startsWith(DESKTOP_PAGE_PREFIX))
  } catch {
    return false
  }
}

/** Web page → `/api` poll; desktop page → desktop-auth poll. */
export function resolveSessionStatusUrl(loc = typeof location !== 'undefined' ? location : null) {
  return isDesktopSurface(loc) ? SESSION_STATUS_DESKTOP_URL : SESSION_STATUS_URL
}

/** Map one Web op to its desktop route; `null` when the desktop host has none. */
export function desktopOpPath(op) {
  return DESKTOP_OP_PATHS[op] || null
}

/** Wire-value membership; the list itself is `contract.js`'s CALL_STATES. */
const CALL_STATE_SET = new Set(CALL_STATES)

function objectOf(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : null
}

/** Her home Session facts (B4); `null` when the host did not report them. */
function normalizeHome(value) {
  const home = objectOf(value)
  if (!home) return null
  const transcript = objectOf(home.transcript)
  return {
    sessionId: typeof home.sessionId === 'string' ? home.sessionId : null,
    title: typeof home.title === 'string' ? home.title : '',
    status: typeof home.status === 'string' ? home.status : null,
    turns: Number.isFinite(home.turns) ? Math.max(0, Math.floor(home.turns)) : 0,
    transcript: transcript
      ? {
        mode: typeof transcript.mode === 'string' ? transcript.mode : null,
        turns: Number.isFinite(transcript.turns) ? Math.max(0, Math.floor(transcript.turns)) : 0,
        appended: Number.isFinite(transcript.appended) ? Math.max(0, Math.floor(transcript.appended)) : 0,
        failures: Number.isFinite(transcript.failures) ? Math.max(0, Math.floor(transcript.failures)) : 0,
        lastError: typeof transcript.lastError === 'string' ? transcript.lastError : null,
      }
      : null,
  }
}

/** Normalise the `/session-status` payload into the store's immutable shape. */
export function normalizeSessionStatus(body, { now = () => Date.now() } = {}) {
  const value = objectOf(body) || {}
  const call = objectOf(value.call) || {}
  const session = objectOf(value.session)
  return {
    status: value.ok === false ? 'error' : 'ok',
    bound: value.bound === true,
    session: session
      ? {
        sessionId: typeof session.sessionId === 'string' ? session.sessionId : null,
        title: typeof session.title === 'string' ? session.title : '',
        hostId: typeof session.hostId === 'string' ? session.hostId : null,
        model: objectOf(session.model)
          ? { provider: String(session.model.provider || ''), model: String(session.model.model || '') }
          : null,
        reasoningEffort: typeof session.reasoningEffort === 'string' ? session.reasoningEffort : null,
        status: session.status === 'running' ? 'running' : 'idle',
        lastMessageAt: Number.isFinite(session.lastMessageAt) ? session.lastMessageAt : null,
      }
      : null,
    catalog: objectOf(value.catalog),
    call: {
      state: CALL_STATE_SET.has(call.state) ? call.state : 'idle',
      since: Number.isFinite(call.since) ? call.since : null,
      durationMs: Number.isFinite(call.durationMs) ? Math.max(0, call.durationMs) : 0,
      sessionId: typeof call.sessionId === 'string' ? call.sessionId : null,
    },
    missed: Number.isFinite(value.missed) && value.missed > 0 ? Math.floor(value.missed) : 0,
    // R10: screen observation toggle (defaults to on when the host is older).
    screen: {
      enabled: objectOf(value.screen) ? value.screen.enabled !== false : true,
    },
    // R10: companion quiet state ("她暂时安静：还需 X 分" + 叫醒她).
    companion: {
      status: objectOf(value.companion) && typeof value.companion.status === 'string' ? value.companion.status : null,
      ignoredUntil: objectOf(value.companion) && Number.isFinite(value.companion.ignoredUntil) ? value.companion.ignoredUntil : null,
      ignoredRemainingMs: objectOf(value.companion) && Number.isFinite(value.companion.ignoredRemainingMs)
        ? Math.max(0, value.companion.ignoredRemainingMs)
        : 0,
      lastSilent: objectOf(value.companion) && objectOf(value.companion.lastSilent) ? value.companion.lastSilent : null,
      dnd: objectOf(value.companion) && objectOf(value.companion.dnd) ? value.companion.dnd : null,
      dndAgeMs: objectOf(value.companion) && objectOf(value.companion.dndAgeMs) ? value.companion.dndAgeMs : {},
      // B4: her home Session (fixed, pinned, transcript) vs. `session` above
      // (the bound chat she is reading). Older hosts omit it → null.
      home: normalizeHome(objectOf(value.companion)?.home),
    },
    // A slow host answers an empty/degraded payload instead of hanging the UI.
    degraded: value.degraded === true,
    catalogUnavailable: value.catalogUnavailable === true,
    at: Number.isFinite(value.at) ? value.at : now(),
    error: value.ok === false ? String(value.reason || 'error') : null,
  }
}

export function emptySessionStatus() {
  return {
    status: 'unknown',
    bound: false,
    session: null,
    catalog: null,
    call: { state: 'idle', since: null, durationMs: 0, sessionId: null },
    missed: 0,
    screen: { enabled: true },
    companion: {
      status: null, ignoredUntil: null, ignoredRemainingMs: 0, lastSilent: null, dnd: null, dndAgeMs: {}, home: null,
    },
    degraded: false,
    catalogUnavailable: false,
    at: 0,
    error: null,
  }
}

function sameStatus(left, right) {
  return JSON.stringify(left) === JSON.stringify(right)
}

/**
 * R10 P2 (§lead) · debounce "follow the active chat".
 *
 * The DSH client knows its active Session; the desktop pet must follow it without
 * ever reading the Host session list. `schedule()` debounces 500 ms, dedupes the
 * same target, and re-arms on a session switch. The debounce timer is
 * `unref`-safe and cleared by `cancel()`/`dispose()`.
 *
 * @param {{bind: Function, delayMs?: number}} options
 */
export function createSessionAutoBind({ bind, delayMs = 500 } = {}) {
  const delay = Number.isFinite(delayMs) && delayMs >= 0 ? Math.floor(delayMs) : 500
  let timer = null
  let lastKey = ''
  let lastId = ''
  let lastTitle = ''
  let lastSelection = null
  let binds = 0
  let inflight = null

  function selectionKey(selection) {
    if (!selection || typeof selection !== 'object') return ''
    const provider = typeof selection.provider === 'string' ? selection.provider : ''
    const model = typeof selection.model === 'string' ? selection.model : ''
    const effort = typeof selection.reasoningEffort === 'string' ? selection.reasoningEffort : ''
    return `${provider}:${model}:${effort}`
  }

  function fire(sessionId, title, selection) {
    timer = null
    binds += 1
    inflight = Promise.resolve()
      .then(() => (typeof bind === 'function' ? bind(sessionId, title, selection) : null))
      .catch(() => null)
      .finally(() => { inflight = null })
    return inflight
  }

  return {
    /**
     * Schedule a bind for `sessionId`. Returns true when a new bind was armed,
     * false for an empty id or the already-bound target.
     */
    schedule(sessionId, title = '', selection = null) {
      const id = typeof sessionId === 'string' ? sessionId.trim() : ''
      if (!id) return false
      const cleanTitle = typeof title === 'string' ? title.trim() : ''
      const chosen = selection && typeof selection === 'object' ? selection : null
      const key = `${id}\u0000${cleanTitle}\u0000${selectionKey(chosen)}`
      if (key === lastKey) return false
      lastKey = key
      lastId = id
      lastTitle = cleanTitle
      lastSelection = chosen
      if (timer) clearTimeout(timer)
      timer = setTimeout(() => { void fire(id, cleanTitle, chosen) }, delay)
      if (typeof timer.unref === 'function') timer.unref()
      return true
    },
    /** Wait for the pending debounce (tests) or null when idle. */
    flush() {
      if (!timer) return inflight || Promise.resolve(null)
      const id = lastId
      const title = lastTitle
      const selection = lastSelection
      clearTimeout(timer)
      timer = null
      return fire(id, title, selection)
    },
    cancel() {
      if (timer) clearTimeout(timer)
      timer = null
    },
    dispose() {
      this.cancel()
      lastKey = ''
    },
    get pending() { return Boolean(timer) },
    get lastKey() { return lastKey },
    get bindCount() { return binds },
  }
}

/**
 * One shared poller. `retain()` refcounts the interval so any number of mounted
 * components share exactly one 1 Hz request, and nothing polls while unmounted.
 */
export function createSessionStatusPoll({
  url = null,
  intervalMs = SESSION_STATUS_INTERVAL_MS,
  fetchImpl = null,
  now = () => Date.now(),
  logger = null,
  desktop = null,
} = {}) {
  // The desktop shell page and the DSH Web page need different credentials;
  // pick the route from the page the module runs on unless the caller pins one.
  const onDesktop = typeof desktop === 'boolean' ? desktop : isDesktopSurface()
  const statusUrl = url || (onDesktop ? SESSION_STATUS_DESKTOP_URL : SESSION_STATUS_URL)
  const fetcher = fetchImpl || (typeof fetch === 'function' ? fetch.bind(globalThis) : null)
  const listeners = new Set()
  let state = emptySessionStatus()
  let timer = 0
  let retained = 0
  let inflight = null
  let stopped = true

  /** One POST/GET target: the Web op on Web, the desktop route on the shell. */
  function targetOf(op, query = '') {
    if (onDesktop) {
      const mapped = desktopOpPath(op)
      if (mapped) return `${mapped}${query}`
    }
    return `/api/live2d-fatfish?op=${encodeURIComponent(op)}${query ? `&${query}` : ''}`
  }

  function notify() {
    for (const fn of [...listeners]) {
      try { fn() } catch { /* a listener must never break the poller */ }
    }
  }

  function publish(next) {
    if (sameStatus(state, next)) return
    state = next
    notify()
  }

  async function check() {
    if (!fetcher) {
      publish({ ...state, status: 'offline' })
      return state
    }
    if (inflight) return inflight
    inflight = (async () => {
      try {
        const response = await fetcher(statusUrl, { credentials: 'same-origin', cache: 'no-store' })
        if (!response || !response.ok) {
          publish({ ...state, status: 'error', error: `http-${response?.status || 0}` })
          return state
        }
        let body = null
        try { body = await response.json() } catch { body = null }
        const next = normalizeSessionStatus(body, { now })
        publish({ ...next, status: 'ok', error: null })
        return state
      } catch (error) {
        logger?.warn?.(`live2d-fatfish: session poll failed (${String(error?.message || error)})`)
        publish({ ...state, status: 'error', error: String(error?.message || error) })
        return state
      } finally {
        inflight = null
      }
    })()
    return inflight
  }

  function start() {
    if (!fetcher) return false
    if (!stopped) return true
    stopped = false
    void check()
    timer = setInterval(() => { void check() }, Math.max(250, Number(intervalMs) || SESSION_STATUS_INTERVAL_MS))
    if (typeof timer.unref === 'function') timer.unref()
    return true
  }

  function stop() {
    stopped = true
    if (timer) {
      clearInterval(timer)
      timer = 0
    }
    return true
  }

  function retain() {
    retained += 1
    start()
    let released = false
    return () => {
      if (released) return
      released = true
      retained = Math.max(0, retained - 1)
      if (retained === 0) stop()
    }
  }

  /**
   * POST one same-origin mutation and refresh immediately on success. Every
   * action answers `{ok, ...}` (the host's route contract).
   */
  async function post(op, body = {}) {
    if (!fetcher) return { ok: false, reason: 'offline' }
    try {
      const response = await fetcher(targetOf(op), {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      })
      let json = null
      try { json = await response.json() } catch { json = null }
      if (!response.ok || !json || json.ok === false) {
        return { ok: false, reason: json?.reason || `http-${response.status}`, status: response.status, value: json }
      }
      await check()
      return { ok: true, value: json }
    } catch (error) {
      return { ok: false, reason: String(error?.message || error) }
    }
  }

  async function loadRecords(limit = 20) {
    if (!fetcher) return { ok: false, records: [], missed: 0 }
    try {
      const response = await fetcher(targetOf('call-records', `limit=${Math.max(1, Number(limit) || 20)}`), {
        credentials: 'same-origin',
        cache: 'no-store',
      })
      const json = await response.json().catch(() => null)
      if (!response.ok || !json || !Array.isArray(json.records)) return { ok: false, records: [], missed: 0 }
      return { ok: true, records: json.records, missed: Number(json.missed) || 0 }
    } catch {
      return { ok: false, records: [], missed: 0 }
    }
  }

  return {
    get url() { return statusUrl },
    get intervalMs() { return intervalMs },
    getSnapshot: () => state,
    subscribe(fn) {
      if (typeof fn !== 'function') return () => {}
      listeners.add(fn)
      return () => listeners.delete(fn)
    },
    /** Start the shared poll; call the returned disposer on unmount. */
    retain,
    start,
    stop,
    check,
    post,
    loadRecords,
    get retained() { return retained },
    get running() { return !stopped },
    /* action shorthands used by the UI components */
    bindSession: (sessionId, title = '', selection = null) => {
      const chosen = selection && typeof selection === 'object' ? selection : null
      const provider = chosen && typeof chosen.provider === 'string' ? chosen.provider.trim() : ''
      const model = chosen && typeof chosen.model === 'string' ? chosen.model.trim() : ''
      const effort = chosen && typeof chosen.reasoningEffort === 'string' ? chosen.reasoningEffort.trim() : ''
      return post('session-bind', {
        sessionId,
        ...(typeof title === 'string' && title.trim() ? { title: title.trim() } : {}),
        ...(provider && model ? { model: { provider, model } } : {}),
        ...(effort ? { reasoningEffort: effort } : {}),
      })
    },
    selectModel: (sessionId, provider, model, reasoningEffort) => post('session-select', {
      sessionId,
      ...(provider ? { provider } : {}),
      model,
      ...(reasoningEffort ? { reasoningEffort } : {}),
    }),
    startCall: sessionId => post('call', { action: 'start', ...(sessionId ? { sessionId } : {}) }),
    endCall: callId => post('call', { action: 'end', ...(callId ? { callId } : {}) }),
    /** 陪伴 2.0：来电（ringing）接听 / 拒接，通话页用。 */
    answerCall: () => post('call', { action: 'answer' }),
    declineCall: () => post('call', { action: 'decline' }),
    acknowledgeMissed: () => post('call', { action: 'ack' }),
    /** R10: 「让 DSH 看屏幕」 on/off (observation only, companion stays on). */
    setScreenEnabled: enabled => post('screen-toggle', { enabled: enabled === true }),
    /** R10: 「叫醒她」 — resets the ignored streak and stale background DND. */
    wakeCompanion: () => post('companion-activity', {}),
    fetchCandidates: async (limit = 20) => {
      if (!fetcher) return []
      try {
        const response = await fetcher(targetOf('session-candidates', `limit=${Math.max(1, Number(limit) || 20)}`), {
          credentials: 'same-origin',
          cache: 'no-store',
        })
        const json = await response.json()
        return Array.isArray(json?.sessions) ? json.sessions : []
      } catch {
        return []
      }
    },
  }
}
