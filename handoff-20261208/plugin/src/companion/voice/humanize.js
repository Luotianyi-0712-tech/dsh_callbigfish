/**
 * Spoken-text normalisation for the companion voice.
 *
 * The model is told to answer with `beats` — one or two short spoken turns.
 * This module is the last line of defence before a bubble:
 *
 *  - strip markdown / code / lists / headings the model slipped in;
 *  - reject "assistant register" ("首先", "总之", "希望这对你有帮助", "作为一只…");
 *  - split long text into at most two beats on sentence punctuation;
 *  - keep the total inside a human-ish budget and trail off with `……`
 *    instead of hard-cutting a word.
 *
 * Everything is pure; the engine and tests share the exact same rules.
 */

/** Max characters of one beat (a spoken sentence, not a paragraph). */
export const MAX_BEAT_CHARS = 30
/** Max characters across all beats of one utterance. */
export const MAX_TOTAL_CHARS = 48
/** Max number of beats in one utterance. */
export const MAX_BEATS = 2

/** Patterns that make a line read like an assistant, not a person. */
export const REGISTER_VIOLATIONS = Object.freeze([
  { code: 'assistant-connector', re: /(首先|其次|再次|再者|总之|综上|总的来说|总体而言|值得一提的是|需要注意的是)/ },
  { code: 'assistant-offer', re: /(希望(这|以上)?(些)?(对你|能)?(有所|有)?帮助|如果你需要|你可以随时|有什么可以帮|很高兴为|不客气|感谢您的)/ },
  { code: 'self-description', re: /(作为一(只|个|名|位)|我(只)?是(一个)?(AI|人工智能|程序|助手|语言模型)|我的记忆|我被设定)/i },
  { code: 'hedging', re: /(这取决于|不能一概而论|因人而异|具体情况具体分析)/ },
])

const CODE_FENCE = /```[\s\S]*?```/g
const INLINE_CODE = /`[^`]*`/g
const IMAGE = /!\[[^\]]*\]\([^)]*\)/g
const LINK = /\[([^\]]*)\]\([^)]*\)/g
const HTML_TAG = /<\/?[a-zA-Z][^>]*>/g
const HEADING = /(^|\n)[ \t]*#{1,6}[ \t]*/g
const LIST_MARKER = /(^|\n)[ \t]*(?:[-*+•]|\d{1,2}[.)、])[ \t]+/g
const QUOTE_MARKER = /(^|\n)[ \t]*>[ \t]?/g
const EMPHASIS = /(\*\*|__|\*|_|~~)/g
const EMOJI = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}\u{FE0F}\u{200D}]/gu
const ANSI = /\u001b\[[0-9;]*m/g

/** Remove anything that is markup rather than speech. Never throws on odd input. */
export function stripFormatting(input) {
  let text = typeof input === 'string' ? input : ''
  if (!text) return ''
  text = text.replace(ANSI, '')
  text = text.replace(CODE_FENCE, ' ')
  text = text.replace(INLINE_CODE, ' ')
  text = text.replace(IMAGE, ' ')
  text = text.replace(LINK, '$1')
  text = text.replace(HTML_TAG, ' ')
  text = text.replace(HEADING, '$1')
  text = text.replace(LIST_MARKER, '$1')
  text = text.replace(QUOTE_MARKER, '$1')
  text = text.replace(EMPHASIS, '')
  // Corner brackets are stage punctuation, not speech: a model that wraps
  // beats in 「」 must not put them in the bubble (seen in the first live line).
  text = text.replace(/[「」『』]/g, '')
  text = text.replace(EMOJI, '')
  text = text.replace(/[ \t]+/g, ' ')
  text = text.replace(/\n{3,}/g, '\n\n')
  return text.trim()
}

/** Codes of assistant-register problems; empty array means "sounds like speech". */
export function registerViolations(text) {
  const value = typeof text === 'string' ? text : ''
  const codes = []
  for (const rule of REGISTER_VIOLATIONS) {
    if (rule.re.test(value)) codes.push(rule.code)
  }
  if (/(^|\n)\s*#{1,6}\s/.test(value)) codes.push('markdown-heading')
  if (/(^|\n)\s*(?:[-*+•]|\d{1,2}[.)、])\s+/.test(value)) codes.push('markdown-list')
  if (/```/.test(value)) codes.push('code-fence')
  if (/\*\*[^*]+\*\*/.test(value)) codes.push('markdown-bold')
  return [...new Set(codes)]
}

/** Strip a pair of wrapping quotes/brackets the model used as stage punctuation. */
export function stripWrapping(text) {
  let value = String(text || '').trim()
  for (let i = 0; i < 3; i += 1) {
    const before = value
    value = value.replace(/^[「『“"']+/, '').replace(/[」』”"']+$/, '').trim()
    value = value.replace(/^[（(【\[]+/, '').replace(/[）)】\]]+$/, '').trim()
    if (value === before) break
  }
  return value
}

function hardCut(text, limit) {
  const clean = String(text || '').trim()
  if (clean.length <= limit) return clean
  const room = Math.max(1, limit - 2)
  return `${clean.slice(0, room).replace(/[，,、；;：:\s]+$/u, '')}……`
}

/** Split on strong sentence punctuation, keeping the punctuation attached. */
export function splitSentences(text) {
  const value = stripFormatting(text)
  if (!value) return []
  const parts = value
    .split(/(?<=[。！？!?…~\n])/u)
    .map(part => part.replace(/\n+/g, ' ').trim())
    .filter(Boolean)
  return parts.length > 0 ? parts : [value.trim()]
}

function splitLongBeat(text, limit) {
  const clean = String(text || '').trim()
  if (clean.length <= limit) return [clean]
  const chunks = []
  let rest = clean
  while (rest.length > limit && chunks.length < 3) {
    const window = rest.slice(0, limit)
    const at = Math.max(
      window.lastIndexOf('，'),
      window.lastIndexOf(','),
      window.lastIndexOf('、'),
      window.lastIndexOf('；'),
      window.lastIndexOf(';'),
      window.lastIndexOf('：'),
      window.lastIndexOf(':'),
    )
    const cut = at >= Math.floor(limit * 0.45) ? at + 1 : limit - 1
    chunks.push(rest.slice(0, cut).trim())
    rest = rest.slice(cut).trim()
  }
  if (rest) chunks.push(rest)
  return chunks.map(chunk => hardCut(chunk, limit))
}

/**
 * Split one utterance into 1–2 spoken beats.
 *
 * @param {string} input
 * @param {{maxBeats?:number, maxBeatChars?:number, maxTotalChars?:number}} [options]
 * @returns {string[]}
 */
export function splitBeats(input, { maxBeats = MAX_BEATS, maxBeatChars = MAX_BEAT_CHARS, maxTotalChars = MAX_TOTAL_CHARS } = {}) {
  const sentences = splitSentences(input)
  if (sentences.length === 0) return []

  // A very short interjection ("噗。") should stay with the sentence after it.
  const merged = []
  for (const sentence of sentences) {
    const previous = merged[merged.length - 1]
    if (previous && previous.length <= 3 && previous.length + sentence.length <= maxBeatChars) {
      merged[merged.length - 1] = `${previous}${sentence}`
    } else {
      merged.push(sentence)
    }
  }

  let beats = merged.slice(0, Math.max(1, maxBeats))
  if (merged.length > beats.length) {
    // Fold the overflow into the last kept beat instead of dropping content.
    beats[beats.length - 1] = `${beats[beats.length - 1]}${merged.slice(beats.length).join('')}`
  }

  const expanded = []
  for (const beat of beats) {
    for (const chunk of splitLongBeat(beat, maxBeatChars)) {
      if (chunk) expanded.push(chunk)
    }
  }
  let limited = expanded
  if (expanded.length > Math.max(1, maxBeats)) {
    // Fold the overflow into the last kept beat and trail off — dropping the
    // tail would silently cut what she wanted to say.
    const head = expanded.slice(0, Math.max(1, maxBeats) - 1)
    const tail = expanded.slice(Math.max(1, maxBeats) - 1).join('')
    limited = [...head, hardCut(tail, maxBeatChars)]
  }

  // Total budget: trim the last beat and trail off.
  let total = limited.reduce((sum, beat) => sum + beat.length, 0)
  if (total > maxTotalChars && limited.length > 0) {
    const head = limited.slice(0, -1)
    const used = head.reduce((sum, beat) => sum + beat.length, 0)
    const room = Math.max(4, maxTotalChars - used)
    limited[limited.length - 1] = hardCut(limited[limited.length - 1], room)
    total = limited.reduce((sum, beat) => sum + beat.length, 0)
  }
  void total
  return limited.filter(beat => beat.length > 0)
}

/** The exact string published on the cue bus: beats separated by a newline (200 ms breath). */
export function composeSpeech(beats) {
  return (Array.isArray(beats) ? beats : []).filter(beat => typeof beat === 'string' && beat.trim()).join('\n')
}

/**
 * Clean model-provided beats: strip formatting, drop empties, clamp length.
 * Returns `{ beats, text, violations, changed }`.
 */
export function normalizeBeats(rawBeats, options = {}) {
  const input = Array.isArray(rawBeats) ? rawBeats : (typeof rawBeats === 'string' ? [rawBeats] : [])
  const maxBeats = Math.max(1, options.maxBeats ?? MAX_BEATS)
  const maxBeatChars = options.maxBeatChars ?? MAX_BEAT_CHARS
  const maxTotalChars = options.maxTotalChars ?? MAX_TOTAL_CHARS
  const cleaned = []
  for (const raw of input) {
    const value = stripWrapping(stripFormatting(typeof raw === 'string' ? raw : ''))
    if (!value) continue
    // Each model-provided beat is an intentional boundary: split it if it is
    // too long, but never merge it back into the previous beat.
    for (const beat of splitLongBeat(value, maxBeatChars)) {
      if (beat) cleaned.push(beat)
      if (cleaned.length >= maxBeats) break
    }
    if (cleaned.length >= maxBeats) break
  }
  const beats = cleaned.slice(0, maxBeats)
  if (beats.length > 0) {
    const used = beats.slice(0, -1).reduce((sum, beat) => sum + beat.length, 0)
    beats[beats.length - 1] = hardCut(beats[beats.length - 1], Math.max(4, maxTotalChars - used))
  }
  const text = composeSpeech(beats)
  return {
    beats,
    text,
    violations: registerViolations(text),
    changed: beats.join('\n') !== input.join('\n'),
  }
}

/** Lightweight stats used by the evaluation harness / acceptance scripts. */
export function spokenStats(text) {
  const value = typeof text === 'string' ? text : ''
  const beats = value.split(/\n+/).filter(Boolean)
  const lengths = beats.map(beat => beat.length)
  const avg = lengths.length > 0 ? lengths.reduce((sum, n) => sum + n, 0) / lengths.length : 0
  const variance = lengths.length > 1
    ? lengths.reduce((sum, n) => sum + (n - avg) ** 2, 0) / lengths.length
    : 0
  const particles = (value.match(/[嗯诶哎啊呀哈嘛呗吧呢哦哟喂唉]/g) || []).length
  return {
    chars: value.length,
    beats: beats.length,
    lengths,
    average: avg,
    stddev: Math.sqrt(variance),
    coefficient: avg > 0 ? Math.sqrt(variance) / avg : 0,
    particles,
    particleRate: value.length > 0 ? particles / value.length : 0,
    question: /[？?]/.test(value),
    trailing: /(……|…|\.\.\.)$/.test(value.trim()),
  }
}
