/**
 * W6 · desktop companion bridge helpers (screen.request / SMTC / DND).
 *
 * Moved verbatim out of `desktop-stage.js` (W6 Step 5).
 */
import {
  COMPANION_DND_URL,
  COMPANION_MUSIC_URL,
  SCREEN_FRAME_URL,
  SMTC_POLL_MS,
} from './constants.js'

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
