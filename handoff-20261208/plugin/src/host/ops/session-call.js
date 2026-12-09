/*
 * R10 P2 - bound-session + call Web ops. The host is the truth; without the
 * services the ops answer 503 session-unavailable / call-unavailable.
 */
import { json, readJsonBody } from '../http.js'
import { COMPANION_JSON_MAX_BODY } from '../limits.js'
import { sessionStatusPayload } from '../payloads.js'

export function createSessionCallOps(ctx) {
  const {
    companionOriginOk, session: sessionService, call: callService,
    companion, screen: screenState,
  } = ctx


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

  async function handleSessionCandidatesGet(request, url) {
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

  async function handleCallRecordsGet(request, url) {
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

  return {
    sessionGet: handleSessionGet,
    sessionCandidatesGet: handleSessionCandidatesGet,
    sessionStatusGet: handleSessionStatusGet,
    sessionBindPost: handleSessionBindPost,
    sessionSelectPost: handleSessionSelectPost,
    callGet: handleCallGet,
    callRecordsGet: handleCallRecordsGet,
    callPost: handleCallPost,
  }
}
