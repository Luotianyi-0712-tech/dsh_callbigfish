/**
 * S6 — speaking director.
 *
 * Covers docs/port/SLICES.md S6 (speaking half of the old director): while she talks
 * the director nods every 1.2–2.4 s and makes a small hand gesture every
 * 5–9 s, never repeating the last two gestures, never stacking events, and it
 * drops the spoken clock when speech stops. Seedable, so acting is replayable.
 *
 * Run:  cd plugin && node test/speaking-director.test.mjs
 * Pure Node: no DOM, no timers; the clock is the `dtMs` argument.
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import {
  createSpeakingDirector,
  SPEAKING_GESTURES,
} from '../src/motion/v3/speaking-director.js'

const STEP = 50
const NOD_RANGE = [1200, 2400]
const GESTURE_RANGE = [5000, 9000]

/** Deterministic PRNG (mulberry32) so a seed is all a test needs. */
function mulberry32(seed) {
  let a = seed >>> 0
  return function random() {
    a = (a + 0x6D2B79F5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

/** Tick `ms` in `step` slices; returns `[{ t, events }]` with relative time. */
function runFrames(director, ms, speaking, step = STEP) {
  const frames = []
  let t = 0
  const count = Math.round(ms / step)
  for (let i = 0; i < count; i += 1) {
    t += step
    frames.push({ t, events: director.tick(step, { speaking }) })
  }
  return frames
}

function flatten(frames) {
  const out = []
  for (const frame of frames) {
    for (const event of frame.events) out.push({ ...event, t: frame.t })
  }
  return out
}

test('speaking director: 10 s of speech nods every 1.2–2.4 s and gestures at least once', () => {
  const director = createSpeakingDirector({ random: mulberry32(7) })
  const frames = runFrames(director, 10000, true)
  const events = flatten(frames)

  // Hard rule: a frame emits at most one event (no nod+gesture pile-ups).
  for (const frame of frames) assert.ok(frame.events.length <= 1, `stacked at ${frame.t}`)

  const nods = events.filter(event => event.type === 'nod')
  const gestures = events.filter(event => event.type === 'gesture')

  // 1.2–2.4 s spacing over 10 s leaves 4–8 nods; 5–9 s leaves 1–2 gestures.
  assert.ok(nods.length >= 4 && nods.length <= 8, `nod count ${nods.length}`)
  assert.ok(gestures.length >= 1 && gestures.length <= 2, `gesture count ${gestures.length}`)

  for (const nod of nods) {
    assert.ok(nod.size >= 0.6 && nod.size <= 1, `nod size ${nod.size}`)
  }
  for (let i = 1; i < nods.length; i += 1) {
    const gap = nods[i].t - nods[i - 1].t
    assert.ok(gap >= NOD_RANGE[0] - 1e-9 && gap <= NOD_RANGE[1] + STEP,
      `nod gap ${gap} at ${nods[i].t}`)
  }
  for (let i = 1; i < gestures.length; i += 1) {
    const gap = gestures[i].t - gestures[i - 1].t
    assert.ok(gap >= GESTURE_RANGE[0] - 1e-9 && gap <= GESTURE_RANGE[1] + STEP,
      `gesture gap ${gap} at ${gestures[i].t}`)
  }
  for (const gesture of gestures) {
    assert.ok(SPEAKING_GESTURES.includes(gesture.name), `unknown gesture ${gesture.name}`)
  }

  // A gesture never starts inside the 320 ms nod envelope.
  for (const gesture of gestures) {
    for (const nod of nods) {
      assert.ok(!(gesture.t > nod.t && gesture.t < nod.t + 320),
        `gesture at ${gesture.t} overlaps nod at ${nod.t}`)
    }
  }
})

test('speaking director: gestures never repeat within the last two', () => {
  const director = createSpeakingDirector({ random: mulberry32(11) })
  const gestures = flatten(runFrames(director, 120000, true))
    .filter(event => event.type === 'gesture')

  assert.ok(gestures.length >= 5, `only ${gestures.length} gestures in 120 s`)
  for (let i = 0; i < gestures.length; i += 1) {
    if (i >= 1) assert.notEqual(gestures[i].name, gestures[i - 1].name)
    if (i >= 2) assert.notEqual(gestures[i].name, gestures[i - 2].name)
  }
})

test('speaking director: stopping clears the clocks, the next sentence starts fresh', () => {
  const director = createSpeakingDirector({ random: mulberry32(3) })

  const first = flatten(runFrames(director, 10000, true))
  assert.ok(first.some(event => event.type === 'nod'))

  // While silent nothing is scheduled or emitted, no matter how long it lasts.
  assert.deepEqual(flatten(runFrames(director, 5000, false)), [])

  const resumeFrames = runFrames(director, 3000, true)
  const resumed = flatten(resumeFrames)
  // No stale due times: the full 1.2 s minimum passes before the first nod.
  for (const event of resumed) assert.ok(event.t >= NOD_RANGE[0], `early event at ${event.t}`)
  assert.ok(resumed.some(event => event.type === 'nod'), 'no nod after resuming')
  assert.equal(resumed.filter(event => event.type === 'gesture').length, 0, 'gesture fired too early')
})

test('speaking director: a fixed seed replays the same acting', () => {
  const a = flatten(runFrames(createSpeakingDirector({ random: mulberry32(42) }), 30000, true))
  const b = flatten(runFrames(createSpeakingDirector({ random: mulberry32(42) }), 30000, true))

  assert.ok(a.length > 0, 'seed 42 produced no events')
  assert.deepEqual(a, b)

  const c = flatten(runFrames(createSpeakingDirector({ random: mulberry32(43) }), 30000, true))
  assert.notDeepEqual(a, c)
})

test('speaking director: silence from the start emits nothing', () => {
  const director = createSpeakingDirector({ random: mulberry32(5) })
  assert.deepEqual(flatten(runFrames(director, 30000, false)), [])
  // A reset also drops everything, then silence stays silent.
  director.reset()
  assert.deepEqual(flatten(runFrames(director, 10000, false)), [])
})
