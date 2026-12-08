/**
 * Line — the speaking timeline that keeps words and body language in step.
 *
 * Port of DeepFish `src/FishPet/Body.cs:478-577` with the owner's split clocks
 * (`docs/port/METHOD.md` §G6, §5.3):
 *
 *   action clock   9 chars/s   decides how long a cue's `spoken` window is
 *   display clock 12 chars/s   how fast the bubble / visible prefix grows
 *
 * Punctuation is a *duration*, not an extra tick: `，。！？、,!?;；：:~～—` take
 * 0.12 s and each `…`/`⋯` takes 0.25 s, so `……` is exactly 0.5 s.
 *
 * A cue has no duration of its own: it records the character position it sits
 * at, and `advance()` adds the `wait` returned by the cue handler to the shared
 * timeline. Text after the cue therefore starts *after* the body has begun the
 * movement ("动作先做、话后说" is the default, not a special case).
 *
 * `spoken` is the action duration from this cue to the next one; it is what
 * scales a movement (`pace = clamp(spoken / trackLength, .7, 1.6)`). The tone
 * of that same span is `'！'` when it contains an exclamation, `'…'` when it
 * ends in an ellipsis, otherwise `''` — each cue only sees its own span.
 *
 *   const line = createLine('〔歪头〕嗯……让我想想〔竖手指〕那就这样', act)
 *   line.advance(seconds)      // absolute clock, monotonic
 *   line.Shown                 // visible character count
 *   line.Spoken                // total action duration (s)
 *   line.Done                  // clock >= timeline end (waits included)
 *
 * Pure JS, caller-driven clock: no timers, no DOM, deterministic for tests.
 */

export const ACTION_CPS = 9
export const DISPLAY_CPS = 12
export const PUNCT_PAUSE_SECONDS = 0.12
export const ELLIPSIS_PAUSE_SECONDS = 0.25

const PUNCTUATION = /[，。！？、,!?;；：:~～—]/
const ELLIPSIS = /[…⋯]/

function clamp(v, lo, hi) { return Math.min(hi, Math.max(lo, v)) }
function num(v, fallback = 0) {
  const n = Number(v)
  return Number.isFinite(n) ? n : fallback
}

/** Per-character duration for a clock: whitespace free, punctuation fixed. */
export function charSeconds(char, cps = ACTION_CPS) {
  if (!char) return 0
  if (/\s/.test(char)) return 0
  if (ELLIPSIS.test(char)) return ELLIPSIS_PAUSE_SECONDS
  if (PUNCTUATION.test(char)) return PUNCT_PAUSE_SECONDS
  return 1 / Math.max(1, cps)
}

/** Tone of the span between two cues (`Body.cs After`): `'！'`, `'…'`, `''`. */
export function toneOf(segment) {
  const text = String(segment ?? '')
  if (/[！!]/.test(text)) return '！'
  if (/(…|⋯)$/.test(text.trimEnd())) return '…'
  return ''
}

/**
 * Split `text` into cue / text steps. `Plain` drops the 〔〕 markers and their
 * contents; the cue step carries the plain prefix length (`end`).
 *
 * @returns {{ plain:string, steps:object[], cues:number }}
 */
export function splitLine(text) {
  const source = String(text ?? '')
  const chunks = []
  let plain = ''
  let i = 0
  while (i < source.length) {
    const open = source.indexOf('〔', i)
    if (open < 0) {
      chunks.push({ kind: 'text', text: source.slice(i) })
      break
    }
    if (open > i) chunks.push({ kind: 'text', text: source.slice(i, open) })
    const close = source.indexOf('〕', open + 1)
    if (close < 0) {
      // An unmatched 〔 is text, not a broken cue: never swallow the reply.
      chunks.push({ kind: 'text', text: source.slice(open) })
      break
    }
    chunks.push({ kind: 'cue', cue: source.slice(open + 1, close) })
    i = close + 1
  }

  const steps = []
  let cues = 0
  for (const chunk of chunks) {
    if (chunk.kind === 'cue') {
      steps.push({ kind: 'cue', cue: chunk.cue, end: plain.length, spoken: 0, tone: '' })
      cues += 1
      continue
    }
    for (const char of Array.from(chunk.text)) {
      plain += char
      steps.push({
        kind: 'char',
        char,
        end: plain.length,
        seconds: charSeconds(char, DISPLAY_CPS),
        actionSeconds: charSeconds(char, ACTION_CPS),
        talks: !/\s/.test(char) && !ELLIPSIS.test(char) && !PUNCTUATION.test(char),
      })
    }
  }
  return { plain, steps, cues }
}

/**
 * @param {string} text
 * @param {(cue:string, info:{spoken:number,tone:string,index:number}) => number} act
 *   cue handler; returns the seconds the following text waits (Body.Apply's
 *   `wait`). A throwing handler is treated as 0 so a bad cue cannot stop time.
 * @param {{actionCps?:number, displayCps?:number}} [options]
 */
export function createLine(text, act = null, options = {}) {
  const actionCps = clamp(num(options.actionCps, ACTION_CPS), 1, 60)
  const displayCps = clamp(num(options.displayCps, DISPLAY_CPS), 1, 60)
  const { plain, steps, cues } = splitLine(text)

  // Display durations use the display clock; `spoken` uses the action clock.
  for (const step of steps) {
    if (step.kind !== 'char') continue
    step.seconds = charSeconds(step.char, displayCps)
    step.actionSeconds = charSeconds(step.char, actionCps)
  }

  // Pre-compute each cue's spoken window + tone (chars up to the next cue).
  for (let index = 0; index < steps.length; index += 1) {
    const step = steps[index]
    if (step.kind !== 'cue') continue
    let spoken = 0
    let segment = ''
    for (let j = index + 1; j < steps.length; j += 1) {
      const next = steps[j]
      if (next.kind === 'cue') break
      spoken += next.actionSeconds
      segment += next.char
    }
    step.spoken = spoken
    step.tone = toneOf(segment)
  }

  const spokenTotal = steps
    .filter(step => step.kind === 'char')
    .reduce((sum, step) => sum + step.actionSeconds, 0)

  let clock = 0
  let at = 0
  let index = 0
  let shown = 0
  let until = 0
  let done = steps.length === 0
  let talking = false
  let cue = null
  let cueInfo = null
  let cueCount = 0
  let waits = 0
  let lastWait = 0
  let errors = []

  function snapshot() {
    return {
      plain,
      shown,
      spoken: spokenTotal,
      done,
      until,
      talking,
      cue,
      cueInfo: cueInfo ? { ...cueInfo } : null,
      cueCount,
      index,
      clock,
      waits,
      lastWait,
      errors: errors.slice(),
      actionCps,
      displayCps,
    }
  }

  /**
   * Advance to an absolute clock in seconds (monotonic: an earlier value is
   * ignored). Cue waits accumulate on the internal timeline, so a cue that
   * returns .7 s pushes every following character .7 s later.
   */
  function advance(seconds) {
    const next = Math.max(clock, Math.max(0, num(seconds, clock)))
    clock = next
    while (index < steps.length && at <= clock) {
      const step = steps[index]
      if (step.kind === 'cue') {
        const info = { spoken: step.spoken, tone: step.tone, index: step.end }
        let wait = 0
        if (typeof act === 'function') {
          try {
            wait = num(act(step.cue, info), 0)
          } catch (error) {
            errors.push({ cue: step.cue, message: String(error?.message || error) })
            wait = 0
          }
        }
        wait = Math.max(0, wait)
        cue = step.cue
        cueInfo = info
        cueCount += 1
        lastWait = wait
        waits += wait
        at += wait
        index += 1
        continue
      }
      shown = step.end
      if (clock < at + step.seconds) {
        until = at + step.seconds
        talking = step.talks
        return snapshot()
      }
      at += step.seconds
      index += 1
    }
    // A trailing cue wait still has to run out before the line is done
    // (Body.cs `Done` = clock >= at), even though every character is visible.
    until = at
    done = index >= steps.length && clock >= at
    talking = false
    return snapshot()
  }

  function reset() {
    clock = 0
    at = 0
    index = 0
    shown = 0
    until = 0
    done = steps.length === 0
    talking = false
    cue = null
    cueInfo = null
    cueCount = 0
    waits = 0
    lastWait = 0
    errors = []
    return snapshot()
  }

  return {
    get Plain() { return plain },
    get Spoken() { return spokenTotal },
    get Shown() { return shown },
    get Done() { return done },
    get Until() { return until },
    get Talking() { return talking },
    get Cue() { return cue },
    get CueInfo() { return cueInfo ? { ...cueInfo } : null },
    get CueCount() { return cueCount },
    get Cues() { return cues },
    get Clock() { return clock },
    get Waits() { return waits },
    get Steps() { return steps.map(step => ({ ...step })) },
    advance,
    reset,
    snapshot,
  }
}
