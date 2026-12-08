/**
 * S6 — tool-event bridge.
 *
 * Covers docs/port/METHOD.md §5.7 and SLICES S6-AC1/AC2 at the pure-module
 * level: the turn's first `tool/call` is 开工, later calls are 思考, results and
 * turn ends are 完成, the 45 s 开工 cooldown holds, 思考/完成 share a 2-per-5-min
 * bucket, `live.done` is a `turn/end` alias, and a quiet turn emits nothing.
 *
 * Run:  cd plugin && node test/events.test.mjs
 * Pure Node: no DOM, no timers; time is injected through `at` and `tick(now)`.
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import {
  createEventBridge,
  START_COOLDOWN_MS,
  QUIET_MAX,
  QUIET_WINDOW_MS,
} from '../src/motion/v3/events.js'

/** Feed one event at `atMs` and tick to that same point. */
function pump(bridge, atMs, event) {
  if (event) bridge.feed({ ...event, at: atMs })
  return bridge.tick(atMs)
}

const START = [
  { type: 'notice', event: '开工' },
  { type: 'mood', name: '问候' },
]
const THINK = [
  { type: 'notice', event: '思考' },
  { type: 'mood', name: '思考' },
]
const DONE = [
  { type: 'notice', event: '完成' },
  { type: 'nod', size: 1 },
]

function makeBridge(options) {
  return createEventBridge({ now: () => 0, ...(options || {}) })
}

test('event bridge: the turn’s first tool/call is 开工, later calls are 思考', () => {
  const bridge = makeBridge()
  assert.deepEqual(pump(bridge, 0, { type: 'tool/call', name: 'bash' }), START)
  assert.deepEqual(pump(bridge, 1000, { type: 'tool/call', name: 'read' }), THINK)
  // The quiet bucket holds two triggers, so the second 思考 still lands.
  assert.deepEqual(pump(bridge, 2000, { type: 'tool/call', name: 'grep' }), THINK)
  // Third quiet trigger inside five minutes is dropped entirely.
  assert.deepEqual(pump(bridge, 3000, { type: 'tool/call', name: 'glob' }), [])
})

test('event bridge: tool/result and turn/end mean 完成; only turn/end reopens 开工', () => {
  assert.deepEqual(pump(makeBridge(), 0, { type: 'tool/result', name: 'bash' }), DONE)

  const bridge = makeBridge()
  assert.deepEqual(pump(bridge, 0, { type: 'tool/call' }), START)
  assert.deepEqual(pump(bridge, 1000, { type: 'tool/result' }), DONE)
  // A result does not close the turn: the next call is still a 思考.
  assert.deepEqual(pump(bridge, 2000, { type: 'tool/call' }), THINK)
  // The result already supplied this turn's 完成, so its turn/end is silent…
  assert.deepEqual(pump(bridge, 60000, { type: 'turn/end' }), [])
  // …and closes the turn, so the next turn’s first call is 开工 again.
  assert.deepEqual(pump(bridge, 60000, { type: 'tool/call' }), START)
})

test('event bridge: one turn = one 完成 nod (tool/result + turn/end)', () => {
  const bridge = makeBridge()
  assert.deepEqual(pump(bridge, 0, { type: 'tool/call' }), START)
  assert.deepEqual(pump(bridge, 1000, { type: 'tool/result' }), DONE)
  assert.deepEqual(pump(bridge, 1500, { type: 'tool/result' }), [], 'a second result in the same turn must not nod again')
  assert.deepEqual(pump(bridge, 2000, { type: 'turn/end' }), [], 'turn/end repeated the result’s 完成')

  // The next turn closes without a result and still completes once.
  assert.deepEqual(pump(bridge, 4000, { type: 'turn/end' }), DONE)
  // The shared 2-per-5-minute bucket is now exhausted.
  assert.deepEqual(pump(bridge, 5000, { type: 'turn/end' }), [])
})

test('event bridge: 开工 has a 45 s cooldown that blocks the fast next turn', () => {
  const bridge = makeBridge()
  assert.deepEqual(pump(bridge, 0, { type: 'tool/call', name: 'bash' }), START)
  assert.deepEqual(pump(bridge, 1000, { type: 'turn/end' }), DONE)

  // 44.999 s later the first call of a new turn claims the slot but is
  // rejected: no startle reaction. The turn is already "started" though, so a
  // second call reads as 思考 instead of retrying 开工.
  assert.deepEqual(pump(bridge, START_COOLDOWN_MS - 1, { type: 'tool/call' }), [])
  assert.deepEqual(pump(bridge, START_COOLDOWN_MS - 1, { type: 'tool/call' }), THINK)
})

test('event bridge: a 开工 exactly 45 s after the previous one is allowed', () => {
  const bridge = makeBridge()
  assert.deepEqual(pump(bridge, 0, { type: 'tool/call' }), START)
  assert.deepEqual(pump(bridge, 1000, { type: 'turn/end' }), DONE)

  // The blocked attempt is the turn's first call, so close and retry it.
  assert.deepEqual(pump(bridge, START_COOLDOWN_MS - 1, { type: 'tool/call' }), [])
  assert.deepEqual(pump(bridge, START_COOLDOWN_MS, { type: 'turn/end' }), DONE)
  assert.deepEqual(pump(bridge, START_COOLDOWN_MS, { type: 'tool/call' }), START)
})

test('event bridge: 思考/完成 share a 2-per-5-minute bucket (rolling window)', () => {
  const bridge = makeBridge()
  assert.deepEqual(pump(bridge, 0, { type: 'turn/end' }), DONE)
  assert.deepEqual(pump(bridge, 1000, { type: 'turn/end' }), DONE)
  assert.deepEqual(pump(bridge, 2000, { type: 'turn/end' }), [])
  assert.deepEqual(pump(bridge, QUIET_WINDOW_MS - 1, { type: 'turn/end' }), [])

  // At exactly five minutes the first trigger leaves the window; the second
  // is still inside it, so one slot has opened up.
  assert.deepEqual(pump(bridge, QUIET_WINDOW_MS, { type: 'turn/end' }), DONE)
  assert.deepEqual(pump(bridge, QUIET_WINDOW_MS + 1, { type: 'turn/end' }), [])

  assert.equal(QUIET_MAX, 2)
})

test('event bridge: live.done is a turn/end alias', () => {
  const bridge = makeBridge()
  assert.deepEqual(pump(bridge, 0, { type: 'tool/call' }), START)
  assert.deepEqual(pump(bridge, 1000, { type: 'live.done' }), DONE)
  // live.done closed the turn and 46 s have passed, so 开工 is back.
  assert.deepEqual(pump(bridge, 46000, { type: 'tool/call' }), START)
})

test('event bridge: no input, unknown input, or future input emits nothing', () => {
  const bridge = makeBridge()
  assert.deepEqual(bridge.tick(0), [])
  assert.deepEqual(bridge.tick(60000), [])

  bridge.feed({ type: 'user/message', text: 'hi', at: 61000 })
  bridge.feed({ type: 'approval/select', at: 61000 })
  bridge.feed(null)
  bridge.feed('tool/call')
  assert.deepEqual(bridge.tick(61000), [])

  // An event stamped in the future stays queued until the clock reaches it.
  bridge.feed({ type: 'tool/call', at: 70000 })
  assert.deepEqual(bridge.tick(69000), [])
  assert.deepEqual(bridge.tick(70000), START)
})

test('event bridge: events without `at` are placed on the tick clock', () => {
  let clock = 0
  const bridge = createEventBridge({ now: () => clock })
  bridge.feed({ type: 'tool/call' })
  clock = 1000
  // tick() with no argument asks the injected `now` for the time.
  assert.deepEqual(bridge.tick(), START)

  bridge.feed({ type: 'tool/call' })
  clock = 2000
  assert.deepEqual(bridge.tick(2000), THINK)
})

test('event bridge: reset clears the turn and both cooldowns', () => {
  const bridge = makeBridge()
  assert.deepEqual(pump(bridge, 0, { type: 'tool/call' }), START)
  assert.deepEqual(pump(bridge, 1000, { type: 'tool/result' }), DONE)
  bridge.reset()
  // Fresh again: no 45 s wait, no remembered turn, no quiet bucket.
  assert.deepEqual(pump(bridge, 1000, { type: 'tool/call' }), START)
  assert.deepEqual(pump(bridge, 2000, { type: 'tool/result' }), DONE)
})

test('event bridge: feed text / lines provider fill the notice text', () => {
  const withLines = makeBridge({ lines: { 开工: '主人，开工啦~', 思考: '让本鱼想想。' } })
  assert.deepEqual(pump(withLines, 0, { type: 'tool/call' }), [
    { type: 'notice', event: '开工', text: '主人，开工啦~' },
    { type: 'mood', name: '问候' },
  ])
  assert.deepEqual(pump(withLines, 1000, { type: 'tool/call' }), [
    { type: 'notice', event: '思考', text: '让本鱼想想。' },
    { type: 'mood', name: '思考' },
  ])

  // Per-event text wins; a function provider is supported too.
  const fn = makeBridge({ lines: event => (event === '完成' ? '搞定。' : '') })
  assert.deepEqual(pump(fn, 0, { type: 'turn/end', text: '做完啦' }), [
    { type: 'notice', event: '完成', text: '做完啦' },
    { type: 'nod', size: 1 },
  ])
  assert.deepEqual(pump(fn, 1000, { type: 'turn/end' }), [
    { type: 'notice', event: '完成', text: '搞定。' },
    { type: 'nod', size: 1 },
  ])
})
