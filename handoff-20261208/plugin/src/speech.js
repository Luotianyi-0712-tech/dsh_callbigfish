/**
 * N4C · SpeechPlayer — a pseudo-clock timeline over a cue plan.
 *
 * The clock is whatever ticks it: the stage calls `tick(dtMs)` from rAF, the
 * tests call it with hand-written deltas. Three clocks are supported, in
 * priority order:
 *
 *  1. an audio clock (`setAudioClock({ now, durationMs })`) — a real TTS
 *     playhead. `elapsedMs` is mapped onto the text timeline so the reveal and
 *     the cues finish exactly when the audio does; a broken clock falls back to
 *     the frame delta instead of throwing;
 *  2. the pseudo clock — frame deltas at `cps`, plus punctuation breaths.
 *
 * `tick()` also maintains `snapshot.speakingLevel`, the per-frame mouth
 * envelope (character density + punctuation pauses, closed at a sentence end).
 * Audio RMS can drive it directly through `setLevel(level)`.
 *
 * Rules encoded here:
 *  - 12 chars/second by default (display clock; the body action clock is 9),
 *    plus punctuation breaths;
 *  - a cue fires the moment its window's first character is visible;
 *  - two cues never fire closer than `minCueGapMs` — the later one is deferred,
 *    not dropped, and a newer cue replaces a still-pending older one so
 *    gestures never queue up behind each other;
 *  - `skip()` shows everything immediately, then lets the remaining cues run
 *    out on a fast clock (60 ms apart) instead of snapping the face to the end;
 *  - `cancel()` stops the clock dead; `interrupt()` additionally closes the
 *    mouth at once (a user barge-in must be silent well inside 200 ms);
 *  - `setLevel()` (0..1) replaces the computed envelope until released with
 *    `setLevel(null)`.
 */

import { planFromRules, normalizePlan, cuesOf, MIN_CUE_GAP_MS } from '../shared/plan.js'

const PAUSE_RULES = [
  [/[。！？!?]/, 240],
  [/[…—]/, 260],
  [/[，,、；;：:]/, 130],
  [/\n/, 200],
]

/** Characters that close the mouth: a sentence has ended. */
const TERMINAL_CHARS = /[。！？!?…—]/
/**
 * Display speed. The action clock lives in `motion/v3/line.js` at 9 chars/s;
 * the bubble is deliberately faster (12) so long replies do not drag while the
 * body still performs at the slower, more readable pace (METHOD §5.3).
 */
export const DISPLAY_CPS = 12

export const SPEAKING_MIN = 0.2
export const SPEAKING_MAX = 0.9
/** How long an audio RMS level stays authoritative without being refreshed. */
export const LEVEL_HOLD_MS = 300

const clamp01 = value => Math.min(1, Math.max(0, value))

export function pauseForChar(char) {
  for (const [rule, ms] of PAUSE_RULES) if (rule.test(char)) return ms
  return 0
}

/**
 * Per-character reveal times. `appearAt[i]` is the ms at which character i
 * becomes visible; the array is length text.length + 1 with the sentinel at the
 * end holding the total duration.
 */
export function buildTimeline(text, cps = DISPLAY_CPS) {
  const base = 1000 / Math.max(1, cps)
  const appearAt = new Array(text.length + 1)
  // `i * base + pause` rather than `t += ...`: the running sum drifts by 1 ulp
  // per character (12 cps gives 1000.0000000000001 ms after one second, which
  // made the 12th character one tick late), while the product stays on the
  // intended boundary.
  let pause = 0
  for (let i = 0; i < text.length; i++) {
    appearAt[i] = i * base + pause
    pause += pauseForChar(text[i])
  }
  appearAt[text.length] = text.length * base + pause
  return { appearAt, totalMs: appearAt[text.length] }
}

/** Number of characters revealed at `ms`, given a timeline. */
export function revealedAt(appearAt, ms) {
  let lo = 0
  let hi = appearAt.length - 1
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1
    if (appearAt[mid] <= ms) lo = mid
    else hi = mid - 1
  }
  return lo
}

/**
 * Mouth envelope for one instant. Pure and deterministic so it can be replayed
 * for a screenshot; the player only feeds it its current state.
 *
 * While characters are being spoken the level stays inside
 * [SPEAKING_MIN, SPEAKING_MAX] and oscillates with a ~4.4 Hz mouth cycle.
 * The cycle is gated by character density (faster text -> wider mouth) and
 * decayed by the gap since the last character (commas/nl). A terminal
 * punctuation mark closes the mouth to exactly 0 within ~90 ms, and a finished,
 * cancelled or interrupted player is always silent.
 */
export function speakingEnvelope({
  text = '',
  appearAt = null,
  charIndex = 0,
  elapsedMs = 0,
  started = false,
  done = false,
  cancelled = false,
  interrupted = false,
  externalLevel = null,
} = {}) {
  if (externalLevel !== null && Number.isFinite(externalLevel)) return clamp01(externalLevel)
  if (!started || done || cancelled || interrupted) return 0
  if (typeof text !== 'string' || text.length === 0) return 0
  if (!Array.isArray(appearAt) || appearAt.length < text.length + 1) return 0
  const n = Math.max(0, Math.min(text.length, Math.floor(charIndex)))
  if (n <= 0) return 0

  const at = Number.isFinite(elapsedMs) ? Math.max(0, elapsedMs) : 0
  const lastChar = text[n - 1]
  // The player's reveal clock counts characters whose `appearAt` has passed, so
  // the character at index n-1 became visible at appearAt[n] (the sentinel when
  // it is the last one).
  const lastAt = Number.isFinite(appearAt[Math.min(n, appearAt.length - 1)])
    ? appearAt[Math.min(n, appearAt.length - 1)]
    : 0
  const since = Math.max(0, at - lastAt)

  // Sentence end: close fast and stay closed until the next character starts.
  if (TERMINAL_CHARS.test(lastChar)) {
    const closeMs = 30
    if (since >= closeMs) return 0
    const wave = 0.5 + 0.5 * Math.sin((at / 1000) * Math.PI * 2 * 4.2 + (n % 4) * 0.7)
    return clamp01((SPEAKING_MIN + (SPEAKING_MAX - SPEAKING_MIN) * wave) * (1 - since / closeMs))
  }

  // Softer pauses (comma, newline, ordinary inter-character gaps) lower the
  // amplitude but never close the mouth completely.
  const wave = 0.5 + 0.5 * Math.sin((at / 1000) * Math.PI * 2 * 4.4 + (n % 5) * 0.9)
  const recent = n - revealedAt(appearAt, at - 180)
  const density = clamp01(recent / 3)
  const quiet = Math.max(0, since - 60)
  const decay = Math.min(1, Math.max(0.35, 1 - quiet / 220))
  const base = SPEAKING_MIN + (SPEAKING_MAX - SPEAKING_MIN) * wave
  const level = SPEAKING_MIN + (base - SPEAKING_MIN) * (0.55 + 0.45 * density) * decay
  return clamp01(Math.min(SPEAKING_MAX, Math.max(SPEAKING_MIN, level)))
}

export class SpeechPlayer {
  constructor({ text = '', plan = null, cps = DISPLAY_CPS, minCueGapMs = MIN_CUE_GAP_MS, onUpdate, onCue, onDone, onInterrupt } = {}) {
    this.onUpdate = typeof onUpdate === 'function' ? onUpdate : null
    this.onCue = typeof onCue === 'function' ? onCue : null
    this.onDone = typeof onDone === 'function' ? onDone : null
    this.onInterrupt = typeof onInterrupt === 'function' ? onInterrupt : null
    this.cps = cps
    this.minCueGapMs = minCueGapMs
    this.cancelled = false
    this.started = false
    this.done = false
    this.interrupted = false
    this.interruptReason = ''
    this.elapsedMs = 0
    this.charIndex = 0
    this.cue = null
    this.pendingCue = null
    this.lastCueAt = -Infinity
    this.segmentIndex = -1
    this.fastQueue = null
    this.fastNextAt = 0
    this.text = ''
    this.plan = null
    this.timeline = null
    this.speakingLevel = 0
    this.externalLevel = null
    this.externalLevelAt = -Infinity
    this.audioClock = null
    this.lastAudioMs = null
    this.audioError = null
    this.setText(text, plan)
  }

  setText(text, plan = null) {
    this.text = typeof text === 'string' ? text : ''
    this.timeline = buildTimeline(this.text, this.cps)
    this.elapsedMs = 0
    this.charIndex = 0
    this.done = false
    this.cancelled = false
    this.interrupted = false
    this.interruptReason = ''
    this.started = false
    this.cue = null
    this.pendingCue = null
    this.lastCueAt = -Infinity
    this.segmentIndex = -1
    this.fastQueue = null
    this.plan = null
    this.segments = []
    this.segmentIndex = -1
    this.speakingLevel = 0
    this.externalLevel = null
    this.externalLevelAt = -Infinity
    this.audioError = null
    this.lastAudioMs = null
    this.setPlan(plan || planFromRules(this.text, { cps: this.cps, minCueGapMs: this.minCueGapMs }))
    return this.snapshot
  }

  setPlan(plan) {
    const next = plan ? normalizePlan(plan, this.text, { cps: this.cps, minCueGapMs: this.minCueGapMs }) : null
    // A bad plan is ignored, never destructive: keep performing the old one so
    // a broken LLM director cannot blank the character mid-sentence.
    if (!next) return false
    this.plan = next
    this.segments = cuesOf(next)
    // Everything strictly behind the reveal point counts as already performed:
    // a mid-turn plan swap (the LLM director, or a growth re-plan) must never
    // replay a gesture the viewer has already seen.
    this.segmentIndex = -1
    while (this.segmentIndex + 1 < this.segments.length && this.segments[this.segmentIndex + 1].startChar < this.charIndex) {
      this.segmentIndex += 1
    }
    return true
  }

  /**
   * Feed text that is still growing (the live-chunk stream).
   *
   * If the new text starts with the old one, this is the same reply getting
   * longer: keep the reveal position, the clock, the face and the fired cues,
   * and only rebuild the timeline plus the plan. Anything else (a settled
   * message that rewrote the text, or a brand new reply) falls back to setText.
   */
  updateText(text, plan = null) {
    if (typeof text !== 'string' || text.length === 0) return this.snapshot
    if (!text.startsWith(this.text)) return this.setText(text, plan)
    if (text === this.text) {
      if (plan) this.setPlan(plan)
      return this.snapshot
    }
    this.text = text
    this.timeline = buildTimeline(text, this.cps)
    // More text arrived after the reply looked finished: resume revealing
    // instead of freezing a done player on an outdated string.
    if (this.done && text.length > this.charIndex) this.done = false
    const nextPlan = plan || planFromRules(text, { cps: this.cps, minCueGapMs: this.minCueGapMs })
    this.setPlan(nextPlan)
    this.emitUpdate()
    return this.snapshot
  }

  get snapshot() {
    return {
      visibleText: this.text.slice(0, this.charIndex),
      charIndex: this.charIndex,
      done: this.done,
      cue: this.cue,
      segmentIndex: this.segmentIndex,
      cancelled: this.cancelled,
      interrupted: this.interrupted,
      speakingLevel: this.speakingLevel,
      elapsedMs: this.elapsedMs,
      audioMs: this.lastAudioMs,
      audioDurationMs: this.audioClock?.durationMs ?? null,
      audioError: this.audioError,
    }
  }

  emitUpdate() {
    this.onUpdate?.(this.snapshot)
  }

  /**
   * An audio RMS value is only authoritative while it keeps arriving. If the
   * client stops calling setLevel (audio ended, element paused by the OS), the
   * last value must not freeze the mouth open forever.
   */
  expireExternalLevel() {
    if (this.externalLevel === null) return false
    if (this.elapsedMs - this.externalLevelAt <= LEVEL_HOLD_MS) return false
    this.externalLevel = null
    this.externalLevelAt = -Infinity
    return true
  }

  /** Current mouth envelope from the text state, ignoring any audio override. */
  computeSpeakingLevel() {
    this.expireExternalLevel()
    const level = speakingEnvelope({
      text: this.text,
      appearAt: this.timeline?.appearAt,
      charIndex: this.charIndex,
      elapsedMs: this.elapsedMs,
      started: this.started,
      done: this.done,
      cancelled: this.cancelled,
      interrupted: this.interrupted,
      externalLevel: this.externalLevel,
    })
    this.speakingLevel = level
    return level
  }

  /**
   * Drive the mouth from an audio RMS value (0..1). `null`/undefined releases
   * the override and lets the computed envelope take over again. Invalid values
   * are ignored; an interrupted player stays silent.
   */
  setLevel(level) {
    if (level === null || level === undefined) {
      this.externalLevel = null
      this.externalLevelAt = -Infinity
      return this.snapshot
    }
    const value = Number(level)
    if (!Number.isFinite(value)) return this.snapshot
    if (this.cancelled || this.interrupted) {
      this.externalLevel = 0
      this.externalLevelAt = this.elapsedMs
      this.speakingLevel = 0
      return this.snapshot
    }
    this.externalLevel = clamp01(value)
    this.externalLevelAt = this.elapsedMs
    this.speakingLevel = this.externalLevel
    return this.snapshot
  }

  /**
   * Switch to a real audio playhead.
   *
   * `now()` must return the audio element's playhead in milliseconds.
   * `durationMs` is the audio length; when present, the playhead is mapped
   * proportionally onto the text timeline so the last character and the last
   * cue land exactly at the end of the audio. Without `durationMs` the playhead
   * is used as timeline time directly. `setAudioClock(null)` returns to the
   * pseudo clock.
   */
  setAudioClock(clock = null) {
    if (!clock) {
      this.audioClock = null
      this.lastAudioMs = null
      this.audioError = null
      return this.snapshot
    }
    if (typeof clock !== 'object' || typeof clock.now !== 'function') {
      this.audioClock = null
      this.audioError = 'invalid-clock'
      return this.snapshot
    }
    const duration = Number(clock.durationMs)
    this.audioClock = {
      now: clock.now,
      durationMs: Number.isFinite(duration) && duration > 0 ? duration : null,
    }
    this.audioError = null
    return this.snapshot
  }

  /**
   * Read the audio clock once per tick. Returns null when there is no usable
   * clock this frame; a throwing or NaN clock is recorded and falls back to the
   * pseudo clock instead of breaking the turn.
   */
  readAudioClock() {
    if (!this.audioClock) return null
    let audioMs
    try {
      audioMs = Number(this.audioClock.now())
    } catch {
      this.audioError = 'clock-threw'
      return null
    }
    if (!Number.isFinite(audioMs) || audioMs < 0) {
      this.audioError = 'clock-invalid'
      return null
    }
    this.audioError = null
    this.lastAudioMs = audioMs
    const durationMs = this.audioClock.durationMs
    const total = this.timeline?.totalMs || 0
    const target = durationMs && total > 0
      ? Math.min(audioMs, durationMs) / durationMs * total
      : audioMs
    return {
      audioMs,
      durationMs,
      target: Math.max(0, Math.min(target, total)),
      ended: !!durationMs && audioMs >= durationMs - 1,
    }
  }

  fire(segment, now) {
    this.cue = segment
    this.lastCueAt = now
    this.onCue?.(segment, this.snapshot)
  }

  start() {
    if (this.cancelled || this.done) return this.snapshot
    this.started = true
    this.computeSpeakingLevel()
    this.emitUpdate()
    this.flushCue(0)
    return this.snapshot
  }

  /** Fire any cue whose window has been reached, honouring the interval floor. */
  flushCue(now) {
    if (this.pendingCue && now - this.lastCueAt >= this.minCueGapMs) {
      const cue = this.pendingCue
      this.pendingCue = null
      this.fire(cue, now)
    }
    while (this.segmentIndex + 1 < this.segments.length) {
      const next = this.segments[this.segmentIndex + 1]
      if (this.charIndex <= next.startChar) break
      this.segmentIndex += 1
      if (now - this.lastCueAt < this.minCueGapMs) {
        // Too soon: keep only the newest one, so gestures do not stack up.
        this.pendingCue = next
        continue
      }
      this.fire(next, now)
    }
  }

  tick(dtMs = 0) {
    if (this.cancelled || this.done) {
      // Keep a live audio override while the client keeps refreshing it, but
      // close the mouth once the RMS stream stops.
      if (this.externalLevel !== null) this.computeSpeakingLevel()
      return this.snapshot
    }
    const dt = Number.isFinite(dtMs) ? Math.max(0, dtMs) : 0

    if (this.fastQueue) {
      // skip() mode: run the remaining cues at 60 ms apart, then finish.
      this.fastNextAt -= dt
      while (this.fastQueue.length && this.fastNextAt <= 0) {
        const cue = this.fastQueue.shift()
        this.segmentIndex = cue.index
        this.fire(cue, this.elapsedMs)
        this.fastNextAt += 60
      }
      this.elapsedMs += dt
      if (!this.fastQueue.length) {
        this.done = true
        this.computeSpeakingLevel()
        this.onDone?.(this.snapshot)
      }
      this.computeSpeakingLevel()
      this.emitUpdate()
      return this.snapshot
    }

    const clock = this.readAudioClock()
    if (clock) {
      // Audio mode: the playhead is authoritative and never moves backwards.
      this.elapsedMs = Math.max(this.elapsedMs, clock.target)
    } else {
      this.elapsedMs += dt
    }
    let next = revealedAt(this.timeline.appearAt, this.elapsedMs)
    if (clock?.ended && next < this.text.length) next = this.text.length
    if (next !== this.charIndex) {
      this.charIndex = next
      this.flushCue(this.elapsedMs)
      this.computeSpeakingLevel()
      this.emitUpdate()
    } else {
      this.flushCue(this.elapsedMs)
    }
    if (this.text.length > 0 && this.charIndex >= this.text.length && !this.done) {
      // A deferred cue may still be waiting out the interval floor. Hold the
      // turn open until it lands: a beat arriving just after the last character
      // is still a beat, and dropping it would silently lose a gesture.
      const blocked = this.pendingCue && this.elapsedMs - this.lastCueAt < this.minCueGapMs
      if (!blocked) {
        this.done = true
        this.computeSpeakingLevel()
        this.emitUpdate()
        this.onDone?.(this.snapshot)
      }
    }
    this.computeSpeakingLevel()
    return this.snapshot
  }

  /** Show the whole reply now, then let the rest of the beats run fast. */
  skip() {
    if (this.cancelled || this.done) return this.snapshot
    const from = this.charIndex
    this.charIndex = this.text.length
    this.cancelled = false
    // Cues at or behind the reveal point are already spent: compare by
    // startChar, not object identity, because every re-plan rebuilds segments.
    const remaining = this.segments.filter(segment => segment.startChar >= from)
    this.fastQueue = remaining
    this.fastNextAt = remaining.length ? 60 : 0
    this.pendingCue = null
    this.started = true
    this.computeSpeakingLevel()
    this.emitUpdate()
    if (!remaining.length) {
      this.done = true
      this.computeSpeakingLevel()
      this.onDone?.(this.snapshot)
    }
    return this.snapshot
  }

  /** Stop the clock: no more updates, no done callback. */
  cancel() {
    this.cancelled = true
    this.done = true
    this.fastQueue = null
    this.pendingCue = null
    this.audioClock = null
    this.externalLevel = 0
    this.externalLevelAt = this.elapsedMs
    this.speakingLevel = 0
    this.emitUpdate()
    return this.snapshot
  }

  /**
   * Barge-in. Everything stops in the same call: no more reveal, no cues, no
   * audio clock, and the mouth is closed immediately (0 ms, far inside the
   * 200 ms acceptance window). Returns the snapshot so the caller can measure.
   */
  interrupt(reason = 'user') {
    if (this.interrupted) return this.snapshot
    this.interrupted = true
    this.interruptReason = typeof reason === 'string' ? reason : 'user'
    this.cancelled = true
    this.done = true
    this.fastQueue = null
    this.pendingCue = null
    this.audioClock = null
    this.externalLevel = 0
    this.externalLevelAt = this.elapsedMs
    this.speakingLevel = 0
    this.emitUpdate()
    this.onInterrupt?.(this.snapshot, this.interruptReason)
    return this.snapshot
  }

  /** Swap the plan of the *current* text without restarting the reveal. */
  replacePlan(plan) {
    return this.setPlan(plan)
  }
}

export { planFromRules, normalizePlan }
