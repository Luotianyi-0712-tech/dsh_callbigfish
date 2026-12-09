/**
 * Host route facade.
 *
 * The implementation lives under `src/host/**`: HTTP primitives, auth gates,
 * payload builders, the Web op tables and the desktop route table. This file
 * only re-exports the public surface it had before the split, so every host
 * caller and test import stays unchanged.
 *
 *   Web      GET/POST /api/live2d-fatfish   -> src/host/model-route.js
 *   Desktop  /desktop/live2d/*              -> src/host/desktop-route.js
 */
export {
  redactSecrets, companionScenePayload, companionHomeOf, sessionStatusPayload,
  companionStatePayload, createCompanionFeed,
} from './src/host/payloads.js'
export { foldBusState, frameToSse } from './src/host/bus.js'
export {
  createCompanionSay, COMPANION_SAY_MAX_CHARS, COMPANION_SAY_DEDUPE_MS,
} from './src/host/say.js'
export { createModelRoute, registerModelRoute } from './src/host/model-route.js'
export {
  DESKTOP_STAGE_VERSION, COMPANION_FRAME_MAX_BODY,
} from './src/host/desktop-paths.js'
export { desktopSettings } from './src/host/desktop-settings.js'
export { resolveDesktopBindToken, ensureDesktopGrantFile } from './src/host/auth.js'
export { createDesktopRoutes, registerDesktopRoutes } from './src/host/desktop-route.js'
