/**
 * Performance policy shared by the host, the web stage and the desktop stage.
 *
 * The default is the tuned "Balanced" profile the owner approved:
 *   active 30 / idle 20 / deep idle 15, speaking 30.
 *
 * Companion 2.0: a hidden window is **stopped**, not slowed down —
 * `hiddenFPS: 0` (see `stagePauseState`). `0` is a legal cap here (0..240): the
 * caller must stop scheduling frames instead of rendering at a trickle.
 *
 * `enabled:false` only relaxes the caps to the legacy 60/30/30 numbers (hidden
 * stays paused: the owner's "隐藏 = 停止计算" rule is not a performance knob);
 * the single-clock architecture stays. A full pre-P1 rollback is a git/deploy
 * rollback, not a config switch.
 */
export const DEFAULT_PERF = Object.freeze({
  enabled: true,
  singleClock: true,
  activeFPS: 30,
  idleFPS: 20,
  deepIdleFPS: 15,
  speakingFPS: 30,
  hiddenFPS: 0,
  idleAfterMs: 20000,
  deepIdleAfterMs: 120000,
  maskCadenceMs: 250,
  physicsHz: 60,
  pauseOnHidden: true,
  pauseOnLock: true,
})

function number(value, fallback, min, max) {
  const n = Number(value)
  if (!Number.isFinite(n)) return fallback
  return Math.min(max, Math.max(min, n))
}

/**
 * Merge `config.perf` onto the defaults. Unknown keys are dropped; numbers are
 * clamped so a typo can never disable the fish or turn it into a space heater.
 */
export function normalizePerf(value = {}) {
  const input = value && typeof value === 'object' && !Array.isArray(value) ? value : {}
  const enabled = input.enabled !== false
  const base = enabled
    ? DEFAULT_PERF
    : {
        ...DEFAULT_PERF,
        singleClock: false,
        activeFPS: 60,
        idleFPS: 30,
        deepIdleFPS: 30,
        speakingFPS: 60,
        hiddenFPS: 0,
      }
  return {
    ...base,
    enabled,
    // P1 is the architecture now; `enabled:false` only relaxes the caps.
    singleClock: true,
    activeFPS: number(input.activeFPS, base.activeFPS, 1, 240),
    idleFPS: number(input.idleFPS, base.idleFPS, 1, 240),
    deepIdleFPS: number(input.deepIdleFPS, base.deepIdleFPS, 1, 240),
    speakingFPS: number(input.speakingFPS, base.speakingFPS, 1, 240),
    hiddenFPS: number(input.hiddenFPS, base.hiddenFPS, 0, 240),
    idleAfterMs: number(input.idleAfterMs, base.idleAfterMs, 1000, 3600000),
    deepIdleAfterMs: number(input.deepIdleAfterMs, base.deepIdleAfterMs, 1000, 3600000),
    maskCadenceMs: number(input.maskCadenceMs, base.maskCadenceMs, 100, 10000),
    physicsHz: number(input.physicsHz, base.physicsHz, 15, 120),
    pauseOnHidden: input.pauseOnHidden !== false,
    pauseOnLock: input.pauseOnLock !== false,
  }
}

export function perfFromConfig(config = {}) {
  return normalizePerf(config && typeof config === 'object' ? config.perf : null)
}

/**
 * Companion 2.0 · hidden = **stopped**, not slowed down.
 *
 * The desktop page asks this before every paint tick: `paused:true` means the
 * caller must stop scheduling work (rAF, PIXI ticker, alpha-mask loop, timers)
 * instead of falling back to a low fps. Two ways to be hidden, both owned by
 * the shell/page rather than the renderer:
 *   - `windowShown:false` — the Tauri window was hidden (tray「隐藏窗口」,
 *     fullscreen auto-hide, lock). WebView2 does not reliably flip
 *     `document.hidden` in that case, which is why the shell is polled.
 *   - `docHidden:true` — the page itself reported hidden (browser tab / smoke).
 *
 * `pauseOnHidden:false` (config escape hatch) keeps the legacy slowing-down
 * behaviour; `hiddenFPS` is then the cap the caller should use.
 *
 * @param {{perf?: object, windowShown?: boolean, docHidden?: boolean}} [input]
 * @returns {{paused: boolean, reason: 'window-hidden'|'page-hidden'|null}}
 */
export function stagePauseState({ perf = DEFAULT_PERF, windowShown = true, docHidden = false } = {}) {
  const policy = perf && typeof perf === 'object' ? perf : DEFAULT_PERF
  const windowHidden = windowShown === false
  const pageHidden = docHidden === true
  if (!windowHidden && !pageHidden) return { paused: false, reason: null }
  if (policy.pauseOnHidden === false) return { paused: false, reason: null }
  return { paused: true, reason: windowHidden ? 'window-hidden' : 'page-hidden' }
}

/* ------------------------------------------------------------------ */
/* R10 M1 §4 · the three tray tiers (省电 15 / 均衡 30 / 性能 60)      */
/* ------------------------------------------------------------------ */

/** The frozen tier table: the tray's three check items map 1:1 onto these. */
export const FPS_TIERS = Object.freeze({ eco: 15, balanced: 30, performance: 60 })
export const DEFAULT_FPS_TIER = 'balanced'
/** §4: hidden or 20 s without interaction drops to `min(tier, 15)`. */
export const TIER_IDLE_FPS = 15
export const TIER_IDLE_AFTER_MS = 20_000
const MAX_TIER_FPS = 240

/** `'balanced'`/`' ECO '`/`'60'` -> a known tier name, or null. */
export function normalizeFpsTier(value) {
  if (typeof value !== 'string') return null
  const key = value.trim().toLowerCase()
  if (Object.hasOwn(FPS_TIERS, key)) return key
  // A numeric tier is accepted as a compatibility courtesy (old tray values).
  const fps = Number(key)
  if (!Number.isFinite(fps) || fps <= 0) return null
  for (const [name, tierFps] of Object.entries(FPS_TIERS)) {
    if (tierFps === fps) return name
  }
  return null
}

/** Tier name -> its cap (`0` when unknown). */
export function fpsForTier(tier) {
  const name = normalizeFpsTier(tier)
  return name ? FPS_TIERS[name] : 0
}

function clampFps(value) {
  const fps = Number(value)
  if (!Number.isFinite(fps) || fps <= 0) return 0
  return Math.min(MAX_TIER_FPS, Math.max(1, Math.round(fps)))
}

/**
 * Parse one `fatfish://fps` payload (and the boot snapshot's `fpsTier`).
 *
 * New shell (R10 §4): `{mode:'tier', tier:'eco'|'balanced'|'performance', fps}`
 * Legacy shell: `{mode:'auto'}` / `{mode:'fixed', fps:N}` / `{fps:N}`.
 * Unknown payloads resolve to null and must be ignored (no state change).
 *
 * @returns {{kind:'tier', tier:string|null, fps:number}
 *   | {kind:'auto'|'manual', fps?:number} | null}
 */
export function parseFpsEvent(payload = {}) {
  const value = payload && typeof payload === 'object' && !Array.isArray(payload) ? payload : {}
  const mode = typeof value.mode === 'string' ? value.mode.trim().toLowerCase() : ''
  const hasFps = value.fps !== undefined && value.fps !== null && value.fps !== ''
  if (mode === 'tier') {
    const tier = normalizeFpsTier(value.tier)
    // An explicit fps wins over the table (the shell owns the pair); an
    // unknown tier still gets a cap from its fps, labelled `custom` upstream.
    const fps = clampFps(value.fps) || fpsForTier(tier)
    if (!fps) return null
    return { kind: 'tier', tier, fps }
  }
  if (mode === 'auto') return { kind: 'auto' }
  if (hasFps) {
    const fps = clampFps(value.fps)
    if (!fps) return null
    return { kind: 'manual', fps }
  }
  // A bare tier name (boot snapshot) is a tier event without an explicit fps.
  const tier = normalizeFpsTier(value.tier ?? (typeof value.fpsTier === 'string' ? value.fpsTier : ''))
  if (tier) return { kind: 'tier', tier, fps: FPS_TIERS[tier] }
  return null
}

/**
 * The actual cap for a tier host: the tier value while active, `min(tier, 15)`
 * while hidden or after 20 s of idleness (§4). `0` means "no tier" and the
 * caller falls back to the legacy perf curve.
 */
export function tierCap({
  tierFps = 0,
  hidden = false,
  idleMs = 0,
  idleAfterMs = TIER_IDLE_AFTER_MS,
  idleFps = TIER_IDLE_FPS,
} = {}) {
  const cap = clampFps(tierFps)
  if (!cap) return 0
  const floor = Number.isFinite(idleFps) && idleFps > 0 ? idleFps : TIER_IDLE_FPS
  const after = Number.isFinite(idleAfterMs) && idleAfterMs > 0 ? idleAfterMs : TIER_IDLE_AFTER_MS
  const idle = hidden === true || (Number.isFinite(idleMs) && idleMs >= after)
  return idle ? Math.min(cap, floor) : cap
}

