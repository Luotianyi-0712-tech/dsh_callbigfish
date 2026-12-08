/**
 * N4C · live text feed.
 *
 * The Host streams the assistant reply as `assistant/live-chunk` events
 * (`data.chunk.type === 'text-delta'`), then settles the turn with a durable
 * `assistant/message`. The stage wants the text *while it is being written*, so
 * this module folds the event window into `{ text, done, seq, turn, step }`.
 *
 * The event source is optional: on any DSH build without
 * `sessions.binding(id).eventSource`, every function here degrades to "empty and
 * unsupported" and the caller falls back to rendering the final message. It
 * never throws for a missing source — a missing optimisation must not break the
 * companion.
 */

/** Read the provider-agnostic event type, tolerating both shapes. */
function eventOf(entry) {
  if (!entry || typeof entry !== 'object') return null
  return entry.event && typeof entry.event === 'object' ? entry.event : entry
}

/** Extract tool call/result events from a session event window (pure). */
export function toolEventsOf(entries) {
  const out = []
  for (const entry of Array.isArray(entries) ? entries : []) {
    const event = eventOf(entry)
    if (!event || typeof event.type !== 'string') continue
    if (event.type !== 'tool/call' && event.type !== 'tool/result') continue
    out.push({
      type: event.type,
      time: Number.isFinite(event.time) ? event.time : 0,
      name: typeof event.data?.name === 'string' ? event.data.name : '',
    })
  }
  return out
}

export function emptyLiveText() {
  return { text: '', done: false, seq: 0, turn: null, step: null, lastType: '', supported: true }
}

function textPartsOf(message) {
  const content = message?.content
  if (!Array.isArray(content)) return ''
  return content
    .filter(part => part && part.type === 'text' && typeof part.text === 'string')
    .map(part => part.text)
    .join('')
}

/**
 * Fold one event into the live-text state. Pure; returns the same object when
 * nothing relevant happened so React subscribers can skip a render.
 */
export function reduceLiveText(state, entry) {
  const current = state || emptyLiveText()
  const event = eventOf(entry)
  if (!event || typeof event.type !== 'string') return current

  switch (event.type) {
    case 'turn/start':
      return {
        ...current,
        text: '',
        done: false,
        turn: event.data?.turn ?? current.turn,
        step: null,
        lastType: 'turn/start',
        seq: current.seq + 1,
      }
    case 'user/message':
      // A new user message always precedes a new assistant turn.
      return { ...current, text: '', done: false, step: null, lastType: 'user/message', seq: current.seq + 1 }
    case 'assistant/live-chunk': {
      const chunk = event.data?.chunk
      // Only real answer text; reasoning/tool deltas must never reach the bubble.
      if (!chunk || chunk.type !== 'text-delta' || typeof chunk.text !== 'string') return current
      return {
        ...current,
        text: current.text + chunk.text,
        turn: event.data?.turn ?? current.turn,
        step: event.data?.step ?? current.step,
        done: false,
        lastType: 'assistant/live-chunk',
        seq: current.seq + 1,
      }
    }
    case 'assistant/message': {
      // Durable settle: authoritative text, replacing anything streamed.
      const text = textPartsOf(event.data?.message)
      const next = text || current.text
      if (next === current.text && current.done) return current
      return { ...current, text: next, turn: event.data?.turn ?? current.turn, done: true, lastType: 'assistant/message', seq: current.seq + 1 }
    }
    case 'turn/end':
    case 'turn/abort':
      return current.done ? current : { ...current, done: true, lastType: event.type, seq: current.seq + 1 }
    default:
      return current
  }
}

/** Fold a whole event window; later events win. */
export function foldLiveEntries(entries) {
  let state = emptyLiveText()
  if (!Array.isArray(entries)) return state
  for (const entry of entries) state = reduceLiveText(state, entry)
  return state
}

/**
 * Feature-detect and wrap one session's event source. Returns null when the
 * build cannot stream — the caller must then fall back to final text.
 */
export function liveTextSource(sessions, sessionId) {
  if (!sessions || !sessionId) return null
  let binding = null
  try {
    binding = typeof sessions.binding === 'function' ? sessions.binding(sessionId) : null
  } catch {
    return null
  }
  const source = binding?.eventSource
  if (!source || typeof source.subscribe !== 'function' || typeof source.getSnapshot !== 'function') return null
  return {
    read() {
      try {
        const window = source.getSnapshot()
        return foldLiveEntries(window?.entries || [])
      } catch {
        return emptyLiveText()
      }
    },
    subscribe(listener) {
      try {
        const off = source.subscribe(listener)
        return () => {
          try {
            off?.()
          } catch {
            /* the binding may already be gone */
          }
        }
      } catch {
        return () => {}
      }
    },
  }
}

function getReact() {
  // The client bundle is CJS (esbuild, react external). Node never calls the
  // hook, so this stays inert in tests.
  return typeof require === 'function' ? require('react') : null
}

/**
 * React binding for the live feed.
 * Returns `{ text, done, seq, turn, step, supported, reset }`.
 * `supported === false` means: render the settled message instead.
 */
export function useSessionLiveText(sessions, sessionId) {
  const React = getReact()
  const initial = { ...emptyLiveText(), supported: false }
  const [state, setState] = React.useState(initial)
  const sessionRef = React.useRef(null)

  React.useEffect(() => {
    const handle = liveTextSource(sessions, sessionId)
    if (!handle) {
      setState({ ...emptyLiveText(), supported: false })
      return undefined
    }
    let alive = true
    // On a session switch the event window still contains the *previous* turn,
    // so a naive read() would replay the old reply as if it were live. Take a
    // baseline checkpoint and ignore everything at or below it; only events that
    // arrive after the switch may drive the stage.
    let baselineSeq = null
    let armed = false
    const read = () => {
      if (!alive) return
      const next = handle.read()
      if (!armed) {
        // Only a *new* user message / turn start after the switch may arm the
        // feed. Replayed history (assistant/message) must never drive the stage.
        if (baselineSeq != null && next.seq > baselineSeq && (next.lastType === 'user/message' || next.lastType === 'turn/start')) armed = true
        else return
      }
      setState(previous => (previous.seq === next.seq && previous.text === next.text ? previous : next))
    }
    if (sessionRef.current !== sessionId) {
      sessionRef.current = sessionId
      try { baselineSeq = handle.read().seq } catch { baselineSeq = 0 }
      setState({ ...emptyLiveText(), supported: true })
    }
    read()
    const off = handle.subscribe(read)
    return () => {
      alive = false
      off()
    }
  }, [sessions, sessionId])

  const reset = React.useCallback(() => setState({ ...emptyLiveText(), supported: true }), [])
  return { ...state, reset }
}
