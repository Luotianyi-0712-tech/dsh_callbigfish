import { z } from 'zod'
import path from 'node:path'
import { createTool } from './tool.js'
import { foldPerformanceEvent } from './director.js'
import { SYSTEM_PROMPT, CALL_STATES } from './contract.js'
import {
  registerModelRoute, createCompanionFeed, desktopSettings, resolveDesktopBindToken,
  ensureDesktopGrantFile, DESKTOP_STAGE_VERSION,
} from './routes.js'
import {
  PRESENCE_DEFER_ORIGIN_MS, PRESENCE_HEARTBEAT_MS, resolvePresenceFile,
} from './bridge/presence.js'
import { createSessionService } from './bridge/session-service.js'
import { createCallService } from './bridge/call-service.js'
import { createCompanionSettingsStore } from './src/companion/settings.js'
import { createCallVoice } from './src/companion/call-voice.js'
import { createExtensionService } from './bridge/extension-service.js'
import { createDeviceService } from './bridge/device-service.js'
import { createScreenState } from './bridge/screen-state.js'
import { buildCompanionStatus, emptyCompanionStatus } from './bridge/companion-status.js'
import { createMemoryStore } from './memory/store.js'
import { createMemoryTool, MEMORY_SYSTEM_PROMPT } from './memory-tool.js'
import { createVoiceService } from './voice/service.js'
import { createScreenOcr } from './screen/ocr.js'
import { createCueBus } from './bridge/cue-bus.js'
import { createStageDirector, isCompanionSessionId } from './bridge/stage-director.js'
import { createInteractionConsumer } from './bridge/interaction-consumer.js'
import { getBridge, setBridge } from './bridge/registry.js'
import { PROTOCOL_VERSION } from './shared/protocol.js'

export const name = 'dsh-live2d-fatfish'
export const inject = ['tools', 'systemPrompt', 'sessionProjections', 'llm', 'attachments']

export { getBridge, setBridge }

const cueFields = {
  emotion: z.string(),
  intensity: z.number(),
  motion: z.string(),
  look: z.string(),
  outfit: z.string(),
}
const cueSchema = z.object({ ...cueFields, at: z.number() }).strict()
const pendingSchema = z.object({
  callId: z.string(),
  args: z.object(cueFields).strict(),
  at: z.number(),
}).strict()

export const performanceStateSchema = z.object({
  lastCue: cueSchema.nullable(),
  lastAccepted: cueSchema.nullable().optional(),
  cueCount: z.number().int().nonnegative(),
  pending: pendingSchema.nullable(),
}).strict()
export const performanceViewSchema = z.object({
  lastCue: cueSchema.nullable(),
  lastAccepted: cueSchema.nullable().optional(),
  cueCount: z.number().int().nonnegative(),
}).strict()

/**
 * R10 P2 · `live2d.companion` projection (CONTRACTS-P2P3 §P2-A).
 * The client only reads it: badge/bound/missed are decided by the host.
 */
export const companionCallSchema = z.object({
  state: z.enum(CALL_STATES),
  since: z.number().nullable(),
  durationMs: z.number().nonnegative(),
  sessionId: z.string().nullable(),
}).strict()
export const companionStatusSchema = z.object({
  bound: z.boolean(),
  sessionId: z.string().nullable(),
  call: companionCallSchema,
  badge: z.enum(['idle', 'companion', 'call']),
  missed: z.number().int().nonnegative(),
  at: z.number(),
}).strict()

function configString(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : null
}

/**
 * Host services for N4.2 (voice), N5 (screen OCR) and N6 (memory).
 * Optional by design: a bare Host or a unit-test mock context boots with just
 * the performance tool; ops that need a missing service answer 503.
 */
function createServices(ctx, config) {
  const logger = ctx.logger || null
  const services = { memory: null, voice: null, screenOcr: null }

  const memoryDir = configString(config.memoryDir)
  if (memoryDir) {
    try {
      const memory = createMemoryStore({ dir: memoryDir, autoFlush: true })
      memory.load()
      if (memory.lastLoadError) logger?.warn?.(`live2d-fatfish: memory load failed (${memory.lastLoadError})`)
      services.memory = memory
      const { tool } = createMemoryTool({ store: memory, logger })
      ctx.tools.register(tool)
      ctx.systemPrompt.section({ name: 'tool:live2d_memory', order: 111, text: MEMORY_SYSTEM_PROMPT })
      logger?.info?.(`live2d-fatfish: memory enabled at ${memoryDir}`)
    } catch (error) {
      logger?.warn?.(`live2d-fatfish: memory disabled (${String(error?.message || error)})`)
    }
  }

  const voiceConfig = config.voice && typeof config.voice === 'object' ? config.voice : {}
  const voiceDir = configString(voiceConfig.dir) || configString(config.voiceDir)
  if (voiceDir) {
    try {
      services.voice = createVoiceService({
        dir: voiceDir,
        provider: configString(voiceConfig.provider) || undefined,
        generatedDir: configString(voiceConfig.generatedDir) || undefined,
        // W5b: these five used to be reachable only through environment
        // variables (`VOICE_SAPI_HOST`…) — a config file can now say the same.
        sapiHost: configString(voiceConfig.sapiHost) || undefined,
        sapiWorkDir: configString(voiceConfig.sapiWorkDir) || undefined,
        sapiVoice: configString(voiceConfig.sapiVoice) || undefined,
        edgeVoice: configString(voiceConfig.edgeVoice) || undefined,
        // H29: one companion language for voice/SSML (explicit > $LANG > Intl).
        language: configString(voiceConfig.language) || configString(config.companion?.language) || undefined,
        logger,
      })
      logger?.info?.(`live2d-fatfish: voice assets at ${voiceDir}`)
    } catch (error) {
      logger?.warn?.(`live2d-fatfish: voice disabled (${String(error?.message || error)})`)
    }
  }

  const screenConfig = config.screen && typeof config.screen === 'object' ? config.screen : {}
  // R2-P2 retires the OCR screen chain: the new screen layer is screenshots +
  // vision, never tesseract. The old OCR route stays available only when a host
  // explicitly opts in (`screen.ocr: true` or an object with enabled:true).
  const legacyOcr = screenConfig.ocr
  if (legacyOcr === true || (legacyOcr && typeof legacyOcr === 'object' && legacyOcr.enabled === true)) {
    try {
      const ocr = screenConfig.ocr && typeof screenConfig.ocr === 'object' ? screenConfig.ocr : {}
      services.screenOcr = createScreenOcr({
        lang: ocr.lang || undefined,
        timeoutMs: Number.isFinite(ocr.timeoutMs) ? ocr.timeoutMs : undefined,
        cachePath: configString(ocr.cachePath) || undefined,
        // W5a removed the `roots` search path (H15); passing it was dead config.
        language: configString(config.companion?.language) || undefined,
        logger: typeof logger?.debug === 'function' ? (...args) => logger.debug(...args) : undefined,
      })
    } catch (error) {
      logger?.warn?.(`live2d-fatfish: screen OCR unavailable (${String(error?.message || error)})`)
    }
  }

  return services
}

/** Read `desktop.*` / `stage.surface` into the frozen bridge config shape. */
export function desktopOptions(config = {}) {
  const value = config && typeof config === 'object' ? config : {}
  const desktop = value.desktop && typeof value.desktop === 'object' && !Array.isArray(value.desktop) ? value.desktop : null
  const stage = value.stage && typeof value.stage === 'object' && !Array.isArray(value.stage) ? value.stage : {}
  return {
    enabled: Boolean(desktop) && desktop.enabled !== false,
    // W2 rollback: the Web stage stays the default surface. `desktop` only
    // turns on when the config says so explicitly (WBS §3.4 / §1).
    surface: configString(stage.surface) || configString(desktop?.surface) || 'web',
    ringSize: Number.isInteger(desktop?.ringSize) && desktop.ringSize > 0 ? desktop.ringSize : 512,
    hostId: configString(desktop?.hostId) || null,
    label: configString(desktop?.label) || null,
    identity: configString(desktop?.identity) || null,
    publicUrl: configString(desktop?.publicUrl) || null,
    bindToken: configString(desktop?.bindToken) || null,
    // R10 M1 (§1): an unconfigured host still advertises itself on the
    // platform default path; an explicit value may use `%VAR%`/`~`.
    presenceFile: resolvePresenceFile(configString(desktop?.presenceFile)),
  }
}

/**
 * Wait for the web-server listener origin, then fold it into the presence
 * heartbeat. `ctx.webServer` must never be read outside an inject scope (the
 * cordis proxy throws `cannot get property "webServer" without inject`, which
 * is exactly what made a configured presence report `running:false`), and
 * `getOrigin()` throws until the listener has bound its port.
 */
function watchServerOrigin(ctx, apply) {
  if (typeof ctx?.inject !== 'function' || typeof apply !== 'function') return
  ctx.inject(['webServer'], scoped => {
    let done = false
    let tries = 0
    const tick = () => {
      if (done) return
      tries += 1
      let origin = ''
      try { origin = scoped?.webServer?.getOrigin?.() || '' } catch { origin = '' }
      if (origin) {
        done = true
        try { apply(origin) } catch {}
        return
      }
      // Bounded: 40 × 250 ms = 10 s. A non-web host simply keeps the
      // publicUrl/portless form instead of spinning forever.
      if (tries >= 40) return
      const timer = setTimeout(tick, 250)
      if (typeof timer.unref === 'function') timer.unref()
    }
    tick()
  })
}

/** `http://127.0.0.1:3080` -> 3080 (null when the origin has no explicit port). */
function portOf(origin) {
  try {
    const parsed = new URL(origin)
    const port = Number(parsed.port)
    return Number.isInteger(port) && port > 0 ? port : null
  } catch {
    return null
  }
}

/**
 * W2 modules land after this package; import them lazily so a missing
 * presence/auth implementation never blocks the plugin from booting.
 */
function attachDesktopServices(ctx, bridge, options, config = {}) {
  const logger = ctx?.logger || null
  Promise.resolve()
    .then(async () => {
      try {
        const module = await import('./bridge/presence.js')
        if (typeof module.createPresence === 'function' && options.presenceFile) {
          const settings = desktopSettings(config)
          // The shell navigates with `#t=<grant file>`; persist the effective
          // desktop token to its 0600 state file (same value the routes use).
          let grantFile = null
          try {
            grantFile = ensureDesktopGrantFile(settings, resolveDesktopBindToken(settings, logger), logger)
          } catch (error) {
            logger?.warn?.(`live2d-fatfish: presence grant file unavailable (${String(error?.message || error)})`)
          }
          bridge.presence = module.createPresence({
            file: options.presenceFile,
            info: {
              hostId: options.hostId || settings.hostId,
              label: options.label || settings.label,
              identity: options.identity || settings.identity,
              publicUrl: options.publicUrl || settings.publicUrl || null,
              baseUrl: options.publicUrl || null,
              port: null,
              protocol: PROTOCOL_VERSION,
              stageVersion: DESKTOP_STAGE_VERSION,
              grantFile,
            },
            heartbeatMs: module.PRESENCE_HEARTBEAT_MS || PRESENCE_HEARTBEAT_MS,
            // Deferred first write: wait for `setInfo({baseUrl,port})` from the
            // web-server origin watcher. A bare/mock context has no watcher, so
            // write immediately instead of waiting 10 s for nothing.
            deferOriginMs: typeof ctx?.inject === 'function' ? PRESENCE_DEFER_ORIGIN_MS : 0,
            // §1: write failures land in `<stateDir>/presence-error.log` with
            // time/path/code — never with a token.
            errorLog: settings.stateDir ? path.join(settings.stateDir, 'presence-error.log') : null,
            logger,
          })
          const started = bridge.presence.start()
          if (started) {
            logger?.info?.(`live2d-fatfish: presence heartbeat at ${bridge.presence.path} (${bridge.presence.heartbeatMs} ms)`)
          } else {
            logger?.warn?.(`live2d-fatfish: presence NOT started (path=${options.presenceFile}); see presence-error.log`)
          }
          watchServerOrigin(ctx, origin => {
            bridge.presence?.setInfo?.({ baseUrl: options.publicUrl || origin, port: portOf(origin) })
          })
        }
      } catch (error) {
        logger?.warn?.(`live2d-fatfish: presence unavailable (${String(error?.message || error)})`)
      }
      try {
        const module = await import('./bridge/desktop-auth.js')
        if (typeof module.createDesktopAuth === 'function') {
          bridge.auth = module.createDesktopAuth({ token: options.bindToken, logger })
        }
      } catch (error) {
        logger?.debug?.(`live2d-fatfish: desktop auth unavailable (${String(error?.message || error)})`)
      }
    })
    .catch(() => {})
}

/**
 * Host-side stage bridge: cue bus + director + (later) presence/auth.
 * Disabled unless `config.desktop` exists with `enabled !== false`.
 *
 * P2 §15: the caller may pass an already-built bus (`deps.bus`) so the desktop
 * bridge and the companion runtime share exactly one cue bus. In that case the
 * bridge does not own/close it.
 */
export function createBridge(ctx, config = {}, deps = {}) {
  const options = desktopOptions(config)
  if (!options.enabled) return null
  const logger = ctx?.logger || null
  let bus = deps && deps.bus ? deps.bus : null
  const ownBus = !bus
  if (!bus) {
    try {
      bus = createCueBus({ ringSize: options.ringSize, logger })
    } catch (error) {
      logger?.warn?.(`live2d-fatfish: desktop bridge disabled (${String(error?.message || error)})`)
      return null
    }
  }
  let director
  try {
    director = createStageDirector({ bus, logger })
  } catch (error) {
    if (ownBus) bus.close()
    logger?.warn?.(`live2d-fatfish: desktop director disabled (${String(error?.message || error)})`)
    return null
  }

  // W3 closure: consume the `interaction` frames `/desktop/live2d/interaction`
  // publishes so a desktop tap is never a dead loop (WBS §3.4).
  const interactions = createInteractionConsumer({ bus, logger })
  interactions.start()

  const bridge = { bus, director, interactions, presence: null, auth: null, config: options }
  const disposers = []
  const listen = (eventName, listener) => {
    if (typeof ctx?.on !== 'function') return
    try {
      const off = ctx.on(eventName, listener, { global: true })
      if (typeof off === 'function') disposers.push(off)
    } catch (error) {
      logger?.warn?.(`live2d-fatfish: cannot observe ${eventName} (${String(error?.message || error)})`)
    }
  }
  listen('agent/assistant-stream', payload => {
    const value = payload && typeof payload === 'object' ? payload : {}
    const agent = value.agent || null
    director.onAssistantFrame({
      agentId: agent?.id,
      sessionId: agent?.session?.id,
      frame: value.frame,
      agent,
    })
  })
  listen('session/event', (session, event) => director.onSessionEvent(session, event))
  listen('tool/result', (exec, result) => director.onToolResult(exec, result))

  attachDesktopServices(ctx, bridge, options, config)

  if (typeof ctx?.effect === 'function') {
    try {
      ctx.effect(() => () => {
        for (const off of disposers) {
          try {
            off?.()
          } catch {
            /* the scope may already be gone */
          }
        }
        try {
          bridge.presence?.stop?.()
        } catch {
          /* presence is best-effort */
        }
        try {
          bridge.interactions?.stop?.()
        } catch {
          /* the consumer is best-effort */
        }
        bus.close()
      }, 'live2d desktop bridge')
    } catch {
      /* a bare mock context has no effect registry */
    }
  }
  logger?.info?.(`live2d-fatfish: desktop bridge enabled (surface=${options.surface})`)
  return bridge
}

/**
 * W2 owns the desktop routes; call them when present. A missing export (older
 * routes.js) or a half-written module must not take the plugin down.
 */
export async function registerDesktopRoutes(ctx, config = {}, bridge = getBridge(), options = {}) {
  if (!bridge) return null
  try {
    const module = await import('./routes.js')
    if (typeof module.registerDesktopRoutes !== 'function') return null
    return await module.registerDesktopRoutes(ctx, config, bridge, {
      companion: options.companion || null,
      companionFeed: options.companionFeed || null,
      // R10 P2: bound session + call services for the desktop routes.
      session: options.session || null,
      call: options.call || null,
      // R10 P3-A: extension ingest (token + latest video fact).
      extension: options.extension || null,
      // R10 M5: pairing + per-device tokens.
      device: options.device || null,
      // R10: screen-observation toggle persistence.
      screen: options.screen || null,
    })
  } catch (error) {
    ctx?.logger?.warn?.(`live2d-fatfish: desktop routes unavailable (${String(error?.message || error)})`)
    return null
  }
}

/* ==================================================================== */
/* P2 · companion runtime (§15)                                         */
/* ==================================================================== */

/**
 * `companion.*` config with the §16 defaults. Companion is on by default; each
 * layer (`session`, `screen`, `browser`) can be switched off independently.
 */
export function companionOptions(config = {}) {
  const value = config && typeof config === 'object' ? config : {}
  const raw = value.companion && typeof value.companion === 'object' && !Array.isArray(value.companion)
    ? value.companion
    : {}
  const session = raw.session && typeof raw.session === 'object' && !Array.isArray(raw.session)
    ? raw.session
    : {}
  return {
    enabled: raw.enabled !== false,
    sessionEnabled: session.enabled !== false,
    sessionId: configString(session.sessionId) || 'live2d-companion-web',
    title: configString(session.title) || '大肥鱼·陪伴',
  }
}

function companionIdOf(session) {
  if (!session || typeof session !== 'object') return null
  return typeof session.id === 'string' ? session.id : null
}

/**
 * Global session observer (§15): the companion policy needs to know whether the
 * main conversation is busy and whether the owner is around. Companion
 * sessions are filtered by id prefix — DSH's `header.origin` is only ever
 * `'subagent'`, so it cannot identify them.
 */
function attachCompanionObservers(ctx, companion) {
  const policyOf = () => companion?.policy || companion?.bridge?.policy || null
  const setDnd = patch => {
    try {
      if (typeof companion?.setDnd === 'function') companion.setDnd(patch, 'host')
      else if (typeof policyOf()?.setDnd === 'function') policyOf().setDnd(patch)
    } catch {
      /* policy is best-effort */
    }
  }
  const noteUserActivity = at => {
    try {
      if (typeof companion?.noteUserActivity === 'function') companion.noteUserActivity({ at })
      else if (typeof policyOf()?.noteUserActivity === 'function') policyOf().noteUserActivity({ at })
    } catch {
      /* policy is best-effort */
    }
  }
  /**
   * The owner's actual words, for the dialogue ledger. Only text parts; the
   * ledger never stores tool output, files or injected context.
   */
  const ownerTextOf = event => {
    const data = event?.data && typeof event.data === 'object' ? event.data : {}
    const message = data.message && typeof data.message === 'object' ? data.message : data
    const kind = typeof message?.source?.kind === 'string' ? message.source.kind : ''
    // A real owner message carries `kind:'user'`. Everything else (runtime
    // context, tool notices, approvals, observations) is not speech and must
    // never enter the dialogue ledger.
    if (kind !== 'user' && kind !== '') return ''
    const content = Array.isArray(message?.content) ? message.content : []
    const text = content
      .filter(part => part && part.type === 'text' && typeof part.text === 'string')
      .map(part => part.text)
      .join(' ')
      .replace(/\s+/g, ' ')
      .trim()
    if (text) return text.slice(0, 200)
    return typeof message?.text === 'string' ? message.text.replace(/\s+/g, ' ').trim().slice(0, 200) : ''
  }

  if (typeof ctx?.on !== 'function') return () => {}
  let off = null
  try {
    off = ctx.on('session/event', (session, event) => {
      if (!companion || !event || typeof event.type !== 'string') return
      const id = companionIdOf(session) || companionIdOf(event.session)
      if (id && isCompanionSessionId(id)) return
      const header = session?.header || event.session?.header || null
      const isSubagent = header?.origin === 'subagent'
        || (Number.isInteger(header?.delegationDepth) && header.delegationDepth > 0)
      const at = Number.isFinite(event.time) ? event.time : Date.now()
      switch (event.type) {
        case 'user/message': {
          // Owner activity clears the ignored streak and never counts as a
          // companion turn (§4). The words themselves go to the dialogue
          // ledger so her next line can actually answer them.
          if (isSubagent) return
          noteUserActivity(at)
          const text = ownerTextOf(event)
          if (text && typeof companion?.noteUserMessage === 'function') {
            try {
              companion.noteUserMessage({ text, at, sessionId: session?.id || event.session?.id || null })
            } catch {
              /* continuity is best-effort; never break the session event */
            }
          }
          return
        }
        case 'turn/start':
          setDnd(isSubagent ? { subagentRunning: true } : { mainBusy: true })
          return
        case 'turn/end':
          setDnd(isSubagent ? { subagentRunning: false } : { mainBusy: false })
          return
        case 'approval/asked':
          if (!isSubagent) setDnd({ approvalPending: true })
          return
        case 'approval/decided':
          if (!isSubagent) setDnd({ approvalPending: false })
          return
        default:
          return
      }
    }, { global: true })
  } catch (error) {
    ctx?.logger?.warn?.(`live2d-fatfish: companion session observer unavailable (${String(error?.message || error)})`)
    return () => {}
  }
  return () => {
    try {
      if (typeof off === 'function') off()
    } catch {}
  }
}

function stopCompanionRuntime(companion, feed, disposers) {
  for (const dispose of disposers.splice(0)) {
    try { dispose() } catch {}
  }
  try { companion?.stop?.() } catch {}
  try { feed?.close?.() } catch {}
}

/**
 * Boot the companion runtime without a hard dependency on `runtime.js` or the
 * A/B modules it composes. A missing/incomplete module tree degrades to
 * `companion = null` (disabled), which keeps the plugin bootable while the
 * other work packages land.
 */
async function bootCompanion(ctx, config, services, state) {
  const logger = ctx?.logger || null
  const options = state.options
  let companion = null
  if (options.enabled && typeof ctx?.inject === 'function') {
    try {
      const module = await import('./src/companion/runtime.js')
      if (typeof module.createCompanionRuntime === 'function') {
        companion = module.createCompanionRuntime({ ctx, bus: state.bus, config })
      } else {
        logger?.warn?.('live2d-fatfish: companion runtime exports no createCompanionRuntime; companion disabled')
      }
    } catch (error) {
      logger?.warn?.(`live2d-fatfish: companion runtime unavailable (${String(error?.message || error)}); companion disabled`)
    }
  }
  state.companion = companion || null
  // Apply the persisted "让 DSH 看屏幕" choice to the freshly booted runtime.
  try { state.screenState?.syncCompanion?.() } catch {}

  let feed = null
  if (state.companion && state.bus) {
    try {
      feed = createCompanionFeed({ bus: state.bus })
    } catch (error) {
      logger?.warn?.(`live2d-fatfish: companion feed unavailable (${String(error?.message || error)})`)
    }
  }
  state.feed = feed

  // A companion-only bus that ended up unused is closed here; the desktop
  // bridge owns (and closes) its own bus.
  if (!state.companion && state.ownedBus) {
    try { state.bus?.close?.() } catch {}
    state.bus = null
    state.ownedBus = false
  }

  // R10 P2 · bound-session + call services (one pair per plugin apply).
  const desktop = desktopSettings(config)
  const controllerRef = { controller: null }
  try {
    if (typeof ctx?.inject === 'function') {
      ctx.inject(['sessionController'], scoped => {
        controllerRef.controller = scoped?.sessionController || null
      })
    }
  } catch (error) {
    logger?.warn?.(`live2d-fatfish: sessionController not injectable (${String(error?.message || error)})`)
  }
  const sessionService = state.sessionService || createSessionService({
    getController: () => controllerRef.controller,
    stateDir: desktop.stateDir,
    hostId: desktop.hostId,
    // Default off: a blocking list() must never run on a Windows host unless
    // `desktop.session.discover: true` explicitly asks for it.
    discover: desktop.sessionDiscover === true,
    logger,
  })
  const callService = state.callService || createCallService({
    bus: state.bus,
    stateDir: desktop.stateDir,
    sessionService,
    resolveSession: id => sessionService.resolveSession(id),
    logger,
  })
  const extensionService = state.extensionService || createExtensionService({
    stateDir: desktop.stateDir,
    extIdHint: desktop.extId,
    logger,
  })
  const deviceService = state.deviceService || createDeviceService({
    stateDir: desktop.stateDir,
    hostId: desktop.hostId,
    label: desktop.label,
    logger,
  })
  const screenState = state.screenState || createScreenState({
    stateDir: desktop.stateDir,
    getCompanion: () => state.companion,
    logger,
  })
  state.screenState = screenState

  // 陪伴设置（说话间隔 / 热情程度 / 自选模型）：磁盘是唯一真相，启动即生效。
  const settingsStore = createCompanionSettingsStore({ stateDir: desktop.stateDir, logger })
  const applyCompanionSettings = async (patch = {}) => {
    const next = settingsStore.patch(patch)
    const applied = state.companion?.applySettings?.(next) || {}
    // 她的会话 Agent 也跟着换模型（human 模式下说话走 voice 路由，这里只是让
    // 会话里的转录与实际一致）。失败不影响设置本身。
    if (next.model) {
      try {
        await sessionService.select({
          sessionId: state.companion?.sessionId || null,
          provider: next.model.provider,
          model: next.model.model,
          reasoningEffort: next.model.reasoningEffort,
        })
      } catch (error) {
        logger?.warn?.(`live2d-fatfish: companion session model not switched (${String(error?.message || error)})`)
      }
    }
    return { ok: true, settings: next, applied }
  }
  try { state.companion?.applySettings?.(settingsStore.get()) } catch {}
  const companionSettings = {
    get: () => settingsStore.get(),
    patch: applyCompanionSettings,
    catalog: () => sessionService.catalog(),
  }
  state.sessionService = sessionService
  state.callService = callService
  // Companion voice needs the call state for its register (watch ↔ call) and
  // its digest ("上次通话"). A missing runtime simply ignores this.
  try {
    state.companion?.setCallProvider?.(() => callService.snapshot?.() || null)
  } catch {
    /* best effort */
  }
  if (state.companion && state.bus && typeof state.bus.subscribe === 'function') {
    try {
      state.disposers = state.disposers || []
      state.disposers.push(state.bus.subscribe(frame => {
        if (!frame || frame.type !== 'call') return
        const call = frame.data && typeof frame.data.call === 'object' ? frame.data.call : null
        if (!call) return
        const at = Number.isFinite(frame.at) ? frame.at : Date.now()
        try {
          if (call.state === 'active') state.companion.setVoiceMode?.('call', { at })
          else if (call.state === 'ended') {
            state.companion.setVoiceMode?.('watch', { at })
            if (Number.isFinite(call.durationMs)) state.companion.noteCall?.({ at, durationMs: call.durationMs })
          }
        } catch {
          /* voice mode is best-effort */
        }
      }))
    } catch {
      /* a bus without subscribe is not fatal */
    }
  }
  state.extensionService = extensionService
  state.deviceService = deviceService
  if (state.companionStatus) {
    state.companionStatus.session = sessionService
    state.companionStatus.call = callService
  }
  if (typeof ctx?.effect === 'function') {
    try {
      ctx.effect(() => () => {
        try { callService.stop?.() } catch {}
        try { sessionService.stop?.() } catch {}
      }, 'live2d companion call service')
    } catch {
      /* a bare mock context has no effect registry */
    }
  }

  const model = registerModelRoute(ctx, config, services, {
    companion: state.companion,
    companionFeed: feed,
    // R10 M1: `op=companion-say` publishes on the same bus the SSE stage reads;
    // `op=presence` reports the heartbeat without restarting the host.
    bus: state.bus,
    presence: () => state.desktopBridge?.presence || null,
    // R10 P2: the Web ops and the desktop routes share one pair of services.
    session: sessionService,
    call: callService,
    extension: extensionService,
    device: deviceService,
    screen: screenState,
    settings: companionSettings,
  })
  if (!model?.modelDir) {
    logger?.warn?.('live2d-fatfish: modelDir is not configured; the stage route will answer 503')
  }

  if (state.desktopBridge) {
    // Belt and braces: the director already matches the id prefix, but the
    // explicit ignore set is what §14 asks the bridge to install.
    if (state.companion) {
      try { state.desktopBridge.director?.addIgnoredSessionId?.(options.sessionId) } catch {}
    }
    void registerDesktopRoutes(ctx, config, state.desktopBridge, {
      companion: state.companion,
      companionFeed: feed,
      session: sessionService,
      call: callService,
      extension: extensionService,
      device: deviceService,
      screen: screenState,
    })
  }

  if (state.companion) {
    state.disposers.push(attachCompanionObservers(ctx, state.companion))
    if (typeof ctx?.effect === 'function') {
      try {
        ctx.effect(() => () => stopCompanionRuntime(state.companion, feed, state.disposers), 'live2d companion runtime')
      } catch {
        /* a bare context has no effect registry */
      }
    }
    if (typeof ctx?.inject === 'function') {
      try {
        ctx.inject(['agents'], scoped => {
          // Call register: while a video call is active, inject a scoped voice
          // section into the bound chat session (off by default until verified).
          try {
            if (config?.companion?.voice?.call?.enabled === true) {
              const voice = createCallVoice({
                hostCtx: ctx,
                agents: scoped?.agents || ctx.agents || null,
                sessionService: state.sessionService,
                bus: state.bus,
                config,
                getDigest: options => state.companion?.voiceDigest?.(options) || '',
                logger,
              })
              if (voice.enabled) {
                state.callVoice = voice
                voice.start?.()
                if (typeof ctx.effect === 'function') {
                  try {
                    ctx.effect(() => () => {
                      try { state.callVoice?.stop?.() } catch {}
                      state.callVoice = null
                    }, 'live2d call voice')
                  } catch {
                    /* a bare mock context has no effect registry */
                  }
                }
              }
            }
          } catch (error) {
            logger?.warn?.(`live2d-fatfish: call voice unavailable (${String(error?.message || error)})`)
          }
          try {
            const started = state.companion?.start?.()
            if (started && typeof started.catch === 'function') {
              started.catch(error => logger?.warn?.(`live2d-fatfish: companion start failed (${String(error?.message || error)})`))
            }
          } catch (error) {
            logger?.warn?.(`live2d-fatfish: companion start failed (${String(error?.message || error)})`)
          }
        })
      } catch (error) {
        logger?.warn?.(`live2d-fatfish: companion cannot inject agents (${String(error?.message || error)})`)
      }
    }
    logger?.info?.(`live2d-fatfish: companion enabled (session=${options.sessionId}, screen/browser per config)`)
  } else if (options.enabled) {
    logger?.debug?.('live2d-fatfish: companion requested but unavailable; running without it')
  }
  return state.companion
}

/**
 * The value every `live2d.companion` wire view receives: bound session + call,
 * read from the services booted after registration. Never throws (a view that
 * throws would break the client baseline).
 */
function companionStatusSnapshot(ref) {
  try {
    const binding = ref?.session?.binding || null
    const call = ref?.call?.snapshot?.() || null
    const missed = typeof ref?.call?.missedCount === 'function' ? ref.call.missedCount() : 0
    return buildCompanionStatus({
      bound: Boolean(binding?.sessionId),
      session: binding?.sessionId ? { sessionId: binding.sessionId } : null,
      call,
      missed,
      at: Date.now(),
    })
  } catch {
    return emptyCompanionStatus(Date.now())
  }
}

export function apply(ctx, config = {}) {
  const { tool } = createTool(config)
  ctx.tools.register(tool)
  ctx.systemPrompt.section({ name: 'tool:live2d_perform', order: 110, text: SYSTEM_PROMPT })
  ctx.sessionProjections.register({
    key: 'live2d.performance',
    stateVersion: 1,
    stateSchema: performanceStateSchema,
    init: () => ({ lastCue: null, lastAccepted: null, cueCount: 0, pending: null }),
    apply: foldPerformanceEvent,
    wire: { viewSchema: performanceViewSchema, view: s => ({ lastCue: s.lastCue, lastAccepted: s.lastAccepted ?? null, cueCount: s.cueCount }) },
  })
  // R10 P2: one `live2d.companion` projection for every client surface. The
  // view reads the live services through this holder (they are created in
  // `bootCompanion`, after the projection is registered).
  const companionStatusRef = { session: null, call: null }
  try {
    ctx.sessionProjections.register({
      key: 'live2d.companion',
      stateVersion: 1,
      stateSchema: z.null(),
      init: () => null,
      apply: state => state,
      wire: {
        viewSchema: companionStatusSchema,
        view: () => companionStatusSnapshot(companionStatusRef),
      },
    })
  } catch (error) {
    ctx?.logger?.warn?.(`live2d-fatfish: live2d.companion projection not registered (${String(error?.message || error)})`)
  }
  const services = createServices(ctx, config)
  const options = companionOptions(config)
  const desktopBridge = createBridge(ctx, config)
  if (desktopBridge) setBridge(desktopBridge)

  // §15: one bus for both surfaces. The desktop bridge builds it when desktop
  // is on; in a companion-only host the companion owns it instead.
  let bus = desktopBridge ? desktopBridge.bus : null
  let ownedBus = false
  if (!bus && options.enabled) {
    try {
      bus = createCueBus({ ringSize: 512, logger: ctx?.logger || null })
      ownedBus = true
    } catch (error) {
      ctx?.logger?.warn?.(`live2d-fatfish: companion bus unavailable (${String(error?.message || error)})`)
    }
  }
  const state = {
    options,
    bus,
    ownedBus,
    desktopBridge,
    companion: null,
    feed: null,
    disposers: [],
    companionStatus: companionStatusRef,
    sessionService: null,
    callService: null,
    extensionService: null,
    deviceService: null,
    screenState: null,
  }
  void bootCompanion(ctx, config, services, state).catch(error => {
    ctx?.logger?.warn?.(`live2d-fatfish: companion boot failed (${String(error?.message || error)})`)
  })
  return state
}
