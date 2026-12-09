/*
 * Desktop companion surface: captured frames, state/mute/scene/toggle/music/
 * DND, the deterministic say/observe probes and the owner activity /
 * screen-observation toggles.
 */
import { readJsonRequest, readRequestBody, sendJson, sendText } from '../http.js'
import { COMPANION_JSON_MAX_BODY } from '../limits.js'
import { COMPANION_FRAME_MAX_BODY } from '../desktop-paths.js'
import { companionStatePayload, safeSnapshot } from '../payloads.js'
import { companionMute, companionSetMusic, companionSetScene, companionToggle } from '../companion-mutations.js'
import { DEFAULT_MEETING_PROCESSES, desktopString } from '../desktop-settings.js'
import { desktopOriginOk, originAllowed } from '../auth.js'
import { publishBus } from '../bus.js'

export function createCompanionHandlers(ctx) {
  const { auth, settings, companion, companionFeed, logger, say, screen: screenState, bus, config } = ctx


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

  return {
    handleScreenFrame,
    handleCompanionState,
    handleCompanionSay,
    handleCompanionObserve,
    handleCompanionMute,
    handleCompanionScene,
    handleCompanionToggle,
    handleCompanionMusic,
    handleCompanionDnd,
    handleCompanionActivity,
    handleCompanionScreen,
  }
}
