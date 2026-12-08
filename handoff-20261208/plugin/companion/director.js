/**
 * Companion director for shared watching / playing (M3-4).
 *
 * Eight states: quiet | smile | tease | empathize | predict | ask | pause | end
 * Inputs: onEvent({type:'subtitle'|'scene'|'pause'|'resume'|'end'|'game', payload, now})
 * Output: tick(nowMs) -> [{kind:'speak'|'cue'|'silent', text?, cue?, reason, ...}]
 *
 * Behaviour contract:
 *  - speaking budget 0.4–0.8 lines/minute (default 0.6, clamped),
 *  - attention-demanding interruptions (ask/predict) <= 2 per hour,
 *  - four hard mutes: key line, emotional peak (intensity > 0.8), user pause,
 *    spoiler (payload.future=true). Future text is never queued or rendered.
 *  - the same spoken state is never repeated back-to-back,
 *  - `busyUntil` is exported so idle chatter can stay silent while the
 *    companion is speaking / about to speak / deliberately muted.
 *
 * The director is deterministic and Node-safe; it does not call an LLM. Host
 * integration can feed its actions into the stage and optionally use
 * buildMemoryBrief() for richer wording.
 */
import { pickCue, entropyOf } from './emotion.js'

export const COMPANION_STATES = ['quiet', 'smile', 'tease', 'empathize', 'predict', 'ask', 'pause', 'end']
export const INTERRUPT_STATES = ['ask', 'predict']
export const MUTE_REASONS = ['key-line', 'emotional-peak', 'user-paused', 'spoiler']

export const BUDGET_MIN_PER_MINUTE = 0.4
export const BUDGET_MAX_PER_MINUTE = 0.8
export const DEFAULT_BUDGET_PER_MINUTE = 0.6
export const DEFAULT_MAX_INTERRUPTS_PER_HOUR = 2
export const DEFAULT_PROACTIVE_GAP_MS = 125000
export const DEFAULT_KEYLINE_HOLD_MS = 1500
export const DEFAULT_PEAK_HOLD_MS = 12000
export const DEFAULT_SPOILER_HOLD_MS = 1200

const STATE_LINES = {
  smile: [
    { emotion: 'happy', intensity: 0.4, text: '噗，这段有点可爱。' },
    { emotion: 'smug', intensity: 0.4, text: '唔，我笑了。' },
    { emotion: 'happy', intensity: 0.6, text: '这画面挺讨喜的嘛。' },
  ],
  tease: [
    { emotion: 'smug', intensity: 0.6, text: '这角色也太憨了吧。' },
    { emotion: 'happy', intensity: 0.6, text: '哼，这操作我上我也行。' },
    { emotion: 'smug', intensity: 0.8, text: '主人，你看他慌的。' },
  ],
  empathize: [
    { emotion: 'sad', intensity: 0.4, text: '这一段……有点揪心呢。' },
    { emotion: 'love', intensity: 0.4, text: '我陪主人一起看。' },
    { emotion: 'sad', intensity: 0.6, text: '别难过嘛，我在呢。' },
  ],
  predict: [
    { emotion: 'excited', intensity: 0.6, text: '我猜他下一步要回头。' },
    { emotion: 'confused', intensity: 0.4, text: '总觉得马上要出事了。' },
    { emotion: 'smug', intensity: 0.6, text: '赌一块白饭，他藏在门后。' },
  ],
  ask: [
    { emotion: 'confused', intensity: 0.4, text: '主人，这段你看懂了吗？' },
    { emotion: 'neutral', intensity: 0.2, text: '要不要倒回去一点点？' },
    { emotion: 'surprised', intensity: 0.4, text: '主人以前看过这部吗？' },
  ],
  end: [
    { emotion: 'happy', intensity: 0.4, text: '看完啦，主人想聊两句吗？' },
    { emotion: 'sad', intensity: 0.4, text: '结束了呢……我还在。' },
    { emotion: 'love', intensity: 0.6, text: '片尾了，主人别急着走嘛。' },
  ],
}

const TONE_STATES = {
  funny: ['tease', 'smile'],
  comedy: ['tease', 'smile'],
  joy: ['smile', 'tease'],
  happy: ['smile', 'tease'],
  sad: ['empathize', 'smile'],
  tense: ['empathize', 'smile'],
  drama: ['empathize', 'smile'],
  emotional: ['empathize', 'smile'],
  romance: ['smile', 'empathize'],
  action: ['predict', 'tease'],
  hype: ['predict', 'tease'],
  horror: ['empathize', 'predict'],
  calm: ['smile', 'ask'],
  neutral: ['smile', 'ask'],
}
const GAME_TONE_STATES = {
  death: ['empathize', 'smile'],
  defeat: ['empathize', 'smile'],
  lose: ['empathize', 'smile'],
  win: ['tease', 'smile'],
  victory: ['tease', 'smile'],
  kill: ['tease', 'smile'],
  task: ['smile', 'predict'],
  quest: ['smile', 'predict'],
  calm: ['smile', 'ask'],
}
const ALTERNATES = {
  smile: ['tease', 'ask', 'empathize'],
  tease: ['smile', 'empathize', 'predict'],
  empathize: ['smile', 'tease', 'ask'],
  predict: ['ask', 'smile', 'tease'],
  ask: ['smile', 'tease', 'empathize'],
  end: [],
}
const PROACTIVE_ORDER = ['smile', 'tease', 'empathize', 'ask']

function toMs(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value.trim()) {
    const ms = Date.parse(value)
    if (Number.isFinite(ms)) return ms
  }
  return null
}

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value))
}

export function estimateSpeechMs(text) {
  const length = String(text || '').length
  return clamp(1200 + length * 220, 1800, 12000)
}

function clone(value) {
  return structuredClone(value)
}

export class CompanionDirector {
  constructor(options = {}) {
    this.memory = options.memory || null
    this.clock = typeof options.now === 'number' ? () => options.now
      : typeof options.now === 'function' ? options.now
        : typeof options.clock === 'function' ? options.clock
          : () => Date.now()
    this.budgetPerMinute = clamp(
      Number.isFinite(Number(options.budgetPerMinute)) ? Number(options.budgetPerMinute) : DEFAULT_BUDGET_PER_MINUTE,
      BUDGET_MIN_PER_MINUTE,
      BUDGET_MAX_PER_MINUTE,
    )
    this.minGapMs = Number.isFinite(Number(options.minGapMs)) ? Number(options.minGapMs) : 60000 / this.budgetPerMinute
    this.maxInterruptsPerHour = Number.isFinite(Number(options.maxInterruptsPerHour))
      ? Math.max(0, Math.round(Number(options.maxInterruptsPerHour)))
      : DEFAULT_MAX_INTERRUPTS_PER_HOUR
    this.proactiveGapMs = Number.isFinite(Number(options.proactiveGapMs))
      ? Math.max(this.minGapMs, Number(options.proactiveGapMs))
      : Math.max(this.minGapMs, DEFAULT_PROACTIVE_GAP_MS)
    this.keyLineHoldMs = Number.isFinite(Number(options.keyLineHoldMs)) ? Number(options.keyLineHoldMs) : DEFAULT_KEYLINE_HOLD_MS
    this.peakHoldMs = Number.isFinite(Number(options.peakHoldMs)) ? Number(options.peakHoldMs) : DEFAULT_PEAK_HOLD_MS
    this.spoilerHoldMs = Number.isFinite(Number(options.spoilerHoldMs)) ? Number(options.spoilerHoldMs) : DEFAULT_SPOILER_HOLD_MS
    this.reset(options.startedAt)
  }

  reset(startedAt) {
    const start = toMs(startedAt) ?? this.clock()
    this.startedAt = start
    this.lastNow = start
    this.state = 'quiet'
    this.paused = false
    this.pauseStartedAt = null
    this.ended = false
    this.endPending = false
    this.endAt = null
    this.pending = null
    this.lastSpokenState = null
    this.lastLine = null
    this.lastSpokeAt = -Infinity
    this.lineTimes = []
    this.interruptTimes = []
    this._busyUntil = 0
    this.muteUntil = { 'key-line': 0, 'emotional-peak': 0, 'user-paused': 0, spoiler: 0 }
    this.muteCounts = { 'key-line': 0, 'emotional-peak': 0, 'user-paused': 0, spoiler: 0 }
    this.blockedTicks = { 'key-line': 0, 'emotional-peak': 0, 'user-paused': 0, spoiler: 0 }
    this.muteEvents = []
    this.spoilerBlocked = 0
    this.events = 0
    this.ignoredEvents = 0
    this.stateCounts = {}
    this.emotionHistory = []
    this.lastEventAt = null
    this.lastTickAt = null
    this.tickCount = 0
    this.speakCount = 0
    this.controllerLog = []
  }

  now(input) {
    const value = toMs(input) ?? this.clock()
    return Number.isFinite(value) ? value : Date.now()
  }

  mood() {
    try {
      const value = this.memory?.mood?.()
      if (value && Number.isFinite(Number(value.valence))) return value
    } catch {}
    return null
  }

  /* ------------------------------------------------------------------ */
  /* events                                                             */
  /* ------------------------------------------------------------------ */

  onEvent(event = {}) {
    const at = this.now(event?.now)
    this.lastNow = Math.max(this.lastNow, at)
    this.lastEventAt = at
    this.events++
    const type = String(event?.type || '')
    const payload = event?.payload && typeof event.payload === 'object' ? event.payload : {}
    if (['subtitle', 'scene', 'game'].includes(type)) {
      const future = payload.future === true || payload.future === 'true' || payload.spoiler === true
      const keyLine = payload.keyLine === true || (typeof payload.keyLine === 'string' && payload.keyLine.length > 0)
      const intensity = Number(payload.intensity)
      if (future) {
        // Never keep future text in the queue or in logs.
        this.spoilerBlocked++
        this._mute('spoiler', at, this._eventEnd(payload, at) + this.spoilerHoldMs)
        this.state = 'quiet'
      } else if (keyLine) {
        this._mute('key-line', at, this._eventEnd(payload, at) + this.keyLineHoldMs)
        this.state = 'quiet'
      } else if (Number.isFinite(intensity) && intensity > 0.8) {
        this._mute('emotional-peak', at, this._eventEnd(payload, at) + this.peakHoldMs)
        this.state = 'quiet'
      } else {
        this._queueFromPayload(payload, at, type)
      }
    } else if (type === 'pause') {
      if (!this.paused) {
        this.paused = true
        this.pauseStartedAt = at
        this.pending = null
        this.state = 'pause'
        this.muteCounts['user-paused']++
        this.muteEvents.push({ kind: 'user-paused', at, until: null })
      }
    } else if (type === 'resume') {
      if (this.paused) {
        this.paused = false
        this.pauseStartedAt = null
        this.state = 'quiet'
      } else {
        this.ignoredEvents++
      }
    } else if (type === 'end') {
      if (!this.ended) {
        this.ended = true
        this.endPending = true
        this.endAt = at
        this.pending = null
        this.state = 'end'
      }
    } else {
      this.ignoredEvents++
    }
    this._trim(at)
    return this.snapshot(at)
  }

  _eventEnd(payload, at) {
    const end = toMs(payload.endMs ?? payload.endAt)
    if (end != null && end >= at) return end
    const duration = Number(payload.durationMs)
    if (Number.isFinite(duration) && duration > 0) return at + duration
    return at + 2500
  }

  _mute(kind, at, until) {
    if (!MUTE_REASONS.includes(kind)) return
    this.muteCounts[kind]++
    this.muteUntil[kind] = Math.max(this.muteUntil[kind] || 0, until || at)
    this.muteEvents.push({ kind, at, until: until || at })
    if (this.muteEvents.length > 200) this.muteEvents = this.muteEvents.slice(-200)
  }

  _statesFor(payload, kind) {
    if (typeof payload.state === 'string' && COMPANION_STATES.includes(payload.state) && !['quiet', 'pause', 'end'].includes(payload.state)) {
      return [payload.state, ...(ALTERNATES[payload.state] || [])]
    }
    const tone = String(payload.tone || payload.mood || '').toLowerCase()
    const table = kind === 'game' ? GAME_TONE_STATES : TONE_STATES
    const mapped = table[tone] || (kind === 'scene' ? ['ask', 'smile', 'predict'] : ['smile', 'tease', 'empathize', 'ask'])
    const out = []
    for (const state of mapped) {
      if (!out.includes(state) && !['quiet', 'pause', 'end'].includes(state)) out.push(state)
      for (const alternate of ALTERNATES[state] || []) if (!out.includes(alternate)) out.push(alternate)
    }
    return out
  }

  _chooseState(payload, kind, at) {
    const pool = this._statesFor(payload, kind)
    const notLast = pool.find(state => state !== this.lastSpokenState) || pool[0] || 'smile'
    // Keep interruptions under the hourly cap; prefer an ambient reaction instead.
    if (INTERRUPT_STATES.includes(notLast) && this._interruptsInHour(at).length >= this.maxInterruptsPerHour) {
      const ambient = pool.find(state => !INTERRUPT_STATES.includes(state) && state !== this.lastSpokenState)
      if (ambient) return ambient
    }
    return notLast
  }

  _queueFromPayload(payload, at, type) {
    if (this.paused || this.ended) return
    const state = this._chooseState(payload, type, at)
    if (!state || state === 'quiet') return
    const hasEnd = toMs(payload.endMs ?? payload.endAt) != null
    const speakAt = hasEnd ? Math.max(at + 500, this._eventEnd(payload, at) + 400) : at + (type === 'scene' ? 1500 : 1200)
    const candidate = {
      state,
      speakAt,
      expiresAt: speakAt + 8000,
      source: type,
      tone: payload.tone || null,
      intensity: Number(payload.intensity) || null,
      queuedAt: at,
    }
    // Newest context wins: a stale cue that is blocked by the budget must not
    // keep swallowing newer, better-timed reactions.
    this.pending = candidate
    this.state = state
  }

  _maybeProactive(at) {
    if (this.paused || this.ended || this.pending) return
    if (this._activeMute(at)) return
    const idleFor = this.lastSpokeAt === -Infinity ? at - this.startedAt : at - this.lastSpokeAt
    if (idleFor < this.proactiveGapMs) return
    const interrupts = this._interruptsInHour(at).length
    let state = PROACTIVE_ORDER.find(candidate => {
      if (candidate === this.lastSpokenState) return false
      if (INTERRUPT_STATES.includes(candidate) && interrupts >= this.maxInterruptsPerHour) return false
      return true
    })
    if (!state) state = PROACTIVE_ORDER.find(candidate => candidate !== this.lastSpokenState) || 'smile'
    this.pending = { state, speakAt: at + 2000, expiresAt: at + 14000, source: 'proactive', queuedAt: at }
    this.state = state
  }

  _activeMute(at) {
    if (this.paused) return 'user-paused'
    if (at < (this.muteUntil.spoiler || 0)) return 'spoiler'
    if (at < (this.muteUntil['key-line'] || 0)) return 'key-line'
    if (at < (this.muteUntil['emotional-peak'] || 0)) return 'emotional-peak'
    return null
  }

  _countBlock(reason) {
    if (reason in this.blockedTicks) this.blockedTicks[reason]++
  }

  _interruptsInHour(at) {
    return this.interruptTimes.filter(time => at - time < 3600000 && time <= at)
  }

  _linesInHour(at) {
    return this.lineTimes.filter(time => at - time < 3600000 && time <= at)
  }

  _linesInMinute(at) {
    return this.lineTimes.filter(time => at - time < 60000 && time <= at)
  }

  _trim(at) {
    this.lineTimes = this.lineTimes.filter(time => at - time < 3600000)
    this.interruptTimes = this.interruptTimes.filter(time => at - time < 3600000)
  }

  /* ------------------------------------------------------------------ */
  /* tick / emit                                                        */
  /* ------------------------------------------------------------------ */

  tick(nowMs) {
    const at = this.now(nowMs)
    this.lastNow = Math.max(this.lastNow, at)
    this.lastTickAt = at
    this.tickCount++
    this._trim(at)

    if (this.paused) {
      this._countBlock('user-paused')
      this.state = 'pause'
      return [this._silent(at, 'user-paused')]
    }
    if (this.ended) {
      if (!this.endPending) {
        this.state = 'end'
        return [this._silent(at, 'ended')]
      }
      const mute = this._activeMute(at)
      if (mute) {
        this._countBlock(mute)
        return [this._silent(at, mute)]
      }
      return [this._emit(at, 'end', 'end')]
    }
    const mute = this._activeMute(at)
    if (mute) {
      this._countBlock(mute)
      this.state = mute === 'user-paused' ? 'pause' : 'quiet'
      return [this._silent(at, mute)]
    }

    this._maybeProactive(at)
    if (!this.pending) {
      this.state = 'quiet'
      return [this._silent(at, 'no-window')]
    }
    if (at < this.pending.speakAt) {
      return [this._silent(at, 'reaction-window', this.pending.speakAt)]
    }
    if (at > this.pending.expiresAt) {
      this.pending = null
      this.state = 'quiet'
      return [this._silent(at, 'window-missed')]
    }
    if (this.lastSpokeAt !== -Infinity && at - this.lastSpokeAt < this.minGapMs) {
      return [this._silent(at, 'budget-gap', this.lastSpokeAt + this.minGapMs)]
    }
    if (this.pending.state === this.lastSpokenState) {
      const alternate = (ALTERNATES[this.pending.state] || []).find(state => state !== this.lastSpokenState)
      if (alternate) this.pending.state = alternate
      else {
        this.pending = null
        this.state = 'quiet'
        return [this._silent(at, 'same-state')]
      }
    }
    if (INTERRUPT_STATES.includes(this.pending.state) && this._interruptsInHour(at).length >= this.maxInterruptsPerHour) {
      const ambient = (ALTERNATES[this.pending.state] || []).find(state => !INTERRUPT_STATES.includes(state))
      if (ambient) this.pending.state = ambient
      else {
        this.pending = null
        this.state = 'quiet'
        return [this._silent(at, 'interrupt-budget')]
      }
    }
    return [this._emit(at, this.pending.state, this.pending.source)]
  }

  _emit(at, state, reason) {
    const candidates = (STATE_LINES[state] || STATE_LINES.smile).map(line => ({ ...line }))
    const picked = pickCue(candidates, this.emotionHistory, this.mood())
    const text = picked.text || '……'
    const cue = {
      ...(picked.cue || {}),
      emotion: picked.emotion || 'neutral',
      intensity: picked.intensity ?? 0.4,
      look: 'screen',
      motion: 'none',
      outfit: 'keep',
    }
    this.emotionHistory = picked.history.slice(-48)
    this.lastSpokenState = state
    this.state = state
    this.lastLine = text
    this.lastSpokeAt = at
    this.lineTimes.push(at)
    this.speakCount++
    this.stateCounts[state] = (this.stateCounts[state] || 0) + 1
    if (INTERRUPT_STATES.includes(state)) this.interruptTimes.push(at)
    this._busyUntil = at + estimateSpeechMs(text)
    this.pending = null
    if (state === 'end') this.endPending = false
    return {
      kind: 'speak',
      state,
      text,
      cue,
      reason,
      at,
      intensityTier: picked.intensity,
      entropy: picked.entropy,
      entropyOk: picked.entropyOk,
      runLength: picked.runLength,
      busyUntil: this.busyUntil,
    }
  }

  _silent(at, reason, retryAt) {
    return {
      kind: 'silent',
      state: this.state,
      reason,
      at,
      ...(retryAt != null ? { retryAt } : {}),
      ...(this.pending ? { pending: this.pending.state, pendingAt: this.pending.speakAt } : {}),
    }
  }

  /* ------------------------------------------------------------------ */
  /* snapshot / busy                                                    */
  /* ------------------------------------------------------------------ */

  get busyUntil() {
    const at = Math.max(this.lastNow || 0, this.clock())
    let until = this._busyUntil || 0
    if (this.paused || this.ended) until = Math.max(until, at + 3600000)
    if (this.pending) until = Math.max(until, this.pending.speakAt + 7000)
    for (const kind of MUTE_REASONS) until = Math.max(until, this.muteUntil[kind] || 0)
    return until
  }

  /** Convenience for idle chatter: true while the companion owns the bubble. */
  isBusy(nowMs) {
    return this.busyUntil > this.now(nowMs)
  }

  snapshot(nowMs) {
    const at = this.now(nowMs)
    const mute = this.paused ? 'user-paused' : this._activeMute(at)
    return {
      state: this.state,
      paused: this.paused,
      ended: this.ended,
      muted: !!mute,
      muteReason: mute,
      muteCounts: { ...this.muteCounts },
      muteEvents: this.muteEvents.slice(-12).map(clone),
      blockedTicks: { ...this.blockedTicks },
      spoilerBlocked: this.spoilerBlocked,
      budget: {
        perMinute: this.budgetPerMinute,
        minGapMs: this.minGapMs,
        proactiveGapMs: this.proactiveGapMs,
        maxInterruptsPerHour: this.maxInterruptsPerHour,
      },
      linesThisHour: this._linesInHour(at).length,
      linesThisMinute: this._linesInMinute(at).length,
      interruptsThisHour: this._interruptsInHour(at).length,
      linesPerMinute: this.lineTimes.length > 0
        ? Number((this.lineTimes.length / Math.max(1, (at - this.startedAt) / 60000)).toFixed(3))
        : 0,
      busyUntil: this.busyUntil,
      lastSpokenState: this.lastSpokenState,
      lastSpokeAt: Number.isFinite(this.lastSpokeAt) ? this.lastSpokeAt : null,
      lastLine: this.lastLine,
      pending: this.pending ? clone(this.pending) : null,
      stateCounts: { ...this.stateCounts },
      speakCount: this.speakCount,
      tickCount: this.tickCount,
      events: this.events,
      ignoredEvents: this.ignoredEvents,
      emotionEntropy: entropyOf(this.emotionHistory),
      emotionHistoryLength: this.emotionHistory.length,
      startedAt: this.startedAt,
      lastEventAt: this.lastEventAt,
      lastTickAt: this.lastTickAt,
    }
  }
}

/**
 * createCompanionDirector({memory, now, budgetPerMinute=0.6, ...}) -> director
 * `now` may be a function or a fixed ms value (fixed value is wrapped as fn).
 */
export function createCompanionDirector(options = {}) {
  const normalized = { ...options }
  if (typeof options.now === 'number') normalized.now = () => options.now
  return new CompanionDirector(normalized)
}
