/**
 * Motion v3 production port — R8 AC1.
 *
 * Covers the pure-module contract that the renderer wiring relies on:
 *   engine tick/blacklist, pose springs (from moods.toPoses()), hand gestures,
 *   expression flashes and mood store persistence. S6b removed the in-engine
 *   director (idle is Behavior, speech rhythm is speaking-director.js), so the
 *   engine must stay silent until something hands it an event. S7 deleted the
 *   v2 motion tree plus the unused experiment bus/bubble modules, so this file
 *   no longer covers them.
 *
 * Run:  cd plugin && node test/motion-v3.test.mjs
 * Pure Node: no DOM, no network, and no dependency on `experiments/`.
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import {
  createEngine,
  createExpressionStore,
  createBody,
  createLine,
  createView,
  createBehavior,
  createContent,
  createInteraction,
  createEventBridge,
  createSpeakingDirector,
  GESTURES,
  EXPRESSIONS,
} from '../src/motion/v3/index.js'
import { createPosePlayer } from '../src/motion/v3/pose-player.js'
import { createComposer } from '../src/motion/v3/compose-v3.js'
import { toPoses } from '../src/motion/v3/moods.js'
import { stepSpring, SPRING_MAX_DT } from '../src/motion/v3/spring.js'
import { FLASH_MAX_MS } from '../src/motion/v3/expression-layer.js'
import { PHYSICS_OUTPUT_SET, NEUTRAL } from '../src/motion/v3/params.js'
import { clampParam } from '../src/motion/v3/param-ranges.js'
import { assertWritable, isForbiddenWrite } from '../shared/model-params.js'

const STEP = 1000 / 60
const CONTEXT_IDLE = { context: 'idle' }
const PHYSICS_HEAD_KEYS = ['ParamAngleX', 'ParamAngleY', 'ParamAngleZ']
const PHYSICS_BODY_KEYS = ['ParamBodyAngleX', 'ParamBodyAngleY', 'ParamBodyAngleZ']

function run(engine, frames, ctx = CONTEXT_IDLE) {
  const rows = []
  for (let i = 0; i < frames; i += 1) rows.push(engine.tick(STEP, ctx))
  return rows
}

function assertFiniteParams(params, label) {
  for (const [id, value] of Object.entries(params)) {
    assert.ok(Number.isFinite(value), `${label}: ${id} is not finite (${value})`)
  }
}

test('index: barrel exposes the public entry points and frozen lexicons', () => {
  assert.equal(typeof createEngine, 'function')
  assert.equal(typeof createExpressionStore, 'function')
  // S7: the page-composed layers are exported too, so an external harness can
  // build the same stack without path imports.
  assert.equal(typeof createBehavior, 'function')
  assert.equal(typeof createContent, 'function')
  assert.equal(typeof createInteraction, 'function')
  assert.equal(typeof createEventBridge, 'function')
  assert.equal(typeof createSpeakingDirector, 'function')
  assert.equal(typeof createBody, 'function')
  assert.equal(typeof createLine, 'function')
  assert.equal(typeof createView, 'function')
  assert.ok(GESTURES && typeof GESTURES === 'object')
  assert.ok(EXPRESSIONS && typeof EXPRESSIONS === 'object')
  // The gestures/expressions the daily loop asks for must exist by name.
  for (const name of ['wave_hi', 'shy_cover', 'grass_sway']) {
    assert.ok(GESTURES[name], `missing gesture ${name}`)
  }
  assert.ok(EXPRESSIONS.basin, 'missing basin expression')
  assert.ok(Object.isFrozen(GESTURES))
  assert.ok(Object.isFrozen(EXPRESSIONS))
})

test('engine: 60 s at 60 Hz is finite, in range, and never writes physics outputs', () => {
  const engine = createEngine({ seed: 20261127 })
  let frames = 0
  const seen = new Set()
  for (const frame of run(engine, 3600)) {
    frames += 1
    assertFiniteParams(frame.params, `frame ${frames}`)
    for (const [id, value] of Object.entries(frame.params)) {
      // clampParam is the identity on every composed value: nothing escapes the
      // moc3 min/max table.
      assert.equal(clampParam(id, value), value, `${id}=${value} outside model range`)
      assert.equal(isForbiddenWrite(id), false, `engine wrote forbidden ${id}`)
      assert.equal(PHYSICS_OUTPUT_SET.has(id), false, `engine wrote physics output ${id}`)
      seen.add(id)
    }
    assert.ok(Number.isFinite(frame.state.gaze.x) && Number.isFinite(frame.state.gaze.y))
    assert.ok(Number.isFinite(frame.state.mouth))
  }
  assert.equal(frames, 3600)
  assert.ok(seen.size >= 40, `only ${seen.size} parameter ids composed`)
  for (const id of [...PHYSICS_HEAD_KEYS, ...PHYSICS_BODY_KEYS]) {
    assert.equal(id in engine.snapshot().params, false, `${id} leaked into snapshot.params`)
  }
  // S6b: there is no in-engine director any more. A quiet engine must have
  // performed nothing on its own (Behavior + the speaking director live in the
  // page), which is the "no second idle scheduler" regression guard.
  const counts = engine.snapshot().counts
  assert.equal(counts.poseStarts, 0, `engine posed on its own: ${counts.poseStarts}`)
  assert.equal(counts.flashStarts, 0, `engine flashed on its own: ${counts.flashStarts}`)
  assert.equal(counts.gestureStarts, 0, `engine gestured on its own: ${counts.gestureStarts}`)
  assert.equal(counts.nodCount, 0, `engine nodded on its own: ${counts.nodCount}`)
  assert.equal(engine.snapshot().director, null, 'the removed director still reports a snapshot')
  assert.equal(engine.composer.stats.rejectedTotal, 0)
})

test('compose: ParamAngle*/ParamBodyAngle* are rejected, not silently written', () => {
  const composer = createComposer()
  const { params, rejected } = composer.compose({
    pose: {
      ParamAngleX: 12, ParamAngleY: -8, ParamAngleZ: 4,
      ParamBodyAngleX: 3, ParamBodyAngleY: -2,
      AngleX: 6,
    },
    expression: { ParamBrowLAngle: 1 },
  })
  // The composer rejects by the physics-output table; the shared blacklist is
  // the renderer's second line of defence and covers every head/body output.
  const rejectedIds = [...PHYSICS_HEAD_KEYS, 'ParamBodyAngleX']
  for (const id of rejectedIds) {
    assert.ok(rejected.includes(id), `${id} should be rejected`)
    assert.equal(id in params, false, `${id} should not be written`)
  }
  assert.equal(params.AngleX, 6, 'the writable head controller still passes')
  assert.deepEqual(Object.keys(params).filter(id => PHYSICS_OUTPUT_SET.has(id)), [])

  for (const id of [...PHYSICS_HEAD_KEYS, ...PHYSICS_BODY_KEYS]) {
    assert.equal(isForbiddenWrite(id), true, `${id} must be blacklisted`)
    assert.throws(() => assertWritable(id), /physics output/)
  }
  assert.equal(assertWritable('AngleX'), 'AngleX')

  // A normal frame starts from the neutral rest state (no stale data).
  const rest = composer.compose({})
  assert.equal(rest.params.ParamBreath, NEUTRAL.ParamBreath)
  assert.equal(rest.params.Clothes1, 1)
  assert.equal(rest.params.Param56, 1)
})

test('pose-player: 200–400 ms springs settle within 500 ms, with anticipation + overshoot', () => {
  for (const duration of [200, 300, 400]) {
    const player = createPosePlayer({ initialPose: { name: 'rest', channels: { AngleX: 0 } } })
    player.reset({ name: 'rest', channels: { AngleX: 0 } })
    player.play({ name: 'tilt', channels: { AngleX: 10 }, duration })
    assert.equal(player.snapshot().duration, duration)

    let settledAt = null
    let min = Infinity
    let max = -Infinity
    let t = 0
    for (let i = 0; i < 60; i += 1) {
      const frame = player.tick(STEP)
      t += STEP
      min = Math.min(min, frame.values.AngleX)
      max = Math.max(max, frame.values.AngleX)
      if (!frame.transitioning && settledAt === null) settledAt = t
    }
    assert.ok(settledAt !== null, `duration ${duration} never settled`)
    assert.ok(settledAt >= 200 && settledAt <= 500, `settled at ${settledAt} ms (duration ${duration})`)
    assert.ok(min < -0.05, `no anticipation dip (min ${min}) at duration ${duration}`)
    assert.ok(max > 10.5, `no overshoot (max ${max}) at duration ${duration}`)
    assert.ok(player.lastTransition.maxOvershootRatio > 0.1, 'reported overshoot ratio too small')
    assert.equal(player.values.AngleX, 10, 'settles exactly on the target')
  }

  // The brief allows 200–500 ms only; the player clamps hostile durations.
  const clamped = createPosePlayer({ initialPose: { name: 'rest', channels: {} } })
  clamped.play({ name: 'a', channels: { AngleZ: 1 } }, { durationMs: 20 })
  assert.equal(clamped.snapshot().duration, 200)
  clamped.tick(500)
  clamped.play({ name: 'b', channels: { AngleZ: -1 } }, { durationMs: 5000 })
  assert.equal(clamped.snapshot().duration, 500)
})

test('poses: the engine pose set is moods.toPoses(), not a separate fallback library', () => {
  const poses = toPoses()
  assert.ok(poses.length >= 38, `only ${poses.length} mood poses`)
  assert.ok(poses.some(pose => pose.name === '害羞' && Object.keys(pose.channels).length >= 3))
  for (const pose of poses) {
    assert.ok(pose.name && pose.channels && typeof pose.channels === 'object')
    assert.ok(pose.duration >= 200 && pose.duration <= 500, `${pose.name} duration ${pose.duration}`)
  }
  // The engine rest pose is the first mood recipe (empty channels = rest).
  const engine = createEngine({ seed: 2 })
  assert.equal(engine.snapshot().pose.pose, poses[0].name)
})

test('spring: converges, and a long frame is capped at SPRING_MAX_DT', () => {
  const velocity = { value: 0 }
  let value = 0
  for (let i = 0; i < 60; i += 1) {
    value = stepSpring(value, 1, velocity, { stiffness: 134, damping: 27, mass: 1.31, dt: 1 / 60 })
  }
  assert.ok(Math.abs(value - 1) < 0.05, `spring value ${value}`)
  assert.equal(SPRING_MAX_DT, 0.05)
  const huge = stepSpring(0, 1, { value: 0 }, { dt: 10 })
  assert.ok(Number.isFinite(huge))
  assert.ok(huge < 1.2, `10 s frame produced ${huge}`)
})

test('engine: a pose cue reaches its target in 200–500 ms and reports the spring overshoot', () => {
  for (const name of ['害羞', '歪头', '震惊']) {
    const engine = createEngine({ seed: 3 })
    engine.tick(STEP, CONTEXT_IDLE)
    const t0 = engine.timeMs
    // The mood recipes carry the 480 ms DeepFish transition; force the brief's
    // 200–500 ms window here so this test measures the spring, not the recipe.
    const result = engine.applyEvent({ type: 'pose', name, durationMs: 300 })
    assert.equal(result.ok, true)

    let poseEndAt = null
    for (let i = 0; i < 90 && poseEndAt === null; i += 1) {
      const frame = engine.tick(STEP, CONTEXT_IDLE)
      if (frame.events.some(event => event.type === 'pose-end')) poseEndAt = engine.timeMs - t0
    }
    assert.ok(poseEndAt !== null, `${name} never finished its transition`)
    assert.ok(poseEndAt >= 200 && poseEndAt <= 500, `${name} settled at ${poseEndAt} ms`)
    const snapshot = engine.snapshot()
    assert.equal(snapshot.pose.pose, name)
    assert.ok(snapshot.pose.lastTransition, 'no transition report')
    assert.ok(snapshot.pose.lastTransition.maxOvershootRatio > 0.1, `${name} overshoot missing`)
  }
})

test('gestures: wave_hi / shy_cover / grass_sway play, drive their switch, stay finite', () => {
  for (const name of ['wave_hi', 'shy_cover', 'grass_sway']) {
    const engine = createEngine({ seed: 15 })
    assert.equal(engine.hand.play(name, { holdMs: 700 }), true, `${name} refused to play`)
    const expectedSwitch = GESTURES[name].switch
    let switchOn = false
    for (let i = 0; i < 60; i += 1) {
      const frame = engine.tick(STEP, CONTEXT_IDLE)
      assertFiniteParams(frame.params, `${name} frame ${i}`)
      if (i === 12) {
        const snap = engine.snapshot().hand
        assert.equal(snap.target, name, `${name} not targeting after 200 ms`)
        assert.equal(snap.active, name)
        if (frame.params[expectedSwitch] === 1) switchOn = true
      }
    }
    assert.equal(switchOn, true, `${name} did not assert its ${expectedSwitch} switch`)
  }
})

test('expression: basin flash sets key10 for its hold and clears afterwards', () => {
  const engine = createEngine({ seed: 5 })
  assert.equal(engine.applyEvent({ type: 'flash', name: 'basin', durationMs: 3500 }).ok, true)
  let maxKey10 = 0
  let last = null
  for (let i = 0; i < 300; i += 1) {
    last = engine.tick(STEP, CONTEXT_IDLE)
    assertFiniteParams(last.params, `basin frame ${i}`)
    maxKey10 = Math.max(maxKey10, last.params.key10 ?? 0)
  }
  assert.equal(maxKey10, 1, 'the basin prop never reached full weight')
  assert.equal(last.params.key10, 0, 'the basin prop did not expire')
})

test('expression: a 3500 ms basin prop holds at 3 s and releases by 4 s', () => {
  assert.equal(FLASH_MAX_MS, 4000, 'long props must not be clamped to 1.2 s')
  const engine = createEngine({ seed: 6 })
  assert.equal(engine.applyEvent({ type: 'flash', name: 'basin', durationMs: 3500 }).ok, true)

  let frame = null
  for (let i = 0; i < 180; i += 1) frame = engine.tick(STEP, CONTEXT_IDLE) // 3000 ms
  assert.equal(frame.params.key10, 1, 'basin should still be worn at 3 s')
  const heldEntry = engine.snapshot().expressions.entries.find(entry => entry.name === 'basin')
  assert.ok(heldEntry, 'basin entry disappeared before its hold ended')
  assert.equal(heldEntry.state, 'hold')

  for (let i = 0; i < 60; i += 1) frame = engine.tick(STEP, CONTEXT_IDLE) // 4000 ms
  assert.equal(frame.params.key10, 0, 'basin should be releasing by 4 s')
  const releasingEntry = engine.snapshot().expressions.entries.find(entry => entry.name === 'basin')
  assert.ok(releasingEntry && releasingEntry.state === 'out', 'basin should be in its release phase at 4 s')

  for (let i = 0; i < 30; i += 1) frame = engine.tick(STEP, CONTEXT_IDLE) // 4500 ms
  assert.equal(frame.params.key10, 0)
  assert.equal(engine.snapshot().expressions.entries.some(entry => entry.name === 'basin'), false, 'basin entry should be gone after release')
})

test('store: default half-life 10 min halves intensity, 30 min expires to neutral', () => {
  let now = 0
  const store = createExpressionStore({ now: () => now })
  store.setMood('happy', 0.9)
  assert.equal(store.mood.name, 'happy')
  assert.equal(store.mood.intensity, 0.9)

  now = 10 * 60 * 1000
  const half = store.mood
  assert.equal(half.name, 'happy')
  assert.ok(Math.abs(half.intensity - 0.45) < 1e-9, `half-life intensity ${half.intensity}`)

  now = 30 * 60 * 1000
  const expired = store.mood
  assert.equal(expired.name, 'neutral')
  assert.equal(expired.intensity, 0.5)
})

test('store: repeated reads decay once, so polling never compounds the decay', () => {
  let now = 0
  const store = createExpressionStore({ now: () => now })
  store.setMood('happy', 0.9)

  now = 10 * 60 * 1000
  for (let read = 1; read <= 3; read += 1) {
    const mood = store.mood
    assert.equal(mood.name, 'happy', `read ${read} lost the mood`)
    assert.ok(Math.abs(mood.intensity - 0.45) < 1e-9, `read ${read} compounded to ${mood.intensity}`)
  }
  // Second half-life: the cursor continues from 10 min, not from t = 0.
  now = 20 * 60 * 1000
  const atTwenty = store.mood
  assert.ok(Math.abs(atTwenty.intensity - 0.225) < 1e-9, `20 min intensity ${atTwenty.intensity}`)

  now = 30 * 60 * 1000
  for (let read = 1; read <= 2; read += 1) {
    const mood = store.mood
    assert.equal(mood.name, 'neutral')
    assert.equal(mood.intensity, 0.5)
  }

  // A new mood re-anchors the cursor at the write, so it decays from there.
  store.setMood('shy', 0.8)
  now = 40 * 60 * 1000
  const atForty = store.mood
  assert.ok(Math.abs(atForty.intensity - 0.4) < 1e-9, `setMood cursor intensity ${atForty.intensity}`)
})

test('store: serialize/restore round-trips mood + modifiers and tolerates bad JSON', () => {
  let now = 0
  const store = createExpressionStore({ now: () => now })
  store.setMood('shy', 0.8)
  store.flash('blush', 1000, 0.9)
  const json = store.serialize()
  const encoded = JSON.parse(json)
  assert.equal(encoded.version, 1)
  assert.equal(encoded.mood.name, 'shy')
  assert.equal(encoded.mood.intensity, 0.8)
  assert.equal(encoded.modifiers.length, 1)

  now = 500
  const restored = createExpressionStore({ now: () => now })
  const snapshot = restored.restore(json)
  assert.equal(snapshot.mood.name, 'shy')
  assert.ok(snapshot.mood.intensity <= 0.8 && snapshot.mood.intensity >= 0.79, `decayed to ${snapshot.mood.intensity}`)
  assert.equal(snapshot.modifiers.length, 1)
  assert.equal(snapshot.modifiers[0].name, 'blush')

  now = 2000
  assert.equal(restored.snapshot().modifiers.length, 0, 'the accent should have expired')

  const bad = createExpressionStore({ now: () => 0 })
  assert.equal(bad.restore('{not json').mood.name, 'neutral')
  assert.equal(bad.restore(JSON.stringify({ version: 1, mood: null })).mood.name, 'neutral')
})

test('store: storage adapter save/load keeps the mood across a reload', () => {
  const memory = new Map()
  const storage = {
    getItem: key => (memory.has(key) ? memory.get(key) : null),
    setItem: (key, value) => { memory.set(key, value) },
  }
  let now = 0
  const store = createExpressionStore({ storage, now: () => now })
  store.setMood('love', 0.7)
  store.flash('heartEyes', 5000, 0.8)
  assert.equal(store.save(), true)
  assert.ok(memory.size >= 1)

  now = 1000
  const reloaded = createExpressionStore({ storage, now: () => now })
  const snapshot = reloaded.load()
  assert.equal(snapshot.mood.name, 'love')
  assert.equal(snapshot.modifiers.length, 1)
  assert.equal(snapshot.modifiers[0].name, 'heartEyes')

  // No storage means save is a no-op, never a throw.
  assert.equal(createExpressionStore({ now: () => 0 }).save(), false)
})

test('engine: S6b — no autonomous acting; Behavior/speaking events still drive it', () => {
  // 100 s of idle used to produce poses/flashes/nods from the director. Now the
  // engine must emit nothing but its own animation frames until it is handed an
  // event; the idle cadence itself is covered by test/behavior.test.mjs (7–13
  // draws per 10 min, 45–90 s apart) and speech by test/speaking-director.test.mjs.
  const engine = createEngine({ seed: 77 })
  let events = 0
  for (let i = 0; i < 6000; i += 1) {
    events += engine.tick(STEP, CONTEXT_IDLE).events.filter(e =>
      e.type === 'pose' || e.type === 'gesture' || e.type === 'nod' || e.type === 'expression-flash').length
  }
  assert.equal(events, 0, `engine performed ${events} events without input`)

  // The same engine still reacts to the events the client forwards.
  engine.applyEvent({ type: 'gesture', name: 'chest', holdMs: 600 })
  engine.applyEvent({ type: 'nod', size: 1 })
  engine.applyEvent({ type: 'flash', name: 'basin', durationMs: 400 })
  const counts = engine.snapshot().counts
  assert.equal(counts.gestureStarts, 1, 'an explicit gesture is still performed')
  assert.equal(counts.nodCount, 1, 'an explicit nod is still performed')
  assert.equal(counts.flashStarts, 1, 'an explicit flash is still performed')
  assert.equal(counts.poseStarts, 0, 'a gesture/nod must not start a pose')
  assert.equal(engine.snapshot().hand.target, 'chest')

  // `director:false` (the pre-S6b renderer call) is accepted and ignored.
  const legacy = createEngine({ seed: 1, director: false })
  for (let i = 0; i < 60; i += 1) legacy.tick(STEP, CONTEXT_IDLE)
  assert.equal(legacy.snapshot().counts.poseStarts, 0, 'legacy director flag revived the director')
})
