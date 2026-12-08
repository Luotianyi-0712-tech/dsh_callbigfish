/**
 * Sentence/clause timing for synthesized lines.
 *
 * A WAV has no word timings, so the timeline comes from the audio itself:
 * commas and full stops are the only places a TTS engine inserts a real pause,
 * so silence runs in the PCM are matched 1:1 to clause boundaries. When there
 * are too few pauses (fast speech, no gaps) we fall back to proportional
 * allocation by character count and say so in `method` — never silently pretend
 * a guess is a measurement.
 */

import { rmsOfFloat32 } from './level.js'

const CLAUSE_END = /[。！？!?；;…]/
const SOFT_BREAK = /[，,、：:]/
const ALL_BREAKS = new Set(['。', '！', '？', '；', '…', '!', '?', ';', '，', ',', '、', '：', ':'])

/**
 * Split text into clause-sized pieces, keeping the punctuation that ended each
 * piece. `join('')` always reproduces the input.
 */
export function splitClauses(text) {
  const source = typeof text === 'string' ? text : ''
  const out = []
  let current = ''
  for (const char of source) {
    current += char
    if (ALL_BREAKS.has(char)) {
      out.push(current)
      current = ''
    }
  }
  if (current) out.push(current)
  return out.map(part => part.trim()).filter(part => part.length > 0)
}

/** Coarse sentence split (strong punctuation only), for display grouping. */
export function splitSentences(text) {
  const source = typeof text === 'string' ? text : ''
  const out = []
  let current = ''
  for (const char of source) {
    current += char
    if (CLAUSE_END.test(char) || SOFT_BREAK.test(char)) {
      out.push(current)
      current = ''
    }
  }
  if (current) out.push(current)
  return out.map(part => part.trim()).filter(part => part.length > 0)
}

function percentile(values, q) {
  if (values.length === 0) return 0
  const sorted = [...values].sort((a, b) => a - b)
  const index = Math.min(sorted.length - 1, Math.max(0, Math.round((sorted.length - 1) * q)))
  return sorted[index]
}

/**
 * Runs of quiet frames, in ms.
 *
 * Both thresholds matter: an absolute one so a near-silent file does not look
 * like continuous speech, and a relative one so normal recording hiss between
 * words does not count as a pause.
 */
export function detectSilences(pcm, { sampleRate = 24000, frameMs = 10, minSilenceMs = 50, floor = 0.004, relative = 0.08 } = {}) {
  const frame = Math.max(1, Math.round((sampleRate * frameMs) / 1000))
  const frames = []
  for (let start = 0; start + frame <= pcm.length; start += frame) {
    frames.push({ atMs: (start / sampleRate) * 1000, rms: rmsOfFloat32(pcm, start, start + frame) })
  }
  if (frames.length === 0) return []
  const loud = percentile(frames.map(f => f.rms), 0.9)
  const threshold = Math.max(floor, loud * relative)

  const runs = []
  let run = null
  for (const f of frames) {
    if (f.rms <= threshold) {
      if (!run) run = { startMs: f.atMs, endMs: f.atMs + frameMs, peakRms: f.rms }
      else {
        run.endMs = f.atMs + frameMs
        run.peakRms = Math.max(run.peakRms, f.rms)
      }
    } else if (run) {
      run.durationMs = run.endMs - run.startMs
      if (run.durationMs >= minSilenceMs) runs.push(run)
      run = null
    }
  }
  if (run) {
    run.durationMs = run.endMs - run.startMs
    if (run.durationMs >= minSilenceMs) runs.push(run)
  }
  return runs
}

function proportionalBoundaries(clauses, durationMs) {
  const weights = clauses.map(clause => Math.max(1, Array.from(clause.replace(/\s/g, '')).length))
  const total = weights.reduce((a, b) => a + b, 0)
  const boundaries = []
  let cumulative = 0
  for (let i = 0; i < weights.length - 1; i++) {
    cumulative += weights[i]
    boundaries.push((durationMs * cumulative) / total)
  }
  return boundaries
}

/**
 * Place clause boundaries at the centre of the longest internal silences.
 * Returns boundaries in ms, monotonically increasing, each clause at least
 * `minClauseMs` long; if the audio cannot supply enough usable pauses, falls
 * back to proportional allocation.
 */
export function clauseBoundaries({ clauses, silences, durationMs, minClauseMs = 90, minPauseMs = 120, guardMs = 120 }) {
  const need = clauses.length - 1
  if (need <= 0) return { boundaries: [], method: 'single' }
  // Leading silence is not a boundary and trailing silence is the end of the
  // clip, not a clause change: both would otherwise be picked as "long pauses"
  // and hand the last clause a few hundred milliseconds of real speech.
  const usable = silences
    .filter(run => run.startMs > guardMs && run.endMs < durationMs - guardMs)
    .filter(run => (run.durationMs || run.endMs - run.startMs) >= minPauseMs)
    .map(run => ({ centerMs: (run.startMs + run.endMs) / 2, durationMs: run.durationMs || run.endMs - run.startMs }))

  if (usable.length >= need) {
    const chosen = [...usable].sort((a, b) => b.durationMs - a.durationMs).slice(0, need)
    chosen.sort((a, b) => a.centerMs - b.centerMs)
    const boundaries = []
    let previous = 0
    let ok = true
    for (const pause of chosen) {
      if (pause.centerMs - previous < minClauseMs) { ok = false; break }
      boundaries.push(pause.centerMs)
      previous = pause.centerMs
    }
    if (ok && durationMs - previous >= minClauseMs) return { boundaries, method: 'pauses' }
  }
  return { boundaries: proportionalBoundaries(clauses, durationMs), method: 'proportional' }
}

/**
 * Full per-clause timeline for one WAV.
 *
 * @returns {{method:string, sentences:Array<{text:string,startMs:number,endMs:number,atSec:number,endSec:number}>}}
 */
export function alignSentences({ text, pcm, sampleRate, durationMs, silences = null, minSilenceMs = 50 }) {
  const clauses = splitClauses(text)
  const total = Number.isFinite(durationMs) && durationMs > 0
    ? durationMs
    : pcm ? (pcm.length / sampleRate) * 1000 : 0
  if (clauses.length === 0) return { method: 'empty', sentences: [] }
  const detected = silences || (pcm ? detectSilences(pcm, { sampleRate, minSilenceMs }) : [])
  const { boundaries, method } = clauseBoundaries({ clauses, silences: detected, durationMs: total })
  const edges = [0, ...boundaries, total]
  const sentences = clauses.map((clause, i) => {
    const startMs = Math.round(edges[i] * 1000) / 1000
    const endMs = Math.round(edges[i + 1] * 1000) / 1000
    return {
      text: clause,
      startMs,
      endMs,
      atSec: Math.round(startMs) / 1000,
      endSec: Math.round(endMs) / 1000,
    }
  })
  return { method, sentences }
}

/**
 * Fail loudly on a manifest whose timings cannot be true: this is the guard
 * between a hand-edited JSON and a player that silently syncs to nothing.
 */
export function validateClip(clip) {
  const problems = []
  if (!clip || typeof clip !== 'object') return ['clip is not an object']
  if (typeof clip.file !== 'string' || !clip.file) problems.push('file missing')
  if (!Number.isFinite(clip.durationMs) || clip.durationMs <= 0) problems.push('durationMs must be > 0')
  if (!Array.isArray(clip.sentences) || clip.sentences.length === 0) problems.push('sentences missing')
  else {
    let previousEnd = -1
    for (let i = 0; i < clip.sentences.length; i++) {
      const s = clip.sentences[i]
      if (typeof s.text !== 'string' || !s.text) problems.push(`sentence ${i}: text missing`)
      if (!Number.isFinite(s.atSec) || s.atSec < 0) problems.push(`sentence ${i}: atSec invalid`)
      if (!Number.isFinite(s.endSec) || s.endSec <= s.atSec) problems.push(`sentence ${i}: endSec <= atSec`)
      if (s.atSec < previousEnd - 1e-6) problems.push(`sentence ${i}: overlaps previous`)
      if (s.endSec > clip.durationMs / 1000 + 0.05) problems.push(`sentence ${i}: ends after audio`)
      previousEnd = s.endSec
    }
    if (clip.sentences[0].atSec !== 0) problems.push('first sentence must start at 0')
  }
  return problems
}
