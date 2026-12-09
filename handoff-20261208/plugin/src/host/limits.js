/*
 * Request-body caps. Every JSON op answers 400 body-too-large above the cap
 * instead of buffering an unbounded body.
 */

export const MAX_MEMORY_BODY = 64 * 1024
export const MAX_PLAN_BODY = 64 * 1024
export const COMPANION_JSON_MAX_BODY = 64 * 1024
