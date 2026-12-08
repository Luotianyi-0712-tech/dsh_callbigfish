/**
 * Behavior — who decides what she does when nobody is talking to her.
 *
 * Port of DeepFish `Behavior.cs` `Tick` as a pure module: no DOM, no timers,
 * no clock of its own. The client ticks it once a second and forwards what it
 * returns; S5's interaction layer feeds `handle()`; S6 keeps the speaking
 * director. This file only owns the *idle* decisions:
 *
 *   every 12–24 s (owner 2026-11-29: livelier, but each action still holds)
 *   ├─ 小动作  35 %  one of the 11 ported IdleMoods + curious/focus (2/1)
 *   │                (late night 打哈欠/打瞌睡 weigh ×4)
 *   ├─ 嘀咕    35 %  one `mutter` line (conditions + ×15/×4/×1 weights)
 *   └─ 小剧场  30 %  one skit, played step by step (cue + text + dwell)
 *
 *   every 15–25 s  one short expression flash (`blush` / `heartEyes` / …),
 *                  independent of the draw clock; `circleEyes` is out of the
 *                  idle pool (owner: “这个表情痴呆，减少”).
 *
 * A category with nothing eligible this moment does not take part; the other
 * weights are renormalised (Behavior.cs does the same). Nothing repeats twice
 * in a row: the mood pool drops the last mood, skits drop the last title and
 * `content.js` drops the last two texts.
 *
 * `Quiet` (focus/番茄钟) keeps only 思考/发呆/歪头 and silences mutter + skits.
 * While `speaking` she yields: an in-flight skit/prop is cancelled, no new
 * draw is scheduled ahead — her speaking performance owns the body until it
 * ends.
 *
 * Glasses (owner's new adaptation, METHOD G7): from `tool/call` until
 * `tool/result` + 2 s she wears 黑框眼镜; the first 3 s also show the 加载
 * expression. The caller passes `ctx.activity = 'tool'` (or `handle()`s the
 * tool events); the module emits `notice` events, it never touches a renderer.
 *
 * Events (`tick` and `handle` both return arrays):
 *   { type:'mood',  name }
 *   { type:'flash', name, durationMs }
 *   { type:'text',  text, cue, seconds, source }
 *   { type:'notice', kind:'glasses'|'loading'|'prop', ... }
 */
import { MOODS, IDLE_MOODS, SLEEPY } from './moods.js'
import { createContent } from './content.js'
import { moodHoldSeconds } from './body-dsl.js'
import { TEMPO } from './tempo.js'

/** Full idle draw interval (owner 2026-11-29: 16–30 s, livelier than 45–90). */
export const IDLE_INTERVAL_MIN_MS = TEMPO.idle.minSec * 1000
export const IDLE_INTERVAL_MAX_MS = TEMPO.idle.maxSec * 1000
/** First action after page load: quick enough to be noticed. */
export const FIRST_IDLE_MIN_MS = 4000
export const FIRST_IDLE_MAX_MS = 8000

/** Idle expression flash interval (S4-AC6 / owner row 3: 15–25 s). */
export const FLASH_INTERVAL_MIN_MS = TEMPO.flash.minSec * 1000
export const FLASH_INTERVAL_MAX_MS = TEMPO.flash.maxSec * 1000
/** Short accent length; the engine's flash release fades it out on its own. */
export const FLASH_DURATION_MS = 1600

/** 待机小动作 35 : 固定嘀咕 35 : 小剧场 30 (Behavior.cs, owner 2026-11-14). */
export const KIND_WEIGHTS = Object.freeze({ mood: 55, mutter: 25, skit: 20 })

/** Quiet (focus work): the three quiet moods only. */
export const QUIET_MOODS = Object.freeze(['思考', '发呆', '歪头'])

/** The owner's two extra idles; curious comes twice as often as focus. */
export const EXTRA_MOOD_WEIGHTS = Object.freeze({ curious: 2, focus: 1 })
/** Force one curious/focus at least this often when the lottery is quiet. */
export const EXTRA_FORCE_MS = 90 * 1000

/**
 * Idle flash pool (owner row 17: `circleEyes` removed — it reads “痴呆”; keep
 * the rest of the expressive accents, `blackFace` included, row 18).
 */
export const IDLE_FLASH_POOL = Object.freeze([
  'blush', 'heartEyes', 'tears', 'sweatDrop', 'bigTeeth', 'gtlt', 'smugEyes',
  'laugh', 'pout', 'wink', 'gasp', 'blackFace', 'cry',
])

/** Per-mood idle weights: `发呆` 0.4 and `pondering` 0.2 against a 1.0 base. */
export const MOOD_WEIGHTS = Object.freeze({ 发呆: 0.4, pondering: 0.2, 摇曳: 3, 歪头: 1.6 })

/** Deep night is 23:00–06:00, when sleepiness weighs ×4 (Behavior.cs). */
export function isDeepNight(hour) {
  const value = Number(hour)
  return value >= 23 || value < 6
}

/** Weight of one idle mood at a given local hour. */
export function idleWeight(name, hour) {
  if (SLEEPY.includes(name) && isDeepNight(hour)) return 4
  return MOOD_WEIGHTS[name] ?? EXTRA_MOOD_WEIGHTS[name] ?? 1
}

/** How long a mood holds (`moods.js` `seconds`), never a line wait. */
export function moodSeconds(name) {
  const seconds = MOODS[name]?.seconds
  return Number.isFinite(seconds) && seconds > 0 ? seconds : 3
}

/** Glasses stay until `tool/result` + this fade (owner: 2 s). */
export const GLASSES_FADE_MS = 8000
/** 加载 expression at a tool call (owner: 3 s). */
export const LOADING_MS = 6000
export const GLASSES = '黑框眼镜'

/** S5 seam: an interaction zone picks the same mood DeepFish would. */
export const CLICK_MOODS = Object.freeze({
  head: '摸头', face: '戳脸', hand: '开心', skirt: '护裙', tail: '震惊', body: '心虚',
})
export const HOVER_MOODS = Object.freeze({
  head: '悬停头', face: '悬停脸', hand: '悬停手', skirt: '悬停裙', tail: '悬停尾', body: '悬停身',
})

function clamp(value, lo, hi) { return Math.min(hi, Math.max(lo, value)) }

function toMs(value) {
  const raw = value instanceof Date ? value.getTime() : Number(value)
  return Number.isFinite(raw) ? raw : Date.now()
}

function weightedPick(items, random, weightOf = item => item.weight) {
  if (!items.length) return null
  const weights = items.map(item => {
    const value = Number(weightOf(item))
    return Number.isFinite(value) && value > 0 ? value : 0
  })
  const total = weights.reduce((sum, value) => sum + value, 0)
  if (!(total > 0)) return null
  let left = clamp(Number(random()) || 0, 0, 0.999999) * total
  for (let i = 0; i < items.length; i += 1) {
    left -= weights[i]
    if (left < 0) return items[i]
  }
  return items[items.length - 1]
}

/** DeepFish `PlayTextIdle` dwell: at least 5 s, or 0.12 s per char + 1 s. */
function mutterSeconds(text) {
  return Math.max(5, String(text ?? '').length * 0.12 + 1)
}

/**
 * DeepFish `PlaySkit`: a step may hold several alternative bubbles separated
 * by `｜`; each performance picks one (e.g. “那个……你都看到了？｜不要这样盯着我”).
 */
function pickSkitText(text, rand) {
  const value = String(text ?? '')
  if (!value.includes('｜')) return value
  const parts = value.split('｜').map(part => part.trim()).filter(Boolean)
  if (parts.length <= 1) return value
  const index = Math.floor(clamp(Number(rand()) || 0, 0, 0.999999) * parts.length)
  return parts[index]
}

/** DeepFish `PlaySkit` dwell for one step. */
function skitDwellSeconds(step) {
  const explicit = Number(step?.seconds)
  const text = String(step?.text ?? '')
  return Math.max(1, Math.max(Number.isFinite(explicit) ? explicit : 0, text.length * 0.12 + 0.3))
}

/**
 * @param {object} [options]
 * @param {Function|number} [options.now] clock for `handle()` / content conditions
 * @param {Function} [options.random] injected PRNG
 * @param {object} [options.content] injected content (tests / alternate data)
 * @param {boolean} [options.enabled] initial enabled flag (default true)
 */
export function createBehavior(options = {}) {
  const clock = options.now ?? Date.now
  const random = typeof options.random === 'function' ? options.random : Math.random
  const extraFloorMs = Number.isFinite(options.extraFloorMs) ? Math.max(0, options.extraFloorMs) : EXTRA_FORCE_MS
  const content = options.content && typeof options.content.candidates === 'function'
    ? options.content
    : createContent({ now: clock, random })

  let enabled = options.enabled !== false
  let quiet = false
  let lastTickAt = null
  let lastSpeaking = false
  let nextIdleAt = null
  let nextFlashAt = null
  let flashCount = 0
  let lastFlashName = null
  let activeMood = null
  let skit = null
  let lastMoodName = null
  // Guarantee the owner's curious/focus at least once every 8 minutes, even
  // though a 45–90 s idle clock only draws ~3 moods per 10 minutes.
  let lastExtraAt = null
  let lastSkitName = null
  let lastDraw = null
  let toolActive = false
  let glasses = false
  let glassesOffAt = 0
  let lastActivity = null
  const history = []
  const activeProps = new Map()

  function nowValue() {
    return toMs(typeof clock === 'function' ? clock() : clock)
  }

  function rollInterval() {
    const raw = clamp(Number(random()) || 0, 0, 0.999999)
    return Math.round(IDLE_INTERVAL_MIN_MS + raw * (IDLE_INTERVAL_MAX_MS - IDLE_INTERVAL_MIN_MS))
  }

  function rollFlashInterval() {
    const raw = clamp(Number(random()) || 0, 0, 0.999999)
    return Math.round(FLASH_INTERVAL_MIN_MS + raw * (FLASH_INTERVAL_MAX_MS - FLASH_INTERVAL_MIN_MS))
  }

  /** One accent from the idle pool; never the same name twice in a row. */
  function pickFlash() {
    const pool = IDLE_FLASH_POOL.filter(name => name !== lastFlashName)
    const index = Math.floor(clamp(Number(random()) || 0, 0, 0.999999) * pool.length)
    return pool[index] ?? IDLE_FLASH_POOL[0]
  }

  /** Advance the independent 15–25 s flash clock (never while quiet/speaking). */
  function flashTick(time, events) {
    if (quiet) {
      nextFlashAt = null
      return
    }
    if (nextFlashAt === null) {
      nextFlashAt = time + rollFlashInterval()
      return
    }
    if (time < nextFlashAt) return
    const name = pickFlash()
    lastFlashName = name
    flashCount += 1
    nextFlashAt = time + rollFlashInterval()
    events.push({ type: 'flash', name, durationMs: FLASH_DURATION_MS })
  }

  function record(draw) {
    lastDraw = draw
    history.push(draw)
    if (history.length > 400) history.shift()
  }

  function startProp(prop, until, events) {
    if (!prop) return
    if (!activeProps.has(prop)) {
      events.push({ type: 'notice', kind: 'prop', prop, on: true })
    }
    activeProps.set(prop, Math.max(activeProps.get(prop) ?? 0, until))
  }

  function stopProps(events) {
    for (const prop of activeProps.keys()) {
      events.push({ type: 'notice', kind: 'prop', prop, on: false })
    }
    activeProps.clear()
  }

  function propsTick(time, events) {
    for (const [prop, until] of [...activeProps.entries()]) {
      if (time < until) continue
      activeProps.delete(prop)
      events.push({ type: 'notice', kind: 'prop', prop, on: false })
    }
  }

  /** Glasses/loading state; `activity` is `'tool'` (or true) while a tool runs. */
  function activityTick(time, activity, events) {
    lastActivity = activity === true ? 'tool' : (activity ?? null)
    const next = Boolean(activity)
    if (next !== toolActive) {
      toolActive = next
      if (next) {
        glassesOffAt = 0
        if (!glasses) {
          glasses = true
          events.push({ type: 'notice', kind: 'glasses', on: true, prop: GLASSES })
        }
        events.push({ type: 'notice', kind: 'loading', name: '加载', seconds: LOADING_MS / 1000, on: true })
      } else {
        glassesOffAt = time + GLASSES_FADE_MS
      }
    }
    if (!toolActive && glasses && glassesOffAt && time >= glassesOffAt) {
      glasses = false
      glassesOffAt = 0
      events.push({ type: 'notice', kind: 'glasses', on: false, prop: GLASSES })
    }
  }

  /** Draw context for `content.js`: local moment, affection level, birthday. */
  function drawContext(time, ctx) {
    return {
      at: time,
      level: Number.isFinite(Number(ctx.level)) ? Math.max(0, Math.floor(Number(ctx.level))) : 0,
      birthday: ctx.birthday ?? null,
      random,
    }
  }

  function drawMood(time, ctx, events, forced = false) {
    const hour = new Date(time).getHours()
    const extraNames = Object.keys(EXTRA_MOOD_WEIGHTS)
    const base = quiet ? QUIET_MOODS : [...IDLE_MOODS, ...extraNames]
    let pool = base.filter(name => name !== lastMoodName && MOODS[name])
    if (!pool.length) return false
    // At least one curious/focus per 8 minutes: when the clock is due and the
    // lottery has not produced one, restrict this draw to the two extras.
    if (!quiet && extraFloorMs > 0 && lastExtraAt !== null && time - lastExtraAt >= extraFloorMs) {
      const forced = extraNames.filter(name => name !== lastMoodName && MOODS[name])
      if (forced.length) pool = forced
    }
    const picked = weightedPick(
      pool.map(name => ({ name, weight: idleWeight(name, hour) })),
      random,
    )
    if (!picked) return false
    if (extraNames.includes(picked.name)) lastExtraAt = time
    lastMoodName = picked.name
    activeMood = { name: picked.name, until: time + moodSeconds(picked.name) * 1000 }
    record({ at: time, kind: 'mood', name: picked.name, ...(forced ? { forced: true } : {}) })
    nextIdleAt = time + rollInterval()
    events.push({ type: 'mood', name: picked.name, idle: true })
    return true
  }

  function drawMutter(time, ctx, events) {
    const entry = content.pick('mutter', drawContext(time, ctx))
    if (!entry) return false
    const seconds = mutterSeconds(entry.text)
    record({ at: time, kind: 'mutter', name: null, text: entry.text })
    nextIdleAt = time + rollInterval()
    startProp(entry.prop, time + seconds * 1000, events)
    events.push({
      type: 'text',
      text: entry.text,
      cue: entry.cue,
      seconds,
      source: 'idle',
    })
    return true
  }

  function skitTick(time, events) {
    // One step per tick: a suspended tab must not dump a whole scene into the
    // bubble at once (the client only ever shows the newest line).
    if (!skit || time < skit.nextAt) return
    const step = skit.steps[skit.index]
    if (!step) {
      skit = null
      return
    }
    const text = pickSkitText(step.text, random)
    const seconds = Math.max(1, Math.max(
      Number.isFinite(Number(step.seconds)) ? Number(step.seconds) : 0,
      text.length * 0.12 + 0.3,
    ))
    events.push({
      type: 'text',
      text,
      cue: step.cue || null,
      seconds,
      source: 'idle',
    })
    skit.index += 1
    if (skit.index >= skit.steps.length) {
      skit = null
      return
    }
    skit.nextAt = time + seconds * 1000
  }

  function drawSkit(time, ctx, events) {
    const scene = content.pickSkit(drawContext(time, ctx))
    if (!scene) return false
    lastSkitName = scene.name
    record({ at: time, kind: 'skit', name: scene.name })
    nextIdleAt = time + rollInterval()
    // The prop is worn for the whole scene (DeepFish `PutOn(props, total+1)`).
    const total = scene.steps.reduce((sum, step) => sum + skitDwellSeconds(step), 0)
    startProp(scene.prop, time + total * 1000 + 1000, events)
    skit = { name: scene.name, prop: scene.prop, steps: scene.steps, index: 0, nextAt: time }
    skitTick(time, events)
    return true
  }

  function draw(time, ctx, events) {
    const context = drawContext(time, ctx)
    // The owner's curious/focus cadence is a hard floor: if 8 minutes passed
    // without one, skip the 35/35/30 lottery and draw a mood now. Without this
    // a text-heavy seed can go 10+ minutes with no focused/curious beat.
    if (!quiet && extraFloorMs > 0 && lastExtraAt !== null && time - lastExtraAt >= extraFloorMs) {
      drawMood(time, ctx, events, true)
      return
    }
    const kinds = [{ kind: 'mood', weight: KIND_WEIGHTS.mood }]
    if (!quiet && content.candidates('mutter', context).length) {
      kinds.push({ kind: 'mutter', weight: KIND_WEIGHTS.mutter })
    }
    if (!quiet && content.candidates('skits', context).length) {
      kinds.push({ kind: 'skit', weight: KIND_WEIGHTS.skit })
    }
    if (!kinds.length) {
      nextIdleAt = time + rollInterval()
      return
    }
    const chosen = weightedPick(kinds, random)?.kind ?? 'mood'
    if (chosen === 'skit') {
      if (drawSkit(time, ctx, events)) return
      if (drawMutter(time, ctx, events)) return
      drawMood(time, ctx, events)
      return
    }
    if (chosen === 'mutter') {
      if (drawMutter(time, ctx, events)) return
      if (drawSkit(time, ctx, events)) return
      drawMood(time, ctx, events)
      return
    }
    drawMood(time, ctx, events)
  }

  function syncEnabled(value, time, events) {
    if (value === undefined || value === null) return
    const next = Boolean(value)
    if (next === enabled) return
    enabled = next
    if (!enabled) {
      nextIdleAt = null
      skit = null
      stopProps(events)
    } else {
      nextIdleAt = time + rollInterval()
      nextFlashAt = time + rollFlashInterval()
    }
  }

  /** Cancel an in-flight idle performance; used by speech / a new interaction. */
  function cancelPerformance(events) {
    if (skit) skit = null
    stopProps(events)
  }

  function interactionMood(name, time, events) {
    // `lean_in` / `sway` are S5 interaction names; body-dsl owns their holds.
    const seconds = name ? moodHoldSeconds(name) : null
    if (!seconds) return false
    cancelPerformance(events)
    activeMood = { name, until: time + seconds * 1000 }
    lastMoodName = name
    events.push({ type: 'mood', name })
    return true
  }

  /**
   * Advance to `at` (ms) and return this instant's events.
   *
   * @param {number|Date} at
   * @param {{speaking?:boolean, quiet?:boolean, activity?:string|null,
   *          enabled?:boolean, level?:number, birthday?:string|null}} [ctx]
   */
  function tick(at, ctx = {}) {
    const params = ctx && typeof ctx === 'object' ? ctx : {}
    const time = toMs(at)
    lastTickAt = time
    // The 8-minute curious/focus floor starts at the first tick, not at the
    // first natural extra; otherwise a cold start can go 20+ minutes without.
    if (lastExtraAt === null) lastExtraAt = time
    const events = []
    syncEnabled(params.enabled, time, events)
    activityTick(time, params.activity, events)
    if (params.speaking) {
      lastSpeaking = true
      // Speaking owns the face; a flash must not stack on a reply, and a fresh
      // 15–25 s slot starts when speech ends (never an instant overdue flash).
      nextFlashAt = null
      cancelPerformance(events)
      return events
    }
    lastSpeaking = false
    if (!enabled) return events
    // While the pointer owns the gaze, no idle draw/skit/flash is allowed to
    // stack on top; a head tilt is already part of gaze.js.
    if (params.tracking) {
      nextFlashAt = null
      cancelPerformance(events)
      return events
    }

    const quietNow = Boolean(params.quiet)
    if (quietNow !== quiet) {
      quiet = quietNow
      if (quiet) {
        cancelPerformance(events)
        nextFlashAt = null
      }
    }
    flashTick(time, events)
    if (activeMood && time >= activeMood.until) activeMood = null
    propsTick(time, events)
    skitTick(time, events)
    if (!skit && !activeMood) {
      if (nextIdleAt === null) {
        nextIdleAt = time + FIRST_IDLE_MIN_MS + random() * (FIRST_IDLE_MAX_MS - FIRST_IDLE_MIN_MS)
      } else if (time >= nextIdleAt) {
        draw(time, params, events)
      }
    }
    return events
  }

  /**
   * S5 seam: interactions and tool activity arrive here between ticks.
   * Supports `{type:'mood', name}`, `{type:'touch'|'tap'|'click', zone}`,
   * `{type:'hover', zone}`, `{type:'tool/call'|'tool/result'}` and
   * `{type:'activity', active, kind}`. Returns the events to apply now.
   */
  function handle(event) {
    const time = nowValue()
    const events = []
    const type = event && typeof event.type === 'string' ? event.type : ''
    if (!type) return events
    if (type === 'mood' || type === 'expression') {
      interactionMood(event.name ?? event.mood ?? null, time, events)
      return events
    }
    if (type === 'touch' || type === 'tap' || type === 'click') {
      const zone = event.zone ?? event.region ?? 'body'
      interactionMood(CLICK_MOODS[zone] ?? CLICK_MOODS.body, time, events)
      return events
    }
    if (type === 'hover') {
      const zone = event.zone ?? event.region ?? 'body'
      interactionMood(HOVER_MOODS[zone] ?? HOVER_MOODS.body, time, events)
      return events
    }
    if (type === 'tool/call') {
      activityTick(time, 'tool', events)
      return events
    }
    if (type === 'tool/result') {
      activityTick(time, null, events)
      return events
    }
    if (type === 'activity') {
      activityTick(time, event.active ? (event.kind || 'tool') : null, events)
      return events
    }
    return events
  }

  function setEnabled(value, at = nowValue()) {
    const events = []
    syncEnabled(value, toMs(at), events)
    return events
  }

  function snapshot() {
    const now = lastTickAt
    return {
      now,
      enabled,
      quiet,
      speaking: lastSpeaking,
      activity: toolActive ? (lastActivity || 'tool') : null,
      glasses,
      glassesOffInMs: glasses && glassesOffAt ? Math.max(0, glassesOffAt - (now ?? glassesOffAt)) : null,
      draws: history.length,
      lastDraw: lastDraw ? { ...lastDraw } : null,
      nextIdleAt,
      nextInMs: nextIdleAt === null || now === null ? null : Math.max(0, nextIdleAt - now),
      nextFlashAt,
      nextFlashInMs: nextFlashAt === null || now === null ? null : Math.max(0, nextFlashAt - now),
      flashCount,
      lastFlash: lastFlashName,
      activeMood: activeMood ? { ...activeMood } : null,
      skit: skit
        ? { name: skit.name, prop: skit.prop, index: skit.index, steps: skit.steps.length }
        : null,
      props: [...activeProps.entries()].map(([prop, until]) => ({ prop, until })),
      lastMood: lastMoodName,
      lastSkit: lastSkitName,
      history: history.slice(-120).map(item => ({ ...item })),
    }
  }

  return {
    tick,
    handle,
    setEnabled,
    snapshot,
    get content() { return content },
    /** Draw history (one entry per complete idle event, not per skit line). */
    get history() { return history.map(item => ({ ...item })) },
  }
}
