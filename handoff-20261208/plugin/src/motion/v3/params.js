/**
 * Parameter contract for the v3 performance engine.
 *
 * The rig has 509 parameters. 292 of them are physics *outputs*: writing them
 * is silently overwritten by the physics pass (and on some frames causes a
 * one-frame pop), so the engine treats them as read-only. The generated
 * `physics-outputs.js` is the real list from physics3.json, not a guess.
 *
 * `NEUTRAL` is the "rest performance" every frame starts from. It intentionally
 * mirrors the lab's P1 outfit + open eyes + mid breath; the engine writes the
 * whole map every frame, which makes the renderer deterministic without the
 * expensive "reset 509 params then apply" dance.
 */
import { PHYSICS_OUTPUT_SET } from './physics-outputs.js'
import { PARAM_RANGES, clampParam } from './param-ranges.js'

/** Channels the pose player animates (body-only; face is the expression layer). */
export const BODY_CHANNELS = Object.freeze([
  'AngleX', 'AngleY', 'AngleZ',
  'PositionX', 'PositionY', 'PositionZ',
  'LeanInput',
])

/** Continuous face atoms the expression layer may sum (see FACE-RIG.md §3.1). */
export const FACE_ATOM_CHANNELS = Object.freeze([
  'EyeSmile',
  'ParamBrowLY', 'ParamBrowRY', 'BrowInnerUp',
  'ParamMouthForm', 'MouthSmile_L', 'MouthSmile_R',
  'CheeckPuff', 'JawOpen',
])

/** 0/1 switches: combined with max(), never summed. */
export const SWITCH_CHANNELS = Object.freeze([
  'key1', 'key2', 'key3', 'key4', 'key5', 'key6', 'key7',
  'key8', 'key9', 'key10', 'key11', 'key12', 'key13',
  'Movement1', 'Movement2', 'Movement3',
  'Clothes1', 'Clothes2', 'Clothes3', 'Clothes4', 'Clothes5',
  'Param56', 'Param57',
])

/** Hand/arm direct parameters (values taken from the shipped HandSwitch
 *  motions' last frames — see plugin/src/renderer.js HAND_HOLD_PARAMS). */
export const HAND_CHANNELS = Object.freeze([
  'Param36', 'Param39', 'Param40', 'Param41', 'Param42', 'Param43',
  'Param59', 'Param60', 'Param61', 'Param62',
])

/** Eye-ball / eyelid channels: gaze + blink own these. */
export const GAZE_CHANNELS = Object.freeze(['ParamEyeBallX', 'ParamEyeBallY'])
export const EYELID_CHANNELS = Object.freeze(['ParamEyeLOpen', 'ParamEyeROpen'])

/**
 * Rest state. Keep this in sync with lab DEFAULT / PERFORMANCE-SPEC §2:
 * P1 outfit, eyes open, breath mid, no arm gesture.
 * `Param56=1 / Param57=0` reproduces the "default hand" end frame of the
 * shipped HandSwitch motions (without Idle playing these stay put).
 */
export const NEUTRAL = Object.freeze({
  AngleX: 0, AngleY: 0, AngleZ: 0,
  PositionX: 0, PositionY: 0, PositionZ: 0,
  LeanInput: 0,
  ParamBreath: 0.5,
  ParamEyeBallX: 0, ParamEyeBallY: 0,
  ParamEyeLOpen: 1, ParamEyeROpen: 1,
  ParamMouthOpenY: 0, ParamMouthForm: 0,
  MouthSmile_L: 0, MouthSmile_R: 0,
  JawOpen: 0, CheeckPuff: 0, EyeSmile: 0,
  ParamBrowLY: 0, ParamBrowRY: 0, BrowInnerUp: 0,
  key1: 0, key2: 0, key3: 0, key4: 0, key5: 0, key6: 0, key7: 0,
  key8: 0, key9: 0, key10: 0, key11: 0, key12: 0, key13: 0,
  Movement1: 0, Movement2: 0, Movement3: 0,
  Clothes1: 1, Clothes2: 0, Clothes3: 0, Clothes4: 0, Clothes5: 1,
  Param56: 1, Param57: 0,
  Param36: 0, Param39: 0, Param40: 0, Param41: 0, Param42: 0, Param43: 0,
  Param59: 0, Param60: 0, Param61: 0, Param62: 0,
})

/** True when a parameter is recomputed by the physics pass every frame. */
export function isPhysicsOutput(id) {
  return PHYSICS_OUTPUT_SET.has(id)
}

/** True when a parameter exists in the moc3 (509 known ids). */
export function isKnownParam(id) {
  return Object.prototype.hasOwnProperty.call(PARAM_RANGES, id)
}

/**
 * Clamp to the model's declared min/max. Values outside are a common source of
 * "the mesh exploded" bugs, so claiming is deterministic rather than trusting
 * the caller.
 */
export function clampMap(map = {}) {
  const out = {}
  for (const [id, value] of Object.entries(map)) {
    const n = Number(value)
    if (!Number.isFinite(n)) continue
    out[id] = clampParam(id, n)
  }
  return out
}

/**
 * Split a composed map into writable values + rejected physics-output writes.
 * The composer calls this once per frame; tests assert `rejected` stays empty
 * even when a pose recipe (or a hand-written debug cue) tries to move the head
 * through `ParamAngleX`.
 */
export function partitionWritable(map = {}) {
  const params = {}
  const rejected = []
  for (const [id, value] of Object.entries(map)) {
    if (isPhysicsOutput(id)) { rejected.push(id); continue }
    const n = Number(value)
    if (!Number.isFinite(n)) continue
    params[id] = clampParam(id, n)
  }
  return { params, rejected }
}

/** Convenience for tests/debug: the full physics output list, sorted. */
export { PHYSICS_OUTPUT_SET }
