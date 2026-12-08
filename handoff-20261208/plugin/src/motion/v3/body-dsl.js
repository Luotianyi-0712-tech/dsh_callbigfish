/**
 * Body DSL — the runtime half of DeepFish's `〔〕` language.
 *
 * `body-words.js` is the dictionary (69 words + 13 combos, imported unchanged);
 * this file is `Body.cs:333-455`: token lexer, channel holds, overlays, one-shot
 * tracks, the hand slot, the `wait` a cue asks the line to respect, and the
 * layering into our parameter model.
 *
 * Language (Body.cs:336-366):
 *
 *   〔歪头:右 微摇头×2 快眨眼 -脸红 恢复〕
 *    ~~~~~~ ~~~~~~~~ ~~~~~~ ~~~~~ ~~~~
 *    dir    size+count fast   off   reset
 *
 *   modifiers  微 ×0.5   大 ×1.4   快 time×0.65   慢 time×1.7
 *   count      ×N  (×, x, X, *), handed to the word's `count`
 *   direction  :左 :右 :上 :下  (viewer's left is positive, Body.cs `Side`)
 *   release    leading -/－ turns a hold/overlay off
 *   combo      expand first, e.g. 高兴 → 张嘴 眯眼笑 晃头
 *
 * Playback rules (G5 / `Body.cs:432-455`):
 *   - holds: one slot per channel, a later word on the same channel replaces
 *     the old one; different channels are summed by parameter id ("looking
 *     aside while turned turns a bit further"). A replaced hold eases out at
 *     the renderer's 0.15 s hold constant.
 *   - overlays: a set; `-脸红` removes it, `恢复`/`relax()` clears all.
 *   - tracks: one-shot keyframes, smoothstep between keys, first and last keys
 *     are zero, additive, never cancel an earlier track.
 *   - hand: chest/point/grass holds the hand lane; 放下手 releases it.
 *   - wait: `min(max(...), 2.4)` — beat .35 s, hand .7 s, 吓一跳 .45 s when
 *     there is still text; with no following text she waits for the movement
 *     itself (min .8 s, hand 1.1 s), clamped by `LongestWait`.
 *
 * Layering (`body.tick()`):
 *
 *   { body, face, eyeOpen, view, hand: {gesture, down}, overlays }
 *
 *   FaceAngleX/Y/Z, EyeRightX/Y  → createVtsMapper() (Angle* / Position* / eye)
 *   EyeOpen                      → multiplicative value for the composer
 *   ParamEyeBall*, Brow*, Mouth*, LeanInput, Shoulder* → written directly
 *   ParamBodyAngleX/Z            → PositionX/Z (ours are physics outputs)
 *   ViewX/Y/Roll/Squash          → camera layer (`view.js`, never a parameter)
 *
 * `partitionWritable()` is the last line of defence: even a future word or a
 * mood feed that names a physics output cannot leak into the writable map.
 */
import {
  WORDS,
  COMBOS,
  REFLEX_WORDS,
  LONGEST_WAIT_SECONDS,
  pace,
  end,
} from './body-words.js'
import { createVtsMapper } from './vts-map.js'
import { partitionWritable } from './params.js'
import { MOODS } from './moods.js'

/** Size / time multipliers (Body.cs:352-366). */
export const MODIFIERS = Object.freeze({
  微: Object.freeze({ size: 0.5 }),
  大: Object.freeze({ size: 1.4 }),
  快: Object.freeze({ time: 0.65 }),
  慢: Object.freeze({ time: 1.7 }),
})

/** Tone scaling (Body.cs:366-373): `！` bigger and quicker, `…` softer/slower. */
export const TONE_SIZE = Object.freeze({ '！': 1.2, '…': 0.85 })
export const TONE_SPEED = Object.freeze({ '！': 0.85, '…': 1.25 })

/** `wait` beats (Body.cs:374-376). */
export const BEAT_SECONDS = 0.35
export const HAND_BEAT_SECONDS = 0.7
export const STARTLE_BEAT_SECONDS = 0.45
export const IDLE_BEAT_SECONDS = 0.8
export const IDLE_HAND_BEAT_SECONDS = 1.1

/** Renderer hold easing: `1 - exp(-dt / 0.15)` (main.cpp:544-561). */
export const HOLD_TAU_MS = 150
/** After speech ends with no new cue, she relaxes (METHOD G5 / PetWindow 1153). */
export const LINGER_SECONDS = 3.5

/** DeepFish overlay name → our exp3 `key*` switch (CONTENT §5.2). */
export const OVERLAY_KEYS = Object.freeze({
  脸红: 'key7',
  黑脸: 'key1',
  流冷汗: 'key13',
  流泪: 'key2',
  爱心眼: 'key4',
  圈圈眼: 'key3',
  加载: 'key8',
  '＞＜': 'key5',
  屑屑眼: 'key6',
})

/**
 * Mood expressions → the same exp3 key switches (`CONTENT §5.2/§5.6`). The four
 * entries below are mood-only props (`钢盆`/`兔牙`/`黑框眼镜`/`单片眼镜`); body
 * words never produce them, so `OVERLAY_KEYS` stays the nine-word contract.
 */
export const MOOD_EXPRESSION_KEYS = Object.freeze({
  ...OVERLAY_KEYS,
  钢盆: 'key10',
  兔牙: 'key9',
  黑框眼镜: 'key11',
  单片眼镜: 'key12',
})

/**
 * S5 interaction / pose names that have no recipe in `moods.js` yet: `lean_in`
 * reuses 『娇羞前倾』, `sway` reuses the 『摇摆二』 dance word (paced to 4–6 s).
 * Both stay aliases so `moods.js` data is untouched.
 */
export const MOOD_ALIASES = Object.freeze({ lean_in: '娇羞前倾' })
export const SWAY_WORD = '摇摆二'
/** 『摇摆二』 runs 4.6 s at 1× — already inside the owner's 4–6 s sway. */
export const SWAY_PACE = 1

/**
 * Hold seconds for a mood name or alias, or null when the name is unknown.
 * Used by the S4 behavior layer to gate its idle draw without importing the
 * recipe data itself.
 */
export function moodHoldSeconds(name) {
  const recipe = MOOD_ALIASES[name] ?? name
  if (recipe === 'sway') return 4.8
  const seconds = MOODS[recipe]?.seconds
  return Number.isFinite(seconds) && seconds > 0 ? seconds : null
}

/** The overlays that own the mouth channel (屑屑眼 draws its own small mouth). */
const MOUTH_TAKEOVER = new Set(['屑屑眼'])

const VIEW_IDS = new Set(['ViewX', 'ViewY', 'ViewRoll', 'ViewSquash'])
const BODY_ANGLE_IDS = new Set(['ParamBodyAngleX', 'ParamBodyAngleZ'])
const HEAD_INPUTS = ['FaceAngleX', 'FaceAngleY', 'FaceAngleZ', 'EyeRightX', 'EyeRightY']
const BODY_DIRECT = new Set(['LeanInput', 'ShoulderYy', 'ShoulderX'])
const REFLEX = new Set(REFLEX_WORDS)
const TOKEN_SPLIT = /[\s\u3000、，,]+/

function clamp(v, lo, hi) { return Math.min(hi, Math.max(lo, v)) }
function num(v, fallback = 0) {
  const n = Number(v)
  return Number.isFinite(n) ? n : fallback
}

/** `a:b c:d` → [{ t, v }] (the body-words data stores this exact shape). */
export function parseKeys(keys) {
  const out = []
  for (const pair of String(keys).trim().split(/\s+/)) {
    if (!pair) continue
    const [time, value] = pair.split(':')
    const t = Number(time)
    const v = Number(value)
    if (Number.isFinite(t) && Number.isFinite(v)) out.push({ t, v })
  }
  return out
}

/** Smoothstep, same curve as the DeepFish renderer (`main.cpp:582`). */
export function smoothstep(part) {
  const p = clamp(part, 0, 1)
  return p * p * (3 - 2 * p)
}

/** Value of one keyframe track at `seconds` (0 before the first key). */
export function sampleKeys(keys, seconds) {
  if (!keys.length) return 0
  if (seconds <= keys[0].t) return keys[0].v
  for (let i = 1; i < keys.length; i += 1) {
    const a = keys[i - 1]
    const b = keys[i]
    if (seconds <= b.t) {
      if (b.t <= a.t) return b.v
      return a.v + (b.v - a.v) * smoothstep((seconds - a.t) / (b.t - a.t))
    }
  }
  return keys[keys.length - 1].v
}

/**
 * Split a cue into tokens. DeepFish accepts spaces, full-width spaces, `、`,
 * `，` and ASCII comma as separators (Body.cs:336/340).
 */
export function tokens(cue) {
  return String(cue ?? '').split(TOKEN_SPLIT).filter(Boolean)
}

/** Resolve `微/大/快/慢` prefixes, longest-working-prefix first (Body.cs:354). */
export function resolvePrefixed(name, size = 1, time = 1, depth = 0) {
  if (Object.prototype.hasOwnProperty.call(WORDS, name)) return { name, size, time }
  if (depth > 4) return null
  for (const [modifier, spec] of Object.entries(MODIFIERS)) {
    if (!name.startsWith(modifier) || name.length <= modifier.length) continue
    const rest = name.slice(modifier.length)
    const found = resolvePrefixed(
      rest,
      size * (spec.size ?? 1),
      time * (spec.time ?? 1),
      depth + 1,
    )
    if (found) return found
  }
  return null
}

/**
 * Parse one token (no combo expansion) into
 * `{ name, size, time, count, where, hasSize, hasTime, release }`.
 * Unknown words return null.
 */
export function parseToken(raw) {
  let token = String(raw ?? '').trim()
  if (!token) return null
  let release = false
  if (token.startsWith('-') || token.startsWith('－')) {
    release = true
    token = token.slice(1).trim()
  }
  if (!token) return null
  const match = /^(.+?)(?:[×xX✕*](\d+))?(?:[:：](.+))?$/.exec(token)
  if (!match) return null
  const resolved = resolvePrefixed(match[1])
  if (!resolved) return null
  const count = match[2] === undefined ? null : Number(match[2])
  let where = match[3] === undefined ? null : match[3].trim()
  if (where && !['左', '右', '上', '下'].includes(where)) {
    // DeepFish passes the suffix through; our word fns only know the four
    // viewer directions, so an unknown suffix is treated as "no direction".
    where = null
  }
  return {
    name: resolved.name,
    size: resolved.size,
    time: resolved.time,
    count,
    where,
    hasSize: resolved.size !== 1,
    hasTime: resolved.time !== 1,
    release,
  }
}

/** Expand a combo, then parse every part. Unknown parts are reported. */
export function parseCue(cue) {
  const parsed = []
  const unread = []
  for (const raw of tokens(cue)) {
    const plain = raw.replace(/^[-－]/, '')
    const combo = COMBOS[plain]
    if (combo) {
      const release = plain !== raw
      for (const part of combo) {
        const item = parseToken(part)
        if (!item) unread.push(part)
        else parsed.push({ ...item, release: release || item.release, combo: plain })
      }
      continue
    }
    const item = parseToken(raw)
    if (!item) unread.push(raw)
    else parsed.push(item)
  }
  return { parsed, unread }
}

function defaultOf(id) {
  // EyeOpen is a multiplier, every other hold value is an offset from zero.
  return id === 'EyeOpen' ? 1 : 0
}

/**
 * @param {object} [options]
 * @param {{apply:Function,reset:Function}} [options.vts] mapper; a fresh one
 *   is created when omitted (tests may pass a synthetic mapping table).
 */
export function createBody(options = {}) {
  const vts = options.vts || createVtsMapper()

  let timeMs = 0
  let lastActiveMs = -Infinity
  let everActed = false
  let pendingEvents = []
  let lastFrame = null

  /** channel name → { name, target, current, clearing } */
  const channels = new Map()
  /** overlay names still on. */
  const overlays = new Set()
  /** one-shot tracks: { id, keys, duration, start } */
  let moves = []
  /** hand slot; `down` is a latch the engine consumes. */
  let hand = { gesture: null, down: false }
  /**
   * The mood recipe currently playing (`MOODS` from moods.js): which overlays
   * it owns, how long it holds. `seconds` is a hold time, never a line wait —
   * a mood never pushes the text/action clock.
   */
  let moodState = null

  const unreadHistory = []
  let cueCount = 0
  let waitLast = 0
  let rejectedLast = []

  function bumpActivity() {
    lastActiveMs = timeMs
    everActed = true
  }

  function setChannel(channel, name, hold) {
    const previous = channels.get(channel)
    const target = {}
    for (const [id, value] of Object.entries(hold || {})) target[id] = num(value)
    const current = {}
    for (const id of Object.keys(target)) {
      current[id] = previous?.current[id] ?? defaultOf(id)
    }
    channels.set(channel, { name, target, current, clearing: false })
    pendingEvents.push({ type: 'body-hold', channel, name })
  }

  function clearChannel(channel) {
    const entry = channels.get(channel)
    if (!entry) return false
    entry.target = Object.fromEntries(Object.keys(entry.current).map(id => [id, defaultOf(id)]))
    entry.clearing = true
    return true
  }

  function addOverlay(name) {
    if (!MOOD_EXPRESSION_KEYS[name] || overlays.has(name)) return false
    overlays.add(name)
    if (MOUTH_TAKEOVER.has(name)) {
      const mouth = channels.get('mouth')
      if (mouth) {
        const ids = Object.keys(mouth.current)
        if (ids.length && !(ids.length === 1 && ids[0] === 'CheeckPuff')) {
          clearChannel('mouth')
        }
      }
    }
    pendingEvents.push({ type: 'overlay', name, key: MOOD_EXPRESSION_KEYS[name], on: true })
    return true
  }

  function removeOverlay(name) {
    if (!overlays.has(name)) return false
    overlays.delete(name)
    pendingEvents.push({ type: 'overlay', name, key: MOOD_EXPRESSION_KEYS[name], on: false })
    return true
  }

  function setHand(gesture) {
    if (hand.gesture === gesture && !hand.down) return false
    hand = { gesture, down: false }
    pendingEvents.push({ type: 'hand', gesture })
    return true
  }

  function releaseHand() {
    const was = hand.gesture !== null || hand.down
    hand = { gesture: null, down: true }
    if (was) pendingEvents.push({ type: 'hand-down' })
    return was
  }

  function addMove(name, word, paceValue) {
    let duration = 0
    const keys = []
    for (const track of word.move || []) {
      const scaled = paceValue === 1 ? track.keys : pace(track.keys, paceValue)
      const compiled = parseKeys(scaled)
      if (!compiled.length) continue
      const trackDuration = end(scaled)
      duration = Math.max(duration, trackDuration)
      keys.push({ id: track.id, points: compiled, duration: trackDuration })
    }
    if (!keys.length) return 0
    for (const track of keys) moves.push({ ...track, start: timeMs, name })
    pendingEvents.push({ type: 'move', name, duration })
    return duration
  }

  /**
   * Apply one cue. `spoken` is the action-clock duration of the text that
   * follows this cue (seconds, 0 at the end); `tone` is `''`, `'！'` or `'…'`.
   *
   * @returns {{wait:number, unread:string[], events:object[]}}
   */
  function apply(cue, { spoken = 0, tone = '' } = {}) {
    const text = String(cue ?? '').trim()
    const events = []
    if (!text) return { wait: 0, unread: [], events }
    const spokenSeconds = Math.max(0, num(spoken, 0))
    const toneSize = TONE_SIZE[tone] ?? 1
    const toneSpeed = TONE_SPEED[tone] ?? 1
    const { parsed, unread } = parseCue(text)
    cueCount += 1

    let wait = 0
    let moving = 0
    for (const item of parsed) {
      const wordFn = WORDS[item.name]
      if (!wordFn) { unread.push(item.name); continue }
      const optionsFor = size => ({ where: item.where, size, count: item.count })

      if (item.release) {
        // `-脸红` turns an overlay off; `-歪头` clears that channel; a hand
        // word releases the hand slot. Nothing else is invented.
        const base = wordFn(optionsFor(item.size))
        let did = false
        if (base.overlay) did = removeOverlay(base.overlay) || did
        if (base.channel) did = clearChannel(base.channel) || did
        if (base.hand) did = releaseHand() || did
        wait = Math.max(wait, spokenSeconds > 0 ? BEAT_SECONDS : IDLE_BEAT_SECONDS)
        if (!did) pendingEvents.push({ type: 'release-miss', name: item.name })
        continue
      }

      // Moves are the only words tone scales: `！` bigger/quicker, `…` softer
      // and slower. An explicit 微/大 always wins; reflex words ignore tone.
      let size = item.size
      let word = wordFn(optionsFor(size))
      if (word.reset) {
        events.push(...relax().events)
        wait = Math.max(wait, spokenSeconds > 0 ? BEAT_SECONDS : IDLE_BEAT_SECONDS)
        continue
      }
      if (word.move) {
        if (!item.hasSize && !REFLEX.has(item.name)) {
          size = toneSize
          word = wordFn(optionsFor(size))
        }
        const rawLength = Math.max(0, ...(word.move || []).map(track => end(track.keys)))
        let paceValue = item.hasTime ? item.time : 1
        if (!item.hasTime && !REFLEX.has(item.name)) {
          const lengthScale = spokenSeconds > 0 && rawLength > 0
            ? clamp(spokenSeconds / rawLength, 0.7, 1.6)
            : 1
          paceValue = toneSpeed * lengthScale
        }
        paceValue = clamp(paceValue, 0.6, 1.8)
        const duration = addMove(item.name, word, paceValue)
        moving = Math.max(moving, duration)
      }

      if (word.channel && word.hold) setChannel(word.channel, item.name, word.hold)
      if (word.clear) for (const channel of word.clear) clearChannel(channel)
      if (word.overlay) addOverlay(word.overlay)
      if (word.hand) setHand(word.hand)
      if (word.handDown) releaseHand()

      const hasHand = Boolean(word.hand || word.handDown)
      wait = Math.max(
        wait,
        spokenSeconds > 0
          ? (item.name === '吓一跳' ? STARTLE_BEAT_SECONDS : hasHand ? HAND_BEAT_SECONDS : BEAT_SECONDS)
          : Math.max(IDLE_BEAT_SECONDS, moving, hasHand ? IDLE_HAND_BEAT_SECONDS : 0),
      )
    }

    wait = Math.min(wait, LONGEST_WAIT_SECONDS)
    if (unread.length) {
      unreadHistory.push({ t: timeMs, words: unread.slice() })
      if (unreadHistory.length > 32) unreadHistory.shift()
      pendingEvents.push({ type: 'unread', words: unread.slice() })
    }
    bumpActivity()
    waitLast = wait
    events.push(...pendingEvents)
    pendingEvents = []
    return { wait, unread, events }
  }

  /**
   * Play one DeepFish mood recipe (`moods.js`) — S4's hand-off from the old
   * director. Expressions become exp3 overlays, `params` becomes the `mood`
   * hold channel, `motion` becomes additive one-shot tracks, `gesture` takes
   * the hand slot, and `seconds` is only how long the whole thing holds.
   *
   * The mood never adds a `wait`: it cannot delay or stretch a Line
   * (`engine.performText`'s clock is untouched). It replaces the previous
   * mood's own overlays/channel and leaves body-word holds alone.
   *
   * @returns {{ok:boolean, name:string, seconds?:number, unread?:string[],
   *            overlays?:string[], params?:number, tracks?:number,
   *            gesture?:string|null}}
   */
  function applyMood(name, options = {}) {
    const recipe = MOOD_ALIASES[name] ?? name
    const mood = MOODS[recipe]
    const sway = recipe === 'sway'
    if (!mood && !sway) {
      pendingEvents.push({ type: 'mood-unread', name })
      return { ok: false, name, unread: [name] }
    }
    // Drop what the previous mood owned; body-word holds/overlays stay.
    if (moodState) {
      for (const overlay of moodState.overlays) removeOverlay(overlay)
    }
    if (sway) {
      const word = WORDS[SWAY_WORD]({ size: 1 })
      const duration = addMove('mood:sway', word, SWAY_PACE)
      const swaySeconds = duration > 0 ? duration : 4.8
      moodState = {
        name,
        recipe,
        seconds: swaySeconds,
        until: timeMs + swaySeconds * 1000,
        overlays: [],
        gesture: null,
      }
      bumpActivity()
      pendingEvents.push({ type: 'mood', name, seconds: swaySeconds })
      return {
        ok: true,
        name,
        recipe,
        seconds: swaySeconds,
        unread: [],
        overlays: [],
        params: 0,
        tracks: (word.move || []).length,
        gesture: null,
      }
    }
    const overlays = []
    const unread = []
    for (const expression of mood.expressions || []) {
      if (!MOOD_EXPRESSION_KEYS[expression]) { unread.push(expression); continue }
      if (addOverlay(expression)) overlays.push(expression)
    }
    const params = {}
    for (const [id, value] of Object.entries(mood.params || {})) params[id] = num(value)
    if (Object.keys(params).length) {
      setChannel('mood', `mood:${name}`, params)
    } else if (channels.has('mood')) {
      clearChannel('mood')
    }
    let tracks = 0
    if (Array.isArray(mood.motion) && mood.motion.length) {
      addMove(`mood:${name}`, { move: mood.motion }, 1)
      tracks = mood.motion.length
    }
    const seconds = Number.isFinite(mood.seconds) && mood.seconds > 0 ? mood.seconds : 3
    const allowGesture = options.gesture !== false
    if (mood.gesture && allowGesture) setHand(mood.gesture)
    moodState = {
      name,
      recipe,
      seconds,
      until: timeMs + seconds * 1000,
      overlays,
      gesture: allowGesture ? (mood.gesture || null) : null,
    }
    bumpActivity()
    if (unread.length) {
      unreadHistory.push({ t: timeMs, words: unread.slice() })
      if (unreadHistory.length > 32) unreadHistory.shift()
      pendingEvents.push({ type: 'unread', words: unread.slice() })
    }
    pendingEvents.push({ type: 'mood', name, seconds })
    return {
      ok: true,
      name,
      recipe,
      seconds,
      unread,
      overlays: overlays.slice(),
      params: Object.keys(params).length,
      tracks,
      gesture: allowGesture ? (mood.gesture || null) : null,
    }
  }

  /** Ease one channel's current values toward their target (0.15 s). */
  function stepChannels(dtMs) {
    const alpha = 1 - Math.exp(-Math.max(0, dtMs) / HOLD_TAU_MS)
    for (const [channel, entry] of [...channels.entries()]) {
      const ids = new Set([...Object.keys(entry.target), ...Object.keys(entry.current)])
      for (const id of ids) {
        const target = entry.target[id] ?? defaultOf(id)
        const current = entry.current[id] ?? defaultOf(id)
        const next = current + (target - current) * alpha
        entry.current[id] = Math.abs(next - target) < 1e-4 ? target : next
      }
      if (entry.clearing) {
        const atHome = [...ids].every(id => Math.abs((entry.current[id] ?? defaultOf(id)) - defaultOf(id)) < 1e-3)
        if (atHome) channels.delete(channel)
      }
    }
  }

  /** Collect hold values across channels: same ids add, EyeOpen is special. */
  function heldValues() {
    const sums = {}
    let eyeOpen = 1
    let hasEye = false
    for (const entry of channels.values()) {
      for (const [id, value] of Object.entries(entry.current)) {
        if (!Number.isFinite(value)) continue
        if (id === 'EyeOpen') {
          eyeOpen += value - 1
          hasEye = true
          continue
        }
        sums[id] = (sums[id] || 0) + value
      }
    }
    return { sums, eyeOpen: hasEye ? eyeOpen : 1 }
  }

  /** Sample every live track into `into` (id → additive value). */
  function collectTracks() {
    const out = new Map()
    const keep = []
    const seconds = timeMs / 1000
    for (const track of moves) {
      const age = seconds - track.start / 1000
      if (age < 0) { keep.push(track); continue }
      if (age >= track.duration) continue
      const value = sampleKeys(track.points, age)
      out.set(track.id, (out.get(track.id) || 0) + value)
      keep.push(track)
    }
    moves = keep
    return out
  }

  function buildFrame(dtMs) {
    stepChannels(dtMs)
    const tracks = collectTracks()
    const { sums, eyeOpen } = heldValues()

    const headInput = {
      FaceAngleX: 0, FaceAngleY: 0, FaceAngleZ: 0, EyeRightX: 0, EyeRightY: 0,
    }
    const bodyDirect = {}
    const faceDirect = {}
    const viewTarget = { x: 0, y: 0, roll: 0, squash: 0 }
    let eyeTrack = 0
    // Holds on ParamEyeL/ROpen are absolute lid values; tracks are deltas.
    let lidHoldL = null
    let lidHoldR = null
    let eyeTrackL = 0
    let eyeTrackR = 0

    const consume = (id, value) => {
      if (!Number.isFinite(value)) return
      if (HEAD_INPUTS.includes(id)) {
        headInput[id] += value
        return
      }
      if (id === 'EyeOpen') { eyeTrack += value; return }
      if (id === 'ParamEyeLOpen') { lidHoldL = (lidHoldL ?? 0) + value; return }
      if (id === 'ParamEyeROpen') { lidHoldR = (lidHoldR ?? 0) + value; return }
      if (VIEW_IDS.has(id)) {
        if (id === 'ViewX') viewTarget.x += value
        else if (id === 'ViewY') viewTarget.y += value
        else if (id === 'ViewRoll') viewTarget.roll += value
        else viewTarget.squash += value
        return
      }
      if (BODY_ANGLE_IDS.has(id)) {
        const target = id === 'ParamBodyAngleX' ? 'PositionX' : 'PositionZ'
        bodyDirect[target] = (bodyDirect[target] || 0) + value
        return
      }
      if (BODY_DIRECT.has(id)) {
        bodyDirect[id] = (bodyDirect[id] || 0) + value
        return
      }
      faceDirect[id] = (faceDirect[id] || 0) + value
    }

    for (const [id, value] of Object.entries(sums)) consume(id, value)
    for (const [id, value] of tracks) {
      if (id === 'ParamEyeLOpen') { eyeTrackL += value; continue }
      if (id === 'ParamEyeROpen') { eyeTrackR += value; continue }
      consume(id, value)
    }

    const vtsInputs = { ...headInput }
    const mapped = vts.apply(vtsInputs, Math.max(0, num(dtMs, 0)) / 1000) || {}
    const headActive = HEAD_INPUTS.some(id => Math.abs(vtsInputs[id]) > 1e-4) ||
      ['AngleX', 'AngleY', 'AngleZ', 'PositionX', 'PositionY', 'PositionZ']
        .some(id => Math.abs(mapped[id] || 0) > 1e-3)

    const body = { ...bodyDirect }
    if (headActive) {
      for (const id of ['AngleX', 'AngleY', 'AngleZ', 'PositionX', 'PositionY', 'PositionZ']) {
        if (Number.isFinite(mapped[id])) body[id] = (body[id] || 0) + mapped[id]
      }
      // EyeRightX/Y are the only inputs that map to the irises; feed them only
      // when a word actually drives them, so a head hold does not write a zero
      // over the gaze layer's pointer target.
      if (Math.abs(vtsInputs.EyeRightX) > 1e-4 || Math.abs(vtsInputs.EyeRightY) > 1e-4) {
        for (const id of ['ParamEyeBallX', 'ParamEyeBallY']) {
          if (Number.isFinite(mapped[id])) faceDirect[id] = (faceDirect[id] || 0) + mapped[id]
        }
      }
    }

    const face = { ...faceDirect }
    for (const name of overlays) {
      const key = MOOD_EXPRESSION_KEYS[name]
      if (key) face[key] = 1
    }
    if (lidHoldL !== null || eyeTrackL !== 0) {
      face.ParamEyeLOpen = clamp((lidHoldL ?? 1) + eyeTrackL, 0, 1.5)
    }
    if (lidHoldR !== null || eyeTrackR !== 0) {
      face.ParamEyeROpen = clamp((lidHoldR ?? 1) + eyeTrackR, 0, 1.5)
    }

    const writableBody = partitionWritable(body)
    const writableFace = partitionWritable(face)
    rejectedLast = [...writableBody.rejected, ...writableFace.rejected]

    return {
      body: writableBody.params,
      face: writableFace.params,
      eyeOpen: clamp(eyeOpen + eyeTrack, 0, 1.5),
      view: viewTarget,
      hand: { ...hand },
      overlays: [...overlays],
    }
  }

  /**
   * Advance hold easing and tracks, then return the layered frame.
   * `ctx.speaking === false` enables the 3.5 s `Relax()` (`恢复`-equivalent).
   */
  function tick(dtMs, ctx = {}) {
    const dt = clamp(num(dtMs, 0), 0, 1000)
    timeMs += dt
    const frame = buildFrame(dt)
    // A mood holds for its own `seconds`; only then does the 3.5 s idle relax
    // start counting (a 6 s 摸后融化 must not be cut at 3.5 s).
    if (moodState && timeMs >= moodState.until) {
      lastActiveMs = Math.max(lastActiveMs, moodState.until)
      moodState = null
    }
    if (everActed && ctx && ctx.speaking === false && !moodState && moves.length === 0 &&
        timeMs - lastActiveMs > LINGER_SECONDS * 1000 && active()) {
      const relaxed = relax()
      pendingEvents.push(...relaxed.events)
    }
    const events = pendingEvents
    pendingEvents = []
    frame.events = events
    lastFrame = frame
    return frame
  }

  /** Clear every hold / overlay / track and release the hand (Body.cs `Relax`). */
  function relax() {
    channels.clear()
    overlays.clear()
    moves = []
    moodState = null
    const had = hand.gesture !== null || hand.down
    hand = { gesture: null, down: true }
    pendingEvents.push({ type: 'body-relax' })
    if (had) pendingEvents.push({ type: 'hand-down' })
    return { events: pendingEvents.splice(0) }
  }

  /**
   * Re-assert the current holds after an external layer (a mood, S4) released
   * them — DeepFish `Restore()` sends the held values again without inventing
   * state.
   */
  function restore() {
    for (const entry of channels.values()) entry.current = { ...entry.target }
    pendingEvents.push({ type: 'body-restore' })
    return { events: pendingEvents.splice(0) }
  }

  /** Forget everything silently (renderer restart, `Forget()`). */
  function forget() {
    channels.clear()
    overlays.clear()
    moves = []
    moodState = null
    hand = { gesture: null, down: false }
    pendingEvents = []
    unreadHistory.length = 0
    lastFrame = null
    waitLast = 0
    rejectedLast = []
    everActed = false
    lastActiveMs = -Infinity
    vts.reset()
  }

  function active() {
    return channels.size > 0 || overlays.size > 0 || moves.length > 0 ||
      hand.gesture !== null
  }

  return {
    get timeMs() { return timeMs },
    get waitLast() { return waitLast },
    get hand() { return { ...hand } },
    get overlays() { return [...overlays] },
    get channels() {
      return [...channels.entries()].map(([channel, entry]) => ({
        channel,
        name: entry.name,
        target: { ...entry.target },
        current: { ...entry.current },
        clearing: entry.clearing,
      }))
    },
    get moves() {
      return moves.map(track => ({ id: track.id, name: track.name, start: track.start, duration: track.duration }))
    },
    apply,
    applyMood,
    tick,
    relax,
    restore,
    forget,
    /** Last frame without advancing the clock (tests / renderer diagnostics). */
    frame() {
      return lastFrame || buildFrame(0)
    },
    snapshot() {
      const frame = lastFrame || buildFrame(0)
      return {
        t: timeMs,
        cueCount,
        wait: waitLast,
        unread: unreadHistory.map(item => ({ ...item, words: item.words.slice() })),
        channels: this.channels,
        moves: this.moves,
        overlays: [...overlays],
        mood: moodState ? { ...moodState, overlays: moodState.overlays.slice() } : null,
        hand: { ...hand },
        view: { ...frame.view },
        eyeOpen: frame.eyeOpen,
        body: { ...frame.body },
        face: { ...frame.face },
        rejected: rejectedLast.slice(),
      }
    },
  }
}
