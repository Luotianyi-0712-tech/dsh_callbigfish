/**
 * W6 · boot subsystem: fps policy loops.
 *
 * Moved verbatim out of `desktop-stage.js:2055-2193` (W6 Step 5). The pure cap
 * decision lives in `perf.js`/`desktopFpsCap`; this file owns the 1 Hz resync,
 * the tray tier listener and the legacy manual-fps migration.
 */
import { DEFAULT_PERF } from '../../perf.js'
import { applyFpsPayloadToHandle, desktopFpsCap, fpsTierLabel } from '../pure.js'

export function createFps(ctx, api) {
  const { win, doc, now, handle, timers, state } = ctx

  /* ---------------- fps policy ---------------- */


  function currentFps() {
    return desktopFpsCap({
      handle,
      // Companion 2.0: hidden = 0. `syncStagePause` owns *when* the stage is
      // paused (shell window hidden → WebView2 may not report `document.hidden`),
      // so the cap can never disagree with the ticker that is actually stopped.
      hidden: handle.stagePaused === true,
      idleMs: now() - state.lastActivityAt,
      perf: handle.perf || DEFAULT_PERF,
    })
  }


  function syncFps() {
    const next = currentFps()
    // §4 evidence: the tier label and the legacy override are always readable,
    // even when the numeric cap did not change.
    doc.documentElement.dataset.fatfishFpsTier = fpsTierLabel(handle)
    doc.documentElement.dataset.fatfishManualFps = String(handle.manualFps)
    if (next === handle.fpsCap) return
    handle.fpsCap = next
    doc.documentElement.dataset.fatfishFps = String(next)
    api.renderStage()
  }

  /**
   * R10 §4 migration: the retired 6-item tray persisted `fatfish.manualFps`.
   * A stale value must never cap the stage again (the field FAIL: a leftover
   * "10" kept `data-fatfish-fps=10` after the 3-tier tray shipped).
   */
  function clearLegacyManualFps(announce = false) {
    try {
      const storage = win.localStorage
      if (!storage) return false
      const legacy = storage.getItem('fatfish.manualFps')
      if (legacy == null) return false
      storage.removeItem('fatfish.manualFps')
      if (announce) {
        win.console?.info?.(
          `[fatfish-desktop] removed legacy fatfish.manualFps=${legacy}; the tray fps tier owns the cap`,
        )
      }
      return true
    } catch {
      return false
    }
  }

  /** Apply one shell payload (tier/auto/legacy numeric) and resync the stage. */
  function applyFpsPayload(payload) {
    const result = applyFpsPayloadToHandle(handle, payload)
    if (!result.applied) return result
    if (result.kind === 'tier') clearLegacyManualFps(false)
    syncFps()
    return result
  }

  function startFpsLoop() {
    // Companion 2.0: a page that *itself* reports hidden pauses in the same
    // beat (browser tab / smoke page); the shell window is polled separately.
    doc.addEventListener('visibilitychange', () => {
      api.syncStagePause()
      syncFps()
    })
    timers.fpsTimer = win.setInterval(syncFps, 1000)
    api.syncStagePause()
    syncFps()
  }

  /**
   * Tray "帧率档位" (§4): `{mode:'tier', tier, fps}` selects 省电 15 / 均衡 30 /
   * 性能 60; the legacy `{mode:'auto'}` and numeric payloads stay supported.
   *
   * Must be registered *before* `mount()`: the first `report_ready` makes the
   * shell re-send the persisted tier, and a listener attached later would miss
   * it (that race is why a restart could show the wrong cap).
   */
  async function startFpsOverride() {
    // Migration: delete the retired manual override instead of honoring it.
    clearLegacyManualFps(true)
    const listen = win.__TAURI__ && win.__TAURI__.event && win.__TAURI__.event.listen
    if (typeof listen !== 'function') return
    try {
      await listen('fatfish://fps', event => {
        const payload = event && event.payload && typeof event.payload === 'object' ? event.payload : {}
        applyFpsPayload(payload)
      })
    } catch {}
  }

  return {
    currentFps,
    syncFps,
    clearLegacyManualFps,
    applyFpsPayload,
    startFpsLoop,
    startFpsOverride,
  }
}
