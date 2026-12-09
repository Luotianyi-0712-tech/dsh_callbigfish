/**
 * W6 · boot subsystem: cursor bridge, hover fallback and interactions.
 *
 * Moved verbatim out of `desktop-stage.js:1982-2095` (W6 Step 5). The Tauri
 * `fatfish://cursor` events become synthetic pointer moves; hover is also
 * sampled at 5 Hz because a capture listener can swallow the bubble. Drag and
 * tap/stroke notices are reported to the host.
 */
import { dispatchSyntheticPointerMove } from '../pure.js'
import { CURSOR_EVENT, FORCE_MASK_DELAY_MS, INTERACTION_URL } from '../pure/constants.js'

export function createCursor(ctx, api) {
  const { win, doc, now, handle, timers, state } = ctx

  /* ---------------- cursor bridge (passthrough) ---------------- */


  function syntheticPointerMove(x, y) {
    if (doc.hidden || handle.stagePaused === true) return
    dispatchSyntheticPointerMove({ win, doc, x, y })
  }

  /* ---------------- hover fallback (passthrough) ---------------- */

  // `useHoverZone` listens on window bubble; even with the window-target fix a
  // future capture listener could still stop the bubble. As a belt-and-braces
  // path the page samples `__FATFISH_DEBUG__.region(x,y)` at 5 Hz and drives
  // the same `hover(zone)` state machine directly. Only the desktop shell has
  // cursor events, so this timer only runs when the Tauri bridge exists.
  let lastHoverZone = null

  function syncHoverFromCursor() {
    if (doc.hidden || handle.stagePaused === true) return
    const debug = win.__FATFISH_DEBUG__
    if (!debug || typeof debug.region !== 'function') return
    let zone = null
    try {
      const value = debug.region(state.lastCursor.x, state.lastCursor.y)
      zone = typeof value === 'string' && value ? value : null
    } catch {
      zone = null
    }
    if (zone === lastHoverZone) return
    lastHoverZone = zone
    handle.hoverZone = zone
    handle.hoverSyncAt = now()
    try {
      debug.hover?.(zone)
    } catch (error) {
      api.warnInvoke('hover-sync', error)
    }
  }

  function startHoverSync() {
    if (!handle.bridge.available || timers.hoverSyncTimer) return
    timers.hoverSyncTimer = win.setInterval(syncHoverFromCursor, 200)
  }

  /** Companion 2.0: halt the 5 Hz hover sampler while the window is hidden. */
  function stopHoverSync() {
    if (!timers.hoverSyncTimer) return false
    win.clearInterval(timers.hoverSyncTimer)
    timers.hoverSyncTimer = 0
    return true
  }

  async function startCursorBridge() {
    if (!ctx.runtime.listen) return false
    if (ctx.runtime.unlistenCursor) return true
    try {
      ctx.runtime.unlistenCursor = await ctx.runtime.listen(CURSOR_EVENT, event => {
        const data = event && typeof event === 'object' && event.payload && typeof event.payload === 'object'
          ? event.payload
          : event
        const x = Number(data?.x)
        const y = Number(data?.y)
        if (!Number.isFinite(x) || !Number.isFinite(y)) return
        state.lastCursor = { x, y }
        handle.cursorEvents += 1
        syntheticPointerMove(x, y)
      })
      handle.cursorListening = true
      return true
    } catch (error) {
      api.warnInvoke('cursor-listen', error)
      return false
    }
  }

  /* ---------------- drag + interaction telemetry ---------------- */


  function onWindowDrag() {
    handle.drags += 1
    state.dragStartedAt = now()
    state.lastActivityAt = now()
    void api.safeInvoke('start_drag')
    // The window may start moving immediately; refresh the mask after it moves.
    api.requestForceMask(FORCE_MASK_DELAY_MS)
  }

  async function postInteraction(payload, retried = false) {
    // R10 M6: the offline stage has no interaction route; local reactions only.
    if (ctx.offlineMode) return null
    try {
      const response = await win.fetch(INTERACTION_URL, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        credentials: 'same-origin',
        cache: 'no-store',
        body: JSON.stringify({ ...payload, at: now(), from: 'desktop' }),
      })
      if (response.status === 401 && !retried) {
        // P2-6: expired cookie → renew once, then replay this report exactly.
        const renewed = await api.reauthenticate('POST /interaction 401')
        if (!renewed) return
        return postInteraction(payload, true)
      }
      if (!response.ok) throw new Error(`HTTP ${response.status}`)
      handle.interactionsPosted += 1
      if (handle.lastError?.key === 'interaction') api.clearError('interaction')
    } catch (error) {
      api.warnInvoke('interaction-post', error)
    }
  }

  return {
    syntheticPointerMove,
    syncHoverFromCursor,
    startHoverSync,
    stopHoverSync,
    startCursorBridge,
    onWindowDrag,
    postInteraction,
  }
}
