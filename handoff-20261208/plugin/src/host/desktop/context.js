/*
 * Per-boot desktop context: config normalisation, bind token/auth, stream
 * counters and the /info + /status payload builders. Kept out of the route
 * table so each file has one job.
 */
import { statSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createDesktopAuth } from '../../../bridge/desktop-auth.js'
import { PRESENCE_HEARTBEAT_MS, readPresenceFile } from '../../../bridge/presence.js'
import { perfFromConfig } from '../../perf.js'
import { sendJson } from '../http.js'
import { ensureDesktopGrantFile, resolveDesktopBindToken } from '../auth.js'
import { desktopSettings } from '../desktop-settings.js'
import {
  DESKTOP_PATHS, DESKTOP_PROTOCOL, DESKTOP_STAGE_VERSION, STAGE_BUNDLE_FILE, STAGE_HTML_FILE,
} from '../desktop-paths.js'
import { createCompanionSay } from '../say.js'
import { desktopModelUrl } from '../model-assets.js'

export function createDesktopContext(config = {}, bridge = null, deps = {}) {
  const logger = deps.logger || null
  const settings = desktopSettings(config)
  // P2 companion surface (§12). Optional: without it the companion routes
  // answer `companion-disabled` and the W2 surface is unchanged.
  const companion = deps.companion || null
  const companionFeed = deps.companionFeed || null
  // R10 P2: bound-session + call services. Optional: without them the P2 routes
  // answer 503 `session-unavailable` / `call-unavailable` instead of failing boot.
  const sessionService = deps.session || null
  const callService = deps.call || null
  // R10 P3-A: extension token + latest video fact.
  const extensionService = deps.extension || null
  // R10 M5: pairing + per-device tokens (the bind token stays valid).
  const deviceService = deps.device || null
  // R10: screen-observation toggle (persistent, independent of the companion).
  const screenState = deps.screen || null
  // routes.js used to live at the plugin root: plugin/lib is three levels up
  // from src/host/desktop.
  const here = deps.libDir || path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'lib')
  const stageHtmlPath = path.join(here, STAGE_HTML_FILE)
  const stageBundlePath = path.join(here, STAGE_BUNDLE_FILE)
  // A disabled surface must not touch the filesystem at all (rollback is
  // `desktop.enabled=false`, not a cleanup job), so the token is resolved only
  // when the routes can actually answer.
  const resolved = settings.enabled
    ? resolveDesktopBindToken(settings, logger)
    : { token: null, source: 'disabled', file: null }
  const auth = deps.auth || createDesktopAuth({
    token: resolved.token,
    cookieTtlMs: settings.cookieTtlMs,
    // M5: a paired device's token authenticates exactly like bindToken.
    getTokens: () => (deviceService && typeof deviceService.tokens === 'function' ? deviceService.tokens() : []),
  })
  const bus = bridge && bridge.bus ? bridge.bus : null
  // §5: one dedupe window per surface (the Web op has its own instance).
  const say = createCompanionSay({ bus })
  // §1: `grantFile` is the token *path* the shell binds with; never the token.
  const grantFile = resolved.file || (settings.enabled
    ? ensureDesktopGrantFile(settings, resolved, logger)
    : null)
  // AC6: the desktop page holds one SSE stream; the Web overlay polls this
  // counter to know it should yield. Counted on stream open/close only.
  const stream = { clients: 0, lastStreamAt: null }
  const modelRoot = settings.modelDir ? path.resolve(settings.modelDir) : null
  const corePath = settings.corePath
    ? path.resolve(settings.corePath)
    : modelRoot ? path.resolve(modelRoot, '..', 'core', 'live2dcubismcore.min.js') : null

  /**
   * §1 diagnostics: the *real* heartbeat outcome, not the config. A host whose
   * presence cannot start must be diagnosable from `/info` alone (`running`,
   * `error`, `errorLog`) without restarting it (Lead R10 ask).
   */
  function presencePayload() {
    const presence = bridge && bridge.presence ? bridge.presence : null
    const diagnostics = presence && typeof presence.diagnostics === 'function'
      ? presence.diagnostics()
      : null
    const file = readPresenceFile(settings.presenceFile)
    const value = file.value || {}
    const heartbeatMs = diagnostics?.heartbeatMs || (Number.isFinite(value.heartbeatMs)
      ? value.heartbeatMs
      : PRESENCE_HEARTBEAT_MS)
    return {
      file: settings.presenceFile,
      running: Boolean(presence && presence.running),
      heartbeatMs,
      writes: diagnostics?.writes ?? 0,
      failures: diagnostics?.failures ?? 0,
      retries: diagnostics?.retries ?? 0,
      // Deferred first write: `running` can be true while the file is still
      // waiting for the listener origin (so the shell never sees baseUrl:null).
      deferred: Boolean(diagnostics?.deferred),
      originReady: Boolean(diagnostics?.originReady),
      startedAt: diagnostics?.startedAt ?? null,
      lastWriteAt: diagnostics?.lastWriteAt ?? null,
      updatedAt: diagnostics?.lastWriteAt
        ?? (Number.isFinite(value.updatedAt) ? value.updatedAt : null),
      error: diagnostics?.lastError ?? null,
      errorLog: diagnostics?.errorLog ?? null,
      grantFile,
      pid: process.pid,
      // A second, filesystem-level truth: is the file there and fresh right now?
      onDisk: {
        exists: file.exists,
        ok: file.ok,
        ageMs: file.ageMs,
        error: file.error,
      },
    }
  }

  function infoPayload() {
    return {
      ok: true,
      protocol: DESKTOP_PROTOCOL,
      hostId: settings.hostId,
      label: settings.label,
      identity: settings.identity,
      surface: 'desktop',
      hostname: os.hostname(),
      pid: process.pid,
      publicUrl: settings.publicUrl,
      enabled: settings.enabled,
      model: {
        file: settings.modelFile,
        url: desktopModelUrl(settings.modelFile),
        configured: Boolean(modelRoot),
      },
      presence: presencePayload(),
      auth: { cookie: true, bearer: auth.enabled },
      bus: Boolean(bus && typeof bus.subscribe === 'function'),
      // W2 build generation: the shell asserts protocol===1 and may gate on
      // stageVersion; `/info` is the only version probe the shell runs.
      stageVersion: DESKTOP_STAGE_VERSION,
      stage: {
        version: DESKTOP_STAGE_VERSION,
        protocol: DESKTOP_PROTOCOL,
        url: DESKTOP_PATHS.stage,
      },
      // P2: the desktop stage reads its fps tiers from here (one source of
      // truth shared with the host/web bundle).
      perf: perfFromConfig(config),
      // H6: the canvas resolution cap lives in host config (`stage.maxRenderDpr`),
      // so a 200 %/300 % display can be tuned without a rebuild.
      maxRenderDpr: settings.maxRenderDpr,
      // W3 closure: the newest interaction the host actually consumed. Proof
      // that a desktop tap did not disappear into a dead loop.
      lastInteractionAt: interactionLastAt(),
      interactionCount: interactionCount(),
      // P2: the shell only starts capturing when the host says a companion
      // capture client exists (otherwise frames have nowhere to go).
      companion: Boolean(companion),
      // R10 P2: bound-session + call availability (the panel gates on these).
      session: {
        available: Boolean(sessionService),
        bound: Boolean(sessionService?.binding?.sessionId),
        discover: settings.sessionDiscover === true,
        // Bounded-call evidence: a timed-out controller is visible without a restart.
        diagnostics: sessionService && typeof sessionService.diagnostics === 'function'
          ? sessionService.diagnostics()
          : null,
      },
      call: { available: Boolean(callService), state: callService ? callService.phase : 'unavailable' },
      // M5: counts only — device names/tokens never appear in /info.
      pairing: deviceService && typeof deviceService.snapshot === 'function'
        ? deviceService.snapshot()
        : null,
      // P3-A availability only: the token itself never appears in /info.
      extension: {
        available: Boolean(extensionService),
        tokenFile: extensionService ? extensionService.tokenFile : null,
        extIdHint: extensionService ? extensionService.extIdHint : null,
      },
      build: {
        html: fileExists(stageHtmlPath),
        bundle: fileExists(stageBundlePath),
      },
      serverTime: Date.now(),
    }
  }

  function interactionLastAt() {
    try {
      const last = bridge?.interactions?.last?.()
      return last && Number.isFinite(last.at) ? last.at : null
    } catch {
      return null
    }
  }

  function interactionCount() {
    try {
      const value = bridge?.interactions
      return value && Number.isFinite(value.count) ? value.count : 0
    } catch {
      return 0
    }
  }

  function fileExists(file) {
    try {
      return statSync(file).isFile()
    } catch {
      return false
    }
  }

  /** AC6: no-auth liveness probe for the Web overlay handover poll. */
  function statusPayload() {
    return {
      ok: true,
      connected: stream.clients > 0,
      clients: stream.clients,
      hostId: settings.hostId,
      stageVersion: DESKTOP_STAGE_VERSION,
      protocol: DESKTOP_PROTOCOL,
      lastStreamAt: stream.lastStreamAt,
      serverTime: Date.now(),
    }
  }

  function guard(handler) {
    return async (req, res) => {
      if (!settings.enabled) {
        return sendJson(req, res, 404, {
          error: 'desktop disabled',
          reason: 'desktop.enabled-false',
          hint: 'set desktop.enabled: true to serve /desktop/live2d/*',
        })
      }
      try {
        await handler(req, res)
      } catch (error) {
        logger?.warn?.(`live2d-fatfish: desktop route failed (${String(error?.message || error)})`)
        if (res.headersSent) {
          try { res.end() } catch {}
          return
        }
        sendJson(req, res, 500, { error: 'desktop route failed', reason: String(error?.message || error) })
      }
    }
  }

  /**
   * The desktop capture path is only "available" while a desktop page holds the
   * SSE stream — `screen-loop` then samples; with no shell the Web-only mode
   * never asks for frames it cannot get (§7/§15).
   */
  function syncCaptureAvailability() {
    if (!companion || !companion.capture) return
    try {
      const capture = companion.capture
      if (typeof capture.setAvailable === 'function') capture.setAvailable(stream.clients > 0)
    } catch {
      /* capture is best-effort; a broken one must not break the stream */
    }
  }

  const ctx = {
    config,
    settings,
    auth,
    bus,
    say,
    logger,
    companion,
    companionFeed,
    session: sessionService,
    call: callService,
    extension: extensionService,
    device: deviceService,
    screen: screenState,
    stream,
    syncCaptureAvailability,
    modelRoot,
    corePath,
    grantFile,
    stageHtmlPath,
    stageBundlePath,
    paths: DESKTOP_PATHS,
    infoPayload,
    statusPayload,
  }

  return {
    ctx,
    settings,
    auth,
    paths: DESKTOP_PATHS,
    tokenSource: resolved.source,
    modelRoot,
    corePath,
    stream,
    info: infoPayload,
    status: statusPayload,
    guard,
  }
}
