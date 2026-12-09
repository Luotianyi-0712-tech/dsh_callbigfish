/*
 * Web surface: GET/POST `/api/live2d-fatfish`.
 *
 * This module owns only the per-boot context, the two op tables and the
 * dispatch order; every handler lives in ./ops/*. The tables are the frozen
 * contract (18 POST ops, 21 GET ops, union 35):
 *
 *   unknown POST op      -> 405 'method not allowed'
 *   unknown GET op       -> 503 {error:'modelDir not configured'} without a
 *                           modelDir, 404 'unknown op' with one
 *   GET without an op    -> model3
 */
import path from 'node:path'
import { createPlanner } from '../../planner.js'
import { json, readJsonBody } from './http.js'
import { companionOriginOk } from './auth.js'
import { desktopSettings } from './desktop-settings.js'
import { MODEL_FILE, ROUTE } from './model-assets.js'
import { createCompanionSay } from './say.js'
import { publishBus } from './bus.js'
import { createPlanOps } from './ops/plan.js'
import { createMemoryOps } from './ops/memory.js'
import { createVoiceOps } from './ops/voice.js'
import { createCompanionOps } from './ops/companion.js'
import { createSessionCallOps } from './ops/session-call.js'
import { createPairingOps } from './ops/pairing.js'
import { createScreenOps } from './ops/screen.js'
import { createHostOps } from './ops/host.js'
import { createMediaOps } from './ops/media.js'

/** The ops that only exist behind a configured modelDir (503 otherwise). */
const MEDIA_GET_OPS = new Set(['info', 'core', 'model3', 'file'])

/**
 * One per-boot closure context: optional services plus the helpers the ops
 * share. Tests build routes with `{}` deps, so every service may be null.
 */
function createRouteContext(config, deps) {
  const modelDir = typeof config.modelDir === 'string' ? path.resolve(config.modelDir) : null
  const modelFile = typeof config.modelFile === 'string' ? config.modelFile : MODEL_FILE
  const corePath = typeof config.corePath === 'string'
    ? path.resolve(config.corePath)
    : modelDir ? path.resolve(modelDir, '..', 'core', 'live2dcubismcore.min.js') : null
  const publicUrl = typeof config?.publicUrl === 'string' ? config.publicUrl : null
  return {
    config,
    deps,
    modelDir,
    modelFile,
    corePath,
    planner: deps.planner || null,
    publicUrl,
    presenceFile: desktopSettings(config).presenceFile,
    memory: deps.memory || null,
    voice: deps.voice || null,
    companion: deps.companion || null,
    companionFeed: deps.companionFeed || null,
    session: deps.session || null,
    call: deps.call || null,
    extension: deps.extension || null,
    device: deps.device || null,
    screen: deps.screen || null,
    companionSettings: deps.settings || null,
    // R10 M1: the owner's deterministic line shares the desktop bridge's bus.
    say: createCompanionSay({ bus: deps.bus || null }),
    // `op=presence`: the heartbeat instance may be attached after the routes
    // are built, so the dep is a getter when the host has one.
    presenceOf: typeof deps.presence === 'function' ? deps.presence : () => deps.presence || null,
    json,
    readJsonBody,
    publishBus,
    // Same-origin gate for companion POSTs (`Origin` absent = non-browser).
    companionOriginOk: request => companionOriginOk(request, publicUrl),
  }
}

export function createModelRoute(config = {}, deps = {}) {
  const ctx = createRouteContext(config, deps)
  const { modelDir, corePath } = ctx

  const handlers = {
    ...createPlanOps(ctx),
    ...createMemoryOps(ctx),
    ...createVoiceOps(ctx),
    ...createCompanionOps(ctx),
    ...createSessionCallOps(ctx),
    ...createPairingOps(ctx),
    ...createScreenOps(ctx),
    ...createHostOps(ctx),
    ...createMediaOps(ctx),
  }

  const POST_OPS = Object.freeze({
    'plan': handlers.planPost,
    'memory': handlers.memoryPost,
    'voice': handlers.voicePost,
    'companion-mute': handlers.companionPost,
    'companion-scene': handlers.companionPost,
    'companion-toggle': handlers.companionPost,
    'companion-input': handlers.companionPost,
    'companion-settings': handlers.companionSettingsPost,
    // The deterministic stage probe works with or without the companion
    // runtime (it only needs the cue bus).
    'companion-say': handlers.companionSayPost,
    'companion-observe': handlers.companionObservePost,
    'session-bind': handlers.sessionBindPost,
    'session-select': handlers.sessionSelectPost,
    'call': handlers.callPost,
    'pair-approve': handlers.pairApprovePost,
    'device-revoke': handlers.deviceRevokePost,
    'screen-toggle': handlers.screenTogglePost,
    'companion-activity': handlers.companionActivityPost,
    'screen-ocr': handlers.screenOcrPost,
  })

  const GET_OPS = Object.freeze({
    'companion-state': handlers.companionStateGet,
    'companion-settings': handlers.companionSettingsGet,
    'presence': handlers.presenceGet,
    'session': handlers.sessionGet,
    'session-candidates': handlers.sessionCandidatesGet,
    'session-status': handlers.sessionStatusGet,
    'call': handlers.callGet,
    'call-records': handlers.callRecordsGet,
    'ext-token': handlers.extTokenGet,
    'pair-pending': handlers.pairPendingGet,
    'screen-state': handlers.screenStateGet,
    'memory': handlers.memoryGet,
    'memory-brief': handlers.memoryGet,
    'voice': handlers.voiceGet,
    'voice-manifest': handlers.voiceGet,
    'voice-info': handlers.voiceGet,
    'settings': handlers.settingsGet,
    'info': handlers.infoGet,
    'core': handlers.coreGet,
    'model3': handlers.model3Get,
    'file': handlers.fileGet,
  })

  async function handle(request) {
    const url = new URL(request.url)
    if (request.method === 'POST') {
      const op = url.searchParams.get('op') || ''
      const handler = POST_OPS[op]
      if (handler) return handler(request)
      return new Response('method not allowed', { status: 405 })
    }
    if (request.method !== 'GET') return new Response('method not allowed', { status: 405 })
    const op = url.searchParams.get('op') || 'model3'
    const handler = GET_OPS[op]
    if (handler) {
      // The model ops run only after the modelDir gate, and a filesystem error
      // answers 500 JSON instead of rejecting the request.
      if (MEDIA_GET_OPS.has(op)) {
        if (!modelDir) return Response.json({ error: 'modelDir not configured' }, { status: 503 })
        try {
          return await handler(request, url)
        } catch (error) {
          return Response.json({ error: String(error?.message || error) }, { status: 500 })
        }
      }
      return handler(request, url)
    }
    if (!modelDir) return Response.json({ error: 'modelDir not configured' }, { status: 503 })
    return new Response('unknown op', { status: 404 })
  }

  return { route: ROUTE, handle, modelDir, corePath }
}

export function registerModelRoute(ctx, config, services = {}, extra = {}) {
  // N4B: build the Host director once per plugin apply. A host without an LLM
  // service keeps `planner: null`; GET is unaffected and POST answers 503.
  // N4.2/N5/N6: memory, voice and screen OCR are optional services; the route
  // answers 503 for the op instead of failing plugin boot when absent.
  // P2: `extra.companion` + `extra.companionFeed` add the `companion-*` ops.
  const deps = {
    planner: null,
    memory: services.memory || null,
    voice: services.voice || null,
    screenOcr: services.screenOcr || null,
    createOcr: typeof services.createOcr === 'function' ? services.createOcr : undefined,
    companion: extra.companion || services.companion || null,
    companionFeed: extra.companionFeed || services.companionFeed || null,
    // R10 M1: `op=companion-say` publishes onto the shared cue bus;
    // `op=presence` reads the (possibly later-attached) heartbeat instance.
    bus: extra.bus || services.bus || null,
    presence: extra.presence || services.presence || null,
    // R10 P2: the same bound-session/call services the desktop routes use.
    session: extra.session || services.session || null,
    call: extra.call || services.call || null,
    extension: extra.extension || services.extension || null,
    device: extra.device || services.device || null,
    screen: extra.screen || services.screen || null,
    // 陪伴设置（说话间隔 / 热情程度 / 自选模型）：`op=companion-settings` 用。
    settings: extra.settings || services.settings || null,
  }
  try {
    if (ctx && ctx.llm && typeof ctx.llm.stream === 'function') {
      deps.planner = createPlanner({ ctx, config })
    }
  } catch {
    deps.planner = null
  }
  const built = createModelRoute(config, deps)
  built.deps = deps
  // Unit tests use a bare mock context; a real Host always provides inject.
  if (typeof ctx.inject !== 'function') return built
  ctx.inject(['connection'], scoped => {
    scoped.effect(
      () => scoped.connection.fetch.register({
        path: built.route,
        methods: ['GET', 'POST'],
        requestBody: 'buffered',
        fetch: built.handle,
      }),
      'live2d fatfish model route',
    )
  })
  return built
}
