/**
 * Performance composer: merges pose + body DSL + expression + gaze + hand +
 * ambient into ONE writable parameter map per frame.
 *
 * Merge order is a deliberate priority list:
 *   1. neutral rest (full map, so stale values cannot leak between frames)
 *   2. pose spring values (body)
 *   3. Body DSL body holds (override the pose's body channels)
 *   4. hand lane (arms override any pose recipe that touched them)
 *   5. expression stack (face overrides pose; a pose never authors a mood)
 *   6. gaze (eyes only)
 *   7. Body DSL face layer (brows/mouth/eye holds; after the expression stack
 *      and gaze so `看左边` keeps the irises while the pointer owns them)
 *   8. eye-open multiplier from the Body DSL, then blink (multiplied)
 *   9. speech mouth + nod + ambient head drift / gaze yaw (additive, degrees)
 *  10. ambient breathing + micro sway (additive, keeps the body alive)
 *
 * Then every key is checked against the real physics-output list and clamped to
 * the moc3 min/max. A pose recipe (or a future LLM cue) cannot move the head by
 * writing ParamAngleX: it is rejected here and reported in `stats.rejected`.
 * The same guard covers `ambientHead`: ambient.js and gaze.js are merged into
 * `AngleX/Y/Z` here, before the slew limiter and the blacklist, so neither can
 * bypass either safety net.
 */
import { NEUTRAL, partitionWritable } from './params.js'

function clamp(v, lo, hi) { return Math.min(hi, Math.max(lo, v)) }

/**
 * Per-tick slew limits (units at 60 Hz). They exist because the pose player
 * settles by snapping to the target; without a limiter that snap can move the
 * head 10–20 units in one frame (~900 units/s), which reads as a pop. Scaling
 * by dt keeps low-FPS frames from slowing the motion down.
 */
const RATE_LIMITS = {
  AngleX: 3, AngleY: 3, AngleZ: 3,
  PositionX: 0.8, PositionY: 0.8, PositionZ: 0.8,
  LeanInput: 1.5, ShoulderX: 2, ShoulderYy: 2,
}

export function createComposer(options = {}) {
  const ambient = options.ambient !== false
  let rejectedTotal = 0
  const rejectedIds = new Set()
  let lastRejected = []
  let prev = null

  /**
   * @param {object} input
   * @param {object} input.pose      spring values from pose-player
   * @param {object} [input.body]    body-DSL body holds (Angle / Position / Lean)
   * @param {object} [input.bodyFace] body-DSL face holds (brows/mouth/eye/keys)
   * @param {number} [input.bodyEyeOpen] multiplicative eyelid value (0..1.5)
   * @param {{x:number,y:number,roll:number,squash:number}} [input.view]
   *   camera transform from the Body DSL — clamped here, applied by the renderer
   * @param {object} input.expression params from expression-layer
   * @param {{x:number,y:number}} [input.gaze]
   * @param {number} [input.blink]  0..1 multiplier for eyelid open
   * @param {object} [input.hand]   params from hand-controller
   * @param {number} [input.nodY]   degrees, + = head down
   * @param {number} [input.nodX]
   * @param {number} [input.mouthOpen] 0..1 speech envelope
   * @param {{x:number,y:number,z:number}} [input.ambientHead] additive head
   *   input (degrees): DeepFish Drift() + the gaze layer's head follow. Applied
   *   after every authored layer, then the slew limit + physics blacklist run.
   * @param {number} [input.breath] 0..1 (default 0.5)
   * @param {{x:number,y:number,z:number,py:number}} [input.sway] ambient offsets
   */
  function compose(input = {}) {
    const out = { ...NEUTRAL }
    const pose = input.pose || {}
    for (const [id, value] of Object.entries(pose)) out[id] = value
    // Gesture-body offsets (e.g. the chin gesture's 6° head lean) are additive
    // so they colour a pose instead of replacing it.
    if (input.poseOffsets) {
      for (const [id, value] of Object.entries(input.poseOffsets)) {
        if (Number.isFinite(value)) out[id] = (out[id] ?? 0) + value
      }
    }
    // Body holds sit above the pose's body channels and below the expression
    // stack: a held 歪头 must not be averaged away by a spring in between.
    if (input.body) for (const [id, value] of Object.entries(input.body)) out[id] = value
    if (input.hand) for (const [id, value] of Object.entries(input.hand)) out[id] = value
    if (input.expression) for (const [id, value] of Object.entries(input.expression)) out[id] = value

    const gaze = input.gaze
    if (gaze) {
      out.ParamEyeBallX = clamp(Number(gaze.x) || 0, -1, 1)
      out.ParamEyeBallY = clamp(Number(gaze.y) || 0, -1, 1)
    }

    // The Body DSL's face layer is authored after the expression stack and the
    // gaze because DeepFish applies holds after the VTS mapping: `看左边`
    // (`ParamEyeBallX` hold) owns the irises even while ambient saccades run.
    if (input.bodyFace) for (const [id, value] of Object.entries(input.bodyFace)) out[id] = value

    // EyeOpen from the Body DSL is a multiplier (`闭眼` 0, `睁大` 1.35); blink
    // multiplies on top so a wink and an authored half-lid still compose.
    const bodyEyeOpen = Number.isFinite(input.bodyEyeOpen) ? clamp(input.bodyEyeOpen, 0, 1.5) : 1
    out.ParamEyeLOpen = clamp((out.ParamEyeLOpen ?? 1) * bodyEyeOpen, 0, 1.5)
    out.ParamEyeROpen = clamp((out.ParamEyeROpen ?? 1) * bodyEyeOpen, 0, 1.5)
    const blink = Number.isFinite(input.blink) ? clamp(input.blink, 0, 1) : 1
    out.ParamEyeLOpen = clamp((out.ParamEyeLOpen ?? 1) * blink, 0, 1.5)
    out.ParamEyeROpen = clamp((out.ParamEyeROpen ?? 1) * blink, 0, 1.5)

    if (Number.isFinite(input.nodY)) out.AngleY += input.nodY
    if (Number.isFinite(input.nodX)) out.AngleX += input.nodX

    // Ambient head (Drift + gaze follow) is pure addition: it colours whatever
    // pose / expression is in force instead of replacing it. Merging it before
    // the slew limiter and partitionWritable() means a future caller cannot use
    // this channel to teleport the head or to write a physics output.
    const ambientHead = input.ambientHead
    if (ambientHead && typeof ambientHead === 'object') {
      if (Number.isFinite(ambientHead.x)) out.AngleX = (Number(out.AngleX) || 0) + ambientHead.x
      if (Number.isFinite(ambientHead.y)) out.AngleY = (Number(out.AngleY) || 0) + ambientHead.y
      if (Number.isFinite(ambientHead.z)) out.AngleZ = (Number(out.AngleZ) || 0) + ambientHead.z
    }

    if (ambient) {
      const sway = input.sway
      if (sway) {
        out.AngleX += sway.x || 0
        out.AngleY += sway.y || 0
        out.AngleZ += sway.z || 0
        out.PositionY += sway.py || 0
      }
      out.ParamBreath = clamp(input.breath ?? 0.5, 0, 1)
    }

    const mouth = Number(input.mouthOpen)
    if (Number.isFinite(mouth) && mouth > 0) {
      out.ParamMouthOpenY = clamp(Math.max(out.ParamMouthOpenY ?? 0, mouth), 0, 1)
      out.JawOpen = clamp(Math.max(out.JawOpen ?? 0, mouth * 0.55), 0, 1)
    } else {
      // Idle mouth: a few millimetres of lip movement while not speaking keeps
      // the face from freezing between beats. Small on purpose — it must not
      // read as "talking to herself".
      const idle = Number(input.idleMouth)
      if (Number.isFinite(idle) && idle > 0) {
        out.ParamMouthOpenY = clamp(Math.max(out.ParamMouthOpenY ?? 0, idle), 0, 0.12)
        out.ParamMouthForm = clamp((out.ParamMouthForm ?? 0) + (Number(input.idleMouthForm) || 0), -1, 1)
      }
    }

    // Slew limit (see RATE_LIMITS): never let one frame teleport the body.
    if (options.rateLimit !== false && prev && Number.isFinite(input.dtMs)) {
      const dtScale = clamp((Number(input.dtMs) || 16.67) / 16.67, 0.5, 3)
      for (const [id, limit] of Object.entries(options.rateLimit || RATE_LIMITS)) {
        if (!Number.isFinite(out[id]) || !Number.isFinite(prev[id])) continue
        const maxStep = limit * dtScale
        const delta = out[id] - prev[id]
        if (Math.abs(delta) > maxStep) out[id] = prev[id] + Math.sign(delta) * maxStep
      }
    }
    prev = { ...out }

    const { params, rejected } = partitionWritable(out)
    if (rejected.length) {
      rejectedTotal += rejected.length
      for (const id of rejected) rejectedIds.add(id)
      lastRejected = rejected
    }
    // Camera transform: not a parameter, so no range table exists. Clamp to
    // the safe screen-space window so a bad keyframe cannot throw her away.
    const viewIn = input.view && typeof input.view === 'object' ? input.view : {}
    const view = {
      x: clamp(Number(viewIn.x) || 0, -0.12, 0.12),
      y: clamp(Number(viewIn.y) || 0, -0.12, 0.12),
      roll: clamp(Number(viewIn.roll) || 0, -8, 8),
      squash: clamp(Number(viewIn.squash) || 0, -0.12, 0.12),
    }
    return { params, rejected, view }
  }

  return {
    compose,
    get stats() {
      return { rejectedTotal, rejectedIds: [...rejectedIds], lastRejected }
    },
  }
}
