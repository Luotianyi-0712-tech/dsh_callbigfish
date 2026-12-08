/**
 * N5 · SRT parsing, playback alignment, and the spoiler gate.
 *
 * Everything here is pure: no DOM, no clock, no storage. The caller supplies
 * `nowMs` (usually the movie player's virtual clock). The spoiler gate is
 * deliberately physical, not "best effort": a cue that starts after the
 * horizon is never returned, so future dialogue cannot leak into a prompt.
 *
 * Frozen interface (docs/N4-N6-WBS.md §3.5):
 *   parseSrt(text) -> [{startMs, endMs, text}]
 *   alignSrt(cues, nowMs, {leadMs = 2000}) -> { current, next, at }
 *   spoilerGate(cues, nowMs) -> visible cues only
 */

const TS = '(\\d{1,3}):([0-5]?\\d):([0-5]?\\d)(?:[,.](\\d{1,3}))?'
const RANGE_RE = new RegExp(`${TS}\\s*-->\\s*${TS}`)
const SINGLE_RE = new RegExp(TS)
const HTML_TAG_RE = /<\/?[a-zA-Z][^>]*>/g
const ASS_TAG_RE = /\{[^}]*\}/g
const INDEX_RE = /^\s*\d{1,6}\s*$/

/** 1..3 fraction digits -> milliseconds. "5" -> 500, "05" -> 50, "005" -> 5. */
function fractionToMs(fraction) {
  if (!fraction) return 0
  const digits = String(fraction).slice(0, 3)
  return Number(digits.padEnd(3, '0'))
}

function partsToMs(h, m, s, f) {
  const hours = Number(h)
  const minutes = Number(m)
  const seconds = Number(s)
  if (![hours, minutes, seconds].every(Number.isFinite)) return null
  if (minutes > 59 || seconds > 59) return null
  return ((hours * 60 + minutes) * 60 + seconds) * 1000 + fractionToMs(f)
}

/** Parse one "HH:MM:SS,mmm" timestamp. Returns null when it is not one. */
export function parseTimestamp(value) {
  if (typeof value !== 'string') return null
  const match = SINGLE_RE.exec(value)
  if (!match) return null
  return partsToMs(match[1], match[2], match[3], match[4])
}

function cleanText(lines) {
  return lines
    .join('\n')
    .replace(HTML_TAG_RE, '')
    .replace(ASS_TAG_RE, '')
    .replace(/\\N/g, '\n')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/[ \t]+$/gm, '')
    .trim()
}

/**
 * Parse SRT with the tolerances we actually see in downloaded subtitles:
 * BOM, CRLF, missing sequence numbers, `.` or `,` fraction separators,
 * optional milliseconds, multi-line text, HTML/ASS decorations, unsorted and
 * malformed blocks. Malformed blocks are dropped rather than throwing.
 *
 * @param {string} source
 * @returns {{id:number,startMs:number,endMs:number,text:string}[]}
 */
export function parseSrt(source) {
  const text = typeof source === 'string' ? source : String(source ?? '')
  const normalized = text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n')
  const blocks = normalized.split(/\n[ \t]*\n/)
  const cues = []
  let fallbackId = 0
  for (const block of blocks) {
    if (!block.trim()) continue
    const lines = block.split('\n')
    for (let i = 0; i < lines.length; i += 1) lines[i] = lines[i].replace(/[ \t]+$/, '')
    while (lines.length && !lines[0].trim()) lines.shift()
    while (lines.length && !lines[lines.length - 1].trim()) lines.pop()
    if (!lines.length) continue
    const timeIndex = lines.findIndex(line => RANGE_RE.test(line))
    if (timeIndex < 0) continue
    const match = RANGE_RE.exec(lines[timeIndex])
    if (!match) continue
    let startMs = partsToMs(match[1], match[2], match[3], match[4])
    let endMs = partsToMs(match[5], match[6], match[7], match[8])
    if (startMs == null || endMs == null) continue
    if (endMs < startMs) [startMs, endMs] = [endMs, startMs]
    if (endMs === startMs) endMs = startMs + 1
    const body = cleanText(lines.slice(timeIndex + 1))
    if (!body) continue
    const declaredId = timeIndex > 0 && INDEX_RE.test(lines[0]) ? Number(lines[0]) : null
    fallbackId += 1
    cues.push({
      id: declaredId == null ? fallbackId : declaredId,
      startMs,
      endMs,
      text: body,
    })
  }
  cues.sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs || a.id - b.id)
  return cues
}

function sortedCues(cues) {
  return Array.isArray(cues)
    ? cues
        .filter(cue => cue && Number.isFinite(cue.startMs) && Number.isFinite(cue.endMs))
        .slice()
        .sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs)
    : []
}

/**
 * Align a playback clock to subtitles. `current` is the active cue; when the
 * picture sits in a short gap we keep the cue that just ended (<= leadMs ago)
 * so the companion has context. `next` is the first cue that has not started,
 * which is context only and must never be shown to the user before its time.
 *
 * @param {{startMs:number,endMs:number,text:string}[]} cues
 * @param {number} nowMs
 * @param {{leadMs?:number}} [options]
 */
export function alignSrt(cues, nowMs, options = {}) {
  const leadMs = Number.isFinite(options.leadMs) ? Math.max(0, options.leadMs) : 2000
  const list = sortedCues(cues)
  const now = Number.isFinite(Number(nowMs)) ? Number(nowMs) : 0
  let current = null
  for (const cue of list) {
    if (cue.startMs <= now && now <= cue.endMs) {
      if (!current || cue.startMs >= current.startMs) current = cue
    }
  }
  if (!current) {
    let justEnded = null
    for (const cue of list) {
      if (cue.startMs <= now && (!justEnded || cue.startMs >= justEnded.startMs)) justEnded = cue
    }
    if (justEnded && now - justEnded.endMs <= leadMs) current = justEnded
  }
  let next = null
  for (const cue of list) {
    if (cue.startMs > now) {
      next = cue
      break
    }
  }
  const index = current ? list.indexOf(current) : -1
  const at = {
    cueIndex: index,
    offsetMs: current ? now - current.startMs : null,
    inCue: current ? now <= current.endMs : false,
    leadMs,
    nowMs: now,
  }
  return { current, next, at }
}

/**
 * Physical spoiler gate. Only cues whose `startMs` is at or before
 * nowMs + leadMs are returned, so a future timeline entry cannot be rendered
 * by accident. Default leadMs is 0 (zero tolerance); callers that want the
 * "about to happen" window opt in explicitly.
 *
 * @param {{startMs:number,endMs:number,text:string}[]} cues
 * @param {number} nowMs
 * @param {{leadMs?:number,tailMs?:number,limit?:number}} [options]
 */
export function spoilerGate(cues, nowMs, options = {}) {
  const leadMs = Number.isFinite(options.leadMs) ? Math.max(0, options.leadMs) : 0
  const tailMs = Number.isFinite(options.tailMs) ? Math.max(0, options.tailMs) : 0
  const limit = Number.isFinite(options.limit) ? Math.max(0, options.limit) : Infinity
  const now = Number.isFinite(Number(nowMs)) ? Number(nowMs) : 0
  const horizon = now + leadMs
  const visible = sortedCues(cues).filter(cue => cue.startMs <= horizon && cue.endMs >= now - tailMs)
  return visible.slice(0, limit)
}

/** True only when nothing in `cues` starts after the horizon. */
export function isSpoilerSafe(cues, nowMs, options = {}) {
  const leadMs = Number.isFinite(options.leadMs) ? Math.max(0, options.leadMs) : 0
  const now = Number.isFinite(Number(nowMs)) ? Number(nowMs) : 0
  return sortedCues(cues).every(cue => cue.startMs <= now + leadMs)
}

export const SPOILER_MODES = Object.freeze({
  IDLE: 'idle',
  PLAYING: 'playing',
  PAUSED: 'paused',
  REVIEWING: 'reviewing',
  ENDED: 'ended',
})

/**
 * State machine for pause / rewind mute. While paused or rewatching, `visible`
 * is always empty: she does not comment on a frame the user is not currently
 * playing, and she does not hint at what is coming. Rewind mute lifts only
 * after playback passes the point where the user left the timeline.
 *
 * @param {{leadMs?:number,tailMs?:number,rewindToleranceMs?:number,catchupGraceMs?:number}} [options]
 */
export function createSpoilerGate(options = {}) {
  const leadMs = Number.isFinite(options.leadMs) ? Math.max(0, options.leadMs) : 0
  const tailMs = Number.isFinite(options.tailMs) ? Math.max(0, options.tailMs) : 0
  const rewindToleranceMs = Number.isFinite(options.rewindToleranceMs)
    ? Math.max(0, options.rewindToleranceMs)
    : 1500
  const catchupGraceMs = Number.isFinite(options.catchupGraceMs)
    ? Math.max(0, options.catchupGraceMs)
    : 250

  let mode = SPOILER_MODES.IDLE
  let muted = true
  let mutedReason = 'idle'
  let nowMs = 0
  let maxNowMs = -Infinity
  let rewindFromMs = null
  let lastTickAt = null

  function tick(input) {
    const clock = typeof input === 'number' ? { nowMs: input } : (input || {})
    const t = Number.isFinite(Number(clock.nowMs)) ? Number(clock.nowMs) : 0
    const playing = clock.playing !== false && clock.paused !== true
    const ended = clock.ended === true
    if (ended) {
      mode = SPOILER_MODES.ENDED
      muted = true
      mutedReason = 'ended'
      nowMs = t
      lastTickAt = t
      return snapshot()
    }
    if (!playing) {
      mode = SPOILER_MODES.PAUSED
      muted = true
      mutedReason = 'paused'
      nowMs = t
      lastTickAt = t
      return snapshot()
    }
    if (mode === SPOILER_MODES.REVIEWING) {
      if (t >= rewindFromMs - catchupGraceMs) {
        mode = SPOILER_MODES.PLAYING
        muted = false
        mutedReason = 'caught-up'
        rewindFromMs = null
      } else {
        muted = true
        mutedReason = 'reviewing'
      }
    } else if (t < maxNowMs - rewindToleranceMs) {
      mode = SPOILER_MODES.REVIEWING
      rewindFromMs = maxNowMs
      muted = true
      mutedReason = 'rewind'
    } else {
      mode = SPOILER_MODES.PLAYING
      muted = false
      mutedReason = 'playing'
    }
    nowMs = t
    lastTickAt = t
    maxNowMs = Math.max(maxNowMs, t)
    return snapshot()
  }

  function visible(cues) {
    if (muted) return []
    return spoilerGate(cues, nowMs, { leadMs, tailMs })
  }

  function align(cues) {
    if (muted) {
      return { current: null, next: null, at: { cueIndex: -1, offsetMs: null, inCue: false, leadMs, nowMs, muted: true, mode } }
    }
    const aligned = alignSrt(cues, nowMs, { leadMs: Math.max(leadMs, 2000) })
    return { ...aligned, at: { ...aligned.at, muted: false, mode } }
  }

  function snapshot() {
    return {
      mode,
      muted,
      mutedReason,
      nowMs,
      lastTickAt,
      maxNowMs: Number.isFinite(maxNowMs) ? maxNowMs : null,
      rewindFromMs,
      leadMs,
    }
  }

  function reset(initial = {}) {
    mode = SPOILER_MODES.IDLE
    muted = true
    mutedReason = 'idle'
    nowMs = Number.isFinite(Number(initial.nowMs)) ? Number(initial.nowMs) : 0
    maxNowMs = nowMs
    rewindFromMs = null
    lastTickAt = null
    return snapshot()
  }

  return { tick, visible, align, snapshot, reset, modes: SPOILER_MODES }
}
