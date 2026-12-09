/**
 * W6 · pure desktop-page helpers, re-exported for the entry and Node tests.
 *
 * W6 Step 5 moved the 1,000-line pure half of `desktop-stage.js` here. The
 * split keeps every module under 400 lines; `desktop-stage.js` re-exports this
 * facade so the 41-export surface is byte-for-byte the same as before.
 */

export {
  DESKTOP_BASE_HEIGHT,
  DESKTOP_BASE_WIDTH,
  DESKTOP_PROTOCOL,
  DESKTOP_SCALE_MAX,
  DESKTOP_SCALE_MIN,
  DESKTOP_SCALE_STEP,
} from './pure/constants.js'

export { OFFLINE_INFO, resolveOfflineConfig } from './pure/offline.js'

export {
  loadCubismCore,
  patchAssetNetwork,
  rewriteAssetUrl,
} from './pure/assets.js'

export {
  applyFpsPayloadToHandle,
  callFromStatusPayload,
  clampDesktopScale,
  createRefitBudget,
  desktopFpsCap,
  desktopMaxScale,
  fpsTierLabel,
  nextDesktopLiveState,
  nextDesktopScale,
  readWorkHeightCss,
} from './pure/live.js'

export {
  CAPTURE_VISIBLE_NOTICE,
  captureNotice,
  detectSurfacePlatform,
  noteCapturePolicy,
} from './pure/surface.js'

export {
  COMPACT_HEIGHT,
  COMPACT_SCALE,
  COMPACT_WIDTH,
  compactPlan,
  createCompactApplier,
  desktopCompact,
  desktopFitSize,
  parseCompactEvent,
} from './pure/window.js'

export { bytesToBase64, maskPayloadFrom } from './pure/mask.js'

export {
  createCompanionBridge,
  dndBody,
  musicBody,
  screenFrameBody,
} from './pure/companion.js'

export { dispatchSyntheticPointerMove } from './pure/pointer.js'
