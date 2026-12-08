/**
 * Hand lane: posed hand gestures driven through free parameters, no motions.
 *
 * The rig's arms are physics outputs (LArm/…) so the only way to hold a gesture
 * without a motion is to write the free arm parameters directly. The static
 * hold maps below are the *last-frame* values of the shipped HandSwitch
 * motions (independently re-verified by the Lead at 480x720):
 *
 *   chest  Movement2=1, Param62=.034 Param59=.476 Param60=.88 Param61=.2
 *   point  Movement3=1, Param40=1 Param39=.322 Param41=.702 Param43=.066
 *   grass  Movement1=1, Param36=.04 Param39=.2 Param41=-.732
 *
 * On top of the base map we animate free-parameter offsets as keyframes:
 *   wave   chest + Param62/Param61 swinging ±.3/±.6 (hand by the face)
 *   chin   chest + {Param62:.5, Param59:.3, Param60:.2, Param61:.9}, plus a
 *          small AngleZ=6 head lean (returned as `offsets`, applied additively
 *          by the composer so it never overwrites a big pose tilt).
 *
 * Transitions are per-channel underdamped springs (200–350 ms), matching the
 * body pose player: an arm should arrive with the same elastic weight as the
 * head, not dissolve in.
 *
 * `Param56=1 / Param57=0` stays pinned the whole time: Idle's reused light
 * curves would otherwise drop the raised arm behind the body.
 */

export const HAND_HOLD_PARAMS = Object.freeze({
  chest: { Movement2: 1, Param56: 1, Param57: 0, Param62: 0.034, Param59: 0.476, Param60: 0.88, Param61: 0.2 },
  point: {
    Movement3: 1, Param56: 1, Param57: 0,
    Param40: 1, Param36: 0, Param39: 0.322, Param41: 0.702, Param42: 0, Param43: 0.066,
  },
  grass: {
    Movement1: 1, Param56: 1, Param57: 0,
    Param36: 0.04, Param39: 0.2, Param41: -0.732, Param42: 0, Param43: 0,
  },
})

export const HAND_NEUTRAL_PARAMS = Object.freeze({
  Movement1: 0, Movement2: 0, Movement3: 0,
  Param36: 0, Param39: 0, Param40: 0, Param41: 0, Param42: 0, Param43: 0,
  Param56: 1, Param57: 0, Param59: 0, Param60: 0, Param61: 0, Param62: 0,
})

const HAND_IDS = Object.keys(HAND_NEUTRAL_PARAMS)
const DEFAULT_HOLD_MS = 2600

/** Hand raised beside the face (rig-scout's cheek_rest, in-frame version). */
const RAISE_BASE = Object.freeze({
  ...HAND_HOLD_PARAMS.chest,
  Param62: 0.35, Param59: 0.35, Param60: 0.5, Param61: 0.55,
})

/** Keyframed gesture definitions. `base` is the static hold; `motion` adds
 *  time-based offsets while engaged; `offsets` are additive body channels. */
export const GESTURES = Object.freeze({
  chest: { base: HAND_HOLD_PARAMS.chest, holdMs: 2400, switch: 'Movement2' },
  point: { base: HAND_HOLD_PARAMS.point, holdMs: 2400, switch: 'Movement3' },
  grass: { base: HAND_HOLD_PARAMS.grass, holdMs: 2400, switch: 'Movement1' },
  // rig-scout measured wave: Param62 (L大臂z) is the dominant channel
  // (RMSE 7.5 %), Param61 only trims (0.39 %). Swing -0.3↔+0.45, 2.5 cycles,
  // and let the head sway a little with the arm.
  wave: {
    base: HAND_HOLD_PARAMS.chest,
    holdMs: 2400,
    switch: 'Movement2',
    motion: {
      periodMs: 440,
      cycles: 2.5,
      channels: {
        Param62: { center: 0.075, amp: 0.375 },
        Param61: { amp: 0.03 },
      },
      offsets: { AngleZ: 2.2, AngleX: 1.1 },
    },
  },
  // cheek: Param61=0.9 pushed the hand out of the 480x720 frame; rig-scout's
  // recommendation is 0.5–0.6 here with Param62 0.3–0.4.
  // cheek: rig-scout's validated cheek_rest recipe (hand raised by the face).
  // Param61=0.9 was out of frame, and Param60=0.2 left the forearm extended
  // sideways — Param60=0.5 is what bends it up to the cheek.
  chin: {
    base: {
      ...HAND_HOLD_PARAMS.chest,
      Param62: 0.35, Param59: 0.35, Param60: 0.5, Param61: 0.55,
    },
    holdMs: 2600,
    switch: 'Movement2',
    offsets: { AngleZ: 6, AngleX: 4 },
  },
  raise: {
    base: RAISE_BASE,
    holdMs: 2400,
    switch: 'Movement2',
  },
  // Daily-interaction set -------------------------------------------------
  // Hand raised beside the face and waving: the video's 31s / 60s gesture.
  // Param62 (upper arm) carries the swing; Param61 only trims the wrist.
  wave_hi: {
    base: RAISE_BASE,
    holdMs: 2600,
    switch: 'Movement2',
    motion: {
      periodMs: 420,
      cycles: 2.5,
      channels: {
        Param62: { center: 0.35, amp: 0.22 },
        Param61: { amp: 0.04 },
      },
      offsets: { AngleZ: 3, AngleX: 1.2 },
    },
  },
  // Hands near the face, head down: "别夸我啦".
  shy_cover: {
    base: { ...RAISE_BASE, Param60: 0.55, Param61: 0.6, Param62: 0.3 },
    holdMs: 1800,
    switch: 'Movement2',
    offsets: { AngleX: 3, AngleZ: 5 },
  },
  // Chest out, chin up: "本鱼当然厉害".
  proud: {
    base: HAND_HOLD_PARAMS.chest,
    holdMs: 2200,
    switch: 'Movement2',
    offsets: { AngleX: -5, AngleZ: -2 },
  },
  // Arm up + head back: a small stretch.
  stretch: {
    base: { ...RAISE_BASE, Param62: 0.5, Param61: 0.45 },
    holdMs: 1700,
    switch: 'Movement2',
    offsets: { AngleX: -6, AngleZ: 2 },
  },
  // Grass prop held in the hand, gently swayed: the video's 33s "猫尾草".
  grass_sway: {
    base: HAND_HOLD_PARAMS.grass,
    holdMs: 2800,
    switch: 'Movement1',
    motion: {
      periodMs: 520,
      cycles: 2,
      channels: {
        Param62: { center: 0.05, amp: 0.08 },
        Param61: { amp: 0.02 },
      },
      offsets: { AngleZ: 1.5 },
    },
  },
  // Head-only "no": three quick lateral shakes, no arm change.
  shake: {
    base: { ...HAND_NEUTRAL_PARAMS },
    holdMs: 900,
    motion: {
      periodMs: 150,
      cycles: 3,
      channels: { AngleX: { center: 0, amp: 3.2 } },
    },
  },
})

const ATTACK_MS = 280
const RELEASE_MS = 340
const ZETA = 0.5

function springConfig(ms) {
  const omega = 4 / (ZETA * (ms / 1000))
  return { stiffness: omega * omega, damping: 2 * ZETA * omega, mass: 1 }
}
const ATTACK_SPRING = springConfig(ATTACK_MS)
const RELEASE_SPRING = springConfig(RELEASE_MS)

function clamp(v, lo, hi) { return Math.min(hi, Math.max(lo, v)) }

/** Advance one spring by dt (sub-stepped for stable long frames). */
function step(x, v, target, cfg, dt) {
  const h = Math.min(dt, 50) / 1000
  const steps = Math.max(1, Math.ceil(h / (1 / 120)))
  const sub = h / steps
  let pos = x
  let vel = v
  for (let i = 0; i < steps; i += 1) {
    const accel = (cfg.stiffness * (target - pos) - cfg.damping * vel) / cfg.mass
    vel += accel * sub
    pos += vel * sub
  }
  return [pos, vel]
}

export function createHandController(options = {}) {
  const gestures = { ...GESTURES, ...(options.gestures || {}) }
  let elapsed = 0
  let target = 'none'
  let active = 'none'
  let holdUntil = 0
  let motionStart = -1
  /** engage 0..1 drives additive body offsets and the wave envelope. */
  let engage = 0
  const springs = new Map(HAND_IDS.map(id => [id, { x: HAND_NEUTRAL_PARAMS[id] ?? 0, v: 0 }]))
  const events = []

  function desiredFor(name, tNow) {
    const def = gestures[name]
    const out = {}
    for (const id of HAND_IDS) out[id] = HAND_NEUTRAL_PARAMS[id] ?? 0
    if (!def) return out
    for (const [id, value] of Object.entries(def.base || {})) out[id] = value
    if (def.motion && motionStart >= 0) {
      const age = tNow - motionStart - ATTACK_MS
      if (age > 0) {
        const env = clamp(age / 140, 0, 1)
        const total = def.motion.periodMs * def.motion.cycles
        if (age <= total) {
          const phase = (age / def.motion.periodMs) * Math.PI * 2
          const wave = Math.sin(phase) * env
          for (const [id, spec] of Object.entries(def.motion.channels)) {
            if (spec && typeof spec === 'object') {
              // Absolute keyframe channel: oscillate around `center`.
              out[id] = (spec.center ?? 0) + wave * (spec.amp ?? 0)
            } else {
              out[id] = (out[id] ?? 0) + wave * spec
            }
          }
        }
      }
    }
    return out
  }

  return {
    get active() { return active },
    get target() { return target },
    get engage() { return engage },
    get holdRemainingMs() { return target === 'none' ? 0 : Math.max(0, holdUntil - elapsed) },
    available() { return Object.keys(gestures) },

    play(name, { holdMs } = {}) {
      if (name !== 'none' && !gestures[name]) return false
      if (name === 'none') {
        if (target !== 'none') {
          target = 'none'
          holdUntil = 0
          events.push({ type: 'gesture-release', name: active, t: elapsed })
        }
        return true
      }
      if (target === name) {
        holdUntil = Math.max(holdUntil, elapsed + (holdMs || gestures[name].holdMs || DEFAULT_HOLD_MS))
        return false
      }
      target = name
      active = name
      holdUntil = elapsed + (holdMs || gestures[name].holdMs || DEFAULT_HOLD_MS)
      motionStart = elapsed
      events.push({ type: 'gesture-start', name, holdMs: holdUntil - elapsed, t: elapsed })
      return true
    },

    tick(dtMs) {
      const dt = Math.max(0, Number(dtMs) || 0)
      elapsed += dt
      if (target !== 'none' && elapsed >= holdUntil) {
        events.push({ type: 'gesture-end', name: active, t: elapsed })
        target = 'none'
      }
      const cfg = target === 'none' ? RELEASE_SPRING : ATTACK_SPRING
      // Body offsets follow the hand's engage envelope (attack/release), so a
      // chin gesture's head lean fades with the hand instead of popping.
      const engageRate = dt / (target === 'none' ? RELEASE_MS : ATTACK_MS)
      engage = clamp(engage + (target === 'none' ? -engageRate : engageRate), 0, 1)

      const desired = desiredFor(target === 'none' ? 'none' : target, elapsed)
      const params = {}
      for (const id of HAND_IDS) {
        const s = springs.get(id)
        const [x, v] = step(s.x, s.v, desired[id], cfg, dt)
        s.x = x
        s.v = v
        // Hand parameters are small ranges; 1e-3 is visually exact.
        if (Math.abs(x - desired[id]) < 5e-4 && Math.abs(v) < 5e-4) { s.x = desired[id]; s.v = 0 }
        params[id] = s.x
      }
      // Movement1/2/3 are art switches. Springing both sides of a gesture
      // change would briefly show two hands at 50 % weight, so the target
      // switch is asserted binary and the other two are pinned to 0. The arm
      // parameters still spring in/out, which is what reads as motion.
      const activeSwitch = target === 'none'
        ? (engage > 0.02 ? (gestures[active]?.switch || null) : null)
        : (gestures[target].switch || null)
      for (const id of ['Movement1', 'Movement2', 'Movement3']) {
        params[id] = id === activeSwitch ? 1 : 0
      }
      params.Param56 = 1
      params.Param57 = 0

      const offsets = {}
      const def = target === 'none' ? null : gestures[target]
      if (def?.offsets) {
        for (const [id, value] of Object.entries(def.offsets)) offsets[id] = value * engage
      }
      // Motion offsets (head sway with a wave) share the arm's clock.
      if (def?.motion?.offsets && motionStart >= 0) {
        const age = elapsed - motionStart - ATTACK_MS
        const total = def.motion.periodMs * def.motion.cycles
        if (age > 0 && age <= total) {
          const wave = Math.sin((age / def.motion.periodMs) * Math.PI * 2) * clamp(age / 140, 0, 1)
          for (const [id, amp] of Object.entries(def.motion.offsets)) {
            offsets[id] = (offsets[id] || 0) + wave * amp * engage
          }
        }
      }
      // Release settles when everything is back at neutral.
      let settled = true
      for (const id of HAND_IDS) if (Math.abs(springs.get(id).x - (HAND_NEUTRAL_PARAMS[id] ?? 0)) > 1e-3) { settled = false; break }
      if (target === 'none' && settled && engage <= 0.001 && active !== 'none') {
        active = 'none'
        events.push({ type: 'gesture-done', name: 'none', t: elapsed })
      }
      const out = events.slice()
      events.length = 0
      return { params, offsets, active: target === 'none' && settled ? 'none' : active, target, engage, events: out }
    },

    snapshot() {
      return {
        active, target, engage,
        holdRemainingMs: this.holdRemainingMs,
        available: Object.keys(gestures),
      }
    },
  }
}
