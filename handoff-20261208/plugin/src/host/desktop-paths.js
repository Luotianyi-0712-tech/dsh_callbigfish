/*
 * Frozen desktop surface contract: the path table, the protocol generation and
 * the body caps. The shell asserts these on /info, so they are constants.
 */
import { PROTOCOL_VERSION } from '../../shared/protocol.js'

/* ==================================================================== */
/* W2 · desktop surface `/desktop/live2d/*`                             */
/* ==================================================================== */

const DESKTOP_PREFIX = '/desktop/live2d'
const DESKTOP_PATHS = Object.freeze({
  stage: `${DESKTOP_PREFIX}/stage`,
  app: `${DESKTOP_PREFIX}/app.js`,
  core: `${DESKTOP_PREFIX}/core`,
  model: `${DESKTOP_PREFIX}/model`,
  stream: `${DESKTOP_PREFIX}/stream`,
  auth: `${DESKTOP_PREFIX}/auth`,
  interaction: `${DESKTOP_PREFIX}/interaction`,
  info: `${DESKTOP_PREFIX}/info`,
  status: `${DESKTOP_PREFIX}/status`,
  // P2 companion surface (§12). The shell posts a captured frame and the
  // desktop page's tray reads/mutates the companion state.
  screenFrame: `${DESKTOP_PREFIX}/screen-frame`,
  companionState: `${DESKTOP_PREFIX}/companion/state`,
  // R10 M1 §5: the deterministic "say this line" probe.
  companionSay: `${DESKTOP_PREFIX}/companion/say`,
  // 会说话 2.1: owner-only observation probe (feeds the real voice path).
  companionObserve: `${DESKTOP_PREFIX}/companion/observe`,
  // R10: "让 DSH 看屏幕" toggle (observation only; companion stays on).
  companionScreen: `${DESKTOP_PREFIX}/companion/screen`,
  // R10: owner "I'm here" — resets the ignored streak / stale DND facts.
  companionActivity: `${DESKTOP_PREFIX}/companion/activity`,
  // R10 P2 (§P2-A/B): bound session + call control.
  session: `${DESKTOP_PREFIX}/session`,
  // A9: the desktop panel's 1 Hz poll. The Web `/api` op needs a DSH login
  // cookie; the desktop page only has the shell's bind cookie, so it needs the
  // same payload behind desktop auth.
  sessionStatus: `${DESKTOP_PREFIX}/session-status`,
  sessionCandidates: `${DESKTOP_PREFIX}/session/candidates`,
  sessionBind: `${DESKTOP_PREFIX}/session/bind`,
  sessionSelect: `${DESKTOP_PREFIX}/session/select`,
  call: `${DESKTOP_PREFIX}/call`,
  callRecords: `${DESKTOP_PREFIX}/call/records`,
  // R10 P3-A: one video fact per second from the browser extension.
  video: `${DESKTOP_PREFIX}/video`,
  // R10 M5: server pairing code (no existing token required).
  pairOffer: `${DESKTOP_PREFIX}/pair/offer`,
  pairStatus: `${DESKTOP_PREFIX}/pair/status`,
  companionMute: `${DESKTOP_PREFIX}/companion/mute`,
  companionScene: `${DESKTOP_PREFIX}/companion/scene`,
  companionToggle: `${DESKTOP_PREFIX}/companion/toggle`,
  companionMusic: `${DESKTOP_PREFIX}/companion/music`,
  companionDnd: `${DESKTOP_PREFIX}/companion/dnd`,
})
const DESKTOP_PROTOCOL = PROTOCOL_VERSION
/** Desktop page/build generation: the shell asserts this on `/info`. */
export const DESKTOP_STAGE_VERSION = 2
const STAGE_HTML_FILE = 'desktop-stage.html'
const STAGE_BUNDLE_FILE = 'desktop-stage.js'
const DESKTOP_MAX_BODY = 16 * 1024
/** §12: one 1280px JPEG frame is a few hundred KB; the hard cap is 4 MB. */
export const COMPANION_FRAME_MAX_BODY = 4 * 1024 * 1024

export {
  DESKTOP_PREFIX, DESKTOP_PATHS, DESKTOP_PROTOCOL,
  STAGE_HTML_FILE, STAGE_BUNDLE_FILE, DESKTOP_MAX_BODY,
}
