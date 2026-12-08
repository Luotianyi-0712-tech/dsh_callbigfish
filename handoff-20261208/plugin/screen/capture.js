/**
 * N5 · Screen capture (browser half).
 *
 * getDisplayMedia({ video: { frameRate: 2 }, audio: true }) -> a hidden <video>
 * -> a detached (never appended) 64x36 canvas sampled once per second. Frames
 * live only in an in-memory ring buffer: no storage, no file writes, no data
 * URL kept per frame. A full-resolution JPEG is produced on demand for OCR
 * keyframes only.
 *
 * The stream is owned by the caller: pause() clears the sample timer, stop()
 * stops every track. Track `ended` (user stopped sharing) is terminal and is
 * surfaced through onEnded; restart() asks for a new stream and will reject
 * without a fresh user gesture, which is the browser's rule, not ours.
 *
 * Frozen interface (docs/N4-N6-WBS.md §3.5):
 *   createScreenCapture({ onFrame, onEnded, onError })
 *     .start() .pause() .resume() .stop() .snapshot()
 */

import { scoreFrame, toGray } from './pipeline.js'

export const FRAME_W = 64
export const FRAME_H = 36
export const REQUESTED_FRAME_RATE = 2

function defaultDocument() {
  return typeof document !== 'undefined' ? document : null
}

function defaultMediaDevices() {
  return globalThis.navigator?.mediaDevices || null
}

function defaultNow() {
  return globalThis.performance?.now?.() ?? Date.now()
}

function clampRect(rect, maxWidth, maxHeight) {
  const x = Math.max(0, Math.min(maxWidth - 1, Math.floor(Number(rect.x) || 0)))
  const y = Math.max(0, Math.min(maxHeight - 1, Math.floor(Number(rect.y) || 0)))
  const width = Math.max(1, Math.min(maxWidth - x, Math.floor(Number(rect.width) || maxWidth)))
  const height = Math.max(1, Math.min(maxHeight - y, Math.floor(Number(rect.height) || maxHeight)))
  return { x, y, width, height }
}

/**
 * @param {object} [options]
 * @param {Function} [options.onFrame] first consumer of each sample
 * @param {Function} [options.onEnded] track ended by the user / OS
 * @param {Function} [options.onError] non-fatal sampling errors and start failures
 * @param {Function} [options.onMute] video or audio track muted
 * @param {Function} [options.onUnmute] track unmuted (recovery)
 * @param {Function} [options.onState] every snapshot change (pipeline hooks this)
 * @param {number} [options.sampleIntervalMs=1000] 1 fps
 * @param {number} [options.maxFrames=180] ring capacity (3 minutes at 1 fps)
 * @param {number} [options.sceneThreshold=0.12]
 * @param {number} [options.width=1280] OCR canvas cap
 * @param {number} [options.height=720]
 */
export function createScreenCapture(options = {}) {
  const mediaDevices = options.mediaDevices || defaultMediaDevices()
  const documentRef = options.documentRef || defaultDocument()
  const now = typeof options.now === 'function' ? options.now : defaultNow
  const setIntervalFn = options.setIntervalFn || globalThis.setInterval
  const clearIntervalFn = options.clearIntervalFn || globalThis.clearInterval
  const sampleIntervalMs = Number.isFinite(options.sampleIntervalMs) ? Math.max(0, options.sampleIntervalMs) : 1000
  const maxFrames = Number.isFinite(options.maxFrames) ? Math.max(1, Math.floor(options.maxFrames)) : 180
  const sceneThreshold = Number.isFinite(options.sceneThreshold) ? Math.max(0, options.sceneThreshold) : 0.12
  const canvasWidth = Number.isFinite(options.width) ? Math.max(1, Math.floor(options.width)) : 1280
  const canvasHeight = Number.isFinite(options.height) ? Math.max(1, Math.floor(options.height)) : 720
  const audioRequested = options.audio !== false
  const videoConstraints = options.video && typeof options.video === 'object' ? options.video : {}

  let frameHandler = typeof options.onFrame === 'function' ? options.onFrame : null
  let stateHandler = typeof options.onState === 'function' ? options.onState : null
  const callbacks = {
    onEnded: typeof options.onEnded === 'function' ? options.onEnded : null,
    onError: typeof options.onError === 'function' ? options.onError : null,
    onMute: typeof options.onMute === 'function' ? options.onMute : null,
    onUnmute: typeof options.onUnmute === 'function' ? options.onUnmute : null,
  }

  let stream = null
  let video = null
  let timer = null
  let abort = null
  let grayCanvas = null
  let grayCtx = null
  let lastGray = null
  let frameIndex = 0
  const ring = []
  const changeWindow = []

  const state = {
    status: 'idle', // idle|requesting|starting|live|paused|ended|stopped|error
    paused: false,
    ended: false,
    frames: 0,
    lastFrameAt: null,
    startedAt: null,
    startedWallAt: null,
    displaySurface: null,
    sourceName: '',
    width: canvasWidth,
    height: canvasHeight,
    videoWidth: null,
    videoHeight: null,
    lastScore: 0,
    avgChange: 0,
    audio: false,
    audioMuted: false,
    videoMuted: false,
    audioFallback: false,
    ringSize: 0,
    ringCapacity: maxFrames,
    sampleIntervalMs,
    frameRate: REQUESTED_FRAME_RATE,
    error: null,
    reason: null,
  }

  function snapshot() {
    return {
      ...state,
      ringSize: ring.length,
      paused: state.paused,
    }
  }

  function emitState() {
    const snap = snapshot()
    if (stateHandler) {
      try {
        stateHandler(snap)
      } catch {
        // UI listeners must not break capture
      }
    }
    return snap
  }

  function fail(reason, error) {
    state.status = 'error'
    state.paused = true
    state.reason = reason
    state.error = error ? String(error.message || error) : null
    emitState()
    if (callbacks.onError) {
      try {
        callbacks.onError({ reason, error: state.error, snapshot: snapshot() })
      } catch {
        // ignore listener failure
      }
    }
    return snapshot()
  }

  function cleanupStream() {
    if (abort) {
      try {
        abort.abort()
      } catch {
        // ignore
      }
      abort = null
    }
    if (stream) {
      for (const track of stream.getTracks()) {
        try {
          track.stop()
        } catch {
          // ignore
        }
      }
    }
    if (video) {
      try {
        video.pause()
      } catch {
        // ignore
      }
      try {
        video.srcObject = null
      } catch {
        // ignore
      }
    }
    if (timer != null) {
      clearIntervalFn(timer)
      timer = null
    }
  }

  function startTimer() {
    if (timer != null) {
      clearIntervalFn(timer)
      timer = null
    }
    if (sampleIntervalMs <= 0) return
    timer = setIntervalFn(() => sampleNow(), sampleIntervalMs)
    if (timer && typeof timer.unref === 'function') timer.unref()
  }

  function attachTrackEvents(track, kind) {
    if (!track || !abort) return
    const signal = abort.signal
    track.addEventListener?.('mute', () => {
      if (kind === 'audio') state.audioMuted = true
      else state.videoMuted = true
      emitState()
      if (callbacks.onMute) {
        try {
          callbacks.onMute({ track: kind, snapshot: snapshot() })
        } catch {
          // ignore
        }
      }
    }, { signal })
    track.addEventListener?.('unmute', () => {
      if (kind === 'audio') state.audioMuted = false
      else state.videoMuted = false
      emitState()
      if (callbacks.onUnmute) {
        try {
          callbacks.onUnmute({ track: kind, snapshot: snapshot() })
        } catch {
          // ignore
        }
      }
    }, { signal })
  }

  function handleTrackEnded() {
    if (state.status === 'stopped') return
    state.status = 'ended'
    state.ended = true
    state.paused = true
    if (timer != null) {
      clearIntervalFn(timer)
      timer = null
    }
    emitState()
    if (callbacks.onEnded) {
      try {
        callbacks.onEnded({ reason: 'track-ended', displaySurface: state.displaySurface, sourceName: state.sourceName, snapshot: snapshot() })
      } catch {
        // ignore
      }
    }
  }

  function sampleNow() {
    if (state.status !== 'live' || state.paused) return null
    if (!video || !grayCtx || video.readyState < 2) return null
    try {
      const vw = video.videoWidth || canvasWidth
      const vh = video.videoHeight || canvasHeight
      grayCtx.drawImage(video, 0, 0, FRAME_W, FRAME_H)
      const imageData = grayCtx.getImageData(0, 0, FRAME_W, FRAME_H)
      const gray = toGray(imageData.data, FRAME_W, FRAME_H)
      const score = lastGray ? scoreFrame(lastGray, gray) : 0
      lastGray = gray
      const at = now()
      const wallAt = Date.now()
      const index = frameIndex + 1
      frameIndex = index
      const frame = {
        at,
        wallAt,
        index,
        gray,
        score,
        scene: score >= sceneThreshold,
        width: vw,
        height: vh,
        mime: 'image/jpeg',
      }
      ring.push({ at, wallAt, index, score })
      while (ring.length > maxFrames) ring.shift()
      changeWindow.push(score)
      while (changeWindow.length > 30) changeWindow.shift()
      state.frames = index
      state.lastFrameAt = at
      state.lastScore = score
      state.avgChange = changeWindow.reduce((sum, value) => sum + value, 0) / changeWindow.length
      state.ringSize = ring.length
      state.videoWidth = vw
      state.videoHeight = vh
      emitState()
      if (frameHandler) {
        try {
          frameHandler(frame)
        } catch (error) {
          if (callbacks.onError) {
            try {
              callbacks.onError({ reason: 'frame-handler', error: String(error?.message || error), snapshot: snapshot() })
            } catch {
              // ignore
            }
          }
        }
      }
      return frame
    } catch (error) {
      fail('sample-failed', error)
      return null
    }
  }

  /**
   * Full-resolution still for an OCR keyframe. `crop` is in video pixels.
   * This is the only place that allocates a large canvas; it is created on
   * demand and released immediately.
   */
  function grabImage(opts = {}) {
    if (!video || video.readyState < 2 || !documentRef?.createElement) return null
    const vw = video.videoWidth || canvasWidth
    const vh = video.videoHeight || canvasHeight
    const cropOption = typeof opts.crop === 'function' ? opts.crop() : opts.crop
    const crop = cropOption ? clampRect(cropOption, vw, vh) : { x: 0, y: 0, width: vw, height: vh }
    const maxWidth = Number.isFinite(opts.maxWidth) ? Math.max(1, opts.maxWidth) : canvasWidth
    const scale = Math.min(1, maxWidth / crop.width)
    const dw = Math.max(1, Math.round(crop.width * scale))
    const dh = Math.max(1, Math.round(crop.height * scale))
    try {
      const canvas = documentRef.createElement('canvas')
      canvas.width = dw
      canvas.height = dh
      const ctx = canvas.getContext('2d')
      if (!ctx) return null
      ctx.drawImage(video, crop.x, crop.y, crop.width, crop.height, 0, 0, dw, dh)
      return canvas.toDataURL(opts.mime || 'image/jpeg', Number.isFinite(opts.quality) ? opts.quality : 0.9)
    } catch {
      return null
    }
  }

  async function start(startOptions = {}) {
    if (state.status === 'live' || state.status === 'starting' || state.status === 'requesting') return snapshot()
    if (state.status === 'paused') return snapshot()
    cleanupStream()
    state.status = 'requesting'
    state.paused = false
    state.ended = false
    state.error = null
    state.reason = null
    state.audioFallback = false
    emitState()
    if (!mediaDevices || typeof mediaDevices.getDisplayMedia !== 'function') {
      return fail('unsupported', new Error('navigator.mediaDevices.getDisplayMedia is not available'))
    }
    if (!documentRef || typeof documentRef.createElement !== 'function') {
      return fail('no-document', new Error('no DOM available for the capture canvas'))
    }
    const request = {
      video: { frameRate: REQUESTED_FRAME_RATE, ...videoConstraints, ...(startOptions.video || {}) },
      audio: startOptions.audio != null ? !!startOptions.audio : audioRequested,
      ...(startOptions.extra && typeof startOptions.extra === 'object' ? startOptions.extra : {}),
    }
    let nextStream = null
    try {
      nextStream = await mediaDevices.getDisplayMedia(request)
    } catch (error) {
      const name = String(error?.name || '')
      const mayRetryWithoutAudio = request.audio && (name === 'NotSupportedError' || name === 'NotReadableError')
      if (mayRetryWithoutAudio) {
        try {
          nextStream = await mediaDevices.getDisplayMedia({ ...request, audio: false })
          state.audioFallback = true
          state.reason = 'audio-fallback'
        } catch (retryError) {
          return fail(String(retryError?.name || 'capture-failed'), retryError)
        }
      } else {
        return fail(name || 'capture-failed', error)
      }
    }
    stream = nextStream
    abort = new AbortController()
    const videoTrack = stream.getVideoTracks?.()[0] || null
    if (!videoTrack) return fail('no-video-track', new Error('the selected source has no video track'))
    const settings = videoTrack.getSettings?.() || {}
    state.displaySurface = settings.displaySurface || 'unknown'
    state.sourceName = String(videoTrack.label || 'screen').slice(0, 160)
    const audioTracks = stream.getAudioTracks?.() || []
    state.audio = audioTracks.length > 0
    attachTrackEvents(videoTrack, 'video')
    for (const track of audioTracks) attachTrackEvents(track, 'audio')
    videoTrack.addEventListener?.('ended', handleTrackEnded, { signal: abort.signal })

    video = documentRef.createElement('video')
    video.muted = true
    video.autoplay = true
    video.playsInline = true
    video.srcObject = stream
    state.status = 'starting'
    emitState()
    const ready = new Promise(resolve => {
      const timeout = setTimeout(() => resolve(false), 10000)
      if (timeout && typeof timeout.unref === 'function') timeout.unref()
      const done = value => {
        clearTimeout(timeout)
        resolve(value)
      }
      video.addEventListener?.('loadedmetadata', () => done(true), { once: true, signal: abort.signal })
      video.addEventListener?.('error', () => done(false), { once: true, signal: abort.signal })
    })
    const usable = await ready
    if (!usable) return fail('video-unavailable', new Error('hidden video never became ready'))
    try {
      await video.play()
    } catch {
      // Muted autoplay is normally allowed; sampling can still work once the
      // frame is decoded. A real failure will show up as zero frames.
    }
    grayCanvas = documentRef.createElement('canvas')
    grayCanvas.width = FRAME_W
    grayCanvas.height = FRAME_H
    grayCtx = grayCanvas.getContext('2d', { willReadFrequently: true })
    if (!grayCtx) return fail('canvas-unavailable', new Error('2d canvas context unavailable'))
    state.status = 'live'
    state.paused = false
    state.startedAt = now()
    state.startedWallAt = Date.now()
    state.videoWidth = video.videoWidth || null
    state.videoHeight = video.videoHeight || null
    emitState()
    startTimer()
    sampleNow()
    return snapshot()
  }

  function pause() {
    if (state.status === 'live') {
      state.status = 'paused'
      state.paused = true
      if (timer != null) {
        clearIntervalFn(timer)
        timer = null
      }
      emitState()
    }
    return snapshot()
  }

  function resume() {
    if (state.status === 'paused') {
      state.status = 'live'
      state.paused = false
      emitState()
      startTimer()
    }
    return snapshot()
  }

  function stop() {
    cleanupStream()
    state.status = 'stopped'
    state.paused = true
    state.ringSize = ring.length
    emitState()
    return snapshot()
  }

  async function restart() {
    cleanupStream()
    state.status = 'stopped'
    return start()
  }

  const api = {
    start,
    pause,
    resume,
    stop,
    restart,
    sampleNow,
    grabImage,
    snapshot,
    setFrameHandler(fn) {
      frameHandler = typeof fn === 'function' ? fn : null
      return api
    },
    setStateHandler(fn) {
      stateHandler = typeof fn === 'function' ? fn : null
      return api
    },
    get stream() {
      return stream
    },
    get video() {
      return video
    },
    get ring() {
      return ring.slice()
    },
    get frames() {
      return ring.length
    },
    state,
  }
  return api
}
