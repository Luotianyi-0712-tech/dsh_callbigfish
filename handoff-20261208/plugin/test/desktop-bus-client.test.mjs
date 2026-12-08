/**
 * W2 · stage bus client (AC3 wiring, headless).
 *
 * `plugin/src/bus-client.js` folds the SSE stream into text + cues. Tested
 * against a fake EventSource so the ordering rules (speech start/delta/settle,
 * plan swap, cue normalisation, reconnect) are deterministic.
 *
 * Run: node --test test/desktop-bus-client.test.mjs
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import { createBusClient } from '../src/bus-client.js'

class FakeEventSource {
  static instances = []
  constructor(url) {
    this.url = url
    this.listeners = new Map()
    this.closed = false
    this.onopen = null
    this.onerror = null
    this.onmessage = null
    FakeEventSource.instances.push(this)
  }

  addEventListener(type, fn) {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set())
    this.listeners.get(type).add(fn)
  }

  open() {
    this.onopen?.()
  }

  fail() {
    this.closed = true
    this.onerror?.(new Error('disconnected'))
  }

  emit(type, payload) {
    for (const fn of this.listeners.get(type) || []) {
      fn({ type, data: typeof payload === 'string' ? payload : JSON.stringify(payload) })
    }
  }

  close() {
    this.closed = true
  }
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

function freshClient(options = {}) {
  FakeEventSource.instances = []
  return createBusClient({ EventSource: FakeEventSource, retryDelays: [10], ...options })
}

test('hello snapshot lands before any frame', () => {
  const bus = freshClient()
  const seen = []
  bus.on('hello', data => seen.push(data))
  bus.connect()
  const source = FakeEventSource.instances.at(-1)
  source.open()
  source.emit('hello', {
    v: 1,
    hostId: 'luo-test',
    label: '姐姐·DSH',
    epoch: 'e1',
    seq: 4,
    state: { emotion: 'happy', intensity: 0.8, outfit: 'P2', speech: { text: '', done: true } },
  })
  const snapshot = bus.snapshot()
  assert.equal(seen.length, 1)
  assert.equal(snapshot.status, 'open')
  assert.equal(snapshot.hostId, 'luo-test')
  assert.equal(snapshot.label, '姐姐·DSH')
  assert.equal(snapshot.protocol, 1)
  assert.equal(snapshot.epoch, 'e1')
  assert.equal(snapshot.seq, 4)
  assert.equal(snapshot.emotion, 'happy')
  assert.equal(snapshot.outfit, 'P2')
  bus.close()
})

test('speech start/delta/settle accumulate one growing string', () => {
  const bus = freshClient()
  const texts = []
  bus.onText(({ text, done }) => texts.push({ text, done }))
  bus.connect()
  const source = FakeEventSource.instances.at(-1)
  source.open()

  source.emit('speech', { phase: 'start', id: 'sp-1', text: '主人', done: false })
  source.emit('speech', { phase: 'delta', id: 'sp-1', text: '，欢迎', done: false })
  source.emit('speech', { phase: 'delta', id: 'sp-1', text: '回来。', done: false })
  source.emit('speech', { phase: 'settle', id: 'sp-1', done: true })

  assert.deepEqual(texts.map(entry => entry.text), ['主人', '主人，欢迎', '主人，欢迎回来。', '主人，欢迎回来。'])
  assert.deepEqual(texts.map(entry => entry.done), [false, false, false, true])
  assert.equal(bus.text, '主人，欢迎回来。')
  assert.equal(bus.snapshot().done, true)
  bus.close()
})

test('turn start resets the line; plan is attached to the next text update', () => {
  const bus = freshClient()
  const texts = []
  const plans = []
  bus.onText(entry => texts.push(entry))
  bus.on('plan', plan => plans.push(plan))
  bus.connect()
  const source = FakeEventSource.instances.at(-1)
  source.open()

  source.emit('speech', { phase: 'start', text: '第一句', done: false })
  source.emit('turn', { phase: 'start', turn: 2 })
  assert.equal(bus.text, '')

  const plan = {
    beats: [{ startChar: 0, endChar: 2, emotion: 'happy', intensity: 0.7, motion: 'hand_raise', look: 'user', outfit: 'keep' }],
  }
  source.emit('plan', { id: 'plan-1', planSource: 'rules', plan })
  source.emit('speech', { phase: 'start', text: '你好呀', done: false })

  assert.equal(plans.length, 1)
  const last = texts.at(-1)
  assert.equal(last.text, '你好呀')
  assert.deepEqual(last.plan, plan)
  bus.close()
})

test('cue frames are normalised and forwarded', () => {
  const bus = freshClient()
  const cues = []
  bus.onCue(cue => cues.push(cue))
  bus.connect()
  const source = FakeEventSource.instances.at(-1)
  source.open()

  source.emit('cue', { id: 'c1', emotion: 'excited', intensity: 0.9, motion: 'point_on', look: 'screen', outfit: 'P3' })
  source.emit('cue', { id: 'c2' })

  assert.deepEqual(cues[0], {
    emotion: 'excited', intensity: 0.9, motion: 'point_on', look: 'screen', outfit: 'P3',
  })
  assert.deepEqual(cues[1], {
    emotion: 'neutral', intensity: 0.6, motion: 'none', look: 'user', outfit: 'keep',
  })
  assert.equal(bus.snapshot().emotion, 'neutral')
  bus.close()
})

test('a dropped connection reconnects with a fresh hello', async () => {
  const bus = freshClient({ retryDelays: [5] })
  const statuses = []
  bus.on('status', entry => statuses.push(entry.status))
  bus.connect()
  const first = FakeEventSource.instances.at(-1)
  first.open()
  first.fail()
  assert.equal(statuses.includes('error'), true)
  assert.equal(statuses.includes('reconnecting'), true)

  await sleep(30)
  const second = FakeEventSource.instances.at(-1)
  assert.notEqual(second, first)
  assert.equal(first.closed, true)
  second.open()
  second.emit('hello', { v: 1, hostId: 'luo-test', seq: 1, state: { emotion: 'neutral' } })
  assert.equal(bus.snapshot().status, 'open')
  bus.close()
})

test('malformed frames and closed clients are inert', () => {
  const bus = freshClient()
  bus.connect()
  const source = FakeEventSource.instances.at(-1)
  source.open()
  source.emit('speech', 'not json{{{')
  source.emit('cue', 'null')
  assert.equal(bus.text, '')
  bus.close()
  assert.equal(bus.snapshot().status, 'closed')
  // Events after close are not delivered (the source is gone in a browser).
  source.emit('speech', { phase: 'start', text: 'after close', done: false })
  assert.equal(bus.text, '')
})

test('without an EventSource the client reports unsupported instead of throwing', () => {
  const bus = createBusClient({ EventSource: null })
  assert.equal(bus.connect(), false)
  assert.equal(bus.snapshot().status, 'unsupported')
})

test('call and video frames fold into the snapshot and are emitted', () => {
  const bus = freshClient()
  const calls = []
  const videos = []
  bus.on('call', call => calls.push(call))
  bus.on('video', video => videos.push(video))
  bus.connect()
  const source = FakeEventSource.instances.at(-1)
  source.open()

  source.emit('hello', {
    v: 1,
    hostId: 'luo-test',
    seq: 1,
    state: {
      speech: { text: '', done: true },
      call: { state: 'active', since: 1000, durationMs: 2000, sessionId: 'ses-a' },
      video: { url: 'https://example.invalid/watch', title: '演示', currentTime: 3 },
    },
  })
  assert.equal(bus.snapshot().call.state, 'active')
  assert.equal(bus.snapshot().call.durationMs, 2000)
  assert.equal(bus.snapshot().video.url, 'https://example.invalid/watch')

  source.emit('call', { call: { state: 'ended', durationMs: 5000, endReason: 'hangup', missed: false } })
  assert.equal(calls.length, 1)
  assert.equal(calls[0].state, 'ended')
  assert.equal(bus.snapshot().call.endReason, 'hangup')

  source.emit('video', { video: { url: 'https://example.invalid/next', currentTime: 12, paused: false } })
  assert.equal(videos.length, 1)
  assert.equal(bus.snapshot().video.currentTime, 12)
  // A malformed call state degrades to idle instead of reaching the UI.
  source.emit('call', { call: { state: 'zoom' } })
  assert.equal(bus.snapshot().call.state, 'idle')
  bus.close()
})

test('screen.state frames mirror the observation toggle', () => {
  const bus = freshClient()
  const seen = []
  bus.on('screen.state', value => seen.push(value))
  bus.connect()
  const source = FakeEventSource.instances.at(-1)
  source.open()
  source.emit('screen.state', { enabled: false, changed: true })
  assert.deepEqual(seen, [{ enabled: false }])
  assert.equal(bus.snapshot().screenEnabled, false)
  source.emit('screen.state', { enabled: true })
  assert.equal(bus.snapshot().screenEnabled, true)
  bus.close()
})

test('a companion/test settle flags the text so the stage keeps the speaking posture', () => {
  const bus = freshClient()
  const texts = []
  bus.onText(entry => texts.push(entry))
  bus.connect()
  const source = FakeEventSource.instances.at(-1)
  source.open()

  source.emit('speech', { phase: 'settle', id: 'sp-test-1', text: '主人，本鱼在呢。', at: 1234, source: 'test', companion: true })
  const testLine = texts.at(-1)
  assert.equal(testLine.text, '主人，本鱼在呢。')
  assert.equal(testLine.done, true, 'a test line is already settled')
  assert.equal(testLine.companion, true)
  assert.equal(testLine.source, 'test')
  assert.equal(bus.snapshot().companion, true)

  // A normal turn clears the flag again; the companion flag is not sticky.
  source.emit('turn', { phase: 'start', turn: 2 })
  assert.equal(bus.snapshot().companion, false)
  source.emit('speech', { phase: 'start', text: '正常回复', done: false })
  assert.equal(bus.snapshot().companion, false)
  assert.equal(texts.at(-1).companion, false)

  // `source:'companion'` (the reply-router path) is a companion line too.
  source.emit('speech', { phase: 'settle', id: 'sp-c-1', text: '陪伴的一句', source: 'companion' })
  assert.equal(texts.at(-1).companion, true)
  assert.equal(texts.at(-1).source, 'companion')
  bus.close()
})

test('静默流被判死：45s 心跳周期没帧就 close + 重拨', async () => {
  const bus = freshClient({ staleAfterMs: 40 })
  bus.connect()
  const first = FakeEventSource.instances.at(-1)
  first.open()
  assert.equal(bus.snapshot().status, 'open')
  await sleep(90)
  assert.equal(bus.snapshot().status === 'open', false, 'watchdog left open')
  assert.ok(FakeEventSource.instances.length >= 2, 'watchdog did not redial')
  assert.equal(first.closed, true, 'dead source must be closed')
  bus.close()
})

test('具名 ping 续命：有心跳就不重拨', async () => {
  const bus = freshClient({ staleAfterMs: 60 })
  bus.connect()
  const first = FakeEventSource.instances.at(-1)
  first.open()
  const count = FakeEventSource.instances.length
  for (let i = 0; i < 3; i += 1) {
    await sleep(30)
    first.emit('ping', { at: Date.now() })
  }
  assert.equal(FakeEventSource.instances.length, count, 'unexpected redial while pinging')
  assert.equal(first.closed, false)
  bus.close()
})
