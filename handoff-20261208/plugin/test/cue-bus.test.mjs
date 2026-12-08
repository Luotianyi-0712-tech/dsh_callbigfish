/**
 * W1 · cue-bus + protocol v1.
 *
 * The bus is the single writer of the desktop stage stream: seq starts at 1 and
 * is strictly +1, every frame is stamped with `at`/`epoch`, the ring retains
 * the last N frames for reconnect backfill, and one broken subscriber cannot
 * stall the host or starve the others.
 *
 * Run:  cd plugin && node --test test/cue-bus.test.mjs
 * Pure Node: no DOM, no timers, no network.
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import { createCueBus } from '../bridge/cue-bus.js'
import {
  PROTOCOL_VERSION,
  EVENTS,
  EVENT_TYPES,
  sseData,
  parseEvent,
  formatEventId,
  parseEventId,
} from '../shared/protocol.js'

function steppedClock(start = 1000, step = 10) {
  let value = start
  return () => {
    value += step
    return value
  }
}

test('publish stamps a strictly increasing seq from 1, plus at and epoch', () => {
  const bus = createCueBus({ now: () => 5000, epoch: 'ep-1' })
  const first = bus.publish({ type: EVENTS.turn, data: { phase: 'start', turn: 1 } })
  const second = bus.publish({ type: EVENTS.speech, data: { phase: 'delta', text: '嗨' } })

  assert.equal(first.seq, 1)
  assert.equal(second.seq, 2)
  assert.equal(bus.seq, 2)
  assert.equal(first.at, 5000)
  assert.equal(second.at, 5000)
  assert.equal(first.epoch, 'ep-1')
  assert.equal(bus.epoch, 'ep-1')
  assert.deepEqual(first.data, { phase: 'start', turn: 1 })
  assert.equal(bus.closed, false)
})

test('a flat event keeps its non-data fields as the payload', () => {
  const bus = createCueBus()
  const frame = bus.publish({ type: EVENTS.mood, emotion: 'happy', intensity: 0.7 })
  assert.deepEqual(frame.data, { emotion: 'happy', intensity: 0.7 })
})

test('invalid events are rejected before they consume a seq', () => {
  const bus = createCueBus()
  assert.throws(() => bus.publish(null), TypeError)
  assert.throws(() => bus.publish({}), TypeError)
  assert.throws(() => bus.publish({ type: '' }), TypeError)
  assert.equal(bus.seq, 0)
  assert.equal(bus.publish({ type: 'ping', data: {} }).seq, 1)
})

test('the ring keeps the most recent ringSize frames', () => {
  const bus = createCueBus({ ringSize: 3 })
  for (let i = 0; i < 5; i += 1) bus.publish({ type: 'ping', data: { i } })
  assert.equal(bus.size, 3)
  assert.deepEqual(bus.snapshot().map(frame => frame.seq), [3, 4, 5])
  assert.deepEqual(bus.snapshot().map(frame => frame.data.i), [2, 3, 4])
})

test('since() backfills strictly after a cursor and tolerates strings', () => {
  const bus = createCueBus({ ringSize: 10 })
  for (let i = 0; i < 5; i += 1) bus.publish({ type: 'ping', data: { i } })
  assert.deepEqual(bus.since(4).map(frame => frame.seq), [5])
  assert.deepEqual(bus.since(0).map(frame => frame.seq), [1, 2, 3, 4, 5])
  assert.deepEqual(bus.since('99'), [])
  assert.deepEqual(bus.since('nope').map(frame => frame.seq), [1, 2, 3, 4, 5])
  assert.deepEqual(bus.since(-5).map(frame => frame.seq), [1, 2, 3, 4, 5])
})

test('snapshot() is a copy, not the live ring', () => {
  const bus = createCueBus()
  bus.publish({ type: 'ping', data: {} })
  const copy = bus.snapshot()
  copy.push({ type: 'fake', seq: 999 })
  assert.equal(bus.snapshot().length, 1)
})

test('subscribers receive frames and unsubscribe idempotently', () => {
  const bus = createCueBus()
  const seen = []
  const off = bus.subscribe(frame => seen.push(frame.seq))
  bus.publish({ type: 'ping', data: {} })
  bus.publish({ type: 'ping', data: {} })
  off()
  off()
  bus.publish({ type: 'ping', data: {} })
  assert.deepEqual(seen, [1, 2])
  assert.equal(bus.subscriberCount, 0)
})

test('one throwing subscriber is isolated from the others', () => {
  const warnings = []
  const bus = createCueBus({ logger: { warn: message => warnings.push(message) } })
  const healthy = []
  bus.subscribe(() => {
    throw new Error('boom')
  })
  bus.subscribe(frame => healthy.push(frame.seq))
  bus.publish({ type: 'ping', data: {} })
  bus.publish({ type: 'ping', data: {} })
  assert.deepEqual(healthy, [1, 2])
  assert.equal(bus.subscriberErrors, 2)
  assert.equal(warnings.length, 2)
})

test('close() stops publishing and drops subscribers', () => {
  const bus = createCueBus()
  const seen = []
  bus.subscribe(frame => seen.push(frame.seq))
  bus.publish({ type: 'ping', data: {} })
  bus.close()
  bus.close()
  assert.equal(bus.closed, true)
  assert.equal(bus.publish({ type: 'ping', data: {} }), null)
  assert.deepEqual(bus.snapshot(), [])
  assert.equal(seen.length, 1)
  const off = bus.subscribe(() => {})
  assert.equal(typeof off, 'function')
  off()
})

test('protocol v1 exposes the frozen event names and event ids', () => {
  assert.equal(PROTOCOL_VERSION, 1)
  assert.deepEqual(Object.keys(EVENTS), [
    'hello',
    'turn',
    'speech',
    'plan',
    'cue',
    'mood',
    'outfit',
    'interaction',
    'ping',
    'bye',
  ])
  assert.equal(EVENT_TYPES.length, 10)
  assert.equal(formatEventId('abc', 7), 'abc:7')
  assert.equal(formatEventId('', 7), null)
  assert.equal(formatEventId('abc', 1.5), null)
  assert.deepEqual(parseEventId('abc:7'), { epoch: 'abc', seq: 7 })
  assert.deepEqual(parseEventId('abc'), { epoch: null, seq: null })
  assert.deepEqual(parseEventId('abc:x'), { epoch: null, seq: null })
})

test('sseData() encodes id/event/data and parseEvent() round-trips it', () => {
  const frame = { type: 'speech', epoch: 'abc', seq: 7, data: { phase: 'delta', text: '嗨' } }
  const block = sseData(frame)
  assert.equal(block, 'id: abc:7\nevent: speech\ndata: {"phase":"delta","text":"嗨"}\n\n')
  const parsed = parseEvent(block)
  assert.deepEqual(parsed, {
    id: 'abc:7',
    epoch: 'abc',
    seq: 7,
    event: 'speech',
    data: { phase: 'delta', text: '嗨' },
    retry: null,
  })
})

test('parseEvent() handles multiline data, comments and junk', () => {
  assert.equal(parseEvent(': ping\n\n'), null)
  assert.equal(parseEvent(''), null)
  assert.equal(parseEvent(null), null)

  const multiline = parseEvent('event: note\ndata: {"a":1,\ndata: "b":2}\n\n')
  assert.deepEqual(multiline.data, { a: 1, b: 2 })

  const retryOnly = parseEvent('retry: 3000\n\n')
  assert.equal(retryOnly.retry, 3000)
  assert.equal(retryOnly.data, null)

  const broken = parseEvent('event: x\ndata: not-json\n\n')
  assert.equal(broken.data, null)
  assert.equal(broken.rawData, 'not-json')
})

test('sseData() drops the id line when the frame has no epoch/seq', () => {
  const block = sseData({ type: 'bye', data: { reason: 'server-shutdown' } })
  assert.equal(block, 'event: bye\ndata: {"reason":"server-shutdown"}\n\n')
  assert.throws(() => sseData(null), TypeError)
})
