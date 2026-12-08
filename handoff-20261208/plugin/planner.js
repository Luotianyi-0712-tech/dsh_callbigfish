/**
 * N4B Host-side performance planner.
 *
 * Turns one finished assistant reply into a performance plan by asking the
 * session's own LLM for a beat list, then handing it to the shared normalizer.
 * Every failure path returns a deterministic rules plan instead of throwing:
 * the renderer must never wait on the director.
 *
 * Contract (see docs/N4-NV-PLAN.md §C and docs/PERFORMANCE-PLAN.md):
 *   plan(text, {sessionId, signal, provider, model}) ->
 *     { plan, planSource: 'llm'|'rules', latencyMs, reason?, rules, cached? }
 *   `plan` is the LLM plan when it validated; `null` when the LLM answered but
 *   the answer was unusable (spec: 不覆盖/非法 → plan:null + rules)。
 *   `rules` is always the deterministic plan so the client never stalls.
 */
import { createHash } from 'node:crypto'
import { LIMITS } from './contract.js'
import { PLANNER_SCHEMA_VERSION, parsePlannerResponse, beatsToPlan } from './planner-schema.js'
import { PLANNER_PROMPT_VERSION, buildPlannerMessages } from './planner-prompt.js'

export const PLANNER_VERSION = 1

export const PLANNER_DEFAULTS = {
  timeoutMs: 1200,
  minIntervalMs: 2000,
  cacheSize: 64,
  temperature: 0.2,
  maxTokens: 900,
  maxBeats: 6,
  /** Judge budget for the whole `plan()` call, including the rules fallback. */
  softDeadlineMs: 1400,
}

const TIMEOUT = 'planner-timeout'

let sharedPromise = null

/**
 * Lazily load the shared rules module owned by the Speech Agent.
 * Missing file is not fatal: the planner degrades to "rules unavailable" and
 * reports `reason: 'shared-missing'` instead of throwing at import time.
 * @returns {Promise<{planFromRules?: Function, normalizePlan?: Function, PLAN_VERSION?: number}|null>}
 */
export function loadSharedPlan() {
  if (!sharedPromise) {
    sharedPromise = import('./shared/plan.js').then(
      mod => (mod && typeof mod.planFromRules === 'function' ? mod : null),
      () => null,
    )
  }
  return sharedPromise
}

/** sha256 over the inputs that can change the plan for one reply. */
export function planCacheKey({ text, provider, model, promptVersion = PLANNER_PROMPT_VERSION }) {
  return createHash('sha256')
    .update(`${PLANNER_VERSION}\u0000${PLANNER_SCHEMA_VERSION}\u0000${promptVersion}\u0000${provider || ''}\u0000${model || ''}\u0000${text}`)
    .digest('hex')
}

/** Map any thrown value onto a stable fallback reason. */
export function classifyPlannerFailure(error) {
  const code = String(error?.code || '').toUpperCase()
  const message = String(error?.message || error || '')
  const name = String(error?.name || '')
  if (code === 'ABORT_ERR' || name === 'AbortError' || /planner-timeout|aborted|timeout/i.test(`${code} ${message}`)) {
    return 'timeout'
  }
  if (/429|RATE_LIMIT|QUOTA|速率|额度|too many requests/i.test(`${code} ${message}`)) return 'rate-limit'
  if (/AUTH|401|403|api.?key/i.test(`${code} ${message}`)) return 'auth'
  return 'error'
}

function pickRoute(config = {}, opts = {}, fromSession = null) {
  const planner = config.planner && typeof config.planner === 'object' ? config.planner : {}
  const provider = opts.provider || planner.provider || fromSession?.provider || config.provider || null
  const model = opts.model || planner.model || fromSession?.model || config.model || null
  const reasoningEffort = opts.reasoningEffort || planner.reasoningEffort || fromSession?.reasoningEffort
  if (!provider || !model) return null
  return reasoningEffort ? { provider, model, reasoningEffort } : { provider, model }
}

/**
 * Best-effort read of the current session's route.
 * DSH exposes a session log whose latest `request/header` carries
 * `header.config.{provider,model}`; shapes differ between versions, so every
 * probe is defensive and a miss simply means "use rules".
 */
function routeFromSession(ctx, sessionId) {
  if (!ctx || !sessionId) return null
  const candidates = [
    () => ctx.session?.get?.(sessionId),
    () => ctx.sessions?.get?.(sessionId),
    () => ctx.session?.load?.(sessionId),
    () => ctx.agents?.get?.(sessionId),
  ]
  for (const probe of candidates) {
    let session
    try {
      session = probe()
    } catch {
      continue
    }
    if (!session) continue
    const configs = [
      session.header?.config,
      session.lastHeader?.config,
      session.requestHeader?.config,
      session.state?.header?.config,
      session.agent?.header?.config,
    ]
    for (const cfg of configs) {
      if (cfg && typeof cfg.provider === 'string' && typeof cfg.model === 'string') {
        return { provider: cfg.provider, model: cfg.model, ...(cfg.reasoningEffort ? { reasoningEffort: cfg.reasoningEffort } : {}) }
      }
    }
  }
  return null
}

/** Collect assistant text from a `text-delta` stream. */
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
  const timeout = new Promise((_, reject) => {
    // Do NOT unref: with only an unref'd timer pending, Node drains the event
    // loop and exits instead of letting the deadline fire (caught in tests).
    timer = setTimeout(() => reject(Object.assign(new Error('planner timeout'), { code: TIMEOUT, name: 'TimeoutError' })), ms)
  })
  return Promise.race([promise, timeout]).finally(() => {
    clearTimeout(timer)
    if (typeof onTimeout === 'function') onTimeout()
  })
}

/**
 * @param {object} deps
 * @param {object} [deps.ctx] Host context providing `ctx.llm` and (optionally) session access.
 * @param {object} [deps.config] plugin config; `config.planner` = {provider, model, timeoutMs, ...}
 * @param {() => number} [deps.now] injectable clock (tests)
 * @param {Function} [deps.shared] injected shared/plan.js (tests); defaults to lazy import
 * @param {(event: object) => void} [deps.onEvent] optional evidence logger
 */
export function createPlanner({ ctx, config = {}, now = () => Date.now(), shared, onEvent, logger } = {}) {
  const plannerCfg = { ...PLANNER_DEFAULTS, ...(config.planner || {}) }
  const cache = new Map()
  const lastBySession = new Map()
  const stats = { calls: 0, llmCalls: 0, cacheHits: 0, fallbacks: 0, throttled: 0, lastLatencyMs: 0 }

  const emit = (event) => {
    try { onEvent?.(event) } catch { /* evidence logging must never break a reply */ }
  }

  async function getShared() {
    if (shared) return shared
    return loadSharedPlan()
  }

  async function rulesFor(text, reason) {
    const mod = await getShared()
    if (!mod || typeof mod.planFromRules !== 'function') {
      return { plan: null, rules: null, reason: reason || 'shared-missing' }
    }
    let rules = null
    try {
      rules = mod.planFromRules(text, { version: PLAN_VERSION_OF(mod) })
    } catch {
      rules = null
    }
    return { plan: null, rules, reason: reason || 'rules' }
  }

  function cacheGet(key) {
    if (!cache.has(key)) return null
    const value = cache.get(key)
    cache.delete(key)
    cache.set(key, value)
    return value
  }

  function cacheSet(key, value) {
    if (cache.has(key)) cache.delete(key)
    cache.set(key, value)
    while (cache.size > plannerCfg.cacheSize) cache.delete(cache.keys().next().value)
  }

  async function callLlm(text, route, { sessionId, signal, maxBeats }) {
    if (!ctx?.llm || typeof ctx.llm.stream !== 'function') {
      return { ok: false, reason: 'no-llm' }
    }
    const { system, messages } = buildPlannerMessages({ text, maxBeats })
    const controller = new AbortController()
    const onAbort = () => controller.abort(signal?.reason)
    if (signal) {
      if (signal.aborted) controller.abort(signal.reason)
      else signal.addEventListener('abort', onAbort, { once: true })
    }
    const options = {
      ...route,
      system,
      messages,
      temperature: plannerCfg.temperature,
      maxTokens: plannerCfg.maxTokens,
      signal: controller.signal,
      ...(sessionId ? { sessionId } : {}),
    }
    try {
      stats.llmCalls += 1
      const raw = await withDeadline(collectText(ctx.llm.stream(options)), plannerCfg.timeoutMs, () => controller.abort())
      return { ok: true, raw }
    } catch (error) {
      return { ok: false, reason: classifyPlannerFailure(error) }
    } finally {
      if (signal) signal.removeEventListener?.('abort', onAbort)
    }
  }

  async function plan(text, opts = {}) {
    const startedAt = now()
    stats.calls += 1
    const source = typeof text === 'string' ? text : ''
    const sessionId = typeof opts.sessionId === 'string' ? opts.sessionId : null
    const finish = (payload) => {
      const latencyMs = Math.max(0, now() - startedAt)
      stats.lastLatencyMs = latencyMs
      const result = { ...payload, latencyMs }
      emit({ at: new Date(startedAt).toISOString(), sessionId, chars: source.length, planSource: result.planSource, reason: result.reason || null, latencyMs, cached: !!result.cached })
      return result
    }

    if (!source.trim()) {
      return finish({ plan: null, planSource: 'rules', rules: null, reason: 'empty-text' })
    }

    const route = pickRoute(config, opts, routeFromSession(ctx, sessionId))
    const rules = await rulesFor(source, 'rules')

    // No route configured → rules only, no provider round trip.
    if (!route) {
      stats.fallbacks += 1
      return finish({ plan: rules.rules, planSource: 'rules', rules: rules.rules, reason: rules.reason === 'rules' ? 'no-route' : rules.reason })
    }

    // One LLM request per session per window.
    if (sessionId) {
      const last = lastBySession.get(sessionId)
      if (typeof last === 'number' && startedAt - last < plannerCfg.minIntervalMs) {
        stats.throttled += 1
        stats.fallbacks += 1
        return finish({ plan: rules.rules, planSource: 'rules', rules: rules.rules, reason: 'throttled' })
      }
      lastBySession.set(sessionId, startedAt)
    }

    const key = planCacheKey({ text: source, provider: route.provider, model: route.model })
    const cached = cacheGet(key)
    if (cached) {
      stats.cacheHits += 1
      return finish({ plan: cached.plan, planSource: 'llm', rules: rules.rules, cached: true })
    }

    const reply = await callLlm(source, route, { sessionId, signal: opts.signal, maxBeats: plannerCfg.maxBeats })
    if (!reply.ok) {
      stats.fallbacks += 1
      return finish({ plan: rules.rules, planSource: 'rules', rules: rules.rules, reason: reply.reason })
    }

    const parsed = parsePlannerResponse(reply.raw)
    if (!parsed.ok) {
      stats.fallbacks += 1
      return finish({
        plan: null,
        planSource: 'rules',
        rules: rules.rules,
        reason: parsed.reason,
        ...(plannerCfg.debug ? { rawPreview: String(reply.raw || '').slice(0, 1200) } : {}),
      })
    }

    const mod = await getShared()
    if (!mod || typeof mod.normalizePlan !== 'function') {
      stats.fallbacks += 1
      return finish({ plan: null, planSource: 'rules', rules: rules.rules, reason: 'shared-missing' })
    }

    let normalized = null
    try {
      normalized = mod.normalizePlan(beatsToPlan(parsed.value, source), source, { version: PLAN_VERSION_OF(mod) })
    } catch {
      normalized = null
    }
    if (!normalized) {
      stats.fallbacks += 1
      return finish({ plan: null, planSource: 'rules', rules: rules.rules, reason: 'uncovered-or-invalid' })
    }

    cacheSet(key, { plan: normalized })
    return finish({ plan: normalized, planSource: 'llm', rules: rules.rules })
  }

  function PLAN_VERSION_OF(mod) {
    return Number.isInteger(mod?.PLAN_VERSION) ? mod.PLAN_VERSION : 1
  }

  return {
    plan,
    stats: () => ({ ...stats, cacheSize: cache.size }),
    clear: () => {
      cache.clear()
      lastBySession.clear()
      stats.calls = 0
      stats.llmCalls = 0
      stats.cacheHits = 0
      stats.fallbacks = 0
      stats.throttled = 0
      stats.lastLatencyMs = 0
    },
    config: plannerCfg,
  }
}
