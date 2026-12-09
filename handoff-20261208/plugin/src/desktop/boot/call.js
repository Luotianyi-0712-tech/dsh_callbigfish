/**
 * W6 · boot subsystem: call HUD state + the 1 Hz fallback poll.
 *
 * Moved verbatim out of `desktop-stage.js:2293-2416` (W6 Step 5). The SSE
 * `call` frame is the primary clock; while the bus is not open this polls
 * `GET /desktop/live2d/call` (same host clock, desktop cookie) three times
 * before standing down. Call reveal FX + the `data-fatfish-call*` dataset live
 * here too.
 */
import { callFromStatusPayload } from '../pure.js'
import { CALL_POLL_MAX_FAILURES, CALL_POLL_MS, CALL_STATUS_URL } from '../pure/constants.js'
import { CALL_FX_STYLE_ID, CALL_STAGE_CSS, playCallFx, shouldPlayCallFx } from '../../call-fx.js'

export function createCall(ctx, api) {
  const { win, doc, now, handle, timers, state } = ctx

  /**
   * S1: when the host call enters ringing/active, ask the shell to reveal the
   * fish. This only runs in the desktop stage (web pages have no Tauri bridge),
   * and `show_window` is idempotent; the last state guard avoids a 1 Hz storm.
   */
  function autoShowForCall(call) {
    const callState = String(call?.state || '').toLowerCase()
    const callish = callState === 'ringing' || callState === 'active' || callState === 'dialing' || callState === 'pending'
    if (!callish) { state.lastAutoShownCall = ''; return }
    if (state.lastAutoShownCall === callState) return
    state.lastAutoShownCall = callState
    void api.safeInvoke('show_window')
  }

  function stagePrefersReducedMotion() {
    try {
      const media = typeof win.matchMedia === 'function' ? win.matchMedia('(prefers-reduced-motion: reduce)') : null
      return media?.matches === true
    } catch {
      return false
    }
  }

  /** 接通前隐藏 + 接通特效的 CSS：桌面页自己注入一次（网页由通话对话框注入）。 */
  function ensureCallFxStyle() {
    if (!doc || !doc.head || typeof doc.createElement !== 'function') return false
    if (typeof doc.getElementById === 'function' && doc.getElementById(CALL_FX_STYLE_ID)) return true
    try {
      const style = doc.createElement('style')
      style.id = CALL_FX_STYLE_ID
      style.textContent = CALL_STAGE_CSS
      doc.head.appendChild(style)
      return true
    } catch {
      return false
    }
  }

  function mirrorCallDataset(call) {
    const root = doc?.documentElement
    if (!root || !root.dataset) return
    const state = call.state || 'idle'
    const previous = handle.mirroredCallState
    handle.mirroredCallState = state
    // 舞台只认两种 dataset：接通前藏起来（connecting），接通后交给特效与常态。
    const connecting = state === 'ringing' || state === 'dialing' || state === 'pending'
    root.dataset.fatfishCall = connecting ? 'connecting' : (state === 'active' ? 'active' : '')
    root.dataset.fatfishCallState = state
    root.dataset.fatfishCallSource = handle.callSource || ''
    const live = state === 'active' || state === 'ringing'
    root.dataset.fatfishCallSince = String(live && call.since ? call.since : '')
    // 「先乱码再成体」只在连接 → 接通的转场上播一次；mid-call 重连不重播。
    if (shouldPlayCallFx(previous, state, { reducedMotion: stagePrefersReducedMotion() })) {
      ensureCallFxStyle()
      handle.callFxAt = now()
      handle.callFxFrom = previous
      playCallFx({ doc, win, reducedMotion: false })
    }
  }

  /**
   * Local fallback for the call clock: `GET /desktop/live2d/call`, 1 Hz, only
   * while the SSE bus is not open. Same host clock as `op=session-status`
   * (`callService.state()`), but on the desktop route so the page never needs
   * the Web `/api` login. Three consecutive failures stop the poll (the bus
   * re-opening clears it) instead of hammering a dead host.
   */
  function callPollNeeded() {
    if (ctx.offlineMode) return false
    if (typeof win.fetch !== 'function') return false
    // A paused stage reads no clock; `startStageWork` calls `ensureCallPoll`.
    if (handle.stagePaused === true) return false
    return handle.busStatus !== 'open'
  }

  function ensureCallPoll() {
    if (!callPollNeeded()) {
      stopCallPoll()
      return false
    }
    if (timers.callPollTimer) return true
    timers.callPollFailures = 0
    timers.callPollTimer = win.setInterval(pollCallState, CALL_POLL_MS)
    void pollCallState()
    return true
  }

  function stopCallPoll() {
    if (!timers.callPollTimer) return false
    win.clearInterval(timers.callPollTimer)
    timers.callPollTimer = 0
    return true
  }

  async function pollCallState() {
    if (!callPollNeeded()) return null
    try {
      const response = await win.fetch(CALL_STATUS_URL, { credentials: 'same-origin', cache: 'no-store' })
      if (!response || !response.ok) throw new Error(`http-${response?.status || 0}`)
      let body = null
      try { body = await response.json() } catch { body = null }
      const call = callFromStatusPayload(body)
      if (!call) return null
      timers.callPollFailures = 0
      handle.callPollErrors = 0
      handle.callSource = 'poll'
      handle.callAt = now()
      handle.lastCall = call
      autoShowForCall(call)
      mirrorCallDataset(call)
      return call
    } catch (error) {
      timers.callPollFailures += 1
      handle.callPollErrors = timers.callPollFailures
      if (timers.callPollFailures >= CALL_POLL_MAX_FAILURES) {
        stopCallPoll()
        win.console?.warn?.(`[fatfish-desktop] call status poll stopped after ${timers.callPollFailures} failures (${String(error?.message || error)})`)
      }
      return null
    }
  }

  return {
    autoShowForCall,
    stagePrefersReducedMotion,
    ensureCallFxStyle,
    mirrorCallDataset,
    callPollNeeded,
    ensureCallPoll,
    stopCallPoll,
    pollCallState,
  }
}
