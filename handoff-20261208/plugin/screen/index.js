/**
 * N5 · Screen module entry (browser-safe).
 *
 * Import this barrel from the DSH client. The Host OCR adapter is Node-only
 * and intentionally not re-exported here: `import { createScreenOcr } from
 * './screen/ocr.js'` on the Host side, and `createRemoteOcr` from
 * `./screen/ocr-client.js` in the browser.
 *
 * Frozen interface: docs/N4-N6-WBS.md §3.5.
 */

export {
  createScreenCapture,
  FRAME_W as CAPTURE_FRAME_W,
  FRAME_H as CAPTURE_FRAME_H,
  REQUESTED_FRAME_RATE,
} from './capture.js'

export {
  FRAME_W,
  FRAME_H,
  DEFAULT_SCENE_THRESHOLD,
  DEFAULT_KEYFRAME_MS,
  downscaleGray,
  toGray,
  scoreFrame,
  sceneChange,
  pickKeyframes,
  createScreenState,
  createScreenPipeline,
} from './pipeline.js'

export {
  parseSrt,
  parseTimestamp,
  alignSrt,
  spoilerGate,
  isSpoilerSafe,
  createSpoilerGate,
  SPOILER_MODES,
} from './srt.js'

export { SPOILER_POLICY, assertNoSpoilers } from './spoiler.js'

export { createRemoteOcr, DEFAULT_OCR_ENDPOINT } from './ocr-client.js'

export const SCREEN_MODULE_VERSION = 1
