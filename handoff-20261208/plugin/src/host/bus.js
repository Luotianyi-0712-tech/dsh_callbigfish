/*
 * Cue-bus adapters. Every call is defensive: the host may boot without a bus
 * (or with a slightly different one) and the routes must degrade, not throw.
 */

/**
 * Fold the bus backlog into the state a freshly connected client needs.
 *
 * Per ARCH.md §5.5 the snapshot restores *current* state only: an unfinished
 * line is replayed from its start so a reopened window joins mid-sentence, and
 * a finished line is deliberately dropped so opening the shell never re-speaks
 * an old reply.
 */
export function foldBusState(frames) {
  const state = {
    emotion: 'neutral',
    intensity: 0.5,
    outfit: 'P1',
    lastCue: null,
    speech: { text: '', done: true },
    // R10 P2: the hello snapshot carries the last call state so a reconnecting
    // desktop page does not show a stale "idle" HUD.
    call: null,
    video: null,
    screen: null,
  }
  const chunks = []
  let speechOpen = false
  for (const frame of Array.isArray(frames) ? frames : []) {
    const data = frame && frame.data && typeof frame.data === 'object' ? frame.data : {}
    // P2: companion speech/cues share the bus but never restore the main stage
    // (a reopened desktop window must not replay a Web companion line).
    if (data.source === 'companion') continue
    if (frame.type === 'cue') {
      const cue = {
        emotion: typeof data.emotion === 'string' ? data.emotion : 'neutral',
        intensity: Number.isFinite(data.intensity) ? data.intensity : 0.6,
        motion: typeof data.motion === 'string' ? data.motion : 'none',
        look: typeof data.look === 'string' ? data.look : 'user',
        outfit: typeof data.outfit === 'string' ? data.outfit : 'keep',
      }
      state.lastCue = cue
      state.emotion = cue.emotion
      state.intensity = cue.intensity
      if (cue.outfit !== 'keep') state.outfit = cue.outfit
    } else if (frame.type === 'mood') {
      if (typeof data.emotion === 'string') state.emotion = data.emotion
      if (Number.isFinite(data.intensity)) state.intensity = data.intensity
    } else if (frame.type === 'outfit') {
      if (typeof data.preset === 'string' && data.preset !== 'keep') state.outfit = data.preset
    } else if (frame.type === 'speech') {
      if (data.phase === 'start') {
        chunks.length = 0
        if (typeof data.text === 'string') chunks.push(data.text)
        speechOpen = true
      } else if (data.phase === 'delta') {
        if (typeof data.text === 'string') chunks.push(data.text)
      } else if (data.phase === 'settle') {
        speechOpen = false
        chunks.length = 0
      }
    } else if (frame.type === 'call') {
      if (data.call && typeof data.call === 'object') state.call = data.call
    } else if (frame.type === 'screen.state') {
      state.screen = { enabled: data.enabled !== false }
    } else if (frame.type === 'video') {
      if (data.video && typeof data.video === 'object') state.video = data.video
      else if (typeof data.url === 'string') state.video = data
    } else if (frame.type === 'turn' && data.phase === 'end') {
      speechOpen = false
      chunks.length = 0
    }
  }
  state.speech = speechOpen
    ? { text: chunks.join(''), done: false }
    : { text: '', done: true }
  return state
}

function subscribeBus(bus, fn) {
  if (!bus || typeof bus.subscribe !== 'function') return () => {}
  let subscription = null
  try {
    subscription = bus.subscribe(fn)
  } catch {
    return () => {}
  }
  return () => {
    try {
      if (typeof subscription === 'function') subscription()
      else if (subscription && typeof subscription.unsubscribe === 'function') subscription.unsubscribe()
      else if (subscription && typeof subscription.close === 'function') subscription.close()
      else if (typeof bus.unsubscribe === 'function') bus.unsubscribe(fn)
    } catch {}
  }
}

function publishBus(bus, event) {
  if (!bus || typeof bus.publish !== 'function') return false
  try {
    bus.publish(event)
    return true
  } catch {
    return false
  }
}

/** Bus frame -> SSE (`type`, `data`, `id`). Accepts both flat and enveloped. */
export function frameToSse(frame) {
  if (!frame || typeof frame !== 'object') return null
  const type = typeof frame.type === 'string' ? frame.type : ''
  if (!type) return null
  const { type: _ignored, seq, epoch, at, data, ...rest } = frame
  const payload = data && typeof data === 'object' ? { ...data } : { ...rest }
  if (Number.isFinite(seq)) payload.seq = seq
  if (Number.isFinite(at)) payload.at = at
  return {
    type,
    data: payload,
    id: Number.isFinite(seq) ? `${typeof epoch === 'string' ? epoch : 'x'}:${seq}` : null,
  }
}

export { subscribeBus, publishBus }
