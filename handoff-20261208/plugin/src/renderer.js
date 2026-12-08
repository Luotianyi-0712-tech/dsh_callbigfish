/**
 * Cubism renderer for the 大肥鱼 stage (N4A → N4.1).
 *
 * Cue semantics (kept from N3/N4A):
 *  - cues are written as **absolute** Cubism parameters (exp3 are all Add-mode
 *    and never clear each other, so a cue paints the full pose from DEFAULTS),
 *  - one-shot hand motions use `loop:false` + `motionLastFrame`; after the
 *    motion settles this file re-asserts the exact last-frame arm parameters
 *    (`HAND_HOLD_PARAMS`) so Idle/physics cannot drop the hand again,
 *  - the performed face is held until `neutral()` (the client owns the 9 s
 *    "回味" timer), `neutral()` keeps `lastOutfit`,
 *  - assets come from the Host route (`/api/live2d-fatfish?op=model3|core`);
 *    the package never ships the model.
 *
 * N4.1 additions (docs/N4-N6-WBS.md §3.1):
 *  - `setGaze(nx, ny, strength)` + `setGazeConfig({signX, signY, headWeight})`.
 *    Signs were MEASURED, not guessed: `lab/scripts/n41-calibrate.mjs` wrote
 *    raw ParamEyeBallX/Y and AngleX/Y extremes and read the eyeball drawable
 *    centres back from the Cubism core. Result (evidence
 *    `lab/evidence/N41/20261119-calib1/calibration.json`):
 *      ParamEyeBallX +1 -> iris moves viewer-right
 *      ParamEyeBallY +1 -> iris moves down
 *      AngleX      +10 -> head features move viewer-right
 *      AngleY      +10 -> head features move down
 *    so `gazeParams` uses signX=+1 / signY=+1 (the old code inverted both and
 *    that was the reversed gaze users reported). `headWeight` (default 0.25)
 *    keeps the head follow small; eyes snap, head eases (eye-first).
 *  - `setSpeaking(level)` + `tickMotion(dtMs)`: S7 delegates the whole frame to
 *    the v3 engine (mouth, blink, breath and gaze live in `motion/v3/`);
 *    `blink()` stays as a manual double-click override.
 *  - `getRegionAt(x, y)`, `snapshot()`, `regionAt(mask, x, y)`.
 *  - S5b (interaction wiring): `getRegionAt` now resolves the 11 S5 zones
 *    (`regions.js`) with outfit-aware remapping (long skirt / tucked tail);
 *    `setOutfit(partial)` keeps a persistent Clothes overlay that every v3
 *    frame re-applies after the engine; `setProp(name, on)` owns the five
 *    prop keys (glasses/monocle/basin/teeth/loading); `strokeHead({nx,ny,
 *    active})` lets the right-button head stroke own AngleZ/Y + eyes after
 *    the engine; `applyViewSway(intensity)` wobbles the whole stage on a drag.
 *  - `createFaceController()` / `faceParamsFor()`: the pure face-layering
 *    helpers stay exported (Stage tests / debug snapshots); while ticking the
 *    v3 engine owns the face. See docs/FACE-RIG.md.
 *  - hand transitions: `handTransition()`, `HAND_HOLD_PARAMS`, and the
 *    `Movement1/2/3` + arm parameter sync kept for the legacy hand-motion
 *    helpers (`startHand`/`releaseHand`); v3 gestures go through the engine.
 */

export const MODEL_URL = '/api/live2d-fatfish?op=model3'
export const CORE_URL = '/api/live2d-fatfish?op=core'

import { createEngine } from './motion/v3/index.js'
import { regionAt as resolveRegion } from './motion/v3/regions.js'
import { moodHoldSeconds } from './motion/v3/body-dsl.js'

/** Parameters reset before every cue. Values are the moc3 defaults. */
export const DEFAULT = {
  Clothes1: 1, Clothes2: 0, Clothes3: 0, Clothes4: 0, Clothes5: 1,
  key1: 0, key2: 0, key3: 0, key4: 0, key5: 0, key6: 0, key7: 0, key8: 0,
  key9: 0, key10: 0, key11: 0, key12: 0, key13: 0,
  Movement1: 0, Movement2: 0, Movement3: 0, LeanInput: 0,
  AngleX: 0, AngleY: 0, AngleZ: 0, PositionX: 0, PositionY: 0, PositionZ: 0,
  ParamEyeBallX: 0, ParamEyeBallY: 0, ParamMouthOpenY: 0, ParamMouthForm: 0,
  ParamEyeLOpen: 1, ParamEyeROpen: 1, ParamBreath: 0.5,
  ParamAngleX: 0, ParamAngleY: 0, ParamAngleZ: 0,
  ParamBodyAngleX: 0, ParamBodyAngleY: 0, ParamBodyAngleZ: 0,
  // N4.1 face layers (see EMOTION_FACE_ATOMS / docs/FACE-RIG.md). Kept in
  // DEFAULT so every cue stays absolute and neutral clears them.
  EyeSmile: 0, ParamBrowLY: 0, ParamBrowRY: 0,
  ParamBrowLAngle: 0, ParamBrowRAngle: 0,
  MouthSmile_L: 0, MouthSmile_R: 0, CheeckPuff: 0,
  JawOpen: 0, ParamA: 0, ParamI: 0, ParamU: 0, ParamE: 0, ParamO: 0,
  Param137: 0,
}

export const FACE_KEYS = ['key1', 'key2', 'key3', 'key4', 'key5', 'key6', 'key7', 'key8', 'key9', 'key10', 'key11', 'key12', 'key13']

export const POSE_KEYS = [
  'AngleX', 'AngleY', 'AngleZ', 'PositionX', 'PositionY', 'PositionZ', 'LeanInput',
  'Movement1', 'Movement2', 'Movement3', 'ParamEyeBallX', 'ParamEyeBallY',
  'ParamMouthOpenY', 'ParamMouthForm', 'ParamEyeLOpen', 'ParamEyeROpen',
  'ParamBodyAngleX', 'ParamBodyAngleY', 'ParamBodyAngleZ',
  'ParamAngleX', 'ParamAngleY', 'ParamAngleZ',
]

export const EMOTION_ATOMS = {
  neutral: {},
  happy: { key7: 1 },
  excited: { key9: 1, AngleY: -3 },
  shy: { key5: 1, key7: 1, key13: 1, AngleY: 5, AngleZ: 6 },
  sad: { key2: 1, AngleY: -6 },
  angry: { key6: 1, key1: 1, AngleZ: -5 },
  smug: { key6: 1, key9: 1, AngleZ: 5 },
  confused: { key3: 1, AngleZ: 8 },
  surprised: { key5: 1, key13: 1, AngleY: -8 },
  love: { key4: 1, key7: 1, AngleZ: 3 },
}

/**
 * Continuous face atoms (N4.1). Unlike the `key*` switches these are real
 * analog parameters, so an emotion can show 5 distinguishable intensity
 * levels instead of an on/off mask. Values are multiplied by intensity.
 * Every one of these is a physics **input** (usable) except where FACE-RIG.md
 * says otherwise; none is a physics output, so none gets overwritten.
 */
export const EMOTION_FACE_ATOMS = {
  neutral: {},
  happy: { EyeSmile: 0.9, MouthSmile_L: 0.8, MouthSmile_R: 0.8, ParamMouthForm: 0.6, ParamBrowLY: 0.2, ParamBrowRY: 0.2 },
  excited: { EyeSmile: 1, MouthSmile_L: 1, MouthSmile_R: 1, ParamMouthForm: 0.8, ParamBrowLY: 0.5, ParamBrowRY: 0.5 },
  shy: { EyeSmile: 0.55, ParamMouthForm: 0.35, CheeckPuff: 0.25, ParamBrowLY: 0.15, ParamBrowRY: 0.15 },
  sad: { ParamBrowLY: -0.7, ParamBrowRY: -0.7, ParamBrowLAngle: -0.4, ParamBrowRAngle: -0.4, ParamMouthForm: -0.9 },
  angry: { ParamBrowLY: -0.85, ParamBrowRY: -0.85, ParamBrowLAngle: 0.5, ParamBrowRAngle: 0.5, ParamMouthForm: -0.6 },
  smug: { EyeSmile: 0.4, ParamBrowLY: 0.35, ParamBrowRY: -0.1, ParamMouthForm: 0.55, MouthSmile_L: 0.4 },
  confused: { ParamBrowLY: 0.5, ParamBrowRY: -0.6, ParamBrowLAngle: 0.6, ParamBrowRAngle: -0.6, ParamMouthForm: -0.25 },
  surprised: { ParamBrowLY: 0.9, ParamBrowRY: 0.9, ParamBrowLAngle: 0.2, ParamBrowRAngle: 0.2, ParamMouthForm: -0.15 },
  love: { EyeSmile: 0.6, ParamMouthForm: 0.5, CheeckPuff: 0.35, ParamBrowLY: 0.2, ParamBrowRY: 0.2 },
}

export const FACE_INTENSITY_LEVELS = [0.2, 0.4, 0.6, 0.8, 1]

/**
 * Outfit presets (carried over from N3 unchanged).
 * N4A evidence correction: Clothes1=1 is the moc3 default and renders the
 * SHORT skirt; Clothes1=0 (what `裙子切换` exp3 adds: -1) renders the LONG
 * skirt. The plan's P2 label says 短裙, but P2 sets Clothes1=0, i.e. long.
 * Values are kept byte-identical to N3 so existing cues do not change; flip
 * P1/P2 only if the label wins over the current look.
 */
export const OUTFIT_PRESETS = {
  P1: { Clothes1: 1, Clothes2: 0, Clothes3: 0, Clothes4: 0, Clothes5: 1 },
  P2: { Clothes1: 0, Clothes2: 0, Clothes3: 0, Clothes4: 0, Clothes5: 1 },
  P3: { Clothes1: 0, Clothes2: 0.4, Clothes3: 0, Clothes4: 1, Clothes5: 0 },
  P4: { Clothes1: 1, Clothes2: 1, Clothes3: 0, Clothes4: 0, Clothes5: 1 },
  P5: { Clothes1: 0, Clothes2: 0.4, Clothes3: 1, Clothes4: 1, Clothes5: 1 },
  P6: { Clothes1: 0, Clothes2: 1, Clothes3: 1, Clothes4: 1, Clothes5: 0 },
}

/** Clothes parameters the S5 outfit toggles may override. */
export const OUTFIT_KEYS = Object.freeze(['Clothes1', 'Clothes2', 'Clothes3', 'Clothes4', 'Clothes5'])

/**
 * Effective clothes for one outfit preset plus the S5 interaction overlay.
 * Pure: `tickV3` and `getRegionAt` both call it, so what is painted and what
 * the hit regions believe can never drift apart (the "换装闪回" bug).
 */
export function outfitParams(outfit = 'P1', overrides = {}) {
  const base = { ...(OUTFIT_PRESETS[outfit] || OUTFIT_PRESETS.P1) }
  for (const key of OUTFIT_KEYS) {
    const value = Number(overrides?.[key])
    if (Number.isFinite(value)) base[key] = value
  }
  return base
}

/**
 * Prop name -> exp3 key switch (CONTENT §5.2 mood-only props). The task asks
 * for five: 黑框眼镜 / 单片眼镜 / 钢盆 / 兔牙 / 加载.
 */
export const PROP_KEYS = Object.freeze({
  黑框眼镜: 'key11',
  单片眼镜: 'key12',
  钢盆: 'key10',
  兔牙: 'key9',
  加载: 'key8',
})

/** Prop name -> key; also accepts a raw `key*` name (evidence/debug paths). */
export function propKeyFor(name) {
  if (typeof name !== 'string') return null
  if (PROP_KEYS[name]) return PROP_KEYS[name]
  return /^key(?:[1-9]|1[0-3])$/.test(name) ? name : null
}

/** Interaction flash names (Chinese overlays) -> expression-layer atoms. */
export const FLASH_ALIASES = Object.freeze({
  脸红: 'blush',
  爱心眼: 'heartEyes',
  流泪: 'tears',
  流冷汗: 'sweatDrop',
  '＞＜': 'gtlt',
  圈圈眼: 'circleEyes',
  黑脸: 'blackFace',
  屑屑眼: 'smugEyes',
  加载: 'loading',
})

export const LOOK_PARAMS = {
  user: { AngleX: 0, AngleY: 0, PositionX: 0, ParamEyeBallX: 0, ParamEyeBallY: 0 },
  screen: { AngleX: 0, AngleY: -8, PositionX: 0, ParamEyeBallX: 0, ParamEyeBallY: -0.3 },
  away: { AngleX: 18, AngleY: 0, PositionX: 3, ParamEyeBallX: -0.7, ParamEyeBallY: 0.1 },
  down: { AngleX: -4, AngleY: 14, PositionX: -1, ParamEyeBallX: 0.1, ParamEyeBallY: -0.8 },
}

export const MOTION_PARAMS = {
  none: {},
  hand_raise: { Movement2: 1 },
  point_on: { Movement3: 1 },
  grass_on: { Movement1: 1 },
  tracking_lost: { AngleX: 8, AngleY: 6, ParamEyeBallX: 0.2 },
}

export const HAND_MOTION_INDEX = { hand_raise: 0, point_on: 2, grass_on: 4 }

/** Legacy cue motion -> v3 gesture name (v3 hand lane replaces HandSwitch). */
export const MOTION_TO_V3_GESTURE = {
  hand_raise: 'wave_hi',
  point_on: 'point',
  grass_on: 'grass_sway',
}

/**
 * Legacy 10 emotions -> DeepFish 36 Moods (CONTENT §5.5, first choice).
 * The engine records the mood name; until S4 wires the behavior layer the
 * cue's original expression name travels along as `fallback`, so an old
 * applyV3(cue) keeps painting the same face. S6 owns the final table.
 */
export const EMOTION_TO_MOOD = Object.freeze({
  neutral: '发呆',
  happy: '开心',
  excited: '开心',
  shy: '害羞',
  sad: '委屈',
  angry: '生气',
  smug: '得意',
  confused: '思考',
  surprised: '震惊',
  love: '娇羞',
})

/** `tracking_lost` only moves the gaze (CONTENT §5.5); no hand change. */
export const MOTION_TO_V3_LOOK = Object.freeze({
  tracking_lost: Object.freeze({ x: -0.7, y: 0.1 }),
})
export const HAND_MOTION_OFF_INDEX = { hand_raise: 1, point_on: 3, grass_on: 5 }

/**
 * Arm/switch values at the LAST FRAME of each `HandSwitch` "on" motion
 * (parsed from lab/public/model/Animation/*.motion3.json). Re-applying these
 * after `motionLastFrame` (and stopping motions) is what keeps the hand up:
 * `Movement2` is a physics input and `Param56/57` are part switches, so
 * leaving them to Idle/PHYSICS drops the hand behind the body.
 */
export const HAND_HOLD_PARAMS = {
  hand_raise: {
    Movement2: 1, Param56: 1, Param57: 0,
    Param62: 0.034, Param59: 0.476, Param60: 0.88, Param61: 0.2,
  },
  point_on: {
    Movement3: 1, Movement1: 0, Param56: 1, Param57: 0,
    Param40: 1, Param36: 0, Param39: 0.322, Param41: 0.702, Param42: 0, Param43: 0.066,
  },
  grass_on: {
    Movement1: 1, Movement3: 0, Param56: 1, Param57: 0,
    Param36: 0.04, Param39: 0.2, Param41: -0.732, Param42: 0, Param43: 0,
  },
}

/** Rest pose for the arms (matches the "back to default hand" motion ends). */
export const HAND_NEUTRAL_PARAMS = {
  Movement1: 0, Movement2: 0, Movement3: 0,
  Param36: 0, Param39: 0, Param40: 0, Param41: 0, Param42: 0, Param43: 0,
  Param56: 1, Param57: 0, Param59: 0, Param60: 0, Param61: 0, Param62: 0,
}

/** How long a cue's `look` owns the eyes. */
export const LOOK_HOLD_MS = 1500
export const MOTION_SETTLE_MS = 1320
export const MASK_INTERVAL_MS = 250
export const MASK_MAX_WIDTH = 180

/* ---------------- gaze (measured signs) ---------------- */

export const GAZE_CONFIG = Object.freeze({
  signX: 1,
  // `signY` mirrors both axes for the "reverse" setting; the per-part signs
  // below are the defaults. The raw model calibration (N41) said ParamEyeBallY
  // +1 moves the iris down, but the live pointer path was reported (and
  // reproduced) as vertically inverted: mouse-up drove the irises down. Keep
  // the eye Y flipped and the head Y measured, so eyes and head still agree.
  signY: 1,
  eyeSignY: -1,
  headSignY: 1,
  headWeight: 0.25,
})
export const GAZE_HEAD_X = 6
export const GAZE_HEAD_Y = 4
export const HEAD_EASE_TAU_MS = 90

export const BLINK_MIN_MS = 3400
export const BLINK_MAX_MS = 5000
export const BLINK_CLOSE_MS = 70
export const BLINK_HOLD_MS = 40
export const BLINK_OPEN_MS = 110
export const BLINK_TOTAL_MS = BLINK_CLOSE_MS + BLINK_HOLD_MS + BLINK_OPEN_MS

export const MOUTH_MAX = 0.55
export const BREATH_PERIOD_MS = 4200
export const BREATH_CENTER = 0.5
export const BREATH_AMPLITUDE = 0.06

/* ---------------- hit regions ---------------- */

/**
 * Legacy region hit test, kept for old callers: same `(mask, x, y)` signature,
 * but resolved through the S5 region table (`motion/v3/regions.js`), so it
 * returns the new zone names (`faceLeft`, `handRight`, `skirt`, `legLeft`,
 * `shoe`, …) instead of the old five bands. `opts` accepts `outfit` /
 * `clothes` / `longSkirt` / `tailOff` exactly like `regions.regionAt`.
 * Returns null when the point is transparent or outside the character.
 */
export function regionAt(mask, screenX, screenY, opts = {}) {
  if (!mask || !mask.bounds) return null
  return resolveRegion({ x: screenX, y: screenY }, mask.bounds, { mask, ...opts })
}

const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v)
const num = (v, fallback = 0) => (Number.isFinite(v) ? v : fallback)

/** Resolve a cue into an absolute parameter map (pure; used by tests). */
export function resolveCue(cue, lastOutfit = 'P1') {
  const c = cue || {}
  const intensity = typeof c.intensity === 'number' ? clamp(c.intensity, 0, 1) : 0.5
  const params = { ...DEFAULT }
  const atom = EMOTION_ATOMS[c.emotion] || {}
  for (const [key, value] of Object.entries(atom)) {
    params[key] = key.startsWith('key') ? (intensity >= 0.35 ? 1 : 0.6) : value * intensity
  }
  for (const [key, value] of Object.entries(faceParamsFor(c.emotion, intensity))) {
    params[key] = value
  }
  const outfit = OUTFIT_PRESETS[c.outfit] ? c.outfit : 'P1'
  Object.assign(params, OUTFIT_PRESETS[outfit])
  Object.assign(params, LOOK_PARAMS[c.look] || LOOK_PARAMS.user)
  Object.assign(params, MOTION_PARAMS[c.motion] || {})
  return {
    params,
    outfit,
    look: LOOK_PARAMS[c.look] ? c.look : 'user',
    lookExplicit: Boolean(LOOK_PARAMS[c.look]),
    handIndex: HAND_MOTION_INDEX[c.motion],
    handMotion: HAND_MOTION_INDEX[c.motion] !== undefined ? c.motion : 'none',
    motionParams: MOTION_PARAMS[c.motion] || {},
    emotion: c.emotion || 'neutral',
    intensity,
  }
}

/** Last outfit survives `neutral()` so the character keeps her clothes. */
export function resolveNeutral(lastOutfit = 'P1') {
  return { ...DEFAULT, ...(OUTFIT_PRESETS[lastOutfit] || OUTFIT_PRESETS.P1) }
}

/** Screen point -> character gaze vector, both axes in [-1, 1], y down. */
export function gazeVector(sx, sy, bounds) {
  if (!bounds || !(bounds.width > 0) || !(bounds.height > 0)) return { nx: 0, ny: 0 }
  const nx = clamp(((sx - bounds.x) / bounds.width) * 2 - 1, -1, 1)
  const ny = clamp(((sy - bounds.y) / bounds.height) * 2 - 1, -1, 1)
  return { nx, ny }
}

/**
 * Parameter values for a gaze. Signs are the measured defaults (see the file
 * header): +1 means the parameter's own direction already matches screen
 * space. `headWeight` scales the AngleX/AngleY follow (eyes always get 1.0);
 * signX/signY mirror the eyes and the head together so the "reverse" setting
 * never makes eyes and head disagree.
 */
export function gazeParams(nx, ny, strength = 1, config = {}) {
  const s = clamp(num(strength, 1), 0, 1)
  const x = clamp(num(nx, 0), -1, 1)
  const y = clamp(num(ny, 0), -1, 1)
  const signX = num(config.signX, GAZE_CONFIG.signX) < 0 ? -1 : 1
  const mirror = num(config.signY, GAZE_CONFIG.signY) < 0 ? -1 : 1
  const eyeSignY = (num(config.eyeSignY, GAZE_CONFIG.eyeSignY) < 0 ? -1 : 1) * mirror
  const headSignY = (num(config.headSignY, GAZE_CONFIG.headSignY) < 0 ? -1 : 1) * mirror
  const headWeight = clamp(num(config.headWeight, GAZE_CONFIG.headWeight), 0, 1)
  return {
    ParamEyeBallX: signX * x * s,
    ParamEyeBallY: eyeSignY * y * s + 0,
    AngleX: signX * x * GAZE_HEAD_X * headWeight * s,
    AngleY: headSignY * y * GAZE_HEAD_Y * headWeight * s + 0,
  }
}

/** Pure eye-only gaze map (the part that snaps instantly). */
export function gazeEyeParams(nx, ny, strength = 1, config = {}) {
  const s = clamp(num(strength, 1), 0, 1)
  const signX = num(config.signX, GAZE_CONFIG.signX) < 0 ? -1 : 1
  const mirror = num(config.signY, GAZE_CONFIG.signY) < 0 ? -1 : 1
  const eyeSignY = (num(config.eyeSignY, GAZE_CONFIG.eyeSignY) < 0 ? -1 : 1) * mirror
  return {
    ParamEyeBallX: signX * clamp(num(nx, 0), -1, 1) * s,
    ParamEyeBallY: eyeSignY * clamp(num(ny, 0), -1, 1) * s + 0,
  }
}

/** Exponential head ease; 0 dt keeps the value, 250 ms caps a slow frame. */
export function headEaseStep(current, target, dtMs, tauMs = HEAD_EASE_TAU_MS) {
  const c = num(current, 0)
  const t = num(target, 0)
  const dt = clamp(num(dtMs, 0), 0, 250)
  const tau = Math.max(1, num(tauMs, HEAD_EASE_TAU_MS))
  return c + (t - c) * (1 - Math.exp(-dt / tau))
}

/** Eye-first: first call moves 30 % of the head, then tickMotion eases it. */
export const GAZE_HEAD_FIRST_STEP_MS = 33

/** Blink closure 0 (open) .. 1 (closed) at `elapsedMs` after blink start. */
export function blinkPhaseAt(elapsedMs) {
  const t = num(elapsedMs, 0)
  if (t < 0 || t > BLINK_TOTAL_MS) return 0
  if (t <= BLINK_CLOSE_MS) return t / BLINK_CLOSE_MS
  if (t <= BLINK_CLOSE_MS + BLINK_HOLD_MS) return 1
  return Math.max(0, 1 - (t - BLINK_CLOSE_MS - BLINK_HOLD_MS) / BLINK_OPEN_MS)
}

/** Next auto-blink delay in 3000–6000 ms (rand injectable for tests). */
export function nextBlinkDelay(rand = Math.random) {
  const r = clamp(num(rand(), Math.random()), 0, 1)
  return BLINK_MIN_MS + r * (BLINK_MAX_MS - BLINK_MIN_MS)
}

/** Mouth envelope: open fast, close fast enough to be silent by sentence end. */
export function mouthStep(current, level, dtMs) {
  const c = clamp(num(current, 0), 0, MOUTH_MAX)
  const target = clamp(num(level, 0), 0, 1) * MOUTH_MAX
  const dt = clamp(num(dtMs, 0), 0, 250)
  const tau = target < c ? 55 : 45
  return clamp(c + (target - c) * (1 - Math.exp(-dt / tau)), 0, MOUTH_MAX)
}

/** ParamBreath over a 4.2 s cycle, 0.44..0.56 around the moc3 default 0.5. */
export function breathAt(tMs) {
  const t = num(tMs, 0)
  return BREATH_CENTER + BREATH_AMPLITUDE * Math.sin((t / BREATH_PERIOD_MS) * Math.PI * 2)
}

/** Continuous face layer for one emotion at intensity [0,1]. */
export function faceParamsFor(emotion, intensity = 1) {
  const level = clamp(num(intensity, 0.5), 0, 1)
  const atom = EMOTION_FACE_ATOMS[emotion] || {}
  const out = {}
  for (const [key, value] of Object.entries(atom)) {
    const scaled = value * level
    if (scaled !== 0) out[key] = scaled
  }
  return out
}

/** The 5-face intensity sweep used by evidence/tests. */
export function intensitySweep(emotion = 'happy') {
  return FACE_INTENSITY_LEVELS.map((level) => ({ level, params: faceParamsFor(emotion, level) }))
}

/**
 * FaceController: the layer stack behind `apply()`.
 *
 * Layers and their write priorities:
 *   base cue (absolute pose)  →  gaze/head (eye snaps, head eases)
 *   blink multiplies the cue's eye-open values (never resets them)
 *   speaking owns ParamMouthOpenY (0–0.55)
 *   breath owns ParamBreath
 * Nothing here touches the pose or outfit, so a cue can be repainted while
 * the character keeps blinking/talking/breathing.
 */
export function createFaceController(options = {}) {
  const rand = typeof options.random === 'function' ? options.random : Math.random
  const config = {
    signX: num(options.signX, GAZE_CONFIG.signX) < 0 ? -1 : 1,
    signY: num(options.signY, GAZE_CONFIG.signY) < 0 ? -1 : 1,
    headWeight: clamp(num(options.headWeight, GAZE_CONFIG.headWeight), 0, 1),
  }
  const state = {
    time: 0,
    config,
    emotion: 'neutral',
    intensity: 0.5,
    speaking: 0,
    mouth: 0,
    breath: BREATH_CENTER,
    gaze: {
      active: false, nx: 0, ny: 0, strength: 1,
      eyeX: 0, eyeY: 0, headX: 0, headY: 0,
      targetX: 0, targetY: 0,
    },
    blink: {
      active: false, elapsed: 0, auto: 0, manual: 0,
      nextIn: nextBlinkDelay(rand), baseL: 1, baseR: 1,
    },
    base: { eyeL: 1, eyeR: 1, angleX: 0, angleY: 0 },
  }

  const face = {
    state,
    config,
    get emotion() { return state.emotion },
    get intensity() { return state.intensity },
    get speaking() { return state.speaking },
    get mouth() { return state.mouth },
    get breath() { return state.breath },
    get gazeActive() { return state.gaze.active },
    get gazeHead() { return { x: state.gaze.headX, y: state.gaze.headY } },

    /** Record the absolute cue values the dynamic layers sit on top of. */
    setBase(params = {}) {
      state.base.eyeL = clamp(num(params.ParamEyeLOpen, 1), 0, 1)
      state.base.eyeR = clamp(num(params.ParamEyeROpen, 1), 0, 1)
      state.base.angleX = num(params.AngleX, 0)
      state.base.angleY = num(params.AngleY, 0)
      return face
    },

    setEmotion(emotion, intensity = state.intensity) {
      state.emotion = emotion || 'neutral'
      state.intensity = clamp(num(intensity, 0.5), 0, 1)
      return face
    },

    /** Eyes snap to the target; the head only takes the first small step. */
    setGaze(nx, ny, strength = 1) {
      const g = state.gaze
      g.active = true
      g.nx = clamp(num(nx, 0), -1, 1)
      g.ny = clamp(num(ny, 0), -1, 1)
      g.strength = clamp(num(strength, 1), 0, 1)
      const eyes = gazeEyeParams(g.nx, g.ny, g.strength, config)
      g.eyeX = eyes.ParamEyeBallX
      g.eyeY = eyes.ParamEyeBallY
      g.targetX = config.signX * g.nx * GAZE_HEAD_X * config.headWeight * g.strength
      g.targetY = config.signY * g.ny * GAZE_HEAD_Y * config.headWeight * g.strength
      // Gaze owns the head angles once it starts (same as N4A, where a pointer
      // move overwrote the cue's AngleX/Y), but it does not touch AngleZ.
      state.base.angleX = 0
      state.base.angleY = 0
      g.headX = headEaseStep(g.headX, g.targetX, GAZE_HEAD_FIRST_STEP_MS)
      g.headY = headEaseStep(g.headY, g.targetY, GAZE_HEAD_FIRST_STEP_MS)
      return true
    },

    setGazeActive(active) {
      state.gaze.active = Boolean(active)
      return state.gaze.active
    },

    setGazeConfig(patch = {}) {
      if (Number.isFinite(patch.signX)) config.signX = patch.signX < 0 ? -1 : 1
      if (Number.isFinite(patch.signY)) config.signY = patch.signY < 0 ? -1 : 1
      if (Number.isFinite(patch.headWeight)) config.headWeight = clamp(patch.headWeight, 0, 1)
      if (state.gaze.active) face.setGaze(state.gaze.nx, state.gaze.ny, state.gaze.strength)
      return { ...config }
    },

    /** Start a manual blink; `force` restarts one already in progress. */
    blink(force = false) {
      if (state.blink.active && !force) return false
      state.blink.active = true
      state.blink.elapsed = 0
      state.blink.manual += 1
      state.blink.nextIn = nextBlinkDelay(rand)
      return true
    },

    setSpeaking(level) {
      state.speaking = clamp(num(level, 0), 0, 1)
      return state.speaking
    },

    /** Sentence end / neutral: close the mouth immediately. */
    closeMouth() {
      state.mouth = 0
      return face
    },

    isBlinking() { return state.blink.active },

    /** Advance every dynamic layer by `dtMs` and return the parameter map. */
    tick(dtMs) {
      const dt = clamp(num(dtMs, 0), 0, 250)
      state.time += dt
      const b = state.blink
      if (!b.active) {
        b.nextIn -= dt
        if (b.nextIn <= 0) {
          b.active = true
          b.elapsed = 0
          b.auto += 1
          b.nextIn = nextBlinkDelay(rand)
        }
      } else {
        b.elapsed += dt
        if (b.elapsed >= BLINK_TOTAL_MS) {
          b.active = false
          b.elapsed = 0
          b.nextIn = nextBlinkDelay(rand)
        }
      }
      state.mouth = mouthStep(state.mouth, state.speaking, dt)
      const g = state.gaze
      g.headX = headEaseStep(g.headX, g.targetX, dt)
      g.headY = headEaseStep(g.headY, g.targetY, dt)
      state.breath = breathAt(state.time)
      return face.dynamicParams()
    },

    dynamicParams() {
      const b = state.blink
      const close = b.active ? blinkPhaseAt(b.elapsed) : 0
      const out = {
        ParamEyeLOpen: state.base.eyeL * (1 - close),
        ParamEyeROpen: state.base.eyeR * (1 - close),
        ParamMouthOpenY: state.mouth,
        ParamBreath: state.breath,
      }
      if (state.gaze.active) {
        out.ParamEyeBallX = state.gaze.eyeX
        out.ParamEyeBallY = state.gaze.eyeY
        out.AngleX = state.base.angleX + state.gaze.headX
        out.AngleY = state.base.angleY + state.gaze.headY
      }
      return out
    },

    snapshot() {
      const b = state.blink
      return {
        gaze: {
          nx: state.gaze.nx, ny: state.gaze.ny, strength: state.gaze.strength,
          active: state.gaze.active, signX: config.signX, signY: config.signY,
          headWeight: config.headWeight,
          eye: { x: state.gaze.eyeX, y: state.gaze.eyeY },
          head: { x: state.gaze.headX, y: state.gaze.headY, targetX: state.gaze.targetX, targetY: state.gaze.targetY },
        },
        mouth: state.mouth,
        eyes: {
          openLeft: state.base.eyeL * (1 - (b.active ? blinkPhaseAt(b.elapsed) : 0)),
          openRight: state.base.eyeR * (1 - (b.active ? blinkPhaseAt(b.elapsed) : 0)),
          blinking: b.active,
          autoBlinks: b.auto,
          manualBlinks: b.manual,
          nextBlinkInMs: b.active ? null : Math.max(0, b.nextIn),
        },
        breath: state.breath,
        emotion: state.emotion,
        intensity: state.intensity,
        speaking: state.speaking,
      }
    },
  }
  return face
}

/* ---------------- hit regions / hand transitions ---------------- */

/**
 * Decide the next hand motion. Pure so the "switch fast without stacking"
 * behaviour can be unit-tested:
 *   - same gesture → no replay (just re-assert the hold),
 *   - different gesture → reset all switches, play the new "on" motion,
 *   - none → no motion; `release` tells the caller to play the off motion.
 */
export function handTransition(current = 'none', next = 'none') {
  const from = HAND_MOTION_INDEX[current] !== undefined ? current : 'none'
  const to = HAND_MOTION_INDEX[next] !== undefined ? next : 'none'
  const changed = from !== to
  return {
    from,
    to,
    changed,
    onIndex: changed && to !== 'none' ? HAND_MOTION_INDEX[to] : undefined,
    offIndex: changed && from !== 'none' ? HAND_MOTION_OFF_INDEX[from] : undefined,
    hold: to !== 'none' ? HAND_HOLD_PARAMS[to] : null,
    settleMs: MOTION_SETTLE_MS,
  }
}

/** Exported for tests/evidence: THE hold map for a gesture. */
export function handHoldParams(motion) {
  return HAND_HOLD_PARAMS[motion] ? { ...HAND_HOLD_PARAMS[motion] } : { ...HAND_NEUTRAL_PARAMS }
}

/* ---------------- Cubism helpers ---------------- */

function makeParamApi(core) {
  const model = () => core.getModel()
  return {
    get(id) {
      const m = model()
      const i = m.parameters.ids.indexOf(id)
      return i < 0 ? null : m.parameters.values[i]
    },
    set(id, value) {
      const m = model()
      const i = m.parameters.ids.indexOf(id)
      if (i >= 0) m.parameters.values[i] = value
      return i >= 0
    },
    apply(map) {
      const m = model()
      for (const [id, value] of Object.entries(map)) {
        const i = m.parameters.ids.indexOf(id)
        if (i >= 0) m.parameters.values[i] = value
      }
    },
    reset() {
      this.apply(resolveNeutral('P1'))
    },
    snapshot(ids = Object.keys(DEFAULT)) {
      const m = model()
      const out = {}
      for (const id of ids) {
        const i = m.parameters.ids.indexOf(id)
        out[id] = i < 0 ? null : m.parameters.values[i]
      }
      return out
    },
  }
}

let coreLoading = null
// `url` lets the offline desktop stage load the bundled core instead of the
// host route (CONTRACTS-M6 §B); the Web stage keeps the default.
function ensureCore(url = CORE_URL) {
  if (typeof window !== 'undefined' && window.Live2DCubismCore) return Promise.resolve()
  if (!coreLoading) {
    coreLoading = new Promise((resolve, reject) => {
      const script = document.createElement('script')
      script.src = url || CORE_URL
      script.onload = () => resolve()
      script.onerror = () => reject(new Error('Cubism Core 加载失败'))
      document.head.appendChild(script)
    })
  }
  return coreLoading
}

export async function createRenderer(container, options = {}) {
  const { onReady, onError, onAlphaMask } = options
  // R10 M6: the offline stage supplies a bundled model/core base (assets are
  // served by the app next to the page, not by a DSH host route).
  const modelUrl = typeof options.modelUrl === 'string' && options.modelUrl ? options.modelUrl : MODEL_URL
  const coreUrl = typeof options.coreUrl === 'string' && options.coreUrl ? options.coreUrl : CORE_URL
  try {
    await ensureCore(coreUrl)
    const PIXI = await import('pixi.js')
    const cubism = await import('untitled-pixi-live2d-engine/cubism')
    const { Application, extensions } = PIXI
    const { configureCubismSDK, Live2DModel, Live2DPlugin } = cubism

    configureCubismSDK({ memorySizeMB: 64 })
    extensions.add(Live2DPlugin)
    const app = new Application()
    await app.init({
      resizeTo: container,
      backgroundAlpha: 0,
      antialias: true,
      autoDensity: true,
      autoStart: true,
      resolution: Math.min((typeof window !== 'undefined' && window.devicePixelRatio) || 1, 2),
      preference: 'webgl',
    })
    container.appendChild(app.canvas)

    const model = await Live2DModel.from(modelUrl, {
      autoUpdate: true,
      // P1: bind the model to the app ticker. The engine defaults to
      // `PIXI.Ticker.shared`, which `app.ticker.maxFPS` cannot throttle.
      ticker: app.ticker,
      autoInteract: false,
      autoFocus: false,
      useHighPrecisionMask: false,
      textureOptions: { lod: 'single-auto' },
    })
    app.stage.addChild(model)
    model.anchor.set(0.5, 1)
    const core = model.internalModel.coreModel
    const param = makeParamApi(core)
    // P0 read-only counters: count Cubism core updates and renders without
    // changing the pipeline. The client publishes them as
    // `window.__FATFISH_PERF__` once a second.
    let perfUpdates = 0
    let perfRenders = 0
    let perfUpdateMs = 0
    let perfLast = { updates: 0, renders: 0, ms: 0, at: (typeof performance !== 'undefined' ? performance.now() : Date.now()) }
    try {
      const CubismCore = typeof window !== 'undefined' ? window.Live2DCubismCore : null
      const proto = CubismCore && CubismCore.Model && CubismCore.Model.prototype
      if (proto && !proto.__fatfishPerfPatched) {
        const original = proto.update
        proto.update = function () {
          const t0 = performance.now()
          const result = original.apply(this, arguments)
          perfUpdates += 1
          perfUpdateMs += performance.now() - t0
          return result
        }
        proto.__fatfishPerfPatched = true
      }
    } catch {}
    const fpsCap = Number(options.fpsCap)
    app.ticker.maxFPS = Number.isFinite(fpsCap) && fpsCap > 0 ? Math.min(240, fpsCap) : 60

    // Base transform owned by resize; the v3 view layer offsets it every
    // frame instead of writing model.position (which would fight resize).
    let modelBase = { scale: 1, x: 0, y: 0, ow: 1, oh: 1 }
    const resize = () => {
      const width = container.clientWidth || 0
      const height = container.clientHeight || 0
      // Layout transitions (bubble opening, right panel) can briefly report a
      // collapsed container; ignoring tiny sizes prevents the model from
      // shrinking to a stamp and never recovering.
      if (width < 80 || height < 80) return
      const ow = model.internalModel.originalWidth || 1
      const oh = model.internalModel.originalHeight || 1
      const scale = Math.min((width * 0.96) / ow, (height * 0.98) / oh)
      modelBase = { scale, x: width / 2, y: height - 2, ow, oh }
      model.scale.set(scale)
      model.position.set(modelBase.x, modelBase.y)
      model.rotation = 0
    }
    const stopMotions = () => {
      try { model.internalModel.motionManager.stopAllMotions() } catch {}
    }
    resize()
    const observer = new ResizeObserver(resize)
    observer.observe(container)

    /**
     * Apply the Body DSL camera layer (`ViewX/Y/Roll/Squash`) on top of the
     * resize base. Reset every frame, so an old view can never accumulate and
     * a resize remains authoritative:
     *   width = 1 + 0.6*squash, height = 1 - squash, pivot at the feet.
     */
    const applyModelView = view => {
      const squash = Number.isFinite(view?.squash) ? Math.min(0.12, Math.max(-0.12, view.squash)) : 0
      const x = Number.isFinite(view?.x) ? Math.min(0.12, Math.max(-0.12, view.x)) : 0
      const y = Number.isFinite(view?.y) ? Math.min(0.12, Math.max(-0.12, view.y)) : 0
      const roll = Number.isFinite(view?.roll) ? Math.min(8, Math.max(-8, view.roll)) : 0
      model.scale.set(modelBase.scale * (1 + 0.6 * squash), modelBase.scale * (1 - squash))
      // ViewY is up-positive (a jump lifts her): screen y grows downward.
      model.position.set(
        modelBase.x + x * modelBase.oh * modelBase.scale,
        modelBase.y - y * modelBase.oh * modelBase.scale,
      )
      model.rotation = (roll * Math.PI) / 180
    }

    /** Damped whole-stage wobble for a drag release; ends at exactly rest. */
    const VIEW_SWAY_TAU_MS = 240
    const swayedView = view => {
      const sway = state.viewSway
      if (!sway) return view
      const age = performance.now() - sway.start
      const decay = Math.exp(-age / VIEW_SWAY_TAU_MS)
      if (decay < 0.03) {
        state.viewSway = null
        return view
      }
      const phase = Math.sin(age / 55)
      const base = view || {}
      return {
        ...base,
        roll: num(base.roll) + 5 * sway.intensity * decay * phase,
        x: num(base.x) + 0.03 * sway.intensity * decay * phase,
      }
    }

    param.reset()
    param.apply(OUTFIT_PRESETS.P1)
    core.getModel().update()
    model.motion('Idle', 0, 1).catch(() => {})

    const face = createFaceController({
      signX: GAZE_CONFIG.signX,
      signY: GAZE_CONFIG.signY,
      headWeight: GAZE_CONFIG.headWeight,
    })

    // S7: v3 is the only motion layer. The engine owns every parameter; the
    // old procedural stack is gone, so there is exactly one writer per
    // parameter. The pixi engine's own breath/eyeBlink stay disabled for the
    // same reason (the engine drives both).
    try { model.internalModel.breath = undefined } catch {}
    try { model.internalModel.eyeBlink = undefined } catch {}

    // The engine has no scheduler of its own: the client's Behavior layer owns
    // idle, the speaking director owns the speech rhythm, and cues/events are
    // handed in through `performanceEvent`/`applyV3`. S8: `reducedMotion` comes
    // from the caller (client reads `fatfish.reducedMotion` via tempo.js).
    const engine = createEngine({
      seed: Number(options.motionSeed) || 20261127,
      reducedMotion: Boolean(options.reducedMotion),
    })
    const v3 = { engine, context: 'idle', mood: 'neutral', lastEvents: [] }
    // The engine owns every parameter; a running Idle motion would write
    // Param56/57 (arm switches) and hide gestures. Stop it once here.
    stopMotions()

    const state = {
      app,
      model,
      core,
      canvas: app.canvas,
      param,
      face,
      v3,

      handTimer: 0,
      maskTimer: 0,
      disposed: false,
      paused: false,
      lastOutfit: 'P1',
      lastGaze: { nx: 0, ny: 0, strength: 1 },
      mask: null,
      maskAt: 0,
      hand: { motion: 'none', index: null, settled: true, switches: 0, lastSwitchAt: 0, autoReleaseAt: 0 },
      // S5b: interaction-owned state, all re-asserted after the engine each
      // frame so a mood/flash from the body DSL can never repaint them.
      clothes: {},
      props: new Set(),
      stroke: null,
      pushed: null,
      viewSway: null,

      /** Merge Clothes overrides (shoe/long-skirt toggles) and paint them now. */
      setOutfit(partial = {}) {
        if (state.disposed) return state.getOutfit()
        const patch = {}
        for (const key of OUTFIT_KEYS) {
          const value = Number(partial?.[key])
          if (Number.isFinite(value)) patch[key] = value
        }
        if (Object.keys(patch).length) {
          Object.assign(state.clothes, patch)
          state.param.apply(patch)
        }
        return state.getOutfit()
      },

      /** Effective clothes: outfit preset + persistent interaction overrides. */
      getOutfit() {
        return outfitParams(state.lastOutfit, state.clothes)
      },

      /** Turn one prop (`黑框眼镜`/`钢盆`/…) on or off; persists across cues. */
      setProp(name, on = true) {
        if (state.disposed) return false
        const key = propKeyFor(name)
        if (!key) return false
        const active = Boolean(on)
        if (active) state.props.add(name)
        else state.props.delete(name)
        state.param.apply({ [key]: active ? 1 : 0 })
        return true
      },

      /**
       * Right-button head stroke (S5-AC8). While active the next `tickV3`
       * writes the head tilt + eyes *after* the engine: the head turns away
       * from the hand (`AngleZ = -nx*22`), tips with it vertically
       * (`AngleY = -ny*14`) and the eyes stay on the hand. `active:false`
       * clears the override so the next frame belongs to the engine again.
       */
      strokeHead(input = {}) {
        if (state.disposed) return false
        const active = input.active !== false && (Number.isFinite(input.nx) || Number.isFinite(input.ny))
        if (!active) {
          state.stroke = null
          return true
        }
        state.stroke = {
          nx: clamp(num(input.nx, 0), -1, 1),
          ny: clamp(num(input.ny, 0), -1, 1),
        }
        return true
      },

      /** Drag release: a short damped whole-stage wobble (0–1 intensity). */
      applyViewSway(intensity = 1) {
        if (state.disposed) return false
        const value = clamp(num(intensity, 0), 0, 1)
        if (!(value > 0)) return false
        state.viewSway = { intensity: value, start: performance.now() }
        return true
      },

      /**
       * Legacy cue API: kept for `live2d_perform`, saved moods and debug
       * callers. S7 made v3 the only layer, so a cue is a mood/gesture/look
       * event — it never paints an absolute parameter pose any more.
       */
      apply(cue) {
        if (state.disposed) return
        state.applyV3(cue)
      },

      /** v3 cue: mood + gesture + look, no absolute pose snap. */
      applyV3(cue) {
        const engine = state.v3.engine
        const resolved = resolveCue(cue, state.lastOutfit)
        const outfitId = cue?.outfit === 'keep' ? state.lastOutfit : resolved.outfit
        state.lastOutfit = outfitId
        // The preset is the base; interaction overrides (shoes off / long
        // skirt) survive every later cue until they are toggled back.
        state.param.apply(outfitParams(outfitId, state.clothes))
        // 10 legacy emotions -> 36 DeepFish moods (CONTENT §5.5). The original
        // expression rides along as fallback until S4 plays mood recipes.
        const mood = EMOTION_TO_MOOD[resolved.emotion] || resolved.emotion
        engine.applyEvent({
          type: 'mood',
          name: mood,
          fallback: resolved.emotion,
          intensity: resolved.intensity,
        })
        state.v3.mood = mood
        if (resolved.lookExplicit) {
          const look = LOOK_PARAMS[resolved.look] || LOOK_PARAMS.user
          engine.applyEvent({ type: 'look', x: look.ParamEyeBallX || 0, y: look.ParamEyeBallY || 0 })
        } else if (MOTION_TO_V3_LOOK[resolved.handMotion]) {
          const look = MOTION_TO_V3_LOOK[resolved.handMotion]
          engine.applyEvent({ type: 'look', x: look.x, y: look.y })
        }
        const gesture = MOTION_TO_V3_GESTURE[resolved.handMotion]
        if (gesture) engine.applyEvent({ type: 'gesture', name: gesture, holdMs: 2400 })
        if (typeof options.onPerformanceEvent === 'function') {
          options.onPerformanceEvent({ type: 'cue', emotion: resolved.emotion, intensity: resolved.intensity, motion: resolved.handMotion, look: resolved.look, outfit: outfitId })
        }
      },

      /** v3 per-frame tick: engine params + pointer gaze override. */
      tickV3(dtMs) {
        const engine = state.v3.engine
        stopMotions()
        // Pointer ownership belongs to the engine's gaze state machine now:
        // it tilts the head toward the pointer and lets go 1.5 s after an
        // action. `face.gazeActive` is the client's 2.6 s idle flag.
        if (face.gazeActive) {
          engine.setPointer(state.lastGaze.nx, state.lastGaze.ny)
        } else {
          engine.setTracking(false)
        }
        const out = engine.tick(dtMs, { context: state.v3.context, speaking: face.speaking })
        const params = { ...out.params }
        // The engine writes NEUTRAL every frame, which includes the default
        // P1 clothes; re-assert the cue's outfit + interaction overrides after
        // the engine so a clothes toggle is visible on every frame (S5-AC5/6).
        Object.assign(params, outfitParams(state.lastOutfit, state.clothes))
        // A pushed face mood (S5-AC1) mirrored for the other cheek. The recipe's
        // own AngleX points viewer-right, which is already correct for the left
        // cheek; the right cheek mirrors it until the recipe's hold ends.
        if (state.pushed) {
          if (performance.now() >= state.pushed.until) state.pushed = null
          else if (state.pushed.sign < 0) {
            params.AngleX = -num(params.AngleX)
            params.PositionX = -num(params.PositionX)
          }
        }
        // Right-button stroke owns the head + eyes after the engine (S5-AC8).
        if (state.stroke) {
          params.AngleZ = -state.stroke.nx * 22
          params.AngleY = -state.stroke.ny * 14
          params.ParamEyeBallX = state.stroke.nx * 0.9
          params.ParamEyeBallY = -state.stroke.ny * 0.9
        }
        // Props (glasses/basin/teeth/loading) are persistent client state, so
        // they must win over whatever expression the engine flashed this frame.
        for (const name of state.props) {
          const key = propKeyFor(name)
          if (key) params[key] = 1
        }
        if (state.manualBlinkUntil && performance.now() < state.manualBlinkUntil) {
          params.ParamEyeLOpen = 0
          params.ParamEyeROpen = 0
        }
        state.param.apply(params)
        // ViewX/Y/Roll/Squash is a container transform, not a parameter.
        applyModelView(state.viewSway ? swayedView(out.view) : out.view)
        const events = Array.isArray(out.events) ? out.events : []
        // Keep a rolling window: overwriting with the current (often empty)
        // batch made the evidence chain look empty after one quiet frame.
        state.v3.lastEvents = [...(state.v3.lastEvents || []), ...events].slice(-40)
        for (const ev of events) {
          if (ev.type === 'mood' && ev.name) state.v3.engineMood = ev.name
        }
        if (typeof options.onPerformanceEvent === 'function') {
          for (const ev of events) options.onPerformanceEvent({ ...ev, source: 'engine' })
        }
        // Per-frame callers ignore the return; snapshot() is the 250 ms debug
        // path. Returning it here cost 40+ param reads every frame at 60 fps.
        return null
      },

      /** Evidence-only: apply one raw engine event (forced long holds). */
      engineEvent(event) {
        if (!state.v3 || !event) return false
        state.v3.engine.applyEvent(event)
        return true
      },

      /** Engine context (gaze look): idle/listening/thinking/speaking/busy. */
      setPerformanceContext(context) {
        if (!state.v3) return false
        const value = ['idle', 'listening', 'thinking', 'speaking', 'busy'].includes(context) ? context : 'idle'
        state.v3.context = value
        state.v3.engine.applyEvent({ type: 'context', value })
        if (typeof options.onPerformanceEvent === 'function') {
          options.onPerformanceEvent({ type: 'context', value, source: 'renderer' })
        }
        return true
      },

      /**
       * Compatibility no-op (S7): v3 is the only motion layer, so there is
       * nothing to switch to and nothing to tear down. Kept so old debug
       * callers do not throw; `snapshot().motionV3` is always true.
       */
      setMotionV3() {
        return true
      },

      /** Speak a `〔…〕` line through the v3 Line + Body DSL (S4 content). */
      performText(text, options = {}) {
        if (!state.v3 || typeof text !== 'string') return false
        state.v3.engine.performText(text, { source: options.source || 'idle' })
        return true
      },

      /** Explicit interaction events (tap/tool/manual) for the v3 bus. */
      performanceEvent(event) {
        if (!state.v3 || !event || typeof event.type !== 'string') return false
        const engine = state.v3.engine
        // S4 behavior mood draw / S5 interaction reaction: play the DeepFish
        // recipe (face keys + holds + tracks + hand) instead of a face swap.
        if (event.type === 'mood') {
          if (!event.name) return false
          engine.applyEvent({ type: 'mood', name: event.name })
          // S5-AC1: the interaction marks which cheek was pushed. The recipe
          // turns viewer-right; the other cheek mirrors it for its hold.
          const direction = event.direction === 'left' ? -1
            : event.direction === 'right' ? 1 : 0
          if (direction) {
            const seconds = moodHoldSeconds(event.name) ?? 3
            state.pushed = { sign: direction, until: performance.now() + seconds * 1000 }
          }
          return true
        }
        if (event.type === 'flash') {
          if (!event.name) return false
          const name = FLASH_ALIASES[event.name] || event.name
          engine.applyEvent({
            type: 'flash',
            name,
            durationMs: Number.isFinite(event.ms) ? event.ms : (Number.isFinite(event.durationMs) ? event.durationMs : 3000),
          })
          return true
        }
        if (event.type === 'gesture') {
          if (!event.name) return false
          engine.applyEvent({
            type: 'gesture',
            name: event.name,
            holdMs: Number.isFinite(event.holdMs) ? event.holdMs : 2400,
          })
          return true
        }
        if (event.type === 'outfit') {
          if (!event.name) return false
          state.setOutfit({ [event.name]: event.value })
          return true
        }
        if (event.type === 'tap') {
          engine.applyEvent({ type: 'expression-flash', name: 'surprised', durationMs: 500 })
          engine.applyEvent({ type: 'gesture', name: 'raise', holdMs: 900 })
          if (typeof options.onPerformanceEvent === 'function') options.onPerformanceEvent({ type: 'tap' })
          return true
        }
        if (event.type === 'tool.call') {
          state.setPerformanceContext('thinking')
          engine.applyEvent({ type: 'gesture', name: 'chin', holdMs: 2600 })
          return true
        }
        if (event.type === 'tool.result') {
          state.setPerformanceContext('idle')
          engine.applyEvent({ type: 'nod', size: 0.8 })
          engine.applyEvent({ type: 'mood', name: 'happy', intensity: 0.7 })
          return true
        }
        if (event.type === 'greeting') {
          engine.applyEvent({ type: 'gesture', name: 'wave_hi', holdMs: 2600 })
          engine.applyEvent({ type: 'mood', name: 'happy', intensity: 0.8 })
          return true
        }
        return false
      },

      /** Play the target gesture's "on" motion; no motion for 'none'. */
      startHand(nextMotion) {
        state.hand.autoReleaseAt = 0
        const next = HAND_MOTION_INDEX[nextMotion] !== undefined ? nextMotion : 'none'
        const transition = handTransition(state.hand.motion, next)
        if (!transition.changed) {
          if (next !== 'none' && state.hand.settled) {
            // Already holding this pose; re-assert in case physics drifted.
            state.param.apply(handHoldParams(next))
          }
          return
        }
        window.clearTimeout(state.handTimer)
        stopMotions()
        // Reset every switch/arm value first: a fast A→B switch must never
        // leave both arms half-raised (the "100 次堆叠/T-pose" failure).
        if (transition.onIndex !== undefined) state.param.apply(HAND_NEUTRAL_PARAMS)
        state.hand.motion = next
        state.hand.index = transition.onIndex ?? null
        state.hand.settled = next === 'none'
        state.hand.lastSwitchAt = performance.now()
        if (transition.onIndex !== undefined) {
          state.hand.switches += 1
          model.motion('HandSwitch', transition.onIndex, 3, { loop: false }).catch(() => {})
          state.handTimer = window.setTimeout(() => {
            if (state.disposed || state.hand.index !== transition.onIndex) return
            // Freeze the designed last frame, then re-assert it absolutely.
            // Do NOT await `motionLastFrame`: after rapid start/stop cycles it
            // can return a promise that never resolves, leaving the hand
            // half-switched forever. The exact last-frame values are already
            // parsed from the motion3 files in HAND_HOLD_PARAMS.
            try { model.motionLastFrame('HandSwitch', transition.onIndex) } catch {}
            stopMotions()
            state.param.apply(handHoldParams(next))
            state.hand.settled = true
          }, MOTION_SETTLE_MS)
        }
      },

      /** Play the current gesture's "off" motion, then return to rest + Idle. */
      releaseHand(thenIdle = true) {
        state.hand.autoReleaseAt = 0
        const current = state.hand.motion
        const offIndex = HAND_MOTION_OFF_INDEX[current]
        window.clearTimeout(state.handTimer)
        stopMotions()
        state.hand.motion = 'none'
        state.hand.index = null
        state.hand.settled = false
        if (offIndex === undefined) {
          state.param.apply(HAND_NEUTRAL_PARAMS)
          state.hand.settled = true
          if (thenIdle) model.motion('Idle', 0, 1).catch(() => {})
          return
        }
        model.motion('HandSwitch', offIndex, 3, { loop: false }).catch(() => {})
        state.handTimer = window.setTimeout(() => {
          if (state.disposed) return
          try { model.motionLastFrame('HandSwitch', offIndex) } catch {}
          stopMotions()
          state.param.apply(HAND_NEUTRAL_PARAMS)
          state.hand.settled = true
          if (thenIdle) model.motion('Idle', 0, 1).catch(() => {})
        }, MOTION_SETTLE_MS)
      },

      neutral() {
        if (state.disposed) return
        state.v3.engine.applyEvent({ type: 'mood', name: 'neutral', intensity: 0.5 })
        state.v3.engine.applyEvent({ type: 'context', value: 'idle' })
        state.v3.engine.applyEvent({ type: 'speaking', level: 0 })
        state.v3.context = 'idle'
        state.param.apply(outfitParams(state.lastOutfit, state.clothes))
      },

      /**
       * nx/ny in [-1, 1] (screen space, y down), strength in [0, 1].
       * The v3 gaze layer owns the eyes on the next tick; returning true keeps
       * the old API contract for the client's pointer loop.
       */
      setGaze(nx, ny, strength = 1) {
        if (state.disposed) return false
        state.lastGaze = { nx, ny, strength }
        return true
      },

      setGazeActive(active) {
        if (state.disposed) return false
        return face.setGazeActive(active)
      },

      /**
       * Face-controller gaze signs. The v3 engine's own gaze layer drives the
       * pointer offset, so this only updates the retained controller state;
       * no direct parameter write happens here any more.
       */
      setGazeConfig(patch = {}) {
        state.gazeConfig = { ...(state.gazeConfig || {}), ...(patch || {}) }
        return face.setGazeConfig(patch)
      },

      /** 0..1 speaking level; the mouth envelope caps at 0.55. */
      setSpeaking(level) {
        if (state.disposed) return 0
        face.setSpeaking(level)
        state.v3.engine.applyEvent({ type: 'speaking', level: face.speaking })
        return face.speaking
      },

      /** Manual blink (double-click); never breaks a cue's eye-open base. */
      blink() {
        if (state.disposed) return false
        state.manualBlinkUntil = performance.now() + 140
        return true
      },

      /**
       * Per-frame update (client calls this once per rAF). S7: v3 only — the
       * engine's `tickV3` is the whole layer.
       */
      tickMotion(dtMs) {
        if (state.disposed) return null
        return state.tickV3(dtMs)
      },

      /** Evidence-only: one full-stage PNG data URL after a fresh render. */
      captureFrame() {
        if (state.disposed) return null
        try {
          app.render()
          return app.canvas.toDataURL('image/png')
        } catch {
          return null
        }
      },

      getBounds() {
        if (state.disposed) return null
        const rect = app.canvas.getBoundingClientRect()
        const b = model.getBounds()
        const k = app.canvas.clientWidth ? rect.width / app.canvas.clientWidth : 1
        return {
          x: rect.left + b.x * k,
          y: rect.top + b.y * k,
          width: b.width * k,
          height: b.height * k,
        }
      },

      /**
       * Downscaled alpha mask of the canvas, sampled on demand (never per
       * frame). `bounds` is the screen rect the mask maps to; `getBounds()`
       * is the tighter character rect used for bubbles.
       */
      getAlphaMask(force = false) {
        if (state.disposed) return null
        // While the shell hid the window (fullscreen/lock) the mask is not
        // consumed; skip the forced GL render/readback entirely.
        if (state.paused) return state.mask
        const now = performance.now()
        if (!force && state.mask && now - state.maskAt < MASK_INTERVAL_MS) return state.mask
        try {
          // Always render immediately before reading the canvas: WebGL's
          // drawing buffer is not preserved after compositing, so a skipped
          // render can make `drawImage` read a cleared (all-transparent) buffer
          // and break the shell's per-pixel hit test.
          app.render()
          const src = app.canvas
          const w = Math.max(1, Math.round(Math.min(MASK_MAX_WIDTH, src.width)))
          const ratio = w / Math.max(1, src.width)
          const h = Math.max(1, Math.round(src.height * ratio))
          const off = document.createElement('canvas')
          off.width = w
          off.height = h
          const ctx = off.getContext('2d', { willReadFrequently: true })
          if (!ctx) return state.mask
          ctx.drawImage(src, 0, 0, w, h)
          const data = ctx.getImageData(0, 0, w, h).data
          const alpha = new Uint8Array(w * h)
          for (let i = 0; i < alpha.length; i++) alpha[i] = data[i * 4 + 3]
          const rect = src.getBoundingClientRect()
          state.mask = {
            width: w,
            height: h,
            alpha,
            bounds: { x: rect.left, y: rect.top, width: rect.width, height: rect.height },
            at: now,
          }
          state.maskAt = now
        } catch {
          // Software WebGL / tainted canvas: keep the previous mask (or null).
        }
        return state.mask
      },

      /**
       * S5 region at a screen point: one of the 11 `regions.js` zones, or null
       * when the point is transparent / outside the character. The band math
       * uses the tight character rect; the alpha mask only rejects misses.
       * Outfit overrides feed the skirt/tail remapping, so a long skirt really
       * changes which pixels count as `body` vs `skirt`.
       */
      getRegionAt(screenX, screenY) {
        if (state.disposed) return null
        const mask = state.getAlphaMask(false)
        const bounds = state.getBounds() || (mask && mask.bounds) || null
        if (!bounds) return null
        return resolveRegion({ x: screenX, y: screenY }, bounds, {
          mask,
          outfit: state.lastOutfit,
          clothes: outfitParams(state.lastOutfit, state.clothes),
        })
      },

      /** Evidence snapshot: gaze, mouth, eyes, breath + the raw parameters. */
      snapshot() {
        if (state.disposed) return null
        const f = face.snapshot()
        const ids = [
          'ParamEyeBallX', 'ParamEyeBallY', 'AngleX', 'AngleY', 'AngleZ',
          'PositionX', 'PositionY', 'PositionZ', 'LeanInput',
          'ParamMouthOpenY', 'ParamMouthForm', 'ParamEyeLOpen', 'ParamEyeROpen', 'ParamBreath',
          'Movement1', 'Movement2', 'Movement3', 'Param56', 'Param57', 'Param62',
          'Param59', 'Param60', 'Param61', 'Param36', 'Param39', 'Param40', 'Param41', 'Param42', 'Param43',
          'EyeSmile', 'ParamBrowLY', 'ParamBrowRY', 'MouthSmile_L', 'MouthSmile_R', 'CheeckPuff', 'JawOpen',
          'Clothes1', 'Clothes2', 'Clothes3', 'Clothes4', 'Clothes5', 'Param52', 'Param137',
          ...FACE_KEYS,
        ]
        const values = {}
        for (const id of ids) values[id] = param.get(id)
        return {
          gaze: {
            ...f.gaze,
            param: { x: values.ParamEyeBallX, y: values.ParamEyeBallY },
            angle: { x: values.AngleX, y: values.AngleY },
          },
          mouth: values.ParamMouthOpenY,
          eyes: { ...f.eyes, left: values.ParamEyeLOpen, right: values.ParamEyeROpen },
          breath: values.ParamBreath,
          speaking: f.speaking,
          emotion: f.emotion,
          intensity: f.intensity,
          hand: { ...state.hand },
          // S5b interaction state (evidence + debug HUD).
          outfit: state.getOutfit(),
          outfitOverrides: { ...state.clothes },
          props: [...state.props],
          stroke: state.stroke ? { ...state.stroke } : null,
          motionV3: true,
          performance: {
            ...state.v3.engine.snapshot(),
            context: state.v3.context,
            mood: state.v3.mood,
            engineMood: state.v3.engineMood || null,
            lastEvents: state.v3.lastEvents.slice(-10),
          },
          params: values,
        }
      },

      /** P0: read-only rates since the previous call (1 s window). */
      getPerf() {
        if (state.disposed) return null
        const now = performance.now()
        const dt = Math.max(0.001, (now - perfLast.at) / 1000)
        const result = {
          updatesPerSec: +((perfUpdates - perfLast.updates) / dt).toFixed(1),
          rendersPerSec: +((perfRenders - perfLast.renders) / dt).toFixed(1),
          updateMsPerSec: +((perfUpdateMs - perfLast.ms) / dt).toFixed(1),
          fps: state.paused ? 0 : +(state.getFPS() || 0).toFixed(1),
          cap: app.ticker.maxFPS,
          paused: state.paused,
        }
        perfLast = { updates: perfUpdates, renders: perfRenders, ms: perfUpdateMs, at: now }
        return result
      },

      /** Stop/start the single ticker (fullscreen/lock/minimize pause). */
      setPaused(paused) {
        if (state.disposed) return false
        state.paused = Boolean(paused)
        try {
          if (paused) app.ticker.stop()
          else app.ticker.start()
        } catch {}
        return state.paused
      },

      /** P1: the only fps knob. 0 = uncapped (PIXI default). */
      setFPS(fps) {
        if (state.disposed) return 0
        const value = Number(fps)
        app.ticker.maxFPS = Number.isFinite(value) && value > 0 ? Math.min(240, value) : 0
        return app.ticker.maxFPS
      },

      getFPS() {
        if (state.disposed) return 0
        try {
          return app.ticker.deltaMS > 0 ? 1000 / app.ticker.deltaMS : 0
        } catch {
          return 0
        }
      },

      destroy() {
        if (state.disposed) return
        state.disposed = true
        window.clearTimeout(state.handTimer)
        window.clearInterval(state.maskTimer)
        observer.disconnect()
        try { app.ticker.remove(tickHandler) } catch {}
        try { app.ticker.stop() } catch {}
        if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', visibilityHandler)
        try { model.destroy?.() } catch {}
        try { app.destroy?.({ removeView: true }, { children: true }) } catch {}
      },
    }

    // P1: the PIXI ticker is the only clock. This callback runs before the
    // model's autoUpdate listener (priority 50), writes the v3 parameters, and
    // the model below updates motions/physics/core + renders exactly once.
    const tickHandler = () => {
      if (state.disposed) return
      const dt = Math.max(0, Math.min(100, Number(app.ticker.deltaMS) || 0))
      state.tickV3(dt)
      perfRenders += 1
    }
    app.ticker.add(tickHandler, null, 50)
    const pauseOnHidden = options.pauseOnHidden !== false
    const visibilityHandler = () => {
      if (typeof document === 'undefined') return
      if (document.hidden) {
        if (pauseOnHidden) app.ticker.stop()
      } else if (!state.paused) {
        // A visibilitychange must never override an explicit shell pause
        // (fullscreen / lock screen).
        app.ticker.start()
      }
    }
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', visibilityHandler)
      if (document.hidden && pauseOnHidden) app.ticker.stop()
    }

    if (typeof onAlphaMask === 'function') {
      const sample = () => {
        if (state.disposed || state.paused || (typeof document !== 'undefined' && document.hidden)) return
        const mask = state.getAlphaMask(true)
        if (mask) onAlphaMask(mask)
      }
      state.maskTimer = window.setInterval(sample, MASK_INTERVAL_MS)
      sample()
    }

    onReady?.(state)
    return state
  } catch (error) {
    onError?.(error)
    throw error
  }
}
