/**
 * S2 — ambient layer + gaze state machine.
 *
 * Port of DeepFish G1/G2 (`main/renderer/main.cpp` Drift / saccade / breath /
 * sway) and the owner's gaze rules (`docs/port/METHOD.md` §5.4). Everything is
 * driven by an explicit clock and a fixed seed, so the 10 s trace is a golden
 * test rather than a "looks alive" sample.
 *
 * Run:  cd plugin && node test/ambient-gaze.test.mjs
 * Pure Node: no DOM, no network, no dependency on experiments/.
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import {
  createAmbient,
  drift,
  DRIFT,
  BREATH,
  SACCADE,
  SWAY,
  AMBIENT_GAINS,
} from '../src/motion/v3/ambient.js'
import {
  createGaze,
  GAZE_GEOMETRY,
  ACTION_RESUME_MS,
  POINTER_IDLE_MS,
  FAST_MOVE,
  SHAKE,
} from '../src/motion/v3/gaze.js'
import {
  createEngine,
  BLINK_INTERVAL_MS,
  BLINK_JITTER_MS,
  BLINK_DOUBLE_CHANCE,
  BLINK_DOUBLE_GAP_MS,
} from '../src/motion/v3/engine.js'
import { createComposer } from '../src/motion/v3/compose-v3.js'
import { PHYSICS_OUTPUT_SET } from '../src/motion/v3/params.js'

const STEP = 1000 / 60
const SEED = 20261127

function runAmbient(ambient, seconds, ctx = {}) {
  const frames = Math.round((seconds * 1000) / STEP)
  const rows = []
  for (let i = 0; i < frames; i += 1) rows.push(ambient.tick(STEP, ctx))
  return rows
}

function headSpeed(rows, index) {
  const a = rows[index - 1].head
  const b = rows[index].head
  return Math.abs(b.x - a.x) + Math.abs(b.y - a.y) + Math.abs(b.z - a.z)
}

function finiteHead(frame, label) {
  for (const key of ['x', 'y', 'z']) {
    assert.ok(Number.isFinite(frame.head[key]), `${label}: head.${key} not finite`)
  }
  assert.ok(Number.isFinite(frame.eye.x) && Number.isFinite(frame.eye.y), `${label}: eye not finite`)
  assert.ok(Number.isFinite(frame.breath), `${label}: breath not finite`)
  for (const key of ['x', 'y', 'z', 'py']) {
    assert.ok(Number.isFinite(frame.sway[key]), `${label}: sway.${key} not finite`)
  }
}

/** Significant sign flips of `value - base`, used to count shake cycles. */
function countFlips(values, base, threshold) {
  let lastSign = 0
  const flips = []
  for (const row of values) {
    const v = row.value - base
    if (Math.abs(v) < threshold) continue
    const sign = Math.sign(v)
    if (lastSign !== 0 && sign !== lastSign) flips.push(row.t)
    lastSign = sign
  }
  return flips
}

test('ambient: 10 s fixed-seed trace never freezes and darts its eyes 2–9 times', () => {
  const ambient = createAmbient({ seed: SEED })
  const rows = runAmbient(ambient, 10)
  assert.equal(rows.length, 600)
  rows.forEach((frame, index) => finiteHead(frame, `ambient frame ${index}`))

  // S2-AC1: head angular velocity is non-zero on ≥95 % of frames and there is
  // never a >250 ms fully static stretch.
  let moving = 0
  let stillRun = 0
  let longestStill = 0
  for (let i = 1; i < rows.length; i += 1) {
    if (headSpeed(rows, i) > 1e-6) {
      moving += 1
      stillRun = 0
    } else {
      stillRun += 1
      longestStill = Math.max(longestStill, stillRun)
    }
  }
  const ratio = moving / (rows.length - 1)
  assert.ok(ratio >= 0.95, `head moved on only ${(ratio * 100).toFixed(1)} % of frames`)
  assert.ok(longestStill * STEP < 250, `head stood still for ${(longestStill * STEP).toFixed(0)} ms`)

  // Saccades: 1.2–4.0 s apart, targets inside ±0.12 / ±0.08.
  const snapshot = ambient.snapshot()
  const times = snapshot.saccades.map(entry => entry.t)
  assert.ok(times.length >= 2 && times.length <= 9, `${times.length} saccades in 10 s`)
  const intervals = [times[0], ...times.slice(1).map((t, i) => t - times[i])]
  for (const interval of intervals) {
    assert.ok(
      interval >= SACCADE.minMs - 1e-6 && interval <= SACCADE.maxMs + 1e-6,
      `saccade interval ${interval.toFixed(0)} ms outside 1.2–4.0 s`,
    )
  }
  for (const entry of snapshot.saccades) {
    assert.ok(Math.abs(entry.x) <= SACCADE.spanX / 2 + 1e-9, `saccade x ${entry.x}`)
    assert.ok(Math.abs(entry.y) <= SACCADE.spanY / 2 + 1e-9, `saccade y ${entry.y}`)
  }
  const eyePeak = Math.max(...rows.map(frame => Math.abs(frame.eye.x)))
  assert.ok(eyePeak > 0.01, `eyes never darted (peak ${eyePeak})`)
})

test('ambient: Drift is the DeepFish three-sine and keeps its 3.0/3.0/3.5° peaks', () => {
  // The exact author function, normalised by 1.9 like main.cpp:306-309.
  for (const [t, a, b, c] of [[0, 0.37, 0.91, 1.73], [1.3, 0.29, 0.77, 1.41], [7.5, 0.23, 0.63, 1.19]]) {
    const expected = (Math.sin(t * a) + 0.6 * Math.sin(t * b + 1.3) + 0.3 * Math.sin(t * c + 2.1)) / 1.9
    assert.equal(drift(t, a, b, c), expected)
  }
  assert.equal(DRIFT.x.peak, 3.0)
  assert.equal(DRIFT.y.peak, 3.0)
  assert.equal(DRIFT.z.peak, 3.5)

  const ambient = createAmbient({ seed: 7 })
  const rows = runAmbient(ambient, 60)
  const peak = { x: 0, y: 0, z: 0 }
  for (const frame of rows) {
    for (const key of ['x', 'y', 'z']) peak[key] = Math.max(peak[key], Math.abs(frame.head[key]))
  }
  // Realised peaks are the amplitude caps (the three sines rarely align); over
  // a minute each axis must get close to its cap without ever exceeding it.
  for (const key of ['x', 'y', 'z']) {
    const cap = DRIFT[key].peak
    assert.ok(peak[key] <= cap + 1e-9, `head.${key} peak ${peak[key]} > cap ${cap}`)
    assert.ok(peak[key] >= cap * 0.85, `head.${key} peak ${peak[key].toFixed(2)} never approached ${cap}`)
  }
})

test('ambient: breath swings the full 0..1 on a 3.2345 s cycle', () => {
  const ambient = createAmbient({ seed: 7 })
  const breaths = []
  for (let i = 0; i < Math.round((12 * 1000) / STEP); i += 1) breaths.push(ambient.tick(STEP).breath)
  const lo = Math.min(...breaths)
  const hi = Math.max(...breaths)
  assert.ok(lo < 0.01, `breath minimum ${lo}`)
  assert.ok(hi > 0.99, `breath maximum ${hi}`)
  assert.equal(BREATH.offset, 0.5)
  assert.equal(BREATH.peak, 0.5)
  assert.equal(BREATH.cycle, 3.2345)

  const crossings = []
  for (let i = 1; i < breaths.length; i += 1) {
    if (breaths[i - 1] < 0.5 && breaths[i] >= 0.5) crossings.push(i * STEP)
  }
  assert.ok(crossings.length >= 3, `only ${crossings.length} breath cycles in 12 s`)
  for (let i = 1; i < crossings.length; i += 1) {
    const period = crossings[i] - crossings[i - 1]
    assert.ok(Math.abs(period - BREATH.cycle * 1000) < 100, `breath period ${period.toFixed(0)} ms`)
  }
})

test('engine: DeepFish blink — 3.2 s ± 0.4 s, ~10 % double blink 180 ms later', () => {
  // DeepFish `main/renderer/main.cpp:375-378`: SetBlinkingInterval(3.2f); the
  // author calls 3.5 s "sleepy". S8 adds ±0.4 s jitter and a double blink so
  // the eyelid is not a metronome.
  assert.equal(BLINK_INTERVAL_MS, 3200)
  assert.equal(BLINK_JITTER_MS, 400)
  assert.equal(BLINK_DOUBLE_GAP_MS, 180)
  assert.ok(BLINK_DOUBLE_CHANCE >= 0.08 && BLINK_DOUBLE_CHANCE <= 0.12, `double chance ${BLINK_DOUBLE_CHANCE}`)

  const engine = createEngine({ seed: SEED })
  const starts = []
  let previous = 1
  const frames = Math.round((60 * 1000) / STEP)
  for (let i = 0; i < frames; i += 1) {
    const frame = engine.tick(STEP)
    // Falling edge of the open multiplier: one eyelid closure.
    if (previous >= 0.999 && frame.state.blink < 0.999) starts.push(engine.timeMs)
    previous = frame.state.blink
  }
  assert.ok(starts.length >= 15 && starts.length <= 23, `blinks in 60 s: ${starts.length}`)
  assert.ok(
    starts[0] >= BLINK_INTERVAL_MS - BLINK_JITTER_MS - STEP
      && starts[0] <= BLINK_INTERVAL_MS + BLINK_JITTER_MS + STEP,
    `first blink at ${starts[0].toFixed(0)} ms, expected 2.8–3.6 s`,
  )

  let doubles = 0
  for (let i = 1; i < starts.length; i += 1) {
    const gap = starts[i] - starts[i - 1]
    if (gap <= 300) {
      doubles += 1
      assert.ok(gap >= 150 && gap <= 210, `double-blink gap ${gap.toFixed(0)} ms, expected ~180`)
      continue
    }
    assert.ok(
      gap >= BLINK_INTERVAL_MS - BLINK_JITTER_MS - STEP && gap <= BLINK_INTERVAL_MS + BLINK_JITTER_MS + STEP,
      `blink interval ${gap.toFixed(0)} ms outside 2.8–3.6 s`,
    )
  }
  assert.ok(doubles >= 1, `seed ${SEED} reproduced no double blink in 60 s`)
  const snapshot = engine.snapshot()
  assert.equal(snapshot.blink.count, starts.length)
  assert.ok(snapshot.counts.doubleBlinkCount >= 1)
})

test('engine: idle mouth stays inside S4-AC8 (open 0.02–0.04, form ±0.05, ~1 Hz)', () => {
  const engine = createEngine({ seed: SEED })
  const open = []
  const form = []
  for (let i = 0; i < Math.round((10 * 1000) / STEP); i += 1) {
    const frame = engine.tick(STEP, { context: 'idle' })
    open.push(frame.params.ParamMouthOpenY)
    form.push(frame.params.ParamMouthForm)
  }
  // The constants are the DeepFish idle lip breath: 0.03 ± 0.01, and a 0.9 Hz
  // mouth-form sway of ±0.05. The composer clamps open to 0.12 max.
  assert.ok(Math.min(...open) >= 0.019 && Math.max(...open) <= 0.041, `open min/max ${Math.min(...open)}/${Math.max(...open)}`)
  assert.ok(Math.max(...open) - Math.min(...open) > 0.015, 'the idle mouth never opens')
  assert.ok(Math.abs(Math.min(...form)) <= 0.051 && Math.abs(Math.max(...form)) <= 0.051, `form min/max ${Math.min(...form)}/${Math.max(...form)}`)
  assert.ok(Math.max(...form) - Math.min(...form) > 0.08, 'the mouth form never sways')

  const crossings = (values, base) => {
    let count = 0
    let last = Math.sign(values[0] - base)
    for (const value of values.slice(1)) {
      const sign = Math.sign(value - base)
      if (sign && last && sign !== last) count += 1
      if (sign) last = sign
    }
    return count
  }
  // 10 s at 1.0 Hz = 20 zero crossings; 0.9 Hz = 18. Sampling loses one at the
  // window edge, so allow ±2.
  const openCrossings = crossings(open, 0.03)
  const formCrossings = crossings(form, 0)
  assert.ok(openCrossings >= 17 && openCrossings <= 21, `open crossings ${openCrossings} (1.0 Hz expected)`)
  assert.ok(formCrossings >= 15 && formCrossings <= 19, `form crossings ${formCrossings} (0.9 Hz expected)`)
})

test('ambient: an action freezes the big motion, tracking halves it, saccades survive', () => {
  // Action: head drift and sway are paused, the breath is not.
  const frozen = createAmbient({ seed: 11 })
  const actionRows = runAmbient(frozen, 4, { action: true })
  const late = actionRows.filter((_, index) => index * STEP > 2000)
  const frozenPeak = Math.max(...late.map(frame => Math.abs(frame.head.x)))
  assert.ok(frozenPeak < 0.1, `head still drifting ${frozenPeak.toFixed(2)}° during an action`)
  const actionBreath = actionRows.map(frame => frame.breath)
  assert.ok(Math.max(...actionBreath) - Math.min(...actionBreath) > 0.9, 'breath stopped during an action')
  assert.ok(frozen.snapshot().gains.big < 0.01, `ambient big gain ${frozen.snapshot().gains.big}`)

  // Tracking: half drift, but the eyes keep their small darts.
  const tracking = createAmbient({ seed: 12 })
  const trackingRows = runAmbient(tracking, 10, { tracking: true })
  const trackingLate = trackingRows.filter((_, index) => index * STEP > 1000)
  const trackingPeak = Math.max(...trackingLate.map(frame => Math.abs(frame.head.x)))
  const idleCap = DRIFT.x.peak * AMBIENT_GAINS.tracking.big * 0.6
  assert.ok(trackingPeak < DRIFT.x.peak * AMBIENT_GAINS.tracking.big + 1e-9, `tracking head peak ${trackingPeak}`)
  assert.ok(trackingPeak > idleCap, `tracking head barely moved (${trackingPeak.toFixed(2)}°)`)
  const trackingSnap = tracking.snapshot()
  assert.ok(trackingSnap.gains.big > 0.49 && trackingSnap.gains.big < 0.51, `tracking big gain ${trackingSnap.gains.big}`)
  assert.ok(trackingSnap.saccadeCount >= 2, `saccades stopped while tracking (${trackingSnap.saccadeCount})`)
  assert.ok(Math.max(...trackingRows.map(frame => Math.abs(frame.eye.x))) > 0.004, 'no eye dart while tracking')

  // Speaking keeps a little head drift (a speaking head that is pinned reads dead).
  const speaking = createAmbient({ seed: 13 })
  const speakingRows = runAmbient(speaking, 6, { speaking: true })
  const speakingPeak = Math.max(...speakingRows.filter((_, i) => i * STEP > 1000).map(frame => Math.abs(frame.head.x)))
  assert.ok(speakingPeak < DRIFT.x.peak * AMBIENT_GAINS.speaking.big + 1e-9, `speaking head peak ${speakingPeak}`)
})

test('ambient: sway is slow, small and stays inside its documented caps', () => {
  const ambient = createAmbient({ seed: 21 })
  const rows = runAmbient(ambient, 20)
  let maxStep = 0
  const caps = { x: SWAY.x + 1e-9, y: SWAY.y + 1e-9, z: SWAY.z + Math.abs(SWAY.rollCouple * SWAY.x) + 1e-9, py: SWAY.py + 1e-9 }
  for (let i = 1; i < rows.length; i += 1) {
    for (const key of ['x', 'y', 'z', 'py']) {
      const delta = Math.abs(rows[i].sway[key] - rows[i - 1].sway[key])
      maxStep = Math.max(maxStep, delta)
      assert.ok(Math.abs(rows[i].sway[key]) <= caps[key], `sway.${key} ${rows[i].sway[key]} > ${caps[key]}`)
    }
  }
  assert.ok(maxStep < 0.01, `sway stepped ${maxStep} per frame (not slow)`)
})

test('gaze: four states — tracking follows in 150 ms, action pauses, speaking looks at the user', () => {
  const gaze = createGaze()
  let out = gaze.tick(STEP)
  assert.equal(out.mode, 'idle')
  assert.equal(out.suppressAutonomous, false)
  assert.deepEqual(out.head, { x: 0, y: 0, z: 0 })

  gaze.setPointer(1, 0)
  for (let i = 0; i < 9; i += 1) out = gaze.tick(STEP) // 150 ms
  assert.equal(out.mode, 'tracking')
  assert.equal(out.suppressAutonomous, true)
  assert.ok(Math.abs(out.eye.x - 1) < 0.08, `eye at 150 ms: ${out.eye.x}`)
  for (let i = 0; i < 9; i += 1) out = gaze.tick(STEP) // 300 ms
  assert.ok(out.head.x >= 3 && out.head.x <= 6, `head yaw at 300 ms: ${out.head.x}`)
  assert.ok(Math.abs(out.head.z) <= GAZE_GEOMETRY.headTilt + 1e-9)
  assert.ok(GAZE_GEOMETRY.headX >= 3 && GAZE_GEOMETRY.headX <= 6)

  // Speaking: looks at the authored "user" look, not the pointer, and does not
  // suppress the speech director.
  gaze.setSpeaking(true)
  for (let i = 0; i < 40; i += 1) out = gaze.tick(STEP)
  assert.equal(out.mode, 'speaking')
  assert.equal(out.suppressAutonomous, false)
  assert.ok(Math.abs(out.eye.x) < 0.1, `eye during speech: ${out.eye.x}`)
  gaze.setSpeaking(false)

  // Action: the eyes leave the pointer and go back to centre.
  gaze.setPointer(1, 0)
  for (let i = 0; i < 30; i += 1) gaze.tick(STEP)
  gaze.setAction(true)
  for (let i = 0; i < 30; i += 1) out = gaze.tick(STEP)
  assert.equal(out.mode, 'action')
  assert.equal(out.suppressAutonomous, true)
  assert.ok(Math.abs(out.eye.x) < 0.2, `eye during action: ${out.eye.x}`)
  assert.ok(Math.abs(out.head.x) < 0.5, `head yaw during action: ${out.head.x}`)
})

test('gaze: tracking only resumes 1.5 s after an action, and dies after 3 s of a still pointer', () => {
  assert.equal(ACTION_RESUME_MS, 1500)
  assert.equal(POINTER_IDLE_MS, 3000)
  const gaze = createGaze()
  gaze.setPointer(1, 0)
  for (let i = 0; i < 30; i += 1) gaze.tick(STEP)
  assert.equal(gaze.snapshot().mode, 'tracking')

  gaze.setAction(true)
  for (let i = 0; i < 30; i += 1) gaze.tick(STEP)
  assert.equal(gaze.snapshot().mode, 'action')
  gaze.setAction(false)
  gaze.setPointer(1, 0.2) // the pointer is still being moved, just not swept

  const endedAt = gaze.timeMs
  let out = null
  while (gaze.timeMs - endedAt < ACTION_RESUME_MS - 100) out = gaze.tick(STEP)
  assert.equal(out.mode, 'action', 'tracking came back before the 1.5 s settle')
  while (gaze.timeMs - endedAt < ACTION_RESUME_MS + 100) out = gaze.tick(STEP)
  assert.equal(out.mode, 'tracking', 'tracking did not return 1.5 s after the action')

  // The pointer then rests: 3 s later the eyes are on their own (idle).
  const restingSince = gaze.timeMs
  while (gaze.timeMs - restingSince < POINTER_IDLE_MS + 100) out = gaze.tick(STEP)
  assert.equal(out.mode, 'idle', 'a still pointer should hand the eyes back to idle')
})

test('gaze: a fast sweep shakes the head 2–3 times, at most once per 4 s', () => {
  assert.equal(SHAKE.amp, 4)
  assert.ok(SHAKE.hz >= 0.8 && SHAKE.hz <= 1.2, `shake ${SHAKE.hz} Hz`)
  assert.ok(SHAKE.cycles >= 2 && SHAKE.cycles <= 3, `shake ${SHAKE.cycles} cycles`)
  assert.ok(FAST_MOVE.units > 0.2 && FAST_MOVE.units < 0.28, `fast sweep ${FAST_MOVE.units}`)

  const gaze = createGaze()
  gaze.setPointer(0.8, 0)
  for (let i = 0; i < 30; i += 1) gaze.tick(STEP) // settle the 3.2° head follow
  gaze.setPointer(0.4, 0) // 200 px back ...
  gaze.tick(STEP)
  gaze.setPointer(0.8, 0) // ... and forward inside 400 ms: a sweep
  assert.equal(gaze.snapshot().shake.count, 1, 'fast sweep did not trigger a shake')

  const base = 0.8 * GAZE_GEOMETRY.headX
  const rows = []
  for (let i = 0; i < 170; i += 1) {
    const out = gaze.tick(STEP)
    rows.push({ t: out.head.x === undefined ? 0 : gaze.timeMs, value: out.head.x })
  }
  const flips = countFlips(rows, base, 0.25)
  assert.ok(flips.length >= 3 && flips.length <= 5, `${flips.length} shake sign flips`)
  const gaps = flips.slice(1).map((t, i) => t - flips[i])
  for (const gap of gaps) {
    assert.ok(gap >= 380 && gap <= 640, `shake half-period ${gap.toFixed(0)} ms (0.8–1.2 Hz expected)`)
  }
  const peak = Math.max(...rows.map(row => Math.abs(row.value - base)))
  assert.ok(peak >= 2.5 && peak <= SHAKE.amp + 0.3, `shake peak ${peak.toFixed(2)}°`)

  // Cooldown: another sweep 1 s later must be ignored.
  gaze.setPointer(0.4, 0)
  gaze.tick(STEP)
  gaze.setPointer(0.8, 0)
  assert.equal(gaze.snapshot().shake.count, 1, 'a second shake fired inside the 4 s cooldown')
  // After the cooldown the next sweep is allowed again.
  for (let i = 0; i < 180; i += 1) gaze.tick(STEP) // ~3 s
  gaze.setPointer(0.4, 0)
  gaze.tick(STEP)
  gaze.setPointer(0.8, 0)
  assert.equal(gaze.snapshot().shake.count, 2, 'the cooldown never expired')
})

test('compose: ambientHead is additive, rate-limited and still filtered', () => {
  const composer = createComposer()
  const posed = composer.compose({ pose: { AngleX: 8, AngleY: -4, AngleZ: 3 }, dtMs: STEP })
  assert.deepEqual(
    { x: posed.params.AngleX, y: posed.params.AngleY, z: posed.params.AngleZ },
    { x: 8, y: -4, z: 3 },
  )
  const withAmbient = composer.compose({
    pose: { AngleX: 8, AngleY: -4, AngleZ: 3 },
    ambientHead: { x: 2, y: 1.5, z: -2.5 },
    dtMs: STEP,
  })
  assert.equal(withAmbient.params.AngleX, 10, 'ambient head must add, not replace')
  assert.equal(withAmbient.params.AngleY, -2.5)
  assert.equal(withAmbient.params.AngleZ, 0.5)
  assert.deepEqual(withAmbient.rejected, [])

  // Hostile input cannot teleport the head: the slew limiter runs after the
  // merge (3 units / 60 Hz frame).
  const slew = createComposer()
  slew.compose({ dtMs: STEP })
  const limited = slew.compose({ ambientHead: { x: 100, y: -100, z: 100 }, dtMs: STEP })
  assert.ok(Math.abs(limited.params.AngleX) <= 3 + 1e-9, `slew limit bypassed: ${limited.params.AngleX}`)
  assert.ok(Math.abs(limited.params.AngleY) <= 3 + 1e-9)
  assert.ok(Math.abs(limited.params.AngleZ) <= 3 + 1e-9)
  assert.ok(limited.params.AngleX <= 30, 'model range clamp did not run')

  // Physics outputs are still rejected, and a non-finite input cannot poison
  // the map.
  const guard = createComposer()
  const blocked = guard.compose({ pose: { ParamAngleX: 12 }, ambientHead: { x: 1 } })
  assert.ok(blocked.rejected.includes('ParamAngleX'))
  assert.equal('ParamAngleX' in blocked.params, false)
  const nan = createComposer().compose({ ambientHead: { x: Number.NaN, y: Infinity } })
  assert.equal(nan.params.AngleX, 0)
  assert.equal(nan.params.AngleY, 0)
})

test('engine: ambient + gaze reach the params; tracking pauses autonomous performance', () => {
  const engine = createEngine({ seed: SEED })
  engine.setPointer(1, 0)
  let poseEvents = 0
  let headMoves = 0
  let previousHead = null
  let breathLo = 1
  let breathHi = 0
  const rows = []
  const frames = Math.round((20 * 1000) / STEP)
  for (let i = 0; i < frames; i += 1) {
    // Keep the pointer alive without a horizontal sweep (Y only).
    engine.setPointer(1, 0.1 * Math.sin(i / 12))
    const frame = engine.tick(STEP, { context: 'idle' })
    rows.push(frame)
    poseEvents += frame.events.filter(event => event.type === 'pose').length
    const head = [frame.params.AngleX, frame.params.AngleY, frame.params.AngleZ]
    if (previousHead) {
      const speed = Math.abs(head[0] - previousHead[0]) + Math.abs(head[1] - previousHead[1]) + Math.abs(head[2] - previousHead[2])
      if (speed > 1e-6) headMoves += 1
    }
    previousHead = head
    breathLo = Math.min(breathLo, frame.params.ParamBreath)
    breathHi = Math.max(breathHi, frame.params.ParamBreath)
  }
  assert.equal(engine.snapshot().gaze.mode, 'tracking')
  // S6b: no in-engine director, so a pose here could only come from an external
  // cue; tracking still owns the eyes/head and suppresses ambient's big motion.
  assert.equal(poseEvents, 0, 'a pose fired while tracking')
  assert.equal(engine.snapshot().director, null, 'the removed director came back')
  assert.ok(headMoves / (rows.length - 1) >= 0.95, 'head froze under tracking')
  assert.ok(breathHi - breathLo > 0.9, 'breath stopped in the engine')
  const last = rows[rows.length - 1]
  assert.ok(last.params.ParamEyeBallX > 0.8, `eyes not on the pointer: ${last.params.ParamEyeBallX}`)
  assert.ok(last.params.AngleX > 3, `head yaw not following: ${last.params.AngleX}`)

  for (const frame of rows) {
    for (const [id, value] of Object.entries(frame.params)) {
      assert.ok(Number.isFinite(value), `${id} not finite`)
      assert.equal(PHYSICS_OUTPUT_SET.has(id), false, `engine wrote physics output ${id}`)
    }
    assert.equal(frame.state.suppressAutonomous, true)
  }
  assert.equal(engine.composer.stats.rejectedTotal, 0)
})

test('engine: an action pauses tracking, which returns 1.5 s after the action ends', () => {
  const engine = createEngine({ seed: 9 })
  const ctx = { context: 'idle', busy: true } // no idle director noise in this test
  engine.setPointer(1, 0)
  for (let i = 0; i < 30; i += 1) engine.tick(STEP, ctx)
  assert.equal(engine.snapshot().gaze.mode, 'tracking')

  engine.setActionActive(true)
  let frame = null
  for (let i = 0; i < 60; i += 1) frame = engine.tick(STEP, ctx)
  assert.equal(engine.snapshot().gaze.mode, 'action')
  assert.equal(frame.state.suppressAutonomous, true)
  assert.ok(Math.abs(frame.params.ParamEyeBallX) < 0.2, `eyes stayed on the pointer during an action: ${frame.params.ParamEyeBallX}`)

  engine.setActionActive(false)
  const endedAt = engine.timeMs
  engine.setPointer(1, 0.2) // the user keeps moving the pointer, so tracking can return
  while (engine.timeMs - endedAt < ACTION_RESUME_MS - 100) frame = engine.tick(STEP, ctx)
  assert.equal(engine.snapshot().gaze.mode, 'action', 'tracking returned before the 1.5 s settle')
  while (engine.timeMs - endedAt < ACTION_RESUME_MS + 100) frame = engine.tick(STEP, ctx)
  assert.equal(engine.snapshot().gaze.mode, 'tracking', 'tracking did not return after the action')
  for (let i = 0; i < 40; i += 1) frame = engine.tick(STEP, ctx)
  assert.ok(frame.params.ParamEyeBallX > 0.5, `eyes did not return to the pointer: ${frame.params.ParamEyeBallX}`)
})

test('engine: legacy events and the look cue still work', () => {
  const engine = createEngine({ seed: 4 })
  const types = ['pose', 'mood', 'expression', 'flash', 'expression-flash', 'gesture', 'nod', 'look', 'context', 'speaking', 'busy']
  for (const type of types) {
    const result = engine.applyEvent({ type, name: 'happy', x: 0.5, y: -0.3, level: 0.5, value: true })
    assert.equal(result.ok, true, `${type} was rejected`)
    assert.ok(Array.isArray(result.events))
  }
  assert.equal(engine.applyEvent(null).ok, false)
  assert.equal(engine.applyEvent('look').ok, false)

  const looked = createEngine({ seed: 5 })
  assert.equal(looked.applyEvent({ type: 'look', x: 0.5, y: -0.3 }).ok, true)
  let frame = null
  for (let i = 0; i < 60; i += 1) frame = looked.tick(STEP, { context: 'idle', busy: true })
  assert.ok(frame.params.ParamEyeBallX > 0.4, `look cue did not move the eyes: ${frame.params.ParamEyeBallX}`)
  assert.ok(Math.abs(frame.params.ParamEyeBallY - 0.3) < 0.15, `look cue Y: ${frame.params.ParamEyeBallY}`)

  // The legacy tick context is optional and still works with no argument.
  const plain = createEngine({ seed: 6 })
  const out = plain.tick(STEP)
  assert.ok(out.params && out.state && Array.isArray(out.events))
})
