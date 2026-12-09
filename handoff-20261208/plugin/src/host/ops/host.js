/*
 * Host diagnostics and token ops: presence heartbeat, the settings summary and
 * the extension token row. Only the token op returns a credential, and it is
 * same-origin gated by DSH itself.
 */
import { json } from '../http.js'
import { MEMORY_VERSION } from '../../../memory/store.js'
import { PRESENCE_HEARTBEAT_MS, readPresenceFile } from '../../../bridge/presence.js'

export function createHostOps(ctx) {
  const {
    memory, voice, modelDir, extension: extensionService,
    presenceOf, presenceFile, deps,
  } = ctx


  /**
   * R10 M1 (§1) read-only heartbeat diagnostics. No credential is required (it
   * exposes no secret, only the presence path/pid/timestamps), so the owner can
   * check a running host without restarting it.
   */
  function handlePresenceGet() {
    const presence = presenceOf()
    const diagnostics = presence && typeof presence.diagnostics === 'function'
      ? presence.diagnostics()
      : {
        path: presence?.path ?? null,
        running: Boolean(presence?.running),
        heartbeatMs: PRESENCE_HEARTBEAT_MS,
      }
    const file = readPresenceFile(diagnostics.path || presenceFile)
    const value = file.value || {}
    const heartbeatMs = Number.isFinite(value.heartbeatMs) ? value.heartbeatMs : diagnostics.heartbeatMs
    const staleAfterMs = Math.min(10_000, Math.max(1, heartbeatMs || PRESENCE_HEARTBEAT_MS) * 3)
    return json({
      ok: true,
      // Same field names as `/info.presence`, so one diagnosis reads both.
      presence: {
        file: diagnostics.path || presenceFile,
        running: Boolean(diagnostics.running ?? presence?.running),
        heartbeatMs: diagnostics.heartbeatMs ?? PRESENCE_HEARTBEAT_MS,
        writes: diagnostics.writes ?? 0,
        failures: diagnostics.failures ?? 0,
        retries: diagnostics.retries ?? 0,
        deferred: Boolean(diagnostics.deferred),
        originReady: Boolean(diagnostics.originReady),
        startedAt: diagnostics.startedAt ?? null,
        lastWriteAt: diagnostics.lastWriteAt ?? null,
        updatedAt: diagnostics.lastWriteAt ?? (Number.isFinite(value.updatedAt) ? value.updatedAt : null),
        error: diagnostics.lastError ?? null,
        errorLog: diagnostics.errorLog ?? null,
        pid: diagnostics.pid ?? process.pid,
      },
      file: {
        path: file.path || presenceFile,
        exists: file.exists,
        ok: file.ok,
        error: file.error,
        ageMs: file.ageMs,
        mtimeMs: file.mtimeMs,
        size: file.size,
        staleAfterMs,
        stale: file.exists ? !(file.ageMs != null && file.ageMs <= staleAfterMs) : null,
        // Only the non-secret fields are echoed; the token never enters this
        // payload (presence only carries `grantFile`, a path).
        hostId: typeof value.hostId === 'string' ? value.hostId : null,
        baseUrl: typeof value.baseUrl === 'string' ? value.baseUrl : null,
        port: Number.isFinite(value.port) ? value.port : null,
        grantFile: typeof value.grantFile === 'string' ? value.grantFile : null,
        pid: Number.isFinite(value.pid) ? value.pid : null,
        updatedAt: Number.isFinite(value.updatedAt) ? value.updatedAt : null,
        heartbeatMs: Number.isFinite(value.heartbeatMs) ? value.heartbeatMs : null,
      },
      serverTime: Date.now(),
    })
  }

  /* ---------------- R10 P3-A · extension token (settings copy) ---------------- */

  /**
   * Same-origin only: the DSH page (and only it) may read the extension token so
   * the settings row can copy it into the extension's popup. No CORS headers, and
   * the token is never logged.
   */
  function handleExtTokenGet() {
    if (!extensionService) return json({ ok: false, reason: 'extension-unavailable' }, 503)
    return json({
      ok: true,
      token: extensionService.token,
      extIdHint: extensionService.extIdHint || null,
      tokenFile: extensionService.tokenFile || null,
    })
  }

  /* ---------------- settings ---------------- */

  function handleSettingsGet() {
    const snapshot = memory ? memory.snapshot() : null
    return json({
      ok: true,
      memory: snapshot
        ? { version: MEMORY_VERSION, enabled: snapshot.settings.enabled, retentionDays: snapshot.settings.retentionDays, counts: snapshot.counts, mood: snapshot.mood }
        : { available: false },
      voice: voice ? { available: true, dir: Boolean(voice.dir), provider: voice.provider } : { available: false },
      screen: { ocr: Boolean(deps.screenOcr || deps.createOcr) },
      model: { configured: Boolean(modelDir) },
    })
  }

  return {
    presenceGet: handlePresenceGet,
    extTokenGet: handleExtTokenGet,
    settingsGet: handleSettingsGet,
  }
}
