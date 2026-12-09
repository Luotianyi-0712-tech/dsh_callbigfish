/*
 * P2 companion Web ops (state / settings / say / observe / activity) plus the
 * Web typing DND producer. The runtime is optional: every op answers
 * companion-disabled instead of failing boot.
 */
import { json, readJsonBody } from '../http.js'
import { COMPANION_JSON_MAX_BODY } from '../limits.js'
import { companionStatePayload, safeSnapshot } from '../payloads.js'
import { companionMute, companionSetScene, companionToggle } from '../companion-mutations.js'
import { PASSION_IDS } from '../../companion/policy.js'
import { MIN_GAP_MAX_SEC } from '../../companion/settings.js'

export function createCompanionOps(ctx) {
  const {
    companionOriginOk, companion, companionFeed, companionSettings, say,
  } = ctx


  function companionUnavailable() {
    return json({ ok: false, reason: 'companion-disabled' }, 503)
  }

  /**
   * `GET ?op=companion-state&since=<seq>`: the Web overlay's 1 s poll.
   *
   * `since` is the last seq the page rendered; the feed hands back a speech
   * (and/or cue) exactly once. The rest of the payload is the same panel state
   * the desktop tray sees, so the browser panel and the shell never disagree.
   */
  function handleCompanionState(request, url) {
    if (!companion) return companionUnavailable()
    const raw = url.searchParams.get('since')
    const since = raw != null && raw !== '' && Number.isFinite(Number(raw)) ? Number(raw) : 0
    const feed = companionFeed ? companionFeed.state(since) : { seq: 0, speech: null, cue: null }
    const snapshot = safeSnapshot(companion)
    const payload = companionStatePayload(companion, {
      seq: feed.seq,
      speech: feed.speech,
      cue: feed.cue,
      lastSpeech: snapshot.lastSpeech ?? null,
    })
    return json(payload)
  }

  async function handleCompanionPost(request) {
    const op = new URL(request.url).searchParams.get('op') || ''
    if (!companion) return companionUnavailable()
    if (!companionOriginOk(request)) return json({ ok: false, reason: 'cross-origin' }, 403)
    const parsed = await readJsonBody(request, COMPANION_JSON_MAX_BODY)
    if (!parsed.ok) return json({ ok: false, reason: parsed.reason }, 400)
    const body = parsed.body
    if (op === 'companion-mute') {
      const result = companionMute(companion, body)
      if (!result.ok) return json(result, result.reason === 'companion-unavailable' ? 503 : 400)
      return json({ ok: true, mutedUntil: result.mutedUntil })
    }
    if (op === 'companion-scene') {
      const result = companionSetScene(companion, body)
      if (!result.ok) return json(result, result.reason === 'companion-unavailable' ? 503 : 400)
      return json({ ok: true, changed: result.changed, current: result.current })
    }
    if (op === 'companion-toggle') {
      const result = companionToggle(companion, body)
      if (!result.ok) return json(result, result.reason === 'companion-unavailable' ? 503 : 400)
      return json({ ok: true, enabled: result.enabled })
    }
    if (op === 'companion-input') {
      // Web typing is a producer for the same DND key the shell feeds from
      // Win32 input idle. The policy expires it by TTL, so a missed "stopped
      // typing" event cannot silence the companion forever.
      const typing = body.typing !== false
      try {
        if (typeof companion.setDnd === 'function') companion.setDnd({ inputActive: typing }, 'web')
        else return json({ ok: false, reason: 'companion-unavailable' }, 503)
      } catch (error) {
        return json({ ok: false, reason: 'dnd-failed', error: String(error?.message || error) }, 500)
      }
      return json({ ok: true, typing })
    }
    return json({ ok: false, reason: 'unknown-op' }, 404)
  }

  /**
   * `GET ?op=companion-settings` —— 设置页一次拿齐：写进磁盘的设置、当前真正
   * 生效的值、说话间隔闸门读数，以及可选模型目录。
   */
  async function handleCompanionSettingsGet() {
    if (!companionSettings) return json({ ok: false, reason: 'settings-unavailable' }, 503)
    const catalog = await companionSettings.catalog()
    const snapshot = safeSnapshot(companion)
    const policy = snapshot.policy && typeof snapshot.policy === 'object' ? snapshot.policy : {}
    const route = snapshot.voice && snapshot.voice.route && typeof snapshot.voice.route === 'object'
      ? snapshot.voice.route
      : null
    return json({
      ok: true,
      settings: companionSettings.get(),
      effective: {
        minGapSec: Number.isFinite(policy.minGapSec) ? policy.minGapSec : 0,
        passion: PASSION_IDS.includes(policy.passion) ? policy.passion : 'normal',
        model: route && route.provider && route.model
          ? { provider: String(route.provider), model: String(route.model), reasoningEffort: route.reasoningEffort ?? null }
          : null,
      },
      gate: {
        lastSpokenAt: Number.isFinite(policy.lastSpokenAt) ? policy.lastSpokenAt : null,
        nextSpeakAt: Number.isFinite(policy.nextSpeakAt) ? policy.nextSpeakAt : 0,
        gapRemainingMs: Number.isFinite(policy.gapRemainingMs) ? policy.gapRemainingMs : 0,
        // 节拍模式（说话间隔 > 0）：到点了就必须说一句。设置页据此显示
        // 「每 N 秒一句 / 下次到点」；`due=false` 表示还在间隔里。
        cadence: policy.cadence && typeof policy.cadence === 'object'
          ? {
              enabled: policy.cadence.enabled === true,
              dueAt: Number.isFinite(policy.cadence.dueAt) ? policy.cadence.dueAt : null,
              due: policy.cadence.due === true,
            }
          : { enabled: false, dueAt: null, due: false },
        // 「上一次为什么没说」：节拍没有可用观察（cadence-no-observation）、静音、
        // 安静时段、硬 DND … 设置页据此解释「到点了却没出声」。
        lastSilent: snapshot.lastSilent && typeof snapshot.lastSilent === 'object'
          ? {
              reason: typeof snapshot.lastSilent.reason === 'string' ? snapshot.lastSilent.reason : '',
              at: Number.isFinite(snapshot.lastSilent.at) ? snapshot.lastSilent.at : null,
            }
          : null,
      },
      catalog: catalog.catalog || null,
      catalogUnavailable: catalog.catalogUnavailable === true,
      catalogReason: catalog.reason || null,
    })
  }

  /**
   * `POST ?op=companion-settings` —— 写设置并立刻生效（说话间隔 / 热情程度 /
   * 模型）。`model: null` 表示改回跟随宿主配置。
   */
  async function handleCompanionSettingsPost(request) {
    if (!companionSettings) return json({ ok: false, reason: 'settings-unavailable' }, 503)
    if (!companionOriginOk(request)) return json({ ok: false, reason: 'cross-origin' }, 403)
    const parsed = await readJsonBody(request, COMPANION_JSON_MAX_BODY)
    if (!parsed.ok) return json({ ok: false, reason: parsed.reason }, 400)
    const body = parsed.body
    if (body.minGapSec !== undefined) {
      const seconds = Number(body.minGapSec)
      if (!Number.isFinite(seconds) || seconds < 0 || seconds > MIN_GAP_MAX_SEC) {
        return json({ ok: false, reason: 'bad-seconds' }, 400)
      }
    }
    if (body.passion !== undefined && body.passion !== null && !PASSION_IDS.includes(body.passion)) {
      return json({ ok: false, reason: 'bad-passion' }, 400)
    }
    if (body.model !== undefined && body.model !== null) {
      const provider = typeof body.model?.provider === 'string' ? body.model.provider.trim() : ''
      const model = typeof body.model?.model === 'string' ? body.model.model.trim() : ''
      if (!provider || !model) return json({ ok: false, reason: 'bad-model' }, 400)
    }
    const result = await companionSettings.patch({
      ...(body.minGapSec === undefined ? {} : { minGapSec: Number(body.minGapSec) }),
      ...(body.passion === undefined ? {} : { passion: body.passion }),
      ...(body.model === undefined ? {} : { model: body.model }),
    })
    return json(result, result.ok === false ? 400 : 200)
  }

  /**
   * R10 M1 (§5): `POST ?op=companion-say` — same-origin, no credential (the Web
   * page itself is already authenticated by DSH). Bypasses the companion
   * runtime's budget/DND/quiet gates on purpose: it is a stage test.
   */
  async function handleCompanionSayPost(request) {
    if (!companionOriginOk(request)) return json({ ok: false, reason: 'cross-origin' }, 403)
    const parsed = await readJsonBody(request, COMPANION_JSON_MAX_BODY)
    if (!parsed.ok) return json({ ok: false, reason: parsed.reason }, 400)
    const result = say(parsed.body)
    if (!result.ok) return json({ ok: false, reason: result.reason }, result.status || 400)
    return json({ ok: true, id: result.id, at: result.at, ...(result.deduped ? { deduped: true } : {}) })
  }

  /**
   * Owner-only observation probe (`POST ?op=companion-observe`).
   *
   * Feeds one manual observation through the real companion path, so the
   * dialogue engine (ledger + voice card + beats) can be verified end-to-end
   * without waiting for a screen sample. Same-origin only, like `companion-say`;
   * it is a probe, not a product surface.
   */
  async function handleCompanionObservePost(request) {
    if (!companion) return json({ ok: false, reason: 'companion-unavailable' }, 503)
    if (!companionOriginOk(request)) return json({ ok: false, reason: 'cross-origin' }, 403)
    const parsed = await readJsonBody(request, COMPANION_JSON_MAX_BODY)
    if (!parsed.ok) return json({ ok: false, reason: parsed.reason }, 400)
    const body = parsed.body
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return json({ ok: false, reason: 'invalid-body' }, 400)
    }
    try {
      const result = typeof companion.submit === 'function'
        ? companion.submit({ ...body, source: 'manual' })
        : null
      if (!result) return json({ ok: false, reason: 'submit-unavailable' }, 503)
      return json({
        ok: true,
        accepted: result.accepted === true,
        reason: result.reason || null,
        observationId: result.observationId || null,
        sceneChanged: result.sceneChanged === true,
      })
    } catch (error) {
      return json({ ok: false, reason: 'submit-failed', error: String(error?.message || error) }, 500)
    }
  }

  /* ---------------- R10 · owner activity (Web op) ---------------- */

  /** `POST ?op=companion-activity` — same reset as the desktop route. */
  async function handleCompanionActivityPost(request) {
    if (!companionOriginOk(request)) return json({ ok: false, reason: 'cross-origin' }, 403)
    if (!companion) return json({ ok: false, reason: 'companion-disabled' }, 503)
    const at = Date.now()
    try {
      if (typeof companion.noteUserActivity === 'function') companion.noteUserActivity({ at })
      else if (typeof companion.policy?.noteUserActivity === 'function') companion.policy.noteUserActivity({ at })
      if (typeof companion.setDnd === 'function') companion.setDnd({ subagentRunning: false }, 'host')
      else if (typeof companion.policy?.setDnd === 'function') companion.policy.setDnd({ subagentRunning: false })
    } catch (error) {
      return json({ ok: false, reason: 'activity-failed', error: String(error?.message || error) }, 500)
    }
    const snapshot = safeSnapshot(companion)
    const policy = snapshot.policy && typeof snapshot.policy === 'object' ? snapshot.policy : {}
    return json({
      ok: true,
      ignoredUntil: Number.isFinite(policy.ignoredUntil) ? policy.ignoredUntil : null,
      ignoredRemainingMs: Number.isFinite(policy.ignoredRemainingMs) ? policy.ignoredRemainingMs : 0,
      dnd: policy.dnd && typeof policy.dnd === 'object' ? policy.dnd : null,
      serverTime: Date.now(),
    })
  }

  return {
    companionStateGet: handleCompanionState,
    companionPost: handleCompanionPost,
    companionSettingsGet: handleCompanionSettingsGet,
    companionSettingsPost: handleCompanionSettingsPost,
    companionSayPost: handleCompanionSayPost,
    companionObservePost: handleCompanionObservePost,
    companionActivityPost: handleCompanionActivityPost,
  }
}
