/**
 * W2 · Desktop stage entry (React).
 *
 * This is the page the Tauri shell loads from `/desktop/live2d/stage`. W6 split
 * the former 3,000-line closure into `src/desktop/pure*.js` (pure helpers) and
 * `src/desktop/boot/*.js` (one subsystem per file). This file keeps only:
 *
 *   - the export facade (same 41 names as before the split), and
 *   - the boot sequence, in its original order: offline → auth → info →
 *     core/stage module → scale → bus/companion/fps/panel/compact → mount →
 *     loops. The three ordering contracts pinned by tests live here:
 *       `bootOffline < authenticateFromHash`, `startFpsOverride < mount`,
 *       `startCompactBridge < mount`.
 *
 * The subsystems themselves still own the same behaviour the header used to
 * list: auth handshake, host protocol, SSE bus, alpha mask, window fit, drag,
 * cursor passthrough, fps policy, call HUD and the error layer.
 *
 * Build: `scripts/build-desktop-stage.mjs` (React external, banner supplies
 * `module/exports/require`; see that file for the loading contract).
 */
import {
  clampDesktopScale,
  loadCubismCore,
  noteCapturePolicy,
  patchAssetNetwork,
} from './desktop/pure.js'
import { createBus } from './desktop/boot/bus.js'
import { createCall } from './desktop/boot/call.js'
import { createContext } from './desktop/boot/context.js'
import { createCursor } from './desktop/boot/cursor.js'
import { createDom } from './desktop/boot/dom.js'
import { createFit } from './desktop/boot/fit.js'
import { createFps } from './desktop/boot/fps.js'
import { createInfo } from './desktop/boot/info.js'
import { createMask } from './desktop/boot/mask.js'
import { createMount } from './desktop/boot/mount.js'
import { createOffline } from './desktop/boot/offline.js'
import { createPause } from './desktop/boot/pause.js'
import { createStage } from './desktop/boot/stage.js'
import { createStatus } from './desktop/boot/status.js'
import { createTauri } from './desktop/boot/tauri.js'

export {
  CAPTURE_VISIBLE_NOTICE,
  COMPACT_HEIGHT,
  COMPACT_SCALE,
  COMPACT_WIDTH,
  DESKTOP_BASE_HEIGHT,
  DESKTOP_BASE_WIDTH,
  DESKTOP_PROTOCOL,
  DESKTOP_SCALE_MAX,
  DESKTOP_SCALE_MIN,
  DESKTOP_SCALE_STEP,
  OFFLINE_INFO,
  applyFpsPayloadToHandle,
  bytesToBase64,
  callFromStatusPayload,
  captureNotice,
  clampDesktopScale,
  compactPlan,
  createCompactApplier,
  createCompanionBridge,
  createRefitBudget,
  desktopCompact,
  desktopFitSize,
  desktopFpsCap,
  desktopMaxScale,
  detectSurfacePlatform,
  dispatchSyntheticPointerMove,
  dndBody,
  fpsTierLabel,
  loadCubismCore,
  maskPayloadFrom,
  musicBody,
  nextDesktopLiveState,
  nextDesktopScale,
  noteCapturePolicy,
  parseCompactEvent,
  patchAssetNetwork,
  readWorkHeightCss,
  resolveOfflineConfig,
  rewriteAssetUrl,
  screenFrameBody,
} from './desktop/pure.js'

/* ------------------------------------------------------------------ */
/* boot                                                                */
/* ------------------------------------------------------------------ */

/**
 * Boot the desktop page. Resolves with the diagnostics handle; never rejects
 * for a recoverable failure (auth/info/model/SSE) — those show the retryable
 * error layer instead of a white page.
 *
 * @param {{win?: object, doc?: object}} [options]
 */
export async function bootDesktop(options = {}) {
  const win = options.win || (typeof window !== 'undefined' ? window : null)
  const doc = options.doc || (typeof document !== 'undefined' ? document : null)
  if (!win || !doc) throw new Error('desktop-stage: browser globals are missing')
  if (win.__FATFISH_DESKTOP__) return win.__FATFISH_DESKTOP__

  const ctx = createContext({ win, doc })
  const api = {}
  // Install order mirrors the original closure: status → tauri → info → stores →
  // fit → mask → cursor → dom/panel/compact → fps → pause → call → bus →
  // offline → mount. Functions resolve each other through `api` at call time.
  Object.assign(api, createStatus(ctx))
  Object.assign(api, createTauri(ctx, api))
  Object.assign(api, createInfo(ctx, api))
  Object.assign(api, createStage(ctx, api))
  Object.assign(api, createFit(ctx, api))
  Object.assign(api, createMask(ctx, api))
  Object.assign(api, createCursor(ctx, api))
  Object.assign(api, createDom(ctx, api))
  Object.assign(api, createFps(ctx, api))
  Object.assign(api, createPause(ctx, api))
  Object.assign(api, createCall(ctx, api))
  Object.assign(api, createBus(ctx, api))
  Object.assign(api, createOffline(ctx, api))
  Object.assign(api, createMount(ctx, api))

  const {
    bootOffline,
    authenticateFromHash,
    loadInfo,
    loadStageModule,
    showError,
    safeInvoke,
    applyFpsPayload,
    syncMaxScale,
    onWheel,
    requestForceMask,
    startCursorBridge,
    startBus,
    startCompanionBridge,
    startFpsOverride,
    startPanelBridge,
    startCompactBridge,
    mount,
    startFpsLoop,
    startWindowPauseLoop,
    syncFps,
  } = api
  const { handle, offlineMode, offlineConfig, now } = ctx

  /* ---------------- boot sequence ---------------- */

  // R10 M6: the offline page remaps host asset URLs onto its bundled base and
  // skips every host request (auth/info/stream/companion/screen/voice).
  patchAssetNetwork(win, { assetBase: offlineMode ? offlineConfig.assetBase : null })
  // H22: off Windows the companion is visible to screen recorders; say so once.
  noteCapturePolicy(win, doc)
  if (offlineMode) {
    await bootOffline()
    return handle
  }

  // The error layer is already visible if the bridge is missing; boot still
  // continues so a plain browser (Chrome smoke) renders the real Stage.
  const authed = await authenticateFromHash()
  const info = authed ? await loadInfo() : null
  handle.state = authed && info ? 'info-ok' : 'handshake-failed'
  doc.documentElement.dataset.fatfishDesktop = handle.state

  if (authed && info) {
    // AC14: the model/core routes require the bind cookie, so core is a
    // dynamic script injected only after auth+info succeeded — never a static
    // <script src> in the built page.
    const coreReady = await loadCubismCore({ win, doc })
    const stageModule = coreReady ? await loadStageModule() : false
    if (!coreReady) {
      handle.state = 'error'
      doc.documentElement.dataset.fatfishDesktop = 'error'
      showError({
        key: 'core',
        title: 'Cubism Core 加载失败',
        message: '无法从 /desktop/live2d/core 加载 Cubism Core（401 未绑定、host 未配置 corePath，或网络/超时）。舞台不会挂载，以避免半初始化白屏。',
        hint: '确认桌面壳通过 #t= 完成绑定、host 的 desktop.enabled=true 且 corePath 指向 live2dcubismcore.min.js。',
      })
      // The window may still be hidden; showing it makes this error visible.
      // `report_ready` is idempotent, so this cannot disturb the normal path.
      void safeInvoke('report_ready')
    } else if (stageModule) {
      const state = await safeInvoke('get_stage_state')
      handle.lastStageState = state
      // §4: the shell persists `fpsTier` and returns it here; apply it before
      // the first render so `data-fatfish-fps` is right from the first paint.
      if (state && typeof state === 'object' && typeof state.fpsTier === 'string') {
        applyFpsPayload({ mode: 'tier', tier: state.fpsTier })
      }
      syncMaxScale(state)
      const persistedScale = Number(state?.scale)
      if (Number.isFinite(persistedScale)) {
        handle.scale = clampDesktopScale(persistedScale, handle.maxScale)
        handle.initialScale = handle.scale
      }
      win.addEventListener('wheel', onWheel, { capture: true, passive: false })
      win.addEventListener('pointerup', () => {
        if (!ctx.state.dragStartedAt) return
        ctx.state.dragStartedAt = 0
        win.setTimeout(async () => {
          const after = await safeInvoke('get_stage_state')
          handle.lastStageState = after
          requestForceMask(0)
        }, 600)
      }, true)
      if (handle.bridge.available) void startCursorBridge()
      await startBus()
      startCompanionBridge()
      // Before mount(): `mount()` triggers `report_ready`, which makes the shell
      // re-send the persisted tier — the listener must already exist.
      await startFpsOverride()
      await startPanelBridge()
      await startCompactBridge()
      await mount()
      startFpsLoop()
      startWindowPauseLoop()
      // Evidence-only tier controls (localStorage flag), used by the Windows
      // verification harness to exercise idle/deep-idle without waiting for a
      // real 2-minute quiet period. Never exposed in production.
      try {
        if (win.localStorage && win.localStorage.getItem('live2d-fatfish.debug') === '1') {
          win.__FATFISH_DESKTOP_DEBUG__ = {
            setActivity(ms) {
              ctx.state.lastActivityAt = now() - Math.max(0, Number(ms) || 0)
              syncFps()
              return handle.fpsCap
            },
            state() {
              return {
                perf: handle.perf,
                fpsCap: handle.fpsCap,
                stagePaused: handle.stagePaused,
                pauseReason: handle.pauseReason,
                tier: handle.tier,
                tierFps: handle.tierFps,
                manualFps: handle.manualFps,
                callSource: handle.callSource,
                callHud: { ...handle.callHud },
                lastActivityAt: ctx.state.lastActivityAt,
                now: now(),
              }
            },
          }
        }
      } catch {}
    } else {
      handle.state = 'error'
      doc.documentElement.dataset.fatfishDesktop = 'error'
    }
  }

  if (handle.state !== 'ready' && handle.state !== 'error') {
    // A failed handshake is an error state the shell can report, not "idle":
    // the error layer is visible and the Stage was deliberately not mounted.
    handle.state = handle.lastError ? 'error' : 'idle'
    doc.documentElement.dataset.fatfishDesktop = handle.state
  }
  return handle
}

/** Auto-boot when loaded as a plain script (the built page does this). */
if (typeof window !== 'undefined' && typeof document !== 'undefined' && !window.__FATFISH_DESKTOP_BOOTED__) {
  window.__FATFISH_DESKTOP_BOOTED__ = true
  const start = () => {
    bootDesktop().catch(error => {
      const status = document.getElementById('fatfish-status')
      if (status) {
        status.textContent = `桌面舞台启动失败：${String(error?.message || error)}`
        status.dataset.tone = 'error'
        status.dataset.visible = 'true'
      }
      console.error('[fatfish-desktop] boot failed', error)
    })
  }
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', start, { once: true })
  } else {
    start()
  }
}
