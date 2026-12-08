/**
 * R2-P2 · WP-B · Browser observation adapter (CONTRACT §11).
 *
 * The browser layer is the precise companion channel: `video.currentTime` tells
 * us exactly where the owner is, `textTracks` gives the current line as data,
 * and no pixels are needed. It talks to the already-installed dsh-chrome-bridge
 * 1.20.0 through `tools.execute({ name: 'browser_eval' })` (MIT, © OrderG-X);
 * the expression is read-only and returns one JSON object.
 *
 * Spoiler rule, enforced at the source: only cues whose `startTime` is at or
 * before `currentTime + 0.2` are allowed into the returned value. Future cues
 * never leave the page, so the host cannot leak them even by accident.
 *
 * Contract (frozen):
 *   createBrowserAdapter({ tools, bridge, music, config, now, logger }) ->
 *     { start(), stop(), poll(at), isActive(), snapshot() }
 *
 * Failure is degraded, never thrown: a missing tool, an `UNKNOWN_TOOL` reply,
 * a timeout or non-JSON output all set `status='unavailable'` and back off for
 * 30 s. `[]` from an unsupported page is normal and does not back off.
 */

import { createObservation } from './observation.js'

const DEFAULT_SAMPLE_MS = 1000
const DEFAULT_SUBMIT_EVERY_MS = 25000
const DEFAULT_TOOL_TIMEOUT_MS = 4000
const UNAVAILABLE_BACKOFF_MS = 30000
const SEEK_JUMP_SEC = 2
const TIMEOUT = Symbol('browser-timeout')

/**
 * The one eval expression. It must stay side-effect free: read the largest
 * ready <video>, read text-track cues only up to `t + 0.2`, read the B站
 * subtitle DOM (already rendered = already visible), and return plain JSON.
 * `bili.api` is returned for diagnostics only — it is NOT merged into the
 * subtitle, because a player API may hand back the whole track.
 */
export const BROWSER_EVAL_EXPRESSION = [
  '(() => {',
  '  const clean = (s) => String(s == null ? "" : s).replace(/[\\r\\n\\t]+/g, " ").trim().slice(0, 200);',
  '  let visibility = "visible";',
  '  try { visibility = document.visibilityState || "visible"; } catch (e) {}',
  '  const vs = Array.from(document.querySelectorAll("video")).filter((v) => v && v.readyState > 0 && v.clientWidth * v.clientHeight > 1);',
  '  vs.sort((a, b) => b.clientWidth * b.clientHeight - a.clientWidth * a.clientHeight);',
  '  const v = vs.length ? vs[0] : null;',
  '  let video = null;',
  '  let subtitle = { now: null, upcomingBlocked: true };',
  '  let bili = null;',
  '  if (v) {',
  '    const t = Number(v.currentTime) || 0;',
  '    video = { t: t, d: Number(v.duration) || 0, paused: !!v.paused, rate: Number(v.playbackRate) || 1 };',
  '    const horizon = t + 0.2;',
  '    let best = null;',
  '    try {',
  '      const tracks = Array.from(v.textTracks || []);',
  '      for (const track of tracks) {',
  '        const cues = track && track.cues ? Array.from(track.cues) : [];',
  '        for (const cue of cues) {',
  '          const start = Number(cue.startTime);',
  '          if (!Number.isFinite(start) || start > horizon) continue;',
  '          if (!best || start >= best.s) best = { s: start, text: clean(cue.text) };',
  '        }',
  '      }',
  '    } catch (e) { best = best || null; }',
  '    subtitle = { now: best && best.text ? best.text : null, upcomingBlocked: true };',
  '    try {',
  '      const p = window.player || window.__BpxPlayer__;',
  '      const api = p && typeof p.getSubtitle === "function" ? p.getSubtitle() : null;',
  '      let apiText = null;',
  '      if (typeof api === "string") {',
  '        const trimmed = api.trim();',
  '        if (trimmed.length > 0 && trimmed.length <= 120 && trimmed.indexOf("\\n") < 0 && trimmed.indexOf("\\r") < 0) apiText = clean(trimmed);',
  '      }',
  '      const domEl = document.querySelector(".bpx-player-subtitle-text");',
  '      const dom = domEl ? clean(domEl.textContent) : null;',
  '      bili = { api: apiText, dom: dom || null };',
  '    } catch (e) { bili = null; }',
  '    if (!subtitle.now && bili && bili.dom) subtitle = { now: bili.dom, upcomingBlocked: true };',
  '  }',
  '  let href = "";',
  '  let title = "";',
  '  let fullscreen = false;',
  '  try { href = location.href; title = document.title; } catch (e) {}',
  '  try { fullscreen = !!(document.fullscreenElement || document.webkitFullscreenElement); } catch (e) {}',
  '  return { href: href, title: title, visibility: visibility, video: video, subtitle: subtitle, bili: bili, fullscreen: fullscreen };',
  '})()',
].join('\n')

const SCENE_KEYWORDS = [
  ['comedy', /喜剧|搞笑|沙雕|整活|段子|脱口秀|小品|欢乐/i],
  ['sad', /悲剧|催泪|悲伤|虐心|泪目|刀子|离别|生离死别/i],
  ['thriller', /恐怖|惊悚|悬疑|灵异|鬼片|凶案|凶手|午夜/i],
  ['action', /动作|热血|战斗|格斗|武打|枪战|飙车|竞技/i],
  ['romance', /恋爱|爱情|甜宠|告白|心动|暧昧|撒糖|cp/i],
  ['game', /游戏|攻略|实况|排位|开黑|副本|boss|关卡/i],
  ['study', /课程|讲座|公开课|教程|教学|学习|考试|网课/i],
  ['coding', /代码|编程|程序|算法|开发|debug|重构|编译/i],
  ['music', /音乐|歌曲|mv|专辑|翻唱|演奏|歌单|live|演唱会/i],
]

const SCENE_CONFIDENCE = 0.55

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

function textOf(value, max = 200) {
  if (typeof value !== 'string') return ''
  return value.replace(/\s+/g, ' ').trim().slice(0, max)
}

function raceTimeout(promise, ms) {
  return new Promise((resolve, reject) => {
    let settled = false
    const finish = (fn, value) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      fn(value)
    }
    const timer = setTimeout(() => finish(resolve, TIMEOUT), Math.max(1, ms))
    Promise.resolve(promise).then(
      value => finish(resolve, value),
      error => finish(reject, error),
    )
  })
}

/** Seconds → `MM:SS` (`H:MM:SS` past an hour), matching the observation gist. */
export function formatClock(seconds) {
  const total = Math.max(0, Math.floor(Number(seconds) || 0))
  const h = Math.floor(total / 3600)
  const m = Math.floor((total % 3600) / 60)
  const s = total % 60
  const pad = n => String(n).padStart(2, '0')
  return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`
}

/** Keyword scene classification; no match is `unknown` (never guessed further). */
export function classifySceneFromText(value) {
  const text = String(value || '')
  for (const [scene, pattern] of SCENE_KEYWORDS) {
    if (pattern.test(text)) return { scene, confidence: SCENE_CONFIDENCE }
  }
  return { scene: 'unknown', confidence: SCENE_CONFIDENCE }
}

function resultText(result) {
  if (!result || result.isError) return ''
  const blocks = Array.isArray(result.content) ? result.content : []
  for (const block of blocks) {
    if (block && block.type === 'text' && typeof block.text === 'string') return block.text
  }
  if (typeof result.value === 'string') return result.value
  if (result.value && typeof result.value === 'object') {
    try { return JSON.stringify(result.value) } catch { return '' }
  }
  return ''
}

function parsePayload(text) {
  const raw = String(text || '').trim()
  if (!raw) return null
  try {
    const value = JSON.parse(raw)
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null
  } catch {
    const start = raw.indexOf('{')
    const end = raw.lastIndexOf('}')
    if (start < 0 || end <= start) return null
    try {
      const value = JSON.parse(raw.slice(start, end + 1))
      return value && typeof value === 'object' && !Array.isArray(value) ? value : null
    } catch {
      return null
    }
  }
}

function normalizeVideo(raw) {
  if (!raw || typeof raw !== 'object') return null
  const t = Number(raw.t)
  if (!Number.isFinite(t) || t < 0) return null
  const d = Number(raw.d)
  const rate = Number(raw.rate)
  return {
    t,
    d: Number.isFinite(d) && d > 0 ? d : 0,
    paused: raw.paused === true,
    rate: Number.isFinite(rate) && rate > 0 ? rate : 1,
  }
}

/**
 * @param {object} options
 * @param {object|null} options.tools host tools service (`schemas`, `execute`)
 * @param {object} options.bridge session-bridge (`submit(obs)`)
 * @param {object|null} [options.music] music-state
 * @param {object} [options.config] `browser` section or the whole companion config
 * @param {() => number} [options.now]
 * @param {object} [options.logger]
 */
export function createBrowserAdapter({
  tools = null,
  bridge,
  music = null,
  config = {},
  now = Date.now,
  logger = null,
} = {}) {
  const cfg = sectionOf(config, 'browser')
  let enabled = cfg.enabled !== false
  const sampleMs = Math.max(1, numberOr(cfg.sampleMs, DEFAULT_SAMPLE_MS))
  const submitEveryMs = Math.max(0, numberOr(cfg.submitEveryMs, DEFAULT_SUBMIT_EVERY_MS))
  const toolTimeoutMs = Math.max(1, numberOr(cfg.toolTimeoutMs, DEFAULT_TOOL_TIMEOUT_MS))
  // chrome-bridge refuses an unnamed tab; the report's contract is "the page
  // the owner is looking at", so default to the active tab.
  const tab = typeof cfg.tab === 'string' && cfg.tab.trim() ? cfg.tab.trim() : 'active'

  let timer = null
  let polling = false
  let callSeq = 0
  let status = 'idle'
  let availableFlag = false
  let reason = null
  let lastPollAt = null
  let lastSubmitAt = null
  let lastTitle = null
  let lastPosition = null
  let lastVideo = null
  let lastVisible = false
  let lastFullscreen = false
  let lastScene = 'unknown'
  let lastSubtitle = null
  let retryAt = null
  let submits = 0
  let errors = 0
  // Submit-throttle inputs: the last *polled* position and the last submitted state.
  let prevPollT = null
  let prevPollAt = null
  let submittedPaused = null
  let submittedScene = null

  function readMusic() {
    try {
      return music?.get?.() ?? null
    } catch {
      return null
    }
  }

  function markUnavailable(at, why) {
    availableFlag = false
    status = 'unavailable'
    reason = why
    errors += 1
    retryAt = Number.isFinite(at) ? at + UNAVAILABLE_BACKOFF_MS : now() + UNAVAILABLE_BACKOFF_MS
    logger?.debug?.(`browser-adapter: unavailable (${why}); backoff ${UNAVAILABLE_BACKOFF_MS}ms`)
  }

  function markOk() {
    availableFlag = true
    retryAt = null
    reason = null
  }

  function shouldSubmit(at, video, scene) {
    if (submittedScene === null) return true
    if (video.paused !== submittedPaused) return true
    if (scene !== submittedScene) return true
    // Seek detection compares the observed advance with natural playback, so a
    // 2× rate is not mistaken for a seek on every poll.
    if (prevPollT !== null && prevPollAt !== null && !video.paused) {
      const expected = ((at - prevPollAt) / 1000) * video.rate
      if (Math.abs(video.t - prevPollT - expected) > SEEK_JUMP_SEC) return true
    }
    return at - (lastSubmitAt ?? -Infinity) >= submitEveryMs
  }

  async function poll(at = now()) {
    const atMs = Number.isFinite(at) ? at : now()
    if (!enabled) {
      status = 'disabled'
      reason = 'disabled'
      return snapshot()
    }
    if (polling) return snapshot()
    if (!availableFlag && retryAt !== null && atMs < retryAt) return snapshot()
    if (!tools || typeof tools.execute !== 'function') {
      markUnavailable(atMs, 'no-tools')
      return snapshot()
    }

    polling = true
    lastPollAt = atMs
    callSeq += 1
    const controller = typeof AbortController === 'function' ? new AbortController() : null
    try {
      let pending
      try {
        pending = tools.execute({
          callId: `fatfish-browser-${callSeq}`,
          name: 'browser_eval',
          arguments: {
            expression: BROWSER_EVAL_EXPRESSION,
            ...(tab ? { tab } : {}),
          },
          ...(controller ? { signal: controller.signal } : {}),
        })
      } catch (error) {
        markUnavailable(atMs, `execute-threw: ${String(error?.message || error)}`)
        return snapshot()
      }
      let result
      try {
        result = await raceTimeout(pending, toolTimeoutMs)
      } catch (error) {
        markUnavailable(atMs, `execute-failed: ${String(error?.message || error)}`)
        return snapshot()
      }
      if (result === TIMEOUT) {
        try { controller?.abort() } catch { /* best effort */ }
        markUnavailable(atMs, 'timeout')
        return snapshot()
      }
      if (!result || result.isError) {
        const error = result?.error ?? null
        const code = error?.info?.code || error?.code || error?.message || 'tool-error'
        markUnavailable(atMs, String(code))
        return snapshot()
      }
      const payload = parsePayload(resultText(result))
      if (!payload) {
        markUnavailable(atMs, 'bad-json')
        return snapshot()
      }

      markOk()
      // Full-screen playback is a hard DND in v3 §5.2. The screen layer is
      // paused while the browser is active, so the browser poll is the only
      // source of this fact.
      try {
        bridge.setDnd?.({ fullscreen: payload.fullscreen === true }, 'browser')
      } catch {
        /* DND is advisory */
      }
      const title = textOf(payload.title, 200)
      const href = typeof payload.href === 'string' ? payload.href : ''
      const visibility = typeof payload.visibility === 'string' ? payload.visibility : 'visible'
      const visible = visibility !== 'hidden'
      const video = normalizeVideo(payload.video)
      const subtitle = payload.subtitle && typeof payload.subtitle === 'object'
        ? (textOf(payload.subtitle.now, 200) || null)
        : null

      lastTitle = title || href || lastTitle
      lastVisible = visible
      lastVideo = video
      lastFullscreen = payload.fullscreen === true
      lastPosition = video ? { t: video.t, d: video.d, paused: video.paused, rate: video.rate } : null
      lastSubtitle = subtitle
      status = video ? 'ok' : 'no-video'

      const { scene } = classifySceneFromText([title, subtitle || '', href].filter(Boolean).join(' '))
      lastScene = scene

      // No video → nothing positional to observe; do not submit.
      if (!video) {
        prevPollT = null
        prevPollAt = atMs
        return snapshot()
      }

      const submitNow = shouldSubmit(atMs, video, scene)
      prevPollT = video.t
      prevPollAt = atMs
      if (!submitNow) return snapshot()

      const observation = createObservation({
        source: 'browser',
        at: atMs,
        scene,
        sceneConfidence: SCENE_CONFIDENCE,
        gist: `正在看《${title || '当前页面'}》 ${formatClock(video.t)}`,
        comment: subtitle,
        intensity: 5,
        url: href || null,
        title: title || null,
        position: { t: video.t, d: video.d, paused: video.paused, rate: video.rate },
        subtitle,
        music: readMusic(),
      })

      let accepted = false
      try {
        const outcome = bridge?.submit?.(observation)
        accepted = Boolean(outcome && outcome.accepted !== false)
      } catch (error) {
        errors += 1
        reason = `submit-failed: ${String(error?.message || error)}`
        logger?.warn?.(`browser-adapter: bridge.submit threw (${reason})`)
      }
      if (accepted) {
        submits += 1
        reason = null
      }
      // The throttle state advances on every attempt, accepted or not: a policy
      // rejection already recorded the observation, and retrying the same frame
      // every second would spam the bridge. `submits` still counts deliveries.
      lastSubmitAt = atMs
      submittedPaused = video.paused
      submittedScene = scene
      return snapshot()
    } catch (error) {
      // The adapter must never take the host down: degrade and retry later.
      markUnavailable(atMs, `error: ${String(error?.message || error)}`)
      return snapshot()
    } finally {
      polling = false
    }
  }

  function start() {
    if (timer !== null) return
    timer = setInterval(() => {
      void poll()
    }, sampleMs)
    timer?.unref?.()
  }

  function stop() {
    if (timer === null) return
    clearInterval(timer)
    timer = null
  }

  /** True when the browser layer currently owns the foreground. */
  function isActive() {
    // `available` is required: a stale last-good video must not keep the screen
    // layer paused forever after Chrome closed or the tool went away.
    // AC6: any visible page that owns a video (playing OR paused) or is in
    // fullscreen keeps the screen layer paused; only a page with neither hands
    // the foreground back to the screen layer.
    if (!enabled || !availableFlag || !lastVisible) return false
    return Boolean(lastVideo || lastFullscreen)
  }

  function snapshot() {
    return {
      status,
      available: availableFlag,
      enabled,
      reason,
      lastPollAt,
      lastSubmitAt,
      lastTitle,
      lastPosition,
      lastScene,
      lastSubtitle,
      submits,
      errors,
      retryAt,
      visible: lastVisible,
      fullscreen: lastFullscreen,
      active: isActive(),
    }
  }

  return { start, stop, poll, isActive, snapshot }
}
