/**
 * W6 · synthetic pointer moves for the Tauri `fatfish://cursor` bridge.
 *
 * Moved verbatim out of `desktop-stage.js` (W6 Step 5).
 */
import { UI_TARGET_SELECTOR } from './constants.js'

export function targetIsUi(target) {
  try {
    return Boolean(target && typeof target.closest === 'function' && target.closest(UI_TARGET_SELECTOR))
  } catch {
    return false
  }
}

/**
 * Dispatch a synthetic `pointermove` **on the window itself** for the Tauri
 * `fatfish://cursor` bridge.
 *
 * The old code dispatched on `document.elementFromPoint()`; on real Windows the
 * capture-phase listeners saw it but the Stage's bubble-phase `useHoverZone`
 * listener did not update (a capture listener in between can swallow the
 * bubble, and a real desktop window is `pointer-events:none` for most of its
 * area anyway). A `Window` target reaches both capture and bubble listeners.
 *
 * UI targets are still excluded: if the topmost element at (x,y) is a button or
 * other chrome, we skip the synthetic move instead of hovering the stage under
 * the cursor. Returns the event (or null) for tests/diagnostics.
 */
export function dispatchSyntheticPointerMove({ win = null, doc = null, x, y } = {}) {
  if (!win || !doc) return null
  const px = Number(x)
  const py = Number(y)
  if (!Number.isFinite(px) || !Number.isFinite(py)) return null
  const topmost = typeof doc.elementFromPoint === 'function' ? doc.elementFromPoint(px, py) : null
  if (topmost && targetIsUi(topmost)) return null
  const Ctor = typeof win.PointerEvent === 'function' ? win.PointerEvent : win.MouseEvent
  if (typeof Ctor !== 'function') return null
  let event
  try {
    event = new Ctor('pointermove', {
      bubbles: true,
      cancelable: true,
      composed: true,
      clientX: px,
      clientY: py,
      pointerId: 1,
      pointerType: 'mouse',
      isPrimary: true,
      buttons: 0,
    })
  } catch {
    return null
  }
  try {
    win.dispatchEvent(event)
  } catch {
    return null
  }
  return event
}
