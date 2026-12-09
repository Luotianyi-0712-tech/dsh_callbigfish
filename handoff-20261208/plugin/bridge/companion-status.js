/**
 * R10 P2 · `live2d.companion` projection payload (pure).
 *
 * The frozen shape (CONTRACTS-P2P3 §P2-A) is what every client surface reads:
 *
 * ```json
 * { "bound": true, "sessionId": "…",
 *   "call": { "state": "idle|ringing|active|ended|missed", "since": 0,
 *             "durationMs": 0, "sessionId": "…" },
 *   "badge": "idle|companion|call", "missed": 0, "at": 0 }
 * ```
 *
 * `badge` is decided here, not by the client: `call` while a call is ringing or
 * active, `companion` for a bound-but-idle session, `idle` when nothing is bound.
 */

import { CALL_STATES } from '../contract.js'

/** Membership test for one wire value (the list itself is the contract). */
const CALL_STATE_SET = new Set(CALL_STATES)

/** Empty payload (no session bound, no call) — also the projection default. */
export function emptyCompanionStatus(at = 0) {
  return {
    bound: false,
    sessionId: null,
    call: { state: 'idle', since: null, durationMs: 0, sessionId: null },
    badge: 'idle',
    missed: 0,
    at,
  }
}

/**
 * Fold the bound-session state and the call snapshot into the projection.
 *
 * @param {object} input
 * @param {boolean} [input.bound]
 * @param {object|null} [input.session] normalized Session
 * @param {object|null} [input.call] `callService.snapshot()`
 * @param {number} [input.missed]
 * @param {number} [input.at]
 */
export function buildCompanionStatus({ bound = false, session = null, call = null, missed = 0, at = Date.now() } = {}) {
  const state = CALL_STATE_SET.has(call?.state) ? call.state : 'idle'
  const inCall = state === 'ringing' || state === 'active'
  const sessionId = (typeof session?.sessionId === 'string' && session.sessionId)
    || (typeof call?.sessionId === 'string' && call.sessionId)
    || null
  return {
    bound: bound === true || Boolean(sessionId),
    sessionId,
    call: {
      state,
      since: Number.isFinite(call?.since) ? call.since : null,
      durationMs: Number.isFinite(call?.durationMs) ? Math.max(0, call.durationMs) : 0,
      sessionId: typeof call?.sessionId === 'string' ? call.sessionId : null,
    },
    badge: inCall ? 'call' : (bound === true || sessionId ? 'companion' : 'idle'),
    missed: Number.isFinite(missed) && missed > 0 ? Math.floor(missed) : 0,
    at: Number.isFinite(at) ? at : 0,
  }
}

/**
 * Client-side timer text from the host clock (§3.8: never self-increment).
 * `serverTime`/`startedAt` come from the host; `now` is the local clock.
 */
export function callClockText({ state = 'idle', since = null, durationMs = 0 } = {}, { now = Date.now() } = {}) {
  if (!Number.isFinite(durationMs) && !Number.isFinite(since)) return '00:00'
  const base = state === 'active' && Number.isFinite(since) ? Math.max(0, now - since) : Math.max(0, durationMs || 0)
  const total = Math.max(0, Math.floor(base / 1000))
  const hours = Math.floor(total / 3600)
  const minutes = Math.floor((total % 3600) / 60)
  const seconds = total % 60
  const pad = value => String(value).padStart(2, '0')
  return hours > 0 ? `${pad(hours)}:${pad(minutes)}:${pad(seconds)}` : `${pad(minutes)}:${pad(seconds)}`
}
