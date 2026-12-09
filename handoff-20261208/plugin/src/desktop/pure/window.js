/**
 * W6 · fixed window fit + compact (picture-in-picture) helpers.
 *
 * Moved verbatim out of `desktop-stage.js` (W6 Step 5).
 */
import {
  STAGE_COMPACT_MIN_SCALE,
  clampStageScale,
  compactScaleForWork,
} from '../../../shared/protocol.js'
import { DESKTOP_BASE_HEIGHT, DESKTOP_BASE_WIDTH, DESKTOP_SCALE_MAX } from './constants.js'
import { clampDesktopScale } from './live.js'

/** Window size for a scale — fixed base, never derived from model bounds. */
export function desktopFitSize(scale, max = DESKTOP_SCALE_MAX) {
  const s = clampDesktopScale(scale, max)
  return {
    width: Math.round(DESKTOP_BASE_WIDTH * s),
    height: Math.round(DESKTOP_BASE_HEIGHT * s),
  }
}

/* ------------------------------------------------------------------ */
/* R10 P3-B · compact (picture-in-picture) helpers                     */
/* ------------------------------------------------------------------ */

/**
 * §P3-B: shrunk scale / window size while a video is fullscreen.
 *
 * H3: the compact window used to be a fixed 220x300 (29 % of the work area on
 * this machine, 39 % on a 768-high screen). It is now a share of the work-area
 * height, so the picture-in-picture has the same visual weight on every screen;
 * `COMPACT_*` are the no-work-area fallbacks (kept for tests and the offline
 * boot path).
 */
export const COMPACT_SCALE = STAGE_COMPACT_MIN_SCALE
export const COMPACT_WIDTH = Math.round(DESKTOP_BASE_WIDTH * STAGE_COMPACT_MIN_SCALE)
export const COMPACT_HEIGHT = Math.round(DESKTOP_BASE_HEIGHT * STAGE_COMPACT_MIN_SCALE)

/**
 * Compact scale/size for a work-area height (falls back to `COMPACT_*`).
 *
 * The *box* carries the visual size (the desktop page renders the model into
 * the whole window), so the derived scale is deliberately below the normal
 * 0.6 floor: a 1080p@150% screen gets 0.28 (222 px of 800), i.e. the same
 * share of the work area as a 1600p screen instead of a third of it.
 */
export function desktopCompact(workHeightCss) {
  const known = Number(workHeightCss) > 0
  const scale = known ? compactScaleForWork(workHeightCss) : COMPACT_SCALE
  return {
    scale,
    width: known ? Math.round(DESKTOP_BASE_WIDTH * scale) : COMPACT_WIDTH,
    height: known ? Math.round(DESKTOP_BASE_HEIGHT * scale) : COMPACT_HEIGHT,
  }
}

/**
 * Parse one `fatfish://compact` payload (`{on,reason}` from the shell).
 * Returns `true`/`false` for a Boolean `on`, null for anything else.
 */
export function parseCompactEvent(value) {
  const payload = value && typeof value === 'object' ? value : {}
  if (payload.on === true) return true
  if (payload.on === false) return false
  return null
}

/**
 * The exact invoke sequence for entering/leaving compact, plus the saved fish
 * geometry to restore later. Pure so the order is unit-tested with a mock.
 *
 * Enter: `set_stage_scale(0.6)` then `fit_window(220,300)` (§P3-B).
 * Leave: `fit_window(saved.width, saved.height)` then
 *        `set_stage_scale(saved.scale)` — the shell anchors bottom-right with a
 *        96 px subtitle margin while `compact_active` is set.
 */
export function compactPlan({ on = false, scale = 1, saved = null, workHeightCss = 0 } = {}) {
  if (on === true) {
    const savedScale = clampDesktopScale(scale)
    const size = desktopFitSize(savedScale)
    const compact = desktopCompact(workHeightCss)
    return {
      saved: { scale: savedScale, width: size.width, height: size.height },
      calls: [
        // The shell's persisted zoom stays inside the 0.6–1.8 band: while
        // compact the window box (not the zoom) is what makes the fish small.
        { command: 'set_stage_scale', args: { scale: clampDesktopScale(compact.scale) } },
        { command: 'fit_window', args: { width: compact.width, height: compact.height } },
      ],
    }
  }
  if (!saved) return { saved: null, calls: [] }
  return {
    saved: null,
    calls: [
      { command: 'fit_window', args: { width: saved.width, height: saved.height } },
      { command: 'set_stage_scale', args: { scale: saved.scale } },
    ],
  }
}

/**
 * Idempotent compact switch. `bootDesktop` wires the real invoke/dataset/paint;
 * tests drive it with a mock and assert call order + dedupe.
 */
export function createCompactApplier({
  invoke,
  getScale = () => 1,
  getWorkHeightCss = () => 0,
  setDataset = () => {},
  isPanelOpen = () => false,
  closePanel = async () => {},
  onApplied = () => {},
} = {}) {
  let compact = false
  let saved = null
  let applying = false

  async function apply(on) {
    const want = on === true
    // Same state (or an in-flight switch) is ignored: the shell re-sends.
    if (want === compact || applying) return false
    applying = true
    try {
      if (want) {
        // The panel owns the window while open; close it before shrinking.
        if (isPanelOpen()) await closePanel()
        // H3: compact keeps the same share of the work area on every screen.
        const plan = compactPlan({ on: true, scale: getScale(), workHeightCss: getWorkHeightCss() })
        saved = plan.saved
        compact = true
        try { setDataset('on') } catch {}
        for (const call of plan.calls) await invoke(call.command, call.args)
      } else {
        const plan = compactPlan({ on: false, saved })
        for (const call of plan.calls) await invoke(call.command, call.args)
        compact = false
        saved = null
        try { setDataset('off') } catch {}
      }
      onApplied(compact)
      return true
    } finally {
      applying = false
    }
  }

  return {
    apply,
    get compact() { return compact },
    get saved() { return saved },
    get applying() { return applying },
  }
}
