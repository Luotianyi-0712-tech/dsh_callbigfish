/**
 * Host stage director — folds the model's live text into the protocol v1
 * event stream that every stage surface consumes.
 *
 * It is the host-side mirror of the browser's live-text + rules pipeline:
 *
 *   agent/assistant-stream  ->  turn.start -> speech.start/delta/settle -> turn.end
 *   live2d_perform accepted ->  cue (source: manual)
 *   hello(sessionId)        ->  a state snapshot for a newly connected surface
 *
 * The browser still runs `shared/plan.js` locally to time the beats; the plan
 * attached to `speech.settle` lets a headless surface (desktop shell) replay the
 * same beats without a DOM.
 *
 * Subagent sessions are ignored: only root agent sessions drive the stage.
 * Frames are deduped on `(attemptId, revision)`, turns and cues are idempotent,
 * and publishes stay ordered by serializing each session through a promise
 * chain (the rules plan is loaded lazily, so settle may resolve asynchronously).
 */

import { EMOTIONS, MOTIONS, LOOKS, OUTFITS } from '../contract.js'
import { EVENTS, PROTOCOL_VERSION } from '../shared/protocol.js'

const DEFAULT_LIMITS = Object.freeze({ cps: 12, maskIntervalMs: 250 })
const MAX_SESSIONS = 64
const MAX_ATTEMPTS = 8
const MAX_PENDING_TOOLS = 32
const MAX_CUE_IDS = 128
const CUE_TOOL = 'live2d_perform'

const CUE_FIELDS = ['emotion', 'intensity', 'motion', 'look', 'outfit']

function isObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function textOf(value) {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null
}

function parseMaybeJson(value) {
  if (typeof value !== 'string') return isObject(value) ? value : null
  const trimmed = value.trim()
  if (trimmed.length === 0) return null
  try {
    return JSON.parse(trimmed)
  } catch {
    return null
  }
}

function blocksText(content) {
  if (!Array.isArray(content)) return ''
  let text = ''
  for (const block of content) {
    if (block && block.type === 'text' && typeof block.text === 'string') text += block.text
  }
  return text
}

function defaultState() {
  return {
    emotion: 'neutral',
    intensity: 0.5,
    outfit: 'P1',
    hidden: false,
    lastCue: null,
    speech: { text: '', done: true },
    turn: null,
  }
}

function publicState(cell) {
  return {
    emotion: cell.state.emotion,
    intensity: cell.state.intensity,
    outfit: cell.state.outfit,
    hidden: cell.state.hidden,
    lastCue: cell.state.lastCue ? { ...cell.state.lastCue } : null,
    speech: { ...cell.state.speech },
    turn: cell.turn,
  }
}

function sessionMetaOf(value) {
  if (!value || typeof value !== 'object') return null
  const meta = value.meta ?? value.session?.meta ?? null
  return isObject(meta) ? meta : null
}

function sessionHeaderOf(value) {
  if (!value || typeof value !== 'object') return null
  const header = value.header ?? value.session?.header ?? null
  return isObject(header) ? header : null
}

/**
 * A subagent child session must never drive the companion surface.
 *
 * R2-P2 §14: the authoritative Session shape carries `header.origin` /
 * `header.delegationDepth` (DSH only ever writes `origin: 'subagent'`); the
 * older `meta.origin` projection is still accepted for host versions that
 * predate that fix, so this is belt-and-braces rather than a second rule.
 */
function isSubagentSession(value) {
  const header = sessionHeaderOf(value)
  if (header) {
    if (header.origin === 'subagent') return true
    if (Number.isInteger(header.delegationDepth) && header.delegationDepth > 0) return true
  }
  const meta = sessionMetaOf(value)
  if (!meta) return false
  if (meta.origin === 'subagent') return true
  return Number.isInteger(meta.delegationDepth) && meta.delegationDepth > 0
}

/**
 * P2 companion sessions are a *second* root session that talks through the same
 * bus. They must never claim the stage: the Web bubble and `activeSession`
 * belong to the main conversation (§0 / §14).
 *
 * Matched by id prefix on purpose: DSH only ever sets `meta.origin` to
 * `'subagent'`, so origin cannot identify a companion session.
 */
export const COMPANION_SESSION_PREFIX = 'live2d-companion-'

export function isCompanionSessionId(sessionId) {
  return typeof sessionId === 'string' && sessionId.startsWith(COMPANION_SESSION_PREFIX)
}

function sessionIdOf(value) {
  if (typeof value === 'string') return textOf(value)
  if (!value || typeof value !== 'object') return null
  const direct = textOf(value.sessionId)
  if (direct) return direct
  const fromSession = textOf(value.session?.id)
  if (fromSession) return fromSession
  return textOf(value.id)
}

function sanitizeCue(value) {
  if (!isObject(value)) return null
  if (!EMOTIONS.includes(value.emotion)) return null
  if (!MOTIONS.includes(value.motion)) return null
  if (!LOOKS.includes(value.look)) return null
  if (!OUTFITS.includes(value.outfit)) return null
  if (typeof value.intensity !== 'number' || !Number.isFinite(value.intensity)) return null
  const intensity = Math.min(1, Math.max(0, value.intensity))
  return { emotion: value.emotion, intensity, motion: value.motion, look: value.look, outfit: value.outfit }
}

function cuesOfPlan(plan) {
  if (!plan || !Array.isArray(plan.segments)) return []
  return plan.segments.map((segment, index) => ({
    index,
    startChar: segment.startChar,
    endChar: segment.endChar,
    emotion: segment.emotion,
    intensity: segment.intensity,
    motion: segment.motion,
    look: segment.look,
    outfit: segment.outfit,
  }))
}

export function createStageDirector({
  bus,
  planner = null,
  logger = null,
  now = () => Date.now(),
  limits = DEFAULT_LIMITS,
  ignoredSessionIds = null,
  pinnedSessionId = null,
} = {}) {
  if (!bus || typeof bus.publish !== 'function') throw new TypeError('createStageDirector requires a cue bus')

  const sessions = new Map()
  let activeSessionId = null
  let pinnedId = textOf(pinnedSessionId)
  const ignored = new Set()
  for (const id of Array.isArray(ignoredSessionIds) ? ignoredSessionIds : []) {
    const value = textOf(id)
    if (value) ignored.add(value)
  }
  let rulesPromise = null
  let rulesFn = null

  /**
   * P2 §14: a session that must never own the stage — the companion session
   * (id prefix) or one the host explicitly ignored. Ignored ids are matched on
   * the resolved id, so a late-arriving session object still lands here.
   */
  function isIgnored(sessionId) {
    const id = textOf(sessionId)
    if (!id) return false
    return isCompanionSessionId(id) || ignored.has(id)
  }

  function setIgnoredSessionIds(ids) {
    ignored.clear()
    for (const id of Array.isArray(ids) ? ids : []) {
      const value = textOf(id)
      if (value) ignored.add(value)
    }
    return ignoredSnapshot()
  }

  function addIgnoredSessionId(id) {
    const value = textOf(id)
    if (value) ignored.add(value)
    return ignoredSnapshot()
  }

  function removeIgnoredSessionId(id) {
    const value = textOf(id)
    if (value) ignored.delete(value)
    return ignoredSnapshot()
  }

  function clearIgnoredSessionIds() {
    ignored.clear()
    return ignoredSnapshot()
  }

  function ignoredSnapshot() {
    return {
      ids: [...ignored],
      pinnedSessionId: pinnedId,
      activeSessionId,
    }
  }

  function setPinnedSessionId(id) {
    pinnedId = textOf(id)
    return pinnedId
  }

  function pinnedSession() {
    return pinnedId
  }

  function loadRules() {
    if (rulesPromise) return rulesPromise
    rulesPromise = import('../shared/plan.js')
      .then(module => {
        rulesFn = typeof module?.planFromRules === 'function' ? module.planFromRules : null
        return rulesFn
      })
      .catch(error => {
        logger?.warn?.(`live2d bridge: rules planner unavailable (${String(error?.message || error)})`)
        rulesFn = null
        return null
      })
    return rulesPromise
  }

  async function planFor(text) {
    if (typeof text !== 'string' || text.trim().length === 0) return null
    if (planner && typeof planner.plan === 'function') {
      try {
        const candidate = await planner.plan(text)
        if (candidate && Array.isArray(candidate.segments)) return { plan: candidate, source: 'llm' }
      } catch (error) {
        logger?.warn?.(`live2d bridge: planner failed (${String(error?.message || error)})`)
      }
    }
    const planFromRules = typeof rulesFn === 'function' ? rulesFn : await loadRules()
    if (typeof planFromRules !== 'function') return null
    try {
      const plan = planFromRules(text)
      return plan && Array.isArray(plan.segments) ? { plan, source: 'rules' } : null
    } catch (error) {
      logger?.warn?.(`live2d bridge: planFromRules failed (${String(error?.message || error)})`)
      return null
    }
  }

  function cellOf(sessionId) {
    const id = textOf(sessionId) || 'auto'
    let cell = sessions.get(id)
    if (cell) return cell
    if (sessions.size >= MAX_SESSIONS) sessions.delete(sessions.keys().next().value)
    cell = {
      sessionId: id,
      agentId: null,
      active: false,
      turn: null,
      turnOpen: false,
      lastEndedTurn: null,
      attemptId: null,
      speech: null,
      lastFrameAt: 0,
      lastEventSeq: 0,
      revisions: new Map(),
      pendingTools: new Map(),
      cueIds: new Set(),
      state: defaultState(),
      tail: Promise.resolve(),
      closed: false,
    }
    sessions.set(id, cell)
    return cell
  }

  /** Serialize per-session work so async settle never jumps ahead of turn.end. */
  function enqueue(cell, task) {
    const run = () => Promise.resolve().then(task)
    const next = cell.tail.then(run, run).catch(error => {
      logger?.warn?.(`live2d bridge: director task failed (${String(error?.message || error)})`)
    })
    cell.tail = next
    return next
  }

  function emit(cell, type, data) {
    return bus.publish({ type, data: { ...data, sessionId: cell.sessionId } })
  }

  function publishTurnStart(cell, turn, at) {
    const value = Number.isFinite(turn) ? turn : cell.turn ?? 0
    cell.turn = value
    cell.turnOpen = true
    cell.lastEndedTurn = null
    cell.speech = null
    cell.state.turn = value
    cell.state.speech = { text: '', done: true }
    // P2 §14: a turn from an ignored/companion session still folds into its
    // own cell, but it must not steal `activeSession`.
    const owned = !isIgnored(cell.sessionId)
    cell.active = owned
    if (owned) activeSessionId = cell.sessionId
    return emit(cell, EVENTS.turn, { phase: 'start', turn: value, at: Number.isFinite(at) ? at : now() })
  }

  function ensureSpeech(cell, attemptId, turn) {
    if (cell.speech && !cell.speech.done) return cell.speech
    cell.speech = {
      id: `sp-${textOf(attemptId) || 'turn'}`,
      turn: Number.isFinite(turn) ? turn : cell.turn ?? 0,
      text: '',
      started: false,
      done: false,
    }
    return cell.speech
  }

  async function settleSpeech(cell) {
    const speech = cell.speech
    if (!speech || speech.done) return null
    speech.done = true
    const text = speech.text
    const at = now()
    const planned = await planFor(text)
    cell.state.speech = { text, done: true }
    emit(cell, EVENTS.speech, {
      phase: 'settle',
      id: speech.id,
      turn: speech.turn,
      text,
      done: true,
      at,
      plan: planned?.plan ?? null,
      planSource: planned?.source ?? null,
    })
    if (planned?.plan) {
      emit(cell, EVENTS.plan, {
        id: speech.id,
        turn: speech.turn,
        text,
        planSource: planned.source,
        cues: cuesOfPlan(planned.plan),
        plan: planned.plan,
        at,
      })
    }
    return planned
  }

  function closeTurn(cell, turn, reason) {
    const value = Number.isFinite(turn) ? turn : cell.turn ?? 0
    return settleSpeech(cell).then(() => {
      if (!cell.turnOpen && cell.lastEndedTurn === value) {
        cell.speech = null
        return null
      }
      cell.turnOpen = false
      cell.lastEndedTurn = value
      cell.speech = null
      cell.turn = value
      return emit(cell, EVENTS.turn, {
        phase: 'end',
        turn: value,
        reason: reason ?? null,
        at: now(),
      })
    })
  }

  /** Accept one monotonic assistant-stream revision; false means duplicate. */
  function acceptRevision(cell, frame) {
    if (!Number.isInteger(frame?.revision)) return true
    const attempt = textOf(frame.attemptId) || 'default'
    const seen = cell.revisions.get(attempt)
    if (seen !== undefined && frame.revision <= seen) return false
    cell.revisions.set(attempt, frame.revision)
    while (cell.revisions.size > MAX_ATTEMPTS) cell.revisions.delete(cell.revisions.keys().next().value)
    return true
  }

  function onAssistantFrame(input = {}) {
    if (!isObject(input)) return false
    const agent = isObject(input.agent) ? input.agent : null
    if (agent && isSubagentSession(agent.session ?? agent)) return false
    const frame = input.frame
    if (!isObject(frame) || typeof frame.type !== 'string') return false
    const sessionId = textOf(input.sessionId) || sessionIdOf(agent)
    if (!sessionId) return false
    if (isIgnored(sessionId)) return false

    const cell = cellOf(sessionId)
    const agentId = textOf(input.agentId) || textOf(agent?.id)
    if (agentId) cell.agentId = agentId
    cell.lastFrameAt = now()
    if (!acceptRevision(cell, frame)) return false

    if (frame.type === 'start') {
      enqueue(cell, async () => {
        if (cell.speech && !cell.speech.done) await settleSpeech(cell)
        cell.attemptId = textOf(frame.attemptId)
        if (!cell.turnOpen) publishTurnStart(cell, frame.turn, frame.time)
        else if (cell.turn === null) cell.turn = Number.isFinite(frame.turn) ? frame.turn : 0
        return true
      })
      return true
    }

    if (frame.type === 'chunk') {
      const chunk = isObject(frame.chunk) ? frame.chunk : null
      if (!chunk || chunk.type !== 'text-delta' || typeof chunk.text !== 'string' || chunk.text.length === 0) {
        return false
      }
      const delta = chunk.text
      enqueue(cell, () => {
        if (!cell.turnOpen) publishTurnStart(cell, frame.turn, frame.time)
        const speech = ensureSpeech(cell, frame.attemptId, frame.turn)
        speech.text += delta
        cell.state.speech = { text: speech.text, done: false }
        if (!speech.started) {
          speech.started = true
          emit(cell, EVENTS.speech, {
            phase: 'start',
            id: speech.id,
            turn: speech.turn,
            text: '',
            done: false,
            at: now(),
          })
        }
        emit(cell, EVENTS.speech, {
          phase: 'delta',
          id: speech.id,
          turn: speech.turn,
          text: delta,
          index: Number.isInteger(frame.index) ? frame.index : null,
          done: false,
          at: Number.isFinite(frame.time) ? frame.time : now(),
        })
        return true
      })
      return true
    }

    if (frame.type === 'end') {
      enqueue(cell, () => settleSpeech(cell))
      return true
    }
    return false
  }

  /** One accepted manual cue -> `cue` event + saved mood/outfit state. */
  function acceptManualCue(cell, { callId = null, value = null, args = null, at = null } = {}) {
    if (!isObject(value) || value.accepted !== true) return null
    const key = textOf(callId) || textOf(value.cueId) || `cue-${at ?? now()}`
    if (cell.cueIds.has(key)) return null
    const applied = sanitizeCue(value.applied) || sanitizeCue(args)
    if (!applied) return null
    cell.cueIds.add(key)
    while (cell.cueIds.size > MAX_CUE_IDS) cell.cueIds.delete(cell.cueIds.values().next().value)

    const cueAt = Number.isFinite(at) ? at : now()
    cell.state.emotion = applied.emotion
    cell.state.intensity = applied.intensity
    if (applied.outfit !== 'keep') cell.state.outfit = applied.outfit
    cell.state.lastCue = { ...applied, at: cueAt }
    return emit(cell, EVENTS.cue, {
      id: key,
      turn: cell.turn,
      ...applied,
      source: 'manual',
      at: cueAt,
    })
  }

  function rememberToolCall(cell, callId, args, at) {
    const id = textOf(callId)
    if (!id) return
    cell.pendingTools.set(id, { args: isObject(args) ? args : null, at: Number.isFinite(at) ? at : now() })
    while (cell.pendingTools.size > MAX_PENDING_TOOLS) cell.pendingTools.delete(cell.pendingTools.keys().next().value)
  }

  function onToolCallEvent(cell, data, at) {
    if (!isObject(data) || data.name !== CUE_TOOL) return null
    rememberToolCall(cell, data.callId, parseMaybeJson(data.arguments), at)
    return true
  }

  function onToolResultEvent(cell, data, at) {
    if (!isObject(data)) return null
    const message = isObject(data.message) ? data.message : isObject(data.result) ? data.result : data
    const callId = textOf(message?.toolCallId) || textOf(message?.source?.callId) || textOf(data.callId)
    const pending = callId ? cell.pendingTools.get(callId) : null
    if (callId) cell.pendingTools.delete(callId)
    const content = message?.content
    const parsed = parseMaybeJson(blocksText(content)) || parseMaybeJson(message?.value) || null
    return acceptManualCue(cell, { callId, value: parsed, args: pending?.args ?? null, at: pending?.at ?? at })
  }

  function onSessionEvent(session, event) {
    if (!isObject(event) || typeof event.type !== 'string') return false
    if (isSubagentSession(session) || isSubagentSession(event?.session)) return false
    const sessionId = sessionIdOf(session) || sessionIdOf(event?.session) || sessionIdOf(event)
    if (!sessionId) return false
    if (isIgnored(sessionId)) return false
    const cell = cellOf(sessionId)
    if (Number.isInteger(event.seq) && event.seq > 0) {
      if (event.seq <= cell.lastEventSeq) return false
      cell.lastEventSeq = event.seq
    }
    const at = Number.isFinite(event.time) ? event.time : now()
    const data = isObject(event.data) ? event.data : {}

    switch (event.type) {
      case 'turn/start':
        enqueue(cell, async () => {
          if (cell.turnOpen && cell.turn === data.turn) return false
          if (cell.turnOpen) await closeTurn(cell, cell.turn, 'superseded')
          publishTurnStart(cell, data.turn, at)
          return true
        })
        return true
      case 'turn/end':
        enqueue(cell, () => closeTurn(cell, data.turn, data.reason?.kind ?? data.reason ?? null))
        return true
      case 'tool/call':
        enqueue(cell, () => onToolCallEvent(cell, data, at))
        return true
      case 'tool/result':
        enqueue(cell, () => onToolResultEvent(cell, data, at))
        return true
      case 'assistant/message': {
        // Durable settlement when the transient end frame was missed.
        const text = blocksText(data.message?.content)
        if (typeof text === 'string' && text.length > 0) {
          enqueue(cell, async () => {
            if (!cell.speech || cell.speech.done) return false
            if (cell.speech.text.length === 0) cell.speech.text = text
            await settleSpeech(cell)
            return true
          })
        }
        return true
      }
      default:
        return false
    }
  }

  /**
   * Optional direct path for a host that exposes tool completion as an event
   * (`exec` = tool execution, `result` = outcome). The session log path above is
   * the authoritative one; this just tolerates both shapes.
   */
  function onToolResult(exec, result) {
    if (!isObject(exec)) return null
    const call = isObject(exec.call) ? exec.call : isObject(exec.toolCall) ? exec.toolCall : null
    const name = textOf(exec.name) || textOf(call?.name) || textOf(result?.name)
    if (name !== CUE_TOOL) return null
    const sessionId =
      textOf(exec.sessionId) ||
      textOf(exec.agent?.session?.id) ||
      sessionIdOf(exec.session) ||
      sessionIdOf(result)
    if (!sessionId) return null
    if (isIgnored(sessionId)) return null
    const cell = cellOf(sessionId)
    const callId = textOf(exec.callId) || textOf(call?.id) || textOf(call?.callId) || textOf(result?.callId)
    const args = parseMaybeJson(call?.arguments ?? exec.arguments)
    const content = result?.content ?? result?.message?.content ?? exec.result?.content ?? null
    const value = isObject(result?.value) ? result.value : parseMaybeJson(blocksText(content))
    return acceptManualCue(cell, { callId, value, args, at: Number.isFinite(result?.at) ? result.at : null })
  }

  /** First frame for a newly connected surface: a snapshot, never history. */
  function hello(sessionId) {
    const id = textOf(sessionId) || activeSessionId || 'auto'
    const cell = cellOf(id)
    // P2: a companion/ignored hello answers with a snapshot but leaves the
    // stage following the main session.
    const owned = !isIgnored(cell.sessionId)
    cell.active = owned
    if (owned) activeSessionId = cell.sessionId
    return emit(cell, EVENTS.hello, {
      v: PROTOCOL_VERSION,
      sessionId: cell.sessionId,
      serverTime: now(),
      resync: false,
      limits: { cps: limits.cps, maskIntervalMs: limits.maskIntervalMs },
      state: publicState(cell),
    })
  }

  /** State snapshot for `hello`/`stateOf`; safe for unknown sessions. */
  function stateOf(sessionId) {
    const cell = sessions.get(textOf(sessionId) || activeSessionId || 'auto')
    if (cell) return publicState(cell)
    return { ...defaultState() }
  }

  /** Session the stage should follow (`auto`): the pinned one, else the last
   * owner that opened a turn. Companion/ignored sessions never become active. */
  function activeSession() {
    return pinnedId ?? activeSessionId
  }

  /** Resolve after every queued publish for every session has run (tests/shutdown). */
  function whenIdle() {
    return Promise.all([...sessions.values()].map(cell => cell.tail.catch(() => {}))).then(() => undefined)
  }

  return {
    onAssistantFrame,
    onSessionEvent,
    onToolResult,
    hello,
    stateOf,
    activeSession,
    whenIdle,
    // P2 §14: stage isolation controls the host bridge calls on start/stop.
    isCompanionSession: isCompanionSessionId,
    isIgnored,
    setPinnedSessionId,
    getPinnedSessionId: pinnedSession,
    setIgnoredSessionIds,
    addIgnoredSessionId,
    removeIgnoredSessionId,
    clearIgnoredSessionIds,
    ignoredSnapshot,
  }
}
