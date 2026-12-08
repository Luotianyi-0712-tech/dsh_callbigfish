import { EMOTIONS, MOTIONS, LOOKS, OUTFITS, EMOTION_ATOMS, OUTFIT_PRESETS, MOTION_PARAMS, LOOK_PARAMS, LIMITS } from './contract.js'

const isEnum = (v, list) => typeof v === 'string' && list.includes(v)

export function validateCue(cue) {
  const errors = []
  if (!cue || typeof cue !== 'object' || Array.isArray(cue)) return ['cue must be an object']
  if (!isEnum(cue.emotion, EMOTIONS)) errors.push(`emotion must be one of ${EMOTIONS.join(', ')}`)
  if (typeof cue.intensity !== 'number' || !Number.isFinite(cue.intensity) || cue.intensity < 0 || cue.intensity > 1) errors.push('intensity must be a number in [0,1]')
  if (!isEnum(cue.motion, MOTIONS)) errors.push(`motion must be one of ${MOTIONS.join(', ')}`)
  if (!isEnum(cue.look, LOOKS)) errors.push(`look must be one of ${LOOKS.join(', ')}`)
  if (!isEnum(cue.outfit, OUTFITS)) errors.push(`outfit must be one of ${OUTFITS.join(', ')}`)
  return errors
}

export class PerformanceDirector {
  constructor({ now = () => Date.now(), minCueIntervalMs = LIMITS.minCueIntervalMs } = {}) {
    this.now = now
    this.minCueIntervalMs = minCueIntervalMs
    this.lastAt = 0
    this.queue = []
    this.seq = 0
    this.state = { emotion: 'neutral', motion: 'none', look: 'user', outfit: 'P1', intensity: 0.5, cueId: null, at: 0 }
  }

  reject(code, message, allowed) {
    return { accepted: false, code, message, allowed }
  }

  submit(cue) {
    const errors = validateCue(cue)
    if (errors.length) return this.reject('INVALID_CUE', errors.join('; '), { emotions: EMOTIONS, motions: MOTIONS, looks: LOOKS, outfits: OUTFITS })
    const now = this.now()
    if (this.lastAt && now - this.lastAt < this.minCueIntervalMs) {
      return this.reject('RATE_LIMIT', `wait ${this.minCueIntervalMs - (now - this.lastAt)}ms before the next cue`, { emotions: EMOTIONS, motions: MOTIONS })
    }
    // A cue is applied immediately by the client. The array is the current
    // beat, not a backlog, so a new cue replaces it instead of filling up.
    this.lastAt = now
    this.seq += 1
    const cueId = `cue-${this.seq}`
    const outfit = cue.outfit === 'keep' ? this.state.outfit : cue.outfit
    const entry = { cueId, at: now, emotion: cue.emotion, intensity: cue.intensity, motion: cue.motion, look: cue.look, outfit }
    this.queue = [entry]
    this.state = { ...entry, queueDepth: this.queue.length, params: { ...EMOTION_ATOMS[cue.emotion], ...(OUTFIT_PRESETS[outfit] || {}), ...(MOTION_PARAMS[cue.motion] || {}), ...(LOOK_PARAMS[cue.look] || {}) } }
    return { accepted: true, cueId, applied: { emotion: cue.emotion, intensity: cue.intensity, motion: cue.motion, look: cue.look, outfit }, queueDepth: this.queue.length, params: this.state.params }
  }

  context() {
    return `live2d state: emotion=${this.state.emotion}, outfit=${this.state.outfit}, motion=${this.state.motion}, look=${this.state.look}, lastCue=${this.state.cueId || 'none'}.`
  }

  reset() {
    this.lastAt = 0
    this.queue = []
    this.state = { emotion: 'neutral', motion: 'none', look: 'user', outfit: 'P1', intensity: 0.5, cueId: null, at: 0 }
  }
}

export function foldPerformanceEvent(state, event) {
  if (!event || typeof event.type !== 'string') return state
  const base = {
    lastCue: state.lastCue ?? null,
    // The last ACCEPTED cue survives turn/end so the client can still apply it
    // when the result and turn/end land in the same React batch. cueCount makes
    // replay idempotent.
    lastAccepted: state.lastAccepted ?? state.lastCue ?? null,
    cueCount: state.cueCount || 0,
    pending: state.pending ?? null,
  }
  if (event.type === 'turn/end') return { ...base, lastCue: null, pending: null }
  if (event.type === 'tool/call' && event.data?.name === 'live2d_perform') {
    let args = event.data.arguments
    if (typeof args === 'string') { try { args = JSON.parse(args) } catch { return state } }
    if (validateCue(args).length) return state
    return {
      ...base,
      pending: {
        callId: typeof event.data.callId === 'string' ? event.data.callId : '',
        args: {
          emotion: args.emotion, intensity: args.intensity, motion: args.motion,
          look: args.look, outfit: args.outfit,
        },
        at: typeof event.time === 'number' ? event.time : 0,
      },
    }
  }
  if (event.type === 'tool/result' && base.pending) {
    const message = event.data?.message
    const callId = message?.toolCallId ?? message?.source?.callId ?? ''
    if (base.pending.callId && callId && callId !== base.pending.callId) return base
    const content = Array.isArray(message?.content) ? message.content : []
    const text = content.find(part => part && part.type === 'text' && typeof part.text === 'string')?.text
    if (!text) return base
    let value
    try { value = JSON.parse(text) } catch { return base }
    if (value?.accepted !== true) return { ...base, pending: null }
    const applied = value.applied && typeof value.applied === 'object' ? value.applied : base.pending.args
    const accepted = {
      emotion: applied.emotion, intensity: applied.intensity, motion: applied.motion,
      look: applied.look, outfit: applied.outfit, at: base.pending.at,
    }
    return {
      ...base,
      lastCue: accepted,
      lastAccepted: accepted,
      cueCount: base.cueCount + 1,
      pending: null,
    }
  }
  return state
}
