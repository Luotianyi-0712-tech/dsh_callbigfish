/*
 * POST /desktop/live2d/auth - bind bearer -> HttpOnly cookie.
 */
import { sendJson, sendText } from '../http.js'
import { originAllowed } from '../auth.js'

export function createAuthHandlers(ctx) {
  const { auth, settings, infoPayload } = ctx


  async function handleAuth(req, res) {
    if (req.method !== 'POST') return sendText(req, res, 405, 'method not allowed')
    if (!originAllowed(req, settings)) return sendJson(req, res, 403, { error: 'forbidden', reason: 'cross-origin' })
    if (!auth.checkBearer(req)) {
      return sendJson(req, res, 401, { error: 'unauthorized', reason: 'bearer-required' })
    }
    auth.issueCookie(res, req)
    return sendJson(req, res, 200, infoPayload())
  }

  return { handleAuth }
}
