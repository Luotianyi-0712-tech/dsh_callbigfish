/*
 * R10 P2 desktop session + call routes. Same payloads as the Web ops, gated by
 * the desktop cookie/bearer instead of the DSH login cookie.
 */
import { sendJson, sendText } from '../http.js'
import { readJsonRequest } from '../http.js'
import { safeSnapshot, sessionStatusPayload } from '../payloads.js'
import { desktopOriginOk } from '../auth.js'

export function createSessionCallHandlers(ctx) {
  const { auth, settings, session: sessionService, call: callService, companion, screen: screenState } = ctx


  /* ---------------- R10 P2 · session + call (host is the truth) ---------------- */

  /** Same credential gate as `/info`; writes the 401 response itself. */
  function sessionAuth(req, res) {
    if (auth.checkCookie(req) || auth.checkBearer(req)) return true
    sendJson(req, res, 401, { ok: false, error: 'unauthorized', reason: 'cookie-or-bearer-required' })
    return false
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

  return {
    handleSession,
    handleSessionStatus,
    handleSessionCandidates,
    handleSessionBind,
    handleSessionSelect,
    handleCall,
    handleCallRecords,
  }
}
