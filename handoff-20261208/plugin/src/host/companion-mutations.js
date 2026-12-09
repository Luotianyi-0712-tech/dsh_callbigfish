/*
 * Companion mute/scene/toggle/music mutations, tolerating a partial runtime.
 */
import { safeCall, safeSnapshot, redactSecrets, companionScenePayload } from './payloads.js'

/** §14-adjacent: companion mute/scene/toggle, tolerating a partial runtime. */
function companionMute(companion, body, at = Date.now()) {
  const minutes = Number(body && body.minutes)
  const until = Number(body && body.until)
  let ms = null
  if (Number.isFinite(minutes)) ms = Math.max(0, minutes) * 60_000
  else if (Number.isFinite(until)) ms = Math.max(0, until - at)
  if (ms == null) return { ok: false, reason: 'minutes-or-until-required' }
  const mutedUntil = ms > 0 ? at + ms : null
  if (ms > 0) {
    const applied = safeCall(companion, 'muteFor', ms, 'user')
    if (applied === undefined) {
      if (safeCall(companion && companion.policy, 'muteFor', ms, 'user') === undefined) {
        return { ok: false, reason: 'companion-unavailable' }
      }
    }
  } else {
    const unmuted = safeCall(companion, 'unmute')
    if (unmuted === undefined) return { ok: false, reason: 'companion-unavailable' }
    return { ok: true, mutedUntil: null }
  }
  return { ok: true, mutedUntil }
}

function companionSetScene(companion, body) {
  const value = typeof (body && body.scene) === 'string' ? body.scene.trim() : ''
  if (!value) return { ok: false, reason: 'scene-required' }
  const force = body && body.force === true
  const result = safeCall(companion, 'setScene', value, { force })
  if (result === undefined) return { ok: false, reason: 'companion-unavailable' }
  const snapshot = safeSnapshot(companion)
  return {
    ok: true,
    changed: Boolean(result && result.changed),
    current: companionScenePayload(companion, snapshot).current,
    result: redactSecrets(result ?? null),
  }
}

function companionToggle(companion, body) {
  const patch = {}
  if (typeof body?.screen === 'boolean') patch.screen = body.screen
  if (typeof body?.browser === 'boolean') patch.browser = body.browser
  if (Object.keys(patch).length === 0) return { ok: false, reason: 'screen-or-browser-required' }
  const result = safeCall(companion, 'toggle', patch)
  if (result === undefined) return { ok: false, reason: 'companion-unavailable' }
  const snapshot = safeSnapshot(companion)
  return {
    ok: true,
    enabled: result && typeof result === 'object' && result.enabled ? result.enabled : {
      screen: snapshot.screen?.enabled ?? patch.screen ?? null,
      browser: snapshot.browser?.enabled ?? patch.browser ?? null,
    },
    result: redactSecrets(result ?? null),
  }
}

function companionSetMusic(companion, body) {
  const music = companion && companion.music
  const applied = safeCall(music, 'set', body)
  if (applied === undefined) return { ok: false, reason: 'companion-unavailable' }
  return { ok: true }
}

export { companionMute, companionSetScene, companionToggle, companionSetMusic }
