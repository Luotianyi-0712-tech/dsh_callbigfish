/**
 * Voice engine — one utterance, generated on purpose.
 *
 * Old path: an observation packet became a user message in a long-lived
 * companion session; whatever the agent wrote at `turn/end` was spoken. That
 * path could not see the owner's replies, could not continue a thread, and its
 * prompt was a scene-rule matrix.
 *
 * New path (this module, `companion.voice.mode = 'human'`):
 *
 *   observation → director (what kind of turn) → prompt (voice card + ledger
 *   digest + moment) → ctx.llm.stream → JSON beats → humanize → router
 *
 * The engine never throws into the caller: a broken model call degrades to
 * `{ok:false}` and the caller keeps the old path / stays silent.
 */

import { createDialogueLedger } from './ledger.js'
import { planAct } from './director.js'
import { buildVoicePrompt } from './prompt.js'
import { parseVoiceReply } from './reply.js'
import { moodFor } from './emotion.js'
import { registerViolations } from './humanize.js'

export const VOICE_DEFAULTS = Object.freeze({
  mode: 'classic',
  temperature: 0.9,
  maxTokens: 320,
  timeoutMs: 6000,
  retryOnBadStyle: 1,
  maxBeats: 2,
})

const RETRY_NOTE = [
  '上一版被退回了：有书面腔或者太长。',
  '重写这一句：像随口说的，短，允许不完整；不要列表、不要总结、不要解释；总共不超过两句。',
].join('\n')

/**
 * 节拍重写提示：`silent` 不是合法答案。用户把间隔设成 N 秒，这一拍必须开口。
 */
const CADENCE_RETRY_NOTE = [
  '上一版被退回了：这一轮是到点的一拍，必须开口。',
  '重写这一句：说此刻具体看到的某个东西，短，像随口说的；不要 silent，不要空 beats，不要解释。',
].join('\n')

function objectOf(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {}
}

function positiveOr(value, fallback) {
  const number = Number(value)
  return Number.isFinite(number) && number > 0 ? number : fallback
}

/** `companion.voice` with `companion.session` as the route fallback. */
export function resolveVoiceConfig(config = {}) {
  const root = objectOf(config)
  const companion = objectOf(root.companion)
  const voice = objectOf(companion.voice)
  const session = objectOf(companion.session)
  const planner = objectOf(root.planner)
  return {
    ...VOICE_DEFAULTS,
    ...voice,
    provider: voice.provider || session.provider || planner.provider || null,
    model: voice.model || session.model || planner.model || null,
    reasoningEffort: voice.reasoningEffort ?? session.reasoningEffort ?? planner.reasoningEffort ?? null,
    timeoutMs: positiveOr(voice.timeoutMs, VOICE_DEFAULTS.timeoutMs),
    maxTokens: positiveOr(voice.maxTokens, VOICE_DEFAULTS.maxTokens),
    retryOnBadStyle: Number.isFinite(Number(voice.retryOnBadStyle))
      ? Math.max(0, Math.min(2, Math.round(Number(voice.retryOnBadStyle))))
      : VOICE_DEFAULTS.retryOnBadStyle,
    maxBeats: Math.max(1, Math.min(3, Math.round(positiveOr(voice.maxBeats, VOICE_DEFAULTS.maxBeats)))),
    mode: voice.mode === 'human' ? 'human' : 'classic',
  }
}

async function collectText(stream) {
  let out = ''
  for await (const chunk of stream) {
    if (!chunk || typeof chunk !== 'object') continue
    if (chunk.type === 'text-delta' && typeof chunk.text === 'string') out += chunk.text
    else if (chunk.type === 'error') throw chunk.error || new Error('llm stream error chunk')
  }
  return out
}

function withDeadline(promise, ms, onTimeout) {
  let timer
  const timeout = new Promise((resolve, reject) => {
    timer = setTimeout(() => reject(Object.assign(new Error('voice timeout'), { code: 'VOICE_TIMEOUT' })), ms)
  })
  return Promise.race([promise, timeout]).finally(() => {
    clearTimeout(timer)
    if (typeof onTimeout === 'function') onTimeout()
  })
}

function textOf(value, max = 200) {
  if (typeof value !== 'string') return ''
  const trimmed = value.replace(/\s+/g, ' ').trim()
  return trimmed.length > max ? trimmed.slice(0, max) : trimmed
}

/**
 * @param {object} options
 * @param {object} [options.ctx] host context (provides `llm`)
 * @param {object} [options.llm] explicit LLM service (tests)
 * @param {object} [options.config] full plugin config
 * @param {object} [options.ledger] an existing ledger (runtime shares one)
 * @param {object|null} [options.logger]
 * @param {() => number} [options.now]
 * @param {(event:object)=>void} [options.onEvent] evidence hook
 */
export function createVoiceEngine({
  ctx = null,
  llm = null,
  config = {},
  ledger = null,
  logger = null,
  now = Date.now,
  onEvent = null,
} = {}) {
  const clock = typeof now === 'function' ? now : () => now
  const cfg = resolveVoiceConfig(config)
  const companionCfg = objectOf(objectOf(config).companion)
  const ledgerCfg = objectOf(objectOf(companionCfg.voice).ledger)
  const memoryDir = objectOf(config).memoryDir
  const stateDir = objectOf(objectOf(config).desktop).stateDir
  const ledgerPath = typeof ledgerCfg.path === 'string' && ledgerCfg.path.trim()
    ? ledgerCfg.path.trim()
    : null
  const store = ledger || createDialogueLedger({
    file: ledgerPath,
    dir: ledgerPath ? null : (typeof memoryDir === 'string' && memoryDir ? memoryDir : (typeof stateDir === 'string' ? stateDir : null)),
    now: clock,
    config: ledgerCfg,
    logger,
  })

  let inFlight = null
  let calls = 0
  let failures = 0
  let silences = 0
  let retries = 0
  let lastLatencyMs = 0
  let lastError = null

  function llmOf() {
    if (llm && typeof llm.stream === 'function') return llm
    try {
      if (ctx && typeof ctx.get === 'function') {
        const service = ctx.get('llm')
        if (service && typeof service.stream === 'function') return service
      }
    } catch {
      /* optional service */
    }
    try {
      const service = ctx?.llm
      if (service && typeof service.stream === 'function') return service
    } catch {
      /* optional property */
    }
    return null
  }

  function available() {
    return Boolean(cfg.mode === 'human' && cfg.provider && cfg.model && llmOf())
  }

  function emit(event) {
    if (typeof onEvent !== 'function') return
    try {
      onEvent(event)
    } catch {
      /* evidence logging must never break a turn */
    }
  }

  async function requestOnce({ system, messages }) {
    const service = llmOf()
    if (!service) throw new Error('no-llm')
    const route = { provider: cfg.provider, model: cfg.model }
    if (cfg.reasoningEffort) route.reasoningEffort = cfg.reasoningEffort
    const controller = new AbortController()
    const stream = service.stream({
      ...route,
      system,
      messages,
      temperature: cfg.temperature,
      maxTokens: cfg.maxTokens,
      signal: controller.signal,
    })
    return withDeadline(collectText(stream), cfg.timeoutMs, () => {
      try {
        controller.abort()
      } catch {
        /* already aborted */
      }
    })
  }

  /**
   * Generate one utterance.
   *
   * @param {object} input
   * @param {object} [input.observation]
   * @param {'watch'|'call'|'banter'} [input.mode]
   * @param {string} [input.act] override the director
   * @param {{active?:boolean,since?:number}|null} [input.call]
   * @param {boolean} [input.ownerReplied]
   * @param {boolean} [input.cadence] 到点必说的一拍（陪伴设置里「说话间隔」> 0）
   * @param {number} [input.at]
   */
  async function speak({
    observation = null,
    mode = 'watch',
    act = null,
    threadHint = null,
    call = null,
    ownerReplied = null,
    passion = 'normal',
    cadence = false,
    at,
    commit = true,
  } = {}) {
    const stamp = Number.isFinite(at) ? at : clock()
    const beat = cadence === true
    if (cfg.mode !== 'human') return { ok: false, reason: 'classic-mode' }
    if (!available()) return { ok: false, reason: 'unavailable' }
    if (inFlight) return { ok: false, reason: 'busy' }

    const decide = act
      ? { act, reason: 'forced', threadHint }
      : planAct({ observation, ledger: store, call, now: () => stamp, replyWindowMs: cfg.replyWindowMs, passion, cadence: beat })
    const replies = ownerReplied === true || ownerReplied === false
      ? { replied: ownerReplied }
      : { replied: Boolean(store.lastUser?.repliedToHer) }

    if (decide.act === 'silent') {
      silences += 1
      store.noteSilent({ at: stamp, reason: decide.reason })
      emit({ at: new Date(stamp).toISOString(), ok: true, silent: true, act: 'silent', reason: decide.reason, latencyMs: 0 })
      return { ok: true, silent: true, act: 'silent', reason: decide.reason }
    }

    const digest = store.digest({ at: stamp, call })
    const prompt = buildVoicePrompt({
      mode,
      act: decide.act,
      threadHint: decide.threadHint || threadHint,
      observation,
      digest,
      ownerReplied: replies.replied,
      call,
      passion,
      cadence: beat,
      now: () => stamp,
    })

    calls += 1
    const startedAt = clock()
    inFlight = (async () => {
      let raw = ''
      let parsed = null
      let attempts = 0
      const maxAttempts = 1 + cfg.retryOnBadStyle
      while (attempts < maxAttempts) {
        attempts += 1
        const messages = attempts === 1
          ? prompt.messages
          : [...prompt.messages, { role: 'user', content: [{ type: 'text', text: beat ? CADENCE_RETRY_NOTE : RETRY_NOTE }] }]
        try {
          raw = await requestOnce({ system: prompt.system, messages })
        } catch (error) {
          lastError = String(error?.message || error)
          return { ok: false, reason: `llm:${lastError}` }
        }
        parsed = parseVoiceReply(raw, { maxBeats: cfg.maxBeats })
        // 节拍里「不说」不是合法答案：当成坏稿重写一次，而不是悄悄漏掉一拍。
        const bad = !parsed.ok || (parsed.violations && parsed.violations.length > 0) || (beat && parsed.silent === true)
        if (!bad) break
        if (attempts < maxAttempts) retries += 1
      }
      if (!parsed || !parsed.ok) {
        lastError = parsed?.reason || 'parse-failed'
        return { ok: false, reason: lastError, raw }
      }
      if (beat && parsed.silent === true) {
        lastError = 'cadence-silent'
        return { ok: false, reason: lastError, raw }
      }
      if (parsed.silent) {
        silences += 1
        store.noteSilent({ at: stamp, reason: 'model-silent' })
        return { ok: true, silent: true, act: decide.act, raw }
      }
      // Keep the newline between beats: the stage turns it into a 200 ms breath.
      const text = typeof parsed.text === 'string' ? parsed.text.trim().slice(0, 120) : ''
      const remaining = registerViolations(text)
      if (remaining.length > 0) {
        lastError = `register:${remaining.join(',')}`
        return { ok: false, reason: lastError, raw }
      }
      const mood = moodFor(text)
      const emotion = parsed.emotion || mood.emotion
      const intensity = Number.isFinite(parsed.intensity) ? parsed.intensity : mood.intensity
      const utterance = {
        text,
        at: stamp,
        mode,
        emotion,
        thread: parsed.thread || (decide.threadHint ? { action: 'continue', topic: decide.threadHint } : null),
        bit: parsed.bit || null,
      }
      // When the caller publishes first, the ledger must not claim a line that
      // never reached the stage: `commit:false` returns a pending utterance and
      // `commit(result)` writes it after a successful publish.
      const written = commit ? store.noteSpoken(utterance) : { ok: true, pending: true }
      const latencyMs = Math.max(0, clock() - startedAt)
      lastLatencyMs = latencyMs
      return {
        ok: true,
        silent: false,
        act: decide.act,
        reason: decide.reason,
        beats: parsed.beats,
        text,
        emotion,
        intensity,
        thread: parsed.thread || null,
        bit: parsed.bit || null,
        latencyMs,
        attempts,
        raw,
        pending: written.pending === true,
        written: written.ok !== false,
        utterance,
      }
    })()

    try {
      const result = await inFlight
      if (!result.ok) {
        failures += 1
        emit({
          at: new Date(stamp).toISOString(),
          ok: false,
          act: decide.act,
          reason: result.reason,
          latencyMs: Math.max(0, clock() - startedAt),
        })
      } else {
        emit({
          at: new Date(stamp).toISOString(),
          ok: true,
          silent: result.silent === true,
          act: decide.act,
          reason: result.reason,
          chars: result.text?.length || 0,
          emotion: result.emotion || null,
          latencyMs: result.latencyMs || Math.max(0, clock() - startedAt),
          attempts: result.attempts || 1,
        })
      }
      return result
    } finally {
      inFlight = null
    }
  }

  /** Persist an utterance returned by `speak({commit:false})` after publish. */
  function commit(result = {}) {
    if (!result || result.ok !== true || result.silent === true) return { ok: false, reason: 'not-an-utterance' }
    const utterance = result.utterance && typeof result.utterance === 'object' ? result.utterance : result
    if (!utterance.text) return { ok: false, reason: 'empty' }
    return store.noteSpoken({
      text: utterance.text,
      at: utterance.at,
      mode: utterance.mode,
      emotion: utterance.emotion,
      thread: utterance.thread,
      bit: utterance.bit,
    })
  }

  function noteUser(input = {}) {
    return store.noteUser(input)
  }

  function noteCall(input = {}) {
    return store.noteCall(input)
  }

  function setMode(mode, options = {}) {
    return store.setMode(mode, options)
  }

  /**
   * 陪伴设置里「自选模型」：换掉她说话的路由，下一句就生效。
   * 只接受完整的 `{provider, model}`；`reasoningEffort` 留空表示不指定。
   */
  function setRoute(route = {}) {
    const provider = typeof route?.provider === 'string' && route.provider.trim() ? route.provider.trim() : null
    const model = typeof route?.model === 'string' && route.model.trim() ? route.model.trim() : null
    if (!provider || !model) return { ok: false, reason: 'route-required' }
    const effort = typeof route.reasoningEffort === 'string' && route.reasoningEffort.trim()
      ? route.reasoningEffort.trim()
      : null
    cfg.provider = provider
    cfg.model = model
    cfg.reasoningEffort = effort
    return { ok: true, route: { provider, model, reasoningEffort: effort } }
  }

  function snapshot() {
    const ledger = store.snapshot()
    return {
      mode: cfg.mode,
      available: available(),
      route: { provider: cfg.provider, model: cfg.model, reasoningEffort: cfg.reasoningEffort },
      // Summary only: the wire snapshot must never carry the owner's chat text.
      ledger: {
        mode: ledger.mode,
        file: ledger.file,
        recentCount: ledger.recentCount,
        threadCount: ledger.threadCount,
        lastSpokenAt: ledger.lastSpoken ? ledger.lastSpoken.at : null,
        lastUserAt: ledger.lastUser ? ledger.lastUser.at : null,
        counters: ledger.counters ? { ...ledger.counters } : null,
      },
      stats: { calls, failures, silences, retries, lastLatencyMs, lastError },
    }
  }

  function close() {
    try {
      store.close()
    } catch {
      /* best effort */
    }
  }

  return {
    available,
    speak,
    commit,
    noteUser,
    noteCall,
    setMode,
    setRoute,
    digest: (options = {}) => store.digest(options),
    snapshot,
    close,
    get config() {
      return { ...cfg }
    },
    get ledger() {
      return store
    },
  }
}
