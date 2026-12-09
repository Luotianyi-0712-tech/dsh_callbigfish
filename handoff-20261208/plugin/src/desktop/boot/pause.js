/**
 * W6 · boot subsystem: shell visibility → pause/resume.
 *
 * Moved verbatim out of `desktop-stage.js:2194-2292` (W6 Step 5). The decision
 * is the pure `stagePauseState`; this file performs the transition (cap 0,
 * stop the page loops, dispatch `fatfish-stage-pause`, one forced mask).
 */
import { DEFAULT_PERF, stagePauseState } from '../../perf.js'
import { clampDesktopScale } from '../pure.js'

export function createPause(ctx, api) {
  const { win, doc, now, handle, timers, state } = ctx

  /* ---------------- shell visibility -> pause/resume ---------------- */

  /**
   * Companion 2.0 · the single pause switch ("隐藏 = 停止计算").
   *
   * Inputs: `handle.windowShown` (Tauri `window_state`, polled every 500 ms) and
   * `document.hidden`. The decision itself is pure (`stagePauseState` in
   * perf.js); this function only performs the transition:
   *
   *   pause  → `fpsCap=0` (evidence: `data-fatfish-fps="0"`), page-side work
   *            loops stop, and `fatfish-stage-pause {paused:true}` makes
   *            `Stage` cancel its rAF clock + `renderer.setPaused(true)` stop the
   *            PIXI ticker (physics/mouth/lip-sync included).
   *   resume → `syncFps()` returns to the live tier, then the same event with
   *            `paused:false` restarts the clock, and one forced alpha frame is
   *            pushed in the same beat so the shell's hit test is never stale.
   *
   * Ordering on resume matters: the cap is re-applied *before* the event, so the
   * ticker starts already capped at the current tier instead of at the paused
   * fallback.
   */
  function syncStagePause() {
    const verdict = stagePauseState({
      perf: handle.perf || DEFAULT_PERF,
      windowShown: handle.windowShown,
      docHidden: doc.hidden === true,
    })
    const paused = verdict.paused === true
    const flag = paused ? 'true' : 'false'
    if (doc.documentElement.dataset.fatfishStagePaused !== flag) {
      doc.documentElement.dataset.fatfishStagePaused = flag
      // Also mirror onto the flag `Stage` writes, so diagnostics read the same
      // truth even if the Stage failed to mount.
      doc.documentElement.dataset.fatfishPaused = flag
    }
    if (paused === handle.stagePaused) return paused
    handle.stagePaused = paused
    handle.pauseReason = paused ? verdict.reason : null
    if (paused) {
      stopStageWork()
      dispatchStagePause(paused)
      api.syncFps()
    } else {
      api.syncFps()
      startStageWork()
      dispatchStagePause(paused)
    }
    return paused
  }

  function dispatchStagePause(paused) {
    try {
      win.dispatchEvent(new win.CustomEvent('fatfish-stage-pause', {
        detail: { paused, reason: handle.pauseReason },
      }))
      return true
    } catch (error) {
      // `Stage` is the only consumer; losing the event would leave the ticker
      // running, so surface it instead of failing silently.
      win.console?.warn?.(`[fatfish-desktop] fatfish-stage-pause dispatch failed: ${String(error?.message || error)}`)
      return false
    }
  }

  /** Halt every page-owned loop; `Stage` halts its own clock off the event. */
  function stopStageWork() {
    api.stopMaskLoop()
    api.stopHoverSync()
    // Nothing reads the call clock while the window is hidden: the fallback
    // poll stops too (it is restarted on resume).
    api.stopCallPoll()
  }

  /** Restart the loops and force one correct alpha frame immediately. */
  function startStageWork() {
    api.ensureCallPoll()
    if (handle.state !== 'ready' && handle.state !== 'offline') return
    // Resume must not wait for the next 250 ms mask tick, or the shell's hit
    // test stays stale/transparent for up to a quarter second after a show.
    api.requestForceMask(0)
    if (timers.maskInterval) api.maskTick()
    else api.startMaskLoop()
    api.startHoverSync()
  }

  async function syncWindowPause() {
    if (!handle.bridge || !handle.bridge.hasInvoke) return
    let shown = true
    try {
      // `state` here is the shell payload (the boot context is `ctx.state`).
      let state = await api.safeInvoke('window_state')
      // v1 command serialises to a JSON string; accept both shapes.
      if (typeof state === 'string') {
        try { state = JSON.parse(state) } catch { state = null }
      }
      if (state && typeof state.visible === 'boolean') shown = state.visible
      // §P3-B / §P2-C fallback: the shell also reports these flags every poll,
      // so a CDP-invoked set_panel_mode/set_compact is reflected in the page.
      if (state && typeof state === 'object') {
        if (typeof state.compact === 'boolean') void ctx.state.compact.apply(state.compact)
        if (typeof state.panelOpen === 'boolean') api.syncPanelFromShell(state.panelOpen)
        // H2: a monitor/DPI change moves the derived cap; the observer loop
        // refits a window that is now taller than the work area.
        if (api.syncMaxScale(state)) handle.scale = clampDesktopScale(handle.scale, handle.maxScale)
      }
    } catch {
      return
    }
    handle.windowShown = shown
    syncStagePause()
  }

  function startWindowPauseLoop() {
    void syncWindowPause()
    timers.windowPauseTimer = win.setInterval(syncWindowPause, 500)
  }

  return { syncStagePause, dispatchStagePause, stopStageWork, startStageWork, syncWindowPause, startWindowPauseLoop }
}
