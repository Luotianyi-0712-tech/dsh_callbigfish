/*
 * R10 M5 pairing: a server code a Tauri shell can exchange for a device token,
 * with CORS limited to the two Tauri origins.
 */
import { sendJson, sendText } from '../http.js'
import { readJsonRequest } from '../http.js'
import { desktopHeader } from '../http.js'

export function createPairingHandlers(ctx) {
  const { device: deviceService } = ctx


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

  return { handlePairOffer, handlePairStatus }
}
