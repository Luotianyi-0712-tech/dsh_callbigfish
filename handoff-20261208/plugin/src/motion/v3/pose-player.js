/**
 * Pose player: elastic, anticipation-first transitions between two poses.
 *
 * Why a spring per channel instead of a linear crossfade: a crossfade makes
 * every pose change feel like a dissolve. The reference clip's transitions are
 * *accelerated* — a tiny wind-up, a fast travel, one visible bounce, then hold.
 * That is exactly an underdamped spring driven by a target that first steps
 * backwards for 80 ms (anticipation) and then jumps to the new pose.
 *
 * Layer budget: at most two poses are blended at any moment (`from` + `to`).
 * A third `play()` re-bases the transition on the current output instead of
 * stacking, so gestures/cues can interrupt without accumulating offsets.
 */
import { stepSpring, springForTransition } from './spring.js'
import { NEUTRAL, BODY_CHANNELS } from './params.js'

const EPS = 1e-6

function clamp(value, lo, hi) { return Math.min(hi, Math.max(lo, value)) }
function lerp(a, b, t) { return a + (b - a) * t }

/** Full target map for a pose: pose channels over the rest state. */
function targetMap(pose, channels) {
  const map = {}
  for (const id of channels) map[id] = NEUTRAL[id] ?? 0
  if (pose && pose.channels) {
    for (const [id, value] of Object.entries(pose.channels)) map[id] = value
  }
  return map
}

export function createPosePlayer(options = {}) {
  const initialPose = options.initialPose || null
  const defaultDuration = clamp(Number(options.durationMs) || 360, 200, 500)
  const anticipationRatio = clamp(Number(options.anticipationRatio) || 0.18, 0.1, 0.2)

  // Every channel any pose can touch is tracked; BODY_CHANNELS always are, so
  // a pose that omits a body axis still returns it to rest.
  const channelSet = new Set(BODY_CHANNELS)
  for (const pose of options.poses || []) {
    for (const id of Object.keys(pose.channels || {})) channelSet.add(id)
  }
  if (initialPose) for (const id of Object.keys(initialPose.channels || {})) channelSet.add(id)
  const channels = [...channelSet]

  const springs = new Map()
  const initialTargets = targetMap(initialPose, channels)
  for (const id of channels) springs.set(id, { x: initialTargets[id], v: 0 })

  let elapsed = 0
  /** Pose currently being departed from (the "from" layer). */
  let fromPose = initialPose
  let currentTargets = initialTargets
  let transition = null
  let lastReport = null
  let finishedCount = 0
  const events = []

  function snapshotValues() {
    const out = {}
    for (const [id, s] of springs) out[id] = s.x
    return out
  }

  function begin(pose, durationMs) {
    const fromTargets = currentTargets
    const toTargets = targetMap(pose, channels)
    const duration = clamp(Number(durationMs) || pose?.duration || defaultDuration, 200, 500)
    const anticipation = clamp(Number(pose?.anticipation) || 80, 0, 120)
    const { stiffness, damping } = springForTransition(duration)
    // Re-base the "from" layer on what is actually on screen: if this call
    // interrupts a transition, the new one starts where the body is, not where
    // the previous target wanted it to be.
    const actual = snapshotValues()
    const fromMap = {}
    for (const id of channels) {
      const prev = fromTargets[id] ?? actual[id] ?? 0
      // Only the *target* continuity matters; the spring itself keeps velocity.
      fromMap[id] = prev
    }
    transition = {
      fromName: fromPose?.name || 'rest',
      toName: pose?.name || 'rest',
      fromMap,
      toMap: toTargets,
      duration,
      anticipation,
      stiffness,
      damping,
      startedAt: elapsed,
      overshoot: {},
      anticipationDip: {},
      maxOvershootRatio: 0,
    }
    currentTargets = toTargets
    fromPose = pose
    events.push({ type: 'pose-start', name: transition.toName, durationMs: duration, t: elapsed })
  }

  function channelsForPose() {
    return channels
  }

  return {
    get poseName() { return fromPose?.name || 'rest' },
    get transitioning() { return Boolean(transition) },
    get layers() {
      if (!transition) return fromPose ? [{ name: fromPose.name, weight: 1 }] : []
      const t = (elapsed - transition.startedAt) / transition.duration
      return [
        { name: transition.fromName, weight: clamp(1 - t, 0, 1) },
        { name: transition.toName, weight: clamp(t, 0, 1) },
      ]
    },
    get values() { return snapshotValues() },
    /** Last transition report — tests use this, the UI ignores it. */
    get lastTransition() {
      return lastReport ? {
        from: lastReport.fromName,
        to: lastReport.toName,
        duration: lastReport.duration,
        maxOvershootRatio: lastReport.maxOvershootRatio,
        anticipationDip: { ...lastReport.anticipationDip },
        overshoot: { ...lastReport.overshoot },
      } : null
    },

    /** Play a new pose. Re-uses the current output as the new "from" layer. */
    play(pose, { durationMs } = {}) {
      if (!pose) return false
      if (transition && transition.toName === pose.name && !durationMs) return false
      if (!transition && fromPose?.name === pose.name && !durationMs) return false
      begin(pose, durationMs)
      return true
    },

    /** Jump with no transition (initial state / hard reset). */
    reset(pose = null) {
      const targets = targetMap(pose, channels)
      for (const [id, s] of springs) { s.x = targets[id]; s.v = 0 }
      currentTargets = targets
      fromPose = pose
      transition = null
    },

    tick(dtMs) {
      const dt = clamp(Number(dtMs) || 0, 0, 50) / 1000
      elapsed += Number(dtMs) || 0
      let settledNow = false

      if (transition) {
        const t = elapsed - transition.startedAt
        const anti = transition.anticipation
        const dur = transition.duration
        for (const id of channels) {
          const s = springs.get(id)
          const from = transition.fromMap[id]
          const to = transition.toMap[id]
          const dist = to - from
          let target
          if (t < anti && anti > 0) {
            // Wind-up: aim ~18 % the *wrong* way over 80 ms (the spring blends it
            // down to a visible ~7-10 % dip — that is the point of anticipation).
            target = from - dist * anticipationRatio * (t / anti)
          } else {
            target = to
          }
          const vel = { value: s.v }
          const next = stepSpring(s.x, target, vel, { stiffness: transition.stiffness, damping: transition.damping, dt })
          s.x = next
          s.v = vel.value
          if (Math.abs(dist) > EPS) {
            const over = (next - to) / dist // >0 = past the target
            if (over > (transition.overshoot[id] ?? -Infinity)) {
              transition.overshoot[id] = over
              if (over > transition.maxOvershootRatio) transition.maxOvershootRatio = over
            }
            const dip = (next - from) / dist // <0 = anticipation dip
            if (t <= anti + 1 && dip < (transition.anticipationDip[id] ?? Infinity)) {
              transition.anticipationDip[id] = dip
            }
          }
          if (!Number.isFinite(s.x)) { s.x = to; s.v = 0 }
        }
        // Settle: once near the target and slow enough, snap and be done.
        let maxErr = 0
        let maxVel = 0
        for (const id of channels) {
          const s = springs.get(id)
          const to = transition.toMap[id]
          maxErr = Math.max(maxErr, Math.abs(s.x - to))
          maxVel = Math.max(maxVel, Math.abs(s.v))
        }
        const scale = Math.max(1, ...Object.values(transition.toMap).map(v => Math.abs(v)))
        const near = maxErr <= 0.01 * scale + 1e-4
        const slow = maxVel <= 0.12
        if ((t >= dur && near && slow) || t >= dur + 80) {
          for (const id of channels) {
            const s = springs.get(id)
            s.x = transition.toMap[id]
            s.v = 0
          }
          events.push({ type: 'pose-end', name: transition.toName, t: elapsed })
          lastReport = { ...transition }
          transition = null
          finishedCount += 1
          settledNow = true
        }
      }

      const values = snapshotValues()
      const out = events.slice()
      events.length = 0
      return {
        values,
        pose: fromPose?.name || 'rest',
        transitioning: Boolean(transition),
        settled: Boolean(settledNow),
        blend: transition
          ? clamp((elapsed - transition.startedAt) / transition.duration, 0, 1)
          : 1,
        events: out,
      }
    },

    snapshot() {
      return {
        pose: fromPose?.name || 'rest',
        transitioning: Boolean(transition),
        duration: transition?.duration ?? 0,
        elapsed: transition ? elapsed - transition.startedAt : 0,
        layers: this.layers,
        values: snapshotValues(),
        transitions: finishedCount,
        lastTransition: this.lastTransition,
      }
    },
  }
}
