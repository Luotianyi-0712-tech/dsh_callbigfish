/**
 * Text → emotion fallback for companion speech.
 *
 * The old cue came from the *scene* (`reply-router.js`), so a joke could be
 * delivered with a sad face. The voice engine now asks the model for
 * `emotion`/`intensity`, but a malformed reply must still produce a face that
 * matches the line. This module is the deterministic fallback: a small Chinese
 * lexicon plus punctuation/particle heuristics. It is intentionally boring —
 * it only has to be right more often than the scene matrix.
 */

import { EMOTIONS } from '../../../contract.js'

const LEXICON = Object.freeze({
  happy: ['笑', '哈哈', '可爱', '开心', '好玩', '好看', '妙', '喜欢', '赚到', '值得', '棒'],
  excited: ['冲', '上啊', '牛', '赢了', '帅', '燃', '快看', '来了', '打起来', '绝了'],
  love: ['抱', '靠过来', '陪你', '在呢', '想你', '喜欢你喜欢', '心软', '贴', '亲'],
  shy: ['脸热', '脸烫', '别看', '耳朵', '羞', '不好意思', '别说了', '耳根'],
  sad: ['难过', '疼', '可惜', '眼泪', '心酸', '鼻酸', '鼻子', '酸了', '酸', '想哭', '走了', '回不来', '舍不得', '难受'],
  angry: ['气', '烦', '讨厌', '过分', '凭什么', '离谱', '受不了', '滚'],
  smug: ['我说什么来着', '果然', '早就', '你看', '服不服', '呵', '我就知道'],
  surprised: ['卧槽', '不是吧', '天', '竟然', '居然', '啊？', '什么鬼', '吓'],
  confused: ['啊', '等等', '什么', '没懂', '咋', '为啥', '怎么'],
})

const STRONG = 2
const WEAK = 1

function scoreText(text) {
  const scores = Object.fromEntries(EMOTIONS.map(emotion => [emotion, 0]))
  const value = typeof text === 'string' ? text : ''
  for (const [emotion, words] of Object.entries(LEXICON)) {
    for (const word of words) {
      if (!value.includes(word)) continue
      scores[emotion] += word.length >= 2 ? STRONG : WEAK
    }
  }
  // Punctuation nudges: an exclamation suggests higher arousal, not a mood.
  if (/[！!]/.test(value)) scores.excited += 1
  if (/[？?]/.test(value) && scores.confused > 0) scores.confused += 1
  if (/(……|…)$/.test(value.trim()) && scores.sad > 0) scores.sad += 1
  return scores
}

/** Best emotion for a line, or `fallback` when nothing hits. */
export function emotionFromText(text, { fallback = 'neutral' } = {}) {
  const scores = scoreText(text)
  let best = fallback
  let bestScore = 0
  for (const [emotion, score] of Object.entries(scores)) {
    if (score > bestScore) {
      best = emotion
      bestScore = score
    }
  }
  if (bestScore === 0) return EMOTIONS.includes(fallback) ? fallback : 'neutral'
  return EMOTIONS.includes(best) ? best : 'neutral'
}

/**
 * A face intensity in 0.3–0.9. Short punchy lines perform bigger; long soft
 * lines stay small. This is a delivery hint, not a sentiment score.
 */
export function intensityFromText(text, { base = 0.5 } = {}) {
  const value = typeof text === 'string' ? text : ''
  let level = Number.isFinite(base) ? base : 0.5
  if (/[！!]/.test(value)) level += 0.15
  if (/(……|…)$/.test(value.trim())) level -= 0.1
  if (value.length > 0 && value.length <= 6) level += 0.1
  if (value.length >= 30) level -= 0.05
  if (/[？?]/.test(value)) level += 0.05
  return Math.max(0.3, Math.min(0.9, Math.round(level * 100) / 100))
}

/** Convenience: one call for the router's cue. */
export function moodFor(text, { fallback = 'neutral', base = 0.5 } = {}) {
  return {
    emotion: emotionFromText(text, { fallback }),
    intensity: intensityFromText(text, { base }),
  }
}
