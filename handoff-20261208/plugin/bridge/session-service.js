/**
 * R10 P2-A · bound-session service (host side).
 *
 * One "陪伴会话" at a time. The binding is a small `bind.json` (`0600`) in the
 * desktop state dir so a host restart keeps the same Session; the session data
 * itself is read from DSH's `sessionController` (`list()` + projections +
 * `modelCatalog()`) and cached for `cacheMs` (5 s per the frozen contract) so
 * the desktop's 1 Hz poll never asks the host to re-list every second.
 *
 * Contract: CONTRACTS-P2P3.md §P2-A.
 *   GET  /session            -> {ok, bound, session|null}
 *   GET  /session/candidates -> {ok, sessions:[{sessionId,title,updatedAt,status}]}
 *   POST /session/bind       -> {ok, session} | 404 session-not-found
 *   POST /session/select     -> {ok, session} | 503 model-selection-unavailable
 *
 * The service never throws for a missing controller: without an injectable
 * `sessionController` every call answers `unavailable`, so the plugin still
 * boots in tests and bare hosts.
 */

import {
  chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync,
} from 'node:fs'
import path from 'node:path'

export const SESSION_CACHE_MS = 5000
/** §lead-fix: every host API call is bounded; a hung list() must never hang a route. */
export const SESSION_API_TIMEOUT_MS = 2000
/** After this many consecutive failed refreshes the list is skipped for the window. */
export const SESSION_CIRCUIT_AFTER = 2
export const SESSION_CIRCUIT_MS = 60_000
/**
 * Discovery is opt-in (`desktop.session.discover`, default false): on Windows
 * `sessionQuery.listSessions` can block the event loop for seconds, so the pet
 * follows the DSH client's active chat (auto-bind) instead of listing sessions.
 * When explicitly enabled, one failed refresh opens a 5-minute circuit.
 */
export const SESSION_DISCOVER_DEFAULT = false
export const SESSION_DISCOVER_CIRCUIT_AFTER = 1
export const SESSION_DISCOVER_CIRCUIT_MS = 5 * 60_000
/** 模型目录单独缓存：设置页要选模型，但它不该逼着宿主去 `list()` 会话。 */
export const SESSION_CATALOG_CACHE_MS = 60_000
const BIND_FILE = 'bind.json'
const MAX_TITLE = 120
const TIMEOUT_HISTORY = 20

function text(value, max = MAX_TITLE) {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (!trimmed) return null
  return trimmed.length > max ? trimmed.slice(0, max) : trimmed
}

function selectionOf(value) {
  if (!value || typeof value !== 'object') return null
  const provider = text(value.provider, 80)
  const model = text(value.model, 120)
  if (!provider || !model) return null
  return {
    provider,
    model,
    reasoningEffort: text(value.reasoningEffort, 40),
  }
}

/** A persisted `bind.json` model selection (`{provider,model}` node optional). */
function modelSelectionOf(value) {
  return selectionOf(value && typeof value === 'object' ? value.model : null)
}

/** Title from the session's `title` projection, with a stable fallback. */
export function titleOf(item) {
  const projected = text(item?.projections?.values?.title)
  if (projected) return projected
  const direct = text(item?.title)
  if (direct) return direct
  return text(item?.sessionId) || '未命名会话'
}

/**
 * Effective model selection for one session: the projection's pending
 * `next` wins over `lastUsed`, then the catalog default.
 */
export function selectionFor(item, catalog = null) {
  const projection = item?.projections?.values?.modelSelection
  const chosen = selectionOf(projection?.next) || selectionOf(projection?.lastUsed)
  if (chosen) return chosen
  const fallback = selectionOf(catalog?.default)
  return fallback || null
}

/** Normalise one `sessionController.list()` row into the frozen session shape. */
export function normalizeSession(item, { catalog = null, hostId = null } = {}) {
  const selection = selectionFor(item, catalog)
  return {
    sessionId: item?.sessionId || item?.id || null,
    title: titleOf(item),
    hostId: hostId || null,
    model: selection ? { provider: selection.provider, model: selection.model } : null,
    reasoningEffort: selection?.reasoningEffort ?? null,
    status: item?.running === true ? 'running' : 'idle',
    lastMessageAt: Number.isFinite(item?.updatedAt) ? item.updatedAt : null,
    updatedAt: Number.isFinite(item?.updatedAt) ? item.updatedAt : null,
    agentAvailable: item?.agentAvailable === true,
  }
}

/** Trim the host model catalog to the fields the selector needs. */
export function normalizeCatalog(catalog) {
  if (!catalog || typeof catalog !== 'object') return null
  const groups = Array.isArray(catalog.groups) ? catalog.groups : []
  return {
    default: selectionOf(catalog.default),
    groups: groups.map(group => ({
      id: String(group?.id || ''),
      name: String(group?.name || group?.id || ''),
      models: (Array.isArray(group?.models) ? group.models : []).map(model => ({
        id: String(model?.id || ''),
        name: String(model?.name || model?.id || ''),
        reasoning: model?.reasoning && typeof model.reasoning === 'object'
          ? {
            defaultEffort: text(model.reasoning.defaultEffort, 40),
            efforts: (Array.isArray(model.reasoning.efforts) ? model.reasoning.efforts : []).map(effort => ({
              id: String(effort?.id || ''),
              name: String(effort?.name || effort?.id || ''),
            })),
          }
          : null,
      })),
    })).filter(group => group.id && group.models.length > 0),
    failures: Array.isArray(catalog.failures) ? catalog.failures.map(failure => ({
      id: String(failure?.id || ''),
      name: String(failure?.name || failure?.id || ''),
      message: String(failure?.message || ''),
    })) : [],
  }
}

/** Expand `~`/`%VAR%` in a state dir (Windows profiles carry both). */
function resolveStateDir(stateDir) {
  const raw = typeof stateDir === 'string' && stateDir.trim() ? stateDir.trim() : ''
  if (!raw) return null
  let expanded = raw
  if (expanded === '~' || expanded.startsWith('~/')) {
    expanded = path.join(process.env.HOME || process.env.USERPROFILE || '', expanded.slice(1))
  }
  expanded = expanded.replace(/%([^%]+)%/g, (match, name) => {
    const value = process.env[name]
    return typeof value === 'string' && value ? value : match
  })
  return path.resolve(expanded)
}

function readBindFile(file) {
  if (!file) return null
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'))
    if (!parsed || typeof parsed !== 'object') return null
    const sessionId = text(parsed.sessionId)
    if (!sessionId) return null
    return {
      sessionId,
      // `bind()` persists `pinned`; keep reading an explicit `follow` so a
      // future "follow the active chat" mode is not silently rewritten.
      mode: text(parsed.mode) === 'follow' ? 'follow' : 'pinned',
      boundAt: Number.isFinite(parsed.boundAt) ? parsed.boundAt : null,
      // Optional: the DSH client auto-binds the active chat with its title and
      // the modelSelection projection (so the panel can show them discover-off).
      ...(text(parsed.title) ? { title: text(parsed.title, 120) } : {}),
      ...(modelSelectionOf(parsed) ? { model: modelSelectionOf(parsed) } : {}),
      ...(text(parsed.reasoningEffort, 40) ? { reasoningEffort: text(parsed.reasoningEffort, 40) } : {}),
    }
  } catch {
    return null
  }
}

/**
 * @param {object} options
 * @param {Function|object|null} [options.getController] returns the DSH
 *   `sessionController` service (or the service itself)
 * @param {string} [options.stateDir] desktop state dir (`bind.json` lives here)
 * @param {string} [options.hostId] this host's identity for the payload
 * @param {Function} [options.now]
 * @param {number} [options.cacheMs]
 * @param {object} [options.timers] injectable `{ setTimeout, clearTimeout }`
 *   for the bounded host calls; defaults to the global timers. Production keeps
 *   `unref()` (a hung host must not hold the process open), tests inject a
 *   referenced clock so node:test does not see an "empty" event loop mid-call.
 * @param {object} [options.logger]
 */
export function createSessionService({
  getController = null,
  stateDir = null,
  hostId = null,
  now = () => Date.now(),
  cacheMs = SESSION_CACHE_MS,
  callTimeoutMs = SESSION_API_TIMEOUT_MS,
  refreshDelayMs = 250,
  discover = SESSION_DISCOVER_DEFAULT,
  circuitMs = discover ? SESSION_DISCOVER_CIRCUIT_MS : SESSION_CIRCUIT_MS,
  circuitAfter = discover ? SESSION_DISCOVER_CIRCUIT_AFTER : SESSION_CIRCUIT_AFTER,
  timers = null,
  logger = null,
} = {}) {
  const dir = resolveStateDir(stateDir)
  const bindFile = dir ? path.join(dir, BIND_FILE) : null
  const cacher = Number.isFinite(cacheMs) && cacheMs >= 0 ? cacheMs : SESSION_CACHE_MS
  const apiTimeout = Number.isFinite(callTimeoutMs) && callTimeoutMs >= 10 ? Math.floor(callTimeoutMs) : SESSION_API_TIMEOUT_MS
  const refreshDelay = Number.isFinite(refreshDelayMs) && refreshDelayMs >= 0 ? Math.floor(refreshDelayMs) : 250
  const openMs = Number.isFinite(circuitMs) && circuitMs > 0 ? Math.floor(circuitMs) : SESSION_CIRCUIT_MS
  const clock = timers && typeof timers.setTimeout === 'function' && typeof timers.clearTimeout === 'function'
    ? timers
    : { setTimeout, clearTimeout }
  const discovery = discover === true
  const openAfter = Number.isInteger(circuitAfter) && circuitAfter > 0 ? circuitAfter : SESSION_CIRCUIT_AFTER

  let cache = null
  let cacheAt = 0
  let catalogCache = null
  let catalogAt = 0
  let refreshing = null
  let refreshTimer = null
  let bind = readBindFile(bindFile)
  let listFailures = 0
  let circuitUntil = 0
  const timeoutHistory = []
  let lastTimeout = null

  const controllerOf = typeof getController === 'function'
    ? getController
    : () => getController || null

  function writeBind(next) {
    bind = next
    if (!bindFile) return
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 })
      const temp = `${bindFile}.${process.pid}.tmp`
      writeFileSync(temp, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 })
      try { chmodSync(temp, 0o600) } catch {}
      renameSync(temp, bindFile)
    } catch (error) {
      logger?.warn?.(`live2d-fatfish: bind.json not written (${String(error?.message || error)})`)
    }
  }

  /**
   * Bound one host API call. A hung `list()`/`modelCatalog()`/`selectModel()` on
   * a real host must never hang a route (§lead-fix): on timeout the call is
   * aborted (best effort), a `warn` with the stage is logged and a sentinel is
   * returned. The returned promise always settles.
   */
  function runWithTimeout(stage, work) {
    return new Promise(resolve => {
      let settled = false
      // An AbortSignal lets cooperative services stop the work early.
      const abort = typeof AbortController === 'function' ? new AbortController() : null
      const finish = outcome => {
        if (settled) return
        settled = true
        clock.clearTimeout(timer)
        resolve(outcome)
      }
      const timer = clock.setTimeout(() => {
        if (settled) return
        settled = true
        try { abort?.abort() } catch {}
        timeoutHistory.push(stage)
        if (timeoutHistory.length > TIMEOUT_HISTORY) timeoutHistory.shift()
        lastTimeout = { stage, at: now() }
        logger?.warn?.(`live2d-fatfish: sessionController.${stage} timeout after ${apiTimeout} ms; answering without it`)
        resolve({ ok: false, timeout: true, stage })
      }, apiTimeout)
      if (typeof timer.unref === 'function') timer.unref()
      Promise.resolve()
        .then(() => work(abort ? abort.signal : undefined))
        .then(value => finish({ ok: true, value }), error => finish({ ok: false, error }))
    })
  }

  function circuitOpen() {
    return circuitUntil > 0 && now() < circuitUntil
  }

  /**
   * One bounded background refresh of `list()` + `modelCatalog()`. Never called
   * from a request path: routes read the cache (`current`/`candidates`).
   *
   * Circuit breaker: after `openAfter` consecutive list timeouts/errors the
   * list is skipped for `openMs` (one warning) so a blocking controller cannot
   * freeze the host every few seconds.
   */
  async function refresh() {
    // Default off: never touch list() unless the host explicitly opts in.
    if (!discovery) return { ok: false, skipped: 'discover-off', at: now() }
    if (circuitOpen()) return { ok: false, skipped: 'circuit-open', at: now() }
    if (refreshing) return refreshing
    const controller = controllerOf()
    if (!controller || typeof controller.list !== 'function') {
      return { ok: false, reason: 'session-unavailable', at: now() }
    }
    refreshing = (async () => {
      let items = []
      let listDegraded = false
      const listResult = await runWithTimeout('list', signal => controller.list(signal))
      if (listResult.ok) {
        items = Array.isArray(listResult.value) ? listResult.value : []
        listFailures = 0
      } else {
        listDegraded = true
        listFailures += 1
        if (listResult.error) {
          logger?.warn?.(`live2d-fatfish: session list failed (${String(listResult.error?.message || listResult.error)})`)
        }
        if (listFailures >= openAfter) {
          circuitUntil = now() + openMs
          logger?.warn?.(`live2d-fatfish: session list circuit open for ${openMs} ms after ${listFailures} failed refreshes`)
        }
      }
      let catalog = cache?.catalog || null
      let catalogDegraded = false
      if (typeof controller.modelCatalog === 'function') {
        const catalogResult = await runWithTimeout('modelCatalog', signal => controller.modelCatalog(signal))
        if (catalogResult.ok) {
          catalog = normalizeCatalog(catalogResult.value)
        } else {
          catalogDegraded = true
          if (catalogResult.error) {
            logger?.warn?.(`live2d-fatfish: model catalog failed (${String(catalogResult.error?.message || catalogResult.error)})`)
          }
        }
      }
      const sessions = listDegraded && cache
        // A failed refresh keeps the last good rows instead of emptying the UI.
        ? cache.sessions
        : items.map(item => normalizeSession(item, { catalog, hostId }))
      cache = {
        ok: true,
        sessions,
        catalog,
        catalogUnavailable: catalog === null,
        catalogDegraded,
        listDegraded,
        degraded: listDegraded || catalogDegraded,
        at: now(),
      }
      cacheAt = cache.at
      return cache
    })()
    try {
      return await refreshing
    } finally {
      refreshing = null
    }
  }

  /** Queue one background refresh; never blocks the caller. */
  function scheduleRefresh(delay = refreshDelay) {
    if (!discovery) return false
    if (refreshTimer) return false
    if (circuitOpen()) return false
    refreshTimer = setTimeout(() => {
      refreshTimer = null
      void refresh().catch(() => {})
    }, delay)
    if (typeof refreshTimer.unref === 'function') refreshTimer.unref()
    return true
  }

  function invalidate() {
    cache = null
    cacheAt = 0
  }

  function findSession(sessions, sessionId) {
    return (Array.isArray(sessions) ? sessions : []).find(session => session.sessionId === sessionId) || null
  }

  /** A minimal Session record so the pet can follow a chat before any list(). */
  function syntheticSession(sessionId, title = null, selection = null) {
    const chosen = selectionOf(selection)
    return {
      sessionId,
      title: text(title, 120) || null,
      hostId: hostId || null,
      model: chosen ? { provider: chosen.provider, model: chosen.model } : null,
      reasoningEffort: chosen?.reasoningEffort ?? null,
      // `unknown` is honest: no list() has confirmed this row yet; clients render
      // it as idle, never as "running".
      status: 'unknown',
      lastMessageAt: null,
      updatedAt: null,
      agentAvailable: false,
    }
  }

  /**
   * `GET /session` payload — cache-first. No host API call is awaited here; a
   * cold cache answers the bound Session from `bind.json` and refreshes in the
   * background (§lead: list() must leave the critical path).
   */
  async function current() {
    const id = bind?.sessionId || null
    if (!id) {
      return { ok: true, bound: false, session: null, catalog: null, catalogUnavailable: true, degraded: false, at: now() }
    }
    if (!cache) {
      scheduleRefresh()
      return {
        ok: true,
        bound: true,
        session: syntheticSession(id, bind.title, bind.model ? { ...bind.model, reasoningEffort: bind.reasoningEffort } : null),
        catalog: null,
        catalogUnavailable: true,
        // 会话发现默认关闭是设计选择，不是故障：别把它报成「接口超时」。
        degraded: false,
        reason: discovery ? 'no-cache' : 'discover-off',
        at: now(),
      }
    }
    const found = findSession(cache.sessions, id)
    const bindModel = bind?.model ? selectionOf({ ...bind.model, reasoningEffort: bind.reasoningEffort }) : null
    const session = found
      ? {
        ...found,
        ...(text(bind?.title) && !found.title ? { title: bind.title } : {}),
        ...(bindModel && !found.model
          ? { model: { provider: bindModel.provider, model: bindModel.model }, reasoningEffort: bindModel.reasoningEffort ?? null }
          : {}),
      }
      : found
    if (!found && now() - cacheAt >= cacher) scheduleRefresh()
    return {
      ok: true,
      bound: true,
      session,
      catalog: cache.catalog,
      catalogUnavailable: cache.catalogUnavailable === true,
      degraded: cache.degraded === true,
      at: cache.at,
    }
  }

  /**
   * `GET /session/candidates?limit=` — cache only. A cold cache answers
   * `{sessions:[], degraded:true, reason:'no-cache'}` immediately and refreshes
   * in the background; the DSH page does not need it (auto-bind is separate).
   */
  async function candidates({ limit = 20 } = {}) {
    // Discovery off (default): the list is intentionally unavailable. The pet
    // follows the DSH auto-bound chat, so this is not an error — the panel shows
    // "会话列表已关闭（自动跟随当前会话）".
    if (!discovery) {
      return { ok: true, sessions: [], degraded: true, catalogUnavailable: true, reason: 'discover-off' }
    }
    if (!cache) {
      scheduleRefresh()
      return { ok: true, sessions: [], degraded: true, catalogUnavailable: true, reason: 'no-cache' }
    }
    if (now() - cacheAt >= cacher && !circuitOpen()) scheduleRefresh()
    const max = Number.isFinite(limit) && limit > 0 ? Math.min(100, Math.floor(limit)) : 20
    return {
      ok: true,
      sessions: cache.sessions.slice(0, max).map(session => ({
        sessionId: session.sessionId,
        title: session.title,
        updatedAt: session.updatedAt,
        status: session.status,
      })),
      degraded: cache.degraded === true,
      catalogUnavailable: cache.catalogUnavailable === true,
    }
  }

  /**
   * `POST /session/bind {sessionId, title?}` — persists the follow target
   * immediately. It no longer validates through `list()` (§lead): the DSH client
   * auto-binds the active chat, and a later refresh fills title/model.
   */
  async function bindSession(sessionId, options = {}) {
    const id = text(sessionId, 200)
    if (!id) return { ok: false, reason: 'session-required', status: 400 }
    const title = text(options?.title, 120)
    // The DSH client can read the modelSelection projection even when host-side
    // discovery is off, so the panel keeps showing model/effort (§lead fix).
    const selection = modelSelectionOf(options)
    const reasoningEffort = selection?.reasoningEffort || text(options?.reasoningEffort, 40)
    writeBind({
      sessionId: id,
      mode: 'pinned',
      boundAt: now(),
      ...(title ? { title } : {}),
      ...(selection ? { model: { provider: selection.provider, model: selection.model } } : {}),
      ...(reasoningEffort ? { reasoningEffort } : {}),
    })
    scheduleRefresh(50)
    const cached = cache ? findSession(cache.sessions, id) : null
    const synthetic = syntheticSession(id, title, selection ? { ...selection, reasoningEffort } : null)
    const session = cached
      ? {
        ...cached,
        ...(title ? { title: cached.title || title } : {}),
        ...(selection
          ? {
            model: selection.provider && selection.model
              ? { provider: selection.provider, model: selection.model }
              : cached.model,
            reasoningEffort: reasoningEffort || cached.reasoningEffort,
          }
          : {}),
      }
      : synthetic
    return {
      ok: true,
      bound: true,
      session,
      degraded: !cached,
      catalogUnavailable: !cache || cache.catalogUnavailable === true,
    }
  }

  /**
   * Resolve one Session for `POST /call` without `list()`: cache first, then the
   * bind target, then a permissive minimal record (a call may start on a chat
   * before the list refresh finishes).
   */
  async function resolveSession(sessionId) {
    const id = text(sessionId, 200)
    if (!id) return null
    const cached = cache ? findSession(cache.sessions, id) : null
    if (cached) return cached
    if (bind?.sessionId === id) {
      return syntheticSession(id, bind.title, bind.model ? { ...bind.model, reasoningEffort: bind.reasoningEffort } : null)
    }
    return syntheticSession(id, null)
  }

  function findModel(catalog, model) {
    for (const group of catalog?.groups || []) {
      for (const entry of group.models) {
        if (entry.id === model) return { provider: group.id, model: entry.id }
      }
    }
    return null
  }

  /**
   * `POST /session/select` — bounded `selectModel`, no `list()` dependency:
   * the provider comes from the request or the cached catalog row.
   */
  async function select({ sessionId = null, provider = null, model = null, reasoningEffort = null } = {}) {
    const requestedModel = text(model, 120)
    if (!requestedModel) return { ok: false, reason: 'model-required', status: 400 }
    const controller = controllerOf()
    if (!controller || typeof controller.selectModel !== 'function') {
      return { ok: false, reason: 'model-selection-unavailable', status: 503 }
    }
    const target = text(sessionId, 200) || bind?.sessionId || null
    if (!target) return { ok: false, reason: 'session-required', status: 400 }
    const cachedRow = cache ? findSession(cache.sessions, target) : null
    const explicitProvider = text(provider, 80)
    let chosenProvider = explicitProvider
    if (!chosenProvider && cache?.catalog) {
      const found = findModel(cache.catalog, requestedModel)
      // The cached catalog is authoritative while it is loaded.
      if (!found) return { ok: false, reason: 'model-not-found', status: 400 }
      chosenProvider = found.provider
    }
    if (!chosenProvider) {
      scheduleRefresh(0)
      return { ok: false, reason: 'catalog-unavailable', status: 503 }
    }
    const effort = text(reasoningEffort, 40)
    const selectResult = await runWithTimeout('selectModel', signal => controller.selectModel({
      sessionId: target,
      provider: chosenProvider,
      model: requestedModel,
      ...(effort === null ? {} : { reasoningEffort: effort }),
      ...(signal ? { signal } : {}),
    }))
    if (!selectResult.ok && selectResult.timeout) {
      // 504: the DSH page must get an answer instead of a spinning selector.
      return { ok: false, reason: 'model-selection-timeout', status: 504 }
    }
    if (!selectResult.ok) {
      const code = String(selectResult.error?.code || selectResult.error?.rpcError?.code || selectResult.error?.message || 'select-failed')
      logger?.warn?.(`live2d-fatfish: session select failed (${code})`)
      return {
        ok: false,
        reason: /unavailable|not.?found/i.test(code) ? 'model-selection-unavailable' : 'model-selection-failed',
        status: /unavailable/i.test(code) ? 503 : 400,
        message: String(selectResult.error?.message || code),
      }
    }
    const selected = selectionOf(selectResult.value?.selected) || {
      provider: chosenProvider,
      model: requestedModel,
      reasoningEffort: effort,
    }
    // The projection may lag one request; patch the cached row optimistically and
    // let the next background refresh confirm it.
    if (cachedRow) {
      cachedRow.model = { provider: selected.provider, model: selected.model }
      cachedRow.reasoningEffort = selected.reasoningEffort ?? null
    }
    scheduleRefresh(100)
    return {
      ok: true,
      session: cachedRow || syntheticSession(target, bind?.title),
      selected,
    }
  }

  /**
   * 模型目录（设置页「自选模型」用）。只打 `modelCatalog()`，不碰 `list()`，
   * 所以会话发现关闭时也能选模型；60 秒缓存，超时/失败时回落到上一份。
   */
  async function catalog() {
    if (catalogCache && now() - catalogAt < SESSION_CATALOG_CACHE_MS) {
      return { ok: true, catalog: catalogCache, catalogUnavailable: false, at: catalogAt }
    }
    const controller = controllerOf()
    if (!controller || typeof controller.modelCatalog !== 'function') {
      return { ok: true, catalog: catalogCache, catalogUnavailable: true, reason: 'catalog-unavailable', at: catalogAt }
    }
    const result = await runWithTimeout('modelCatalog', signal => controller.modelCatalog(signal))
    if (!result.ok) {
      return {
        ok: true,
        catalog: catalogCache,
        catalogUnavailable: true,
        reason: result.timeout ? 'catalog-timeout' : 'catalog-failed',
        at: catalogAt,
      }
    }
    catalogCache = normalizeCatalog(result.value)
    catalogAt = now()
    return { ok: true, catalog: catalogCache, catalogUnavailable: catalogCache === null, at: catalogAt }
  }

  function stop() {
    if (refreshTimer) {
      clearTimeout(refreshTimer)
      refreshTimer = null
    }
  }

  return {
    bindFile,
    /** Current binding without touching the disk (`{sessionId, boundAt}`|null). */
    get binding() { return bind ? { ...bind } : null },
    /** Test/diagnostic: await one bounded refresh (routes never call it). */
    refresh,
    scheduleRefresh,
    invalidate,
    current,
    catalog,
    resolveSession,
    candidates,
    bind: bindSession,
    select,
    stop,
    get cacheAt() { return cacheAt },
    get hasCache() { return cache !== null },
    /** Bounded-call + cache diagnostics (timeouts are observable, never silent). */
    diagnostics() {
      return {
        apiTimeoutMs: apiTimeout,
        discover: discovery,
        timeouts: timeoutHistory.slice(),
        lastTimeout: lastTimeout ? { ...lastTimeout } : null,
        hasCache: cache !== null,
        cacheAt: cacheAt || null,
        listFailures,
        circuitUntil: circuitUntil || null,
        circuitOpen: circuitOpen(),
        refreshing: Boolean(refreshing),
      }
    },
  }
}
