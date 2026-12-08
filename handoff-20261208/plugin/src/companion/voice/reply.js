/**
 * Parse one voice reply from the model.
 *
 * Contract (see registers.js): the model answers with a small JSON object
 *
 *   {"beats":["第一拍","第二拍"],"emotion":"happy","intensity":0.6,
 *    "thread":{"action":"continue","topic":"打戏真假"},"silent":false}
 *
 * Models are not reliable JSON writers. This parser:
 *  - strips ```json fences and prose around the object;
 *  - finds the first balanced `{...}`;
 *  - validates every enum and clamps every number;
 *  - falls back to treating the raw text as one spoken line when JSON fails,
 *    so a good sentence is never lost to a missing brace.
 */

import { EMOTIONS } from '../../../contract.js'
import { normalizeBeats, registerViolations, stripFormatting } from './humanize.js'

const THREAD_ACTIONS = new Set(['open', 'continue', 'close', 'none'])

export const VOICE_SCHEMA_HINT = '{"beats":["…"],"emotion":"happy","intensity":0.6,"thread":{"action":"continue","topic":"…"},"silent":false}'

/** First balanced JSON object in a string, tolerating prose and fences. */
export function firstJsonObject(input) {
  const text = String(input || '')
  const start = text.indexOf('{')
  if (start < 0) return null
  let depth = 0
  let inString = false
  let escaped = false
  for (let i = start; i < text.length; i += 1) {
    const ch = text[i]
    if (inString) {
      if (escaped) escaped = false
      else if (ch === '\\') escaped = true
      else if (ch === '"') inString = false
      continue
    }
    if (ch === '"') {
      inString = true
      continue
    }
    if (ch === '{') depth += 1
    else if (ch === '}') {
      depth -= 1
      if (depth === 0) return text.slice(start, i + 1)
    }
  }
  return null
}

function clamp01(value, fallback = null) {
  const number = Number(value)
  if (!Number.isFinite(number)) return fallback
  return Math.max(0, Math.min(1, number))
}

function threadOf(value) {
  if (!value || typeof value !== 'object') return null
  const action = typeof value.action === 'string' ? value.action.trim() : ''
  if (!THREAD_ACTIONS.has(action)) return null
  const topic = typeof value.topic === 'string' ? value.topic.trim().slice(0, 24) : ''
  return { action, topic }
}

function bitOf(value) {
  if (typeof value !== 'string') return null
  const text = value.replace(/\s+/g, ' ').trim().slice(0, 20)
  return text || null
}

function spokenFallback(raw, options = {}) {
  const cleaned = stripFormatting(raw)
  if (!cleaned) return { ok: false, reason: 'empty', beats: [], text: '', violations: [] }
  const normalized = normalizeBeats([cleaned], options)
  const violations = registerViolations(normalized.text)
  return {
    ok: normalized.beats.length > 0 && violations.length === 0,
    reason: violations.length > 0 ? 'register' : (normalized.beats.length > 0 ? 'text-fallback' : 'empty'),
    silent: false,
    beats: normalized.beats,
    text: normalized.text,
    emotion: null,
    intensity: null,
    thread: null,
    bit: null,
    violations,
    source: 'text',
  }
}

/**
 * @param {string} raw model output
 * @param {{maxBeats?:number,maxBeatChars?:number,maxTotalChars?:number}} [options]
 */
export function parseVoiceReply(raw, options = {}) {
  const text = typeof raw === 'string' ? raw.trim() : ''
  if (!text) return { ok: false, reason: 'empty', silent: false, beats: [], text: '', violations: [], source: 'json' }

  const candidate = firstJsonObject(text.replace(/```[a-zA-Z]*\s*/g, '').replace(/```/g, ''))
  if (!candidate) return spokenFallback(text, options)

  let parsed = null
  try {
    parsed = JSON.parse(candidate)
  } catch {
    return spokenFallback(text, options)
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return spokenFallback(text, options)

  if (parsed.silent === true) {
    return {
      ok: true,
      silent: true,
      beats: [],
      text: '',
      emotion: EMOTIONS.includes(parsed.emotion) ? parsed.emotion : null,
      intensity: clamp01(parsed.intensity, null),
      thread: threadOf(parsed.thread),
      bit: bitOf(parsed.bit),
      violations: [],
      source: 'json',
    }
  }

  const rawBeats = Array.isArray(parsed.beats)
    ? parsed.beats
    : (typeof parsed.text === 'string' ? [parsed.text] : [])
  const normalized = normalizeBeats(rawBeats, options)
  if (normalized.beats.length === 0) {
    return { ok: false, reason: 'empty-beats', silent: false, beats: [], text: '', violations: [], source: 'json' }
  }
  const emotion = EMOTIONS.includes(parsed.emotion) ? parsed.emotion : null
  return {
    ok: true,
    silent: false,
    beats: normalized.beats,
    text: normalized.text,
    emotion,
    intensity: clamp01(parsed.intensity, null),
    thread: threadOf(parsed.thread),
    bit: bitOf(parsed.bit),
    violations: normalized.violations,
    source: 'json',
  }
}
