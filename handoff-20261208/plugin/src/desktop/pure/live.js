/**
 * W6 · live-text / fps / scale pure helpers.
 *
 * Moved verbatim out of `desktop-stage.js` (W6 Step 5).
 */
import { DEFAULT_PERF, TIER_IDLE_AFTER_MS, TIER_IDLE_FPS, parseFpsEvent, tierCap } from '../../perf.js'
import { clampStageScale, maxStageScaleForWork } from '../../../shared/protocol.js'
import {
  DESKTOP_SCALE_MAX,
  DESKTOP_SCALE_MIN,
  DESKTOP_SCALE_STEP,
  REFIT_MAX,
  REFIT_WINDOW_MS,
} from './constants.js'

/**
 * Fold one host text update into the desktop page's pull-state for `source.live()`.
 * Pure so the AC5 chain (SSE speech delta → bus-client text → live state) is
 * unit-testable without React; `setLive()` calls exactly this.
 */
export function nextDesktopLiveState(prev, patch = {}) {
  const base = prev && typeof prev === 'object'
    ? prev
    : { sessionId: null, text: '', done: true, seq: 0, supported: true, lastType: '', plan: null, planSource: null, companion: false, source: null }
  const hasBaseSeq = prev && typeof prev === 'object' && Number.isFinite(prev.seq)
  const next = {
    sessionId: typeof patch.sessionId === 'string' ? patch.sessionId : base.sessionId,
    text: typeof patch.text === 'string' ? patch.text : base.text,
    done: typeof patch.done === 'boolean' ? patch.done : base.done,
    seq: Number.isFinite(patch.seq) ? patch.seq : (hasBaseSeq ? base.seq + 1 : 0),
    supported: true,
    lastType: typeof patch.lastType === 'string' ? patch.lastType : base.lastType,
    // R10 M1 §6: companion/test lines keep the speaking posture while their
    // bubble is on screen (H8). Any update that does not say otherwise is a
    // normal line, so the flag never sticks across a turn.
    companion: patch.companion === true,
    source: typeof patch.source === 'string' ? patch.source : null,
    // AC7: host-plan pass-through. `null` from the bus (delta/start) clears the
    // previous beat plan; an object is the stage-director's planned cues.
    plan: patch.plan === undefined
      ? (base.plan && typeof base.plan === 'object' ? base.plan : null)
      : (patch.plan && typeof patch.plan === 'object' ? patch.plan : null),
    planSource: typeof patch.planSource === 'string'
      ? patch.planSource
      : (patch.planSource === null ? null : (base.planSource ?? null)),
  }
  return next
}

/** The largest scale whose window fits `workHeightCss` (H2). */
export function desktopMaxScale(workHeightCss) {
  return maxStageScaleForWork(workHeightCss)
}

/**
 * The work-area height in CSS px for `desktopMaxScale` (H2/H7).
 *
 * The shell's numbers win (physical work area ÷ its scale factor); before the
 * first `get_stage_state` the WebView's `screen.availHeight` is already in CSS
 * px and is a good enough hint. 0 means "unknown" → the hard cap applies.
 */
export function readWorkHeightCss(win, shellState = null) {
  const work = shellState && typeof shellState === 'object' ? shellState.workArea : null
  const factor = Number(shellState && shellState.scaleFactor)
  if (work && Number.isFinite(Number(work.height)) && Number(work.height) > 0 && factor > 0) {
    return Number(work.height) / factor
  }
  const screen = win && typeof win === 'object' ? win.screen : null
  const avail = Number(screen && (screen.availHeight ?? screen.height))
  return Number.isFinite(avail) && avail > 0 ? avail : 0
}

/** Clamp a scale to [0.6, effective max] (non-finite → 1). */
export function clampDesktopScale(value, max = DESKTOP_SCALE_MAX) {
  return clampStageScale(value, { min: DESKTOP_SCALE_MIN, max })
}

/**
 * R10 M1 §4: fold one shell fps payload into a desktop handle (pure).
 *
 * The tray's three tiers (`{mode:'tier', tier, fps}`) own the cap and *clear*
 * the legacy manual override; `{mode:'auto'}` clears every override; a legacy
 * numeric fps stays supported as an explicit, non-persisted override.
 * Returns `{ applied, kind, tier, fps }` so the caller can resync and migrate
 * the stale `fatfish.manualFps` key.
 */
export function applyFpsPayloadToHandle(handle, payload = {}) {
  const target = handle && typeof handle === 'object' ? handle : {}
  const event = parseFpsEvent(payload)
  if (!event) return { applied: false, kind: null, tier: target.tier ?? null, fps: 0 }
  if (event.kind === 'tier') {
    target.tier = event.tier
    target.tierFps = event.fps
    target.manualFps = 0
    return { applied: true, kind: 'tier', tier: event.tier, fps: event.fps }
  }
  if (event.kind === 'auto') {
    target.tier = null
    target.tierFps = 0
    target.manualFps = 0
    return { applied: true, kind: 'auto', tier: null, fps: 0 }
  }
  target.manualFps = event.fps
  return { applied: true, kind: 'manual', tier: target.tier ?? null, fps: event.fps }
}

/**
 * The desktop page's cap decision (pure): hidden = **0** (paused), then the
 * legacy manual override, then the tier, then the perf curve.
 *
 * Companion 2.0: a hidden stage is stopped, never throttled — returning 0 is
 * the page's signal to stop the rAF/ticker (the caller dispatches
 * `fatfish-stage-pause`, `Stage` then cancels its clock). The old
 * `min(tier, 15)` "hidden floor" is exactly the 10 fps idle-spin the owner
 * rejected, so `hidden` short-circuits before the tier table and ignores a
 * configured `hiddenFPS` (the pause switch, not a rate, owns hidden).
 *
 * §4: a visible tier host runs at the tier value; 20 s without interaction
 * (text/cue/tap bump the page's `lastActivityAt`) drops to `min(tier, 15)`;
 * interaction returns to the tier.
 */
export function desktopFpsCap({
  handle = {},
  hidden = false,
  idleMs = 0,
  perf = DEFAULT_PERF,
} = {}) {
  const value = handle && typeof handle === 'object' ? handle : {}
  const policy = perf && typeof perf === 'object' ? perf : DEFAULT_PERF
  if (hidden) return 0
  if (Number(value.manualFps) > 0) return Number(value.manualFps)
  const tierFps = Number(value.tierFps) > 0 ? Number(value.tierFps) : 0
  if (tierFps > 0) {
    return tierCap({
      tierFps,
      idleMs,
      idleAfterMs: TIER_IDLE_AFTER_MS,
      idleFps: TIER_IDLE_FPS,
    })
  }
  if (idleMs >= policy.deepIdleAfterMs) return policy.deepIdleFPS
  if (idleMs >= policy.idleAfterMs) return policy.idleFPS
  return policy.activeFPS
}

/** `data-fatfish-fps-tier` label for a handle (`eco`/`balanced`/…). */
export function fpsTierLabel(handle) {
  const value = handle && typeof handle === 'object' ? handle : {}
  if (value.tier) return String(value.tier)
  if (Number(value.manualFps) > 0) return 'manual'
  return 'auto'
}

/** One wheel notch: negative `deltaY` (wheel up) zooms in by 0.1. The shell may
 * persist a non-grid scale (e.g. 1.25 from a DPI-aware fit), so stepping must
 * preserve it instead of snapping to the 0.1 grid; only floating-point dust is
 * rounded away. */
export function nextDesktopScale(scale, deltaY, max = DESKTOP_SCALE_MAX) {
  const base = clampDesktopScale(scale, max)
  const direction = Number(deltaY) < 0 ? 1 : -1
  return clampDesktopScale(Math.round((base + direction * DESKTOP_SCALE_STEP) * 100) / 100, max)
}

/**
 * `GET /desktop/live2d/call` → the `call` frame the HUD reads, or null.
 *
 * This desktop route is the local 1 Hz fallback for `op=session-status`: same
 * host clock (`callService.state()`), but it rides the desktop bind cookie so
 * the page never needs the Web `/api` login. Unknown/misshapen bodies are
 * ignored (the HUD then keeps the last SSE frame).
 */
export function callFromStatusPayload(body) {
  const value = body && typeof body === 'object' && !Array.isArray(body) ? body : null
  const call = value && value.call && typeof value.call === 'object' && !Array.isArray(value.call)
    ? value.call
    : null
  if (!call) return null
  return {
    ...call,
    state: typeof call.state === 'string' && call.state ? call.state : 'idle',
    since: Number.isFinite(call.since) ? call.since : null,
    durationMs: Number.isFinite(call.durationMs) ? Math.max(0, call.durationMs) : 0,
    serverTime: Number.isFinite(value.serverTime)
      ? value.serverTime
      : (Number.isFinite(call.serverTime) ? call.serverTime : null),
  }
}

/**
 * Sliding-window budget for automatic refits (P2-1). The old page allowed one
 * refit for its whole lifetime, so a DPI/monitor change after boot could never
 * re-fit. This allows at most `max` refits per `windowMs` while the 500 ms
 * quiet period and the "window already matches target" check prevent a
 * fit→resize→fit feedback loop.
 */
export function createRefitBudget({ windowMs = REFIT_WINDOW_MS, max = REFIT_MAX, now = () => Date.now() } = {}) {
  const stamps = []
  const prune = at => {
    while (stamps.length && at - stamps[0] >= windowMs) stamps.shift()
  }
  return {
    allow() {
      const at = now()
      prune(at)
      return stamps.length < max
    },
    note() {
      stamps.push(now())
    },
    reset() {
      stamps.length = 0
    },
    snapshot() {
      const at = now()
      prune(at)
      return { fits: stamps.length, max, windowMs }
    },
  }
}
