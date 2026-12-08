/**
 * Audio-driven voice player (N4.2).
 *
 * One <audio> element plays a real synthesized file; a WebAudio AnalyserNode
 * reads the same element and turns the last 40 ms into a 0..1 mouth level. The
 * rest of the plugin only ever sees callbacks: `onLevel(level)`, `onDone()`,
 * `onError({code})`.
 *
 * Failure is a first-class outcome, not an exception: a 401/404/429 or an
 * offline host makes `play()` resolve `false` and reports a classified error,
 * so the caller can fall back to the text-only bubble without a try/catch.
 */

import {
  DEFAULT_WINDOW_MS,
  levelFromFloat32Window,
  nextPowerOfTwo,
  sentenceIndexAt,
  smoothLevel,
  windowSamples,
} from './level.js'

export const AUDIO_ERROR_CODES = {
  1: 'aborted',
  2: 'network',
  3: 'decode',
  4: 'unsupported',
}

/** HTTP status -> stable error code the caller can switch on. */
export function classifyHttpStatus(status) {
  if (status === 401) return 'http_401'
  if (status === 402) return 'http_402'
  if (status === 403) return 'http_403'
  if (status === 404) return 'http_404'
  if (status === 408) return 'http_408'
  if (status === 429) return 'http_429'
  if (status >= 500 && status <= 599) return 'http_5xx'
  if (status >= 400) return 'http_4xx'
  return 'http_error'
}

/** DOMException from audio.play() -> stable error code. */
export function classifyPlayError(error) {
  const name = error && error.name
  if (name === 'NotAllowedError') return 'blocked'
  if (name === 'NotSupportedError') return 'unsupported'
  if (name === 'AbortError') return 'aborted'
  return 'play_failed'
}

export function classifyMediaError(mediaError) {
  return AUDIO_ERROR_CODES[mediaError && mediaError.code] || 'audio_error'
}

function defaultCreateAudioContext(win) {
  if (!win) return null
  const Ctor = win.AudioContext || win.webkitAudioContext
  if (typeof Ctor !== 'function') return null
  return () => new Ctor()
}

export function createVoicePlayer(options = {}) {
  const {
    audioUrl = '',
    text = '',
    sentences = [],
    onLevel,
    onDone,
    onError,
    env = {},
    windowMs = DEFAULT_WINDOW_MS,
    smoothing = { attack: 0.6, release: 0.18 },
    probeTimeoutMs = 4000,
    probe = true,
  } = options

  const doc = env.document || (typeof document !== 'undefined' ? document : null)
  const win = env.window || (typeof window !== 'undefined' ? window : null)
  const fetchImpl = Object.hasOwn(env, 'fetch') ? env.fetch : (typeof fetch === 'function' ? fetch : null)
  const now = env.now || (() => (win?.performance?.now ? win.performance.now() : Date.now()))
  const schedule = env.schedule || (win && typeof win.requestAnimationFrame === 'function'
    ? fn => win.requestAnimationFrame(fn)
    : fn => setTimeout(fn, windowMs))
  const cancelSchedule = env.cancelSchedule || (win && typeof win.cancelAnimationFrame === 'function'
    ? id => win.cancelAnimationFrame(id)
    : id => clearTimeout(id))
  const createAudioContext = Object.hasOwn(env, 'createAudioContext')
    ? env.createAudioContext
    : defaultCreateAudioContext(win)

  let audio = null
  let ctx = null
  let source = null
  let analyser = null
  let sampleBuffer = null
  let graphTried = false
  let graphReady = false
  let tickHandle = null
  let reportedError = false

  const state = {
    playing: false,
    done: false,
    started: false,
    level: 0,
    currentTimeMs: 0,
    audioDurationMs: 0,
    sentenceIndex: -1,
    sentence: null,
    lastError: null,
    lastStopReason: null,
  }

  function durationMs() {
    if (Number.isFinite(state.audioDurationMs) && state.audioDurationMs > 0) return state.audioDurationMs
    if (audio && Number.isFinite(audio.duration) && audio.duration > 0) return Math.round(audio.duration * 1000)
    const last = sentences[sentences.length - 1]
    if (last && Number.isFinite(last.endSec)) return Math.round(last.endSec * 1000)
    return 0
  }

  function snapshot() {
    return {
      audioUrl,
      text,
      playing: state.playing,
      done: state.done,
      started: state.started,
      level: Math.round(state.level * 1000) / 1000,
      currentTimeMs: state.currentTimeMs,
      durationMs: durationMs(),
      sentenceIndex: state.sentenceIndex,
      sentence: state.sentence,
      analyser: graphReady,
      lastError: state.lastError,
      lastStopReason: state.lastStopReason,
    }
  }

  function reportError(code, message, extra = {}) {
    const error = { code, message: String(message || code), ...extra }
    state.lastError = error
    if (!reportedError) {
      reportedError = true
      try { onError?.(error, snapshot()) } catch { /* a throwing listener must not kill playback */ }
    }
    return error
  }

  function fail(code, message, extra = {}) {
    stopTicker()
    state.playing = false
    state.level = 0
    reportError(code, message, extra)
    return false
  }

  let listenersBound = false

  function bindAudio(element) {
    if (!element || listenersBound || typeof element.addEventListener !== 'function') return
    listenersBound = true
    element.addEventListener('error', onAudioError)
    element.addEventListener('ended', onEnded)
    element.addEventListener('loadedmetadata', onMetadata)
  }

  function ensureAudio() {
    if (audio) return audio
    if (env.audio) audio = env.audio
    else if (doc && typeof doc.createElement === 'function') {
      audio = doc.createElement('audio')
      audio.preload = 'auto'
      audio.src = audioUrl
    }
    if (audio && !audio.src && audioUrl) audio.src = audioUrl
    bindAudio(audio)
    return audio
  }

  function ensureGraph() {
    if (graphTried) return graphReady
    graphTried = true
    if (!audio || typeof createAudioContext !== 'function') return false
    try {
      ctx = createAudioContext()
      if (!ctx || typeof ctx.createMediaElementSource !== 'function') return false
      source = ctx.createMediaElementSource(audio)
      analyser = ctx.createAnalyser()
      const rate = Number.isFinite(ctx.sampleRate) && ctx.sampleRate > 0 ? ctx.sampleRate : 48000
      analyser.fftSize = nextPowerOfTwo(Math.max(256, windowSamples(rate, windowMs) * 2))
      source.connect(analyser)
      analyser.connect(ctx.destination)
      sampleBuffer = new Float32Array(analyser.fftSize)
      graphReady = true
    } catch {
      graphReady = false
    }
    return graphReady
  }

  function onAudioError() {
    reportError(classifyMediaError(audio && audio.error), audio?.error?.message || 'audio element error')
  }

  function onMetadata() {
    if (audio && Number.isFinite(audio.duration) && audio.duration > 0) {
      state.audioDurationMs = Math.round(audio.duration * 1000)
    }
  }

  function onEnded() {
    if (!state.playing) return
    finish()
  }

  function stopTicker() {
    if (tickHandle == null) return
    cancelSchedule(tickHandle)
    tickHandle = null
  }

  function startTicker() {
    if (tickHandle != null) return
    const step = () => {
      tickHandle = null
      if (!state.playing) return
      sample()
      if (audio && audio.ended) {
        finish()
        return
      }
      tickHandle = schedule(step)
    }
    tickHandle = schedule(step)
  }

  function finish() {
    stopTicker()
    state.playing = false
    state.done = true
    state.level = 0
    state.lastStopReason = 'ended'
    state.currentTimeMs = durationMs() || state.currentTimeMs
    const info = snapshot()
    try { onLevel?.(0, info) } catch { /* ignore */ }
    try { onDone?.(info) } catch { /* ignore */ }
    return info
  }

  /** Read the analyser once and emit the smoothed level. */
  function sample(atMs = now()) {
    void atMs
    if (!state.playing) return 0
    if (audio && Number.isFinite(audio.currentTime) && audio.currentTime >= 0) {
      state.currentTimeMs = Math.round(audio.currentTime * 1000)
    }
    let raw = 0
    if (graphReady && analyser && typeof analyser.getFloatTimeDomainData === 'function') {
      try {
        analyser.getFloatTimeDomainData(sampleBuffer)
        raw = levelFromFloat32Window(sampleBuffer, {
          sampleRate: Number.isFinite(ctx?.sampleRate) && ctx.sampleRate > 0 ? ctx.sampleRate : 48000,
          windowMs,
        })
      } catch {
        raw = 0
      }
    }
    state.level = smoothLevel(state.level, raw, smoothing)
    state.sentenceIndex = sentenceIndexAt(sentences, state.currentTimeMs / 1000)
    state.sentence = state.sentenceIndex >= 0 ? sentences[state.sentenceIndex] : null
    const info = snapshot()
    try { onLevel?.(info.level, info) } catch { /* ignore */ }
    return info.level
  }

  async function probeAudio(url) {
    if (!probe || typeof fetchImpl !== 'function' || !url) return { ok: true, status: 0 }
    const controller = typeof AbortController === 'function' ? new AbortController() : null
    const timer = setTimeout(() => { try { controller?.abort() } catch { /* ignore */ } }, probeTimeoutMs)
    try {
      const response = await fetchImpl(url, {
        method: 'GET',
        headers: { Range: 'bytes=0-1' },
        cache: 'no-store',
        signal: controller ? controller.signal : undefined,
      })
      if (response && response.ok === false) {
        const status = Number(response.status) || 0
        return { ok: false, code: classifyHttpStatus(status), status, message: `audio request failed: HTTP ${status}` }
      }
      // The probe only needs the status line; drop the body so a server that
      // ignores Range does not download the whole clip twice.
      try { await response?.body?.cancel?.() } catch { /* ignore */ }
      return { ok: true, status: Number(response?.status) || 0 }
    } catch (error) {
      if (error && error.name === 'AbortError') return { ok: false, code: 'timeout', message: 'audio probe timed out' }
      return { ok: false, code: 'network', message: String(error?.message || error) }
    } finally {
      clearTimeout(timer)
    }
  }

  async function play() {
    if (state.playing) return true
    reportedError = false
    state.started = true
    state.done = false
    state.lastStopReason = null
    const target = ensureAudio()
    if (!target) {
      state.started = false
      return fail('unsupported', 'no audio element available')
    }
    const result = await probeAudio(audioUrl)
    if (!result.ok) return fail(result.code, result.message, { status: result.status })

    ensureGraph()
    try {
      if (ctx && ctx.state === 'suspended' && typeof ctx.resume === 'function') await ctx.resume()
    } catch { /* autoplay policies are the caller's problem; try playing anyway */ }
    try {
      target.currentTime = 0
    } catch { /* some fakes are read-only */ }
    try {
      const started = target.play()
      if (started && typeof started.then === 'function') await started
    } catch (error) {
      return fail(classifyPlayError(error), error?.message || String(error))
    }
    state.playing = true
    state.level = 0
    state.currentTimeMs = 0
    state.sentenceIndex = sentenceIndexAt(sentences, 0)
    state.sentence = state.sentenceIndex >= 0 ? sentences[state.sentenceIndex] : null
    startTicker()
    try { onLevel?.(0, snapshot()) } catch { /* ignore */ }
    return true
  }

  function stop(reason = 'user') {
    stopTicker()
    const wasPlaying = state.playing
    state.playing = false
    state.level = 0
    state.lastStopReason = String(reason || 'user')
    if (audio) {
      try { audio.pause() } catch { /* ignore */ }
      try { audio.currentTime = 0 } catch { /* ignore */ }
    }
    state.currentTimeMs = 0
    const info = snapshot()
    if (wasPlaying) {
      try { onLevel?.(0, info) } catch { /* ignore */ }
    }
    return info
  }

  function preload() {
    const target = ensureAudio()
    if (!target) return Promise.resolve(false)
    if (Number.isFinite(target.duration) && target.duration > 0) {
      onMetadata()
      return Promise.resolve(true)
    }
    return new Promise(resolve => {
      let settled = false
      const done = ok => {
        if (settled) return
        settled = true
        target.removeEventListener?.('loadedmetadata', meta)
        target.removeEventListener?.('error', err)
        if (ok) onMetadata()
        resolve(ok)
      }
      const meta = () => done(true)
      const err = () => done(false)
      target.addEventListener?.('loadedmetadata', meta)
      target.addEventListener?.('error', err)
      try { target.load?.() } catch { /* ignore */ }
      setTimeout(() => done(false), probeTimeoutMs)
    })
  }

  function dispose() {
    stop('dispose')
    try { source?.disconnect?.() } catch { /* ignore */ }
    try { analyser?.disconnect?.() } catch { /* ignore */ }
    try { ctx?.close?.() } catch { /* ignore */ }
    graphReady = false
  }

  return {
    get audio() { return audio },
    get level() { return Math.round(state.level * 1000) / 1000 },
    get durationMs() { return durationMs() },
    get snapshot() { return snapshot() },
    // `sample()` is public on purpose: an embedder that already owns the frame
    // loop drives the mouth itself instead of letting the player schedule rAF.
    sample,
    play,
    stop,
    preload,
    dispose,
  }
}
