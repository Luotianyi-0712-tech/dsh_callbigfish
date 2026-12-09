/**
 * W6 · boot subsystem: window scale / fit.
 *
 * Moved verbatim out of `desktop-stage.js:1747-1873` (W6 Step 5). Owns the
 * debounced fit, the refit budget (P2-1), the resize observer loop and the
 * forced-mask flag the fit invalidates.
 */
import { clampDesktopScale, desktopFitSize, desktopMaxScale, nextDesktopScale, readWorkHeightCss } from '../pure.js'
import { FIT_DEBOUNCE_MS, FORCE_MASK_DELAY_MS, RESIZE_DEBOUNCE_MS, RESIZE_QUIET_MS } from '../pure/constants.js'
import { targetIsUi } from '../pure/pointer.js'

export function createFit(ctx, api) {
  const { win, doc, now, handle, timers, state } = ctx

  /* ---------------- window scale / fit ---------------- */


  function requestForceMask(delay = 0) {
    win.clearTimeout(timers.forceMaskTimer)
    if (delay > 0) {
      timers.forceMaskTimer = win.setTimeout(() => { timers.forceMaskOnce = true }, delay)
    } else {
      timers.forceMaskOnce = true
    }
  }

  function windowMatches(size) {
    const w = Number(win.innerWidth)
    const h = Number(win.innerHeight)
    return Number.isFinite(w) && Number.isFinite(h) &&
      Math.abs(w - size.width) <= 2 && Math.abs(h - size.height) <= 2
  }

  /**
   * H2: refresh the per-screen scale cap from the shell's work area (or the
   * WebView's `screen.availHeight` before the first answer). Returns true when
   * the cap moved, so the caller can refit a now-too-large window.
   */
  function syncMaxScale(shellState = null) {
    const height = readWorkHeightCss(win, shellState)
    if (!(height > 0)) return false
    const next = desktopMaxScale(height)
    handle.workHeightCss = height
    if (Math.abs(next - handle.maxScale) < 1e-9) return false
    handle.maxScale = next
    doc.documentElement.dataset.fatfishMaxScale = String(next)
    return true
  }

  async function applyFit(reason) {
    const compact = state.compact
    // §P3-B: compact owns the window geometry; UI fits must wait until it ends.
    if (compact.compact) return null
    const nextScale = clampDesktopScale(handle.pendingScale ?? handle.scale, handle.maxScale)
    const size = desktopFitSize(nextScale, handle.maxScale)
    handle.scale = nextScale
    handle.pendingScale = null
    handle.wheelCommits = reason === 'wheel' ? handle.wheelCommits + 1 : handle.wheelCommits
    // H1: a fit that already matches the window is not a resize. Skipping it
    // removes the start-up no-op `fit_window` (and its ResizeObserver echo).
    const matches = windowMatches(size)
    if (!matches) {
      // Any resize caused by our own fit must not re-enter the observer.
      timers.suppressResizeUntil = now() + RESIZE_QUIET_MS
    } else {
      handle.fitSkipped += 1
    }
    const result = matches
      ? { skipped: 'size-matches', ...size }
      : await api.safeInvoke('fit_window', { width: size.width, height: size.height })
    handle.fitted += 1
    handle.lastFit = { at: now(), reason, size, scale: nextScale, result }
    await api.safeInvoke('set_stage_scale', { scale: nextScale })
    // Resize changed the canvas/bounds: the previous mask rect is stale.
    requestForceMask(FORCE_MASK_DELAY_MS)
    doc.documentElement.dataset.fatfishScale = String(nextScale)
    return result
  }

  function scheduleFit(reason) {
    win.clearTimeout(timers.fitTimer)
    timers.fitTimer = win.setTimeout(() => {
      timers.fitTimer = 0
      void applyFit(reason)
    }, FIT_DEBOUNCE_MS)
  }

  function onWheel(event) {
    const compact = state.compact
    // §P3-B: no wheel scaling while compact (the shell owns the small window).
    if (!event || event.ctrlKey || compact.compact) return
    if (targetIsUi(event.target)) return
    event.preventDefault?.()
    event.stopPropagation?.()
    event.stopImmediatePropagation?.()
    const base = handle.pendingScale ?? handle.scale
    const next = nextDesktopScale(base, event.deltaY, handle.maxScale)
    handle.pendingScale = next
    handle.lastActivityAt = now()
    scheduleFit('wheel')
  }

  function startFitObservers() {
    const loop = () => {
      // Our own fit just resized the window: ignore the echo.
      if (now() < timers.suppressResizeUntil) return
      // H2: a monitor/DPI change also moves the derived cap; a persisted 1.8
      // on a shorter screen must be folded down before the window is measured.
      const capMoved = syncMaxScale()
      if (capMoved) handle.scale = clampDesktopScale(handle.scale, handle.maxScale)
      // Sliding window instead of a permanent one-shot: monitor/DPI/taskbar
      // changes later in the session can re-fit, at a bounded rate.
      if (!ctx.refitBudget.allow()) return
      const target = desktopFitSize(handle.scale, handle.maxScale)
      if (windowMatches(target)) return
      win.clearTimeout(timers.resizeTimer)
      timers.resizeTimer = win.setTimeout(() => {
        timers.resizeTimer = 0
        if (now() < timers.suppressResizeUntil) return
        if (!ctx.refitBudget.allow()) return
        if (windowMatches(desktopFitSize(handle.scale, handle.maxScale))) return
        ctx.refitBudget.note()
        handle.resizeFits += 1
        void applyFit('resize')
      }, RESIZE_DEBOUNCE_MS)
    }
    const Observer = win.ResizeObserver
    if (typeof Observer === 'function') {
      try {
        const observer = new Observer(loop)
        observer.observe(doc.documentElement)
        handle.resizeObserver = true
      } catch {}
    }
    win.visualViewport?.addEventListener?.('resize', loop)
    win.addEventListener('resize', loop)
  }

  return {
    requestForceMask,
    windowMatches,
    syncMaxScale,
    applyFit,
    scheduleFit,
    onWheel,
    startFitObservers,
  }
}
