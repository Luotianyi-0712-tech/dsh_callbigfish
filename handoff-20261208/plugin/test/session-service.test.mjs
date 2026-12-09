/**
 * R10 P2-A · bound-session service (host side, cache-first).
 *
 * Contract (CONTRACTS-P2P3 §P2-A + lead availability fix):
 *   - `bind.json` persists the follow target; `/session/bind` does not validate
 *     through `list()` (the DSH client auto-binds the active chat);
 *   - `current()` / `candidates()` read the memory cache only — a cold cache
 *     answers immediately and refreshes in the background;
 *   - every host API call is bounded (2 s-style); two consecutive list failures
 *     open a 60 s circuit breaker.
 *
 * Run: node --test test/session-service.test.mjs
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { assertPrivate } from './_private.mjs'

import {
  SESSION_API_TIMEOUT_MS,
  SESSION_CACHE_MS,
  SESSION_CIRCUIT_AFTER,
  SESSION_CIRCUIT_MS,
  createSessionService,
  normalizeCatalog,
  normalizeSession,
  selectionFor,
  titleOf,
} from '../bridge/session-service.js'

function tempDir() {
  return mkdtempSync(path.join(os.tmpdir(), 'fatfish-session-'))
}

function row(sessionId, extra = {}) {
  return {
    sessionId,
    running: false,
    updatedAt: 1000,
    projections: {
      values: {
        title: sessionId === 'ses-a' ? '修打包脚本' : null,
        modelSelection: {
          lastUsed: { provider: 'deepseek', model: 'deepseek-v4.1-flash', reasoningEffort: 'high' },
          next: null,
        },
      },
    },
    ...extra,
  }
}

function fakeController({ rows = [row('ses-a'), row('ses-b')], catalog = null } = {}) {
  const calls = { list: 0, catalog: 0, select: [] }
  return {
    calls,
    async list() {
      calls.list += 1
      return rows
    },
    async modelCatalog() {
      calls.catalog += 1
      return catalog || {
        default: { provider: 'deepseek', model: 'deepseek-v4.1-flash' },
        groups: [{
          id: 'deepseek',
          name: 'DeepSeek',
          models: [{
            id: 'deepseek-v4.1-flash',
            name: 'V4.1 Flash',
            reasoning: { defaultEffort: 'max', efforts: [{ id: 'high', name: '高' }, { id: 'max', name: 'Max' }] },
          }],
        }],
      }
    },
    async selectModel(request) {
      calls.select.push(request)
      return { selected: { provider: request.provider, model: request.model, reasoningEffort: request.reasoningEffort } }
    },
  }
}

/**
 * node:test cancels a test when the event loop drains while its promise is
 * pending. `runWithTimeout` unrefs its timer in production (a hung host must
 * not hold the process open), so awaiting a deliberately hung list()/select()
 * left only an unref'd handle and node:test called it "cancelled". The injected
 * clock keeps its handle referenced; production defaults are untouched.
 */
function liveTimers() {
  return {
    setTimeout(callback, ms) {
      const handle = setTimeout(callback, ms)
      return {
        handle,
        // No-op: production's global timeout is unref'd, the test's is not.
        unref() { return this },
      }
    },
    clearTimeout(entry) {
      if (entry && entry.handle) clearTimeout(entry.handle)
    },
  }
}

function makeService(overrides = {}) {
  const dir = overrides.dir || tempDir()
  const controller = overrides.controller || fakeController()
  const service = createSessionService({
    getController: () => controller,
    stateDir: dir,
    hostId: overrides.hostId ?? 'luo-test',
    callTimeoutMs: overrides.callTimeoutMs ?? 60,
    refreshDelayMs: overrides.refreshDelayMs ?? 0,
    // The discovery path is opt-in; most tests exercise it explicitly.
    discover: overrides.discover ?? true,
    ...(Number.isFinite(overrides.circuitMs) ? { circuitMs: overrides.circuitMs } : {}),
    ...(Number.isInteger(overrides.circuitAfter) ? { circuitAfter: overrides.circuitAfter } : {}),
    logger: overrides.logger,
    now: overrides.now,
    cacheMs: overrides.cacheMs,
    timers: overrides.timers ?? liveTimers(),
  })
  return {
    service,
    controller,
    dir,
    cleanup() {
      service.stop()
      rmSync(dir, { recursive: true, force: true })
    },
  }
}

test('title/selection normalisation reads projections and the catalog default', () => {
  assert.equal(titleOf(row('ses-a')), '修打包脚本')
  assert.equal(titleOf(row('ses-b')), 'ses-b')
  assert.deepEqual(selectionFor(row('ses-a')), {
    provider: 'deepseek', model: 'deepseek-v4.1-flash', reasoningEffort: 'high',
  })
  assert.deepEqual(selectionFor({ sessionId: 'x', projections: { values: {} } }, { default: { provider: 'p', model: 'm' } }), {
    provider: 'p', model: 'm', reasoningEffort: null,
  })
  const normalized = normalizeSession(row('ses-a', { running: true, updatedAt: 5000 }), { hostId: 'luo-test' })
  assert.deepEqual(normalized, {
    sessionId: 'ses-a',
    title: '修打包脚本',
    hostId: 'luo-test',
    model: { provider: 'deepseek', model: 'deepseek-v4.1-flash' },
    reasoningEffort: 'high',
    status: 'running',
    lastMessageAt: 5000,
    updatedAt: 5000,
    agentAvailable: false,
  })
  const catalog = normalizeCatalog({
    groups: [{ id: 'deepseek', name: 'DeepSeek', models: [{ id: 'm', name: 'M', reasoning: { efforts: [{ id: 'high', name: '高' }] } }] }],
    failures: [{ id: 'x', message: 'nope' }],
  })
  assert.equal(catalog.groups[0].models[0].reasoning.efforts[0].id, 'high')
  assert.equal(catalog.failures[0].id, 'x')
})

test('bind persists the follow target without list(); current() fills in after a refresh', async () => {
  const ctx = makeService()
  try {
    assert.equal(SESSION_API_TIMEOUT_MS, 2000)
    assert.equal(SESSION_CACHE_MS, 5000)
    const empty = await ctx.service.current()
    assert.deepEqual({ ok: empty.ok, bound: empty.bound, session: empty.session }, { ok: true, bound: false, session: null })
    assert.equal(ctx.controller.calls.list, 0, 'an unbound host never lists sessions')

    const bound = await ctx.service.bind('ses-a', { title: '修打包脚本' })
    assert.equal(bound.ok, true)
    assert.equal(bound.session.sessionId, 'ses-a')
    assert.equal(bound.session.title, '修打包脚本')
    assert.equal(bound.degraded, true, 'the row is synthesized until the cache fills')
    assert.equal(ctx.controller.calls.list, 0, 'bind must not call list()')

    assert.equal(existsSync(ctx.service.bindFile), true)
    assertPrivate(ctx.service.bindFile)
    const stored = JSON.parse(readFileSync(ctx.service.bindFile, 'utf8'))
    assert.equal(stored.sessionId, 'ses-a')
    assert.equal(stored.mode, 'pinned')
    assert.equal(stored.title, '修打包脚本')

    // The background refresh is explicit in tests; the routes never await it.
    await ctx.service.refresh()
    const current = await ctx.service.current()
    assert.equal(current.bound, true)
    assert.equal(current.session.title, '修打包脚本')
    assert.equal(current.session.model.model, 'deepseek-v4.1-flash')
    assert.equal(current.degraded, false)

    // Reopening reads bind.json and answers without a controller call.
    const reopened = createSessionService({ getController: () => null, stateDir: ctx.dir })
    const fromDisk = await reopened.current()
    assert.equal(fromDisk.bound, true)
    assert.equal(fromDisk.session.sessionId, 'ses-a')
    assert.equal(fromDisk.session.title, '修打包脚本')
    // Discovery is opt-in; a reopened service with no controller has no cache.
    // That is the documented "discover-off" state, not an interface timeout.
    assert.equal(fromDisk.degraded, false)
    assert.equal(fromDisk.reason, 'discover-off')
    reopened.stop()
  } finally {
    ctx.cleanup()
  }
})

test('bind carries model/reasoningEffort into bind.json and the synthesized session', async () => {
  const ctx = makeService({ discover: false })
  try {
    const bound = await ctx.service.bind('ses-a', {
      title: '修打包脚本',
      model: { provider: 'deepseek', model: 'deepseek-v4.1-flash' },
      reasoningEffort: 'high',
    })
    assert.equal(bound.ok, true)
    assert.deepEqual(bound.session.model, { provider: 'deepseek', model: 'deepseek-v4.1-flash' })
    assert.equal(bound.session.reasoningEffort, 'high')

    const stored = JSON.parse(readFileSync(ctx.service.bindFile, 'utf8'))
    assert.deepEqual(stored.model, { provider: 'deepseek', model: 'deepseek-v4.1-flash' })
    assert.equal(stored.reasoningEffort, 'high')

    // discover-off: /session reads the persisted selection without any list().
    const current = await ctx.service.current()
    assert.deepEqual(current.session.model, { provider: 'deepseek', model: 'deepseek-v4.1-flash' })
    assert.equal(current.session.reasoningEffort, 'high')

    // A fresh process restores the same fields from bind.json.
    const reopened = createSessionService({ getController: () => null, stateDir: ctx.dir, discover: false })
    const fromDisk = await reopened.current()
    assert.deepEqual(fromDisk.session.model, { provider: 'deepseek', model: 'deepseek-v4.1-flash' })
    assert.equal(fromDisk.session.reasoningEffort, 'high')
    reopened.stop()

    // A later bind without a model keeps the persisted one (no silent wipe).
    await ctx.service.bind('ses-b', { title: '另一条' })
    const second = await ctx.service.current()
    assert.equal(second.session.sessionId, 'ses-b')
    assert.equal(second.session.model, null)
  } finally {
    ctx.cleanup()
  }
})

test('candidates read the cache only and honour the limit', async () => {
  const ctx = makeService({
    controller: fakeController({
      rows: [
        row('ses-a', { updatedAt: 9000 }),
        row('ses-b', { updatedAt: 8000, running: true }),
        row('ses-c', { updatedAt: 7000 }),
      ],
    }),
  })
  try {
    const cold = await ctx.service.candidates({ limit: 2 })
    assert.equal(cold.ok, true)
    assert.deepEqual(cold.sessions, [])
    assert.equal(cold.degraded, true)
    assert.equal(cold.reason, 'no-cache')
    assert.equal(ctx.controller.calls.list, 0, 'a cold cache must not call list() synchronously')

    await ctx.service.refresh()
    const result = await ctx.service.candidates({ limit: 2 })
    assert.equal(result.sessions.length, 2)
    assert.deepEqual(Object.keys(result.sessions[0]).sort(), ['sessionId', 'status', 'title', 'updatedAt'])
    assert.equal(result.sessions[0].sessionId, 'ses-a')
    assert.equal(result.sessions[1].status, 'running')
    const positioned = await ctx.service.candidates({ limit: 500 })
    assert.equal(positioned.sessions.length, 3, 'the limit is clamped, not trusted')
  } finally {
    ctx.cleanup()
  }
})

test('bind accepts any non-empty id (auto-bind) and rejects a blank one', async () => {
  const ctx = makeService()
  try {
    const blank = await ctx.service.bind('   ')
    assert.deepEqual({ ok: blank.ok, reason: blank.reason, status: blank.status }, {
      ok: false, reason: 'session-required', status: 400,
    })
    assert.equal(ctx.service.binding, null)

    const unknown = await ctx.service.bind('ses-nope')
    assert.equal(unknown.ok, true, 'no list() validation: the DSH active chat wins')
    assert.equal(unknown.session.sessionId, 'ses-nope')
    assert.equal(unknown.session.title, null)
    assert.equal(ctx.service.binding.sessionId, 'ses-nope')
  } finally {
    ctx.cleanup()
  }
})

test('selectModel uses the cached catalog and the bounded call', async () => {
  const ctx = makeService()
  try {
    const noSession = await ctx.service.select({ model: 'deepseek-v4.1-flash' })
    assert.equal(noSession.reason, 'session-required')
    await ctx.service.bind('ses-a', { title: '修打包脚本' })

    const noCatalog = await ctx.service.select({ model: 'deepseek-v4.1-flash' })
    assert.deepEqual({ ok: noCatalog.ok, reason: noCatalog.reason, status: noCatalog.status }, {
      ok: false, reason: 'catalog-unavailable', status: 503,
    })

    await ctx.service.refresh()
    const result = await ctx.service.select({ model: 'deepseek-v4.1-flash', reasoningEffort: 'max' })
    assert.equal(result.ok, true)
    const request = ctx.controller.calls.select[0]
    assert.deepEqual({
      sessionId: request.sessionId,
      provider: request.provider,
      model: request.model,
      reasoningEffort: request.reasoningEffort,
    }, {
      sessionId: 'ses-a',
      provider: 'deepseek',
      model: 'deepseek-v4.1-flash',
      reasoningEffort: 'max',
    })
    assert.equal(request.signal instanceof AbortSignal, true)
    assert.equal(result.session.model.model, 'deepseek-v4.1-flash')
    assert.equal(result.session.reasoningEffort, 'max')

    const missingModel = await ctx.service.select({ sessionId: 'ses-a', model: 'no-such-model' })
    assert.deepEqual({ ok: missingModel.ok, reason: missingModel.reason, status: missingModel.status }, {
      ok: false, reason: 'model-not-found', status: 400,
    })
  } finally {
    ctx.cleanup()
  }
})

test('without sessionController the P2 surface degrades without throwing', async () => {
  const ctx = makeService()
  const dir = tempDir()
  const service = createSessionService({ getController: () => null, stateDir: dir, discover: true })
  try {
    const candidates = await service.candidates()
    assert.deepEqual({ ok: candidates.ok, reason: candidates.reason, sessions: candidates.sessions }, {
      ok: true, reason: 'no-cache', sessions: [],
    })
    // Binding is a local decision: it works even without the controller.
    const bound = await service.bind('ses-a')
    assert.equal(bound.ok, true)
    assert.equal(bound.session.sessionId, 'ses-a')
    const refresh = await service.refresh()
    assert.deepEqual({ ok: refresh.ok, reason: refresh.reason }, { ok: false, reason: 'session-unavailable' })
    const select = await service.select({ model: 'm' })
    assert.equal(select.reason, 'model-selection-unavailable')
  } finally {
    service.stop()
    rmSync(dir, { recursive: true, force: true })
    ctx.cleanup()
  }
})

test('a hung sessionController.list() answers candidates in <100 ms from the cold cache', async () => {
  let listCalls = 0
  const ctx = makeService({
    controller: {
      list: () => {
        listCalls += 1
        return new Promise(() => {})
      },
      modelCatalog: async () => null,
    },
    callTimeoutMs: 30,
  })
  try {
    const started = Date.now()
    const result = await ctx.service.candidates({ limit: 20 })
    const elapsed = Date.now() - started
    assert.ok(elapsed < 100, `candidates must answer from cache immediately, took ${elapsed} ms`)
    assert.equal(result.ok, true)
    assert.deepEqual(result.sessions, [])
    assert.equal(result.reason, 'no-cache')
    assert.equal(result.degraded, true)
    assert.equal(listCalls, 0, 'the request path never calls list()')
  } finally {
    ctx.cleanup()
  }
})

test('custom circuit settings still work (2 failures / 60 s)', async () => {
  const warnings = []
  let listCalls = 0
  const controller = {
    list: () => {
      listCalls += 1
      return new Promise(() => {})
    },
    modelCatalog: async () => null,
  }
  const ctx = makeService({
    discover: true,
    controller,
    callTimeoutMs: 30,
    circuitMs: 60_000,
    circuitAfter: 2,
    logger: { warn: message => warnings.push(String(message)) },
  })
  try {
    await ctx.service.refresh()
    await ctx.service.refresh()
    const diagnostics = ctx.service.diagnostics()
    assert.equal(listCalls, 2)
    assert.equal(diagnostics.listFailures, SESSION_CIRCUIT_AFTER)
    assert.equal(diagnostics.circuitOpen, true)
    assert.ok(diagnostics.circuitUntil > Date.now())
    assert.equal(SESSION_CIRCUIT_MS, 60_000)
    assert.ok(warnings.some(line => /circuit open/.test(line)))

    const third = await ctx.service.refresh()
    assert.deepEqual({ ok: third.ok, skipped: third.skipped }, { ok: false, skipped: 'circuit-open' })
    assert.equal(listCalls, 2, 'the circuit must not call the hung list() again')
    // The route path stays instant while the circuit is open.
    const started = Date.now()
    const candidates = await ctx.service.candidates()
    assert.ok(Date.now() - started < 100)
    assert.deepEqual(candidates.sessions, [])
    assert.equal(candidates.degraded, true)
  } finally {
    ctx.cleanup()
  }
})

test('a hung modelCatalog() never blocks /session: cache keeps the rows, flag stays set', async () => {
  const ctx = makeService({
    controller: {
      list: async () => [row('ses-a')],
      modelCatalog: () => new Promise(() => {}),
    },
    callTimeoutMs: 30,
  })
  try {
    await ctx.service.bind('ses-a', { title: '修打包脚本' })
    await ctx.service.refresh()
    const current = await ctx.service.current()
    assert.equal(current.ok, true)
    assert.equal(current.session.sessionId, 'ses-a')
    assert.equal(current.catalog, null)
    assert.equal(current.catalogUnavailable, true)
    assert.equal(current.degraded, true)
    assert.deepEqual(ctx.service.diagnostics().timeouts, ['modelCatalog'])
  } finally {
    ctx.cleanup()
  }
})

test('a hung selectModel answers model-selection-timeout (504), never a spinner', async () => {
  const ctx = makeService({
    controller: {
      list: async () => [row('ses-a')],
      modelCatalog: async () => ({
        default: { provider: 'deepseek', model: 'deepseek-v4.1-flash' },
        groups: [{ id: 'deepseek', models: [{ id: 'deepseek-v4.1-flash', name: 'Flash' }] }],
      }),
      selectModel: () => new Promise(() => {}),
    },
    callTimeoutMs: 30,
  })
  try {
    await ctx.service.bind('ses-a')
    await ctx.service.refresh()
    const started = Date.now()
    const result = await ctx.service.select({ model: 'deepseek-v4.1-flash', reasoningEffort: 'high' })
    assert.ok(Date.now() - started < 1000)
    assert.deepEqual({ ok: result.ok, reason: result.reason, status: result.status }, {
      ok: false, reason: 'model-selection-timeout', status: 504,
    })
    assert.deepEqual(ctx.service.diagnostics().timeouts, ['selectModel'])
  } finally {
    ctx.cleanup()
  }
})

test('discover defaults to false: no list() call and candidates answer discover-off', async () => {
  let listCalls = 0
  const dir = tempDir()
  const service = createSessionService({
    getController: () => ({
      list: () => { listCalls += 1; return Promise.resolve([row('ses-a')]) },
      modelCatalog: async () => null,
    }),
    stateDir: dir,
  })
  try {
    assert.equal(service.diagnostics().discover, false)
    const candidates = await service.candidates()
    assert.deepEqual({
      ok: candidates.ok,
      sessions: candidates.sessions,
      degraded: candidates.degraded,
      reason: candidates.reason,
    }, { ok: true, sessions: [], degraded: true, reason: 'discover-off' })
    const refresh = await service.refresh()
    assert.deepEqual({ ok: refresh.ok, skipped: refresh.skipped }, { ok: false, skipped: 'discover-off' })
    schedule: {
      assert.equal(service.scheduleRefresh(), false)
    }
    assert.equal(listCalls, 0, 'discovery off must never call list()')
    assert.equal(service.hasCache, false)

    // Binding still works locally (auto-bind path) without any discovery.
    const bound = await service.bind('ses-a', { title: '修打包脚本' })
    assert.equal(bound.ok, true)
    assert.equal(bound.session.title, '修打包脚本')
    assert.equal(listCalls, 0)
  } finally {
    service.stop()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('discover:true opens a 5-minute circuit after a single failed refresh', async () => {
  let listCalls = 0
  const ctx = makeService({
    discover: true,
    callTimeoutMs: 30,
    controller: {
      list: () => { listCalls += 1; return new Promise(() => {}) },
      modelCatalog: async () => null,
    },
  })
  try {
    const before = Date.now()
    await ctx.service.refresh()
    const diagnostics = ctx.service.diagnostics()
    assert.equal(listCalls, 1)
    assert.equal(diagnostics.listFailures, 1)
    assert.equal(diagnostics.circuitOpen, true)
    const window = diagnostics.circuitUntil - before
    assert.ok(window >= 4.9 * 60_000 && window <= 5.1 * 60_000, `circuit window was ${window} ms`)
    const second = await ctx.service.refresh()
    assert.deepEqual({ ok: second.ok, skipped: second.skipped }, { ok: false, skipped: 'circuit-open' })
    assert.equal(listCalls, 1, 'the 5-minute circuit must not retry the blocking list')
  } finally {
    ctx.cleanup()
  }
})

test('the cache expiry schedules a background refresh instead of blocking', async () => {
  const ctx = makeService({ cacheMs: 100 })
  try {
    await ctx.service.refresh()
    assert.equal(ctx.controller.calls.list, 1)
    const first = await ctx.service.candidates()
    assert.equal(first.sessions.length, 2)
    await ctx.service.candidates()
    assert.equal(ctx.controller.calls.list, 1, 'a fresh cache never refreshes')
    // A stale cache still answers from memory, and arms a refresh timer.
    const wait = new Promise(resolve => setTimeout(resolve, 120))
    await wait
    const stale = await ctx.service.candidates()
    assert.equal(stale.sessions.length, 2, 'the stale answer is served from cache')
    await new Promise(resolve => setTimeout(resolve, 50))
    assert.ok(ctx.controller.calls.list >= 2, 'the scheduled background refresh runs')
  } finally {
    ctx.cleanup()
  }
})
