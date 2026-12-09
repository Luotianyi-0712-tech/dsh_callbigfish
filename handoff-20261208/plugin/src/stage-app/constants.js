/**
 * Stage-app constants shared by the bridge/live hooks.
 *
 * W10: `COMPANION_STATE_URL` used to be defined twice (use-stage-bridge.js and
 * use-stage-live.js); it lives here now so the 1 s poll has one URL to change.
 */

/** Companion-state poll URL (frozen §12 wire contract). */
export const COMPANION_STATE_URL = '/api/live2d-fatfish?op=companion-state'
