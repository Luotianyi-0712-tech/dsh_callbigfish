/**
 * R2-P2 · WP-B · Screen sampling loop (CONTRACT §8).
 *
 * One tick = gating → dice → capture → vision → observation → bridge.submit.
 * The rhythm layer is ported from dsh-pet-watch 0.3.2 `watch_loop.py` (MIT,
 * © learner202699): skip the sample by chance, never past max silence, and
 * tolerate a prose reply instead of demanding JSON. Intensity is handed on in
 * the observation; policy (not this loop) turns it into the speak chance.
 * The I/O ends are replaced: capture comes from the desktop shell through
 * capture-client, and output is one normalized observation handed to
 * session-bridge — this module never publishes on the cue bus.
 *
 * Contract (frozen):
 *   createScreenLoop({ capture, vision, bridge, music, config, now, random,
 *                      logger, isBrowserActive }) ->
 *     { start(), stop(), tick(at), setEnabled(v), snapshot() }
 *
 * Sampling rules:
 *  - intervalSec gate first, then pSample dice; no dice ⇒ no screenshot and no
 *    model call (the cost gate is the point);
 *  - maxSilenceSec forces one look after a long gap;
 *  - a failed capture/model call is skipped, never described from imagination;
 *  - `isBrowserActive()` pauses screen sampling while the browser layer owns
 *    the foreground (it has exact playback position; screenshots cannot);
 *  - 节拍模式（陪伴设置里「说话间隔」= N 秒，即 `cadenceGapMs()` > 0）：采样必须
 *    跟得上节拍 —— 跳过 pSample 骰子、有效间隔压到 min(intervalSec, N)，且不再
 *    给浏览器层让位（两层可以同时产观察，`submitVoice` 用最后到达的一条）。这样
 *    「每 N 秒必须说一句」才总有新鲜观察可用；没有观察的时代码只会沉默并记原因。
 */

import { createObservation } from './observation.js'

const DEFAULT_INTERVAL_SEC = 12
const DEFAULT_P_SAMPLE = 20
const DEFAULT_MAX_SILENCE_SEC = 120
const DEFAULT_MAX_SIDE = 1280
const DEFAULT_MEMORY_ROUNDS = 5
const DEFAULT_TIMEOUT_MS = 15000
const POLL_MS = 1000

function sectionOf(config, key) {
  if (config && typeof config === 'object' && !Array.isArray(config) && config[key] && typeof config[key] === 'object') {
    return config[key]
  }
  return config && typeof config === 'object' && !Array.isArray(config) ? config : {}
}

function numberOr(value, fallback) {
  const n = Number(value)
  return Number.isFinite(n) && n >= 0 ? n : fallback
}

/** Resolve with null after `ms`; the losing promise is never left unhandled. */
function raceTimeout(promise, ms) {
  return new Promise(resolve => {
    let settled = false
    const finish = value => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(value)
    }
    const timer = setTimeout(() => finish(null), Math.max(1, ms))
    Promise.resolve(promise).then(finish, () => finish(null))
  })
}

/**
 * @param {object} options
 * @param {object} options.capture capture-client
 * @param {object} options.vision vision backend
 * @param {object} options.bridge session-bridge (`submit(obs)`)
 * @param {object|null} [options.music] music-state
 * @param {object} [options.config] `screen` section or the whole companion config
 * @param {() => number} [options.now]
 * @param {() => number} [options.random]
 * @param {object} [options.logger]
 * @param {() => boolean} [options.isBrowserActive]
 * @param {() => number} [options.cadenceGapMs] 节拍间隔（毫秒）；0 = 普通采样。
 *   每次 tick 现读，所以用户在设置里改间隔立刻生效。
 */
export function createScreenLoop({
  capture,
  vision,
  bridge,
  music = null,
  config = {},
  now = Date.now,
  random = Math.random,
  logger = null,
  isBrowserActive = () => false,
  cadenceGapMs = () => 0,
} = {}) {
  const cfg = sectionOf(config, 'screen')
  let enabled = cfg.enabled !== false
  const intervalMs = Math.max(1, numberOr(cfg.intervalSec, DEFAULT_INTERVAL_SEC)) * 1000
  const pSample = Math.max(0, Math.min(100, numberOr(cfg.pSample, DEFAULT_P_SAMPLE)))
  const maxSilenceMs = Math.max(0, numberOr(cfg.maxSilenceSec, DEFAULT_MAX_SILENCE_SEC)) * 1000
  const maxSide = Math.max(1, Math.round(numberOr(cfg.maxSide, DEFAULT_MAX_SIDE)))
  const memoryRounds = Math.max(0, Math.round(numberOr(cfg.memoryRounds, DEFAULT_MEMORY_ROUNDS)))
  const timeoutMs = Math.max(1, numberOr(cfg.timeoutMs, DEFAULT_TIMEOUT_MS))

  let timer = null
  let inFlight = false
  let attempts = 0
  let samples = 0
  let captures = 0
  let visionCalls = 0
  let observations = 0
  let submitted = 0
  let lastAttemptAt = null
  let lastSampleAt = null
  let lastObservation = null
  let lastSkip = null
  let lastError = null
  const skipped = Object.create(null)
  const recentGists = []

  function skip(reason) {
    skipped[reason] = (skipped[reason] || 0) + 1
    lastSkip = reason
    return { ok: false, skipped: reason }
  }

  function readMusic() {
    try {
      return music?.get?.() ?? null
    } catch {
      return null
    }
  }

  function browserActive() {
    try {
      return Boolean(isBrowserActive())
    } catch (error) {
      logger?.warn?.(`screen-loop: isBrowserActive threw (${String(error?.message || error)})`)
      return false
    }
  }

  /** 节拍间隔（毫秒）；读不到 / 非法 / 0 都按「普通采样」处理。 */
  function cadenceGap() {
    try {
      const value = Number(typeof cadenceGapMs === 'function' ? cadenceGapMs() : cadenceGapMs)
      return Number.isFinite(value) && value > 0 ? value : 0
    } catch (error) {
      logger?.warn?.(`screen-loop: cadenceGapMs threw (${String(error?.message || error)})`)
      return 0
    }
  }

  function captureReady() {
    if (!capture) return false
    if (typeof capture.available !== 'function') return true
    try {
      return capture.available() === true
    } catch (error) {
      logger?.warn?.(`screen-loop: capture.available() threw (${String(error?.message || error)})`)
      return false
    }
  }

  function rememberGist(gist) {
    const text = typeof gist === 'string' ? gist.trim() : ''
    if (!text || memoryRounds === 0) return
    recentGists.push(text.slice(0, 60))
    while (recentGists.length > memoryRounds) recentGists.shift()
  }

  /**
   * Evaluate one sampling opportunity. Never throws; every gate is a counted
   * skip so the panel can explain why nothing was said.
   */
  async function tick(at = now()) {
    const atMs = Number.isFinite(at) ? at : now()
    if (!enabled) return skip('disabled')
    if (inFlight) return skip('inflight')
    if (!captureReady()) return skip('capture-unavailable')
    const cadence = cadenceGap()
    // 节拍模式：浏览器层不再挡住屏幕层。两层各产观察，bridge 用最后到达的一条。
    if (cadence === 0 && browserActive()) return skip('browser-active')
    // 节拍模式：有效间隔压到 min(intervalSec, N)，保证每 N 秒至少有一次观察。
    const effectiveIntervalMs = cadence > 0 ? Math.min(intervalMs, cadence) : intervalMs
    if (lastAttemptAt !== null && atMs - lastAttemptAt < effectiveIntervalMs) return skip('interval')

    attempts += 1
    lastAttemptAt = atMs

    const force = lastSampleAt === null || (maxSilenceMs > 0 && atMs - lastSampleAt >= maxSilenceMs)
    // 节拍模式不看骰子：到点的一拍必须有观察，否则「每 N 秒说一句」就落空了。
    if (cadence === 0 && !force && random() * 100 >= pSample) return skip('sample')

    inFlight = true
    let frame = null
    try {
      samples += 1
      try {
        frame = await raceTimeout(capture.request({ maxSide, at: atMs }), timeoutMs)
      } catch (error) {
        lastError = `capture-failed: ${String(error?.message || error)}`
        return skip('capture-failed')
      }
      if (!frame || typeof frame.jpegBase64 !== 'string' || !frame.jpegBase64) {
        lastError = 'capture-failed'
        return skip('capture-failed')
      }
      captures += 1

      // §5.2/AC4: the shell frame is the only source of fullscreen/input
      // facts on the host. Feed them into the speech gate; the frame before
      // the next one clears a stale "input active" (lastInputMs grows when
      // the owner stops typing).
      try {
        const idle = Number(frame.lastInputMs ?? frame.inputIdleMs)
        bridge.setDnd?.({
          fullscreen: frame.fullscreen === true,
          inputActive: Number.isFinite(idle) && idle > 0 && idle < 15000,
        }, 'screen')
      } catch {
        /* DND is advisory */
      }

      visionCalls += 1
      let reading = null
      try {
        reading = await raceTimeout(vision.analyze({
          jpegBase64: frame.jpegBase64,
          width: frame.width,
          height: frame.height,
          foreground: frame.foreground ?? null,
          music: readMusic(),
          at: atMs,
        }), timeoutMs)
      } catch (error) {
        lastError = `vision-failed: ${String(error?.message || error)}`
        return skip('vision-failed')
      }
      if (!reading) {
        lastError = 'vision-failed'
        return skip('vision-failed')
      }

      const observation = createObservation({
        source: 'screen',
        at: atMs,
        scene: reading.scene,
        sceneConfidence: Number.isFinite(reading.sceneConfidence) ? reading.sceneConfidence : 0.6,
        gist: reading.gist || '',
        comment: reading.comment ?? null,
        intensity: reading.intensity,
        foreground: frame.foreground ?? null,
        music: readMusic(),
      })
      observations += 1
      lastObservation = observation
      lastSampleAt = atMs
      lastError = null
      rememberGist(observation.gist)

      let result = null
      try {
        result = bridge.submit(observation)
      } catch (error) {
        lastError = `submit-failed: ${String(error?.message || error)}`
        logger?.warn?.(`screen-loop: bridge.submit threw (${lastError})`)
      }
      if (result && result.accepted !== false) submitted += 1
      return { ok: true, observation, submitted: Boolean(result && result.accepted !== false) }
    } catch (error) {
      lastError = String(error?.message || error)
      logger?.warn?.(`screen-loop: tick failed (${lastError})`)
      return skip('error')
    } finally {
      inFlight = false
    }
  }

  function start() {
    if (timer !== null) return
    timer = setInterval(() => {
      void tick()
    }, POLL_MS)
    timer?.unref?.()
  }

  function stop() {
    if (timer === null) return
    clearInterval(timer)
    timer = null
  }

  function setEnabled(value) {
    enabled = value === true
    return enabled
  }

  function snapshot() {
    const cadence = cadenceGap()
    return {
      enabled,
      // 节拍模式下 loop 会忽略骰子与浏览器让位；把读数透出去方便状态页核对。
      cadence: { enabled: cadence > 0, gapMs: cadence },
      attempts,
      samples,
      captures,
      visionCalls,
      observations,
      submitted,
      skipped: { ...skipped },
      lastAttemptAt,
      lastSampleAt,
      lastObservation,
      lastSkip,
      lastError,
      recent: recentGists.slice(),
      music: readMusic(),
    }
  }

  return { start, stop, tick, setEnabled, snapshot }
}
