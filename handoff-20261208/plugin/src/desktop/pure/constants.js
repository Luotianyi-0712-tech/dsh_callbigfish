/**
 * W6 · desktop-page constants (entry + boot modules read these).
 *
 * Moved verbatim out of `desktop-stage.js` (W6 Step 5). URLs, timing
 * constants and the frozen window geometry are the single source for the entry
 * and every boot subsystem.
 */
import { MODEL_FILE_NAME } from '../../../shared/model-file.js'
import {
  STAGE_BASE_HEIGHT,
  STAGE_BASE_WIDTH,
  STAGE_SCALE_MAX,
  STAGE_SCALE_MIN,
  STAGE_SCALE_STEP,
} from '../../../shared/protocol.js'

/* ------------------------------------------------------------------ */
/* constants                                                           */
/* ------------------------------------------------------------------ */

export const API_PREFIX = '/api/live2d-fatfish'
export const DESKTOP_PREFIX = '/desktop/live2d'
export const DESKTOP_MODEL_PREFIX = `${DESKTOP_PREFIX}/model`
// H30: the URL is the stable ASCII name; the host resolves it to the file that
// exists (ASCII first, then the shipped `大肥鱼.model3.json`).
export const MODEL_FILE = MODEL_FILE_NAME
export const MODEL_URL = `${DESKTOP_MODEL_PREFIX}/${encodeURIComponent(MODEL_FILE)}`
export const CORE_URL = `${DESKTOP_PREFIX}/core`
export const AUTH_URL = `${DESKTOP_PREFIX}/auth`
export const INFO_URL = `${DESKTOP_PREFIX}/info`
export const STREAM_URL = `${DESKTOP_PREFIX}/stream`
export const INTERACTION_URL = `${DESKTOP_PREFIX}/interaction`
export const SCREEN_FRAME_URL = `${DESKTOP_PREFIX}/screen-frame`
export const COMPANION_MUSIC_URL = `${DESKTOP_PREFIX}/companion/music`
export const COMPANION_DND_URL = `${DESKTOP_PREFIX}/companion/dnd`
/** Call HUD fallback poll (SSE `call` frames are the primary clock). */
export const CALL_STATUS_URL = `${DESKTOP_PREFIX}/call`
export const CALL_POLL_MS = 1000
export const CALL_POLL_MAX_FAILURES = 3
/** Companion music / DND polling cadence (contract §10: desktop page every 5 s). */
export const SMTC_POLL_MS = 5000

/** Frozen desktop window size at scale 1 (CSS px, `shared/protocol.js`). The
 * shell pins the bottom right corner and grows the window to the upper-left;
 * the Stage fills it. H1: the page, the shell bootstrap and `tauri.conf.json`
 * all read 640x800 from one constant instead of 640x900/640x800/720x900. */
export const DESKTOP_BASE_WIDTH = STAGE_BASE_WIDTH
export const DESKTOP_BASE_HEIGHT = STAGE_BASE_HEIGHT
export const DESKTOP_SCALE_MIN = STAGE_SCALE_MIN
/** Hard cap; the effective cap is `desktopMaxScale(workHeightCss)` (H2). */
export const DESKTOP_SCALE_MAX = STAGE_SCALE_MAX
export const DESKTOP_SCALE_STEP = STAGE_SCALE_STEP
/** Host protocol this page speaks (`info.protocol`). */
export const DESKTOP_PROTOCOL = 1

export const FIT_DEBOUNCE_MS = 250
export const RESIZE_DEBOUNCE_MS = 300
/** Ignore ResizeObserver echoes this long after our own `fit_window`. */
export const RESIZE_QUIET_MS = 500
/** Sliding-window refit budget: cross-screen/DPI/taskbar changes must be able
 * to refit again, but a persistent mismatch must not loop fit→resize→fit. */
export const REFIT_WINDOW_MS = 5000
export const REFIT_MAX = 3
export const FORCE_MASK_DELAY_MS = 150
export const READY_TIMEOUT_MS = 30000
export const CORE_TIMEOUT_MS = 15000
export const CURSOR_EVENT = 'fatfish://cursor'
export const UI_TARGET_SELECTOR = 'button, input, textarea, select, a, [role="button"], [contenteditable="true"], [data-fatfish-ui]'
export const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'
