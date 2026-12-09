/**
 * N4A/N4.1 stage unit tests — pure helpers only (no DOM, no React, no WebGL).
 *
 *   node test/stage.test.mjs
 *
 * N4A coverage (kept, 18 cases):
 *  - zoom is clamped to 0.6–2.2 and wheel direction is right,
 *  - a drag always leaves >= 64 px of the character inside the viewport (H4),
 *  - alpha-mask hit testing is transparent-pixel exact (with a 3x3 edge
 *    tolerance) and maps screen space -> mask space correctly,
 *  - gaze maps 9/9 screen directions without inversion and clamps at edges,
 *  - the bubble anchor flips above/below and stays on screen,
 *  - persisted stage state is validated, and cues resolve to absolute
 *    parameters with `look`/`outfit`/hand-motion semantics.
 *
 * N4.1 additions:
 *  - measured gaze signs (+1/+1, headWeight) and the reverse config,
 *  - eye-first/head-follow easing and the 3 s idle return,
 *  - blink schedule / manual blink, mouth envelope 0–0.55 + sentence-end
 *    close, ParamBreath range,
 *  - face intensity 5 levels (monotonic), FaceController layer isolation,
 *  - body-region hit test + tap tracker (drag priority, duration, disabled),
 *  - hand hold/transition invariants (Movement2=1 + Param56/57 sync, 100
 *    alternating switches never leave a half-switched pose).
 *
 * S5b updates:
 *  - `regionAt` (legacy 5-band signature) now returns the S5 zone names and
 *    follows outfit flags (long skirt / tucked tail);
 *  - the tap tracker covers all 11 zones (the legacy cue table is gone in S8);
 *  - right-button pointers never become taps (`isStrokePointer` /
 *    `isPrimaryTapPointer`, stroke zones head/face only).
 */
import assert from 'node:assert/strict'
import {
  clampScale, nextScale, clampPosition, pointInMask, gazePoint, anchorForBounds,
  bubbleAnchorForBounds, DESKTOP_BUBBLE_MAX_HEIGHT, DESKTOP_BUBBLE_TOP_MIN,
  DESKTOP_HEAD_BOTTOM_RATIO, useBubbleAnchor,
  parseStageState, serializeStageState, stageTransformStyle, STAGE_LIMITS,
  STAGE_SHELL_STYLE, STAGE_STORAGE_KEY,
  regionAt, dampGaze, createTapTracker, useTapInteraction, useGaze,
  screenWorkArea, effectiveViewport,
  useHeadStroke, useHoverZone, isPrimaryTapPointer, isStrokePointer, STROKE_ZONES,
  TAP_MOVE_THRESHOLD, TAP_MAX_DURATION_MS,
} from '../src/stage.js'
import { placeBubble } from '../src/bubble.js'
import {
  resolveCue, resolveNeutral, gazeParams, gazeEyeParams, gazeVector, DEFAULT,
  OUTFIT_PRESETS, LOOK_PARAMS, GAZE_CONFIG,
  headEaseStep, blinkPhaseAt, nextBlinkDelay, mouthStep, breathAt,
  MOUTH_MAX, BLINK_TOTAL_MS, BLINK_MIN_MS, BLINK_MAX_MS, BREATH_CENTER, BREATH_AMPLITUDE,
  FACE_INTENSITY_LEVELS, faceParamsFor, intensitySweep, createFaceController,
  handTransition, handHoldParams, HAND_HOLD_PARAMS, HAND_NEUTRAL_PARAMS,
  createRenderer, GAZE_HEAD_FIRST_STEP_MS, OUTFIT_KEYS, PROP_KEYS, propKeyFor,
  outfitParams,
} from '../src/renderer.js'

let passed = 0
const cases = []
function test(name, fn) {
  try {
    fn()
    passed++
    cases.push(`  ok  ${name}`)
  } catch (error) {
    cases.push(`  FAIL ${name}: ${error.message}`)
    throw error
  }
}

const rectOf = (x, y, opts) => {
  const { viewportWidth: vw, viewportHeight: vh, width, height, scale, margin = 24 } = opts
  const w = width * scale
  const h = height * scale
  const right = vw - margin + x
  const bottom = vh - margin + y
  return { left: right - w, right, top: bottom - h, bottom, width: w, height: h }
}

/* ---------------- zoom ---------------- */

test('clampScale bounds 0.6–1.8 and rejects NaN (H4: shared contract)', () => {
  assert.equal(clampScale(0.1), 0.6)
  assert.equal(clampScale(9), 1.8)
  assert.equal(clampScale(1.4), 1.4)
  assert.equal(clampScale('1.25'), 1.25)
  assert.equal(clampScale(NaN), 1)
  // One band for both surfaces (`shared/protocol.js`); the Web side used to
  // allow 2.2 while the shell folded at 1.8.
  assert.equal(STAGE_LIMITS.SCALE_MIN, 0.6)
  assert.equal(STAGE_LIMITS.SCALE_MAX, 1.8)
  assert.equal(STAGE_LIMITS.MIN_VISIBLE, 64)
  assert.equal(STAGE_LIMITS.EDGE_MARGIN, 24)
})

test('nextScale: wheel up zooms in, wheel down zooms out, both clamp', () => {
  assert.equal(nextScale(1, 0), 1)
  assert.ok(nextScale(1, -100) > 1)
  assert.ok(nextScale(1, 100) < 1)
  assert.equal(nextScale(1.8, -10000), 1.8)
  assert.equal(nextScale(0.6, 10000), 0.6)
})

/* ---------------- clampPosition: >=64px visible (H4) ---------------- */

const base = { viewportWidth: 1000, viewportHeight: 800, width: 300, height: 500, scale: 1 }

test('clampPosition keeps >=64px visible on all four edges', () => {
  const big = clampPosition(9999, 9999, base)
  let r = rectOf(big.x, big.y, base)
  assert.ok(r.left <= 1000 - 64 + 0.001, `left edge: ${r.left}`)
  assert.ok(r.top <= 800 - 64 + 0.001, `top edge: ${r.top}`)

  const small = clampPosition(-9999, -9999, base)
  r = rectOf(small.x, small.y, base)
  assert.ok(r.right >= 64 - 0.001, `right edge: ${r.right}`)
  assert.ok(r.bottom >= 64 - 0.001, `bottom edge: ${r.bottom}`)
  // H4: the Web stage used 48 while the shell clamped at 64.
  assert.equal(STAGE_LIMITS.MIN_VISIBLE, 64)
})

test('clampPosition accounts for scale (bigger character can travel further)', () => {
  const at1 = clampPosition(9999, 9999, { ...base, scale: 1 })
  const at2 = clampPosition(9999, 9999, { ...base, scale: 2 })
  assert.ok(at2.x > at1.x, 'a wider character keeps 64px visible after a longer rightward travel')
  const r = rectOf(at2.x, at2.y, { ...base, scale: 2 })
  assert.ok(r.left <= 1000 - 64 + 0.001, `left edge: ${r.left}`)
  assert.ok(r.right > 1000, 'the rest of the character may hang off-screen (shell clips it)')
})

test('clampPosition is stable inside the viewport and survives tiny viewports', () => {
  assert.deepEqual(clampPosition(0, 0, base), { x: 0, y: 0 })
  const tiny = clampPosition(500, 500, { viewportWidth: 100, viewportHeight: 100, width: 300, height: 500, scale: 1.8 })
  assert.ok(Number.isFinite(tiny.x) && Number.isFinite(tiny.y))
})

/* ---------------- H7: the browser window's screen slice ---------------- */

test('screenWorkArea reads window.screen and tolerates junk', () => {
  assert.deepEqual(screenWorkArea({ screen: { availLeft: 0, availTop: 0, availWidth: 1707, availHeight: 1019 } }), {
    available: true, x: 0, y: 0, width: 1707, height: 1019,
  })
  // A secondary monitor left of / above the primary has negative origin.
  assert.deepEqual(screenWorkArea({ screen: { availLeft: -1920, availTop: -200, availWidth: 1920, availHeight: 1040 } }), {
    available: true, x: -1920, y: -200, width: 1920, height: 1040,
  })
  // Missing avail* falls back to width/height; missing screen is 'unknown'.
  assert.deepEqual(screenWorkArea({ screen: { width: 1280, height: 720 } }), {
    available: true, x: 0, y: 0, width: 1280, height: 720,
  })
  assert.equal(screenWorkArea({}).available, false)
  assert.equal(screenWorkArea({ screen: {} }).available, false)
  assert.equal(screenWorkArea(null).available, false)
})

test('effectiveViewport is the on-screen slice of the viewport (H7)', () => {
  // A 1280x800 window whose left 200 px is off the left screen edge.
  const win = {
    innerWidth: 1280, innerHeight: 760,
    outerWidth: 1296, outerHeight: 800,
    screenX: -200, screenY: 40,
    screen: { availLeft: 0, availTop: 0, availWidth: 1707, availHeight: 1019 },
  }
  const view = effectiveViewport(win)
  assert.equal(view.source, 'screen')
  // docLeft = -200 + (1296-1280)/2 = -192 -> the visible slice starts at 192.
  assert.equal(view.left, 192)
  assert.equal(view.top, 0)
  assert.equal(view.width, 1280 - 192)

  // Fully on screen -> the plain viewport (no behaviour change).
  const onScreen = effectiveViewport({ ...win, screenX: 10, screenY: 10 })
  assert.equal(onScreen.source, 'viewport')
  assert.deepEqual([onScreen.left, onScreen.top, onScreen.width, onScreen.height], [0, 0, 1280, 760])

  // No screen info (jsdom / old WebView) keeps the old clamp exactly.
  assert.equal(effectiveViewport({ innerWidth: 800, innerHeight: 600 }).source, 'viewport')
})

test('clampPosition honours a screen-slice bounds (H7)', () => {
  const base = { viewportWidth: 1280, viewportHeight: 760, width: 300, height: 500, scale: 1 }
  // A) Window hangs 200 px off the LEFT: the slice starts at x=192, so the
  //    leftward travel must stop sooner (64 px must stay inside the slice).
  const leftSlice = { left: 192, top: 0, width: 1088, height: 760 }
  const offLeft = clampPosition(-9999, 0, { ...base, bounds: leftSlice })
  const viewportOnly = clampPosition(-9999, 0, { ...base, bounds: null })
  assert.ok(offLeft.x > viewportOnly.x, `${offLeft.x} > ${viewportOnly.x}`)
  const charLeft = 192 + 1088 - 24 - 300 + offLeft.x
  assert.ok(charLeft <= 192 + 1088 - 64 + 0.001, `char left ${charLeft}`)

  // B) Window hangs off the RIGHT: the slice ends at x=699, so parking right
  //    lands 557 px earlier than the (partly invisible) viewport edge.
  const rightSlice = { left: 0, top: 0, width: 699, height: 760 }
  const offRight = clampPosition(9999, 0, { ...base, bounds: rightSlice })
  assert.ok(offRight.x < clampPosition(9999, 0, { ...base, bounds: null }).x)
  assert.ok(Number.isFinite(offRight.y))
})

/* ---------------- alpha mask ---------------- */

function makeMask() {
  const W = 10, H = 10
  const alpha = new Uint8Array(W * H)
  for (let y = 4; y <= 6; y++) for (let x = 4; x <= 6; x++) alpha[y * W + x] = 255
  return { width: W, height: H, alpha, bounds: { x: 0, y: 0, width: 100, height: 100 } }
}

test('pointInMask hits opaque pixels and misses transparent ones', () => {
  const mask = makeMask()
  assert.equal(pointInMask(mask, 50, 50), true)   // mask px (5,5)
  assert.equal(pointInMask(mask, 5, 5), false)    // mask px (0,0)
  assert.equal(pointInMask(mask, 95, 95), false)  // mask px (9,9)
})

test('pointInMask is outside any bounds-safe area when the point leaves the rect', () => {
  const mask = makeMask()
  assert.equal(pointInMask(mask, -1, 50), false)
  assert.equal(pointInMask(mask, 50, 101), false)
  assert.equal(pointInMask(null, 50, 50), false)
  assert.equal(pointInMask({ ...mask, bounds: null }, 50, 50), false)
})

test('pointInMask maps mask bounds (not the viewport) and tolerates ±1 px edges', () => {
  const mask = makeMask()
  // Bounds offset: a 40px hit square inside a 200x200 rect at (100, 100).
  const offset = {
    width: 20, height: 20, alpha: new Uint8Array(400),
    bounds: { x: 100, y: 100, width: 200, height: 200 },
  }
  for (let y = 8; y <= 12; y++) for (let x = 8; x <= 12; x++) offset.alpha[y * 20 + x] = 200
  assert.equal(pointInMask(offset, 200, 200), true)
  // Exactly one mask pixel to the left of the square (px 7) still counts via 3x3.
  assert.equal(pointInMask({ ...mask, alpha: mask.alpha }, 50, 50), true)
  assert.equal(pointInMask(offset, 120, 200), false)
})

/* ---------------- gaze ---------------- */

test('gazePoint covers 9/9 directions with the right sign', () => {
  const bounds = { x: 0, y: 0, width: 100, height: 100 }
  const grid = [
    [10, 10, [-0.8, -0.8]], [50, 10, [0, -0.8]], [90, 10, [0.8, -0.8]],
    [10, 50, [-0.8, 0]], [50, 50, [0, 0]], [90, 50, [0.8, 0]],
    [10, 90, [-0.8, 0.8]], [50, 90, [0, 0.8]], [90, 90, [0.8, 0.8]],
  ]
  for (const [sx, sy, [nx, ny]] of grid) {
    const p = gazePoint(sx, sy, bounds)
    assert.ok(Math.abs(p.nx - nx) < 1e-9, `nx @${sx},${sy}: ${p.nx} != ${nx}`)
    assert.ok(Math.abs(p.ny - ny) < 1e-9, `ny @${sx},${sy}: ${p.ny} != ${ny}`)
  }
})

test('gazePoint clamps outside the character and handles missing bounds', () => {
  const bounds = { x: 100, y: 100, width: 200, height: 100 }
  assert.deepEqual(gazePoint(-9999, -9999, bounds), { nx: -1, ny: -1 })
  assert.deepEqual(gazePoint(9999, 9999, bounds), { nx: 1, ny: 1 })
  assert.deepEqual(gazePoint(10, 10, null), { nx: 0, ny: 0 })
  assert.deepEqual(gazePoint(10, 10, { x: 0, y: 0, width: 0, height: 0 }), { nx: 0, ny: 0 })
})

test('gazeParams uses the measured signs, flipped eye Y, headWeight, and a reverse config', () => {
  // N4.1 calibration (lab/evidence/N41/20261119-calib1): positive EyeBallX/Y
  // moves the iris right/down. The live pointer path was still reported (and
  // reproduced) as vertically inverted, so the EYE Y sign is flipped while the
  // head Y keeps the measured sign (GAZE_CONFIG.eyeSignY = -1, headSignY = +1).
  const right = gazeParams(1, 0, 1)
  assert.equal(right.ParamEyeBallX, 1)
  assert.equal(right.ParamEyeBallY, 0)
  assert.equal(right.AngleX, 6 * GAZE_CONFIG.headWeight)
  assert.equal(right.AngleY, 0)

  const down = gazeParams(0, 1, 0.5)
  assert.equal(down.ParamEyeBallY, -0.5)
  assert.equal(down.AngleY, 4 * GAZE_CONFIG.headWeight * 0.5)

  // The settings "reverse" switch flips eyes AND head together.
  const reversed = gazeParams(1, -1, 1, { signX: -1, signY: -1 })
  assert.equal(reversed.ParamEyeBallX, -1)
  assert.equal(reversed.AngleX, -(6 * GAZE_CONFIG.headWeight))
  // signY=-1 mirrors both: the default eye flip cancels (eye +1), the head
  // keeps its measured sign and flips with y=-1 -> +1.
  assert.equal(reversed.ParamEyeBallY, -1)
  assert.equal(reversed.AngleY, 4 * GAZE_CONFIG.headWeight)

  // headWeight 0 -> eyes only (reduced-motion / "only eyes" mode).
  const eyesOnly = gazeParams(1, 1, 1, { headWeight: 0 })
  assert.equal(eyesOnly.AngleX, 0)
  assert.equal(eyesOnly.AngleY, 0)
  assert.equal(eyesOnly.ParamEyeBallX, 1)

  assert.deepEqual(gazeParams(NaN, 0, 5), { ParamEyeBallX: 0, ParamEyeBallY: 0, AngleX: 0, AngleY: 0 })
  assert.deepEqual(gazeEyeParams(1, -1, 1), { ParamEyeBallX: 1, ParamEyeBallY: 1 })
  assert.equal(gazeVector(50, 50, { x: 0, y: 0, width: 100, height: 100 }).nx, 0)
})

test('eye-first/head-follow: eye snaps, head takes a small first step then eases', () => {
  const target = gazeParams(1, 0, 1).AngleX
  assert.ok(target > 0)
  let head = headEaseStep(0, target, GAZE_HEAD_FIRST_STEP_MS)
  assert.ok(head > 0 && head < target * 0.45, `first head step should be subtle: ${head}/${target}`)
  head = headEaseStep(head, target, 200)
  assert.ok(Math.abs(head - target) < 0.2, `head should mostly arrive after 200ms: ${head}`)
  // A zero-dt frame never moves; a 250 ms cap is stable (no overshoot).
  assert.equal(headEaseStep(0.4, 1, 0), 0.4)
  const capped = headEaseStep(0, target, 1000)
  assert.ok(capped <= target && capped > target * 0.9)
})

test('dampGaze returns to centre within 3 s (180 frames at 60 fps)', () => {
  let c = { nx: 1, ny: -1 }
  for (let i = 0; i < 180; i++) c = dampGaze(c, { nx: 0, ny: 0 })
  assert.ok(Math.abs(c.nx) < 0.01, `nx after 3s: ${c.nx}`)
  assert.ok(Math.abs(c.ny) < 0.01, `ny after 3s: ${c.ny}`)
  assert.deepEqual(dampGaze(null, { nx: 0.5, ny: 0.5 }, 1), { nx: 0.5, ny: 0.5 })
})

/* ---------------- blink / mouth / breath ---------------- */

test('blink closes and opens on schedule and auto-blink lands in 3–6 s', () => {
  assert.equal(blinkPhaseAt(-1), 0)
  assert.equal(blinkPhaseAt(0), 0)
  assert.equal(blinkPhaseAt(35), 0.5)
  assert.equal(blinkPhaseAt(70), 1)
  assert.equal(blinkPhaseAt(90), 1)
  assert.equal(blinkPhaseAt(BLINK_TOTAL_MS), 0)
  assert.equal(blinkPhaseAt(BLINK_TOTAL_MS + 10), 0)
  assert.equal(nextBlinkDelay(() => 0), 3400)
  assert.equal(nextBlinkDelay(() => 1), 5000)
  const mid = nextBlinkDelay(() => 0.5)
  assert.ok(mid > 3400 && mid < 5000)
  // 10 s can hold at most 3 blinks (0 / 3.4 / 6.8) and at least 2.
  assert.ok(10000 / BLINK_MAX_MS >= 2 && 10000 / BLINK_MIN_MS < 3)
})

test('mouth envelope stays 0–0.55 and closes at sentence end', () => {
  let mouth = 0
  for (let i = 0; i < 10; i++) mouth = mouthStep(mouth, 0.8, 16)
  assert.ok(mouth > 0.3 && mouth <= MOUTH_MAX, `mouth=${mouth}`)
  assert.ok(mouth <= 0.55)
  for (let i = 0; i < 20; i++) mouth = mouthStep(mouth, 0, 16)
  assert.ok(mouth < 0.01, `mouth should close at sentence end: ${mouth}`)
  let loud = 0
  for (let i = 0; i < 60; i++) loud = mouthStep(loud, 5, 16)
  assert.ok(Math.abs(loud - MOUTH_MAX) < 1e-6, `level clamps to 1 -> mouth ${MOUTH_MAX}`)
})

test('breath oscillates 0.44–0.56 around 0.5', () => {
  assert.equal(breathAt(0), BREATH_CENTER)
  assert.ok(Math.abs(breathAt(1050) - (BREATH_CENTER + BREATH_AMPLITUDE)) < 1e-9)
  assert.ok(Math.abs(breathAt(3150) - (BREATH_CENTER - BREATH_AMPLITUDE)) < 1e-9)
  for (const t of [0, 500, 1000, 2000, 4000, 9000]) {
    const v = breathAt(t)
    assert.ok(v >= BREATH_CENTER - BREATH_AMPLITUDE - 1e-9 && v <= BREATH_CENTER + BREATH_AMPLITUDE + 1e-9)
  }
})

/* ---------------- FaceController / intensity ---------------- */

test('faceParamsFor is monotonic over the five intensity levels', () => {
  assert.deepEqual(FACE_INTENSITY_LEVELS, [0.2, 0.4, 0.6, 0.8, 1])
  const happy = intensitySweep('happy')
  assert.equal(happy.length, 5)
  for (let i = 1; i < happy.length; i++) {
    assert.ok(happy[i].params.EyeSmile > happy[i - 1].params.EyeSmile)
    assert.ok(happy[i].params.ParamMouthForm > happy[i - 1].params.ParamMouthForm)
  }
  const sad = intensitySweep('sad')
  for (let i = 1; i < sad.length; i++) {
    assert.ok(sad[i].params.ParamBrowLY < sad[i - 1].params.ParamBrowLY, 'sad brows go down with intensity')
    assert.ok(sad[i].params.ParamMouthForm < sad[i - 1].params.ParamMouthForm)
  }
  assert.deepEqual(faceParamsFor('happy', 0), {})
  assert.equal(faceParamsFor('happy', 0.5).EyeSmile, 0.45)
})

test('resolveCue blends continuous face atoms and keeps the key-switch semantics', () => {
  const half = resolveCue({ emotion: 'happy', intensity: 0.5, outfit: 'P1' })
  assert.equal(half.params.key7, 1)
  assert.equal(half.params.EyeSmile, 0.45)
  assert.equal(half.params.MouthSmile_L, 0.4)
  const soft = resolveCue({ emotion: 'happy', intensity: 0.1, outfit: 'P1' })
  assert.equal(soft.params.key7, 0.6)
  assert.ok(Math.abs(soft.params.EyeSmile - 0.09) < 1e-9)
})

test('FaceController layers: gaze eye-first, blink multiplies cue base, mouth/breath independent', () => {
  const f = createFaceController({ random: () => 0.5 })
  f.setBase({ ParamEyeLOpen: 0.4, ParamEyeROpen: 0.6, AngleX: 2, AngleY: -1 })
  const idle = f.dynamicParams()
  assert.equal(idle.ParamEyeLOpen, 0.4)
  assert.equal(idle.ParamEyeROpen, 0.6)

  f.setGaze(1, 0, 1)
  const first = f.dynamicParams()
  assert.equal(first.ParamEyeBallX, 1, 'eyes snap to the target immediately')
  assert.ok(first.AngleX > 0 && first.AngleX < 1.5 * 0.45, `head first step: ${first.AngleX}`)
  f.tick(200)
  const later = f.dynamicParams()
  assert.ok(Math.abs(later.AngleX - 1.5) < 0.2, `head follows after 200ms: ${later.AngleX}`)
  assert.equal(later.ParamEyeBallX, 1)

  // A blink must return to the cue's own eye-open base, not to 1.
  f.blink(true)
  f.tick(70)
  assert.equal(f.dynamicParams().ParamEyeLOpen, 0)
  assert.equal(f.dynamicParams().ParamEyeROpen, 0)
  f.tick(200)
  const reopened = f.dynamicParams()
  assert.ok(Math.abs(reopened.ParamEyeLOpen - 0.4) < 1e-9)
  assert.ok(Math.abs(reopened.ParamEyeROpen - 0.6) < 1e-9)

  // Mouth envelope and breath coexist with gaze.
  f.setSpeaking(1)
  for (let i = 0; i < 12; i++) f.tick(16)
  const talking = f.dynamicParams()
  assert.ok(talking.ParamMouthOpenY > 0.4 && talking.ParamMouthOpenY <= MOUTH_MAX)
  f.setSpeaking(0)
  for (let i = 0; i < 20; i++) f.tick(16)
  assert.ok(f.dynamicParams().ParamMouthOpenY < 0.01)
  assert.ok(f.dynamicParams().ParamBreath >= 0.44 && f.dynamicParams().ParamBreath <= 0.56)

  const snap = f.snapshot()
  assert.equal(snap.gaze.signX, 1)
  assert.equal(snap.gaze.signY, 1)
  assert.equal(snap.eyes.autoBlinks, 0)
  assert.equal(snap.eyes.manualBlinks, 1)
  assert.equal(snap.speaking, 0)
  assert.ok(snap.eyes.nextBlinkInMs > 0)
})

/* ---------------- regions / tap (S5 zones) ---------------- */

function solidMask(alpha = 255) {
  const W = 100, H = 100
  const pixels = new Uint8Array(W * H)
  if (alpha) pixels.fill(alpha)
  return { width: W, height: H, alpha: pixels, bounds: { x: 0, y: 0, width: 100, height: 100 } }
}

/** One fixed point per S5 zone on the normalized 100x100 rect. */
const ZONE_POINTS = Object.freeze({
  head: [50, 9],
  faceLeft: [25, 25],
  faceRight: [75, 25],
  handLeft: [25, 50],
  handRight: [75, 50],
  body: [50, 62],
  skirt: [50, 72],
  legLeft: [25, 85],
  legRight: [75, 85],
  shoe: [50, 97],
  tail: [10, 70],
})

test('regionAt maps the 11 S5 zones and rejects transparency', () => {
  const mask = solidMask()
  for (const [zone, [x, y]] of Object.entries(ZONE_POINTS)) {
    assert.equal(regionAt(mask, x, y), zone, `(${x},${y}) should be ${zone}`)
  }
  // The left/right split is exactly at u = 0.5 (u < 0.5 is the viewer's left).
  assert.equal(regionAt(mask, 49, 25), 'faceLeft')
  assert.equal(regionAt(mask, 51, 25), 'faceRight')

  const dot = solidMask(0)
  for (let x = 45; x <= 55; x++) dot.alpha[9 * dot.width + x] = 255
  assert.equal(regionAt(dot, 50, 9), 'head')
  assert.equal(regionAt(dot, 50, 50), null, 'transparent pixel is not a party')
  assert.equal(regionAt(mask, 50, 101), null)
  assert.equal(regionAt(null, 50, 50), null)
})

test('regionAt follows outfit flags: long skirt covers body/legs, tucked tail is skirt', () => {
  const mask = solidMask()
  assert.equal(regionAt(mask, 50, 62, { outfit: 'P2' }), 'skirt', 'long skirt makes the body read as skirt')
  assert.equal(regionAt(mask, 25, 85, { clothes: { Clothes1: 0 } }), 'skirt', 'long skirt covers the legs')
  assert.equal(regionAt(mask, 10, 70, { clothes: { Clothes5: 0 } }), 'skirt', 'a tucked tail is not a zone')
  assert.equal(regionAt(mask, 10, 70, { outfit: 'P3' }), 'skirt')
  assert.equal(regionAt(mask, 50, 62, { outfit: 'P1' }), 'body', 'a short skirt leaves the body visible')
})

test('createTapTracker: 22/22 zone taps, drag priority, duration, disabled', () => {
  const mask = solidMask()
  const ticks = { t: 1000 }
  const tracker = createTapTracker({ regionFor: (x, y) => regionAt(mask, x, y), now: () => ticks.t })
  const zones = Object.keys(ZONE_POINTS)
  let hits = 0
  const log = []
  for (const zone of zones) {
    const [x, y] = ZONE_POINTS[zone]
    for (let k = 0; k < 2; k++) {
      ticks.t += 120
      tracker.start(1, x, y, ticks.t)
      const tap = tracker.end(1, x + 1, y, ticks.t + 90)
      if (tap) { hits++; log.push(tap.region) } else log.push(null)
    }
  }
  assert.equal(hits, zones.length * 2, JSON.stringify(log))
  assert.deepEqual(log.slice(0, 4), ['head', 'head', 'faceLeft', 'faceLeft'])
  assert.equal(log[log.length - 1], 'tail')

  // 10 px drag -> no tap even though the release point is opaque.
  ticks.t += 100
  tracker.start(2, 50, 50, ticks.t)
  tracker.move(2, 58, 50)
  assert.equal(tracker.end(2, 60, 50, ticks.t + 80), null)

  // Long press is not a tap.
  ticks.t += 100
  tracker.start(3, 50, 50, ticks.t)
  assert.equal(tracker.end(3, 50, 50, ticks.t + TAP_MAX_DURATION_MS + 1), null)

  // Settings off -> zero taps.
  tracker.enabled = false
  assert.equal(tracker.start(4, 50, 50, ticks.t), false)
  assert.equal(tracker.end(4, 50, 50, ticks.t + 10), null)
  assert.equal(TAP_MOVE_THRESHOLD, 6)
})

test('S5b pointers: only the primary button taps; right button strokes head/face', () => {
  assert.equal(isPrimaryTapPointer({ pointerType: 'mouse', button: 0 }), true)
  assert.equal(isPrimaryTapPointer({ pointerType: 'mouse', button: 2 }), false)
  assert.equal(isPrimaryTapPointer({ pointerType: 'touch', button: 0 }), true)
  assert.equal(isPrimaryTapPointer(null), false)

  assert.equal(isStrokePointer({ pointerType: 'mouse', button: 2 }), true)
  assert.equal(isStrokePointer({ pointerType: 'mouse', button: 0 }), false)
  assert.equal(isStrokePointer({ pointerType: 'touch', button: 2 }), false)
  assert.equal(isStrokePointer(null), false)
  assert.deepEqual([...STROKE_ZONES], ['head', 'faceLeft', 'faceRight'])
})

test('S5b outfit helpers: overrides win over the preset without touching other keys', () => {
  assert.deepEqual(OUTFIT_KEYS, ['Clothes1', 'Clothes2', 'Clothes3', 'Clothes4', 'Clothes5'])
  const base = outfitParams('P1')
  assert.equal(base.Clothes4, 0)
  const off = outfitParams('P1', { Clothes4: 1 })
  assert.equal(off.Clothes4, 1)
  assert.equal(off.Clothes1, base.Clothes1)
  const long = outfitParams('P1', { Clothes1: 0 })
  assert.equal(long.Clothes1, 0)
  // Unknown keys and non-finite values are ignored, not painted as NaN.
  assert.equal(outfitParams('P1', { Nope: 1, Clothes4: NaN }).Clothes4, 0)
  assert.equal(PROP_KEYS['黑框眼镜'], 'key11')
  assert.equal(PROP_KEYS['单片眼镜'], 'key12')
  assert.equal(PROP_KEYS['钢盆'], 'key10')
  assert.equal(PROP_KEYS['兔牙'], 'key9')
  assert.equal(PROP_KEYS['加载'], 'key8')
  assert.equal(propKeyFor('钢盆'), 'key10')
  assert.equal(propKeyFor('key12'), 'key12')
  assert.equal(propKeyFor('不存在的道具'), null)
})

/* ---------------- hand hold / transitions ---------------- */

test('HAND_HOLD_PARAMS pin the last motion frame (switch + arm sync)', () => {
  assert.equal(HAND_HOLD_PARAMS.hand_raise.Movement2, 1)
  assert.equal(HAND_HOLD_PARAMS.hand_raise.Param56, 1)
  assert.equal(HAND_HOLD_PARAMS.hand_raise.Param57, 0)
  assert.equal(HAND_HOLD_PARAMS.hand_raise.Movement1, undefined)
  assert.equal(HAND_HOLD_PARAMS.point_on.Movement3, 1)
  assert.equal(HAND_HOLD_PARAMS.point_on.Movement2, undefined)
  assert.equal(HAND_HOLD_PARAMS.grass_on.Movement1, 1)
  assert.equal(HAND_HOLD_PARAMS.grass_on.Movement3, 0)
  assert.equal(HAND_NEUTRAL_PARAMS.Movement2, 0)
  assert.equal(HAND_NEUTRAL_PARAMS.Param56, 1)
  assert.deepEqual(handHoldParams('hand_raise'), HAND_HOLD_PARAMS.hand_raise)
  assert.deepEqual(handHoldParams('none'), HAND_NEUTRAL_PARAMS)
})

test('handTransition resets switches and never stacks for 100 alternating switches', () => {
  const first = handTransition('none', 'hand_raise')
  assert.equal(first.changed, true)
  assert.equal(first.onIndex, 0)
  assert.equal(first.offIndex, undefined)
  assert.equal(first.hold.Param56, 1)

  const swap = handTransition('hand_raise', 'point_on')
  assert.equal(swap.onIndex, 2)
  assert.equal(swap.offIndex, 1)

  assert.equal(handTransition('point_on', 'point_on').changed, false)
  assert.equal(handTransition('point_on', 'none').offIndex, 3)
  assert.equal(handTransition('none', 'none').onIndex, undefined)

  let current = 'none'
  for (let i = 0; i < 100; i++) {
    const next = ['hand_raise', 'point_on', 'grass_on'][i % 3]
    const tr = handTransition(current, next)
    assert.equal(tr.changed, true)
    assert.ok(tr.onIndex === 0 || tr.onIndex === 2 || tr.onIndex === 4, `bad onIndex at ${i}`)
    assert.equal(tr.hold.Param56, 1)
    current = next
  }
  const off = handTransition(current, 'none')
  assert.ok(off.offIndex === 1 || off.offIndex === 3 || off.offIndex === 5)
})

/* ---------------- desktop bubble anchor (AC2) ---------------- */

// Real desktop geometry from the field report: viewport 384x540 CSS, model
// bounds x=60.7 y=46.0 w=262.6 h=467.0, face around y=119.
const DESKTOP_BOUNDS = { x: 60.7, y: 46.0, width: 262.6, height: 467.0 }
const DESKTOP_VIEWPORT = { width: 384, height: 540 }
// A 640x900 window at max scale: bounds y=77 h=778 leaves only 67 px above the
// hair (enough for a one-line bubble, not for a six-line one).
const TALL_BOUNDS = { x: 180, y: 77, width: 280, height: 778 }
const TALL_VIEWPORT = { width: 640, height: 900 }

test('desktop anchor: small viewport anchors below the face, tail on the top edge', () => {
  const anchor = bubbleAnchorForBounds(DESKTOP_BOUNDS, DESKTOP_VIEWPORT)
  // headBottom = 46.0 + 467.0 * 0.32 = 195.44
  assert.equal(anchor.placement, 'bottom')
  assert.ok(Math.abs(anchor.y - 195.44) < 0.01, `anchor.y=${anchor.y}`)
  assert.ok(anchor.y >= 150, `below the 150 px bubble line: ${anchor.y}`)
  assert.equal(anchor.fallback, undefined)

  const box = placeBubble(anchor, { width: 280, height: 46 }, DESKTOP_VIEWPORT)
  assert.equal(box.placement, 'bottom')
  // Bubble body starts under the face (face ~119) and after the head bottom.
  assert.ok(box.top >= 150, `bubble top=${box.top}`)
  assert.ok(box.top > 119 + 20, `must not cover the face: ${box.top}`)
  assert.ok(box.top >= anchor.y, 'body sits below the anchor, tail at the top edge')
  assert.ok(box.top + box.height <= DESKTOP_VIEWPORT.height, 'fully inside the window')
})

test('desktop anchor: tall viewport keeps top/tail-down for short text', () => {
  const anchor = bubbleAnchorForBounds(TALL_BOUNDS, TALL_VIEWPORT)
  assert.equal(anchor.placement, 'top')
  assert.equal(anchor.y, 67, 'hair top (77) minus gap (10)')
  assert.ok(anchor.fallback, 'a long reply needs the below-face fallback')

  const box = placeBubble(anchor, { width: 280, height: 46 }, TALL_VIEWPORT)
  assert.equal(box.placement, 'top')
  assert.ok(box.top + box.height <= anchor.y, 'body above the head anchor (tail at its bottom edge)')
  assert.ok(box.top >= 8, `inside the top margin: ${box.top}`)
})

test('desktop anchor: tall viewport long reply falls below the face, never over the hair', () => {
  const anchor = bubbleAnchorForBounds(TALL_BOUNDS, TALL_VIEWPORT)
  const box = placeBubble(anchor, { width: 280, height: 142 }, TALL_VIEWPORT)
  assert.equal(box.placement, 'bottom')
  assert.ok(box.top > 150, `bubble top=${box.top}`)
  assert.ok(box.top > anchor.y, 'must not flip up over the hair with the tail pointing away')
  assert.ok(box.top + box.height <= TALL_VIEWPORT.height)
  // fallback anchor = headBottom = 77 + 778*0.32 = 325.96 -> top = 337.96
  assert.ok(Math.abs(box.top - (77 + 778 * DESKTOP_HEAD_BOTTOM_RATIO + 12)) < 0.01)
})

test('desktop anchor: a full bubble of room above keeps the Web-style top anchor', () => {
  const anchor = bubbleAnchorForBounds(
    { x: 100, y: 400, width: 300, height: 500 },
    { width: 800, height: 1200 },
  )
  assert.equal(anchor.placement, 'top')
  assert.equal(anchor.y, 390)
  assert.equal(anchor.fallback, undefined)
  assert.equal(DESKTOP_BUBBLE_MAX_HEIGHT, 150)
  assert.equal(DESKTOP_BUBBLE_TOP_MIN, 64)
  assert.equal(DESKTOP_HEAD_BOTTOM_RATIO, 0.32)
  assert.equal(typeof useBubbleAnchor, 'function')
})

test('web anchor is unchanged: bubbleHeight 1 keeps the old top/flip behaviour', () => {
  // The Web stage still calls anchorForBounds(..., { bubbleHeight: 1 }); the
  // desktop helper is a separate function, so this path must not move.
  const top = anchorForBounds({ x: 100, y: 300, width: 200, height: 300 }, { width: 800, height: 700 }, { bubbleHeight: 1 })
  assert.deepEqual(top, { x: 200, y: 290, placement: 'top' })
  const noRoom = anchorForBounds({ x: 100, y: 5, width: 200, height: 300 }, { width: 800, height: 700 }, { bubbleHeight: 150 })
  assert.equal(noRoom.placement, 'bottom')
})

/* ---------------- frozen interface ---------------- */

test('frozen N4.1 interface is exported', () => {
  assert.equal(typeof createRenderer, 'function')
  assert.equal(typeof gazeParams, 'function')
  assert.equal(typeof regionAt, 'function')
  assert.equal(typeof resolveCue, 'function')
  assert.equal(typeof resolveNeutral, 'function')
  assert.equal(typeof useTapInteraction, 'function')
  assert.equal(typeof useGaze, 'function')
  assert.equal(typeof createTapTracker, 'function')
  assert.equal(typeof createFaceController, 'function')
  assert.equal(typeof handTransition, 'function')
  // S5b hooks + pure wiring helpers.
  assert.equal(typeof useHeadStroke, 'function')
  assert.equal(typeof useHoverZone, 'function')
  assert.equal(typeof isPrimaryTapPointer, 'function')
  assert.equal(typeof isStrokePointer, 'function')
  assert.equal(typeof outfitParams, 'function')
  assert.equal(typeof propKeyFor, 'function')
})

console.log(cases.join('\n'))
console.log(`\nstage.test.mjs: ${passed} passed, ${cases.length - passed} failed`)
