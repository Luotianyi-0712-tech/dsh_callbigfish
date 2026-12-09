/*
 * Desktop panel surface: interaction reporting plus the no-auth liveness probe
 * and the authenticated /info build/diagnostic payload.
 */
import { readRequestBody, sendJson, sendText } from '../http.js'
import { DESKTOP_MAX_BODY } from '../desktop-paths.js'
import { publishBus } from '../bus.js'
import { desktopString } from '../desktop-settings.js'
import { originAllowed } from '../auth.js'

export function createPanelHandlers(ctx) {
  const { auth, settings, companion, infoPayload, statusPayload, bus } = ctx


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

  return { handleInteraction, handleStatus, handleInfo }
}
