/**
 * W3 · host interaction consumer.
 *
 * The v1 desktop page POSTed `/desktop/live2d/interaction`, the route published
 * a bus frame, and nobody consumed it (DIAGNOSIS.md "死闭环"). These tests pin
 * the frozen contract `createInteractionConsumer({bus, logger}) →
 * {start(), stop(), last()}` and prove the loop now has an end:
 *
 *   routes POST → cue bus → consumer.last() → /info.lastInteractionAt
 *
 * Run: node test/desktop-interaction-consumer.test.mjs
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import { createCueBus } from '../bridge/cue-bus.js'
import { createInteractionConsumer, normalizeInteractionFrame } from '../bridge/interaction-consumer.js'

function captureLogger() {
  const lines = []
  return {
    lines,
    info: message => lines.push(String(message)),
    warn: message => lines.push(`WARN ${String(message)}`),
    debug: () => {},
  }
}

test('consumer records the newest interaction frame', () => {
  const bus = createCueBus()
  const logger = captureLogger()
  const consumer = createInteractionConsumer({ bus, logger })
  try {
    assert.equal(consumer.last(), null)
    assert.equal(consumer.start(), true)
    assert.equal(consumer.start(), true) // idempotent: one subscription only

    bus.publish({ type: 'interaction', kind: 'tap', zone: 'head', x: 12, y: 34, from: 'desktop', at: 1000 })
    const tap = consumer.last()
    assert.deepEqual(
      { kind: tap.kind, zone: tap.zone, x: tap.x, y: tap.y, from: tap.from, at: tap.at },
      { kind: 'tap', zone: 'head', x: 12, y: 34, from: 'desktop', at: 1000 },
    )
    assert.equal(consumer.count, 1)
    assert.equal(bus.subscriberCount, 1)
    assert.match(logger.lines.join('\n'), /interaction tap zone=head from=desktop/)

    bus.publish({ type: 'interaction', kind: 'drag', x: 1, y: 2, from: 'desktop' })
    assert.equal(consumer.last().kind, 'drag')
    assert.equal(consumer.count, 2)
  } finally {
    consumer.stop()
    bus.close()
  }
})

test('consumer ignores other bus frames and malformed interactions', () => {
  const bus = createCueBus()
  const consumer = createInteractionConsumer({ bus })
  try {
    consumer.start()
    bus.publish({ type: 'cue', emotion: 'happy' })
    bus.publish({ type: 'notice', text: 'hi' })
    const raw = { type: 'interaction', data: {} } // no kind
    bus.publish(raw)
    assert.equal(consumer.last(), null)
    assert.equal(consumer.count, 0)
    assert.equal(normalizeInteractionFrame(raw), null)
    assert.equal(normalizeInteractionFrame(null), null)
    assert.equal(normalizeInteractionFrame({ type: 'cue', data: { kind: 'tap' } }), null)

    // Unknown kinds still record (the route validates kinds; the consumer keeps
    // forward compatibility for a newer page).
    bus.publish({ type: 'interaction', kind: 'gaze', zone: null })
    assert.equal(consumer.last().kind, 'gaze')
    assert.equal(consumer.last().zone, null)
    assert.equal(consumer.last().x, null)
    assert.equal(consumer.count, 1)
  } finally {
    consumer.stop()
    bus.close()
  }
})

test('stop() unsubscribes and start()/stop() are safe without a bus', () => {
  const bus = createCueBus()
  const consumer = createInteractionConsumer({ bus })
  consumer.start()
  bus.publish({ type: 'interaction', kind: 'tap', zone: 'faceLeft' })
  assert.equal(consumer.count, 1)
  assert.equal(consumer.running, true)
  assert.equal(consumer.stop(), true)
  assert.equal(consumer.running, false)
  bus.publish({ type: 'interaction', kind: 'tap', zone: 'body' })
  assert.equal(consumer.count, 1) // stopped: no further records
  assert.equal(consumer.stop(), true) // idempotent
  bus.close()

  const noBus = createInteractionConsumer({})
  assert.equal(noBus.start(), false)
  assert.equal(noBus.last(), null)
})

test('normalizeInteractionFrame fills defaults from the bus frame', () => {
  const record = normalizeInteractionFrame(
    { type: 'interaction', data: { kind: 'hover', zone: 'tail' }, at: 555, seq: 7 },
    () => 999,
  )
  assert.deepEqual(record, {
    kind: 'hover', zone: 'tail', x: null, y: null, from: 'desktop', at: 555, seq: 7,
  })
  const noAt = normalizeInteractionFrame({ type: 'interaction', data: { kind: 'tap' } }, () => 999)
  assert.equal(noAt.at, 999)
  assert.equal(noAt.from, 'desktop')
})

test('optional notice echo publishes after the interaction (off by default)', () => {
  const bus = createCueBus()
  const quiet = createInteractionConsumer({ bus })
  try {
    quiet.start()
    bus.publish({ type: 'interaction', kind: 'tap', zone: 'head' })
    assert.equal(bus.snapshot().length, 1) // only the interaction itself
  } finally {
    quiet.stop()
  }

  const echoBus = createCueBus()
  const echo = createInteractionConsumer({ bus: echoBus, publishNotice: true })
  try {
    echo.start()
    echoBus.publish({ type: 'interaction', kind: 'tap', zone: 'head' })
    const frames = echoBus.snapshot()
    assert.equal(frames.length, 2)
    assert.equal(frames[1].type, 'notice')
    assert.equal(frames[1].data.source, 'desktop-interaction')
  } finally {
    echo.stop()
    echoBus.close()
    bus.close()
  }
})
