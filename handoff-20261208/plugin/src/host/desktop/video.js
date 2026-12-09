/*
 * R10 P3-A browser-extension video ingest: CORS for extension origins only,
 * extension-token auth on POST, cookie/bearer diagnostics on GET.
 */
import { readRequestBody, sendJson, sendText } from '../http.js'
import { COMPANION_JSON_MAX_BODY } from '../limits.js'
import { desktopHeader } from '../http.js'
import { isExtensionOrigin } from '../../../bridge/extension-service.js'
import { publishBus } from '../bus.js'

export function createVideoHandlers(ctx) {
  const { auth, extension: extensionService, bus } = ctx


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

  return { handleVideo }
}
