/**
 * N4C · shared rule director (Host + Client, no Node built-ins).
 *
 * A reply is turned into a *cue plan*: a handful of beats, each pointing at a
 * character window of the same text. The Host planner may replace it with an
 * LLM plan, but this file is the always-available fallback and the validator
 * for whatever comes back.
 *
 * Window model (important):
 *   segments are CUE WINDOWS, not a partition. The first window starts at 0 and
 *   the last one ends at text.length, so the plan spans the whole reply, but
 *   text between two windows is revealed without firing a new cue. This is the
 *   only shape that satisfies "every segment <= 40 chars", "cues >= 1500 ms
 *   apart" and "a 500-char reply still gets >= 3 beats" at the same time: a
 *   strict partition would need 13 windows for 500 chars and blow the 6-beat
 *   cap.
 */

import { EMOTIONS, MOTIONS, LOOKS, OUTFITS, LIMITS } from '../contract.js'

export const PLAN_VERSION = 1
export const MAX_BEATS = 6
export const MAX_SEGMENT_CHARS = LIMITS.maxReplyChars
export const MIN_CUE_GAP_MS = LIMITS.minCueIntervalMs
export const DEFAULT_CPS = 18

const isEnum = (value, list) => typeof value === 'string' && list.includes(value)
const clamp = (value, lo, hi) => Math.min(hi, Math.max(lo, value))

/** How many characters of speech fit in `ms` at `cps` (chars per second). */
export function charsForMs(ms, cps = DEFAULT_CPS) {
  return Math.ceil((ms / 1000) * Math.max(1, cps))
}

/** Minimum character distance between two cue windows at the given speed. */
export function minCueChars(minCueGapMs = MIN_CUE_GAP_MS, cps = DEFAULT_CPS) {
  return charsForMs(minCueGapMs, cps)
}

/* ------------------------------------------------------------------ */
/* segmentation                                                        */
/* ------------------------------------------------------------------ */

const BREAK_CHARS = '。！？!?…；;，,、\n'
const SOFT_MIN = 6

/**
 * Split text into sentence-ish chunks of at most 40 characters, keeping the
 * original character offsets. Never drops or rewrites a character.
 */
export function segmentText(text) {
  if (typeof text !== 'string' || text.length === 0) return []
  const chunks = []
  let i = 0
  while (i < text.length) {
    let end = Math.min(i + MAX_SEGMENT_CHARS, text.length)
    if (end < text.length) {
      // Prefer to cut just after a punctuation mark, but never produce a
      // sliver shorter than SOFT_MIN when a later mark would fit.
      for (let j = end - 1; j >= i + SOFT_MIN; j--) {
        if (BREAK_CHARS.includes(text[j])) {
          end = j + 1
          break
        }
      }
    }
    const slice = text.slice(i, end)
    if (slice.length) chunks.push({ startChar: i, endChar: end, text: slice })
    i = end
  }
  return chunks
}

/* ------------------------------------------------------------------ */
/* lexicons                                                            */
/* ------------------------------------------------------------------ */

// Order is priority: the first hit wins.
const EMOTION_RULES = [
  ['angry', /气死|生气|烦死|讨厌|可恶|过分|凭什么|骂|火大|滚开/],
  ['sad', /好累|难过|想哭|哭|疼|失恋|孤独|没人陪|失眠|焦虑|压力|崩溃|破防|emo|emo了|丧|委屈|难受|考砸|失败|生病|害怕|紧张|烦/],
  ['shy', /害羞|脸红|别夸|才不是|不好意思|讨厌啦|亲一下|抱一下|贴贴|别笑/],
  ['love', /喜欢|爱你|想你|陪我|抱抱|主人最|心都|想你啦|晚安|梦见/],
  ['excited', /太棒|好耶|冲|起飞|厉害|牛啊|白米|好吃|好久不见|！{2,}|快看/],
  ['happy', /开心|高兴|哈哈|恭喜|成功|升职|太好了|不错|真棒|谢谢/],
  ['surprised', /竟然|居然|不会吧|真的假的|天呐|吓|哇|啊？|诶？/],
  ['confused', /为什么|怎么|啥|不懂|奇怪|哪里|诶|嗯？|不懂啊/],
  ['smug', /哼|当然|简单|小意思|早就说|轻松|菜|这叫/],
]

const GREETING_RULE = /^(早安|早上好|早|午安|明天见|晚上好|嗨|哈喽|你好|主人早|我回来|欢迎回来)/

const MOTION_RULES = [
  ['hand_raise', /早安|早上好|早啊|嗨|你好|哈喽|恭喜|欢迎回来|好耶|升职|你好呀/],
  ['point_on', /那个|这边|那边|你看|快看|屏幕|这里|图上|几点|几号|窗外/],
  ['grass_on', /悠闲|躺|晒|摸鱼|慢慢|休息|歇会儿|狗尾草|懒/],
  ['tracking_lost', /找不到|看不见|人呢|掉线|丢了|人去哪/, 'look:away'],
]

const SCREEN_RULE = /屏幕|画面|电影|视频|看着|你看|快看|窗外|外面|天气|这个片|那边/

const OUTFIT_RULES = [
  ['P2', /短裙|裙子|出门|逛街/],
  ['P3', /居家|睡衣|家里|放松/],
  ['P4', /大只|变胖|变大|鲸脂|巨大/],
  ['P5', /舞台|演出|唱歌|表演|正式/],
  ['P6', /战斗|武装|盔甲|全副|认真模式/],
  ['P1', /默认|换回|原来那件|普通/],
]

const NEIGHBOURS = {
  neutral: ['happy', 'shy', 'sad'],
  happy: ['excited', 'smug', 'love'],
  excited: ['happy', 'surprised', 'love'],
  shy: ['love', 'happy', 'smug'],
  sad: ['confused', 'neutral', 'love'],
  angry: ['smug', 'surprised', 'sad'],
  smug: ['happy', 'shy', 'excited'],
  confused: ['surprised', 'sad', 'neutral'],
  surprised: ['confused', 'excited', 'happy'],
  love: ['shy', 'happy', 'smug'],
}

/** Emotion implied by a piece of text, or null when nothing matches. */
export function detectEmotion(text) {
  if (typeof text !== 'string' || !text) return null
  for (const [emotion, rule] of EMOTION_RULES) if (rule.test(text)) return emotion
  return null
}

export function detectMotion(text) {
  if (typeof text !== 'string' || !text) return null
  for (const [motion, rule] of MOTION_RULES) if (rule.test(text)) return { motion, hint: null }
  return null
}

export function detectLook(text, emotion) {
  if (typeof text === 'string' && text) {
    if (SCREEN_RULE.test(text)) return 'screen'
    if (/找不到|看不见|人呢|掉线|丢了/.test(text)) return 'away'
  }
  if (emotion === 'sad' || emotion === 'confused') return 'down'
  if (emotion === 'shy' || emotion === 'smug') return 'away'
  if (emotion === 'love') return 'user'
  return 'user'
}

export function detectOutfit(text) {
  if (typeof text !== 'string' || !text) return null
  for (const [outfit, rule] of OUTFIT_RULES) if (rule.test(text)) return outfit
  return null
}

const PAUSE_AFTER = [
  [/[。！？!?]/, 240],
  [/[…—]/, 260],
  [/[，,、；;：:]/, 130],
  [/\n/, 200],
]

export function pauseAfterFor(text) {
  if (typeof text !== 'string' || !text) return 80
  const last = text[text.length - 1]
  for (const [rule, ms] of PAUSE_AFTER) if (rule.test(last)) return ms
  return 80
}

function intensityFor(emotion, text) {
  let value = emotion === 'neutral' ? 0.5 : 0.72
  if (typeof text === 'string' && /[！!]{1,}|哈哈|太棒|好耶/.test(text)) value += 0.1
  if (typeof text === 'string' && /[，,。.]$/.test(text) && emotion === 'sad') value -= 0.05
  return Math.round(clamp(value, 0.35, 0.95) * 100) / 100
}

/* ------------------------------------------------------------------ */
/* rule planner                                                        */
/* ------------------------------------------------------------------ */

/**
 * Build a plan from text alone. Deterministic: the same text always yields the
 * same plan (no clock, no randomness) so a replay is reproducible.
 */
export function planFromRules(text, opts = {}) {
  if (typeof text !== 'string' || text.trim().length === 0) return null
  const cps = opts.cps || DEFAULT_CPS
  const minCueGapMs = opts.minCueGapMs || MIN_CUE_GAP_MS
  const maxBeats = clamp(opts.maxBeats || MAX_BEATS, 1, MAX_BEATS)
  const minGap = minCueChars(minCueGapMs, cps)

  const chunks = segmentText(text)
  if (!chunks.length) return null

  const globalEmotion =
    (isEnum(opts.emotion, EMOTIONS) && opts.emotion) ||
    (GREETING_RULE.test(text) ? 'happy' : detectEmotion(text)) ||
    'neutral'

  // Pick beats: first chunk, then any chunk far enough from the previous beat,
  // then always anchor the final window on the tail so the plan spans the text.
  const beats = []
  for (const chunk of chunks) {
    const last = beats[beats.length - 1]
    if (!last || chunk.startChar - last.startChar >= minGap) beats.push(chunk)
    if (beats.length >= maxBeats) break
  }

  const tailStart = Math.max(0, text.length - MAX_SEGMENT_CHARS)
  const tail = { startChar: tailStart, endChar: text.length, text: text.slice(tailStart) }
  const lastBeat = beats[beats.length - 1]
  if (!lastBeat || lastBeat.endChar < text.length) {
    if (!lastBeat || tailStart - lastBeat.startChar >= minGap) beats.push(tail)
    else beats[beats.length - 1] = tail
  }

  // Trim to the beat cap while keeping the first beat and the tail anchor.
  // Drop from the middle: the first beat and the tail anchor must survive.
  while (beats.length > maxBeats) beats.splice(Math.max(1, beats.length - 2), 1)

  const segments = []
  let previousEmotion = null
  let streak = 0
  for (let index = 0; index < beats.length; index++) {
    const beat = beats[index]
    const isFirst = index === 0
    const isLast = index === beats.length - 1

    let emotion = detectEmotion(beat.text) || globalEmotion
    if (emotion === previousEmotion) streak += 1
    else streak = 1
    // Never hold one face for three beats in a row: rotate to a neighbour so
    // the character keeps reading as alive instead of frozen.
    if (streak >= 3) {
      const options = NEIGHBOURS[emotion] || NEIGHBOURS.neutral
      const shift = options[Math.min(options.length - 1, streak - 3)]
      emotion = isEnum(shift, EMOTIONS) ? shift : emotion
      streak = 1
    }
    previousEmotion = emotion

    const motionHit = isFirst && GREETING_RULE.test(text) ? { motion: 'hand_raise' } : detectMotion(beat.text)
    const motion = isEnum(opts.motion, MOTIONS) && isFirst ? opts.motion : (motionHit?.motion || 'none')
    const look = isEnum(opts.look, LOOKS) && isFirst ? opts.look : detectLook(beat.text, emotion)
    const outfit = isLast || isFirst ? (isEnum(opts.outfit, OUTFITS) && isFirst ? opts.outfit : (detectOutfit(text) || 'keep')) : 'keep'

    segments.push({
      startChar: beat.startChar,
      endChar: beat.endChar,
      emotion,
      intensity: intensityFor(emotion, beat.text),
      motion,
      look,
      outfit,
      pauseAfterMs: isLast ? 0 : pauseAfterFor(beat.text),
    })
  }

  // A short reply has no room for a second beat; keep exactly one.
  if (segments.length > 1 && segments[1].startChar - segments[0].startChar < minGap) {
    segments.splice(1, 1)
    segments[0] = { ...segments[0], endChar: text.length, text: text.slice(segments[0].startChar) }
  }

  return normalizePlan({ version: PLAN_VERSION, text, segments }, text, { ...opts, cps, minCueGapMs })
}

/* ------------------------------------------------------------------ */
/* normalisation / validation                                          */
/* ------------------------------------------------------------------ */

function parseMaybe(raw) {
  if (typeof raw !== 'string') return raw
  let body = raw.trim()
  if (body.startsWith('```')) body = body.replace(/^```[a-z]*\n?/i, '').replace(/```$/, '').trim()
  const first = body.indexOf('{')
  const last = body.lastIndexOf('}')
  if (first < 0 || last <= first) return null
  try {
    return JSON.parse(body.slice(first, last + 1))
  } catch {
    return null
  }
}

/**
 * Validate and repair a plan. Returns null when the plan cannot be trusted:
 * wrong text, bad enums, unparsable JSON, or segments that do not describe the
 * given text. Repairable issues (too many beats, cues too close) are dropped
 * rather than rejected, because losing one beat is better than losing the reply.
 */
export function normalizePlan(raw, text, opts = {}) {
  if (typeof text !== 'string' || text.length === 0) return null
  const parsed = parseMaybe(raw)
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
  if (parsed.version !== undefined && parsed.version !== PLAN_VERSION) return null
  if (parsed.text !== undefined && parsed.text !== text) return null
  if (!Array.isArray(parsed.segments) || parsed.segments.length === 0) return null

  const cps = opts.cps || DEFAULT_CPS
  const minGap = minCueChars(opts.minCueGapMs || MIN_CUE_GAP_MS, cps)
  const cleaned = []
  for (const segment of parsed.segments) {
    if (!segment || typeof segment !== 'object') return null
    const startChar = segment.startChar
    const endChar = segment.endChar
    if (!Number.isInteger(startChar) || !Number.isInteger(endChar)) return null
    if (startChar < 0 || endChar > text.length || endChar <= startChar) return null
    if (endChar - startChar > MAX_SEGMENT_CHARS) return null
    if (!isEnum(segment.emotion, EMOTIONS)) return null
    if (!isEnum(segment.motion, MOTIONS)) return null
    if (!isEnum(segment.look, LOOKS)) return null
    if (!isEnum(segment.outfit, OUTFITS)) return null
    const intensity = typeof segment.intensity === 'number' && Number.isFinite(segment.intensity) ? segment.intensity : 0.6
    if (intensity < 0 || intensity > 1) return null
    const pauseAfterMs = Number.isFinite(segment.pauseAfterMs) ? Math.max(0, Math.min(2000, segment.pauseAfterMs)) : 0
    cleaned.push({
      startChar,
      endChar,
      emotion: segment.emotion,
      intensity: Math.round(intensity * 100) / 100,
      motion: segment.motion,
      look: segment.look,
      outfit: segment.outfit,
      pauseAfterMs,
    })
  }

  cleaned.sort((a, b) => a.startChar - b.startChar)
  for (let i = 1; i < cleaned.length; i++) if (cleaned[i].startChar < cleaned[i - 1].endChar) return null
  if (cleaned[0].startChar !== 0) return null
  if (cleaned[cleaned.length - 1].endChar !== text.length) return null

  // Drop cues that would fire closer than the minimum interval. The tail
  // anchor is never dropped: it is what makes the last beat land on the end.
  const kept = [cleaned[0]]
  for (let i = 1; i < cleaned.length; i++) {
    const isLast = i === cleaned.length - 1
    const gap = cleaned[i].startChar - kept[kept.length - 1].startChar
    if (gap >= minGap || isLast) kept.push(cleaned[i])
  }
  // Drop from the middle: the first beat and the tail anchor must survive.
  while (kept.length > MAX_BEATS) kept.splice(Math.max(1, kept.length - 2), 1)

  // A repair can leave a mid-plan cue closer than the floor once neighbours are
  // removed; re-check and drop forward until the invariant holds again.
  for (let i = 1; i < kept.length - 1; i++) {
    if (kept[i].startChar - kept[i - 1].startChar < minGap) {
      kept.splice(i, 1)
      i -= 1
    }
  }

  const segments = kept.map((segment, index) => ({
    ...segment,
    pauseAfterMs: index === kept.length - 1 ? 0 : segment.pauseAfterMs,
  }))
  return { version: PLAN_VERSION, text, segments }
}

/** Convenience: segments -> the cue objects the player consumes. */
export function cuesOf(plan) {
  if (!plan || !Array.isArray(plan.segments)) return []
  return plan.segments.map((segment, index) => ({ ...segment, index }))
}

export function planSummary(plan) {
  if (!plan) return 'no plan'
  return plan.segments.map(s => `${s.startChar}-${s.endChar}:${s.emotion}/${s.motion}/${s.look}/${s.outfit}`).join(' | ')
}
