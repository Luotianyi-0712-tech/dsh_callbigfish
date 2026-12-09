/**
 * W6 · boot subsystem: alpha mask loop.
 *
 * Moved verbatim out of `desktop-stage.js:1875-1980` (W6 Step 5). Reads the
 * renderer mask from `__FATFISH_DEBUG__.mask(force)` and pushes
 * `update_mask`; the diagnostic canvas sample never feeds the hit test.
 */
import { MASK_INTERVAL_MS } from '../../../shared/protocol.js'
import { maskPayloadFrom } from '../pure.js'

export function createMask(ctx, api) {
  const { win, doc, now, handle, timers } = ctx

  /* ---------------- alpha mask loop ---------------- */

  let maskDiagLogged = false

  /**
   * The renderer mask is exposed by B1 as `__FATFISH_DEBUG__.mask(force)`.
   * The old `__FATFISH_DEBUG__.renderer()` returns a snapshot, so it is only
   * accepted when a build exposes the renderer object itself.
   */
  function readRendererMask(force) {
    const debug = win.__FATFISH_DEBUG__
    if (!debug) return null
    if (typeof debug.mask === 'function') {
      try {
        const mask = debug.mask(force)
        if (mask) {
          handle.maskSource = 'debug.mask'
          return mask
        }
      } catch (error) {
        api.warnInvoke('mask', error)
      }
    }
    try {
      const renderer = debug.renderer?.()
      if (renderer && typeof renderer.getAlphaMask === 'function') {
        const mask = renderer.getAlphaMask(force)
        if (mask) {
          handle.maskSource = 'renderer.getAlphaMask'
          return mask
        }
      }
    } catch (error) {
      api.warnInvoke('mask-renderer', error)
    }
    return null
  }

  /**
   * Diagnostic-only canvas sampling (never feeds `update_mask`): it proves the
   * canvas is readable when `__FATFISH_DEBUG__.mask` is missing, and gives the
   * verifier a concrete reason in the error/log. Production hit-testing must
   * come from the renderer mask per WBS §3.2.
   */
  function sampleMaskDiagnostic() {
    try {
      const canvas = doc.querySelector('#live2d-fatfish-stage canvas')
      if (!canvas || !canvas.width || !canvas.height) return null
      const width = Math.max(1, Math.round(Math.min(180, canvas.width)))
      const ratio = width / Math.max(1, canvas.width)
      const height = Math.max(1, Math.round(canvas.height * ratio))
      const off = doc.createElement('canvas')
      off.width = width
      off.height = height
      const ctx = off.getContext('2d', { willReadFrequently: true })
      if (!ctx) return null
      ctx.drawImage(canvas, 0, 0, width, height)
      const data = ctx.getImageData(0, 0, width, height).data
      let opaque = 0
      for (let i = 0; i < width * height; i += 1) if (data[i * 4 + 3] > 0) opaque += 1
      const rect = canvas.getBoundingClientRect()
      return { width, height, opaque, bounds: { x: rect.left, y: rect.top, width: rect.width, height: rect.height } }
    } catch {
      return null
    }
  }

  function maskTick() {
    // Companion 2.0: a paused stage reads no pixels at all.
    if (doc.hidden || handle.stagePaused === true) return
    const force = timers.forceMaskOnce
    timers.forceMaskOnce = false
    const mask = readRendererMask(force)
    if (mask) {
      const payload = maskPayloadFrom(mask, Number(win.devicePixelRatio) || 1)
      if (payload) {
        handle.maskAt = now()
        handle.maskCount += 1
        void api.safeInvoke('update_mask', payload)
      }
      return
    }
    if (maskDiagLogged) return
    maskDiagLogged = true
    const fallback = sampleMaskDiagnostic()
    handle.maskFallback = fallback
    win.console?.warn?.(
      '[fatfish-desktop] __FATFISH_DEBUG__.mask(force) is unavailable; alpha hit-testing cannot be fed. ' +
      `Diagnostic canvas sample: ${fallback ? `${fallback.bounds.width}x${fallback.bounds.height} css, opaque=${fallback.opaque}` : 'unreadable'}`,
    )
  }

  function startMaskLoop() {
    if (timers.maskInterval) return
    maskTick()
    timers.maskInterval = win.setInterval(maskTick, MASK_INTERVAL_MS)
  }

  /** Companion 2.0: halt the 4 Hz alpha sampler while the window is hidden. */
  function stopMaskLoop() {
    if (!timers.maskInterval) return false
    win.clearInterval(timers.maskInterval)
    timers.maskInterval = 0
    return true
  }

  return { readRendererMask, sampleMaskDiagnostic, maskTick, startMaskLoop, stopMaskLoop }
}
