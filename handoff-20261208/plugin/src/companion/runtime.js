/**
 * Companion runtime — the one place that composes the pieces.
 *
 * R2-P2 §15: `plugin/index.js` builds one cue bus (shared with the desktop
 * stage when desktop is on), creates this runtime, and hands the runtime to
 * the desktop routes and the `/api` companion ops. Everything below is
 * dependency-injected so the modules stay unit-testable:
 *
 *   scene-state  ── policy ── session-bridge ── reply-router ── cue-bus
 *                    │             ▲
 *   capture-client ─┴─ screen-loop ┘        music-state ◄─ POST /companion/music
 *   tools(browser_eval) ── browser-adapter ─┘
 *
 * The runtime deliberately never starts the session itself: `start()` is
 * called by index.js from `ctx.inject(['agents'])`, because the agent service
 * is not available at plugin-apply time. A runtime that cannot find `agents`
 * reports `failed` instead of throwing, so a bare host still boots.
 */

import { createSceneState } from './scene-state.js'
import { SCENE_LABELS } from './scene-policy.js'
import { createCompanionPolicy } from './policy.js'
import { createSessionBridge } from './session-bridge.js'
import { createMusicState } from './music-state.js'
import { createCaptureClient } from './capture-client.js'
import { createVision } from './vision.js'
import { createScreenLoop } from './screen-loop.js'
import { createBrowserAdapter } from './browser-adapter.js'
import { createVoiceEngine, resolveVoiceConfig } from './voice/index.js'

const DEFAULT_SESSION_ID = 'live2d-companion-web'
// 节拍模式的检查频率：每秒一拍足够（间隔最小 1 秒，判定用的是策略自己的时钟）。
const CADENCE_TICK_MS = 1000

function objectOf(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {}
}

function sectionOf(config, key) {
  const raw = objectOf(config)
  const nested = objectOf(raw[key])
  return Object.keys(nested).length ? nested : raw
}

function boolOf(value, fallback) {
  return typeof value === 'boolean' ? value : fallback
}

/**
 * Merge a layer snapshot with the runtime snapshot. Sub-modules are optional:
 * a host that disables the screen layer still gets `screen: {enabled:false}`.
 */
function snapshotOf(module, fallback = null) {
  try {
    if (module && typeof module.snapshot === 'function') {
      const value = module.snapshot()
      if (value && typeof value === 'object' && !Array.isArray(value)) return value
    }
  } catch {
    /* a broken layer must not break the state endpoint */
  }
  return fallback
}

/**
 * @param {object} options
 * @param {object} options.ctx host context (tools/llm/agents/sessionTitle getters)
 * @param {object} options.bus shared cue bus
 * @param {object} [options.config] full plugin config (`companion` section read here)
 * @param {object} [options.logger]
 * @param {() => number} [options.now]
 * @param {() => number} [options.random]
 */
function sceneDescriptor(sceneId, confidence = null) {
  const id = typeof sceneId === 'string' && sceneId ? sceneId : 'unknown'
  return {
    scene: id,
    label: SCENE_LABELS[id] || id,
    confidence: Number.isFinite(confidence) ? confidence : 0.5,
  }
}

export function createCompanionRuntime({
  ctx,
  bus,
  config = {},
  logger = null,
  now = Date.now,
  random = Math.random,
} = {}) {
  const root = objectOf(config)
  const companion = objectOf(root.companion)
  if (companion.enabled === false) return null
  if (!bus || typeof bus.publish !== 'function') {
    throw new TypeError('createCompanionRuntime requires the shared cue bus')
  }

  const sessionConfig = objectOf(companion.session)
  const sessionId = typeof sessionConfig.sessionId === 'string' && sessionConfig.sessionId.trim()
    ? sessionConfig.sessionId.trim()
    : DEFAULT_SESSION_ID
  const sessionEnabled = boolOf(sessionConfig.enabled, true)
  const screenConfig = objectOf(companion.screen)
  // Mutable: the owner's "让 DSH 看屏幕" toggle changes it at runtime, and
  // `start()` must not overwrite the persisted choice with the config default.
  let screenEnabled = boolOf(screenConfig.enabled, true)
  const browserConfig = objectOf(companion.browser)
  const browserEnabled = boolOf(browserConfig.enabled, true)
  const sceneConfig = objectOf(companion.scene)

  const scene = createSceneState({
    scene: typeof sceneConfig.initial === 'string' ? sceneConfig.initial : 'unknown',
    confidence: 0,
    source: 'initial',
    now,
    debounce: Number.isFinite(sceneConfig.debounce) ? sceneConfig.debounce : 2,
  })
  const policy = createCompanionPolicy({ config: companion, now, random, logger })
  // Human voice mode: one direct LLM call per observation with a dialogue
  // ledger, instead of a long-lived companion session's turn/end text.
  const voiceConfig = resolveVoiceConfig(config)
  let voice = null
  if (voiceConfig.mode === 'human') {
    try {
      voice = createVoiceEngine({
        ctx,
        config,
        logger,
        now,
        onEvent: event => logger?.debug?.(`live2d voice: ${JSON.stringify(event)}`),
      })
      logger?.info?.('live2d-fatfish: companion voice mode = human')
    } catch (error) {
      voice = null
      logger?.warn?.(`live2d-fatfish: companion voice unavailable (${String(error?.message || error)})`)
    }
  }
  const music = createMusicState({ now })
  const capture = createCaptureClient({
    bus,
    now,
    timeoutMs: Number.isFinite(companion.capture?.timeoutMs) ? companion.capture.timeoutMs : undefined,
    logger,
  })
  const vision = createVision({
    ctx,
    config: { vision: objectOf(companion.vision), language: typeof companion.language === 'string' ? companion.language : undefined },
    logger,
    now,
  })

  let session = null
  let browser = null
  let startPromise = null
  let stopPromise = null
  let startedAt = null
  let status = sessionEnabled ? 'idle' : 'session-disabled'
  let error = null
  // True while a (non-companion) assistant reply is streaming to the stage.
  // The voice path defers its bubble so it can never overwrite the middle of a
  // main answer (old A7 bug: settle replaced text, later deltas appended).
  let mainBusy = false
  let mainBusyTimer = null
  let offStream = null
  let callProvider = null
  let cadenceTimer = null

  // The screen loop only needs submit/record; a proxy keeps it usable while
  // the session is still starting (it will simply skip until `ready`).
  const sessionProxy = {
    submit(observation) {
      if (!session || typeof session.submit !== 'function') {
        return { accepted: false, reason: 'session-not-ready', observationId: observation?.id ?? null }
      }
      return session.submit(observation)
    },
    record(observation) {
      try {
        session?.record?.(observation)
      } catch {
        /* ring-only recording is best-effort */
      }
    },
    setDnd(patch, source = 'host') {
      try {
        if (session && typeof session.setDnd === 'function') session.setDnd(patch, { source })
        else policy.setDnd(patch, { source })
      } catch {
        /* DND is advisory; never break the sampler over it */
      }
    },
    snapshot() {
      return snapshotOf(session, {})
    },
  }

  const screen = createScreenLoop({
    capture,
    vision,
    bridge: sessionProxy,
    music,
    config: { ...companion, screen: screenConfig },
    now,
    random,
    logger,
    // 节拍模式：用户在设置里把「说话间隔」设成 N 秒后，屏幕层必须每 N 秒至少
    // 采样一次（跳过骰子、不看浏览器层让位），否则「每 N 秒一句」没有观察可用。
    cadenceGapMs: () => Number(policy.config?.minGapSec) * 1000 || 0,
    isBrowserActive: () => {
      try {
        return browser?.isActive?.() === true
      } catch {
        return false
      }
    },
  })

  function resolveAgents() {
    try {
      if (typeof ctx?.get === 'function') {
        const service = ctx.get('agents')
        if (service) return service
      }
    } catch {
      /* fall through to the property */
    }
    try {
      return ctx?.agents || null
    } catch {
      return null
    }
  }

  /** Optional: her home Session joins the Workspace at `companion.session.cwd`. */
  function resolveWorkspaces() {
    try {
      if (typeof ctx?.get === 'function') {
        const service = ctx.get('workspaceRegistry') || ctx.get('workspaces')
        if (service) return service
      }
    } catch {
      /* optional service */
    }
    try {
      return ctx?.workspaceRegistry || null
    } catch {
      return null
    }
  }

  function resolveSessionTitle() {
    try {
      if (typeof ctx?.get === 'function') return ctx.get('sessionTitle') || null
    } catch {
      /* optional service */
    }
    try {
      return ctx?.sessionTitle || null
    } catch {
      return null
    }
  }

  function resolveTools() {
    try {
      if (typeof ctx?.get === 'function') return ctx.get('tools') || null
    } catch {
      /* optional service */
    }
    try {
      return ctx?.tools || null
    } catch {
      return null
    }
  }

  /** Create the session bridge on first use; `agents` is required. */
  function ensureSession() {
    if (session) return session
    const agents = resolveAgents()
    if (!agents) throw new Error('agents service unavailable')
    session = createSessionBridge({
      agents,
      workspaces: () => resolveWorkspaces(),
      sessionTitle: resolveSessionTitle(),
      bus,
      policy,
      sceneState: scene,
      config: companion,
      logger,
      now,
      sessionId,
      voice,
      isMainBusy: () => mainBusy,
      getCall: () => {
        try {
          return typeof callProvider === 'function' ? callProvider() : null
        } catch {
          return null
        }
      },
    })
    return session
  }

  /**
   * 节拍模式的心跳：每秒问 bridge 一次「到点了吗」。
   *
   * 判定本身完全在策略里（`policy.cadenceAt`），这里只负责按时敲门：屏幕层
   * 关掉、采集不可用时，仍然要能写下 `lastSilent.reason = 'cadence-no-observation'`，
   * 所以这个心跳不能挂在 screen-loop 上（它可能被停掉）。
   */
  function startCadenceTicker() {
    if (cadenceTimer !== null) return
    cadenceTimer = setInterval(() => {
      try {
        session?.cadenceTick?.()
      } catch (cadenceError) {
        logger?.warn?.(`live2d-fatfish: companion cadence tick failed (${String(cadenceError?.message || cadenceError)})`)
      }
    }, CADENCE_TICK_MS)
    cadenceTimer.unref?.()
  }

  function stopCadenceTicker() {
    if (cadenceTimer === null) return
    clearInterval(cadenceTimer)
    cadenceTimer = null
  }

  async function start() {
    if (startPromise) return startPromise
    if (stopPromise) await stopPromise
    startedAt = now()
    // Boot: drop durable turn facts left by a crash/restart (field bug), so
    // `mainBusy/subagentRunning` never start out stale.
    try { policy.clearDurableDndFacts?.({ at: now() }) } catch {}
    // Track main-reply streaming whether or not the companion session is on:
    // the voice path needs it for bubble arbitration.
    if (typeof ctx?.on === 'function' && !offStream) {
      try {
        offStream = ctx.on('agent/assistant-stream', payload => {
          const agent = payload?.agent || null
          const agentId = agent?.id || agent?.session?.id || null
          if (typeof agentId === 'string' && agentId === sessionId) return
          const frame = payload?.frame
          if (!frame || typeof frame.type !== 'string') return
          if (frame.type === 'start' || frame.type === 'chunk') {
            mainBusy = true
            if (mainBusyTimer) clearTimeout(mainBusyTimer)
            // A missed `end` must not block her forever: a 2.5 s gap between
            // frames means the answer is visually done.
            mainBusyTimer = setTimeout(() => { mainBusy = false }, 2500)
            mainBusyTimer.unref?.()
          } else if (frame.type === 'end') {
            mainBusy = false
            if (mainBusyTimer) {
              clearTimeout(mainBusyTimer)
              mainBusyTimer = null
            }
          }
        }, { global: true })
      } catch (streamError) {
        logger?.warn?.(`live2d-fatfish: companion stream tracker unavailable (${String(streamError?.message || streamError)})`)
      }
    }
    if (!sessionEnabled && !voice) {
      status = 'session-disabled'
      return false
    }
    if (!sessionEnabled && voice) {
      status = 'ready'
      try { voice.setMode('watch', { at: now() }) } catch {}
      return true
    }
    startPromise = (async () => {
      status = 'starting'
      try {
        ensureSession()
      } catch (startError) {
        status = 'failed'
        error = String(startError?.message || startError)
        logger?.warn?.(`live2d-fatfish: companion session unavailable (${error})`)
        return false
      }
      const voiceOnly = Boolean(voice && typeof voice.available === 'function' && voice.available())
      let ok = false
      if (voiceOnly) {
        // Human voice mode generates each utterance with its own prompt, but it
        // still needs her home Session: that is where the transcript turn is
        // appended (and where `workspaceRegistry.attachSession` can find a
        // header). A failed home session must never block speaking.
        try {
          const home = await session.start()
          if (home !== true) {
            logger?.warn?.('live2d-fatfish: companion home session unavailable; voice continues without a transcript')
          }
        } catch (homeError) {
          logger?.warn?.(`live2d-fatfish: companion home session failed (${String(homeError?.message || homeError)}); voice continues`)
        }
        status = 'ready'
        try { voice.setMode('watch', { at: now() }) } catch {}
        ok = true
      } else {
        try {
          ok = await session.start()
        } catch (startError) {
          error = String(startError?.message || startError)
          logger?.warn?.(`live2d-fatfish: companion session start failed (${error})`)
          ok = false
        }
      }
      if (!ok) {
        status = 'failed'
        error = error || session?.snapshot?.()?.error || 'session-start-failed'
        return false
      }

      // The browser layer needs the global tool registry. A host without it
      // simply leaves the layer unavailable (snapshot explains why).
      try {
        browser = createBrowserAdapter({
          tools: resolveTools(),
          bridge: sessionProxy,
          music,
          config: { ...companion, browser: browserConfig },
          now,
          logger,
        })
        if (browserEnabled) browser.start()
      } catch (browserError) {
        logger?.warn?.(`live2d-fatfish: companion browser layer unavailable (${String(browserError?.message || browserError)})`)
        browser = null
      }

      try {
        screen.setEnabled(screenEnabled)
        if (screenEnabled) screen.start()
      } catch (screenError) {
        logger?.warn?.(`live2d-fatfish: companion screen layer unavailable (${String(screenError?.message || screenError)})`)
      }

      // 节拍模式需要在屏幕层之外独立计时（屏幕层可能被用户关掉）。
      startCadenceTicker()
      status = 'ready'
      return true
    })()
    try {
      return await startPromise
    } finally {
      startPromise = null
    }
  }

  async function stop() {
    if (stopPromise) return stopPromise
    stopPromise = (async () => {
      stopCadenceTicker()
      try { screen.stop() } catch {}
      try { browser?.stop?.() } catch {}
      if (mainBusyTimer) {
        clearTimeout(mainBusyTimer)
        mainBusyTimer = null
      }
      mainBusy = false
      try { offStream?.() } catch {}
      offStream = null
      try { voice?.close?.() } catch {}
      try { capture.setAvailable(false) } catch {}
      try { await session?.stop?.() } catch {}
      session = null
      status = 'stopped'
    })()
    try {
      return await stopPromise
    } finally {
      stopPromise = null
    }
  }

  function setDnd(patch, source = 'host') {
    try {
      policy.setDnd(patch, { source })
    } catch {}
    try {
      if (session && typeof session.setDnd === 'function') session.setDnd(patch, { source })
    } catch {}
    return policy.getDnd()
  }

  function noteUserActivity(meta = {}) {
    try {
      policy.noteUserActivity(meta)
    } catch {}
  }

  function setScene(value, meta = {}) {
    const result = session && typeof session.setScene === 'function'
      ? session.setScene(value, meta)
      : scene.observe({
          scene: value,
          confidence: Number.isFinite(meta.confidence) ? meta.confidence : 1,
          force: meta.force !== false,
          source: typeof meta.source === 'string' ? meta.source : 'user',
          at: Number.isFinite(meta.at) ? meta.at : now(),
        })
    return {
      ...result,
      changed: result?.changed === true || result?.applied === true,
      current: sceneDescriptor(result?.current, Number.isFinite(meta.confidence) ? meta.confidence : null),
      previous: result?.previous ? sceneDescriptor(result.previous) : null,
    }
  }

  function muteFor(ms, reason = 'user') {
    try {
      if (session && typeof session.muteFor === 'function') return session.muteFor(ms, reason)
    } catch {}
    return policy.muteFor(ms, reason)
  }

  function unmute() {
    try {
      if (session && typeof session.unmute === 'function') return session.unmute()
    } catch {}
    return policy.unmute()
  }

  function toggle(patch = {}) {
    const values = objectOf(patch)
    if (typeof values.screen === 'boolean') {
      screenEnabled = values.screen
      screen.setEnabled(values.screen)
      if (values.screen && status === 'ready') {
        try { screen.start() } catch {}
      } else if (!values.screen) {
        try { screen.stop() } catch {}
      }
    }
    if (typeof values.browser === 'boolean' && browser) {
      if (typeof browser.setEnabled === 'function') browser.setEnabled(values.browser)
      if (values.browser && status === 'ready') {
        try { browser.start() } catch {}
      } else if (!values.browser) {
        try { browser.stop() } catch {}
      }
    }
    return snapshot().layers
  }

  /** The owner's chat message → the shared ledger (continuity A ↔ C). */
  function noteUserMessage(meta = {}) {
    try {
      if (voice && typeof voice.noteUser === 'function') return voice.noteUser(meta)
    } catch (error) {
      logger?.warn?.(`live2d-fatfish: voice noteUser failed (${String(error?.message || error)})`)
    }
    return { ok: false, reason: 'unavailable' }
  }

  function setVoiceMode(mode, options = {}) {
    try {
      if (voice && typeof voice.setMode === 'function') return voice.setMode(mode, options)
    } catch (error) {
      logger?.warn?.(`live2d-fatfish: voice setMode failed (${String(error?.message || error)})`)
    }
    return null
  }

  function noteCall(meta = {}) {
    try {
      if (voice && typeof voice.noteCall === 'function') return voice.noteCall(meta)
    } catch (error) {
      logger?.warn?.(`live2d-fatfish: voice noteCall failed (${String(error?.message || error)})`)
    }
    return null
  }

  function setCallProvider(fn) {
    callProvider = typeof fn === 'function' ? fn : null
  }

  /**
   * 陪伴设置生效（`companion-settings.json` → 运行时）。三项都是可选的：
   * `null` / 缺省表示继续跟随宿主配置。
   *
   * 说话间隔与热情程度立刻进策略闸门；模型换的是她说话的路由（human 模式），
   * 她的会话 Agent 由调用方通过 `sessionController.selectModel` 同步。
   */
  function applySettings(settings = {}) {
    const applied = {}
    if (settings && Number.isFinite(settings.minGapSec)) {
      applied.minGapSec = policy.setMinGap(settings.minGapSec)
    }
    if (settings && typeof policy.setPassion === 'function' && settings.passion) {
      applied.passion = policy.setPassion(settings.passion)
    }
    if (settings && settings.model && voice && typeof voice.setRoute === 'function') {
      const result = voice.setRoute(settings.model)
      applied.model = result.ok ? result.route : null
      if (!result.ok) {
        logger?.warn?.(`live2d-fatfish: companion model route rejected (${result.reason})`)
      }
    }
    return applied
  }

  function voiceSnapshot() {
    try {
      return typeof voice?.snapshot === 'function' ? voice.snapshot() : { mode: 'classic' }
    } catch {
      return { mode: 'classic' }
    }
  }

  /** The `[你们刚才]` block, for surfaces that cannot reach the engine. */
  function voiceDigest(options = {}) {
    try {
      return typeof voice?.digest === 'function' ? voice.digest(options) : ''
    } catch {
      return ''
    }
  }

  function snapshot() {
    const sessionSnapshot = snapshotOf(session, {
      ok: false,
      status: status === 'ready' ? 'starting' : status,
      sessionId,
      error,
    })
    const currentScene = scene.get()
    const sceneStateSnapshot = snapshotOf(scene, {})
    const screenSnapshot = snapshotOf(screen, { enabled: screenEnabled })
    const browserSnapshot = browser ? snapshotOf(browser, { enabled: browserEnabled }) : { enabled: browserEnabled, status: 'unavailable' }
    return {
      ok: status === 'ready',
      status,
      sessionId,
      title: sessionConfig.title || '大肥鱼·陪伴',
      startedAt,
      error,
      scene: {
        current: { ...currentScene },
        previous: currentScene.previous
          ? { ...sceneDescriptor(currentScene.previous), scene: currentScene.previous }
          : null,
        pending: sceneStateSnapshot.pending ?? null,
        transitions: sceneStateSnapshot.transitions ?? 0,
      },
      policy: snapshotOf(policy, {}),
      voice: {
        ...voiceSnapshot(),
        // Human-mode transcript facts come from the bridge, not the engine.
        transcript: sessionSnapshot.voice?.transcript ?? null,
      },
      transcript: sessionSnapshot.voice?.transcript ?? null,
      workspace: sessionSnapshot.workspace ?? null,
      vision: snapshotOf(vision, {}),
      queue: sessionSnapshot.queue || { length: 0, max: 0, ttlMs: 0 },
      lastSpeech: sessionSnapshot.lastSpeech ?? null,
      lastSilent: sessionSnapshot.lastSilent ?? null,
      lastObservation: sessionSnapshot.lastObservation ?? null,
      lastExternalTurn: sessionSnapshot.lastExternalTurn ?? null,
      turns: sessionSnapshot.turns ?? 0,
      published: sessionSnapshot.published ?? 0,
      externalTurns: sessionSnapshot.externalTurns ?? 0,
      timeoutCount: sessionSnapshot.timeoutCount ?? 0,
      duplicatePublishes: sessionSnapshot.duplicatePublishes ?? 0,
      music: (() => {
        try {
          return typeof music.get === 'function' ? music.get() : null
        } catch {
          return null
        }
      })(),
      screen: screenSnapshot,
      browser: browserSnapshot,
      capture: capture.snapshot(),
      layers: {
        session: sessionEnabled ? (status === 'ready' ? 'ready' : status) : 'disabled',
        screen: screenEnabled ? 'enabled' : 'disabled',
        browser: browserEnabled && browser ? (browserSnapshot.status || 'enabled') : 'disabled',
      },
      serverTime: now(),
    }
  }

  return {
    sessionId,
    scene,
    policy,
    music,
    capture,
    screen,
    vision,
    get session() {
      return session
    },
    get browser() {
      return browser
    },
    get status() {
      return status
    },
    start,
    stop,
    // One observation → the active path (voice engine or companion session).
    // Used by the owner-only `/companion/observe` probe and by tests.
    submit(observation) {
      return sessionProxy.submit(observation)
    },
    record(observation) {
      return sessionProxy.record(observation)
    },
    setDnd,
    noteUserActivity,
    noteUserMessage,
    setVoiceMode,
    noteCall,
    setCallProvider,
    applySettings,
    voiceSnapshot,
    voiceDigest,
    setScene,
    muteFor,
    unmute,
    toggle,
    snapshot,
  }
}
