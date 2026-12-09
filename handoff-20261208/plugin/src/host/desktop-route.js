/*
 * Desktop surface `/desktop/live2d/*`.
 *
 * The shell has no DSH session: it binds one long-lived token once and then
 * rides its own HttpOnly cookie. This module owns the frozen 30-entry route
 * table (29 exact + one `model` prefix, order = match priority); the context
 * and the handlers live beside it in ./desktop/*.
 */
import { companionStatePayload } from './payloads.js'
import { createDesktopContext } from './desktop/context.js'
import { createStageHandlers } from './desktop/stage.js'
import { createAssetHandlers } from './desktop/assets.js'
import { createStreamHandlers } from './desktop/stream.js'
import { createAuthHandlers } from './desktop/auth-route.js'
import { createPanelHandlers } from './desktop/panel.js'
import { createCompanionHandlers } from './desktop/companion.js'
import { createVideoHandlers } from './desktop/video.js'
import { createPairingHandlers } from './desktop/pairing.js'
import { createSessionCallHandlers } from './desktop/session-call.js'

export function createDesktopRoutes(config = {}, bridge = null, deps = {}) {
  const host = createDesktopContext(config, bridge, deps)
  const ctx = host.ctx
  const DESKTOP_PATHS = host.paths
  const guard = host.guard

  const handlers = {
    ...createStageHandlers(ctx),
    ...createAssetHandlers(ctx),
    ...createStreamHandlers(ctx),
    ...createAuthHandlers(ctx),
    ...createPanelHandlers(ctx),
    ...createCompanionHandlers(ctx),
    ...createVideoHandlers(ctx),
    ...createPairingHandlers(ctx),
    ...createSessionCallHandlers(ctx),
  }
  const {
    handleStage, handleApp, handleCore, handleModel, handleStream, handleAuth,
    handleInteraction, handleInfo, handleStatus, handleScreenFrame,
    handleCompanionState, handleCompanionSay, handleCompanionObserve,
    handleCompanionScreen, handleCompanionActivity, handleCompanionMute,
    handleCompanionScene, handleCompanionToggle, handleCompanionMusic,
    handleCompanionDnd, handleSession, handleSessionStatus,
    handleSessionCandidates, handleSessionBind, handleSessionSelect,
    handleCall, handleCallRecords, handleVideo, handlePairOffer, handlePairStatus,
  } = handlers

  const routes = [
    { kind: 'exact', path: DESKTOP_PATHS.stage, handler: guard(handleStage) },
    { kind: 'exact', path: DESKTOP_PATHS.app, handler: guard(handleApp) },
    { kind: 'exact', path: DESKTOP_PATHS.core, handler: guard(handleCore) },
    { kind: 'prefix', path: DESKTOP_PATHS.model, handler: guard((req, res) => handleModel(req, res, new URL(req.url || '/', 'http://x').pathname)) },
    { kind: 'exact', path: DESKTOP_PATHS.stream, handler: guard(handleStream) },
    { kind: 'exact', path: DESKTOP_PATHS.auth, handler: guard(handleAuth) },
    { kind: 'exact', path: DESKTOP_PATHS.interaction, handler: guard(handleInteraction) },
    { kind: 'exact', path: DESKTOP_PATHS.info, handler: guard(handleInfo) },
    { kind: 'exact', path: DESKTOP_PATHS.status, handler: guard(handleStatus) },
    // P2 companion surface.
    { kind: 'exact', path: DESKTOP_PATHS.screenFrame, handler: guard(handleScreenFrame) },
    { kind: 'exact', path: DESKTOP_PATHS.companionState, handler: guard(handleCompanionState) },
    { kind: 'exact', path: DESKTOP_PATHS.companionSay, handler: guard(handleCompanionSay) },
    { kind: 'exact', path: DESKTOP_PATHS.companionObserve, handler: guard(handleCompanionObserve) },
    { kind: 'exact', path: DESKTOP_PATHS.companionScreen, handler: guard(handleCompanionScreen) },
    { kind: 'exact', path: DESKTOP_PATHS.companionActivity, handler: guard(handleCompanionActivity) },
    { kind: 'exact', path: DESKTOP_PATHS.companionMute, handler: guard(handleCompanionMute) },
    { kind: 'exact', path: DESKTOP_PATHS.companionScene, handler: guard(handleCompanionScene) },
    { kind: 'exact', path: DESKTOP_PATHS.companionToggle, handler: guard(handleCompanionToggle) },
    { kind: 'exact', path: DESKTOP_PATHS.companionMusic, handler: guard(handleCompanionMusic) },
    { kind: 'exact', path: DESKTOP_PATHS.companionDnd, handler: guard(handleCompanionDnd) },
    // R10 P2 · bound session + call.
    { kind: 'exact', path: DESKTOP_PATHS.session, handler: guard(handleSession) },
    // A9 · the desktop panel's session/call poll (desktop auth, no DSH cookie).
    { kind: 'exact', path: DESKTOP_PATHS.sessionStatus, handler: guard(handleSessionStatus) },
    { kind: 'exact', path: DESKTOP_PATHS.sessionCandidates, handler: guard(handleSessionCandidates) },
    { kind: 'exact', path: DESKTOP_PATHS.sessionBind, handler: guard(handleSessionBind) },
    { kind: 'exact', path: DESKTOP_PATHS.sessionSelect, handler: guard(handleSessionSelect) },
    { kind: 'exact', path: DESKTOP_PATHS.call, handler: guard(handleCall) },
    { kind: 'exact', path: DESKTOP_PATHS.callRecords, handler: guard(handleCallRecords) },
    // R10 P3-A · browser-extension video facts (preflight + POST/GET).
    { kind: 'exact', path: DESKTOP_PATHS.video, handler: guard(handleVideo) },
    // R10 M5 · pairing (no existing token required; Tauri-origin CORS only).
    { kind: 'exact', path: DESKTOP_PATHS.pairOffer, handler: guard(handlePairOffer) },
    { kind: 'exact', path: DESKTOP_PATHS.pairStatus, handler: guard(handlePairStatus) },
  ]


  ctx.syncCaptureAvailability()

  return {
    routes,
    settings: host.settings,
    auth: host.auth,
    paths: host.paths,
    tokenSource: host.tokenSource,
    modelRoot: host.modelRoot,
    corePath: host.corePath,
    info: host.info,
    status: host.status,
    companion: ctx.companion ? companionStatePayload(ctx.companion) : null,
    get streamClients() { return host.stream.clients },
    get lastStreamAt() { return host.stream.lastStreamAt },
  }
}

/**
 * Register the desktop surface on the host web server.
 *
 * `webServer.register` hands us raw node:http request/response ownership, so
 * every handler writes its own status, headers and body. Registration is one
 * cordis effect: disabling the plugin (or `desktop.enabled=false`) disposes
 * all routes together.
 */
export function registerDesktopRoutes(ctx, config = {}, bridge = null, options = {}) {
  const built = createDesktopRoutes(config, bridge, {
    logger: ctx && ctx.logger ? ctx.logger : null,
    companion: options.companion || null,
    companionFeed: options.companionFeed || null,
    // R10 P2: bound-session + call services.
    session: options.session || null,
    call: options.call || null,
    // R10 P3-A: extension ingest (token + latest video fact).
    extension: options.extension || null,
    // R10 M5: pairing + per-device tokens.
    device: options.device || null,
    // R10: screen-observation toggle persistence.
    screen: options.screen || null,
  })
  // Unit tests (and any host without a web server service) get the built
  // table back and can drive it over a temp HTTP server themselves.
  if (!ctx || typeof ctx.inject !== 'function') return built
  try {
    ctx.inject(['webServer'], scoped => {
      scoped.effect(() => {
        const disposers = []
        for (const route of built.routes) {
          disposers.push(scoped.webServer.register({
            kind: route.kind,
            path: route.path,
            handler: route.handler,
          }))
        }
        return () => {
          for (const dispose of disposers) {
            try { dispose() } catch {}
          }
        }
      }, 'live2d fatfish desktop routes')
    })
  } catch (error) {
    ctx.logger?.warn?.(`live2d-fatfish: desktop routes not registered (${String(error?.message || error)})`)
  }
  return built
}
