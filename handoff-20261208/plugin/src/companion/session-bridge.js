/**
 * Session bridge — one persistent companion session, fed by observations and
 * drained through `turn/end` only.
 *
 * Inbound: every observation that passes `policy.canDeliver()` becomes one
 * user-role message with `source.kind = 'live2d:observation'`. If the agent is
 * already running the message queues (max 2, 10 s TTL); it is never sent with
 * `steer` because we do not interrupt a turn.
 *
 * Outbound: `agent/assistant-stream` only accumulates text chunks. The single
 * publish point is `session/event.turn/end`, which is idempotent per turn id;
 * a turn that the owner took over (a real user message on the companion
 * session) is recorded but never spoken.
 *
 * `agents`, `sceneState`, `policy`, `bus`, `now` and `random` are injected, so
 * the whole bridge is testable without a live DSH host.
 */

import { randomUUID } from 'node:crypto'
import os from 'node:os'

import { createObservation, observationText, hasObservationMaterial } from './observation.js'
import { createReplyRouter } from './reply-router.js'
import { planFromRules } from '../../shared/plan.js'

const SESSION_DEFAULTS = Object.freeze({
  enabled: true,
  sessionId: 'live2d-companion-web',
  title: '大肥鱼·陪伴',
  provider: 'dsh-opencode-go',
  model: 'deepseek-v4.1-flash',
  reasoningEffort: 'low',
  // H21/W5b: no author path. An empty default means "her home is the user's
  // home directory"; the profile config may still pin `companion.session.cwd`.
  // The old default was the author's Linux checkout path, so a fresh install created the session in
  // a directory that does not exist on any other machine.
  cwd: '',
  queueMax: 2,
  queueTtlMs: 10_000,
  replyTimeoutMs: 90_000,
  // Human voice mode bypasses the agent, so her lines would never land in a
  // Session. `append` transcribes each published line into her home session as
  // one completed turn; `off` restores the pre-0.6.9 behaviour.
  transcript: 'append',
  // At most one transcript turn per window; lines inside it are merged.
  transcriptMinGapMs: 60_000,
})

const DENIED_TOOLS = Object.freeze(['live2d_perform', 'live2d_memory'])
const MAX_PUBLISHED_IDS = 256
const MAX_MEMORY_OBSERVATIONS = 8
const MAX_TRANSCRIPT_KEYS = 128
const TRANSCRIPT_MODES = new Set(['append', 'followup', 'off'])

/**
 * Host-injected user messages on the companion session. They are context, not
 * the owner taking over the keyboard, so they must not silence the turn.
 * Anything else (a real `user`, an RPC prompt, an unknown producer) marks the
 * turn external.
 */
const INJECTED_USER_KINDS = new Set([
  'live2d:observation',
  'runtime-context',
  'system-prompt',
  'model-selection',
  'working-directory',
  'tool-registry',
  'user-approval',
  'ptc-mode',
  'skill-invocation',
  'agent-message',
  'subagent-settled',
  'team-message',
  'user-question-reply',
  'goal',
  'plan-mode',
  'schedule',
  'session-reference',
  'compact-checkpoint',
  'cordis-host-runner',
  'webhook',
])

function isExternalUserMessage(message) {
  const kind = message?.source?.kind
  if (typeof kind !== 'string' || kind.length === 0) return true
  if (INJECTED_USER_KINDS.has(kind)) return false
  if (kind.startsWith('plugin:') || kind.startsWith('live2d:')) return false
  return true
}

function positiveOr(value, fallback) {
  const number = Number(value)
  return Number.isFinite(number) && number > 0 ? number : fallback
}

/**
 * Her home directory: the configured `companion.session.cwd`, else the user's
 * home. Exported for the test that used to pin the author's checkout path.
 * Returns `null` only when even the OS cannot name a home directory (then the
 * caller reports `cwd-unavailable` instead of creating a session at `/`).
 */
export function resolveSessionCwd(configured, { homedir = () => os.homedir() } = {}) {
  const text = typeof configured === 'string' ? configured.trim() : ''
  if (text) return text
  try {
    const home = String(homedir() || '').trim()
    return home || null
  } catch {
    return null
  }
}

function messageOf(error) {
  return String(error?.message || error)
}

export function createSessionBridge({
  agents,
  workspaces = null,
  sessionTitle = null,
  bus,
  policy,
  sceneState,
  config = {},
  logger = null,
  now = Date.now,
  sessionId = 'live2d-companion-web',
  voice = null,
  isMainBusy = null,
  getCall = null,
} = {}) {
  const clock = typeof now === 'function' ? now : Date.now
  const sessionConfig = { ...SESSION_DEFAULTS, ...(config.session ?? {}) }
  const targetId = sessionConfig.sessionId || sessionId
  const queueMax = Math.max(1, Math.floor(positiveOr(sessionConfig.queueMax, SESSION_DEFAULTS.queueMax)))
  const queueTtlMs = positiveOr(sessionConfig.queueTtlMs, SESSION_DEFAULTS.queueTtlMs)
  const replyTimeoutMs = positiveOr(sessionConfig.replyTimeoutMs, SESSION_DEFAULTS.replyTimeoutMs)
  const transcriptMode = TRANSCRIPT_MODES.has(sessionConfig.transcript)
    ? sessionConfig.transcript
    : SESSION_DEFAULTS.transcript
  const transcriptMinGapMs = Number.isFinite(Number(sessionConfig.transcriptMinGapMs))
    ? Math.max(0, Number(sessionConfig.transcriptMinGapMs))
    : SESSION_DEFAULTS.transcriptMinGapMs

  // One resolved cwd for the session, its workspace and every log line.
  const sessionCwd = resolveSessionCwd(sessionConfig.cwd)

  const router = createReplyRouter({ bus, sessionId: targetId, sceneState, policy, now: clock, logger })

  let status = 'idle'
  let handle = null
  let agent = null
  let owned = false
  let bound = false
  let error = null
  let startedAt = null
  let startPromise = null

  const disposers = []
  const ring = []
  const queue = []
  const publishedIds = new Map()
  const turn = { open: false, turn: null, startedAt: null, external: false, abandoned: false, attempts: new Map() }

  let lastTurnNumber = 0
  let pendingObservation = null
  let timeoutTimer = null
  let drainTimer = null

  let lastObservation = null
  let lastSpeech = null
  let lastSilent = null
  let lastExternalTurn = null
  let lastExternalUserAt = null
  // 节拍模式（说话间隔 > 0）里，classic 路径最近一次「替这一拍投递」的时刻。
  // 会话路径不能每秒重投同一条观察，投递失败也要等下一拍再试，不能刷屏。
  let cadenceAttemptAt = null

  let turns = 0
  let published = 0
  let externalTurns = 0
  let timeoutCount = 0
  let duplicatePublishes = 0
  let queueDropped = 0
  let queueExpired = 0

  // Voice path (companion.voice.mode='human'): one direct LLM call per
  // observation, published as beats with a text-matched cue.
  let voiceInFlight = false
  let voiceTurn = 0
  let voicePublished = 0
  let voiceDropped = 0
  let voiceFailures = 0

  // Transcript path (human mode): her published lines become real turns in the
  // home Session, so the DSH sidebar shows content and `blank` clears. Lines
  // are coalesced into at most one turn per `transcriptMinGapMs`.
  let workspaceAttached = false
  let workspaceRetryTimer = null
  let workspaceAttempts = 0
  let transcriptTurn = null
  let transcriptTimer = null
  let transcriptPending = null
  let transcriptWriting = false
  const transcriptKeys = new Map()
  const transcript = {
    turns: 0,
    appended: 0,
    merged: 0,
    skipped: 0,
    failures: 0,
    lastAt: null,
    lastError: null,
  }

  function warn(message, detail) {
    try {
      logger?.warn?.(message, detail)
    } catch {
      // A broken logger must never take the bridge down.
    }
  }

  function clearTimer(name) {
    const timer = name === 'timeout' ? timeoutTimer : drainTimer
    if (timer) clearTimeout(timer)
    if (name === 'timeout') timeoutTimer = null
    else drainTimer = null
  }

  function buildAgentOptions() {
    const options = {}
    for (const key of ['provider', 'model', 'reasoningEffort']) {
      if (sessionConfig[key] != null && sessionConfig[key] !== '') options[key] = sessionConfig[key]
    }
    return options
  }

  // ------------------------------------------------------------------ outbound

  function collectText() {
    let text = ''
    for (const entry of turn.attempts.values()) text += entry.text
    return text
  }

  function armTimeout() {
    clearTimer('timeout')
    if (!(replyTimeoutMs > 0)) return
    timeoutTimer = setTimeout(() => {
      timeoutTimer = null
      if (!turn.open) return
      timeoutCount += 1
      turn.abandoned = true
      turn.open = false
      turn.attempts.clear()
      lastSilent = { reason: 'timeout', at: clock() }
      warn(`companion turn timed out after ${replyTimeoutMs} ms; partial reply dropped`)
      if (sessionConfig.cancelOnTimeout && typeof agent?.cancel === 'function') {
        try {
          agent.cancel()
        } catch (cancelError) {
          warn('companion agent.cancel failed', cancelError)
        }
      }
    }, replyTimeoutMs)
    timeoutTimer.unref?.()
  }

  function openTurn(turnNumber = null) {
    const explicit = Number.isInteger(turnNumber)
    if (turn.open) {
      if (explicit && turn.turn !== turnNumber) {
        turn.turn = turnNumber
        lastTurnNumber = Math.max(lastTurnNumber, turnNumber)
      }
      return
    }
    turn.open = true
    turn.abandoned = false
    turn.external = false
    turn.startedAt = clock()
    turn.attempts.clear()
    if (explicit) {
      turn.turn = turnNumber
      lastTurnNumber = Math.max(lastTurnNumber, turnNumber)
    } else {
      lastTurnNumber += 1
      turn.turn = lastTurnNumber
    }
    armTimeout()
  }

  function resetTurn() {
    clearTimer('timeout')
    turn.open = false
    turn.abandoned = false
    turn.external = false
    turn.turn = null
    turn.startedAt = null
    turn.attempts.clear()
  }

  function isPublished(id) {
    return publishedIds.has(id)
  }

  function markPublished(id) {
    publishedIds.set(id, true)
    while (publishedIds.size > MAX_PUBLISHED_IDS) publishedIds.delete(publishedIds.keys().next().value)
  }

  function finishTurn(turnNumber = null, eventAt = null) {
    clearTimer('timeout')
    const stamp = Number.isFinite(eventAt) ? eventAt : clock()
    const number = Number.isInteger(turnNumber) ? turnNumber : turn.turn

    if (!turn.open) {
      if (turn.abandoned) {
        turn.abandoned = false
        return { published: false, reason: 'timeout' }
      }
      return { published: false, reason: 'no-turn' }
    }

    const text = collectText().trim()
    const observation = pendingObservation
    pendingObservation = null
    const external = turn.external

    turn.open = false
    turn.attempts.clear()
    turns += 1

    if (text.length === 0) {
      lastSilent = { reason: 'empty', at: stamp }
      return { published: false, reason: 'empty' }
    }

    if (external) {
      externalTurns += 1
      lastExternalTurn = { turn: number, at: stamp }
      return { published: false, reason: 'external' }
    }

    const verdict = policy.canSpeak({
      intensity: Number.isFinite(observation?.intensity) ? observation.intensity : 5,
      hash: typeof observation?.hash === 'string' ? observation.hash : null,
      at: stamp,
    })
    if (!verdict.ok) {
      lastSilent = { reason: verdict.reason, at: stamp }
      return { published: false, reason: verdict.reason, waitUntil: verdict.waitUntil }
    }

    const id = `sp-c-${targetId}:${number}`
    if (isPublished(id)) {
      duplicatePublishes += 1
      return { published: false, reason: 'duplicate-id' }
    }

    const result = router.handleTurn({ turn: number, text, at: stamp, source: 'companion', observation })
    if (!result.published) {
      lastSilent = { reason: result.reason, at: stamp }
      return result
    }

    markPublished(id)
    published += 1
    policy.recordSpoken({
      source: 'companion',
      text,
      hash: typeof observation?.hash === 'string' ? observation.hash : null,
      at: stamp,
      channel: 'text',
    })
    lastSpeech = { id, text, at: stamp, turn: number }
    lastSilent = null
    return result
  }

  function onAssistantFrame(payload = {}) {
    const who = payload?.agent
    if (who?.id && who.id !== targetId) return
    const frame = payload?.frame
    if (!frame || typeof frame !== 'object') return
    const attemptId = typeof frame.attemptId === 'string' ? frame.attemptId : 'default'

    if (frame.type === 'start') {
      if (!turn.open) openTurn(Number.isInteger(frame.turn) ? frame.turn : null)
      turn.attempts.set(attemptId, { text: '' })
      return
    }
    if (frame.type === 'end') {
      if (frame.outcome?.kind === 'abandoned') turn.attempts.delete(attemptId)
      return
    }
    if (frame.type !== 'chunk') return
    if (!turn.open) return
    const chunk = frame.chunk
    if (!chunk || chunk.type !== 'text-delta' || typeof chunk.text !== 'string' || chunk.text.length === 0) return
    const entry = turn.attempts.get(attemptId)
    if (entry) entry.text += chunk.text
    else turn.attempts.set(attemptId, { text: chunk.text })
  }

  function onSessionEvent(session, event) {
    // Events we append ourselves for the transcript are already-published
    // lines; feeding them back into the classic turn machine would count a
    // phantom turn and read empty assistant-stream text.
    if (transcriptWriting) return
    if (!event || typeof event.type !== 'string') return
    const id = session?.id ?? session?.sessionId
    if (typeof id === 'string' && id !== targetId) return
    const data = event.data && typeof event.data === 'object' ? event.data : {}

    switch (event.type) {
      case 'turn/start':
        openTurn(Number.isInteger(data.turn) ? data.turn : null)
        return
      case 'user/message': {
        // DSH's `user/message` event data IS the message (not `{message}`);
        // tolerate the wrapped shape too, and never treat the event envelope
        // as a source-less message.
        const message = data.message && typeof data.message === 'object' ? data.message : data
        if (isExternalUserMessage(message)) {
          turn.external = true
          lastExternalUserAt = Number.isFinite(event.time) ? event.time : clock()
        }
        return
      }
      case 'turn/end':
        finishTurn(Number.isInteger(data.turn) ? data.turn : null, Number.isFinite(event.time) ? event.time : clock())
        scheduleDrain()
        return
      default:
        return
    }
  }

  function onAgentStatus(payload = {}) {
    const who = payload?.agent
    if (who?.id && who.id !== targetId) return
    if (payload?.status === 'idle') scheduleDrain()
  }

  function bind(agentCtx) {
    if (bound || !agentCtx || typeof agentCtx.on !== 'function') return
    bound = true
    for (const [name, listener] of [
      ['agent/assistant-stream', onAssistantFrame],
      ['session/event', onSessionEvent],
      ['agent/status', onAgentStatus],
    ]) {
      try {
        const off = agentCtx.on(name, listener)
        if (typeof off === 'function') disposers.push(off)
      } catch (offError) {
        warn(`companion: failed to listen for ${name}`, offError)
      }
    }
  }

  function setup(agentCtx) {
    try {
      const restrict = agentCtx?.tools?.restrict
      if (typeof restrict === 'function') {
        const off = restrict.call(agentCtx.tools, { deny: [...DENIED_TOOLS] })
        if (typeof off === 'function') disposers.push(off)
      } else {
        warn('companion setup: tools.restrict is unavailable; live2d_perform stays visible')
      }
    } catch (restrictError) {
      warn('companion setup: tools.restrict failed', restrictError)
    }

    bind(agentCtx)
  }

  // ------------------------------------------------------------------- inbound

  function rememberObservation(observation) {
    lastObservation = observation
    ring.push(observation)
    while (ring.length > MAX_MEMORY_OBSERVATIONS) ring.shift()
  }

  /**
   * 节拍读数：策略是唯一口径（`policy.cadenceAt`），bridge 不自己算间隔。
   * `lastSpokenAt` 用来区分「这一拍之后到来的观察」和上一拍已经说过的旧观察。
   */
  function cadenceSnapshot(at) {
    const stamp = Number.isFinite(at) ? at : clock()
    let cadence = null
    try {
      cadence = typeof policy?.cadenceAt === 'function' ? policy.cadenceAt(stamp) : null
    } catch {
      cadence = null
    }
    if (!cadence || typeof cadence !== 'object') {
      cadence = { enabled: false, dueAt: null, due: false }
    }
    let lastSpokenAt = null
    if (cadence.enabled === true) {
      try {
        const value = policy?.snapshot?.()?.lastSpokenAt
        lastSpokenAt = Number.isFinite(value) ? value : null
      } catch {
        lastSpokenAt = null
      }
    }
    return {
      enabled: cadence.enabled === true,
      dueAt: Number.isFinite(cadence.dueAt) ? cadence.dueAt : null,
      due: cadence.due === true,
      lastSpokenAt,
    }
  }

  /**
   * 这一拍可以拿来开口的观察：最近一条带材料（画面 / 页面 / 前台 / 音乐）的，
   * 且必须比上次成功发布更新 —— 上一拍已经说过的画面不算「可用的观察」。
   */
  function latestUsableObservation(afterAt) {
    const floor = Number.isFinite(afterAt) ? afterAt : -Infinity
    for (let index = ring.length - 1; index >= 0; index -= 1) {
      const observation = ring[index]
      if (!observation || !hasObservationMaterial(observation)) continue
      const stamp = Number.isFinite(observation.at) ? observation.at : 0
      if (stamp <= floor) continue
      return observation
    }
    return null
  }

  function record(observation) {
    if (!observation || typeof observation !== 'object') return
    rememberObservation(observation)
    try {
      policy.recordObservation(observation, { at: Number.isFinite(observation.at) ? observation.at : clock() })
    } catch (recordError) {
      warn('companion policy.recordObservation failed', recordError)
    }
  }

  function scheduleDrain() {
    if (drainTimer) return
    drainTimer = setTimeout(() => {
      drainTimer = null
      drainOne()
    }, 0)
    drainTimer.unref?.()
  }

  function drainOne() {
    if (queue.length === 0) return
    if (agent?.status === 'running' || turn.open) return
    const stamp = clock()
    while (queue.length > 0) {
      const entry = queue.shift()
      if (stamp - entry.at > queueTtlMs) {
        queueExpired += 1
        continue
      }
      deliver(entry.message, entry.observation)
      return
    }
  }

  function deliver(message, observation) {
    pendingObservation = observation ?? null
    openTurn(null)
    try {
      agent.followup(message)
    } catch (followupError) {
      warn('companion agent.followup failed', followupError)
      lastSilent = { reason: 'followup-failed', at: clock() }
      pendingObservation = null
      resetTurn()
      return false
    }
    return true
  }

  /**
   * Public: hand one observation to the companion session (or just record it).
   *
   * `options.at` 用来在「重投一条旧观察」时把**闸门**判定放到当前时刻：节拍心跳
   * 拿的是 14 秒前采到的那条观察，但它讨论的是现在这一拍，所以不能按观察自己的
   * 时间戳去过旧的闸门（那会被「重复画面 / 骰子」拦下）。不传时沿用观察的 `at`。
   */
  function submit(raw, { at: gateAt } = {}) {
    let observation = raw
    if (!observation || typeof observation !== 'object' || !observation.id || !observation.hash) {
      observation = createObservation(raw ?? {})
    }
    const voiceReady = Boolean(voice && typeof voice.speak === 'function' && voice.available?.() === true)
    if (!sessionConfig.enabled && !voiceReady) {
      return { accepted: false, reason: 'disabled', observationId: observation.id }
    }

    const at = Number.isFinite(gateAt)
      ? gateAt
      : (Number.isFinite(observation.at) ? observation.at : clock())
    let sceneChanged = false
    try {
      const change = sceneState.observe({
        scene: observation.scene,
        confidence: observation.sceneConfidence,
        at,
        source: observation.source === 'browser' ? 'browser' : observation.source === 'manual' ? 'manual' : 'classifier',
      })
      sceneChanged = Boolean(change?.changed)
    } catch (sceneError) {
      warn('companion sceneState.observe failed', sceneError)
    }

    // Human voice mode does not need the long-lived companion session: the
    // utterance is generated with its own prompt + ledger. Keep the session
    // path for `mode:'classic'` and as a fallback when the voice engine is not
    // configured.
    if (voiceReady) return submitVoice(observation, { at, sceneChanged })

    if (status !== 'ready' || !agent) {
      record(observation)
      return {
        accepted: false,
        reason: status === 'failed' ? 'failed' : status === 'disabled' ? 'disabled' : 'not-ready',
        observationId: observation.id,
        sceneChanged,
      }
    }

    const verdict = policy.canDeliver(observation, { sceneChanged, at })
    if (!verdict.ok) {
      record(observation)
      return { accepted: false, reason: verdict.reason, observationId: observation.id, sceneChanged }
    }

    const text = observationText(observation, { recent: ring.slice(-5), now: clock })
    const message = {
      id: `obs-${randomUUID()}`,
      role: 'user',
      content: [{ type: 'text', text }],
      source: { kind: 'live2d:observation', form: 'notice', summary: '观察' },
    }

    rememberObservation(observation)
    try {
      policy.recordObservation(observation, { at })
    } catch (recordError) {
      warn('companion policy.recordObservation failed', recordError)
    }

    if (agent.status === 'running' || turn.open) {
      queue.push({ message, observation, at: clock() })
      while (queue.length > queueMax) {
        queue.shift()
        queueDropped += 1
      }
      return { accepted: true, reason: 'queued', observationId: observation.id, sceneChanged, queue: queue.length }
    }

    const delivered = deliver(message, observation)
    return {
      accepted: delivered,
      reason: delivered ? 'ok' : 'followup-failed',
      observationId: observation.id,
      sceneChanged,
    }
  }

  // ------------------------------------------------------------------- voice

  function submitVoice(observation, { at, sceneChanged }) {
    rememberObservation(observation)
    try {
      policy.recordObservation(observation, { at })
    } catch (recordError) {
      warn('companion policy.recordObservation failed', recordError)
    }
    if (voiceInFlight) {
      voiceDropped += 1
      lastSilent = { reason: 'voice-busy', at }
      return { accepted: false, reason: 'voice-busy', observationId: observation.id, sceneChanged }
    }
    // Budget/DND/quiet gates are checked *before* the model call: a blocked
    // turn should not waste a request, and the ledger must only record lines
    // that were actually allowed to be spoken.
    const verdict = policy.canSpeak({
      intensity: Number.isFinite(Number(observation.intensity)) ? Number(observation.intensity) : 5,
      hash: observation.hash,
      at,
    })
    if (!verdict.ok) {
      lastSilent = { reason: verdict.reason, at }
      return { accepted: false, reason: verdict.reason, observationId: observation.id, sceneChanged }
    }
    // 节拍模式：这一刻已经到点 → 这句是「必须说出口的一拍」，不给导演沉默的机会。
    void runVoice(observation, { at, cadence: cadenceSnapshot(at).due })
    return { accepted: true, reason: 'voice', observationId: observation.id, sceneChanged }
  }

  function mainBusy() {
    try {
      return typeof isMainBusy === 'function' ? isMainBusy() === true : false
    } catch {
      return false
    }
  }

  /**
   * Wait for the main reply stream to settle, so a companion bubble can never
   * overwrite the middle of an assistant answer (old A7 bug). Gives up after
   * `maxMs`; the caller drops the line instead of publishing a mixed bubble.
   */
  async function waitForIdle({ maxMs = 20000, stepMs = 500 } = {}) {
    const attempts = Math.max(1, Math.ceil(maxMs / stepMs))
    for (let i = 0; i < attempts; i += 1) {
      if (!mainBusy()) return true
      await new Promise(resolve => {
        const timer = setTimeout(resolve, stepMs)
        timer.unref?.()
      })
    }
    return !mainBusy()
  }

  async function runVoice(observation, { at, cadence = false }) {
    if (voiceInFlight) return
    voiceInFlight = true
    try {
      let call = null
      try {
        call = typeof getCall === 'function' ? getCall() : null
      } catch {
        call = null
      }
      const result = await voice.speak({
        observation,
        mode: call && call.state === 'active' ? 'call' : 'watch',
        call: call && call.state === 'active'
          ? { active: true, since: Number.isFinite(call.startedAt) ? call.startedAt : null }
          : null,
        passion: typeof policy.passion === 'function' ? policy.passion() : 'normal',
        cadence: cadence === true,
        at,
        commit: false,
      })
      if (!result || !result.ok) {
        voiceFailures += 1
        lastSilent = { reason: `voice:${result?.reason || 'failed'}`, at: clock() }
        return
      }
      if (result.silent) {
        // 到点的一拍没有说话材料时导演会返回这个原因：状态里要能看出「为什么没说」。
        const reason = cadence === true && result.reason === 'cadence-no-observation'
          ? 'cadence-no-observation'
          : 'voice-silent'
        lastSilent = { reason, at: clock() }
        return
      }
      const idle = await waitForIdle()
      if (!idle) {
        voiceDropped += 1
        lastSilent = { reason: 'main-busy', at: clock() }
        return
      }
      // 说话间隔是硬规则：模型调用和等主回复都会花时间，发布前再过一遍闸门，
      // 任何一句都不会落在间隔里。
      const gate = policy.canSpeak({
        intensity: Number.isFinite(result.intensity) ? result.intensity : 5,
        hash: typeof observation?.hash === 'string' ? observation.hash : null,
        at: clock(),
      })
      if (!gate.ok) {
        voiceDropped += 1
        lastSilent = { reason: gate.reason, at: clock() }
        return
      }
      const plan = typeof planFromRules === 'function'
        ? planFromRules(result.text, result.emotion ? { emotion: result.emotion } : {})
        : null
      const published = router.handleTurn({
        turn: ++voiceTurn,
        text: result.text,
        at: clock(),
        source: 'companion',
        emotion: result.emotion || null,
        intensity: result.intensity ?? null,
        beats: result.beats || null,
        plan,
      })
      if (!published || !published.published) {
        voiceDropped += 1
        lastSilent = { reason: published?.reason || 'publish-failed', at: clock() }
        return
      }
      // Only after the stage accepted the line does the ledger claim it.
      let committed = true
      try {
        const receipt = voice.commit?.(result)
        if (receipt && receipt.ok === false) {
          committed = false
          warn('companion voice commit rejected the line', receipt.reason || receipt)
        }
      } catch (commitError) {
        committed = false
        warn('companion voice commit failed', commitError)
      }
      // The same line becomes one completed turn in her home Session, so DSH's
      // sidebar shows her conversation and `blank` clears. Best-effort only:
      // a transcript failure must never block speaking.
      if (committed) queueTranscript(observation, result.text, clock())
      policy.recordSpoken({
        source: 'companion',
        text: result.text,
        hash: typeof observation?.hash === 'string' ? observation.hash : null,
        at: clock(),
        channel: 'text',
      })
      voicePublished += 1
      lastSpeech = {
        id: published.speech?.id || null,
        text: result.text,
        at: clock(),
        turn: voiceTurn,
        emotion: result.emotion || null,
      }
      lastSilent = null
    } catch (error) {
      voiceFailures += 1
      lastSilent = { reason: 'voice-error', at: clock() }
      warn('companion voice turn failed', error)
    } finally {
      voiceInFlight = false
    }
  }

  // ------------------------------------------------------------------- cadence

  /**
   * 节拍模式的一拍（runtime 每秒调用一次；测试可以直接调用）。
   *
   * 「说话间隔」> 0 时，从上次成功发布起每过 N 秒必须说一句：
   *
   *   - 没开节拍 / 还没到点 / 正在说 / 已停止 → 什么都不做（返回原因）；
   *   - 到点了，但没有任何**可用观察**（屏幕层关了、采集或视觉挂了、
   *     上一拍之后没再看到新东西）→ 不凭空编，记
   *     `lastSilent.reason = 'cadence-no-observation'`；
   *   - 有观察，但用户显式关了（静音 / 安静时段 / 安静档 / 硬 DND）→
   *     照旧拦住，并把真实原因写进 `lastSilent`；
   *   - 有观察 → 用最近的那一条立刻开口：voice 模式直接生成一句；
   *     classic 模式把这条观察再投一次（`canDeliver` 的节拍分支会放行）。
   *
   * @returns {{ok:boolean, reason:string, dueAt:number|null, observationId?:string, waitUntil?:number|null}}
   */
  function cadenceTick({ at } = {}) {
    const stamp = Number.isFinite(at) ? at : clock()
    if (status === 'stopped') return { ok: false, reason: 'stopped', dueAt: null }
    const cadence = cadenceSnapshot(stamp)
    if (!cadence.enabled) return { ok: false, reason: 'cadence-off', dueAt: null }
    if (!cadence.due) return { ok: false, reason: 'not-due', dueAt: cadence.dueAt }
    if (voiceInFlight) return { ok: false, reason: 'inflight', dueAt: cadence.dueAt }

    // 用户显式关掉的（静音 / 安静时段 / 安静档 / 硬 DND）先报：这是「为什么没说」
    // 里最该被看见的那一条。节拍模式下这个闸门不会看强度 / 预算。
    const gate = policy.canSpeak({ intensity: 5, hash: null, at: stamp })
    if (!gate.ok) {
      lastSilent = { reason: gate.reason, at: stamp }
      return { ok: false, reason: gate.reason, waitUntil: gate.waitUntil, dueAt: cadence.dueAt }
    }

    const observation = latestUsableObservation(cadence.lastSpokenAt)
    if (!observation) {
      lastSilent = { reason: 'cadence-no-observation', at: stamp }
      return { ok: false, reason: 'cadence-no-observation', dueAt: cadence.dueAt }
    }

    const voiceReady = Boolean(voice && typeof voice.speak === 'function' && voice.available?.() === true)
    if (voiceReady) {
      void runVoice(observation, { at: stamp, cadence: true })
      return { ok: true, reason: 'cadence', observationId: observation.id, dueAt: cadence.dueAt }
    }

    // classic 会话路径：不能每秒重投同一条观察。上一轮还开着 → 等它结束；
    // 投递失败（模型这轮没给字）→ 等下一个间隔再试，别把节拍变成刷屏。
    if (turn.open || agent?.status === 'running') {
      return { ok: false, reason: 'inflight', dueAt: cadence.dueAt }
    }
    let gapMs = 0
    try {
      gapMs = Math.max(0, Number(policy?.config?.minGapSec) * 1000) || 0
    } catch {
      gapMs = 0
    }
    if (cadenceAttemptAt !== null && gapMs > 0 && stamp - cadenceAttemptAt < gapMs) {
      return { ok: false, reason: 'retry-wait', dueAt: cadence.dueAt }
    }
    cadenceAttemptAt = stamp
    const outcome = submit(observation, { at: stamp })
    if (!outcome || outcome.accepted === false) {
      const reason = outcome?.reason || 'cadence-failed'
      lastSilent = { reason, at: stamp }
      return { ok: false, reason, observationId: observation.id, dueAt: cadence.dueAt }
    }
    return { ok: true, reason: 'cadence', observationId: observation.id, dueAt: cadence.dueAt }
  }

  /** The owner's chat text → the shared ledger (continuity across A and C). */
  function noteUserMessage({ text, at, sessionId: sourceSession = null, isReply = null } = {}) {
    if (!voice || typeof voice.noteUser !== 'function') return { ok: false, reason: 'unavailable' }
    try {
      return voice.noteUser({ text, at, sessionId: sourceSession, isReply })
    } catch (error) {
      warn('companion voice noteUser failed', error)
      return { ok: false, reason: 'error' }
    }
  }

  function setVoiceMode(mode, options = {}) {
    try {
      if (voice && typeof voice.setMode === 'function') return voice.setMode(mode, options)
    } catch (error) {
      warn('companion voice setMode failed', error)
    }
    return null
  }

  function noteCall(meta = {}) {
    try {
      if (voice && typeof voice.noteCall === 'function') return voice.noteCall(meta)
    } catch (error) {
      warn('companion voice noteCall failed', error)
    }
    return null
  }

  function voiceSnapshot() {
    try {
      return typeof voice?.snapshot === 'function' ? voice.snapshot() : { mode: 'classic' }
    } catch {
      return { mode: 'classic' }
    }
  }

  // --------------------------------------------------------------- transcript

  function transcriptState() {
    return {
      mode: transcriptMode,
      turns: transcript.turns,
      appended: transcript.appended,
      merged: transcript.merged,
      skipped: transcript.skipped,
      failures: transcript.failures,
      pending: transcriptPending ? transcriptPending.lines.length : 0,
      lastAt: transcript.lastAt,
      lastError: transcript.lastError,
      workspace: workspaceAttached ? 'joined' : 'missing',
    }
  }

  function sessionOf(agentCtx) {
    const candidate = agentCtx?.session ?? agentCtx ?? null
    return candidate && typeof candidate.append === 'function' ? candidate : null
  }

  function maxTurnInSession(session) {
    let high = 0
    const log = Array.isArray(session?.log) ? session.log : []
    for (const event of log) {
      if (event?.type !== 'turn/start') continue
      const value = Number(event.data?.turn)
      if (Number.isInteger(value) && value > high) high = value
    }
    return high
  }

  /** `[观察] …` for the transcript's user message; never the owner's raw chat. */
  function transcriptObservationText(observation) {
    try {
      return observationText(observation, { recent: ring.slice(-5), now: clock })
    } catch {
      return typeof observation?.comment === 'string' ? observation.comment : '[观察]'
    }
  }

  function clearTranscriptTimer() {
    if (transcriptTimer) clearTimeout(transcriptTimer)
    transcriptTimer = null
  }

  function scheduleTranscriptFlush(waitMs) {
    if (transcriptTimer) return
    transcriptTimer = setTimeout(() => {
      transcriptTimer = null
      flushTranscript()
    }, Math.max(0, waitMs))
    transcriptTimer.unref?.()
  }

  /**
   * Append one completed turn (turn/start → user/message → assistant/message →
   * step/end → turn/end) to the companion Session. The event shapes mirror
   * `dsh-deepseek-chat-import`; `Session.append([[type, data, opts], …])`
   * validates and publishes the batch atomically.
   */
  function flushTranscript() {
    clearTranscriptTimer()
    const pending = transcriptPending
    if (!pending || pending.lines.length === 0) return false
    // Never interleave with a classic turn: keep the buffer and retry shortly.
    if (turn.open) {
      scheduleTranscriptFlush(1000)
      return false
    }
    transcriptPending = null
    const session = sessionOf(agent)
    if (!session) {
      transcript.skipped += pending.lines.length
      transcript.lastError = 'session-unavailable'
      warnOnce('companion transcript: no live Session to append to; lines stay in the ledger only')
      return false
    }
    const last = Number(transcriptTurn)
    const high = Math.max(maxTurnInSession(session), Number.isInteger(last) ? last : 0)
    const turnNumber = high + 1
    const text = pending.lines.join('\n').trim()
    const observationTextValue = pending.observations.map(transcriptObservationText).join('\n').trim()
    if (!text) {
      transcript.skipped += pending.lines.length
      return false
    }
    const stamp = Number.isFinite(pending.at) ? pending.at : clock()
    const events = [
      ['turn/start', { turn: turnNumber }],
      ['step/start', { turn: turnNumber, step: 1 }],
      // `user/message` data IS the message (no turn/step wrapper); DSH validates
      // this shape when the Session is reloaded from persistence.
      ['user/message', {
        id: `obs-${randomUUID()}`,
        role: 'user',
        content: [{ type: 'text', text: observationTextValue || '[观察]' }],
        source: { kind: 'live2d:observation', form: 'notice', summary: '观察' },
      }, { surfaceOp: 'append' }],
      ['assistant/message', {
        turn: turnNumber,
        step: 1,
        message: {
          id: `sp-transcript-${targetId}:${turnNumber}`,
          role: 'assistant',
          content: [{ type: 'text', text }],
          source: {
            kind: 'model',
            provider: String(sessionConfig.provider || SESSION_DEFAULTS.provider),
            model: String(sessionConfig.model || SESSION_DEFAULTS.model),
          },
        },
        stream: [],
      }, { surfaceOp: 'append' }],
      ['step/end', { turn: turnNumber, step: 1 }],
      ['turn/end', { turn: turnNumber, reason: { kind: 'completed' } }],
    ]
    transcriptWriting = true
    try {
      session.append(events)
    } catch (error) {
      transcript.failures += 1
      transcript.lastError = messageOf(error)
      warn('companion transcript append failed', error)
      return false
    } finally {
      transcriptWriting = false
    }
    transcriptTurn = turnNumber
    transcript.turns += 1
    transcript.appended += pending.lines.length
    transcript.merged += Math.max(0, pending.lines.length - 1)
    transcript.lastAt = stamp
    transcript.lastError = null
    return true
  }

  function queueTranscript(observation, text, at) {
    if (transcriptMode !== 'append') return false
    if (typeof text !== 'string' || text.trim().length === 0) {
      transcript.skipped += 1
      return false
    }
    if (turn.open) {
      transcript.skipped += 1
      return false
    }
    const hash = typeof observation?.hash === 'string' ? observation.hash : ''
    // Dedupe on the observation identity (`hash` + its `at`), not on wall time:
    // re-delivering the same observation later must not duplicate the turn.
    const observedAt = Number.isFinite(observation?.at)
      ? observation.at
      : (Number.isFinite(at) ? at : clock())
    const stamp = Number.isFinite(at) ? at : clock()
    const key = `${hash}:${observedAt}`
    if (transcriptKeys.has(key)) {
      transcript.skipped += 1
      return false
    }
    transcriptKeys.set(key, stamp)
    while (transcriptKeys.size > MAX_TRANSCRIPT_KEYS) transcriptKeys.delete(transcriptKeys.keys().next().value)

    const pending = transcriptPending ?? { observations: [], lines: [], at: stamp }
    pending.observations.push(observation)
    pending.lines.push(text.trim())
    transcriptPending = pending

    const last = Number.isFinite(transcript.lastAt) ? transcript.lastAt : 0
    const wait = transcriptMinGapMs > 0 ? Math.max(0, last + transcriptMinGapMs - clock()) : 0
    if (wait <= 0) return flushTranscript()
    scheduleTranscriptFlush(wait)
    return true
  }

  const warned = new Set()
  function warnOnce(message) {
    if (warned.has(message)) return
    warned.add(message)
    warn(message)
  }
  if (transcriptMode === 'followup') {
    warnOnce('companion.session.transcript="followup" is not implemented yet; no transcript is written (use "append")')
  }

  // --------------------------------------------------------------- lifecycle

  /**
   * Register her home Session in the Workspace that owns `session.cwd`. DSH
   * only attaches sessions created through the UI's `session.create`, so a
   * plugin-created session stays invisible/ungrouped until we do this.
   * Idempotent: an already-attached session is a no-op, and every failure is
   * only a warning.
   */
  function workspaceRegistry() {
    try {
      return typeof workspaces === 'function' ? workspaces() : workspaces
    } catch {
      return null
    }
  }

  /** The Workspace service may mount after the companion starts; retry a few times. */
  function scheduleWorkspaceRetry() {
    if (workspaceAttached || workspaceRetryTimer) return
    if (workspaceAttempts >= 12) return
    workspaceRetryTimer = setTimeout(() => {
      workspaceRetryTimer = null
      void joinWorkspace()
    }, 15_000)
    workspaceRetryTimer.unref?.()
  }

  async function joinWorkspace() {
    workspaceAttempts += 1
    const registry = workspaceRegistry()
    if (!registry || typeof registry.resolveByPath !== 'function') {
      scheduleWorkspaceRetry()
      return { ok: false, reason: 'workspaces-unavailable' }
    }
    if (!sessionCwd) {
      return { ok: false, reason: 'cwd-unavailable' }
    }
    try {
      const workspace = await registry.resolveByPath(sessionCwd)
      if (!workspace || typeof workspace.attachSession !== 'function') {
        scheduleWorkspaceRetry()
        return { ok: false, reason: 'workspace-not-found' }
      }
      await workspace.attachSession(targetId)
      workspaceAttached = true
      workspaceAttempts = 0
      if (workspaceRetryTimer) {
        clearTimeout(workspaceRetryTimer)
        workspaceRetryTimer = null
      }
      return { ok: true }
    } catch (error) {
      workspaceAttached = false
      warn(`companion: session ${targetId} did not join the workspace at ${sessionCwd}`, error)
      scheduleWorkspaceRetry()
      return { ok: false, reason: 'attach-failed' }
    }
  }

  function finishStart() {
    status = 'ready'
    startedAt = clock()
    error = null
    try {
      const session = agent?.session ?? agent
      if (sessionTitle && typeof sessionTitle.rename === 'function') {
        const result = sessionTitle.rename(session, sessionConfig.title)
        if (result && typeof result.catch === 'function') {
          result.catch(renameError => warn('companion session title rename failed', renameError))
        }
      }
    } catch (renameError) {
      warn('companion session title rename failed', renameError)
    }
  }

  function attach(nextAgent) {
    agent = nextAgent ?? null
    // An existing live Agent (plugin reload/HMR) already has a scoped context;
    // register the scene section + tool restriction there too, otherwise the
    // resumed bridge would talk without its per-session rules.
    if (agent && !bound && agent.ctx) setup(agent.ctx)
  }

  async function runStart() {
    if (!sessionConfig.enabled) {
      status = 'disabled'
      return false
    }
    status = 'starting'
    error = null

    const agentOptions = buildAgentOptions()

    try {
      const existing = agents?.get?.(targetId)
      if (existing) {
        owned = false
        attach(existing)
        if (!agent) {
          status = 'failed'
          error = 'companion session is already registered but has no agent'
          return false
        }
        finishStart()
        await joinWorkspace()
        return true
      }
    } catch (getError) {
      warn('companion agents.get failed; continuing with resume', getError)
    }

    let resumed = null
    try {
      resumed = await agents.resume({ resumeSessionId: targetId, agentOptions, setup })
    } catch (resumeError) {
      warn('companion resume failed; creating a new session', resumeError)
      resumed = null
    }

    if (!resumed) {
      try {
        resumed = await agents.create({ sessionId: targetId, meta: { cwd: sessionCwd }, agentOptions, setup })
      } catch (createError) {
        status = 'failed'
        error = `companion session create failed: ${messageOf(createError)}`
        warn('companion session create failed; bridge stays down', createError)
        return false
      }
    }

    owned = true
    handle = resumed ?? null
    attach(resumed?.agent ?? resumed)
    if (!agent) {
      status = 'failed'
      error = 'companion session was created without an agent'
      return false
    }
    finishStart()
    // A plugin-created session is not registered by DSH itself; put it in the
    // workspace that owns `session.cwd` so it groups under that directory.
    await joinWorkspace()
    return true
  }

  function start() {
    if (status === 'ready') return Promise.resolve(true)
    if (status === 'failed' || status === 'disabled') return Promise.resolve(false)
    if (status === 'starting') return startPromise ?? Promise.resolve(false)
    startPromise = runStart()
      .catch(startError => {
        status = 'failed'
        error = `companion session start failed: ${messageOf(startError)}`
        warn('companion session start failed', startError)
        return false
      })
      .finally(() => {
        startPromise = null
      })
    return startPromise
  }

  async function stop() {
    clearTimer('timeout')
    clearTimer('drain')
    // A queued line is still worth recording before the handle is disposed.
    try { flushTranscript() } catch {}
    clearTranscriptTimer()
    if (workspaceRetryTimer) {
      clearTimeout(workspaceRetryTimer)
      workspaceRetryTimer = null
    }
    queue.length = 0
    pendingObservation = null
    resetTurn()
    while (disposers.length > 0) {
      const dispose = disposers.pop()
      try {
        dispose?.()
      } catch (disposeError) {
        warn('companion listener dispose failed', disposeError)
      }
    }
    bound = false
    if (owned && handle && typeof handle.dispose === 'function') {
      try {
        await handle.dispose()
      } catch (disposeError) {
        warn('companion session dispose failed', disposeError)
      }
    }
    handle = null
    agent = null
    owned = false
    status = 'stopped'
  }

  function setDnd(patch, options = {}) {
    // The caller's source matters: a background browser saying "not
    // fullscreen" must not erase the shell's foreground fullscreen fact.
    return policy.setDnd(patch, options)
  }

  function muteFor(ms, reason = 'user') {
    return policy.muteFor(ms, reason)
  }

  function unmute() {
    return policy.unmute()
  }

  function setScene(scene, meta = {}) {
    return sceneState.set(scene, meta)
  }

  function snapshot() {
    return {
      ok: status === 'ready',
      status,
      sessionId: targetId,
      title: sessionConfig.title,
      startedAt,
      error,
      scene: sceneState.snapshot(),
      policy: policy.snapshot(),
      queue: { length: queue.length, max: queueMax, ttlMs: queueTtlMs, dropped: queueDropped, expired: queueExpired },
      lastObservation,
      lastSpeech: lastSpeech ? { ...lastSpeech } : null,
      lastSilent: lastSilent ? { ...lastSilent } : null,
      // 节拍读数：形状与 policy.snapshot().cadence 一致，设置页/状态接口只看这一处。
      cadence: (() => {
        const cadence = cadenceSnapshot(clock())
        return { enabled: cadence.enabled, dueAt: cadence.dueAt, due: cadence.due }
      })(),
      lastExternalTurn: lastExternalTurn ? { ...lastExternalTurn } : null,
      // In human mode every spoken line is transcribed as one Session turn, so
      // `turns > 0` now means "she has talked", not only "classic turn ended".
      turns: turns + transcript.turns,
      published: published + voicePublished,
      externalTurns,
      workspace: { attached: workspaceAttached },
      voice: {
        ...voiceSnapshot(),
        turns: voiceTurn,
        published: voicePublished,
        dropped: voiceDropped,
        failures: voiceFailures,
        inFlight: voiceInFlight,
        transcript: transcriptState(),
      },
      timeoutCount,
      duplicatePublishes,
      lastExternalUserAt,
    }
  }

  return {
    start,
    stop,
    submit,
    record,
    // 节拍模式（说话间隔 > 0）：runtime 每秒推一拍，到点用最近的观察说一句。
    cadenceTick,
    joinWorkspace,
    flushTranscript,
    noteUserMessage,
    setVoiceMode,
    noteCall,
    voiceSnapshot,
    setScene,
    setDnd,
    muteFor,
    unmute,
    snapshot,
    get status() {
      return status
    },
    get sessionId() {
      return targetId
    },
    get agent() {
      return agent
    },
  }
}
