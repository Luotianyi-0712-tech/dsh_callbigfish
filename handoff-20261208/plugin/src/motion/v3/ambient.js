/**
 * Ambient layer — what the body does when nobody is directing it.
 *
 * Port of DeepFish `main/renderer/main.cpp`:
 *   Drift()            306-309   three incommensurate sines, never repeating
 *   head drift         528-530   FaceAngleX/Y/Z = 3.0/2.0/3.5 * Drift(t, …)
 *   saccade            517-527   1.2–4.0 s random eye darts, ±0.12 / ±0.08
 *   saccade easing     523       1 - exp(-dt * 25)
 *   breath             382-387   ParamBreath 0.5 ± 0.5 over a 3.2345 s cycle
 *   sway               615-620   slow lateral sway, roll tied to it (-0.4 * x)
 *
 * Everything returned is **additive**: the composer applies it after the pose,
 * expression, gaze and speech layers, then runs the per-frame slew limit and
 * the physics blacklist. Ambient motion therefore colours an authored pose but
 * can never replace it and can never sneak past either safety net.
 *
 * The layer is deliberately pure JS (no DOM, no time source of its own): the
 * caller owns the clock through `tick(dtMs, ctx)`, which keeps the 10 s trace
 * reproducible from a fixed seed in the Node tests.
 */

const TAU = Math.PI * 2

function clamp(v, lo, hi) { return Math.min(hi, Math.max(lo, v)) }

function num(v, fallback = 0) {
  const n = Number(v)
  return Number.isFinite(n) ? n : fallback
}

/** The author's Drift(): small, never repeating drift, the way a person on camera never holds perfectly still. */
export function drift(t, a, b, c) {
  return (Math.sin(t * a) + 0.6 * Math.sin(t * b + 1.3) + 0.3 * Math.sin(t * c + 2.1)) / 1.9
}

/**
 * Head drift axes from `main.cpp:528-530` — peak degrees + the three frequencies.
 * `y` is 3.0°, not the raw 2.0°: DeepFish writes FaceAngleY 2° and the author's
 * VTS mapping scales FaceAngleY → AngleY by ×1.5 (`-20…20` → `-30…30`), which
 * is the value our composer sees. `x`/`z` are 1:1 (`-30…30` → `-30…30`).
 */
export const DRIFT = Object.freeze({
  x: Object.freeze({ peak: 3.0, freq: Object.freeze([0.37, 0.91, 1.73]) }),
  y: Object.freeze({ peak: 3.0, freq: Object.freeze([0.29, 0.77, 1.41]) }),
  z: Object.freeze({ peak: 3.5, freq: Object.freeze([0.23, 0.63, 1.19]) }),
})

/** `CubismBreath` settings from `main.cpp:384`: offset 0.5, peak 0.5, cycle 3.2345 s. */
export const BREATH = Object.freeze({ offset: 0.5, peak: 0.5, cycle: 3.2345 })

/**
 * Saccade settings from `main.cpp:517-527`. The wait is `1.2 + 2.8 * unit`, the
 * target `(unit - 0.5) * 0.24` / `(unit - 0.5) * 0.16` (±0.12 / ±0.08) and the
 * dart eases at 25 /s. The author's `-0.6` is only the VTS input range for
 * `EyeRightX` (`-0.6 … 0.6` → `ParamEyeBallX +1 … -1`), so in model space the
 * eye offset is the raw saccade value.
 */
export const SACCADE = Object.freeze({
  minMs: 1200,
  maxMs: 4000,
  spanX: 0.24,
  spanY: 0.16,
  rate: 25,
  initialWaitMs: 2000,
})

/** Slow, small sway — 5–9×10⁻² Hz reads as breathing-with-the-body, not a wobble. */
export const SWAY = Object.freeze({ x: 0.35, y: 0.22, z: 0.28, py: 0.12, rollCouple: -0.4 })

/**
 * Per-mode gains. `big` scales head drift + sway (a performance owns the body,
 * so ambient freezes while one runs); `saccade` only damps the eye darts, they
 * stay alive in every state because an absolutely still eye reads as dead.
 */
export const AMBIENT_GAINS = Object.freeze({
  idle: Object.freeze({ big: 1, saccade: 1 }),
  tracking: Object.freeze({ big: 0.5, saccade: 0.55 }),
  speaking: Object.freeze({ big: 0.45, saccade: 0.7 }),
  action: Object.freeze({ big: 0, saccade: 0.3 }),
})

/** Small deterministic PRNG (mulberry32), same as the engine's. */
export function mulberry32(seed) {
  let a = seed >>> 0
  return function rand() {
    a = (a + 0x6D2B79F5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

/**
 * @param {object} [options]
 * @param {number} [options.seed]       deterministic saccade schedule
 * @param {number[]} [options.phase]    four sway phases in radians (engine reuses
 *                                      the four draws it used to spend on the
 *                                      old ambient block)
 * @param {{big?:number,saccade?:number}} [options.gains]
 *        multiplicative scale applied to every mode's gains. The engine passes
 *        `{ big: 0, saccade: 0.25 }` when `reducedMotion` is on: head drift and
 *        sway stop, the eyes keep a quarter of their darts, breathing is never
 *        scaled.
 */
export function createAmbient(options = {}) {
  const seed = Number.isFinite(options.seed) ? Number(options.seed) >>> 0 : 20261127
  const rand = mulberry32(seed)
  const rawScale = options.gains && typeof options.gains === 'object' ? options.gains : null
  const gainScale = rawScale
    ? { big: num(rawScale.big, 1), saccade: num(rawScale.saccade, 1) }
    : null
  const phase = Array.isArray(options.phase) && options.phase.length >= 4
    ? options.phase.map(v => num(v, 0))
    : [0, 1.7, 3.1, 4.3]

  let timeMs = 0
  let saccadeWait = SACCADE.initialWaitMs
  let saccadeTarget = { x: 0, y: 0 }
  let saccade = { x: 0, y: 0 }
  let bigGain = 1
  let saccadeGain = 1
  let saccadeCount = 0
  let saccades = []
  let last = {
    head: { x: 0, y: 0, z: 0 },
    eye: { x: 0, y: 0 },
    breath: BREATH.offset,
    sway: { x: 0, y: 0, z: 0, py: 0 },
  }

  function settle(seconds, rate) {
    // First-order gate, so freezing / resuming never snaps the head.
    return 1 - Math.exp(-Math.max(0, seconds) * rate)
  }

  /**
   * @param {number} dtMs elapsed since the last call
   * @param {{tracking?:boolean,speaking?:boolean,action?:boolean}} [ctx]
   * @returns {{head:{x:number,y:number,z:number}, eye:{x:number,y:number},
   *            breath:number, sway:{x:number,y:number,z:number,py:number}}}
   */
  function tick(dtMs, ctx = {}) {
    const dtMsClamped = clamp(num(dtMs, 0), 0, 1000)
    const dt = dtMsClamped / 1000
    timeMs += dtMsClamped

    const tracking = Boolean(ctx.tracking)
    const speaking = Boolean(ctx.speaking)
    const action = Boolean(ctx.action)
    // Priority: an action owns the body; tracking comes second; speaking third.
    const base = action ? AMBIENT_GAINS.action
      : tracking ? AMBIENT_GAINS.tracking
        : speaking ? AMBIENT_GAINS.speaking
          : AMBIENT_GAINS.idle
    const gains = gainScale
      ? { big: base.big * gainScale.big, saccade: base.saccade * gainScale.saccade }
      : base
    const gate = settle(dt, 4)
    bigGain += (gains.big - bigGain) * gate
    saccadeGain += (gains.saccade - saccadeGain) * gate

    saccadeWait -= dtMsClamped
    if (saccadeWait <= 0) {
      saccadeWait = SACCADE.minMs + (SACCADE.maxMs - SACCADE.minMs) * rand()
      saccadeTarget = {
        x: (rand() - 0.5) * SACCADE.spanX,
        y: (rand() - 0.5) * SACCADE.spanY,
      }
      saccadeCount += 1
      saccades.push({ t: timeMs, x: saccadeTarget.x, y: saccadeTarget.y })
      if (saccades.length > 64) saccades.shift()
    }
    const dart = 1 - Math.exp(-dt * SACCADE.rate)
    saccade.x += (saccadeTarget.x - saccade.x) * dart
    saccade.y += (saccadeTarget.y - saccade.y) * dart

    const t = timeMs / 1000
    const head = {
      x: bigGain * DRIFT.x.peak * drift(t, ...DRIFT.x.freq),
      y: bigGain * DRIFT.y.peak * drift(t, ...DRIFT.y.freq),
      z: bigGain * DRIFT.z.peak * drift(t, ...DRIFT.z.freq),
    }
    const breath = clamp(BREATH.offset + BREATH.peak * Math.sin((TAU * t) / BREATH.cycle), 0, 1)
    const swayX = bigGain * SWAY.x * Math.sin(TAU * 0.05 * t + phase[0])
    const sway = {
      x: swayX,
      y: bigGain * SWAY.y * Math.sin(TAU * 0.071 * t + phase[1]),
      z: bigGain * (SWAY.z * Math.sin(TAU * 0.031 * t + phase[2]) + SWAY.rollCouple * swayX),
      py: bigGain * SWAY.py * Math.sin(TAU * 0.093 * t + phase[3]),
    }
    const eye = {
      x: saccade.x * saccadeGain,
      y: saccade.y * saccadeGain,
    }

    last = { head, eye, breath, sway }
    return { head, eye, breath, sway }
  }

  return {
    get timeMs() { return timeMs },
    get seed() { return seed },
    tick,
    /** Trace/debug view: last frame + the saccade log the AC counts. */
    snapshot() {
      return {
        t: timeMs,
        seed,
        ...last,
        saccadeCount,
        saccades: saccades.map(entry => ({ ...entry })),
        saccadeWait,
        gains: { big: bigGain, saccade: saccadeGain },
        gainScale: gainScale ? { ...gainScale } : null,
      }
    },
  }
}
