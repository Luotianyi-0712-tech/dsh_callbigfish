/**
 * S6 · tool-event bridge (pure logic).
 *
 * The client can only see three stable event classes, and the companion needs
 * exactly three reactions (docs/port/METHOD.md §5.7, docs/port/SLICES.md S6):
 *
 *   a turn's first `tool/call`    → 开工   (`mood 问候`), 45 s cooldown
 *   later `tool/call` in the turn → 思考   (`mood 思考`), rate limited
 *   `tool/result`, `turn/end`     → 完成   (`nod`),       at most once per turn
 *
 * `live.done` is an alias for `turn/end`: the live-text projection settles a
 * turn with either name (§5.7). The other 36 event classes in
 * `plugin/content/events.txt` belong to G9 Host hooks and are not recognised
 * here — an unknown type is silently ignored, as is a rate-limited trigger.
 *
 * Contract:
 *
 *   const bridge = createEventBridge({ now })
 *   bridge.feed({ type, name, text, at })  // queue one client event
 *   bridge.tick(now)                       // → output events, in order
 *   bridge.reset()                         // forget the turn + cooldowns
 *
 * Output events are deliberately engine-agnostic and DOM-free:
 *
 *   { type: 'notice', event: '开工' | '思考' | '完成', text? }
 *   { type: 'mood', name: '问候' | '思考' }      // body hint
 *   { type: 'nod', size: 1 }                     // 完成
 *
 * The wiring layer maps them onto `engine.applyEvent` (and can route `notice`
 * to the bubble); this module never imports the engine, reads the clock on its
 * own, or touches the DOM. `feed()` only queues, so `tick()` with nothing
 * pending *always* returns `[]` — a quiet turn produces no body noise.
 *
 * Rate limiting (S6-AC1/AC2):
 *   - 开工: at most once per 45 s. The first `tool/call` of a turn claims the
 *     slot even when the cooldown rejects it, so a rapid second turn does not
 *     turn every call into a fresh 开工 attempt.
 *   - 思考 and 完成 share one bucket: two triggers per rolling five minutes.
 *     Output lines do not count separately — one 思考 trigger emits a notice
 *     *and* a mood but consumes a single slot.
 *   - 完成 fires at most once per turn (S8): a `tool/result` marks the turn
 *     done, so the `turn/end` that follows stays silent instead of nodding a
 *     second time. A turn without any result still completes on `turn/end`.
 *
 * S6b adds the two pure helpers the page wiring needs and no more:
 *
 *   createTurnEndGate()        one `turn/end` per settled turn (live.done stays
 *                              true for later events of the same turn)
 *   noticeLineFor(event, line) the bubble text/cue for a notice, from the event
 *                              itself, the content pick, or a last-resort label
 */

/** 开工 may not fire twice within 45 s (§5.7 / S6-AC1). */
export const START_COOLDOWN_MS = 45_000
/** 思考 + 完成 combined cap: two triggers per rolling five minutes (S6-AC2). */
export const QUIET_MAX = 2
export const QUIET_WINDOW_MS = 5 * 60_000

/** The only event classes this bridge understands (plus `live.done`). */
const KINDS = new Set(['tool/call', 'tool/result', 'turn/end', 'live.done'])

/**
 * Last-resort bubble text per reaction. `content/events.txt` has 开工 and 完成
 * rows but no 思考 row, so the wiring layer falls back to these instead of
 * leaving a 思考 reaction silent (S6-AC2 asks for 托腮/眼镜, not necessarily a
 * line, but an empty bubble would look like a bug).
 */
export const NOTICE_FALLBACKS = Object.freeze({
  开工: '开工啦。',
  思考: '唔…让我想想。',
  完成: '搞定啦，主人。',
})

/** Normalise one client event; returns null for anything unrecognised. */
function normalize(input) {
  if (!input || typeof input !== 'object') return null
  const raw = typeof input.type === 'string' ? input.type : ''
  if (!KINDS.has(raw)) return null
  return {
    // `live.done` and `turn/end` are the same turn boundary downstream.
    type: raw === 'live.done' ? 'turn/end' : raw,
    name: typeof input.name === 'string' ? input.name : '',
    text: typeof input.text === 'string' ? input.text : '',
    at: Number.isFinite(input.at) ? Number(input.at) : null,
  }
}

/**
 * @param {object} [options]
 * @param {() => number} [options.now]  clock used when a fed event has no `at`
 * @param {(event: string) => string | undefined
 *        | Record<string, string>} [options.lines]
 *        optional canned line per reaction (`events.txt`). The wiring worker
 *        owns content lookup; without it notices carry no `text`.
 */
export function createEventBridge(options = {}) {
  const now = typeof options.now === 'function' ? options.now : () => Date.now()
  const lines = options.lines || null

  let clock = 0
  let queue = []
  /** A `tool/call` was already seen in the open turn. */
  let turnStarted = false
  /** This turn already produced its one 完成 (a `tool/result` did). */
  let turnDone = false
  /** Last emitted 开工, in event time. */
  let startAt = null
  /** Event times of 思考/完成 triggers still inside the rolling window. */
  let quietAt = []
  /** Monotonic floor for out-of-order feeds. */
  let lastEventAt = -Infinity

  function lineFor(name) {
    if (typeof lines === 'function') {
      const line = lines(name)
      return typeof line === 'string' ? line : ''
    }
    if (lines && typeof lines === 'object' && typeof lines[name] === 'string') {
      return lines[name]
    }
    return ''
  }

  function notice(name, text) {
    const line = text || lineFor(name)
    return line
      ? { type: 'notice', event: name, text: line }
      : { type: 'notice', event: name }
  }

  /** Consume one 思考/完成 slot; false when the five-minute bucket is full. */
  function takeQuietSlot(at) {
    quietAt = quietAt.filter(t => at - t < QUIET_WINDOW_MS)
    if (quietAt.length >= QUIET_MAX) return false
    quietAt.push(at)
    return true
  }

  function handle(ev, out) {
    const at = ev.at
    if (at > lastEventAt) lastEventAt = at

    if (ev.type === 'tool/call') {
      if (!turnStarted) {
        turnStarted = true
        // A new turn starts a fresh completion budget.
        turnDone = false
        if (startAt === null || at - startAt >= START_COOLDOWN_MS) {
          startAt = at
          out.push(notice('开工', ev.text), { type: 'mood', name: '问候' })
        }
        return
      }
      if (!takeQuietSlot(at)) return
      out.push(notice('思考', ev.text), { type: 'mood', name: '思考' })
      return
    }

    if (ev.type === 'tool/result') {
      // The result is the turn's completion; a following `turn/end` only
      // closes the turn. Mark it done even when the bucket drops the nod, so
      // one turn can never produce two 完成 reactions.
      if (turnDone) return
      turnDone = true
      if (takeQuietSlot(at)) out.push(notice('完成', ev.text), { type: 'nod', size: 1 })
      return
    }

    // `turn/end` (or its `live.done` alias): complete once, then close the turn.
    if (!turnDone && takeQuietSlot(at)) out.push(notice('完成', ev.text), { type: 'nod', size: 1 })
    turnDone = false
    turnStarted = false
  }

  return {
    /** Forget the open turn and both cooldowns; the clock itself is kept. */
    reset() {
      queue = []
      turnStarted = false
      turnDone = false
      startAt = null
      quietAt = []
      lastEventAt = -Infinity
    },

    /** Queue one client event; unknown types and junk are dropped. */
    feed(input) {
      const ev = normalize(input)
      if (ev) queue.push(ev)
    },

    /**
     * Advance the clock and drain everything due.
     *
     * Events are stamped with their own `at` when present (so a test or a
     * replayed session can inject time), otherwise with the clock at tick time
     * (`nowMs`, or the injected `now`). An event stamped in the future stays
     * queued for a later tick; out-of-order feeds are clamped to the newest
     * event time so cooldowns stay sane.
     *
     * @param {number} [nowMs]
     * @returns {Array<object>} output events in emission order
     */
    tick(nowMs) {
      clock = Math.max(clock, Number.isFinite(nowMs) ? Number(nowMs) : (Number(now()) || 0))
      const out = []
      const pending = queue
      queue = []
      for (const ev of pending) {
        const at = ev.at === null ? clock : ev.at
        if (at > clock) {
          queue.push(ev)
          continue
        }
        handle({ ...ev, at: Math.max(at, lastEventAt) }, out)
      }
      return out
    },
  }
}

/**
 * One `turn/end` feed per settled turn.
 *
 * The live-text store keeps `done: true` for every event after a turn settles,
 * so feeding `turn/end` whenever `live.done` is true would drain both 完成 slots
 * in a single turn — and nod twice. The gate reports only the rising edge of
 * `done`. The first snapshot of a session is never fed (so switching back to an
 * already-settled session stays quiet), and the edge may fire again after a new
 * turn sets `done` back to false.
 *
 *   const gate = createTurnEndGate()
 *   gate.feed({ sessionId, done })  // true → feed the bridge `{type:'turn/end'}`
 *   gate.reset()
 */
export function createTurnEndGate() {
  let seen = false
  let sessionId = null
  let settled = false

  return {
    /** @param {{sessionId?: string|null, done?: boolean}} live */
    feed(live) {
      const id = live && live.sessionId !== undefined ? live.sessionId : null
      const done = Boolean(live && live.done)
      if (!seen || id !== sessionId) {
        // Entering a session: remember an already-settled turn without replaying
        // it, otherwise every session switch would look like a fresh 完成.
        seen = true
        sessionId = id
        settled = done
        return false
      }
      if (!done) {
        settled = false
        return false
      }
      if (settled) return false
      settled = true
      return true
    },

    reset() {
      seen = false
      sessionId = null
      settled = false
    },
  }
}

/**
 * Bubble text/cue for one bridge `notice`.
 *
 * @param {object} event  bridge output (`{type:'notice', event, text?}`)
 * @param {object|null} [line]  the wiring layer's content pick
 *        (`pickNamedContent(content, 'events', event.event)`)
 * @returns {{text: string, cue: string|null, seconds: number|null}|null}
 *          null when there is nothing to say at all
 */
export function noticeLineFor(event, line = null) {
  if (!event || typeof event !== 'object') return null
  const candidates = [event.text, line && line.text, NOTICE_FALLBACKS[event.event]]
  const text = candidates.find(value => typeof value === 'string' && value.trim()) || ''
  if (!text) return null
  return {
    text,
    cue: line && typeof line.cue === 'string' && line.cue ? line.cue : null,
    seconds: line && Number.isFinite(Number(line.seconds)) ? Number(line.seconds) : null,
  }
}
