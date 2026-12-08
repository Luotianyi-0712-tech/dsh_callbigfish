/**
 * W2 · Desktop stage entry (React).
 *
 * This is the page the Tauri shell loads from `/desktop/live2d/stage`. It does
 * **not** re-implement any interaction: it mounts the real `Stage` from
 * `./client.js` and owns only the desktop-specific glue that the browser host
 * used to own:
 *
 *   - auth handshake      `#t=<bindToken>` → POST `/desktop/live2d/auth`
 *   - host protocol       GET `/desktop/live2d/info`, assert `protocol === 1`
 *   - host bus            `createBusClient()` SSE → Stores + `source` pull reads
 *   - alpha mask          `__FATFISH_DEBUG__.mask(force)` → `update_mask`
 *   - window fit          fixed base 640×900 CSS px × scale → `fit_window`
 *   - drag                `onWindowDrag` → `start_drag`
 *   - cursor in passthrough `fatfish://cursor` → synthetic `pointermove`
 *   - fps policy          active 30 / idle 20 / deep 15 / hidden **0 (paused)**
 *   - call HUD            host `call` clock → 92×26 capsule, top-right
 *   - error layer         bridge/auth/info/model/SSE failures stay visible
 *
 * Asset URLs: the renderer hardcodes `/api/live2d-fatfish?op=core|model3|file`
 * (DSH Web route). `patchAssetNetwork()` rewrites both fetch and XHR onto the
 * desktop prefix; it is migrated verbatim from the deleted `stage-page.js`
 * (source lines 44–81) so no network branch is lost.
 *
 * Build: `scripts/build-desktop-stage.mjs` (React external, banner supplies
 * `module/exports/require`; see that file for the loading contract).
 */

import {
  DEFAULT_PERF,
  TIER_IDLE_AFTER_MS,
  TIER_IDLE_FPS,
  normalizePerf,
  parseFpsEvent,
  stagePauseState,
  tierCap,
} from './perf.js'

/* ------------------------------------------------------------------ */
/* constants                                                           */
/* ------------------------------------------------------------------ */

const API_PREFIX = '/api/live2d-fatfish'
const DESKTOP_PREFIX = '/desktop/live2d'
const DESKTOP_MODEL_PREFIX = `${DESKTOP_PREFIX}/model`
const MODEL_FILE = '大肥鱼.model3.json'
const MODEL_URL = `${DESKTOP_MODEL_PREFIX}/${encodeURIComponent(MODEL_FILE)}`
const CORE_URL = `${DESKTOP_PREFIX}/core`
const AUTH_URL = `${DESKTOP_PREFIX}/auth`
const INFO_URL = `${DESKTOP_PREFIX}/info`
const STREAM_URL = `${DESKTOP_PREFIX}/stream`
const INTERACTION_URL = `${DESKTOP_PREFIX}/interaction`
const SCREEN_FRAME_URL = `${DESKTOP_PREFIX}/screen-frame`
const COMPANION_MUSIC_URL = `${DESKTOP_PREFIX}/companion/music`
const COMPANION_DND_URL = `${DESKTOP_PREFIX}/companion/dnd`
/** Companion music / DND polling cadence (contract §10: desktop page every 5 s). */
const SMTC_POLL_MS = 5000

/* Companion 2.0 · call timer HUD (top-right of the desktop stage). */
const CALL_STATUS_URL = `${DESKTOP_PREFIX}/call`
export const CALL_HUD_ID = 'fatfish-call-hud'
export const CALL_HUD_CLOCK_ID = 'fatfish-call-hud-clock'
export const CALL_HUD_DOT_ID = 'fatfish-call-hud-dot'
export const CALL_HUD_STYLE_ID = 'fatfish-call-hud-style'
/** 「接通中…」 text shown while the host has not confirmed the call yet. */
export const CALL_HUD_CONNECTING_LABEL = '接通中…'
/** Red-dot breathing period; `prefers-reduced-motion` disables it. */
const CALL_DOT_PERIOD = '1.6s'
/** The 1 Hz HUD refresh + generic fade-out length (spec: 180 ms). */
const CALL_HUD_TICK_MS = 1000
export const CALL_HUD_FADE_MS = 180
/** Fallback call poll: 1 Hz while the SSE bus is not open (COMPANION 2.0 §3). */
const CALL_POLL_MS = 1000
const CALL_POLL_MAX_FAILURES = 3

const CONNECTING_CALL_STATES = new Set(['ringing', 'dialing', 'connecting', 'starting', 'pending', 'incoming'])
const ACTIVE_CALL_STATES = new Set(['active', 'in-call', 'in_call', 'connected', 'ongoing', 'answered'])

/**
 * Companion 2.0 · 接通成体：桌面舞台从「乱码」聚合成实体。
 *
 * 只在 `ringing/connecting → active` 那一次转场上播放：给舞台根节点加
 * `fatfish-call-reveal`，700ms 后移除（纯 CSS clip-path/filter，不动布局、
 * 不碰 canvas）。`prefers-reduced-motion: reduce` 直接跳过。
 */
export const CALL_REVEAL_MS = 700
export const CALL_REVEAL_CLASS = 'fatfish-call-reveal'
export const CALL_REVEAL_STYLE_ID = 'fatfish-call-reveal-style'
export const CALL_REVEAL_CSS = [
  `@keyframes fatfish-call-reveal{0%{clip-path:inset(46% 0 46% 0);filter:blur(8px) brightness(1.6) saturate(0)}55%{clip-path:inset(16% 0 16% 0);filter:blur(3px) brightness(1.2) saturate(.65)}100%{clip-path:inset(0 0 0 0);filter:blur(0) brightness(1) saturate(1)}}`,
  `#live2d-fatfish-stage.${CALL_REVEAL_CLASS}{animation:fatfish-call-reveal ${CALL_REVEAL_MS}ms cubic-bezier(.2,.72,.24,1) both}`,
  `@media (prefers-reduced-motion: reduce){#live2d-fatfish-stage.${CALL_REVEAL_CLASS}{animation:none !important;clip-path:none !important;filter:none !important}}`,
].join('')

/** 该次 call 帧是否要播「乱码 → 成体」：只有连接态落到接通的瞬间。 */
export function shouldPlayCallReveal(previousState, nextState, { reducedMotion = false } = {}) {
  if (reducedMotion) return false
  const prev = typeof previousState === 'string' ? previousState.trim().toLowerCase() : ''
  const next = typeof nextState === 'string' ? nextState.trim().toLowerCase() : ''
  return CONNECTING_CALL_STATES.has(prev) && ACTIVE_CALL_STATES.has(next)
}

/** Frozen desktop window size at scale 1 (CSS px). The shell pins the bottom
 * right corner and grows the window to the upper-left; the Stage fills it. */
export const DESKTOP_BASE_WIDTH = 640
export const DESKTOP_BASE_HEIGHT = 900
export const DESKTOP_SCALE_MIN = 0.6
export const DESKTOP_SCALE_MAX = 1.8
export const DESKTOP_SCALE_STEP = 0.1
/** Host protocol this page speaks (`info.protocol`). */
export const DESKTOP_PROTOCOL = 1

/**
 * R10 M6 · offline ("standby but alive") configuration.
 *
 * The packaged page carries `window.__FATFISH_OFFLINE__ = {assetBase, label}`;
 * its bundled model/core live next to the page under that base. Detection must
 * be cheap and pure so tests can drive it without a DOM.
 */
export function resolveOfflineConfig(win) {
  const value = win && typeof win === 'object' ? win.__FATFISH_OFFLINE__ : null
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return { enabled: false, assetBase: '', label: '离线', modelUrl: null, coreUrl: null }
  }
  const raw = typeof value.assetBase === 'string' && value.assetBase.trim()
    ? value.assetBase.trim()
    : '/offline'
  const assetBase = raw.replace(/\/+$/, '') || '/offline'
  const label = typeof value.label === 'string' && value.label.trim() ? value.label.trim() : '离线'
  return {
    enabled: true,
    assetBase,
    label,
    modelUrl: `${assetBase}/model/${encodeURIComponent(MODEL_FILE)}`,
    coreUrl: `${assetBase}/core/live2dcubismcore.min.js`,
  }
}

/** The fake `info` the offline page reports (contract §B.3). */
export const OFFLINE_INFO = Object.freeze({
  hostId: 'offline',
  label: '离线',
  protocol: 1,
  stageVersion: 2,
})

const FIT_DEBOUNCE_MS = 250
const RESIZE_DEBOUNCE_MS = 300
/** Ignore ResizeObserver echoes this long after our own `fit_window`. */
const RESIZE_QUIET_MS = 500
/** Sliding-window refit budget: cross-screen/DPI/taskbar changes must be able
 * to refit again, but a persistent mismatch must not loop fit→resize→fit. */
const REFIT_WINDOW_MS = 5000
const REFIT_MAX = 3
const MASK_INTERVAL_MS = 250
const FORCE_MASK_DELAY_MS = 150
const READY_TIMEOUT_MS = 30000
const CORE_TIMEOUT_MS = 15000
const CURSOR_EVENT = 'fatfish://cursor'
const UI_TARGET_SELECTOR = 'button, input, textarea, select, a, [role="button"], [contenteditable="true"], [data-fatfish-ui]'
const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'

/* ------------------------------------------------------------------ */
/* pure helpers (exported for Node tests)                              */
/* ------------------------------------------------------------------ */

/**
 * Rewrite the renderer's hardcoded DSH `/api/live2d-fatfish` asset URLs onto
 * the desktop asset prefix. Migrated from `stage-page.js:44-57` unchanged
 * (including the `op=file` sub-path encoding).
 */
export function rewriteAssetUrl(raw, assetBase = null) {
  if (typeof raw !== 'string' || !raw.startsWith(API_PREFIX)) return raw
  const queryAt = raw.indexOf('?')
  const params = new URLSearchParams(queryAt >= 0 ? raw.slice(queryAt + 1) : '')
  const op = params.get('op') || 'model3'
  // R10 M6: the offline page maps every host asset route onto its bundled base.
  const base = typeof assetBase === 'string' && assetBase ? assetBase.replace(/\/+$/, '') : null
  if (base) {
    if (op === 'model3') return `${base}/model/${encodeURIComponent(MODEL_FILE)}`
    if (op === 'core') return `${base}/core/live2dcubismcore.min.js`
    if (op === 'file') {
      const name = params.get('name')
      if (name) return `${base}/model/${String(name).split('/').map(encodeURIComponent).join('/')}`
    }
    return raw
  }
  if (op === 'model3') return MODEL_URL
  if (op === 'core') return CORE_URL
  if (op === 'file') {
    const name = params.get('name')
    if (name) return `${DESKTOP_MODEL_PREFIX}/${String(name).split('/').map(encodeURIComponent).join('/')}`
  }
  return raw
}

/**
 * Install the URL rewrite on both transports the stage can use.
 * Migrated from `stage-page.js:59-81` (fetch wrapper + XHR.prototype.open).
 * Idempotent: a second call never wraps twice.
 */
export function patchAssetNetwork(win, { assetBase = null } = {}) {
  if (!win) return
  const base = typeof assetBase === 'string' && assetBase ? assetBase : null
  const previousFetch = win.fetch
  if (typeof previousFetch === 'function' && !win.__FATFISH_FETCH_PATCHED__) {
    win.__FATFISH_FETCH_PATCHED__ = true
    win.fetch = function fetchPatched(input, init) {
      if (typeof input === 'string') return previousFetch.call(this, rewriteAssetUrl(input, base), init)
      if (input && typeof input.url === 'string' && input.url.startsWith(API_PREFIX)) {
        return previousFetch.call(this, rewriteAssetUrl(input.url, base), init)
      }
      return previousFetch.call(this, input, init)
    }
  }
  const xhr = win.XMLHttpRequest
  if (xhr && xhr.prototype && !xhr.prototype.__fatfishPatched) {
    const open = xhr.prototype.open
    xhr.prototype.open = function openPatched(method, url, ...rest) {
      return open.call(this, method, rewriteAssetUrl(String(url), base), ...rest)
    }
    xhr.prototype.__fatfishPatched = true
  }
}

/**
 * Load the licensed Cubism Core from the host route **after** the bind
 * handshake (AC14): the route requires the desktop cookie, so a plain
 * `<script src>` in the built HTML would both leak the asset before auth and
 * fail with 401. Resolves `true` once the global is present, `false` on 401 /
 * network / timeout (the caller shows "Cubism Core 加载失败").
 */
export function loadCubismCore({ win = null, doc = null, timeoutMs = CORE_TIMEOUT_MS, url = CORE_URL } = {}) {
  if (!win || !doc) return Promise.resolve(false)
  if (win.Live2DCubismCore) return Promise.resolve(true)
  return new Promise(resolve => {
    let settled = false
    let timer = 0
    const finish = ok => {
      if (settled) return
      settled = true
      win.clearTimeout(timer)
      resolve(ok)
    }
    const script = doc.createElement('script')
    script.src = url || CORE_URL
    script.async = true
    script.dataset.fatfishCore = '1'
    // A 401/404 script fires `onerror`; a botched 200 (wrong body) fires
    // `onload` without the global — treat both as failures.
    script.onload = () => finish(Boolean(win.Live2DCubismCore))
    script.onerror = () => finish(false)
    timer = win.setTimeout(() => finish(false), Math.max(1000, Number(timeoutMs) || CORE_TIMEOUT_MS))
    doc.head.appendChild(script)
  })
}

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

/** Clamp a scale to the frozen 0.6–1.8 range (non-finite → 1). */
export function clampDesktopScale(value) {
  const n = Number(value)
  if (!Number.isFinite(n)) return 1
  return Math.min(DESKTOP_SCALE_MAX, Math.max(DESKTOP_SCALE_MIN, n))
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
export function nextDesktopScale(scale, deltaY) {
  const base = clampDesktopScale(scale)
  const direction = Number(deltaY) < 0 ? 1 : -1
  return clampDesktopScale(Math.round((base + direction * DESKTOP_SCALE_STEP) * 100) / 100)
}

/* ------------------------------------------------------------------ */
/* Companion 2.0 · call timer HUD (pure)                               */
/* ------------------------------------------------------------------ */

/**
 * `ms` → `mm:ss`, or `h:mm:ss` past one hour (the HUD's frozen format).
 * Negative/NaN input clamps to `00:00`; the caller owns the *source* of the
 * duration (always the host clock, never a locally accumulated counter).
 */
export function formatClock(ms) {
  const value = Number(ms)
  const total = Number.isFinite(value) && value > 0 ? Math.floor(value / 1000) : 0
  const hours = Math.floor(total / 3600)
  const minutes = Math.floor((total % 3600) / 60)
  const seconds = total % 60
  const pad = part => String(part).padStart(2, '0')
  return hours > 0 ? `${hours}:${pad(minutes)}:${pad(seconds)}` : `${pad(minutes)}:${pad(seconds)}`
}

/**
 * The HUD's whole decision, as a pure function of one host `call` frame and the
 * local clock.
 *
 * Host frames (`callService.snapshot()` / `GET /desktop/live2d/call`) carry
 * `state: idle|ringing|active|ended|missed`, `since` (epoch ms the call
 * connected), `durationMs` (host-measured) and `serverTime`. The local clock
 * only *reads* that base — `now - since` — it never counts seconds itself
 * (CONTRACTS-P2P3 §3.8), so a dropped frame or a slow 1 Hz tick cannot drift.
 *
 * - connecting (`ringing`/`dialing`/`pending`) → 「接通中…」, never `00:00`
 * - active → `mm:ss` from the host `since` (falls back to `durationMs` for an
 *   older host that sends no `since`)
 * - ended/missed/idle → hidden (`ended` keeps its phase so the DOM can fade
 *   for 180 ms instead of snapping)
 *
 * @param {object|null} call one host call frame
 * @param {number} [now] local epoch ms
 * @returns {{visible: boolean, phase: 'connecting'|'active'|'ended'|'idle',
 *   label: string, elapsedMs: number, state: string}}
 */
export function hudViewFor(call, now = Date.now()) {
  const value = call && typeof call === 'object' && !Array.isArray(call) ? call : null
  const state = value && typeof value.state === 'string' ? value.state.trim().toLowerCase() : 'idle'
  const at = Number.isFinite(now) ? Number(now) : Date.now()
  if (state && CONNECTING_CALL_STATES.has(state)) {
    return { visible: true, phase: 'connecting', label: CALL_HUD_CONNECTING_LABEL, elapsedMs: 0, state }
  }
  if (value && value.pending === true && !ACTIVE_CALL_STATES.has(state)) {
    // Local "just dialed" beat: the host has not echoed `ringing` yet.
    return { visible: true, phase: 'connecting', label: CALL_HUD_CONNECTING_LABEL, elapsedMs: 0, state: state || 'pending' }
  }
  if (!ACTIVE_CALL_STATES.has(state)) {
    return {
      visible: false,
      phase: state === 'ended' || state === 'missed' ? 'ended' : 'idle',
      label: '',
      elapsedMs: 0,
      state: state || 'idle',
    }
  }
  const since = Number(value.since)
  let elapsedMs
  if (Number.isFinite(since) && since > 0) {
    elapsedMs = Math.max(0, at - since)
  } else {
    // Older host without `since`: keep the host's measurement and add only the
    // wall time since that snapshot was taken.
    const duration = Number(value.durationMs)
    const snapAt = Number(value.serverTime ?? value.at)
    elapsedMs = Number.isFinite(duration) ? Math.max(0, duration) : 0
    if (Number.isFinite(snapAt) && snapAt > 0) elapsedMs += Math.max(0, at - snapAt)
  }
  return { visible: true, phase: 'active', label: formatClock(elapsedMs), elapsedMs, state }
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

/** Window size for a scale — fixed base, never derived from model bounds. */
export function desktopFitSize(scale) {
  const s = clampDesktopScale(scale)
  return {
    width: Math.round(DESKTOP_BASE_WIDTH * s),
    height: Math.round(DESKTOP_BASE_HEIGHT * s),
  }
}

/* ------------------------------------------------------------------ */
/* R10 P3-B · compact (picture-in-picture) helpers                     */
/* ------------------------------------------------------------------ */

/** §P3-B: shrunk scale / window size while a video is fullscreen. */
export const COMPACT_SCALE = 0.6
export const COMPACT_WIDTH = 220
export const COMPACT_HEIGHT = 300

/**
 * Parse one `fatfish://compact` payload (`{on,reason}` from the shell).
 * Returns `true`/`false` for a Boolean `on`, null for anything else.
 */
export function parseCompactEvent(value) {
  const payload = value && typeof value === 'object' ? value : {}
  if (payload.on === true) return true
  if (payload.on === false) return false
  return null
}

/**
 * The exact invoke sequence for entering/leaving compact, plus the saved fish
 * geometry to restore later. Pure so the order is unit-tested with a mock.
 *
 * Enter: `set_stage_scale(0.6)` then `fit_window(220,300)` (§P3-B).
 * Leave: `fit_window(saved.width, saved.height)` then
 *        `set_stage_scale(saved.scale)` — the shell anchors bottom-right with a
 *        96 px subtitle margin while `compact_active` is set.
 */
export function compactPlan({ on = false, scale = 1, saved = null } = {}) {
  if (on === true) {
    const savedScale = clampDesktopScale(scale)
    const size = desktopFitSize(savedScale)
    return {
      saved: { scale: savedScale, width: size.width, height: size.height },
      calls: [
        { command: 'set_stage_scale', args: { scale: COMPACT_SCALE } },
        { command: 'fit_window', args: { width: COMPACT_WIDTH, height: COMPACT_HEIGHT } },
      ],
    }
  }
  if (!saved) return { saved: null, calls: [] }
  return {
    saved: null,
    calls: [
      { command: 'fit_window', args: { width: saved.width, height: saved.height } },
      { command: 'set_stage_scale', args: { scale: saved.scale } },
    ],
  }
}

/**
 * Idempotent compact switch. `bootDesktop` wires the real invoke/dataset/paint;
 * tests drive it with a mock and assert call order + dedupe.
 */
export function createCompactApplier({
  invoke,
  getScale = () => 1,
  setDataset = () => {},
  isPanelOpen = () => false,
  closePanel = async () => {},
  onApplied = () => {},
} = {}) {
  let compact = false
  let saved = null
  let applying = false

  async function apply(on) {
    const want = on === true
    // Same state (or an in-flight switch) is ignored: the shell re-sends.
    if (want === compact || applying) return false
    applying = true
    try {
      if (want) {
        // The panel owns the window while open; close it before shrinking.
        if (isPanelOpen()) await closePanel()
        const plan = compactPlan({ on: true, scale: getScale() })
        saved = plan.saved
        compact = true
        try { setDataset('on') } catch {}
        for (const call of plan.calls) await invoke(call.command, call.args)
      } else {
        const plan = compactPlan({ on: false, saved })
        for (const call of plan.calls) await invoke(call.command, call.args)
        compact = false
        saved = null
        try { setDataset('off') } catch {}
      }
      onApplied(compact)
      return true
    } finally {
      applying = false
    }
  }

  return {
    apply,
    get compact() { return compact },
    get saved() { return saved },
    get applying() { return applying },
  }
}

/** Base64 without `btoa` (works in the bundle and in Node tests). */
export function bytesToBase64(input) {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input || [])
  let out = ''
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i]
    const b1 = i + 1 < bytes.length ? bytes[i + 1] : 0
    const b2 = i + 2 < bytes.length ? bytes[i + 2] : 0
    out += B64[b0 >> 2]
    out += B64[((b0 & 3) << 4) | (b1 >> 4)]
    out += i + 1 < bytes.length ? B64[((b1 & 15) << 2) | (b2 >> 6)] : '='
    out += i + 2 < bytes.length ? B64[b2 & 63] : '='
  }
  return out
}

/**
 * Renderer mask → `update_mask` payload (WBS §2.2 command shape):
 * `{ width, height, alpha, bounds:{x,y,w,h}, scaleFactor }`.
 * `bounds` is the screen rect the mask maps to (CSS px).
 */
export function maskPayloadFrom(mask, scaleFactor = 1) {
  if (!mask || !Number.isFinite(Number(mask.width)) || !Number.isFinite(Number(mask.height))) return null
  const width = Math.max(1, Math.round(Number(mask.width)))
  const height = Math.max(1, Math.round(Number(mask.height)))
  if (!mask.alpha || Number(mask.alpha.length) !== width * height) return null
  const bounds = mask.bounds || {}
  const x = Number(bounds.x)
  const y = Number(bounds.y)
  const w = Number(bounds.width ?? bounds.w)
  const h = Number(bounds.height ?? bounds.h)
  const factor = Number(scaleFactor)
  return {
    width,
    height,
    alpha: bytesToBase64(mask.alpha),
    bounds: {
      x: Number.isFinite(x) ? x : 0,
      y: Number.isFinite(y) ? y : 0,
      w: Number.isFinite(w) ? w : 0,
      h: Number.isFinite(h) ? h : 0,
    },
    scaleFactor: Number.isFinite(factor) && factor > 0 ? factor : 1,
  }
}

/* ------------------------------------------------------------------ */
/* companion bridge (WP-D): screen.request → Tauri capture → POST      */
/* ------------------------------------------------------------------ */

/** Clamp `screen.request.maxSide` to what the shell command accepts. */
function clampMaxSide(value) {
  const side = Math.round(Number(value))
  if (!Number.isFinite(side) || side <= 0) return 1280
  return Math.min(4096, Math.max(160, side))
}

/**
 * `screen.request` + Tauri `capture_screen` result → body for
 * `POST /desktop/live2d/screen-frame` (contract §12/§13).
 *
 * Returns null when the frame cannot be delivered (capture failed, empty
 * payload, bad size); the caller warn-only-drops it and the host's capture
 * promise times out. The frame deliberately carries no music bytes: the host
 * keeps its own music state fed by `companion/music`.
 */
export function screenFrameBody(request, frame) {
  if (!request || typeof request.id !== 'string' || !request.id) return null
  if (!frame || typeof frame !== 'object' || frame.ok === false) return null
  const jpegBase64 = typeof frame.jpegBase64 === 'string' ? frame.jpegBase64 : ''
  if (!jpegBase64) return null
  const width = Math.round(Number(frame.width))
  const height = Math.round(Number(frame.height))
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return null
  const foreground = frame.foreground && typeof frame.foreground === 'object'
    ? {
        title: typeof frame.foreground.title === 'string' ? frame.foreground.title : '',
        process: typeof frame.foreground.process === 'string' ? frame.foreground.process : '',
      }
    : null
  const idle = Number(frame.lastInputMs ?? frame.inputIdleMs)
  return {
    id: request.id,
    jpegBase64,
    width,
    height,
    foreground,
    fullscreen: frame.fullscreen === true,
    inputIdleMs: Number.isFinite(idle) && idle > 0 ? Math.round(idle) : 0,
    at: Number.isFinite(Number(request.at)) ? Number(request.at) : Date.now(),
  }
}

/**
 * Tauri `read_smtc` result → body for `POST /desktop/live2d/companion/music`
 * (contract §10/§12). `ok:false` returns null (warn only); "no session" maps to
 * the empty-title body that makes the host clear its music state.
 */
export function musicBody(smtc) {
  if (!smtc || typeof smtc !== 'object' || smtc.ok === false) return null
  const title = typeof smtc.title === 'string' ? smtc.title.trim() : ''
  const available = smtc.available !== false && Boolean(title)
  const seconds = value => {
    const number = Number(value)
    return Number.isFinite(number) && number > 0 ? Math.round(number * 1000) / 1000 : 0
  }
  return {
    title: available ? title : '',
    artist: available && typeof smtc.artist === 'string' ? smtc.artist : '',
    album: available && typeof smtc.album === 'string' ? smtc.album : '',
    status: available && typeof smtc.status === 'string' && smtc.status
      ? smtc.status
      : (available ? 'playing' : 'stopped'),
    position: available ? seconds(smtc.position) : 0,
    duration: available ? seconds(smtc.duration) : 0,
  }
}

/**
 * Tauri `read_foreground` result → body for
 * `POST /desktop/live2d/companion/dnd` (contract §12, AC4). The host owns the
 * meeting-process whitelist and the input-active threshold; the page only
 * reports raw facts so both sides stay simple.
 */
export function dndBody(foreground) {
  if (!foreground || typeof foreground !== 'object' || foreground.ok === false) return null
  const idle = Number(foreground.lastInputMs)
  const info = foreground.foreground && typeof foreground.foreground === 'object' ? foreground.foreground : {}
  return {
    fullscreen: foreground.fullscreen === true,
    inputIdleMs: Number.isFinite(idle) && idle > 0 ? Math.round(idle) : 0,
    foreground: {
      title: typeof info.title === 'string' ? info.title : '',
      process: typeof info.process === 'string' ? info.process : '',
    },
    at: Date.now(),
  }
}

/**
 * WP-D companion glue for the desktop page:
 *
 *   - listens for the host's `screen.request` on the bus, runs the Tauri
 *     `capture_screen` command and posts the frame back to
 *     `/desktop/live2d/screen-frame`;
 *   - polls the Tauri `read_smtc` command every `intervalMs` and posts the
 *     track to `/desktop/live2d/companion/music`;
 *   - pauses the music poll while the page is hidden / the shell window is
 *     hidden (`setActive(false)`), so a minimized fish costs nothing.
 *
 * Every failure is warn-only: a failed screenshot must never break the stage.
 * All dependencies are injected so the whole flow is testable without Tauri.
 */
export function createCompanionBridge({
  bus = null,
  invoke = null,
  fetchImpl = null,
  logger = null,
  intervalMs = SMTC_POLL_MS,
  now = () => Date.now(),
  setIntervalFn = (fn, ms) => globalThis.setInterval(fn, ms),
  clearIntervalFn = id => globalThis.clearInterval(id),
  isActive = () => true,
} = {}) {
  const state = {
    started: false,
    active: Boolean(isActive()),
    screenRequests: 0,
    framesPosted: 0,
    frameErrors: 0,
    musicPolls: 0,
    musicPosts: 0,
    musicErrors: 0,
    dndPolls: 0,
    dndPosts: 0,
    dndErrors: 0,
    lastFrameAt: 0,
    lastMusicAt: 0,
    lastDndAt: 0,
    lastMusic: null,
    lastDnd: null,
    lastError: null,
  }
  const unsubscribers = []
  let timer = 0
  let musicInFlight = false

  function warn(message, error) {
    const detail = error == null ? '' : `: ${String(error?.message || error)}`
    state.lastError = `${message}${detail}`
    try {
      logger?.warn?.(`[fatfish-desktop] ${message}${detail}`)
    } catch {}
  }

  async function postJson(url, body) {
    if (typeof fetchImpl !== 'function') throw new Error('fetch unavailable')
    const response = await fetchImpl(url, {
      method: 'POST',
      credentials: 'include',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })
    if (response && response.ok === false) {
      throw new Error(`HTTP ${response.status ?? 'error'}`)
    }
    return response
  }

  async function handleScreenRequest(data) {
    if (!state.started) return null
    const request = data && typeof data === 'object' ? data : null
    if (!request || typeof request.id !== 'string' || !request.id) {
      warn('screen.request without id')
      return null
    }
    state.screenRequests += 1
    const maxSide = clampMaxSide(request.maxSide)
    let frame = null
    try {
      frame = typeof invoke === 'function' ? await invoke('capture_screen', { maxSide }) : null
    } catch (error) {
      state.frameErrors += 1
      warn(`capture_screen failed (${request.id})`, error)
      return null
    }
    const body = screenFrameBody({ ...request, maxSide }, frame)
    if (!body) {
      state.frameErrors += 1
      warn(`capture_screen returned no usable frame (${request.id})`)
      return null
    }
    try {
      await postJson(SCREEN_FRAME_URL, body)
      state.framesPosted += 1
      state.lastFrameAt = now()
      return body
    } catch (error) {
      state.frameErrors += 1
      warn(`screen-frame POST failed (${request.id})`, error)
      return null
    }
  }

  async function pollMusic() {
    if (!state.started || !state.active || musicInFlight) return null
    musicInFlight = true
    state.musicPolls += 1
    try {
      let smtc = null
      try {
        smtc = typeof invoke === 'function' ? await invoke('read_smtc') : null
      } catch (error) {
        state.musicErrors += 1
        warn('read_smtc failed', error)
        return null
      }
      const body = musicBody(smtc)
      if (!body) {
        state.musicErrors += 1
        warn('read_smtc returned no session', new Error(String(smtc?.error || 'unknown')))
        return null
      }
      try {
        await postJson(COMPANION_MUSIC_URL, body)
      } catch (error) {
        state.musicErrors += 1
        warn('companion/music POST failed', error)
        return null
      }
      state.musicPosts += 1
      state.lastMusicAt = now()
      state.lastMusic = body.title ? body : null
      return body
    } finally {
      musicInFlight = false
    }
  }

  async function pollForeground() {
    if (!state.started) return null
    state.dndPolls += 1
    let foreground = null
    try {
      foreground = typeof invoke === 'function' ? await invoke('read_foreground') : null
    } catch (error) {
      state.dndErrors += 1
      warn('read_foreground failed', error)
      return null
    }
    const body = dndBody(foreground)
    if (!body) {
      state.dndErrors += 1
      warn('read_foreground returned no facts', new Error(String(foreground?.error || 'unknown')))
      return null
    }
    try {
      await postJson(COMPANION_DND_URL, body)
    } catch (error) {
      state.dndErrors += 1
      warn('companion/dnd POST failed', error)
      return null
    }
    state.dndPosts += 1
    state.lastDndAt = now()
    state.lastDnd = body
    return body
  }

  function syncTimer() {
    if (!state.started) return
    if (!timer) {
      // One timer, two producers: music pauses with the page, foreground/DND
      // must keep running while the shell window is hidden by the fullscreen
      // guard (otherwise the fullscreen fact would expire after TTL).
      timer = setIntervalFn(() => {
        void pollMusic()
        void pollForeground()
      }, intervalMs)
      void pollMusic()
      void pollForeground()
    }
  }

  /**
   * Pause/resume the music poll (page hidden or shell window hidden). The DND
   * poll deliberately keeps running: fullscreen is exactly when the window is
   * hidden, and its freshness must not lapse.
   */
  function setActive(value) {
    const next = Boolean(value)
    if (!state.started) {
      state.active = next
      return state.active
    }
    if (next === state.active) return state.active
    state.active = next
    syncTimer()
    if (next) {
      void pollMusic()
      void pollForeground()
    }
    return state.active
  }

  function start() {
    if (state.started) return true
    state.started = true
    state.active = Boolean(isActive())
    if (typeof bus?.on !== 'function') {
      warn('bus unavailable; screen.request will be ignored')
    } else {
      const off = bus.on('screen.request', data => { void handleScreenRequest(data) })
      if (typeof off === 'function') unsubscribers.push(off)
    }
    syncTimer()
    return true
  }

  function stop() {
    if (!state.started) return
    state.started = false
    if (timer) {
      clearIntervalFn(timer)
      timer = 0
    }
    for (const off of unsubscribers.splice(0)) {
      try { off() } catch {}
    }
  }

  function snapshot() {
    return {
      ...state,
      intervalMs,
      musicInFlight,
      lastMusic: state.lastMusic ? { ...state.lastMusic } : null,
      lastDnd: state.lastDnd ? { ...state.lastDnd } : null,
    }
  }

  return {
    start,
    stop,
    setActive,
    handleScreenRequest,
    pollMusic,
    pollForeground,
    snapshot,
    get active() { return state.active },
  }
}

function targetIsUi(target) {
  try {
    return Boolean(target && typeof target.closest === 'function' && target.closest(UI_TARGET_SELECTOR))
  } catch {
    return false
  }
}

/**
 * Dispatch a synthetic `pointermove` **on the window itself** for the Tauri
 * `fatfish://cursor` bridge.
 *
 * The old code dispatched on `document.elementFromPoint()`; on real Windows the
 * capture-phase listeners saw it but the Stage's bubble-phase `useHoverZone`
 * listener did not update (a capture listener in between can swallow the
 * bubble, and a real desktop window is `pointer-events:none` for most of its
 * area anyway). A `Window` target reaches both capture and bubble listeners.
 *
 * UI targets are still excluded: if the topmost element at (x,y) is a button or
 * other chrome, we skip the synthetic move instead of hovering the stage under
 * the cursor. Returns the event (or null) for tests/diagnostics.
 */
export function dispatchSyntheticPointerMove({ win = null, doc = null, x, y } = {}) {
  if (!win || !doc) return null
  const px = Number(x)
  const py = Number(y)
  if (!Number.isFinite(px) || !Number.isFinite(py)) return null
  const topmost = typeof doc.elementFromPoint === 'function' ? doc.elementFromPoint(px, py) : null
  if (topmost && targetIsUi(topmost)) return null
  const Ctor = typeof win.PointerEvent === 'function' ? win.PointerEvent : win.MouseEvent
  if (typeof Ctor !== 'function') return null
  let event
  try {
    event = new Ctor('pointermove', {
      bubbles: true,
      cancelable: true,
      composed: true,
      clientX: px,
      clientY: py,
      pointerId: 1,
      pointerType: 'mouse',
      isPrimary: true,
      buttons: 0,
    })
  } catch {
    return null
  }
  try {
    win.dispatchEvent(event)
  } catch {
    return null
  }
  return event
}

/* ------------------------------------------------------------------ */
/* boot                                                                */
/* ------------------------------------------------------------------ */

/**
 * Boot the desktop page. Resolves with the diagnostics handle; never rejects
 * for a recoverable failure (auth/info/model/SSE) — those show the retryable
 * error layer instead of a white page.
 *
 * @param {{win?: object, doc?: object}} [options]
 */
export async function bootDesktop(options = {}) {
  const win = options.win || (typeof window !== 'undefined' ? window : null)
  const doc = options.doc || (typeof document !== 'undefined' ? document : null)
  if (!win || !doc) throw new Error('desktop-stage: browser globals are missing')
  if (win.__FATFISH_DESKTOP__) return win.__FATFISH_DESKTOP__

  const now = () => Date.now()
  // R10 M6: set before any request so every network helper can stand down.
  const offlineConfig = resolveOfflineConfig(win)
  let offlineMode = offlineConfig.enabled
  const domReady = doc.getElementById('root')
  const errorEls = {
    root: doc.getElementById('fatfish-error'),
    title: doc.getElementById('fatfish-error-title'),
    message: doc.getElementById('fatfish-error-message'),
    hint: doc.getElementById('fatfish-error-hint'),
    retry: doc.getElementById('fatfish-retry'),
  }
  const statusEl = doc.getElementById('fatfish-status')
  // Declared before `handle` so `handle.snapshot()` is safe at any boot stage.
  let companionBridge = null

  const handle = {
    state: 'booting',
    protocol: null,
    info: null,
    sessionId: null,
    scale: 1,
    pendingScale: null,
    perf: DEFAULT_PERF,
    fpsCap: DEFAULT_PERF.activeFPS,
    manualFps: 0,
    // R10 §4: the tray tier owns the cap; `null` means no tier (legacy host).
    tier: null,
    tierFps: 0,
    // R10 P2-C: the desktop panel lives in this page (`dataset.fatfishPanel`).
    panelOpen: false,
    // R10 P3-B: compact (picture-in-picture) while a video is fullscreen.
    compact: false,
    // R10 M6: bundled offline stage (no host, local model/core).
    offline: false,
    // R10 P2-B: last `call` frame (SSE); the panel/HUD read the 1 Hz poll too.
    lastCall: null,
    // Companion 2.0: 上一帧 call state + 最近一次「成体」动画证据。
    mirroredCallState: null,
    callRevealAt: 0,
    callRevealFrom: null,
    // Companion 2.0: where that frame came from + the HUD's current view.
    callSource: null,
    callAt: 0,
    callPollErrors: 0,
    callHud: { visible: false, phase: 'idle', state: 'idle', label: '', source: null, updatedAt: 0 },
    busStatus: 'idle',
    windowShown: true,
    // Companion 2.0 · hidden = stopped: the page's single pause switch.
    stagePaused: false,
    pauseReason: null,
    maskSource: 'none',
    maskAt: 0,
    maskCount: 0,
    maskFallback: null,
    fitted: 0,
    resizeFits: 0,
    reauthDead: false,
    lastFit: null,
    lastStageState: null,
    drags: 0,
    wheelCommits: 0,
    cursorEvents: 0,
    textFrames: 0,
    lastText: '',
    lastTextAt: 0,
    lastTextLen: 0,
    lastSpeechPhase: '',
    lastPlanSource: null,
    hoverZone: null,
    hoverSyncAt: 0,
    interactionsPosted: 0,
    invokeErrors: 0,
    lastInvokeError: null,
    errors: [],
    lastError: null,
    bridge: { available: false, hasInvoke: false, hasListen: false },
    snapshot() {
      return {
        state: handle.state,
        protocol: handle.protocol,
        hostId: handle.info?.hostId ?? null,
        label: handle.info?.label ?? null,
        stageVersion: handle.info?.stageVersion ?? null,
        sessionId: handle.sessionId,
        scale: handle.scale,
        pendingScale: handle.pendingScale,
        fpsCap: handle.fpsCap,
        tier: handle.tier,
        tierFps: handle.tierFps,
        panelOpen: handle.panelOpen,
        compact: handle.compact,
        offline: handle.offline === true,
        lastCall: handle.lastCall,
        callSource: handle.callSource,
        callAt: handle.callAt,
        callPollErrors: handle.callPollErrors,
        callRevealAt: handle.callRevealAt,
        callRevealFrom: handle.callRevealFrom,
        callHud: { ...handle.callHud },
        busStatus: handle.busStatus,
        windowShown: handle.windowShown,
        stagePaused: handle.stagePaused,
        pauseReason: handle.pauseReason,
        // Companion 2.0 evidence: which background loops are alive right now.
        timers: {
          mask: Boolean(maskInterval),
          hover: Boolean(hoverSyncTimer),
          fps: Boolean(fpsTimer),
          windowPause: Boolean(windowPauseTimer),
          callHud: Boolean(callHudTimer),
          callPoll: Boolean(callPollTimer),
        },
        companion: companionBridge ? companionBridge.snapshot() : null,
        maskSource: handle.maskSource,
        maskAt: handle.maskAt,
        maskCount: handle.maskCount,
        maskFallback: handle.maskFallback,
        fitted: handle.fitted,
        resizeFits: handle.resizeFits,
        refitBudget: refitBudget.snapshot(),
        reauthDead: handle.reauthDead,
        lastFit: handle.lastFit,
        lastStageState: handle.lastStageState,
        drags: handle.drags,
        wheelCommits: handle.wheelCommits,
        cursorEvents: handle.cursorEvents,
        textFrames: handle.textFrames,
        lastText: handle.lastText,
        lastTextAt: handle.lastTextAt,
        lastTextLen: handle.lastTextLen,
        lastSpeechPhase: handle.lastSpeechPhase,
        lastPlanSource: handle.lastPlanSource,
        hostPlan: Boolean(liveState.plan),
        hoverZone: handle.hoverZone,
        hoverSyncAt: handle.hoverSyncAt,
        interactionsPosted: handle.interactionsPosted,
        invokeErrors: handle.invokeErrors,
        lastInvokeError: handle.lastInvokeError,
        bridge: { ...handle.bridge },
        errors: handle.errors.slice(-5),
        lastError: handle.lastError,
        stageStatus: doc.getElementById('live2d-fatfish-stage')?.dataset?.status || null,
        tapCount: doc.getElementById('live2d-fatfish-stage')?.dataset?.tapCount || null,
        lastTapRegion: doc.getElementById('live2d-fatfish-stage')?.dataset?.lastTapRegion || null,
      }
    },
  }
  win.__FATFISH_DESKTOP__ = handle
  doc.documentElement.dataset.fatfishDesktop = 'booting'

  /* ---------------- diagnostics / error layer ---------------- */

  let retryAction = () => {
    try { win.location.reload() } catch {}
  }
  let statusTimer = 0

  function setStatus(text, tone = 'info', ms = 0) {
    if (!statusEl) return
    win.clearTimeout(statusTimer)
    if (!text) {
      statusEl.textContent = ''
      statusEl.dataset.visible = 'false'
      return
    }
    statusEl.textContent = text
    statusEl.dataset.tone = tone
    statusEl.dataset.visible = 'true'
    if (ms > 0) {
      statusTimer = win.setTimeout(() => setStatus(''), ms)
    }
  }

  function showError({ title, message, hint = '', key = null, retry = true, soft = null }) {
    const entry = { key, title, message, hint, at: now() }
    handle.errors.push(entry)
    if (handle.errors.length > 20) handle.errors.splice(0, handle.errors.length - 20)
    handle.lastError = entry
    doc.documentElement.dataset.fatfishError = key || 'error'
    if (!errorEls.root) return
    if (errorEls.title) errorEls.title.textContent = title
    if (errorEls.message) errorEls.message.textContent = message
    if (errorEls.hint) {
      errorEls.hint.textContent = hint
      errorEls.hint.hidden = !hint
    }
    if (errorEls.retry) errorEls.retry.hidden = !retry
    errorEls.root.dataset.visible = 'true'
    errorEls.root.dataset.key = key || 'error'
    retryAction = typeof soft === 'function' ? soft : () => { try { win.location.reload() } catch {} }
    win.console?.error?.(`[fatfish-desktop] ${title}: ${message}`)
  }

  function clearError(key = null) {
    if (key && handle.lastError && handle.lastError.key !== key) return
    handle.lastError = null
    delete doc.documentElement.dataset.fatfishError
    if (errorEls.root) {
      errorEls.root.dataset.visible = 'false'
      delete errorEls.root.dataset.key
    }
  }

  if (errorEls.retry) {
    errorEls.retry.addEventListener('click', () => {
      const action = retryAction
      clearError()
      try { action() } catch (error) { win.console?.warn?.(`[fatfish-desktop] retry failed: ${String(error?.message || error)}`) }
    })
  }

  /* ---------------- desktop bridge (Tauri global API) ---------------- */

  const runtime = { invoke: null, listen: null, unlistenCursor: null }

  function detectBridge() {
    const api = win.__TAURI__ || null
    const core = api && api.core ? api.core : null
    const internals = win.__TAURI_INTERNALS__ || null
    // Tauri 2's global API exposes `invoke` on `__TAURI__.core` (the top-level
    // `__TAURI__.invoke` of v1 is gone) and the low-level bridge keeps it on
    // `__TAURI_INTERNALS__`. Accept all three so a build/config drift cannot
    // silently disable the desktop bridge (found on the Windows v2 test).
    const invoke = typeof api?.invoke === 'function'
      ? api.invoke.bind(api)
      : typeof core?.invoke === 'function'
        ? core.invoke.bind(core)
        : typeof internals?.invoke === 'function'
          ? internals.invoke.bind(internals)
          : null
    const listen = api?.event && typeof api.event.listen === 'function' ? api.event.listen.bind(api.event) : null
    runtime.invoke = invoke
    runtime.listen = listen
    handle.bridge = { available: Boolean(invoke && listen), hasInvoke: Boolean(invoke), hasListen: Boolean(listen) }
    return handle.bridge
  }

  const invokeWarnAt = new Map()
  function warnInvoke(command, error) {
    const at = now()
    const next = invokeWarnAt.get(command) || 0
    if (at < next) return
    invokeWarnAt.set(command, at + 60000)
    const text = String(error?.message || error || 'unknown error')
    win.console?.warn?.(`[fatfish-desktop] invoke('${command}') failed: ${text}`)
    if (handle.invokeErrors <= 3) setStatus(`桌面桥调用失败：${command}`, 'warn', 4000)
  }

  async function safeInvoke(command, args) {
    if (!runtime.invoke) {
      warnInvoke(command, new Error('desktop bridge unavailable'))
      return null
    }
    try {
      return await runtime.invoke(command, args)
    } catch (error) {
      handle.invokeErrors += 1
      handle.lastInvokeError = `${command}: ${String(error?.message || error)}`
      warnInvoke(command, error)
      return null
    }
  }

  function retryBridge() {
    detectBridge()
    if (handle.bridge.available) {
      clearError('bridge')
      void startCursorBridge()
      startHoverSync()
      requestForceMask(0)
      return
    }
    const missing = []
    if (!handle.bridge.hasInvoke) missing.push('window.__TAURI__.core.invoke')
    if (!handle.bridge.hasListen) missing.push('window.__TAURI__.event.listen')
    showError({
      key: 'bridge',
      title: '桌面桥仍不可用',
      message: `重新检测失败：${missing.join('、') || 'window.__TAURI__'} 仍未注入。舞台仍会渲染，但窗口适配、蒙版与拖动不会生效。`,
      hint: '需要 tauri.conf 的 app.withGlobalTauri=true，且壳的 capabilities/remote.json 对远程页面授权 core:default / core:event:default。',
      retry: true,
      soft: retryBridge,
    })
  }

  detectBridge()
  if (!handle.bridge.available) {
    const missing = []
    if (!handle.bridge.hasInvoke) missing.push('window.__TAURI__.core.invoke')
    if (!handle.bridge.hasListen) missing.push('window.__TAURI__.event.listen')
    showError({
      key: 'bridge',
      title: '桌面桥不可用',
      message: `桌面桥不可用：壳的远程 IPC capability 未生效（缺少 ${missing.join('、') || 'window.__TAURI__'}）。舞台仍会渲染，但窗口适配、蒙版与拖动不会生效。`,
      hint: '需要 tauri.conf 的 app.withGlobalTauri=true，且壳的 capabilities/remote.json 对远程页面授权 core:default / core:event:default。',
      retry: true,
      soft: retryBridge,
    })
  }

  /* ---------------- auth + info handshake ---------------- */

  // P2-6: the bind token lives in page memory only (never localStorage, never
  // logged, never re-appended to the URL). A 12h desktop cookie that expires
  // while the shell is open can therefore be renewed by POST /auth once more.
  let bindToken = null
  let reauthPromise = null
  let reauthDead = false

  /** POST /auth with the in-memory token (never echoes it anywhere). */
  function postAuth() {
    return win.fetch(AUTH_URL, {
      method: 'POST',
      headers: { authorization: `Bearer ${bindToken}` },
      credentials: 'same-origin',
      cache: 'no-store',
    })
  }

  function stopEventStream() {
    try { bus?.close?.() } catch {}
  }

  /** Permanent 401: stop reconnecting and ask the user to restart the shell. */
  function requireRebind(detail) {
    if (reauthDead) return
    reauthDead = true
    handle.reauthDead = true
    stopEventStream()
    showError({
      key: 'rebind',
      title: '需要重新绑定（重启壳）',
      message: `桌面绑定已过期或失效：${detail}。页面已停止重连，避免无限 401 循环。`,
      hint: 'bind token 只保留在页面内存中；重启桌面壳会用 #t= 重新注入 token。',
      retry: false,
    })
  }

  /**
   * Renew the desktop cookie once with the in-memory token. Returns false when
   * there is no token, the host rejects it (→ rebind layer, no more retries), or
   * the network is down (→ caller keeps the ordinary reconnect behaviour).
   */
  async function reauthenticate(detail) {
    if (reauthDead) return false
    if (!bindToken) {
      requireRebind(`${detail}（页面内存中没有 bind token）`)
      return false
    }
    if (reauthPromise) return reauthPromise
    reauthPromise = (async () => {
      try {
        const response = await postAuth()
        if (!response.ok) {
          requireRebind(`${detail}（重新 POST /auth 返回 HTTP ${response.status}）`)
          return false
        }
        clearError('auth')
        clearError('rebind')
        setStatus('桌面绑定已续期', 'info', 2500)
        return true
      } catch (error) {
        // A network failure is not proof of an expired cookie: let the normal
        // SSE/backoff path keep trying.
        win.console?.warn?.(`[fatfish-desktop] re-auth failed (network): ${String(error?.message || error)}`)
        return false
      } finally {
        reauthPromise = null
      }
    })()
    return reauthPromise
  }

  /** /info is the cheapest authenticated probe; EventSource hides its 401. */
  async function probeInfoStatus() {
    try {
      const response = await win.fetch(INFO_URL, { cache: 'no-store', credentials: 'same-origin' })
      return response.status
    } catch {
      return null
    }
  }

  async function authenticateFromHash() {
    let token = null
    try {
      const hash = String(win.location && win.location.hash || '')
      const match = /(?:^#|&)t=([^&]+)/.exec(hash)
      if (match) token = decodeURIComponent(match[1])
    } catch {
      token = null
    }
    if (!token) return true // no fragment: an existing bind cookie may still work
    let response
    try {
      response = await win.fetch(AUTH_URL, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}` },
        credentials: 'same-origin',
        cache: 'no-store',
      })
    } catch (error) {
      showError({
        key: 'auth',
        title: '桌面绑定失败',
        message: `无法连接宿主绑定接口：${String(error?.message || error)}`,
        hint: '确认 host 正在运行并监听本机端口。点击重试会重新执行绑定。',
      })
      return false
    }
    if (!response.ok) {
      showError({
        key: 'auth',
        title: '桌面绑定失败',
        message: response.status === 401
          ? '宿主拒绝了 bind token（HTTP 401）。壳注入的 #t= 可能过期或与 host 配置不一致。'
          : `宿主拒绝绑定（HTTP ${response.status}）。`,
        hint: '检查 host 的 desktop.bindToken / desktop-token 文件与壳注入的 token 是否一致。',
      })
      return false
    }
    bindToken = token
    try {
      win.history.replaceState(null, '', win.location.pathname + win.location.search)
    } catch {}
    clearError('auth')
    return true
  }

  async function loadInfo() {
    const readInfo = () => win.fetch(INFO_URL, { cache: 'no-store', credentials: 'same-origin' })
    let response
    try {
      response = await readInfo()
    } catch (error) {
      showError({
        key: 'info',
        title: '宿主信息不可用',
        message: `GET /desktop/live2d/info 失败：${String(error?.message || error)}`,
        hint: '确认 host 在线；点击重试会重新绑定并读取 info。',
      })
      return null
    }
    if (response.status === 401) {
      // P2-6: the bind cookie expired (12h) — renew once from page memory.
      const renewed = await reauthenticate('GET /info 401')
      if (renewed) {
        try {
          response = await readInfo()
        } catch (error) {
          showError({
            key: 'info',
            title: '宿主信息不可用',
            message: `重新绑定后 GET /desktop/live2d/info 仍失败：${String(error?.message || error)}`,
            hint: '确认 host 在线；点击重试会重新绑定并读取 info。',
          })
          return null
        }
      }
    }
    if (!response.ok) {
      if (response.status === 401) {
        requireRebind('GET /info 仍返回 401')
        return null
      }
      showError({
        key: 'info',
        title: '宿主信息不可用',
        message: `宿主信息请求被拒绝（HTTP ${response.status}）。`,
        hint: '检查 desktop.enabled 与 Origin 配置。',
      })
      return null
    }
    let info = null
    try {
      info = await response.json()
    } catch (error) {
      showError({ key: 'info', title: '宿主信息损坏', message: `info 不是合法 JSON：${String(error?.message || error)}` })
      return null
    }
    handle.protocol = info?.protocol ?? null
    handle.info = info
    handle.perf = normalizePerf(info?.perf)
    handle.fpsCap = currentFps()
    doc.documentElement.dataset.fatfishFps = String(handle.fpsCap)
    if (info?.hostId) doc.documentElement.dataset.fatfishHost = String(info.hostId)
    if (info?.stageVersion != null) doc.documentElement.dataset.fatfishStageVersion = String(info.stageVersion)
    if (info?.protocol !== DESKTOP_PROTOCOL) {
      showError({
        key: 'protocol',
        title: '宿主协议不匹配',
        message: `需要 protocol=${DESKTOP_PROTOCOL}，宿主返回 ${info?.protocol == null ? '缺失' : info.protocol}。拒绝挂载以避免半兼容状态。`,
        hint: '升级 host 插件到桌面鱼 v2，或把桌面壳降级到匹配版本。',
      })
      return null
    }
    clearError('info')
    clearError('protocol')
    return info
  }

  /* ---------------- stage module + stores ---------------- */

  let liveState = { sessionId: null, text: '', done: true, seq: 0, supported: true, lastType: '' }
  let Stores = null
  let Stage = null
  let React = null
  let ReactDOM = null
  let root = null
  let stageNode = null
  let lastActivityAt = now()
  let sessionId = null

  const sessionStore = {
    value: { projectionsBySession: {} },
    listeners: new Set(),
    subscribe(fn) {
      if (typeof fn !== 'function') return () => {}
      sessionStore.listeners.add(fn)
      return () => sessionStore.listeners.delete(fn)
    },
    snapshot() {
      return sessionStore.value
    },
    setProjection(id, projection) {
      if (!id) return
      const previous = sessionStore.value.projectionsBySession?.[id]?.values?.['live2d.performance']
      if (previous === projection) return
      const next = { ...sessionStore.value.projectionsBySession }
      next[id] = { values: { 'live2d.performance': projection } }
      sessionStore.value = { projectionsBySession: next }
      for (const fn of [...sessionStore.listeners]) {
        try { fn() } catch (error) { win.console?.warn?.(`[fatfish-desktop] session listener failed: ${String(error?.message || error)}`) }
      }
    },
  }

  function useSessions(selector) {
    React.useSyncExternalStore(
      sessionStore.subscribe,
      () => selector(sessionStore.value),
      () => selector(EMPTY_SESSIONS),
    )
  }
  const EMPTY_SESSIONS = { projectionsBySession: {} }

  const source = {
    live() { return liveState },
    projection(id) {
      if (!id) return null
      return sessionStore.value.projectionsBySession?.[id]?.values?.['live2d.performance'] ?? null
    },
  }

  function setLive(patch = {}) {
    liveState = nextDesktopLiveState(liveState, {
      sessionId: sessionId || liveState.sessionId || null,
      ...patch,
    })
    // AC5: Stage subscribes to this store unconditionally, even when it reads
    // `source.live()` — setting it is what makes the bubble re-render with the
    // accumulated text.
    try { Stores?.liveText?.set({ ...liveState }) } catch {}
  }

  /**
   * R10 M1 §6: expose the most recent line on `document.documentElement` so an
   * acceptance driver (CDP / shell) can read it without poking React state:
   * `data-fatfish-last-text` and `data-fatfish-last-text-at` (epoch ms).
   */
  function exposeLastText(value, at) {
    handle.lastText = typeof value === 'string' ? value : ''
    handle.lastTextAt = Number.isFinite(at) ? at : now()
    const root = doc?.documentElement
    if (!root || !root.dataset) return
    root.dataset.fatfishLastText = handle.lastText
    root.dataset.fatfishLastTextAt = String(handle.lastTextAt)
  }

  let cueCount = 0
  function applyCueToStore(cue) {
    if (!cue || !sessionId) return
    cueCount += 1
    const stamped = { ...cue, at: Number.isFinite(cue.at) ? cue.at : now() }
    sessionStore.setProjection(sessionId, { lastCue: stamped, lastAccepted: stamped, cueCount })
  }

  async function loadStageModule() {
    try {
      await import('./client.js')
    } catch (error) {
      // The shipped page is one bundle whose banner publishes
      // `window.__FATFISH_DESKTOP_EXPORTS__`; there this dynamic import cannot
      // fail. It only can when a host booted the page with the stage exports
      // already injected (dev/plain-script, harnesses) — keep mounting then,
      // but never paper over a real bundle failure (no exports global).
      if (!win.__FATFISH_DESKTOP_EXPORTS__) {
        showError({
          key: 'bundle',
          title: '舞台模块加载失败',
          message: `client.js 加载失败：${String(error?.message || error)}`,
          hint: '运行 node scripts/build-desktop-stage.mjs 重新构建 lib/desktop-stage.js。',
        })
        return false
      }
      win.console?.warn?.(
        `[fatfish-desktop] client.js import failed; using the injected stage exports (${String(error?.message || error)})`,
      )
    }
    React = win.React
    ReactDOM = win.ReactDOM
    const exported = win.__FATFISH_DESKTOP_EXPORTS__ || {}
    Stage = exported.Stage
    Stores = exported.Stores
    if (!React?.createElement || typeof ReactDOM?.createRoot !== 'function') {
      showError({
        key: 'react',
        title: 'React 运行时缺失',
        message: 'window.React / window.ReactDOM（React 18 createRoot）未注入；desktop-stage.html 应内联 React UMD。',
      })
      return false
    }
    if (typeof Stage !== 'function' || !Stores?.activeSession) {
      showError({
        key: 'stage-export',
        title: '舞台导出缺失',
        message: 'client.js 没有导出 Stage/Stores；检查构建 banner 是否提供了 module/exports/require。',
      })
      return false
    }
    return true
  }

  /* ---------------- window scale / fit ---------------- */

  let fitTimer = 0
  let resizeTimer = 0
  let suppressResizeUntil = 0
  const refitBudget = createRefitBudget({ windowMs: REFIT_WINDOW_MS, max: REFIT_MAX })
  let forceMaskOnce = false
  let forceMaskTimer = 0

  function requestForceMask(delay = 0) {
    win.clearTimeout(forceMaskTimer)
    if (delay > 0) {
      forceMaskTimer = win.setTimeout(() => { forceMaskOnce = true }, delay)
    } else {
      forceMaskOnce = true
    }
  }

  function windowMatches(size) {
    const w = Number(win.innerWidth)
    const h = Number(win.innerHeight)
    return Number.isFinite(w) && Number.isFinite(h) &&
      Math.abs(w - size.width) <= 2 && Math.abs(h - size.height) <= 2
  }

  async function applyFit(reason) {
    // §P3-B: compact owns the window geometry; UI fits must wait until it ends.
    if (compact.compact) return null
    const nextScale = clampDesktopScale(handle.pendingScale ?? handle.scale)
    const size = desktopFitSize(nextScale)
    handle.scale = nextScale
    handle.pendingScale = null
    handle.wheelCommits = reason === 'wheel' ? handle.wheelCommits + 1 : handle.wheelCommits
    // Any resize caused by our own fit must not re-enter the observer.
    suppressResizeUntil = now() + RESIZE_QUIET_MS
    const result = await safeInvoke('fit_window', { width: size.width, height: size.height })
    handle.fitted += 1
    handle.lastFit = { at: now(), reason, size, scale: nextScale, result }
    await safeInvoke('set_stage_scale', { scale: nextScale })
    // Resize changed the canvas/bounds: the previous mask rect is stale.
    requestForceMask(FORCE_MASK_DELAY_MS)
    doc.documentElement.dataset.fatfishScale = String(nextScale)
    return result
  }

  function scheduleFit(reason) {
    win.clearTimeout(fitTimer)
    fitTimer = win.setTimeout(() => {
      fitTimer = 0
      void applyFit(reason)
    }, FIT_DEBOUNCE_MS)
  }

  function onWheel(event) {
    // §P3-B: no wheel scaling while compact (the shell owns the small window).
    if (!event || event.ctrlKey || compact.compact) return
    if (targetIsUi(event.target)) return
    event.preventDefault?.()
    event.stopPropagation?.()
    event.stopImmediatePropagation?.()
    const base = handle.pendingScale ?? handle.scale
    const next = nextDesktopScale(base, event.deltaY)
    handle.pendingScale = next
    handle.lastActivityAt = now()
    scheduleFit('wheel')
  }

  function startFitObservers() {
    const loop = () => {
      // Our own fit just resized the window: ignore the echo.
      if (now() < suppressResizeUntil) return
      // Sliding window instead of a permanent one-shot: monitor/DPI/taskbar
      // changes later in the session can re-fit, at a bounded rate.
      if (!refitBudget.allow()) return
      const target = desktopFitSize(handle.scale)
      if (windowMatches(target)) return
      win.clearTimeout(resizeTimer)
      resizeTimer = win.setTimeout(() => {
        resizeTimer = 0
        if (now() < suppressResizeUntil) return
        if (!refitBudget.allow()) return
        if (windowMatches(desktopFitSize(handle.scale))) return
        refitBudget.note()
        handle.resizeFits += 1
        void applyFit('resize')
      }, RESIZE_DEBOUNCE_MS)
    }
    const Observer = win.ResizeObserver
    if (typeof Observer === 'function') {
      try {
        const observer = new Observer(loop)
        observer.observe(doc.documentElement)
        handle.resizeObserver = true
      } catch {}
    }
    win.visualViewport?.addEventListener?.('resize', loop)
    win.addEventListener('resize', loop)
  }

  /* ---------------- alpha mask loop ---------------- */

  let maskInterval = 0
  let maskDiagLogged = false

  /**
   * The renderer mask is exposed by B1 as `__FATFISH_DEBUG__.mask(force)`.
   * The old `__FATFISH_DEBUG__.renderer()` returns a snapshot, so it is only
   * accepted when a build exposes the renderer object itself.
   */
  function readRendererMask(force) {
    const debug = win.__FATFISH_DEBUG__
    if (!debug) return null
    if (typeof debug.mask === 'function') {
      try {
        const mask = debug.mask(force)
        if (mask) {
          handle.maskSource = 'debug.mask'
          return mask
        }
      } catch (error) {
        warnInvoke('mask', error)
      }
    }
    try {
      const renderer = debug.renderer?.()
      if (renderer && typeof renderer.getAlphaMask === 'function') {
        const mask = renderer.getAlphaMask(force)
        if (mask) {
          handle.maskSource = 'renderer.getAlphaMask'
          return mask
        }
      }
    } catch (error) {
      warnInvoke('mask-renderer', error)
    }
    return null
  }

  /**
   * Diagnostic-only canvas sampling (never feeds `update_mask`): it proves the
   * canvas is readable when `__FATFISH_DEBUG__.mask` is missing, and gives the
   * verifier a concrete reason in the error/log. Production hit-testing must
   * come from the renderer mask per WBS §3.2.
   */
  function sampleMaskDiagnostic() {
    try {
      const canvas = doc.querySelector('#live2d-fatfish-stage canvas')
      if (!canvas || !canvas.width || !canvas.height) return null
      const width = Math.max(1, Math.round(Math.min(180, canvas.width)))
      const ratio = width / Math.max(1, canvas.width)
      const height = Math.max(1, Math.round(canvas.height * ratio))
      const off = doc.createElement('canvas')
      off.width = width
      off.height = height
      const ctx = off.getContext('2d', { willReadFrequently: true })
      if (!ctx) return null
      ctx.drawImage(canvas, 0, 0, width, height)
      const data = ctx.getImageData(0, 0, width, height).data
      let opaque = 0
      for (let i = 0; i < width * height; i += 1) if (data[i * 4 + 3] > 0) opaque += 1
      const rect = canvas.getBoundingClientRect()
      return { width, height, opaque, bounds: { x: rect.left, y: rect.top, width: rect.width, height: rect.height } }
    } catch {
      return null
    }
  }

  function maskTick() {
    // Companion 2.0: a paused stage reads no pixels at all.
    if (doc.hidden || handle.stagePaused === true) return
    const force = forceMaskOnce
    forceMaskOnce = false
    const mask = readRendererMask(force)
    if (mask) {
      const payload = maskPayloadFrom(mask, Number(win.devicePixelRatio) || 1)
      if (payload) {
        handle.maskAt = now()
        handle.maskCount += 1
        void safeInvoke('update_mask', payload)
      }
      return
    }
    if (maskDiagLogged) return
    maskDiagLogged = true
    const fallback = sampleMaskDiagnostic()
    handle.maskFallback = fallback
    win.console?.warn?.(
      '[fatfish-desktop] __FATFISH_DEBUG__.mask(force) is unavailable; alpha hit-testing cannot be fed. ' +
      `Diagnostic canvas sample: ${fallback ? `${fallback.bounds.width}x${fallback.bounds.height} css, opaque=${fallback.opaque}` : 'unreadable'}`,
    )
  }

  function startMaskLoop() {
    if (maskInterval) return
    maskTick()
    maskInterval = win.setInterval(maskTick, MASK_INTERVAL_MS)
  }

  /** Companion 2.0: halt the 4 Hz alpha sampler while the window is hidden. */
  function stopMaskLoop() {
    if (!maskInterval) return false
    win.clearInterval(maskInterval)
    maskInterval = 0
    return true
  }

  /* ---------------- cursor bridge (passthrough) ---------------- */

  let lastCursor = { x: 0, y: 0 }

  function syntheticPointerMove(x, y) {
    if (doc.hidden || handle.stagePaused === true) return
    dispatchSyntheticPointerMove({ win, doc, x, y })
  }

  /* ---------------- hover fallback (passthrough) ---------------- */

  // `useHoverZone` listens on window bubble; even with the window-target fix a
  // future capture listener could still stop the bubble. As a belt-and-braces
  // path the page samples `__FATFISH_DEBUG__.region(x,y)` at 5 Hz and drives
  // the same `hover(zone)` state machine directly. Only the desktop shell has
  // cursor events, so this timer only runs when the Tauri bridge exists.
  let hoverSyncTimer = 0
  let lastHoverZone = null

  function syncHoverFromCursor() {
    if (doc.hidden || handle.stagePaused === true) return
    const debug = win.__FATFISH_DEBUG__
    if (!debug || typeof debug.region !== 'function') return
    let zone = null
    try {
      const value = debug.region(lastCursor.x, lastCursor.y)
      zone = typeof value === 'string' && value ? value : null
    } catch {
      zone = null
    }
    if (zone === lastHoverZone) return
    lastHoverZone = zone
    handle.hoverZone = zone
    handle.hoverSyncAt = now()
    try {
      debug.hover?.(zone)
    } catch (error) {
      warnInvoke('hover-sync', error)
    }
  }

  function startHoverSync() {
    if (!handle.bridge.available || hoverSyncTimer) return
    hoverSyncTimer = win.setInterval(syncHoverFromCursor, 200)
  }

  /** Companion 2.0: halt the 5 Hz hover sampler while the window is hidden. */
  function stopHoverSync() {
    if (!hoverSyncTimer) return false
    win.clearInterval(hoverSyncTimer)
    hoverSyncTimer = 0
    return true
  }

  async function startCursorBridge() {
    if (!runtime.listen) return false
    if (runtime.unlistenCursor) return true
    try {
      runtime.unlistenCursor = await runtime.listen(CURSOR_EVENT, event => {
        const data = event && typeof event === 'object' && event.payload && typeof event.payload === 'object'
          ? event.payload
          : event
        const x = Number(data?.x)
        const y = Number(data?.y)
        if (!Number.isFinite(x) || !Number.isFinite(y)) return
        lastCursor = { x, y }
        handle.cursorEvents += 1
        syntheticPointerMove(x, y)
      })
      handle.cursorListening = true
      return true
    } catch (error) {
      warnInvoke('cursor-listen', error)
      return false
    }
  }

  /* ---------------- drag + interaction telemetry ---------------- */

  let dragStartedAt = 0

  function onWindowDrag() {
    handle.drags += 1
    dragStartedAt = now()
    lastActivityAt = now()
    void safeInvoke('start_drag')
    // The window may start moving immediately; refresh the mask after it moves.
    requestForceMask(FORCE_MASK_DELAY_MS)
  }

  async function postInteraction(payload, retried = false) {
    // R10 M6: the offline stage has no interaction route; local reactions only.
    if (offlineMode) return null
    try {
      const response = await win.fetch(INTERACTION_URL, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        credentials: 'same-origin',
        cache: 'no-store',
        body: JSON.stringify({ ...payload, at: now(), from: 'desktop' }),
      })
      if (response.status === 401 && !retried) {
        // P2-6: expired cookie → renew once, then replay this report exactly.
        const renewed = await reauthenticate('POST /interaction 401')
        if (!renewed) return
        return postInteraction(payload, true)
      }
      if (!response.ok) throw new Error(`HTTP ${response.status}`)
      handle.interactionsPosted += 1
      if (handle.lastError?.key === 'interaction') clearError('interaction')
    } catch (error) {
      warnInvoke('interaction-post', error)
    }
  }

  function watchStageDom(node) {
    if (!node || typeof win.MutationObserver !== 'function') return
    let lastTapCount = -1
    let lastNotice = ''
    const read = () => {
      const tap = Number(node.dataset.tapCount || 0)
      if (lastTapCount >= 0 && tap > lastTapCount) {
        lastActivityAt = now()
        void postInteraction({ kind: 'tap', zone: node.dataset.lastTapRegion || null, x: lastCursor.x, y: lastCursor.y })
      }
      lastTapCount = tap
      const notice = node.dataset.notice || ''
      if (notice && notice !== lastNotice && ['hover', 'stroke', 'drag'].includes(notice)) {
        lastActivityAt = now()
        void postInteraction({ kind: notice, zone: node.dataset.lastTapRegion || null, x: lastCursor.x, y: lastCursor.y })
      }
      lastNotice = notice
    }
    read()
    const observer = new win.MutationObserver(mutations => {
      for (const mutation of mutations) if (mutation.type === 'attributes') read()
    })
    observer.observe(node, {
      attributes: true,
      attributeFilter: ['data-tap-count', 'data-last-tap-region', 'data-notice'],
    })
    handle.domObserver = true
  }

  /* ---------------- R10 P3-B · compact (picture-in-picture) ---------------- */

  /** Local-only panel state sync (used when the shell/CDP flips it, not the UI). */
  function syncPanelFromShell(open) {
    const next = open === true
    if (next === handle.panelOpen) return false
    handle.panelOpen = next
    doc.documentElement.dataset.fatfishPanel = next ? 'open' : 'closed'
    renderStage()
    return true
  }

  const compact = createCompactApplier({
    invoke: (command, args) => safeInvoke(command, args),
    getScale: () => handle.scale,
    setDataset: value => {
      handle.compact = value === 'on'
      doc.documentElement.dataset.fatfishCompact = value
      renderStage()
    },
    isPanelOpen: () => handle.panelOpen,
    closePanel: async () => {
      syncPanelFromShell(false)
      await safeInvoke('set_panel_mode', { open: false })
    },
    onApplied: () => {
      // A compact resize invalidates the mask rect; refresh it without a fit.
      requestForceMask(FORCE_MASK_DELAY_MS)
      renderStage()
    },
  })

  /** Shell → page: `fatfish://compact {on,reason}` (§P3-B fullscreen PiP). */
  async function startCompactBridge() {
    const listen = win.__TAURI__ && win.__TAURI__.event && win.__TAURI__.event.listen
    if (typeof listen !== 'function') return
    try {
      await listen('fatfish://compact', event => {
        const payload = event && event.payload && typeof event.payload === 'object'
          ? event.payload
          : (event && typeof event === 'object' ? event : {})
        const on = parseCompactEvent(payload)
        if (on === null) return
        void compact.apply(on)
      })
    } catch (error) {
      handle.lastInvokeError = `fatfish://compact listen: ${String(error?.message || error)}`
    }
  }

  /* ---------------- R10 P2-C · desktop panel (same page) ---------------- */

  /**
   * Open/close the desktop panel (§P2-C). The shell command grows the window to
   * 960×680 and suspends per-pixel pass-through; the page only flips its own
   * state and mirrors it in `dataset.fatfishPanel`. No second WebView2 window.
   */
  function setPanel(open) {
    const next = open === true
    // §P3-B: the panel and compact both own the window; leave compact first.
    if (next && compact.compact) void compact.apply(false)
    if (next === handle.panelOpen) {
      doc.documentElement.dataset.fatfishPanel = next ? 'open' : 'closed'
      return next
    }
    handle.panelOpen = next
    doc.documentElement.dataset.fatfishPanel = next ? 'open' : 'closed'
    void safeInvoke('set_panel_mode', { open: next })
    renderStage()
    return next
  }

  /** Shell → page: `fatfish://panel {open:boolean}` (tray "打开面板…"). */
  async function startPanelBridge() {
    const listen = win.__TAURI__ && win.__TAURI__.event && win.__TAURI__.event.listen
    if (typeof listen !== 'function') return
    try {
      await listen('fatfish://panel', event => {
        const payload = event && event.payload && typeof event.payload === 'object' ? event.payload : {}
        setPanel(payload.open === true)
      })
    } catch (error) {
      handle.lastInvokeError = `fatfish://panel listen: ${String(error?.message || error)}`
    }
  }

  /* ---------------- fps policy ---------------- */

  let fpsTimer = 0

  function currentFps() {
    return desktopFpsCap({
      handle,
      // Companion 2.0: hidden = 0. `syncStagePause` owns *when* the stage is
      // paused (shell window hidden → WebView2 may not report `document.hidden`),
      // so the cap can never disagree with the ticker that is actually stopped.
      hidden: handle.stagePaused === true,
      idleMs: now() - lastActivityAt,
      perf: handle.perf || DEFAULT_PERF,
    })
  }

  // §P2-C: Esc closes the panel.
  doc.addEventListener('keydown', event => {
    if (!handle.panelOpen) return
    if (event && event.key === 'Escape') {
      event.preventDefault?.()
      setPanel(false)
    }
  }, true)

  function renderStage() {
    if (!root) return
    root.render(React.createElement(Stage, {
      useSessions,
      source,
      fill: true,
      desktop: true,
      fpsCap: handle.fpsCap,
      onWindowDrag,
      panelOpen: handle.panelOpen,
      onPanelClose: () => setPanel(false),
      // R10 M6: bundled assets when no DSH host exists.
      modelUrl: offlineMode ? offlineConfig.modelUrl : null,
      coreUrl: offlineMode ? offlineConfig.coreUrl : null,
      offline: offlineMode,
    }))
  }

  function syncFps() {
    const next = currentFps()
    // §4 evidence: the tier label and the legacy override are always readable,
    // even when the numeric cap did not change.
    doc.documentElement.dataset.fatfishFpsTier = fpsTierLabel(handle)
    doc.documentElement.dataset.fatfishManualFps = String(handle.manualFps)
    if (next === handle.fpsCap) return
    handle.fpsCap = next
    doc.documentElement.dataset.fatfishFps = String(next)
    renderStage()
  }

  /**
   * R10 §4 migration: the retired 6-item tray persisted `fatfish.manualFps`.
   * A stale value must never cap the stage again (the field FAIL: a leftover
   * "10" kept `data-fatfish-fps=10` after the 3-tier tray shipped).
   */
  function clearLegacyManualFps(announce = false) {
    try {
      const storage = win.localStorage
      if (!storage) return false
      const legacy = storage.getItem('fatfish.manualFps')
      if (legacy == null) return false
      storage.removeItem('fatfish.manualFps')
      if (announce) {
        win.console?.info?.(
          `[fatfish-desktop] removed legacy fatfish.manualFps=${legacy}; the tray fps tier owns the cap`,
        )
      }
      return true
    } catch {
      return false
    }
  }

  /** Apply one shell payload (tier/auto/legacy numeric) and resync the stage. */
  function applyFpsPayload(payload) {
    const result = applyFpsPayloadToHandle(handle, payload)
    if (!result.applied) return result
    if (result.kind === 'tier') clearLegacyManualFps(false)
    syncFps()
    return result
  }

  function startFpsLoop() {
    // Companion 2.0: a page that *itself* reports hidden pauses in the same
    // beat (browser tab / smoke page); the shell window is polled separately.
    doc.addEventListener('visibilitychange', () => {
      syncStagePause()
      syncFps()
    })
    fpsTimer = win.setInterval(syncFps, 1000)
    syncStagePause()
    syncFps()
  }

  /**
   * Tray "帧率档位" (§4): `{mode:'tier', tier, fps}` selects 省电 15 / 均衡 30 /
   * 性能 60; the legacy `{mode:'auto'}` and numeric payloads stay supported.
   *
   * Must be registered *before* `mount()`: the first `report_ready` makes the
   * shell re-send the persisted tier, and a listener attached later would miss
   * it (that race is why a restart could show the wrong cap).
   */
  async function startFpsOverride() {
    // Migration: delete the retired manual override instead of honoring it.
    clearLegacyManualFps(true)
    const listen = win.__TAURI__ && win.__TAURI__.event && win.__TAURI__.event.listen
    if (typeof listen !== 'function') return
    try {
      await listen('fatfish://fps', event => {
        const payload = event && event.payload && typeof event.payload === 'object' ? event.payload : {}
        applyFpsPayload(payload)
      })
    } catch {}
  }

  /* ---------------- shell visibility -> pause/resume ---------------- */

  let windowPauseTimer = 0

  /**
   * Companion 2.0 · the single pause switch ("隐藏 = 停止计算").
   *
   * Inputs: `handle.windowShown` (Tauri `window_state`, polled every 500 ms) and
   * `document.hidden`. The decision itself is pure (`stagePauseState` in
   * perf.js); this function only performs the transition:
   *
   *   pause  → `fpsCap=0` (evidence: `data-fatfish-fps="0"`), page-side work
   *            loops stop, and `fatfish-stage-pause {paused:true}` makes
   *            `Stage` cancel its rAF clock + `renderer.setPaused(true)` stop the
   *            PIXI ticker (physics/mouth/lip-sync included).
   *   resume → `syncFps()` returns to the live tier, then the same event with
   *            `paused:false` restarts the clock, and one forced alpha frame is
   *            pushed in the same beat so the shell's hit test is never stale.
   *
   * Ordering on resume matters: the cap is re-applied *before* the event, so the
   * ticker starts already capped at the current tier instead of at the paused
   * fallback.
   */
  function syncStagePause() {
    const verdict = stagePauseState({
      perf: handle.perf || DEFAULT_PERF,
      windowShown: handle.windowShown,
      docHidden: doc.hidden === true,
    })
    const paused = verdict.paused === true
    const flag = paused ? 'true' : 'false'
    if (doc.documentElement.dataset.fatfishStagePaused !== flag) {
      doc.documentElement.dataset.fatfishStagePaused = flag
      // Also mirror onto the flag `Stage` writes, so diagnostics read the same
      // truth even if the Stage failed to mount.
      doc.documentElement.dataset.fatfishPaused = flag
    }
    if (paused === handle.stagePaused) return paused
    handle.stagePaused = paused
    handle.pauseReason = paused ? verdict.reason : null
    if (paused) {
      stopStageWork()
      dispatchStagePause(paused)
      syncFps()
    } else {
      syncFps()
      startStageWork()
      dispatchStagePause(paused)
    }
    return paused
  }

  function dispatchStagePause(paused) {
    try {
      win.dispatchEvent(new win.CustomEvent('fatfish-stage-pause', {
        detail: { paused, reason: handle.pauseReason },
      }))
      return true
    } catch (error) {
      // `Stage` is the only consumer; losing the event would leave the ticker
      // running, so surface it instead of failing silently.
      win.console?.warn?.(`[fatfish-desktop] fatfish-stage-pause dispatch failed: ${String(error?.message || error)}`)
      return false
    }
  }

  /** Halt every page-owned loop; `Stage` halts its own clock off the event. */
  function stopStageWork() {
    stopMaskLoop()
    stopHoverSync()
    stopCallHud()
    // Nothing reads the call clock while the window is hidden: the fallback
    // poll stops too (it is restarted on resume).
    stopCallPoll()
  }

  /** Restart the loops and force one correct alpha frame immediately. */
  function startStageWork() {
    startCallHud()
    ensureCallPoll()
    if (handle.state !== 'ready' && handle.state !== 'offline') return
    // Resume must not wait for the next 250 ms mask tick, or the shell's hit
    // test stays stale/transparent for up to a quarter second after a show.
    requestForceMask(0)
    if (maskInterval) maskTick()
    else startMaskLoop()
    startHoverSync()
  }

  async function syncWindowPause() {
    if (!handle.bridge || !handle.bridge.hasInvoke) return
    let shown = true
    try {
      let state = await safeInvoke('window_state')
      // v1 command serialises to a JSON string; accept both shapes.
      if (typeof state === 'string') {
        try { state = JSON.parse(state) } catch { state = null }
      }
      if (state && typeof state.visible === 'boolean') shown = state.visible
      // §P3-B / §P2-C fallback: the shell also reports these flags every poll,
      // so a CDP-invoked set_panel_mode/set_compact is reflected in the page.
      if (state && typeof state === 'object') {
        if (typeof state.compact === 'boolean') void compact.apply(state.compact)
        if (typeof state.panelOpen === 'boolean') syncPanelFromShell(state.panelOpen)
      }
    } catch {
      return
    }
    handle.windowShown = shown
    syncStagePause()
  }

  function startWindowPauseLoop() {
    void syncWindowPause()
    windowPauseTimer = win.setInterval(syncWindowPause, 500)
  }

  /* ---------------- Companion 2.0 · call timer HUD ---------------- */

  /**
   * Top-right 92×26 capsule. DOM contract (also the acceptance handle):
   *
   *   <div id="fatfish-call-hud" role="timer" aria-live="off"
   *        aria-label="通话计时" data-fatfish-ui="1"
   *        data-visible="true|false" data-phase="connecting|active|ended|idle"
   *        data-state="<host call.state>">
   *     <span id="fatfish-call-hud-dot" class="fatfish-call-dot"></span>
   *     <span id="fatfish-call-hud-clock" class="fatfish-call-clock">mm:ss</span>
   *   </div>
   *
   * Fixed to the *page* (not the model), `pointer-events:none`, so it can never
   * eat a drag/tap. It has no hang-up button on purpose: the desktop is a
   * display surface, hanging up belongs to the call UI.
   */
  const CALL_HUD_CSS = [
    `@keyframes fatfish-call-breathe{0%,100%{opacity:.35;transform:scale(.8)}50%{opacity:1;transform:scale(1.08)}}`,
    `#${CALL_HUD_ID} .fatfish-call-dot{animation:fatfish-call-breathe ${CALL_DOT_PERIOD} ease-in-out infinite}`,
    `@media (prefers-reduced-motion: reduce){`,
    `#${CALL_HUD_ID} .fatfish-call-dot{animation:none !important;opacity:1;transform:none}`,
    `#${CALL_HUD_ID}{transition:none !important}`,
    `}`,
  ].join('')

  let callHudTimer = 0
  let callHudEl = null
  let callHudClockEl = null
  let callHudStyleReady = false
  let callPollTimer = 0
  let callPollFailures = 0

  function ensureCallHudStyle() {
    if (callHudStyleReady) return
    if (!doc || !doc.head || typeof doc.createElement !== 'function') return
    callHudStyleReady = true
    try {
      if (typeof doc.getElementById === 'function' && doc.getElementById(CALL_HUD_STYLE_ID)) return
      const style = doc.createElement('style')
      style.id = CALL_HUD_STYLE_ID
      style.textContent = CALL_HUD_CSS
      doc.head.appendChild(style)
    } catch {}
  }

  /* ---------------- Companion 2.0 · 接通成体（桌面舞台） ---------------- */

  let callRevealTimer = 0
  let callRevealStyleReady = false

  function ensureCallRevealStyle() {
    if (callRevealStyleReady) return
    if (!doc || !doc.head || typeof doc.createElement !== 'function') return
    callRevealStyleReady = true
    try {
      if (typeof doc.getElementById === 'function' && doc.getElementById(CALL_REVEAL_STYLE_ID)) return
      const style = doc.createElement('style')
      style.id = CALL_REVEAL_STYLE_ID
      style.textContent = CALL_REVEAL_CSS
      doc.head.appendChild(style)
    } catch {}
  }

  function stagePrefersReducedMotion() {
    try {
      const media = typeof win.matchMedia === 'function' ? win.matchMedia('(prefers-reduced-motion: reduce)') : null
      return media?.matches === true
    } catch {
      return false
    }
  }

  /**
   * 给 `#live2d-fatfish-stage` 挂 700ms 的成体动画，到点自己摘掉 class。
   * reduced motion / 舞台不在 / classList 缺失时安静跳过。
   */
  function playCallReveal(from = null) {
    if (stagePrefersReducedMotion()) return false
    const node = typeof doc.getElementById === 'function' ? doc.getElementById('live2d-fatfish-stage') : null
    if (!node || !node.classList || typeof node.classList.add !== 'function') return false
    ensureCallRevealStyle()
    try {
      node.classList.remove(CALL_REVEAL_CLASS)
      node.classList.add(CALL_REVEAL_CLASS)
    } catch {
      return false
    }
    if (callRevealTimer) win.clearTimeout(callRevealTimer)
    callRevealTimer = win.setTimeout(() => {
      callRevealTimer = 0
      try { node.classList.remove(CALL_REVEAL_CLASS) } catch {}
    }, CALL_REVEAL_MS)
    handle.callRevealAt = now()
    handle.callRevealFrom = from
    return true
  }

  function ensureCallHud() {
    if (callHudEl) return callHudEl
    if (!doc || !doc.body || typeof doc.createElement !== 'function') return null
    ensureCallHudStyle()
    let el = typeof doc.getElementById === 'function' ? doc.getElementById(CALL_HUD_ID) : null
    if (!el) {
      el = doc.createElement('div')
      el.id = CALL_HUD_ID
      el.setAttribute?.('role', 'timer')
      el.setAttribute?.('aria-live', 'off')
      el.setAttribute?.('aria-label', '通话计时')
      // Same opt-out as the rest of the chrome: never a passthrough hit target.
      el.setAttribute?.('data-fatfish-ui', '1')
      el.dataset.visible = 'false'
      el.dataset.phase = 'idle'
      el.dataset.state = 'idle'
      el.style.cssText = [
        'position:fixed', 'top:8px', 'right:10px',
        'width:92px', 'height:26px', 'box-sizing:border-box',
        'display:flex', 'align-items:center', 'justify-content:space-between',
        'padding:0 9px', 'border-radius:999px',
        'background:rgba(7,16,25,.78)',
        'border:1px solid rgba(255,255,255,.12)',
        '-webkit-backdrop-filter:blur(8px)', 'backdrop-filter:blur(8px)',
        'color:#E9F2FF',
        'font-family:"PingFang SC","Microsoft YaHei",sans-serif',
        'font-size:13px', 'font-weight:600', 'line-height:1',
        'font-variant-numeric:tabular-nums', 'letter-spacing:.02em',
        'white-space:nowrap', 'overflow:hidden', 'user-select:none',
        'pointer-events:none', 'z-index:40',
        'opacity:0', `transition:opacity ${CALL_HUD_FADE_MS}ms ease`,
      ].join(';')
      const dot = doc.createElement('span')
      dot.id = CALL_HUD_DOT_ID
      dot.className = 'fatfish-call-dot'
      dot.setAttribute?.('aria-hidden', 'true')
      dot.style.cssText = [
        'width:6px', 'height:6px', 'border-radius:999px', 'flex:0 0 auto',
        'background:#FF5C7A', 'box-shadow:0 0 6px rgba(255,92,122,.6)',
      ].join(';')
      const clock = doc.createElement('span')
      clock.id = CALL_HUD_CLOCK_ID
      clock.className = 'fatfish-call-clock'
      clock.textContent = ''
      clock.style.cssText = 'font:inherit;font-variant-numeric:tabular-nums;min-width:0'
      el.appendChild(dot)
      el.appendChild(clock)
      doc.body.appendChild(el)
      callHudClockEl = clock
    } else {
      callHudClockEl = typeof doc.getElementById === 'function' ? doc.getElementById(CALL_HUD_CLOCK_ID) : null
    }
    callHudEl = el
    return el
  }

  function renderCallHud(view) {
    const el = callHudEl
    if (!el) return
    const visible = view.visible === true
    el.dataset.visible = visible ? 'true' : 'false'
    el.dataset.phase = view.phase
    el.dataset.state = view.state || 'idle'
    if (callHudClockEl) callHudClockEl.textContent = visible ? view.label : ''
    try { el.style.opacity = visible ? '1' : '0' } catch {}
    try { el.setAttribute?.('aria-hidden', visible ? 'false' : 'true') } catch {}
    handle.callHud = {
      visible,
      phase: view.phase,
      state: view.state || 'idle',
      label: visible ? view.label : '',
      source: handle.callSource,
      updatedAt: now(),
    }
  }

  let lastAutoShownCall = ''

  /**
   * S1: when the host call enters ringing/active, ask the shell to reveal the
   * fish. This only runs in the desktop stage (web pages have no Tauri bridge),
   * and `show_window` is idempotent; the last state guard avoids a 1 Hz storm.
   */
  function autoShowForCall(call) {
    const state = String(call?.state || '').toLowerCase()
    const callish = state === 'ringing' || state === 'active' || state === 'dialing' || state === 'pending'
    if (!callish) { lastAutoShownCall = ''; return }
    if (lastAutoShownCall === state) return
    lastAutoShownCall = state
    void safeInvoke('show_window')
  }

  /** Recompute one HUD frame from the current host `call` frame. */
  function syncCallHud() {
    const el = ensureCallHud()
    if (!el) return null
    const view = hudViewFor(handle.lastCall, now())
    renderCallHud(view)
    return view
  }

  function startCallHud() {
    // Offline stage: no host, no calls — never mount a timer that cannot tick.
    if (offlineMode) return false
    if (callHudTimer) return true
    if (!ensureCallHud()) return false
    syncCallHud()
    callHudTimer = win.setInterval(syncCallHud, CALL_HUD_TICK_MS)
    return true
  }

  function stopCallHud() {
    if (!callHudTimer) return false
    win.clearInterval(callHudTimer)
    callHudTimer = 0
    return true
  }

  function mirrorCallDataset(call) {
    const root = doc?.documentElement
    if (!root || !root.dataset) return
    const state = call.state || 'idle'
    const previous = handle.mirroredCallState
    handle.mirroredCallState = state
    root.dataset.fatfishCall = state
    root.dataset.fatfishCallSource = handle.callSource || ''
    const live = state === 'active' || state === 'ringing'
    root.dataset.fatfishCallSince = String(live && call.since ? call.since : '')
    // 「先乱码再出现」只在连接 → 接通的转场上播一次；mid-call 重连不重播。
    if (shouldPlayCallReveal(previous, state)) playCallReveal(previous)
  }

  /**
   * Local fallback for the call clock: `GET /desktop/live2d/call`, 1 Hz, only
   * while the SSE bus is not open. Same host clock as `op=session-status`
   * (`callService.state()`), but on the desktop route so the page never needs
   * the Web `/api` login. Three consecutive failures stop the poll (the bus
   * re-opening clears it) instead of hammering a dead host.
   */
  function callPollNeeded() {
    if (offlineMode) return false
    if (typeof win.fetch !== 'function') return false
    // A paused stage reads no clock; `startStageWork` calls `ensureCallPoll`.
    if (handle.stagePaused === true) return false
    return handle.busStatus !== 'open'
  }

  function ensureCallPoll() {
    if (!callPollNeeded()) {
      stopCallPoll()
      return false
    }
    if (callPollTimer) return true
    callPollFailures = 0
    callPollTimer = win.setInterval(pollCallState, CALL_POLL_MS)
    void pollCallState()
    return true
  }

  function stopCallPoll() {
    if (!callPollTimer) return false
    win.clearInterval(callPollTimer)
    callPollTimer = 0
    return true
  }

  async function pollCallState() {
    if (!callPollNeeded()) return null
    try {
      const response = await win.fetch(CALL_STATUS_URL, { credentials: 'same-origin', cache: 'no-store' })
      if (!response || !response.ok) throw new Error(`http-${response?.status || 0}`)
      let body = null
      try { body = await response.json() } catch { body = null }
      const call = callFromStatusPayload(body)
      if (!call) return null
      callPollFailures = 0
      handle.callPollErrors = 0
      handle.callSource = 'poll'
      handle.callAt = now()
      handle.lastCall = call
      autoShowForCall(call)
      mirrorCallDataset(call)
      syncCallHud()
      return call
    } catch (error) {
      callPollFailures += 1
      handle.callPollErrors = callPollFailures
      if (callPollFailures >= CALL_POLL_MAX_FAILURES) {
        stopCallPoll()
        win.console?.warn?.(`[fatfish-desktop] call status poll stopped after ${callPollFailures} failures (${String(error?.message || error)})`)
      }
      return null
    }
  }

  /* ---------------- host bus ---------------- */

  let bus = null

  async function startBus() {
    let createBusClient = null
    try {
      ({ createBusClient } = await import('./bus-client.js'))
    } catch (error) {
      showError({
        key: 'bus',
        title: '事件流模块加载失败',
        message: `bus-client.js 加载失败：${String(error?.message || error)}`,
      })
      return null
    }
    if (typeof createBusClient !== 'function') {
      showError({ key: 'bus', title: '事件流模块缺失', message: 'bus-client.js 没有导出 createBusClient。' })
      return null
    }
    bus = createBusClient({ url: STREAM_URL, logger: win.console })
    handle.bus = bus
    let openedOnce = false
    let sseErrors = 0

    bus.on('status', async ({ status, error }) => {
      handle.busStatus = status
      doc.documentElement.dataset.fatfishBus = status
      // Companion 2.0: without the SSE bus the HUD falls back to the 1 Hz
      // `GET /desktop/live2d/call` poll; an open bus owns the call clock again.
      ensureCallPoll()
      if (status === 'open') {
        openedOnce = true
        sseErrors = 0
        clearError('sse')
        setStatus('')
        void startCursorBridge()
      } else if (status === 'unsupported') {
        showError({
          key: 'sse',
          title: '事件流不可用',
          message: '当前 WebView 不支持 EventSource，无法接收宿主的对话/演出事件。',
          hint: '升级 WebView2 运行时；舞台本地互动仍可工作。',
        })
      } else if (status === 'error' || status === 'reconnecting') {
        if (!reauthDead) {
          // EventSource does not expose the HTTP status. Probe /info: only a
          // 401 means the bind cookie expired and a silent re-auth can help.
          const infoStatus = await probeInfoStatus()
          if (infoStatus === 401) {
            const renewed = await reauthenticate('SSE /stream 401')
            if (renewed) {
              setStatus('绑定已续期，重连事件流…', 'info', 3000)
              try {
                bus?.close?.()
                bus?.connect?.()
              } catch {}
            }
            return
          }
        }
        if (openedOnce) {
          setStatus('事件流重连中…', 'warn')
          return
        }
        sseErrors += 1
        if (sseErrors >= 2) {
          showError({
            key: 'sse',
            title: '事件流断开',
            message: `无法连接宿主事件流（SSE）：${error || status}。`,
            hint: '确认 host 在线且 cookie 未失效；点击重试会重新连接（恢复后也会自动重连）。',
            soft: () => {
              clearError('sse')
              try { bus?.connect?.() } catch {}
            },
          })
        } else {
          setStatus('连接事件流…', 'warn')
        }
      }
    })
    bus.on('hello', data => {
      const id = typeof data?.sessionId === 'string' && data.sessionId
        ? data.sessionId
        : typeof data?.hostId === 'string' ? data.hostId : null
      if (id) {
        sessionId = id
        handle.sessionId = id
        liveState.sessionId = id
        try { Stores?.activeSession?.set?.(id) } catch {}
        try { Stores?.liveText?.set?.({ ...liveState }) } catch {}
        doc.documentElement.dataset.fatfishSession = id
      }
      const snapshot = data?.state && typeof data.state === 'object' ? data.state : {}
      if (snapshot.lastCue && typeof snapshot.lastCue === 'object') applyCueToStore(snapshot.lastCue)
      // Companion 2.0: the hello snapshot carries the last call, so a page that
      // reconnects mid-call shows the running timer immediately instead of
      // waiting for the next (change-only) `call` frame.
      const helloCall = snapshot.call && typeof snapshot.call === 'object' ? snapshot.call : null
      if (helloCall) {
        handle.lastCall = helloCall
        handle.callSource = 'hello'
        handle.callAt = now()
        mirrorCallDataset(helloCall)
        syncCallHud()
      }
      const speech = snapshot.speech && typeof snapshot.speech === 'object' ? snapshot.speech : null
      if (speech && typeof speech.text === 'string' && speech.text) {
        setLive({
          text: speech.text,
          done: speech.done !== false,
          lastType: 'hello',
          companion: speech.companion === true || speech.source === 'companion' || speech.source === 'test',
          source: typeof speech.source === 'string' ? speech.source : null,
        })
        exposeLastText(speech.text, now())
      }
      lastActivityAt = now()
      clearError('sse')
      setStatus('')
    })
    bus.on('plan', data => {
      // stage-director attaches the plan (and its source) just before the
      // settle text frame; remember the source for the next text update.
      if (typeof data?.planSource === 'string') handle.lastPlanSource = data.planSource
    })
    bus.on('text', ({ text, done, plan, companion, source }) => {
      const value = typeof text === 'string' ? text : ''
      const at = now()
      handle.textFrames += 1
      handle.lastTextAt = at
      handle.lastTextLen = value.length
      const hostPlan = plan && typeof plan === 'object' ? plan : null
      // §6: a companion/test line is flagged so the stage keeps the speaking
      // posture while the bubble is displayed (H8).
      const isCompanion = companion === true || source === 'companion' || source === 'test'
      setLive({
        text: value,
        done: done !== false,
        lastType: 'speech',
        plan: hostPlan,
        planSource: hostPlan ? (handle.lastPlanSource || 'host') : null,
        companion: isCompanion,
        source: typeof source === 'string' ? source : null,
      })
      if (value) exposeLastText(value, at)
      lastActivityAt = at
      syncFps()
    })
    bus.on('speech', data => {
      handle.lastSpeechPhase = typeof data?.phase === 'string' ? data.phase : ''
      lastActivityAt = now()
      if (data?.phase === 'start') {
        setLive({
          text: typeof data.text === 'string' ? data.text : '',
          done: false,
          lastType: 'speech',
          companion: data.companion === true || data.source === 'companion' || data.source === 'test',
          source: typeof data.source === 'string' ? data.source : null,
        })
      }
    })
    bus.on('cue', cue => {
      applyCueToStore(cue)
      lastActivityAt = now()
      if (cue?.outfit && cue.outfit !== 'keep') requestForceMask(FORCE_MASK_DELAY_MS)
      syncFps()
    })
    bus.on('call', call => {
      // P2-B: the host is the clock; just mirror the state for the panel/HUD.
      if (!call || typeof call !== 'object') return
      handle.lastCall = call
      autoShowForCall(call)
      handle.callSource = 'bus'
      handle.callAt = now()
      lastActivityAt = now()
      mirrorCallDataset(call)
      syncCallHud()
      renderStage()
    })
    bus.on('screen.state', data => {
      // R10: mirror the owner's screen-observation toggle for diagnostics.
      handle.screenEnabled = data?.enabled !== false
      doc.documentElement.dataset.fatfishScreen = handle.screenEnabled ? 'on' : 'off'
      lastActivityAt = now()
    })
    bus.on('notice', () => { lastActivityAt = now() })
    bus.on('interaction', () => { lastActivityAt = now() })
    bus.on('turn', data => {
      lastActivityAt = now()
      if (data?.phase === 'start') {
        handle.lastPlanSource = null
        setLive({ text: '', done: false, lastType: 'turn/start', plan: null, planSource: null })
      }
    })
    bus.connect()
    return bus
  }

  /* ---------------- companion bridge (WP-D) ---------------- */

  /**
   * Screen-capture requests + SMTC music reporting. Both are best-effort:
   * without the Tauri bridge (plain-browser smoke) the bridge is simply not
   * started, and every invoke/fetch failure only logs a warning.
   */
  function startCompanionBridge() {
    if (companionBridge) return companionBridge
    if (!bus || !runtime.invoke) return null
    const active = () => !doc.hidden && handle.windowShown !== false
    companionBridge = createCompanionBridge({
      bus,
      invoke: (command, args) => safeInvoke(command, args),
      fetchImpl: (url, init) => win.fetch(url, init),
      logger: win.console,
      intervalMs: SMTC_POLL_MS,
      setIntervalFn: (fn, ms) => win.setInterval(fn, ms),
      clearIntervalFn: id => win.clearInterval(id),
      isActive: active,
    })
    const sync = () => { companionBridge?.setActive(active()) }
    doc.addEventListener('visibilitychange', sync)
    win.addEventListener('fatfish-stage-pause', sync)
    companionBridge.start()
    sync()
    handle.companion = companionBridge
    return companionBridge
  }

  /* ---------------- mount + ready ---------------- */

  function waitForStageReady(timeoutMs = READY_TIMEOUT_MS) {
    return new Promise(resolve => {
      const started = now()
      const step = () => {
        const node = doc.getElementById('live2d-fatfish-stage')
        const status = node?.dataset?.status || ''
        if (status === 'ready') return resolve({ ok: true, node })
        if (status === 'error') return resolve({ ok: false, reason: 'error', node })
        if (now() - started >= timeoutMs) return resolve({ ok: false, reason: 'timeout', node })
        win.setTimeout(step, 200)
      }
      step()
    })
  }

  async function mount() {
    if (!domReady) {
      showError({ key: 'dom', title: '页面结构缺失', message: 'desktop-stage.html 缺少 #root 挂载点。' })
      return false
    }
    try {
      root = ReactDOM.createRoot(domReady)
    } catch (error) {
      showError({
        key: 'mount',
        title: '舞台挂载失败',
        message: String(error?.message || error),
        hint: 'React 18 的 createRoot 缺失或重复初始化。',
      })
      return false
    }
    renderStage()
    // The shell starts with `visible:false`; a hidden WebView2 may throttle
    // rAF/render, so waiting for `data-status=ready` before showing the window
    // can deadlock until the shell's 10 s fallback. Show it as soon as the page
    // is mounted (canvas needs the visible window to finish loading); this is
    // idempotent, so a later retry is harmless.
    handle.state = 'mounting'
    doc.documentElement.dataset.fatfishDesktop = 'mounting'
    // §4 belt & braces: the handshake returns the tier the shell persisted, so a
    // missed `fatfish://fps` emit cannot leave the page on the wrong cap.
    void safeInvoke('report_ready').then(result => {
      if (result && typeof result === 'object' && typeof result.fpsTier === 'string') {
        applyFpsPayload({ mode: 'tier', tier: result.fpsTier })
      }
    })
    const ready = await waitForStageReady()
    if (!ready.ok) {
      showError({
        key: 'stage',
        title: ready.reason === 'timeout' ? '模型加载超时' : '模型加载失败',
        message: ready.reason === 'timeout'
          ? '30 秒内没有等到 data-status=ready。多半是模型资产路由不可用（/desktop/live2d/model/*）或 WebGL 初始化失败。'
          : 'Stage 报告 data-status=error；展开壳的诊断页查看 renderer 错误。',
        hint: '检查 host 的 modelDir/corePath 与网络；点击重试会重新加载页面。',
      })
      handle.state = 'error'
      doc.documentElement.dataset.fatfishDesktop = 'error'
      return false
    }
    stageNode = ready.node
    watchStageDom(stageNode)
    // Fit only after the real character is up: the fixed 640×900 × scale base
    // is the contract (never `getBounds()`, which would feed back into resize).
    await applyFit('ready')
    // Outfit/mask may need a forced refresh right after the first paint.
    requestForceMask(FORCE_MASK_DELAY_MS)
    startMaskLoop()
    startHoverSync()
    startFitObservers()
    // Companion 2.0: the call HUD is page chrome, not part of the model; it is
    // created lazily and kept alive by the 1 Hz clock (or the SSE call frames).
    startCallHud()
    ensureCallPoll()
    handle.state = 'ready'
    doc.documentElement.dataset.fatfishDesktop = 'ready'
    doc.documentElement.dataset.fatfishFps = String(handle.fpsCap)
    doc.documentElement.dataset.fatfishPanel = handle.panelOpen ? 'open' : 'closed'
    doc.documentElement.dataset.fatfishCompact = compact.compact ? 'on' : 'off'
    return true
  }

  /* ---------------- R10 M6 · offline ("standby but alive") ---------------- */

  /** 「离线 · 等待 DSH 恢复」pill with a local `retry_conn` button. */
  function ensureOfflinePill() {
    if (!doc || !doc.body) return null
    let pill = doc.getElementById('fatfish-offline-pill')
    if (pill) {
      pill.dataset.visible = 'true'
      return pill
    }
    pill = doc.createElement('div')
    pill.id = 'fatfish-offline-pill'
    pill.setAttribute('role', 'status')
    pill.dataset.visible = 'true'
    pill.style.cssText = [
      'position:fixed', 'left:50%', 'bottom:10px', 'transform:translateX(-50%)',
      'display:flex', 'align-items:center', 'gap:8px', 'z-index:30',
      'padding:4px 10px', 'border-radius:999px',
      'background:rgba(11,22,38,.92)', 'border:1px solid rgba(255,255,255,.22)',
      'color:#dcecff', 'font:12px/1.5 "PingFang SC","Microsoft YaHei",sans-serif',
      'pointer-events:auto', 'white-space:nowrap',
    ].join(';')
    const label = doc.createElement('span')
    label.textContent = `离线 · 等待 DSH 恢复`
    const retry = doc.createElement('button')
    retry.type = 'button'
    retry.id = 'fatfish-offline-retry'
    retry.textContent = '重试'
    retry.style.cssText = [
      'padding:1px 8px', 'border-radius:999px',
      'border:1px solid rgba(255,255,255,.28)', 'background:transparent',
      'color:#dcecff', 'font:12px/1.4 inherit', 'cursor:pointer',
    ].join(';')
    retry.addEventListener('click', () => {
      // Local Tauri command: asks the shell to probe the host again.
      void safeInvoke('retry_conn')
    })
    pill.appendChild(label)
    pill.appendChild(retry)
    doc.body.appendChild(pill)
    return pill
  }

  /** A missing bundled asset is a real local error, not a network one. */
  function showOfflineModelMissing(message) {
    handle.state = 'error'
    doc.documentElement.dataset.fatfishDesktop = 'offline'
    doc.documentElement.dataset.fatfishOffline = '1'
    showError({
      key: 'offline-model',
      title: '离线模型缺失',
      message,
      hint: `安装包需要 ${offlineConfig.assetBase}/model 与 ${offlineConfig.assetBase}/core（构建脚本负责复制）。`,
      retry: false,
    })
  }

  /**
   * Offline boot: no /auth, /info, /stream, companion, screen or voice request.
   * The page still reports ready, fits its window and runs every local
   * interaction (tap/stroke/hover/outfit/drag) through the normal Stage.
   */
  async function bootOffline() {
    handle.offline = true
    handle.info = {
      ...OFFLINE_INFO,
      label: offlineConfig.label || OFFLINE_INFO.label,
      perf: handle.perf || DEFAULT_PERF,
      offline: true,
      assetBase: offlineConfig.assetBase,
    }
    handle.protocol = DESKTOP_PROTOCOL
    handle.state = 'offline'
    doc.documentElement.dataset.fatfishDesktop = 'offline'
    doc.documentElement.dataset.fatfishOffline = '1'
    doc.documentElement.dataset.fatfishOfflineBase = offlineConfig.assetBase
    doc.documentElement.dataset.fatfishSession = 'offline-local'
    // §B.6: balanced tier — 30 active, 15 once idle (no host to ask).
    applyFpsPayload({ mode: 'tier', tier: 'balanced', fps: 30 })

    // Local invoke only (no host HTTP): keep the persisted stage scale/state.
    const persisted = await safeInvoke('get_stage_state')
    handle.lastStageState = persisted
    const persistedScale = Number(persisted?.scale)
    if (Number.isFinite(persistedScale)) {
      handle.scale = clampDesktopScale(persistedScale)
      handle.initialScale = handle.scale
    }
    win.addEventListener('wheel', onWheel, { capture: true, passive: false })
    win.addEventListener('pointerup', () => {
      if (!dragStartedAt) return
      dragStartedAt = 0
      win.setTimeout(async () => {
        const after = await safeInvoke('get_stage_state')
        handle.lastStageState = after
        requestForceMask(0)
      }, 600)
    }, true)
    if (handle.bridge.available) void startCursorBridge()

    const coreReady = await loadCubismCore({ win, doc, url: offlineConfig.coreUrl })
    if (!coreReady) {
      showOfflineModelMissing('离线包里的 Cubism Core 未能加载。')
      ensureOfflinePill()
      void safeInvoke('report_ready')
      return false
    }
    const stageModule = await loadStageModule()
    if (!stageModule) {
      ensureOfflinePill()
      return false
    }
    sessionId = 'offline-local'
    handle.sessionId = sessionId
    liveState.sessionId = sessionId
    try { Stores?.activeSession?.set?.(sessionId) } catch {}
    try { Stores?.liveText?.set?.({ ...liveState }) } catch {}

    // Local-only listeners (fps tier/panel/compact are Tauri events, not HTTP).
    await startFpsOverride()
    await startPanelBridge()
    await startCompactBridge()
    const mounted = await mount()
    if (!mounted) {
      if (!handle.lastError) showOfflineModelMissing(`没能在 ${offlineConfig.assetBase}/model 找到「大肥鱼」模型。`)
      ensureOfflinePill()
      return false
    }
    startFpsLoop()
    startWindowPauseLoop()
    handle.state = 'offline'
    doc.documentElement.dataset.fatfishDesktop = 'offline'
    doc.documentElement.dataset.fatfishOffline = '1'
    ensureOfflinePill()
    return true
  }

  /* ---------------- boot sequence ---------------- */

  // R10 M6: the offline page remaps host asset URLs onto its bundled base and
  // skips every host request (auth/info/stream/companion/screen/voice).
  patchAssetNetwork(win, { assetBase: offlineMode ? offlineConfig.assetBase : null })
  if (offlineMode) {
    await bootOffline()
    return handle
  }

  // The error layer is already visible if the bridge is missing; boot still
  // continues so a plain browser (Chrome smoke) renders the real Stage.
  const authed = await authenticateFromHash()
  const info = authed ? await loadInfo() : null
  handle.state = authed && info ? 'info-ok' : 'handshake-failed'
  doc.documentElement.dataset.fatfishDesktop = handle.state

  if (authed && info) {
    // AC14: the model/core routes require the bind cookie, so core is a
    // dynamic script injected only after auth+info succeeded — never a static
    // <script src> in the built page.
    const coreReady = await loadCubismCore({ win, doc })
    const stageModule = coreReady ? await loadStageModule() : false
    if (!coreReady) {
      handle.state = 'error'
      doc.documentElement.dataset.fatfishDesktop = 'error'
      showError({
        key: 'core',
        title: 'Cubism Core 加载失败',
        message: '无法从 /desktop/live2d/core 加载 Cubism Core（401 未绑定、host 未配置 corePath，或网络/超时）。舞台不会挂载，以避免半初始化白屏。',
        hint: '确认桌面壳通过 #t= 完成绑定、host 的 desktop.enabled=true 且 corePath 指向 live2dcubismcore.min.js。',
      })
      // The window may still be hidden; showing it makes this error visible.
      // `report_ready` is idempotent, so this cannot disturb the normal path.
      void safeInvoke('report_ready')
    } else if (stageModule) {
      const state = await safeInvoke('get_stage_state')
      handle.lastStageState = state
      // §4: the shell persists `fpsTier` and returns it here; apply it before
      // the first render so `data-fatfish-fps` is right from the first paint.
      if (state && typeof state === 'object' && typeof state.fpsTier === 'string') {
        applyFpsPayload({ mode: 'tier', tier: state.fpsTier })
      }
      const persistedScale = Number(state?.scale)
      if (Number.isFinite(persistedScale)) {
        handle.scale = clampDesktopScale(persistedScale)
        handle.initialScale = handle.scale
      }
      win.addEventListener('wheel', onWheel, { capture: true, passive: false })
      win.addEventListener('pointerup', () => {
        if (!dragStartedAt) return
        dragStartedAt = 0
        win.setTimeout(async () => {
          const after = await safeInvoke('get_stage_state')
          handle.lastStageState = after
          requestForceMask(0)
        }, 600)
      }, true)
      if (handle.bridge.available) void startCursorBridge()
      await startBus()
      startCompanionBridge()
      // Before mount(): `mount()` triggers `report_ready`, which makes the shell
      // re-send the persisted tier — the listener must already exist.
      await startFpsOverride()
      await startPanelBridge()
      await startCompactBridge()
      await mount()
      startFpsLoop()
      startWindowPauseLoop()
      // Evidence-only tier controls (localStorage flag), used by the Windows
      // verification harness to exercise idle/deep-idle without waiting for a
      // real 2-minute quiet period. Never exposed in production.
      try {
        if (win.localStorage && win.localStorage.getItem('live2d-fatfish.debug') === '1') {
          win.__FATFISH_DESKTOP_DEBUG__ = {
            setActivity(ms) {
              lastActivityAt = now() - Math.max(0, Number(ms) || 0)
              syncFps()
              return handle.fpsCap
            },
            state() {
              return {
                perf: handle.perf,
                fpsCap: handle.fpsCap,
                stagePaused: handle.stagePaused,
                pauseReason: handle.pauseReason,
                tier: handle.tier,
                tierFps: handle.tierFps,
                manualFps: handle.manualFps,
                callSource: handle.callSource,
                callHud: { ...handle.callHud },
                lastActivityAt,
                now: now(),
              }
            },
          }
        }
      } catch {}
    } else {
      handle.state = 'error'
      doc.documentElement.dataset.fatfishDesktop = 'error'
    }
  }

  if (handle.state !== 'ready' && handle.state !== 'error') {
    // A failed handshake is an error state the shell can report, not "idle":
    // the error layer is visible and the Stage was deliberately not mounted.
    handle.state = handle.lastError ? 'error' : 'idle'
    doc.documentElement.dataset.fatfishDesktop = handle.state
  }
  return handle
}

/** Auto-boot when loaded as a plain script (the built page does this). */
if (typeof window !== 'undefined' && typeof document !== 'undefined' && !window.__FATFISH_DESKTOP_BOOTED__) {
  window.__FATFISH_DESKTOP_BOOTED__ = true
  const start = () => {
    bootDesktop().catch(error => {
      const status = document.getElementById('fatfish-status')
      if (status) {
        status.textContent = `桌面舞台启动失败：${String(error?.message || error)}`
        status.dataset.tone = 'error'
        status.dataset.visible = 'true'
      }
      console.error('[fatfish-desktop] boot failed', error)
    })
  }
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', start, { once: true })
  } else {
    start()
  }
}
