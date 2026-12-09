/**
 * W6 · desktop boot context.
 *
 * `bootDesktop` used to own 32 closure `let`s. W6 collapses the mutating ones
 * into this explicit context object so the boot subsystems can share them
 * without a 2,000-line closure:
 *
 *   - `timers`: every `setTimeout`/`setInterval` handle + the flags they set
 *     (status/fit/resize/force-mask/mask/hover/fps/window-pause/call-poll);
 *   - `state`: the live text, stream bus, bind token/reauth promise, the React
 *     handles, the current session and the compact applier;
 *   - `handle`: the diagnostics object published as `window.__FATFISH_DESKTOP__`
 *     (its `snapshot()` reads straight from this context);
 *   - `runtime`: the Tauri `invoke`/`listen` bindings detected later.
 *
 * Only per-boot mutable state lives here; the pure helpers stay in
 * `src/desktop/pure.js`.
 */
import { DEFAULT_PERF } from '../../perf.js'
import {
  DESKTOP_SCALE_MAX,
  createRefitBudget,
  detectSurfacePlatform,
  resolveOfflineConfig,
} from '../pure.js'
import { REFIT_MAX, REFIT_WINDOW_MS } from '../pure/constants.js'

export function createContext({ win = null, doc = null } = {}) {
  const now = () => Date.now()
  // R10 M6: resolved before any request so every network helper can stand down.
  const offlineConfig = resolveOfflineConfig(win)
  const offlineMode = offlineConfig.enabled
  const domReady = doc.getElementById('root')
  const errorEls = {
    root: doc.getElementById('fatfish-error'),
    title: doc.getElementById('fatfish-error-title'),
    message: doc.getElementById('fatfish-error-message'),
    hint: doc.getElementById('fatfish-error-hint'),
    retry: doc.getElementById('fatfish-retry'),
  }
  const statusEl = doc.getElementById('fatfish-status')

  /* ---------------- timers + one-shot flags ---------------- */
  // The 12 timers W6 Step 5 named first: every loop handle and the flags that
  // the fit/resize/mask/pause handshakes share across subsystems.
  const timers = {
    statusTimer: 0,
    fitTimer: 0,
    resizeTimer: 0,
    suppressResizeUntil: 0,
    forceMaskOnce: false,
    forceMaskTimer: 0,
    maskInterval: 0,
    hoverSyncTimer: 0,
    fpsTimer: 0,
    windowPauseTimer: 0,
    callPollTimer: 0,
    callPollFailures: 0,
  }

  /* ---------------- cross-subsystem state ---------------- */
  const state = {
    // Companion bridge is declared old in the closure: snapshot() is safe from
    // the first boot stage on.
    companionBridge: null,
    liveState: { sessionId: null, text: '', done: true, seq: 0, supported: true, lastType: '' },
    Stores: null,
    Stage: null,
    React: null,
    ReactDOM: null,
    root: null,
    stageNode: null,
    lastActivityAt: now(),
    sessionId: null,
    bus: null,
    bindToken: null,
    reauthPromise: null,
    reauthDead: false,
    lastAutoShownCall: '',
    compact: null,
    retryAction: null,
  }

  const ctx = {
    win,
    doc,
    now,
    offlineConfig,
    offlineMode,
    domReady,
    errorEls,
    statusEl,
    timers,
    state,
    runtime: { invoke: null, listen: null, unlistenCursor: null },
    refitBudget: createRefitBudget({ windowMs: REFIT_WINDOW_MS, max: REFIT_MAX }),
  }

  // Declared before `handle` so `handle.snapshot()` is safe at any boot stage.
  // `callHudTimer` is a W5b leftover (the HUD timer was removed, the snapshot
  // slot was not): kept as the same free reference so W6 stays behaviour-neutral.
  const handle = {
    state: 'booting',
    protocol: null,
    info: null,
    sessionId: null,
    scale: 1,
    pendingScale: null,
    // H2: per-screen cap derived from the work area height (CSS px). 0 = not
    // measured yet (the hard cap applies until the shell answers).
    maxScale: DESKTOP_SCALE_MAX,
    workHeightCss: 0,
    perf: DEFAULT_PERF,
    fpsCap: DEFAULT_PERF.activeFPS,
    manualFps: 0,
    // R10 §4: the tray tier owns the cap; `null` means no tier (legacy host).
    tier: null,
    tierFps: 0,
    // R10 P2-C: the desktop panel lives in this page (`dataset.fatfishPanel`).
    panelOpen: false,
    // R10 P3-B: compact (picture-in-picture) while a video is fullscreen.
    compact: false,
    // R10 M6: bundled offline stage (no host, local model/core).
    offline: false,
    // R10 P2-B: last `call` frame (SSE); the panel/HUD read the 1 Hz poll too.
    lastCall: null,
    // Companion 2.0: 上一帧 call state + 最近一次「成体」动画证据。
    mirroredCallState: null,
    callRevealAt: 0,
    callRevealFrom: null,
    // Companion 2.0: where that frame came from + the HUD's current view.
    callSource: null,
    callAt: 0,
    callPollErrors: 0,
    callHud: { visible: false, phase: 'idle', state: 'idle', label: '', source: null, updatedAt: 0 },
    busStatus: 'idle',
    windowShown: true,
    // Companion 2.0 · hidden = stopped: the page's single pause switch.
    stagePaused: false,
    pauseReason: null,
    maskSource: 'none',
    maskAt: 0,
    maskCount: 0,
    maskFallback: null,
    fitted: 0,
    resizeFits: 0,
    fitSkipped: 0,
    reauthDead: false,
    lastFit: null,
    lastStageState: null,
    drags: 0,
    wheelCommits: 0,
    cursorEvents: 0,
    textFrames: 0,
    lastText: '',
    lastTextAt: 0,
    lastTextLen: 0,
    lastSpeechPhase: '',
    lastPlanSource: null,
    hoverZone: null,
    hoverSyncAt: 0,
    interactionsPosted: 0,
    invokeErrors: 0,
    lastInvokeError: null,
    errors: [],
    lastError: null,
    bridge: { available: false, hasInvoke: false, hasListen: false },
    snapshot() {
      return {
        state: handle.state,
        protocol: handle.protocol,
        hostId: handle.info?.hostId ?? null,
        label: handle.info?.label ?? null,
        stageVersion: handle.info?.stageVersion ?? null,
        sessionId: handle.sessionId,
        scale: handle.scale,
        pendingScale: handle.pendingScale,
        maxScale: handle.maxScale,
        workHeightCss: handle.workHeightCss,
        fitSkipped: handle.fitSkipped,
        // H22 evidence: which platform the page thinks it runs on. Non-Windows
        // also gets the "recording captures the companion" pill.
        platform: detectSurfacePlatform(win),
        fpsCap: handle.fpsCap,
        tier: handle.tier,
        tierFps: handle.tierFps,
        panelOpen: handle.panelOpen,
        compact: handle.compact,
        offline: handle.offline === true,
        lastCall: handle.lastCall,
        callSource: handle.callSource,
        callAt: handle.callAt,
        callPollErrors: handle.callPollErrors,
        callRevealAt: handle.callRevealAt,
        callRevealFrom: handle.callRevealFrom,
        callHud: { ...handle.callHud },
        busStatus: handle.busStatus,
        windowShown: handle.windowShown,
        stagePaused: handle.stagePaused,
        pauseReason: handle.pauseReason,
        // Companion 2.0 evidence: which background loops are alive right now.
        timers: {
          mask: Boolean(timers.maskInterval),
          hover: Boolean(timers.hoverSyncTimer),
          fps: Boolean(timers.fpsTimer),
          windowPause: Boolean(timers.windowPauseTimer),
          callHud: Boolean(callHudTimer),
          callPoll: Boolean(callPollTimer),
        },
        companion: state.companionBridge ? state.companionBridge.snapshot() : null,
        maskSource: handle.maskSource,
        maskAt: handle.maskAt,
        maskCount: handle.maskCount,
        maskFallback: handle.maskFallback,
        fitted: handle.fitted,
        resizeFits: handle.resizeFits,
        refitBudget: ctx.refitBudget.snapshot(),
        reauthDead: handle.reauthDead,
        lastFit: handle.lastFit,
        lastStageState: handle.lastStageState,
        drags: handle.drags,
        wheelCommits: handle.wheelCommits,
        cursorEvents: handle.cursorEvents,
        textFrames: handle.textFrames,
        lastText: handle.lastText,
        lastTextAt: handle.lastTextAt,
        lastTextLen: handle.lastTextLen,
        lastSpeechPhase: handle.lastSpeechPhase,
        lastPlanSource: handle.lastPlanSource,
        hostPlan: Boolean(state.liveState.plan),
        hoverZone: handle.hoverZone,
        hoverSyncAt: handle.hoverSyncAt,
        interactionsPosted: handle.interactionsPosted,
        invokeErrors: handle.invokeErrors,
        lastInvokeError: handle.lastInvokeError,
        bridge: { ...handle.bridge },
        errors: handle.errors.slice(-5),
        lastError: handle.lastError,
        stageStatus: doc.getElementById('live2d-fatfish-stage')?.dataset?.status || null,
        tapCount: doc.getElementById('live2d-fatfish-stage')?.dataset?.tapCount || null,
        lastTapRegion: doc.getElementById('live2d-fatfish-stage')?.dataset?.lastTapRegion || null,
      }
    },
  }

  ctx.handle = handle
  win.__FATFISH_DESKTOP__ = handle
  doc.documentElement.dataset.fatfishDesktop = 'booting'
  return ctx
}
