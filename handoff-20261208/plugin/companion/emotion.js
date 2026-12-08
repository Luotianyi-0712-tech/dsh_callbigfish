/**
 * Emotion naturalness for the companion director (M4-2).
 *
 * pickCue(candidates, history, mood) chooses one cue while keeping the
 * performance human:
 *  - intensity snaps to exactly five tiers: 0.2 / 0.4 / 0.6 / 0.8 / 1.0
 *  - the same emotion is never used a third time in a row (max run 2)
 *  - the same verbal line ("口头禅") is avoided inside the last 8 picks
 *  - mood (valence/arousal) biases which emotion and tier is acceptable
 *  - a Shannon entropy metric is returned so evidence can prove variety
 *
 * The function is pure: history is not mutated; the returned `history` is the
 * next history the caller should keep.
 */
import { EMOTIONS } from '../contract.js'

export const INTENSITY_TIERS = [0.2, 0.4, 0.6, 0.8, 1.0]
export const MAX_SAME_EMOTION_RUN = 2
export const CLICHE_WINDOW = 8
export const EMOTION_WINDOW = 24

const POSITIVE = new Set(['happy', 'excited', 'love', 'smug'])
const NEGATIVE = new Set(['sad', 'shy', 'confused', 'angry'])

const clamp = (value, min, max) => Math.min(max, Math.max(min, value))

export function tierFor(value) {
  const n = Number(value)
  if (!Number.isFinite(n)) return INTENSITY_TIERS[2]
  let best = INTENSITY_TIERS[0]
  let bestDistance = Infinity
  for (const tier of INTENSITY_TIERS) {
    const distance = Math.abs(tier - n)
    if (distance < bestDistance) {
      best = tier
      bestDistance = distance
    }
  }
  return best
}

export function normalizeHistory(history) {
  if (!Array.isArray(history)) return []
  const out = []
  for (const raw of history) {
    if (raw == null) continue
    if (typeof raw === 'string') {
      const value = raw.trim()
      if (!value) continue
      out.push({ emotion: EMOTIONS.includes(value) ? value : null, text: EMOTIONS.includes(value) ? null : value })
      continue
    }
    if (typeof raw !== 'object') continue
    const emotion = typeof raw.emotion === 'string'
      ? raw.emotion
      : typeof raw.cue?.emotion === 'string' ? raw.cue.emotion : null
    const text = raw.text != null ? String(raw.text) : raw.line != null ? String(raw.line) : raw.cue?.text != null ? String(raw.cue.text) : null
    if (!emotion && !text) continue
    out.push({
      emotion,
      text: text ? text.trim() : null,
      intensity: raw.intensity != null ? tierFor(raw.intensity) : raw.cue?.intensity != null ? tierFor(raw.cue.intensity) : null,
    })
  }
  return out
}

export function maxEmotionRun(history) {
  const list = normalizeHistory(history).map(item => item.emotion).filter(Boolean)
  let best = 0
  let run = 0
  let last = null
  for (const emotion of list) {
    if (emotion === last) run++
    else {
      run = 1
      last = emotion
    }
    if (run > best) best = run
  }
  return best
}

export function emotionCounts(history) {
  const counts = {}
  for (const item of normalizeHistory(history)) {
    if (!item.emotion) continue
    counts[item.emotion] = (counts[item.emotion] || 0) + 1
  }
  return counts
}

/** Shannon entropy (bits) of the emotion sequence. */
export function entropyOf(history) {
  const counts = emotionCounts(history)
  const total = Object.values(counts).reduce((sum, n) => sum + n, 0)
  if (total === 0) return 0
  let bits = 0
  for (const n of Object.values(counts)) {
    const p = n / total
    bits -= p * Math.log2(p)
  }
  return bits
}

/** Entropy normalized by the observed alphabet (1 = perfectly even). */
export function normalizedEntropy(history) {
  const counts = emotionCounts(history)
  const total = Object.values(counts).reduce((sum, n) => sum + n, 0)
  if (total === 0) return 0
  const alphabet = Math.max(2, Object.keys(counts).length)
  return entropyOf(history) / Math.log2(alphabet)
}

/** Entropy normalized by the full 10-emotion alphabet (comparable across runs). */
export function entropyRatio10(history) {
  return entropyOf(history) / Math.log2(Math.max(2, EMOTIONS.length))
}

function runAtEnd(history) {
  const list = normalizeHistory(history).map(item => item.emotion).filter(Boolean)
  if (list.length === 0) return { emotion: null, length: 0 }
  const emotion = list[list.length - 1]
  let length = 0
  for (let i = list.length - 1; i >= 0 && list[i] === emotion; i--) length++
  return { emotion, length }
}

function moodTarget(mood) {
  if (!mood || !Number.isFinite(Number(mood.arousal))) return INTENSITY_TIERS[2]
  return tierFor(0.2 + clamp(Number(mood.arousal), 0, 1) * 0.6)
}

function moodFit(emotion, mood) {
  if (!mood) return 0
  const valence = Number(mood.valence) || 0
  const arousal = Number(mood.arousal) || 0
  let score = 0
  if (valence >= 0.25) {
    if (POSITIVE.has(emotion)) score += 1
    else if (NEGATIVE.has(emotion)) score -= 0.7
    else score += 0.15
  } else if (valence <= -0.25) {
    if (NEGATIVE.has(emotion)) score += 0.7
    else if (POSITIVE.has(emotion)) score -= 0.7
    else score += 0.3
  }
  if (arousal >= 0.7) {
    if (['excited', 'surprised', 'angry', 'happy'].includes(emotion)) score += 0.25
    else if (['sad', 'shy'].includes(emotion)) score -= 0.2
  } else if (arousal <= 0.25) {
    if (['happy', 'shy', 'neutral', 'love'].includes(emotion)) score += 0.2
    else if (['excited', 'angry'].includes(emotion)) score -= 0.3
  }
  return score
}

function normalizeCandidate(raw, index) {
  if (raw == null) return null
  if (typeof raw === 'string') return { emotion: raw, intensity: null, text: null, weight: 0, extra: {}, index }
  if (typeof raw !== 'object') return null
  const emotion = typeof raw.emotion === 'string' ? raw.emotion
    : typeof raw.cue?.emotion === 'string' ? raw.cue.emotion
      : typeof raw.label === 'string' ? raw.label : null
  if (!emotion) return null
  const text = raw.text != null ? String(raw.text) : raw.line != null ? String(raw.line) : null
  const intensity = raw.intensity != null ? Number(raw.intensity) : raw.cue?.intensity != null ? Number(raw.cue.intensity) : null
  const extra = raw.cue && typeof raw.cue === 'object' ? { ...raw.cue } : {}
  delete extra.emotion
  delete extra.intensity
  return {
    emotion,
    intensity: Number.isFinite(intensity) ? intensity : null,
    text: text ? text.trim() : null,
    weight: Number.isFinite(Number(raw.weight)) ? Number(raw.weight) : 0,
    extra,
    index,
  }
}

function normalizeTextForCompare(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/[\s\u3000]+/g, '')
    .replace(/[，。！？、,.!?;；:：'"“”‘’（）()【】\[\]…—\-_/\\]+/g, '')
}

function historyTexts(history, windowSize) {
  const recent = normalizeHistory(history).slice(-windowSize)
  const texts = []
  for (const item of recent) if (item.text) texts.push(normalizeTextForCompare(item.text))
  return texts
}

/**
 * pickCue(candidates, history, mood)
 * candidates: [{emotion, intensity?, text?, cue?, weight?}] or emotion strings
 * history: previous picks / emotions / {emotion,text,intensity}
 * mood: {valence, arousal, label}
 * -> {cue, emotion, intensity, tier, text, entropy, entropyNormalized,
 *     entropyRatio10, entropyDelta, entropyOk, runLength, history, reason}
 */
export function pickCue(candidates, history = [], mood = null) {
  const normalizedHistory = normalizeHistory(history)
  const list = Array.isArray(candidates) ? candidates.map(normalizeCandidate).filter(Boolean) : []
  const beforeEntropy = entropyOf(normalizedHistory)
  const end = runAtEnd(normalizedHistory)
  const blocked = new Set()
  if (end.emotion && end.length >= MAX_SAME_EMOTION_RUN) blocked.add(end.emotion)
  const counts = emotionCounts(normalizedHistory.slice(-EMOTION_WINDOW))
  const recentTexts = historyTexts(normalizedHistory, CLICHE_WINDOW)
  const textSeenAt = new Map()
  recentTexts.forEach((text, index) => textSeenAt.set(text, index))

  const base = {
    cue: null,
    emotion: null,
    intensity: null,
    tier: null,
    text: null,
    entropy: beforeEntropy,
    entropyNormalized: normalizedEntropy(normalizedHistory),
    entropyRatio10: entropyRatio10(normalizedHistory),
    entropyDelta: 0,
    entropyOk: normalizedHistory.length >= 8 ? normalizedEntropy(normalizedHistory) >= 0.5 : null,
    runLength: end.length,
    history: normalizedHistory,
    blockedEmotions: [...blocked],
    clicheAvoided: false,
    clicheReuse: false,
    reason: 'no-candidates',
  }
  if (list.length === 0) return base

  const scoreOf = candidate => {
    let score = candidate.weight + moodFit(candidate.emotion, mood)
    score -= (counts[candidate.emotion] || 0) * 0.9
    if (candidate.text && recentTexts.includes(normalizeTextForCompare(candidate.text))) score -= 6
    // prefer an emotion that is not already dominant among the last picks
    score += 0.35 / (1 + (counts[candidate.emotion] || 0))
    return score
  }

  let eligible = list.filter(candidate => !blocked.has(candidate.emotion))
  let reason = 'ok'
  if (eligible.length === 0) {
    // All offered emotions are blocked; synthesize a safe non-blocked cue.
    const safe = ['neutral', 'confused', 'smug', 'surprised', 'happy'].find(emotion => !blocked.has(emotion))
    if (safe) {
      eligible = [{ emotion: safe, intensity: null, text: null, weight: 0, extra: {}, index: list.length }]
      reason = 'run-limit-fallback'
    } else {
      eligible = list
      reason = 'run-limit-exhausted'
    }
  }

  // Prefer candidates whose line is not a recent cliché; only fall back when
  // every candidate repeats one.
  const fresh = eligible.filter(candidate => !candidate.text || !textSeenAt.has(normalizeTextForCompare(candidate.text)))
  const pool = fresh.length > 0 ? fresh : eligible
  const clicheAvoided = fresh.length > 0 && fresh.length < eligible.length
  const clicheReuse = fresh.length === 0 && eligible.some(candidate => candidate.text && textSeenAt.has(normalizeTextForCompare(candidate.text)))

  let chosen = pool[0]
  let bestScore = -Infinity
  for (const candidate of pool) {
    const score = scoreOf(candidate)
    if (score > bestScore) {
      bestScore = score
      chosen = candidate
    }
  }

  let intensity
  if (chosen.intensity != null) intensity = tierFor(chosen.intensity)
  else if (mood) intensity = moodTarget(mood)
  else intensity = INTENSITY_TIERS[2]

  // Safety: never create a third consecutive same emotion even if a caller
  // provides a pre-scored candidate list that ignores the blocked set.
  let projected = [...normalizedHistory, { emotion: chosen.emotion, text: chosen.text, intensity }]
  let projectedEnd = runAtEnd(projected)
  if (projectedEnd.emotion && projectedEnd.length > MAX_SAME_EMOTION_RUN) {
    const alternate = list
      .filter(candidate => candidate !== chosen && !blocked.has(candidate.emotion) && candidate.emotion !== chosen.emotion)
      .sort((a, b) => scoreOf(b) - scoreOf(a))[0]
    if (alternate) {
      chosen = alternate
      reason = 'run-limit-alternate'
      intensity = chosen.intensity != null ? tierFor(chosen.intensity) : moodTarget(mood)
      projected = [...normalizedHistory, { emotion: chosen.emotion, text: chosen.text, intensity }]
      projectedEnd = runAtEnd(projected)
    }
  }

  const nextHistory = [
    ...normalizedHistory,
    { emotion: chosen.emotion, intensity, text: chosen.text },
  ]
  const afterEntropy = entropyOf(nextHistory)
  const afterNormalized = normalizedEntropy(nextHistory)
  const cue = { ...chosen.extra, emotion: chosen.emotion, intensity }
  return {
    ...base,
    cue,
    emotion: chosen.emotion,
    intensity,
    tier: INTENSITY_TIERS.indexOf(intensity),
    text: chosen.text,
    entropy: afterEntropy,
    entropyNormalized: afterNormalized,
    entropyRatio10: entropyRatio10(nextHistory),
    entropyDelta: afterEntropy - beforeEntropy,
    entropyOk: nextHistory.length >= 8 ? afterNormalized >= 0.5 : null,
    runLength: projectedEnd.length,
    history: nextHistory,
    clicheAvoided,
    clicheReuse,
    reason,
  }
}

/** Convenience for callers that only want the cue object. */
export function pickCueObject(candidates, history, mood) {
  return pickCue(candidates, history, mood).cue
}
