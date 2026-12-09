/*
 * R10 M5 pairing approvals / device revocation for the DSH panel.
 */
import { json, readJsonBody } from '../http.js'
import { COMPANION_JSON_MAX_BODY } from '../limits.js'

export function createPairingOps(ctx) {
  const { companionOriginOk, device: deviceService } = ctx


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

  return {
    pairPendingGet: handlePairPendingGet,
    pairApprovePost: handlePairApprovePost,
    deviceRevokePost: handleDeviceRevokePost,
  }
}
