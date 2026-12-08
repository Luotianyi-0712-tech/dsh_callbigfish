/**
 * N5 · browser-side screen companion runtime (Lead integration).
 *
 * Wires the Screen Agent's capture/pipeline/OCR/SRT modules into one object the
 * DSH client can own:
 *
 *   capture (getDisplayMedia, 1 fps ring) → pipeline (frame diff + keyframes)
 *     → Host OCR (op=screen-ocr) → subtitle fingerprint match against the SRT
 *     → virtual movie clock → spoiler gate → CompanionDirector → actions
 *
 * Rules:
 *  - frames never leave the browser except one JPEG keyframe per ~5 s, and the
 *    Host only OCRs it in memory (no disk);
 *  - a future SRT cue is physically unreachable: `matchCaption` only matches
 *    cues whose startMs <= movieNow + leadMs, and the director sees `future`
 *    only for an explicit spoiler event (which it mutes);
 *  - pause/resume/stop are forwarded to both capture and director.
 */

import { createScreenCapture } from '../screen/capture.js'
import { createScreenPipeline, createRemoteOcr, parseSrt, alignSrt, spoilerGate } from '../screen/index.js'
import { createCompanionDirector } from '../companion/director.js'

const LEAD_MS = 2000
const MATCH_THRESHOLD = 0.45
const MAX_CAPTION = 160

function normalizeCaption(text) {
  return String(text || '')
    .replace(/[【】\[\]（）()「」『』《》〈〉]/g, '')
    .replace(/[\s\u3000]+/g, '')
    .replace(/[^\u4e00-\u9fa5a-zA-Z0-9]/g, '')
    .toLowerCase()
}

function bigrams(text) {
  const out = new Set()
  for (let i = 0; i + 1 < text.length; i++) out.add(text.slice(i, i + 2))
  return out
}

/**
 * Match one OCR caption against the SRT.
 *
 * Before the first match we do not know where the film is, so the whole cue
 * list is searched: the caption is *already visible on the user's screen*, so
 * matching it cannot leak anything. Once a position is known, the physical
 * spoiler gate applies: a cue that has not started within `leadMs` is invisible.
 */
export function pickCueForCaption(cues, text, movieNowMs, leadMs = LEAD_MS) {
  if (!Array.isArray(cues) || !cues.length || !text) return { cue: null, score: 0 }
  const known = Number.isFinite(movieNowMs)
  const horizon = known ? movieNowMs + leadMs : Infinity
  // A caption currently on screen cannot belong to a line that ended long ago;
  // the look-back gate keeps repeated lines from matching an old position.
  const lookback = known ? movieNowMs - 6000 : -Infinity
  const wanted = normalizeCaption(text)
  let best = null
  let bestScore = 0
  let bestDistance = Infinity
  for (const cue of cues) {
    if (known && cue.startMs > horizon) break
    if (known && cue.endMs < lookback) continue
    const score = captionSimilarity(text, cue.text)
    if (score < MATCH_THRESHOLD) continue
    const distance = known ? Math.abs(cue.startMs - movieNowMs) : cue.startMs
    // Prefer the exact line (OCR often drops punctuation); among near-equal
    // scores prefer the cue closest to the known position.
    if (score > bestScore + 0.02 || (score >= bestScore - 0.02 && distance < bestDistance)) {
      best = cue
      bestScore = Math.max(score, bestScore)
      bestDistance = distance
    }
    if (normalizeCaption(cue.text) === wanted) break
  }
  if (!best || bestScore < MATCH_THRESHOLD) return { cue: null, score: bestScore }
  return { cue: best, score: bestScore }
}

export function captionSimilarity(a, b) {
  const x = normalizeCaption(a)
  const y = normalizeCaption(b)
  if (!x || !y) return 0
  if (x === y) return 1
  if (x.includes(y) || y.includes(x)) {
    const ratio = Math.min(x.length, y.length) / Math.max(x.length, y.length)
    if (ratio >= 0.6) return Math.max(0.86, ratio)
  }
  const A = bigrams(x)
  const B = bigrams(y)
  if (!A.size || !B.size) return 0
  let common = 0
  for (const gram of A) if (B.has(gram)) common++
  return (2 * common) / (A.size + B.size)
}

function captionClean(text) {
  return String(text || '')
    .replace(/\[\[?(key|peak|关键|高潮)\]\]?/gi, '')
    .replace(/【(关键|高潮)】/g, '')
    .replace(/[\r\n]+/g, ' ')
    .trim()
    .slice(0, MAX_CAPTION)
}

function captionMeta(text) {
  const raw = String(text || '')
  return {
    keyLine: /\[\[?key\]?\]|【关键】/i.test(raw),
    intensity: /\[\[?peak\]?\]|【高潮】/i.test(raw) ? 0.95 : 0,
  }
}

export function createScreenRuntime({ onAction, onState, fetchImpl, now = () => Date.now(), director: injectedDirector = null } = {}) {
  let capture = null
  let pipeline = null
  let director = injectedDirector || null
  let timer = 0
  let srtCues = []
  let movieNowMs = null
  let lastMatchAt = 0
  let lastCueStart = 0
  let speed = 1
  let lastTickAt = 0
  let subtitleKey = ''
  let lastCaptionAt = 0
  let seenSubtitleEvents = 0
  let externalClockMs = null
  let lastExternalAt = 0
  const POSITION_STALE_MS = 5000
  const EXTERNAL_STALE_MS = 2500

  // Optional player-clock bridge (same role as dsh-watch-together's browser
  // extension): a companion page/extension writes the real video position to
  // window.__FATFISH_SCREEN_CLOCK__ (ms). When it is fresh we trust it over any
  // OCR-derived estimate — exact position, zero spoiler drift.
  function readExternalClock() {
    try {
      const raw = typeof window !== 'undefined' ? window.__FATFISH_SCREEN_CLOCK__ : null
      const ms = Number(raw)
      return Number.isFinite(ms) && ms >= 0 ? ms : null
    } catch { return null }
  }
  function externalFresh(at = performance.now()) {
    return lastExternalAt > 0 && at - lastExternalAt < EXTERNAL_STALE_MS
  }
  const listeners = new Set()
  const state = {
    mode: 'idle',
    capture: null,
    subtitle: null,
    matched: null,
    movieNowMs: null,
    speed: 1,
    spoilerBlocked: 0,
    positionTrust: 'unknown',
    seenSubtitles: 0,
    ocr: null,
    actions: [],
    error: null,
    startedAt: null,
  }

  function emit() {
    const snap = snapshot()
    for (const fn of listeners) {
      try { fn(snap) } catch {}
    }
    if (typeof onState === 'function') {
      try { onState(snap) } catch {}
    }
  }

  function ensureDirector() {
    if (!director) director = createCompanionDirector({ budgetPerMinute: 0.6, now })
    return director
  }

  function setSrt(text) {
    srtCues = text ? parseSrt(text) : []
    state.srtCues = srtCues.length
    return srtCues.length
  }

  function visibleCues() {
    if (!srtCues.length || movieNowMs == null) return { current: null, next: null, blocked: 0 }
    const aligned = alignSrt(srtCues, movieNowMs, { leadMs: LEAD_MS })
    const safe = spoilerGate(srtCues, movieNowMs + LEAD_MS)
    const blocked = srtCues.filter(cue => cue.startMs > movieNowMs + LEAD_MS).length
    return { current: aligned.current || null, next: aligned.next || null, blocked, safeCount: safe.length }
  }

  function matchCaption(text) {
    if (!srtCues.length || !text) return { cue: null, score: 0 }
    return pickCueForCaption(srtCues, text, movieNowMs, LEAD_MS)
  }

  function advanceClock(nowMs) {
    const dt = lastTickAt ? Math.max(0, nowMs - lastTickAt) : 0
    lastTickAt = nowMs
    if (externalFresh()) return 0
    if (movieNowMs == null) return 0
    const live = pipeline?.snapshot?.().capture?.status === 'live'
    if (!live) return 0
    // If OCR has not produced a new caption for a while, the screen clock is
    // stale. Freezing is safer than extrapolating into the future (spoilers).
    if (lastCaptionAt && performance.now() - lastCaptionAt > POSITION_STALE_MS) {
      state.positionTrust = 'stale'
      return 0
    }
    state.positionTrust = 'fresh'
    // Between matches, assume the learned playback speed; never run far ahead.
    movieNowMs = Math.min(movieNowMs + dt * speed, (srtCues.at(-1)?.endMs ?? 0) + 5000)
    return dt
  }

  function handleCaptionText(text, nowMs) {
    const clean = captionClean(text)
    if (!clean) return
    const key = normalizeCaption(clean)
    if (!key || key === subtitleKey) return
    subtitleKey = key
    lastCaptionAt = performance.now()
    seenSubtitleEvents += 1
    state.seenSubtitles = seenSubtitleEvents
    const match = matchCaption(clean)
    const meta = captionMeta(text)
    if (match?.cue) {
      if (lastMatchAt) {
        const wall = Math.max(1, nowMs - lastMatchAt)
        const delta = match.cue.startMs - lastCueStart
        if (delta > 0 && wall > 0) speed = Math.min(20, Math.max(0.5, delta / wall))
      }
      movieNowMs = match.cue.startMs
      lastCueStart = match.cue.startMs
      lastMatchAt = nowMs
      state.positionTrust = 'fresh'
      state.matched = {
        at: nowMs,
        startMs: match.cue.startMs,
        endMs: match.cue.endMs,
        text: captionClean(match.cue.text),
        score: Number(match.score.toFixed(3)),
        movieNowAtMatch: movieNowMs,
        positionTrust: state.positionTrust,
      }
      const payload = {
        text: clean,
        future: false,
        keyLine: meta.keyLine,
        intensity: meta.intensity,
        startMs: match.cue.startMs,
        endMs: match.cue.endMs,
      }
      ensureDirector().onEvent({ type: 'subtitle', payload, now: nowMs })
      try { pipeline?.setAlignment?.(alignSrt(srtCues, movieNowMs, { leadMs: LEAD_MS })) } catch {}
    } else {
      // Unmatched caption: still let the director see it, but without any
      // timeline knowledge it can only decide from punctuation/markers.
      ensureDirector().onEvent({
        type: 'subtitle',
        payload: { text: clean, future: false, keyLine: meta.keyLine, intensity: meta.intensity },
        now: nowMs,
      })
    }
    state.subtitle = { text: clean, at: nowMs, match: match?.cue ? match.score : null }
    emit()
  }

  function runTick() {
    if (!pipeline) return
    const nowMs = now()
    const ext = readExternalClock()
    if (ext != null) {
      externalClockMs = ext
      lastExternalAt = performance.now()
      movieNowMs = ext
      state.positionTrust = 'external'
    } else if (externalFresh() === false && state.positionTrust === 'external' && movieNowMs != null) {
      // The bridge stopped talking: keep the last position frozen until OCR
      // re-establishes it; never extrapolate past the last trusted reading.
      state.positionTrust = 'stale'
    }
    advanceClock(nowMs)
    const snap = pipeline.snapshot()
    state.capture = snap.capture || null
    state.ocr = snap.ocr || null
    state.mode = snap.mode || state.mode
    const subtitle = snap.subtitle
    if (subtitle && subtitle.ok && subtitle.text) handleCaptionText(subtitle.text, nowMs)
    const stale = state.positionTrust === 'stale'
    const actions = (seenSubtitleEvents > 0 && !stale) ? ensureDirector().tick(nowMs) : []
    if (actions && actions.length) {
      for (const action of actions) {
        if (action.kind !== 'speak') continue
        state.actions.push({ ...action, at: nowMs })
        if (state.actions.length > 20) state.actions.shift()
        try { onAction?.(action, snapshot()) } catch {}
      }
    }
    state.spoilerBlocked = director.snapshot(nowMs).spoilerBlocked || 0
    emit()
  }

  function startTimer() {
    if (timer) return
    timer = globalThis.setInterval(runTick, 600)
  }
  function stopTimer() {
    if (!timer) return
    globalThis.clearInterval(timer)
    timer = 0
  }

  async function start({ srtText = '', audio = true } = {}) {
    if (pipeline) return snapshot()
    ensureDirector()
    if (srtText) setSrt(srtText)
    state.mode = 'starting'
    state.startedAt = now()
    state.error = null
    emit()
    capture = createScreenCapture({
      audio,
      sampleIntervalMs: 1000,
      onState: snap => { state.capture = snap; emit() },
      onError: info => { state.error = info?.reason || 'capture-error'; state.mode = 'error'; emit() },
      onEnded: () => { state.mode = 'ended'; director?.onEvent({ type: 'end', now: now() }); emit() },
    })
    const ocr = createRemoteOcr({ fetchImpl })
    pipeline = createScreenPipeline({
      capture,
      ocr: input => ocr.recognize(input),
      onState: () => emit(),
    })
    try {
      await pipeline.start()
      state.mode = 'live'
      startTimer()
    } catch (error) {
      state.error = String(error?.message || error)
      state.mode = 'error'
    }
    emit()
    return snapshot()
  }

  function pause() {
    if (!pipeline) return snapshot()
    pipeline.pause()
    director?.onEvent({ type: 'pause', now: now() })
    state.mode = 'paused'
    emit()
    return snapshot()
  }

  function resume() {
    if (!pipeline) return snapshot()
    pipeline.resume()
    director?.onEvent({ type: 'resume', now: now() })
    state.mode = 'live'
    emit()
    return snapshot()
  }

  function stop(reason = 'user') {
    stopTimer()
    if (pipeline) {
      try { pipeline.stop() } catch {}
      try { pipeline.destroy() } catch {}
    }
    director?.onEvent({ type: 'end', now: now() })
    pipeline = null
    capture = null
    state.mode = 'stopped'
    state.error = null
    emit()
    return { ...snapshot(), reason }
  }

  function tick(nowMs) {
    runTick()
    void nowMs
  }

  function subscribe(fn) {
    listeners.add(fn)
    return () => listeners.delete(fn)
  }

  function snapshot() {
    const directorSnap = director ? director.snapshot(now()) : null
    return {
      ...state,
      srtCues: srtCues.length,
      movieNowMs: movieNowMs == null ? null : Math.round(movieNowMs),
      speed: Number(speed.toFixed(2)),
      timeline: visibleCues(),
      director: directorSnap,
    }
  }

  return {
    start,
    pause,
    resume,
    stop,
    tick,
    subscribe,
    snapshot,
    setSrt,
    state,
    get director() { return director },
  }
}
