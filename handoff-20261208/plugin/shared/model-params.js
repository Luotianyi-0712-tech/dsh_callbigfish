/**
 * Shared model parameter map for the 大肥鱼 rig.
 *
 * Hard rule: `ParamAngleX/Y/Z` and `ParamBodyAngleX/Y/Z` are PHYSICS OUTPUTS
 * (292 outputs in `大肥鱼.physics3.json`, weights 100). Writing them is
 * silently overwritten by the physics pass or rejected by `assertWritable`.
 * Only the controller inputs below may be written.
 */

export const MODEL_PARAMS = Object.freeze({
  head: Object.freeze({ x: 'AngleX', y: 'AngleY', z: 'AngleZ' }),
  position: Object.freeze({ x: 'PositionX', y: 'PositionY', z: 'PositionZ' }),
  lean: 'LeanInput',
  breath: 'ParamBreath',
  eye: Object.freeze({
    x: 'ParamEyeBallX',
    y: 'ParamEyeBallY',
    lOpen: 'ParamEyeLOpen',
    rOpen: 'ParamEyeROpen',
  }),
  mouth: 'ParamMouthOpenY',
})

/** Known physics outputs (the five that are most often mistaken for inputs). */
export const FORBIDDEN_WRITE_IDS = new Set([
  'ParamAngleX', 'ParamAngleY', 'ParamAngleZ',
  'ParamBodyAngleX', 'ParamBodyAngleY', 'ParamBodyAngleZ',
  'ParamHipAngleZ', 'ParamHipAngleZ2', 'AngleXbs', 'AngleYbs',
])

/** True when the id must never be written by the performance layer. */
export function isForbiddenWrite(id) {
  if (FORBIDDEN_WRITE_IDS.has(id)) return true
  // Defensive: the standard Cubism head/body output spellings.
  return /^ParamAngle[XYZ]$/.test(id) || /^ParamBodyAngle[XYZ]$/.test(id)
}

/** Throw on a forbidden parameter write (development + unit tests). */
export function assertWritable(id) {
  if (isForbiddenWrite(id)) {
    throw new Error(`refusing to write physics output parameter: ${id}`)
  }
  return id
}

/** Strip forbidden keys from a parameter map. */
export function filterWritable(map) {
  const out = {}
  for (const [id, value] of Object.entries(map || {})) {
    if (!isForbiddenWrite(id)) out[id] = value
  }
  return out
}
