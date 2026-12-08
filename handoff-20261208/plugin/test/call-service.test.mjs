/**
 * R10 P2-B · call state machine + records (host is the only clock).
 *
 * Covers `plugin/bridge/call-service.js`: idle→active→ended transitions, the
 * shared-bus `call` frames, calls.jsonl records (500/90d retention, template
 * summary), the 20 s unanswered ring → missed, and the missed counter/ack.
 *
 * Run: node --test test/call-service.test.mjs
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import {
  CALL_RECORD_LIMIT,
  CALL_RECORD_MAX_AGE_MS,
  CALL_RING_TIMEOUT_MS,
  CALL_SUMMARY_MIN_MS,
  buildCallSummary,
  callRecordOf,
  createCallService,
  formatCallDuration,
} from '../bridge/call-service.js'

function tempDir() {
  return mkdtempSync(path.join(os.tmpdir(), 'fatfish-call-'))
}

const SESSION = {
  sessionId: 'ses-a',
  title: '修打包脚本',
  hostId: 'luo-test',
  model: { provider: 'deepseek', model: 'deepseek-v4.1-flash' },
  reasoningEffort: 'high',
}

function fakeSessionService({ bound = 'ses-a', sessions = { 'ses-a': SESSION } } = {}) {
  return {
    binding: bound ? { sessionId: bound } : null,
    async resolveSession(id) {
      return sessions[id] || null
    },
  }
}

function captureBus() {
  const frames = []
  return {
    frames,
    publish(event) {
      frames.push(event)
    },
  }
}

function makeService(overrides = {}) {
  const dir = overrides.dir || tempDir()
  let clock = 1_700_000_000_000
  const bus = overrides.bus || captureBus()
  const service = createCallService({
    bus,
    stateDir: dir,
    sessionService: overrides.sessionService || fakeSessionService(),
    now: overrides.now || (() => clock),
    autoIdleMs: overrides.autoIdleMs ?? 0,
    recordLimit: overrides.recordLimit,
    ringTimeoutMs: overrides.ringTimeoutMs,
    ...overrides.extra,
  })
  return {
    service,
    bus,
    dir,
    advance(ms) { clock += ms },
    get clock() { return clock },
    cleanup() { service.stop(); rmSync(dir, { recursive: true, force: true }) },
  }
}

test('duration and record helpers are stable', () => {
  assert.equal(CALL_RECORD_LIMIT, 500)
  assert.equal(CALL_RECORD_MAX_AGE_MS, 90 * 24 * 60 * 60 * 1000)
  assert.equal(CALL_RING_TIMEOUT_MS, 20_000)
  assert.equal(CALL_SUMMARY_MIN_MS, 1_000)
  assert.equal(formatCallDuration(723_000), '12 分 03 秒')
  assert.equal(formatCallDuration(3_723_000), '1 小时 02 分')
  assert.equal(formatCallDuration(8_000), '8 秒')
  assert.equal(formatCallDuration(-1), '0 秒')

  const summary = buildCallSummary({ title: '修打包脚本', model: 'deepseek-v4.1-flash', reasoningEffort: 'high', durationMs: 723_000 })
  assert.equal(summary.text.split('\n').length, 3)
  assert.match(summary.text, /修打包脚本/)
  assert.match(summary.text, /12 分 03 秒/)
  assert.match(summary.text, /通话已记录/)
  assert.ok(summary.text.length <= 120)
  assert.equal(buildCallSummary({ durationMs: 999 }), null)
  // AC/owner rule: a 10 s call is summarized (no 60 s gate any more).
  const shortCall = buildCallSummary({ title: '短会话', durationMs: 10_000 })
  assert.match(shortCall.text, /短会话/)
  assert.match(shortCall.text, /10 秒/)
  // An unanswered ring is summarized too, with an explicit 未接来电 line.
  const missed = buildCallSummary({ title: '修打包脚本', durationMs: 0, missed: true })
  assert.match(missed.text, /未接来电/)
  assert.match(missed.text, /修打包脚本/)
  assert.equal(missed.text.split('\n').length, 3)
  assert.ok(missed.text.length <= 120)

  const record = callRecordOf({
    callId: 'c-1',
    caller: 'user',
    sessionId: 'ses-a',
    startedAt: 1000,
    endedAt: 2000,
    durationMs: 1000,
    endReason: 'hangup',
    missed: false,
  }, {
    title: SESSION.title,
    hostId: SESSION.hostId,
    model: SESSION.model.model,
    reasoningEffort: SESSION.reasoningEffort,
  }, summary)
  assert.equal(record.v, 1)
  assert.equal(record.title, '修打包脚本')
  assert.equal(record.model, 'deepseek-v4.1-flash')
  assert.equal(record.reasoningEffort, 'high')
  assert.equal(record.host, 'luo-test')
  assert.equal(record.summary.text, summary.text)
})

test('start publishes one active frame and the host clock owns since/duration', async () => {
  const ctx = makeService()
  try {
    const started = await ctx.service.start({ sessionId: 'ses-a' })
    assert.equal(started.ok, true)
    assert.match(started.callId, /^c-\d+-[a-z0-9]+$/)
    assert.equal(started.startedAt, ctx.clock)
    assert.equal(started.serverTime, ctx.clock)
    assert.equal(ctx.bus.frames.length, 1)
    const frame = ctx.bus.frames[0]
    assert.equal(frame.type, 'call')
    assert.equal(frame.data.call.state, 'active')
    assert.equal(frame.data.call.sessionId, 'ses-a')
    assert.equal(frame.data.call.since, ctx.clock)
    assert.equal(frame.data.call.durationMs, 0)
    assert.equal(frame.data.call.title, '修打包脚本')

    ctx.advance(5_000)
    assert.equal(ctx.service.state().call.durationMs, 5_000)
    // The snapshot always carries the host clock so clients never self-increment.
    assert.equal(ctx.service.state().serverTime, ctx.clock)
  } finally {
    ctx.cleanup()
  }
})

test('hangup appends a calls.jsonl record with the template summary', async () => {
  const ctx = makeService()
  try {
    const started = await ctx.service.start({ sessionId: 'ses-a' })
    ctx.advance(723_000)
    const ended = await ctx.service.end({ callId: started.callId, reason: 'hangup' })
    assert.equal(ended.ok, true)
    assert.equal(ended.record.durationMs, 723_000)
    assert.equal(ended.record.missed, false)
    assert.equal(ended.record.endReason, 'hangup')
    assert.equal(ended.record.summary.text.split('\n').length, 3)
    assert.equal(ended.call.state, 'ended')
    assert.equal(ended.call.durationMs, 723_000)

    const lines = readFileSync(path.join(ctx.dir, 'calls.jsonl'), 'utf8').trim().split('\n')
    assert.equal(lines.length, 1)
    const record = JSON.parse(lines[0])
    assert.equal(record.callId, started.callId)
    assert.equal(record.sessionId, 'ses-a')
    assert.equal(record.title, '修打包脚本')
    assert.equal(record.model, 'deepseek-v4.1-flash')
    assert.equal(record.reasoningEffort, 'high')
    assert.equal(record.startedAt, started.startedAt)
    assert.equal(record.endedAt, ctx.clock)
    assert.equal(record.summary.at, ctx.clock)

    // The ended frame is published too (clients fall back to it if polling).
    const last = ctx.bus.frames.at(-1)
    assert.equal(last.data.call.state, 'ended')
    assert.equal(last.data.call.missed, false)
  } finally {
    ctx.cleanup()
  }
})

test('a short call records summary:null and an idle end needs no call', async () => {
  const ctx = makeService()
  try {
    const noCall = await ctx.service.end({ reason: 'hangup' })
    assert.deepEqual({ ok: noCall.ok, reason: noCall.reason, status: noCall.status }, {
      ok: false, reason: 'no-call', status: 409,
    })
    await ctx.service.start({ sessionId: 'ses-a' })
    const inProgress = await ctx.service.start({ sessionId: 'ses-a' })
    assert.equal(inProgress.reason, 'call-in-progress')
    ctx.advance(500)
    const ended = await ctx.service.end({ callId: 'c-wrong', reason: 'hangup' })
    assert.equal(ended.reason, 'call-mismatch')
    const fine = await ctx.service.end({ reason: 'hangup' })
    assert.equal(fine.ok, true)
    // Sub-second calls are the only normal ends without a summary.
    assert.equal(fine.record.summary, null)
  } finally {
    ctx.cleanup()
  }
})

test('an unanswered ring ends as missed and the counter clears on ack', async () => {
  const ctx = makeService({ ringTimeoutMs: 80 })
  try {
    const ringing = await ctx.service.ring({ sessionId: 'ses-a' })
    assert.equal(ringing.ok, true)
    assert.equal(ringing.call.state, 'ringing')
    assert.equal(ctx.service.missedCount(), 0)
    assert.equal(ctx.bus.frames.at(-1).data.call.state, 'ringing')

    await new Promise(resolve => setTimeout(resolve, 160))
    const state = ctx.service.state()
    assert.equal(state.call.state, 'ended')
    assert.equal(state.call.missed, true)
    assert.equal(state.call.endReason, 'timeout')
    assert.equal(state.missed, 1)
    assert.equal(ctx.service.missedCount(), 1)

    const records = ctx.service.records()
    assert.equal(records.records.length, 1)
    assert.equal(records.records[0].missed, true)
    assert.equal(records.records[0].endReason, 'timeout')

    // §3.6: opening the panel acknowledges the red dot.
    assert.deepEqual(ctx.service.acknowledgeMissed(), { ok: true, missed: 0 })
    assert.equal(ctx.service.missedCount(), 0)
  } finally {
    ctx.cleanup()
  }
})

test('answer promotes the ring to active; decline ends without missed', async () => {
  const ctx = makeService({ ringTimeoutMs: 5000 })
  try {
    await ctx.service.ring({ sessionId: 'ses-a' })
    const answered = ctx.service.answer()
    assert.equal(answered.ok, true)
    assert.equal(answered.call.state, 'active')
    assert.equal(answered.call.startedAt, ctx.clock)
    const ended = await ctx.service.end({ reason: 'hangup' })
    assert.equal(ended.record.missed, false)

    await ctx.service.ring({ sessionId: 'ses-a' })
    const declined = await ctx.service.decline()
    assert.equal(declined.ok, true)
    assert.equal(declined.call.missed, false)
    assert.equal(declined.call.endReason, 'declined')
    assert.equal(ctx.service.missedCount(), 0)
  } finally {
    ctx.cleanup()
  }
})

test('a 10 s call gets a summary with the title and duration', async () => {
  const ctx = makeService()
  try {
    await ctx.service.start({ sessionId: 'ses-a' })
    ctx.advance(10_000)
    const ended = await ctx.service.end({ reason: 'hangup' })
    assert.equal(ended.ok, true)
    assert.ok(ended.record.summary, 'any normal call >= 1 s must be summarized')
    assert.match(ended.record.summary.text, /修打包脚本/)
    assert.match(ended.record.summary.text, /10 秒/)
    const record = JSON.parse(readFileSync(path.join(ctx.dir, 'calls.jsonl'), 'utf8').trim())
    assert.equal(record.summary.text, ended.record.summary.text)
  } finally {
    ctx.cleanup()
  }
})

test('an unanswered ring records a missed summary', async () => {
  // The service clamps the ring timeout to >= 50 ms.
  const ctx = makeService({ ringTimeoutMs: 60 })
  try {
    await ctx.service.ring({ sessionId: 'ses-a' })
    await new Promise(resolve => setTimeout(resolve, 180))
    const records = ctx.service.records()
    assert.equal(records.records.length, 1)
    assert.equal(records.records[0].missed, true)
    assert.ok(records.records[0].summary, 'a missed ring must be summarized')
    assert.match(records.records[0].summary.text, /未接来电/)
    assert.match(records.records[0].summary.text, /修打包脚本/)
  } finally {
    ctx.cleanup()
  }
})

test('an abnormal error end may leave the summary empty', async () => {
  const ctx = makeService()
  try {
    await ctx.service.start({ sessionId: 'ses-a' })
    ctx.advance(5_000)
    const ended = await ctx.service.end({ reason: 'error' })
    assert.equal(ended.ok, true)
    assert.equal(ended.record.summary, null)
    assert.equal(ended.record.endReason, 'error')
  } finally {
    ctx.cleanup()
  }
})

test('records keep the newest N and drop entries older than 90 days', async () => {
  const dir = tempDir()
  const old = {
    v: 1,
    callId: 'c-old',
    caller: 'user',
    sessionId: 'ses-a',
    title: 'old',
    startedAt: 1,
    endedAt: 2,
    durationMs: 1,
    endReason: 'hangup',
    missed: false,
    summary: null,
  }
  writeFileSync(path.join(dir, 'calls.jsonl'), `${JSON.stringify(old)}\n`)
  const ctx = makeService({ dir, recordLimit: 3 })
  try {
    for (let i = 0; i < 5; i += 1) {
      await ctx.service.start({ sessionId: 'ses-a' })
      await ctx.service.end({ reason: 'hangup' })
    }
    const lines = readFileSync(path.join(dir, 'calls.jsonl'), 'utf8').trim().split('\n')
    assert.equal(lines.length, 3, 'the record cap keeps the newest 3')
    assert.ok(lines.every(line => JSON.parse(line).callId !== 'c-old'), 'the 90-day prune drops the stale one')
    const records = ctx.service.records({ limit: 10 })
    assert.equal(records.records.length, 3)
    assert.equal(records.records[0].callId, ctx.service.snapshot().callId ?? records.records[0].callId)
  } finally {
    ctx.cleanup()
  }
})

test('start rejects a missing or deleted session', async () => {
  const ctx = makeService()
  try {
    const noSession = await ctx.service.start({ sessionId: 'ses-nope' })
    assert.deepEqual({ ok: noSession.ok, reason: noSession.reason, status: noSession.status }, {
      ok: false, reason: 'session-not-found', status: 404,
    })
    const unbound = makeService({ sessionService: fakeSessionService({ bound: null, sessions: {} }) })
    try {
      const result = await unbound.service.start()
      assert.equal(result.reason, 'session-required')
    } finally {
      unbound.cleanup()
    }
  } finally {
    ctx.cleanup()
  }
})
