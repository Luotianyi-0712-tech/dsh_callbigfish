/**
 * S8 · tempo table + the reduced-motion switch.
 *
 * `tempo.js` is the single table for the owner's pacing (transition 420–600 ms,
 * idle 12–24 s, flash 25–40 s, mood 30–60 s, gesture 25–45 s, tilt 90 s) and
 * for the caller-owned `fatfish.reducedMotion` switch.
 *
 * Engine contract under reduced motion: ambient `big` → 0 (head drift/sway
 * stop), `saccade` → 0.25 (eyes keep a quarter of their darts), breathing is
 * never scaled — it is not vestibular motion.
 *
 * Run:  cd plugin && node test/tempo.test.mjs
 * Pure Node: fake Storage, injected clock, fixed seed.
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import {
  TEMPO,
  REDUCED_MOTION_KEY,
  REDUCED_MOTION_GAINS,
  readReducedMotion,
} from '../src/motion/v3/tempo.js'
import { createEngine } from '../src/motion/v3/engine.js'

const STEP = 1000 / 60

test('tempo: the owner’s pacing table is frozen and complete', () => {
  assert.deepEqual(TEMPO.transitionMs, { min: 420, max: 600 })
  assert.deepEqual(TEMPO.idle, { minSec: 12, maxSec: 24 })
  assert.deepEqual(TEMPO.flash, { minSec: 25, maxSec: 40 })
  assert.deepEqual(TEMPO.mood, { minSec: 30, maxSec: 60 })
  assert.deepEqual(TEMPO.gesture, { minSec: 25, maxSec: 45 })
  assert.equal(TEMPO.tiltCooldownSec, 90)
  assert.equal(Object.isFrozen(TEMPO), true)
  assert.equal(Object.isFrozen(TEMPO.flash), true)
})

test('tempo: reduced motion is read from storage by the caller', () => {
  assert.equal(REDUCED_MOTION_KEY, 'fatfish.reducedMotion')
  const storage = value => ({ getItem: key => (key === REDUCED_MOTION_KEY ? value : null) })
  assert.equal(readReducedMotion(storage('1')), true)
  assert.equal(readReducedMotion(storage('0')), false)
  assert.equal(readReducedMotion(storage('true')), false)
  assert.equal(readReducedMotion(storage(null)), false)
  assert.equal(readReducedMotion(null), false)
  assert.equal(readReducedMotion({ getItem: () => { throw new Error('private mode') } }), false)
  assert.deepEqual({ ...REDUCED_MOTION_GAINS }, { big: 0, saccade: 0.25 })
})

test('engine: reducedMotion zeroes ambient drift, quarters saccades, keeps breath', () => {
  const normal = createEngine({ seed: 11 })
  const reduced = createEngine({ seed: 11, reducedMotion: true })
  let normalHead = 0
  let reducedHead = 0
  let reducedBreathLo = 1
  let reducedBreathHi = 0
  for (let i = 0; i < 600; i += 1) {
    const a = normal.tick(STEP, { context: 'idle' })
    const b = reduced.tick(STEP, { context: 'idle' })
    if (i > 300) {
      for (const frame of [a, b]) {
        const peak = Math.max(Math.abs(frame.state.ambient.head.x), Math.abs(frame.state.ambient.head.y), Math.abs(frame.state.ambient.head.z))
        if (frame === a) normalHead = Math.max(normalHead, peak)
        else reducedHead = Math.max(reducedHead, peak)
      }
    }
    reducedBreathLo = Math.min(reducedBreathLo, b.params.ParamBreath)
    reducedBreathHi = Math.max(reducedBreathHi, b.params.ParamBreath)
  }

  // Normal idle still drifts (the switch must not change the default page).
  assert.ok(normalHead > 1, `normal ambient head peak ${normalHead}`)
  // Reduced: no head drift/sway at all after the settle window…
  assert.ok(reducedHead < 0.001, `reduced ambient head peak ${reducedHead}`)
  // …but the chest keeps breathing the full 0..1 cycle.
  assert.ok(reducedBreathHi - reducedBreathLo > 0.9, `breath spread ${reducedBreathHi - reducedBreathLo}`)

  const snapshot = reduced.snapshot()
  assert.equal(snapshot.reducedMotion, true)
  assert.ok(snapshot.ambient.gains.big < 1e-6, `ambient big gain ${snapshot.ambient.gains.big}`)
  assert.ok(Math.abs(snapshot.ambient.gains.saccade - 0.25) < 1e-6, `ambient saccade gain ${snapshot.ambient.gains.saccade}`)
  assert.deepEqual(snapshot.ambient.gainScale, { big: 0, saccade: 0.25 })

  // The default engine is untouched: full ambient gains.
  const plain = normal.snapshot()
  assert.equal(plain.reducedMotion, false)
  assert.equal(plain.ambient.gainScale, null)
  assert.ok(Math.abs(plain.ambient.gains.big - 1) < 1e-6)
  assert.ok(Math.abs(plain.ambient.gains.saccade - 1) < 1e-6)
})
