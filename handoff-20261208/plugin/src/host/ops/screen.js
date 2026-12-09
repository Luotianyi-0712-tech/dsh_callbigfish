/*
 * R10 screen-observation Web ops: the persistent toggle plus the OCR probe.
 */
import { json, readJsonBody } from '../http.js'
import { COMPANION_JSON_MAX_BODY } from '../limits.js'
import { publishBus } from '../bus.js'
import { handleScreenOcrRequest } from '../../../screen/ocr.js'

export function createScreenOps(ctx) {
  const { companionOriginOk, screen: screenState, deps } = ctx


  /* ---------------- R10 · screen observation (Web ops) ---------------- */

  /** `GET ?op=screen-state` — the shared 1 Hz store reads this. */
  function handleScreenStateGet() {
    if (!screenState) return json({ ok: false, reason: 'screen-state-unavailable' }, 503)
    return json({ ok: true, enabled: screenState.enabled, applied: screenState.snapshot().applied })
  }

  /** `POST ?op=screen-toggle {enabled}` — same-origin DSH UI. */
  async function handleScreenTogglePost(request) {
    if (!companionOriginOk(request)) return json({ ok: false, reason: 'cross-origin' }, 403)
    if (!screenState) return json({ ok: false, reason: 'screen-state-unavailable' }, 503)
    const parsed = await readJsonBody(request, COMPANION_JSON_MAX_BODY)
    if (!parsed.ok) return json({ ok: false, reason: parsed.reason }, 400)
    if (typeof parsed.body.enabled !== 'boolean') return json({ ok: false, reason: 'enabled-required' }, 400)
    const result = screenState.setEnabled(parsed.body.enabled)
    try {
      publishBus(deps.bus, { type: 'screen.state', data: { enabled: result.enabled, changed: result.changed } })
    } catch {
      /* the SSE frame is advisory */
    }
    return json({ ok: true, enabled: result.enabled, changed: result.changed, applied: result.applied })
  }

  /** POST op=screen-ocr - one image through the OCR provider, same-origin. */
  async function handleScreenOcrPost(request) {
    return handleScreenOcrRequest(request, {
      ocr: deps.screenOcr || null,
      createOcr: typeof deps.createOcr === 'function' ? deps.createOcr : undefined,
      maxBytes: deps.maxOcrBytes,
    })
  }

  return {
    screenStateGet: handleScreenStateGet,
    screenTogglePost: handleScreenTogglePost,
    screenOcrPost: handleScreenOcrPost,
  }
}
