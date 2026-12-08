/**
 * R10 P2 · `live2d.companion` projection payload + host clock text.
 *
 * The frozen shape (CONTRACTS-P2P3 §P2-A) is the only thing client badges read:
 * `{bound, sessionId, call:{state,since,durationMs,sessionId}, badge, missed, at}`.
 * `badge` is decided on the host (`idle|companion|call`), never by the client.
 *
 * Run: node --test test/companion-status.test.mjs
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

import {
  buildCompanionStatus,
  callClockText,
  emptyCompanionStatus,
} from '../bridge/companion-status.js'
import { companionStatusSchema } from '../index.js'

const INDEX_SRC = readFileSync(fileURLToPath(new URL('../index.js', import.meta.url)), 'utf8')

function call(overrides = {}) {
  return { state: 'idle', callId: null, sessionId: null, since: null, durationMs: 0, ...overrides }
}

test('the empty projection is idle and schema-valid', () => {
  const empty = emptyCompanionStatus(123)
  assert.deepEqual(empty, {
    bound: false,
    sessionId: null,
    call: { state: 'idle', since: null, durationMs: 0, sessionId: null },
    badge: 'idle',
    missed: 0,
    at: 123,
  })
  assert.equal(companionStatusSchema.safeParse(empty).success, true)
})

test('badge is companion when bound and call while ringing/active', () => {
  const bound = buildCompanionStatus({
    bound: true,
    session: { sessionId: 'ses-a' },
    call: call({ state: 'idle' }),
    missed: 0,
    at: 10,
  })
  assert.equal(bound.badge, 'companion')
  assert.equal(bound.sessionId, 'ses-a')
  assert.equal(bound.bound, true)
  assert.equal(companionStatusSchema.safeParse(bound).success, true)

  for (const state of ['ringing', 'active']) {
    const inCall = buildCompanionStatus({
      bound: true,
      session: { sessionId: 'ses-a' },
      call: call({ state, since: 1000, durationMs: 2500, sessionId: 'ses-a' }),
      missed: 2,
      at: 20,
    })
    assert.equal(inCall.badge, 'call', `${state} must badge as call`)
    assert.equal(inCall.call.state, state)
    assert.equal(inCall.call.since, 1000)
    assert.equal(inCall.call.durationMs, 2500)
    assert.equal(inCall.missed, 2)
    assert.equal(companionStatusSchema.safeParse(inCall).success, true)
  }
  // Ended keeps the badge off the call but reports the ended state.
  const ended = buildCompanionStatus({ bound: true, session: { sessionId: 'ses-a' }, call: call({ state: 'ended', durationMs: 723000 }) })
  assert.equal(ended.badge, 'companion')
  assert.equal(ended.call.state, 'ended')
  assert.equal(ended.call.durationMs, 723000)
})

test('a call without a bound session still reports its sessionId', () => {
  const status = buildCompanionStatus({
    bound: false,
    session: null,
    call: call({ state: 'active', sessionId: 'ses-x', since: 5, durationMs: 1 }),
  })
  assert.equal(status.sessionId, 'ses-x')
  assert.equal(status.call.sessionId, 'ses-x')
  assert.equal(status.badge, 'call')
  assert.equal(status.bound, true, 'an active call implies a binding')
})

test('unknown states and garbage counters degrade safely', () => {
  const status = buildCompanionStatus({
    bound: true,
    session: { sessionId: 'ses-a' },
    call: { state: 'weird', since: 'x', durationMs: -5 },
    missed: -3,
    at: Number.NaN,
  })
  assert.equal(status.call.state, 'idle')
  assert.equal(status.call.since, null)
  assert.equal(status.call.durationMs, 0)
  assert.equal(status.missed, 0)
  assert.equal(status.at, 0)
  assert.equal(companionStatusSchema.safeParse(status).success, true)
})

test('the client clock text is derived from the host timestamps only', () => {
  assert.equal(callClockText({ state: 'idle' }), '00:00')
  assert.equal(callClockText({ state: 'active', since: 1_000_000, durationMs: 0 }, { now: 1_003_000 }), '00:03')
  assert.equal(callClockText({ state: 'ended', since: 1_000_000, durationMs: 723_000 }), '12:03')
  assert.equal(callClockText({ state: 'active', since: 1_000_000 }, { now: 1_000_000 + 3_723_000 }), '01:02:03')
})

test('index.js registers the projection with the frozen schema', () => {
  assert.match(INDEX_SRC, /key: 'live2d\.companion'/)
  assert.match(INDEX_SRC, /viewSchema: companionStatusSchema/)
  assert.match(INDEX_SRC, /emptyCompanionStatus/)
})
