/**
 * R10 P2-A/B · session + call routes (desktop surface and same-origin Web ops).
 *
 * Drives the real route tables over a node:http server (desktop, Bearer/cookie)
 * and with `Request`s (Web ops), against fake session/call services so the
 * contract shapes, status codes, auth and the cross-origin gate are pinned:
 *
 *   GET  /desktop/live2d/session | /session/candidates | /call | /call/records
 *   POST /desktop/live2d/session/bind | /session/select | /call
 *   GET  /api/live2d-fatfish?op=session|session-candidates|session-status|call|call-records
 *   POST /api/live2d-fatfish?op=session-bind|session-select|call
 *
 * Run: node --test test/p2-routes.test.mjs
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtempSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import {
  createDesktopRoutes,
  createModelRoute,
} from '../routes.js'
import { createCueBus } from '../bridge/cue-bus.js'
import { createSessionService } from '../bridge/session-service.js'

const TOKEN = 'p2-bind-token-0123456789abcdef012345'
const WEB = '/api/live2d-fatfish'

const SESSION = {
  sessionId: 'ses-a',
  title: '修打包脚本',
  hostId: 'luo-test',
  model: { provider: 'deepseek', model: 'deepseek-v4.1-flash' },
  reasoningEffort: 'high',
  status: 'idle',
  lastMessageAt: 5000,
  updatedAt: 5000,
  agentAvailable: true,
}

const CATALOG = {
  default: { provider: 'deepseek', model: 'deepseek-v4.1-flash' },
  groups: [{
    id: 'deepseek',
    name: 'DeepSeek',
    models: [{ id: 'deepseek-v4.1-flash', name: 'V4.1 Flash', reasoning: { defaultEffort: 'high', efforts: [{ id: 'high', name: '高' }] } }],
  }],
  failures: [],
}

function tempDir(prefix) {
  return mkdtempSync(path.join(os.tmpdir(), prefix))
}

function makeConfig() {
  return {
    desktop: {
      enabled: true,
      bindToken: TOKEN,
      hostId: 'luo-test',
      label: '姐姐·测试',
      stateDir: tempDir('fatfish-p2-state-'),
    },
  }
}

function fakeSessionService() {
  const calls = []
  let bound = null
  return {
    calls,
    get binding() { return bound ? { sessionId: bound, mode: 'pinned', boundAt: 1 } : null },
    async current() {
      return { ok: true, bound: Boolean(bound), session: bound ? SESSION : null, catalog: CATALOG, at: 1 }
    },
    async candidates({ limit = 20 } = {}) {
      return {
        ok: true,
        sessions: [
          { sessionId: 'ses-a', title: '修打包脚本', updatedAt: 2, status: 'idle' },
          { sessionId: 'ses-b', title: '别的会话', updatedAt: 1, status: 'running' },
        ].slice(0, limit),
      }
    },
    async bind(sessionId) {
      if (sessionId !== 'ses-a') return { ok: false, reason: 'session-not-found', status: 404 }
      bound = sessionId
      return { ok: true, bound: true, session: SESSION }
    },
    async select(request) {
      calls.push(request)
      if (request.model !== 'deepseek-v4.1-flash') return { ok: false, reason: 'model-not-found', status: 400 }
      return {
        ok: true,
        session: { ...SESSION, model: { provider: request.provider || 'deepseek', model: request.model }, reasoningEffort: request.reasoningEffort || 'high' },
        selected: { provider: request.provider || 'deepseek', model: request.model, reasoningEffort: request.reasoningEffort || 'high' },
      }
    },
    async resolveSession(id) { return id === 'ses-a' ? SESSION : null },
  }
}

function fakeCallService() {
  let call = { state: 'idle', callId: null, sessionId: null, since: null, durationMs: 0 }
  let missed = 0
  return {
    get phase() { return call.state },
    state() { return { ok: true, call: { ...call }, missed, serverTime: 900 } },
    async start({ sessionId } = {}) {
      if (call.state === 'active') return { ok: false, reason: 'call-in-progress', status: 409 }
      const id = sessionId || 'ses-a'
      if (id !== 'ses-a') return { ok: false, reason: 'session-not-found', status: 404 }
      call = { state: 'active', callId: 'c-1', sessionId: id, since: 1000, startedAt: 1000, durationMs: 0 }
      return { ok: true, callId: 'c-1', startedAt: 1000, serverTime: 1000, call: { ...call } }
    },
    async end({ reason } = {}) {
      if (call.state !== 'active') return { ok: false, reason: 'no-call', status: 409 }
      call = { ...call, state: 'ended', endedAt: 2000, durationMs: 1000, endReason: reason || 'hangup', missed: false }
      return { ok: true, record: { callId: 'c-1', sessionId: 'ses-a', durationMs: 1000 }, call: { ...call } }
    },
    records({ limit = 50 } = {}) {
      return { ok: true, records: [{ callId: 'c-1' }].slice(0, limit), missed }
    },
    acknowledgeMissed() {
      missed = 0
      return { ok: true, missed }
    },
    answer() { return { ok: false, reason: 'no-incoming-call', status: 409 } },
    async decline() { return { ok: false, reason: 'no-incoming-call', status: 409 } },
  }
}

/* ---------------- http helpers ---------------- */

function matchRoute(routes, pathname) {
  for (const route of routes) {
    if (route.kind === 'exact' && route.path === pathname) return route
    if (route.kind === 'prefix' && (pathname === route.path || pathname.startsWith(`${route.path}/`))) return route
  }
  return null
}

async function startServer(built) {
  const server = createServer((req, res) => {
    const pathname = new URL(req.url || '/', 'http://x').pathname
    const route = matchRoute(built.routes, pathname)
    if (!route) {
      res.writeHead(404)
      res.end()
      return
    }
    Promise.resolve(route.handler(req, res)).catch(() => {
      try { res.destroy() } catch {}
    })
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  return {
    port: server.address().port,
    close: () => new Promise(resolve => server.close(() => resolve())),
  }
}

function httpRequest(port, { method = 'GET', path: requestPath = '/', headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    import('node:http').then(({ request }) => {
      const req = request({ host: '127.0.0.1', port, method, path: requestPath, headers }, res => {
        const chunks = []
        res.on('data', chunk => chunks.push(chunk))
        res.on('end', () => resolve({
          status: res.statusCode,
          headers: res.headers,
          text: Buffer.concat(chunks).toString('utf8'),
        }))
      })
      req.on('error', reject)
      if (body != null) req.write(typeof body === 'string' ? body : JSON.stringify(body))
      req.end()
    }, reject)
  })
}

function jsonOf(response) {
  try { return JSON.parse(response.text) } catch { return null }
}

async function bindCookie(port) {
  const bound = await httpRequest(port, {
    method: 'POST',
    path: '/desktop/live2d/auth',
    headers: { authorization: `Bearer ${TOKEN}` },
  })
  assert.equal(bound.status, 200)
  const raw = bound.headers['set-cookie']
  return (Array.isArray(raw) ? raw : raw ? [raw] : [])
    .map(line => String(line).split(';')[0].trim()).filter(Boolean).join('; ')
}

/* ---------------- desktop surface ---------------- */

test('desktop session routes gate on the /info credential and return the frozen shapes', async () => {
  const session = fakeSessionService()
  const built = createDesktopRoutes(makeConfig(), { bus: createCueBus({ ringSize: 8 }) }, {
    libDir: tempDir('fatfish-p2-lib-'),
    session,
    call: fakeCallService(),
  })
  const server = await startServer(built)
  try {
    const unauthorized = await httpRequest(server.port, { path: '/desktop/live2d/session' })
    assert.equal(unauthorized.status, 401)

    const headers = { authorization: `Bearer ${TOKEN}` }
    const current = await httpRequest(server.port, { path: '/desktop/live2d/session', headers })
    assert.equal(current.status, 200)
    const currentBody = jsonOf(current)
    assert.equal(currentBody.ok, true)
    assert.equal(currentBody.bound, false)
    assert.equal(currentBody.session, null)
    assert.equal(currentBody.catalog.groups[0].id, 'deepseek')

    const candidates = await httpRequest(server.port, { path: '/desktop/live2d/session/candidates?limit=1', headers })
    const candidateBody = jsonOf(candidates)
    assert.equal(candidates.status, 200)
    assert.equal(candidateBody.sessions.length, 1)
    assert.deepEqual(Object.keys(candidateBody.sessions[0]).sort(), ['sessionId', 'status', 'title', 'updatedAt'])

    const bound = await httpRequest(server.port, {
      method: 'POST',
      path: '/desktop/live2d/session/bind',
      headers: { ...headers, 'content-type': 'application/json' },
      body: { sessionId: 'ses-a' },
    })
    assert.equal(bound.status, 200)
    assert.equal(jsonOf(bound).session.sessionId, 'ses-a')
    assert.equal(session.binding.sessionId, 'ses-a')

    const missing = await httpRequest(server.port, {
      method: 'POST',
      path: '/desktop/live2d/session/bind',
      headers: { ...headers, 'content-type': 'application/json' },
      body: { sessionId: 'ses-gone' },
    })
    assert.equal(missing.status, 404)
    assert.equal(jsonOf(missing).reason, 'session-not-found')

    const selected = await httpRequest(server.port, {
      method: 'POST',
      path: '/desktop/live2d/session/select',
      headers: { ...headers, 'content-type': 'application/json' },
      body: { sessionId: 'ses-a', model: 'deepseek-v4.1-flash', reasoningEffort: 'high' },
    })
    assert.equal(selected.status, 200)
    assert.equal(jsonOf(selected).session.model.model, 'deepseek-v4.1-flash')
    assert.equal(session.calls.length, 1)
  } finally {
    await server.close()
  }
})

test('desktop session POSTs reject a cross-site Origin', async () => {
  const built = createDesktopRoutes(makeConfig(), { bus: createCueBus({ ringSize: 8 }) }, {
    libDir: tempDir('fatfish-p2-lib-'),
    session: fakeSessionService(),
    call: fakeCallService(),
  })
  const server = await startServer(built)
  try {
    const response = await httpRequest(server.port, {
      method: 'POST',
      path: '/desktop/live2d/session/bind',
      headers: {
        authorization: `Bearer ${TOKEN}`,
        origin: 'https://evil.example',
        'content-type': 'application/json',
      },
      body: { sessionId: 'ses-a' },
    })
    assert.equal(response.status, 403)
    assert.equal(jsonOf(response).reason, 'cross-origin')
  } finally {
    await server.close()
  }
})

test('desktop call routes start, end and list records', async () => {
  const built = createDesktopRoutes(makeConfig(), { bus: createCueBus({ ringSize: 8 }) }, {
    libDir: tempDir('fatfish-p2-lib-'),
    session: fakeSessionService(),
    call: fakeCallService(),
  })
  const server = await startServer(built)
  try {
    const headers = { authorization: `Bearer ${TOKEN}` }
    const idle = await httpRequest(server.port, { path: '/desktop/live2d/call', headers })
    assert.equal(idle.status, 200)
    assert.equal(jsonOf(idle).call.state, 'idle')

    const start = await httpRequest(server.port, {
      method: 'POST',
      path: '/desktop/live2d/call',
      headers: { ...headers, 'content-type': 'application/json' },
      body: { action: 'start', sessionId: 'ses-a' },
    })
    assert.equal(start.status, 200)
    const started = jsonOf(start)
    assert.equal(started.callId, 'c-1')
    assert.equal(started.startedAt, 1000)
    assert.equal(started.serverTime, 1000)
    assert.equal(started.call.state, 'active')

    const end = await httpRequest(server.port, {
      method: 'POST',
      path: '/desktop/live2d/call',
      headers: { ...headers, 'content-type': 'application/json' },
      body: { action: 'end', callId: 'c-1', reason: 'hangup' },
    })
    assert.equal(end.status, 200)
    assert.equal(jsonOf(end).record.durationMs, 1000)
    assert.equal(jsonOf(end).call.state, 'ended')

    const records = await httpRequest(server.port, { path: '/desktop/live2d/call/records?limit=10', headers })
    assert.equal(records.status, 200)
    assert.equal(jsonOf(records).records[0].callId, 'c-1')

    const unknown = await httpRequest(server.port, {
      method: 'POST',
      path: '/desktop/live2d/call',
      headers: { ...headers, 'content-type': 'application/json' },
      body: { action: 'nonsense' },
    })
    assert.equal(unknown.status, 400)
  } finally {
    await server.close()
  }
})

test('a hung sessionController answers the P2 routes quickly (200 empty / 504), never hangs', async () => {
  const session = createSessionService({
    getController: () => ({ list: () => new Promise(() => {}) }),
    stateDir: path.join(tempDir('fatfish-p2-hang-'), 'state'),
    callTimeoutMs: 80,
    discover: true,
  })
  const built = createDesktopRoutes(makeConfig(), { bus: createCueBus({ ringSize: 8 }) }, {
    libDir: tempDir('fatfish-p2-lib-'),
    session,
    call: fakeCallService(),
  })
  const server = await startServer(built)
  const headers = { authorization: `Bearer ${TOKEN}` }
  try {
    const started = Date.now()
    const candidates = await httpRequest(server.port, { path: '/desktop/live2d/session/candidates', headers })
    const elapsed = Date.now() - started
    // The cache-first path must be instant: list() is not awaited (lead fix).
    assert.ok(elapsed < 100, `candidates took ${elapsed} ms; it must answer from cache`)
    assert.equal(candidates.status, 200)
    const body = jsonOf(candidates)
    assert.equal(body.ok, true)
    assert.deepEqual(body.sessions, [])
    assert.equal(body.degraded, true)
    assert.equal(body.reason, 'no-cache')

    const current = await httpRequest(server.port, { path: '/desktop/live2d/session', headers })
    assert.equal(current.status, 200)
    const currentBody = jsonOf(current)
    assert.equal(currentBody.catalogUnavailable, true)

    // Two bounded refreshes (background path) open the circuit; the route stays
    // instant and the hung list() is never called again.
    await session.refresh()
    await session.refresh()
    const diagnostics = session.diagnostics()
    assert.equal(diagnostics.circuitOpen, true)
    assert.ok(diagnostics.timeouts.includes('list'))
    const again = await httpRequest(server.port, { path: '/desktop/live2d/session/candidates', headers })
    assert.ok((await httpRequest).constructor) // keep lint quiet
    assert.equal(again.status, 200)
  } finally {
    await server.close()
  }
})

test('a hung selectModel answers 504 model-selection-timeout', async () => {
  const session = createSessionService({
    getController: () => ({
      list: async () => [{
        sessionId: 'ses-a',
        updatedAt: 1,
        projections: { values: { title: '修打包脚本' } },
      }],
      modelCatalog: async () => ({
        default: { provider: 'deepseek', model: 'deepseek-v4.1-flash' },
        groups: [{ id: 'deepseek', models: [{ id: 'deepseek-v4.1-flash', name: 'Flash' }] }],
      }),
      selectModel: () => new Promise(() => {}),
    }),
    stateDir: path.join(tempDir('fatfish-p2-sel-'), 'state'),
    callTimeoutMs: 80,
    discover: true,
  })
  const built = createDesktopRoutes(makeConfig(), { bus: createCueBus({ ringSize: 8 }) }, {
    libDir: tempDir('fatfish-p2-lib-'),
    session,
    call: fakeCallService(),
  })
  const server = await startServer(built)
  const headers = { authorization: `Bearer ${TOKEN}` }
  try {
    const bound = await httpRequest(server.port, {
      method: 'POST',
      path: '/desktop/live2d/session/bind',
      headers: { ...headers, 'content-type': 'application/json' },
      body: { sessionId: 'ses-a' },
    })
    assert.equal(bound.status, 200)
    // The catalog row comes from the background refresh (routes never list()).
    await session.refresh()
    const started = Date.now()
    const selected = await httpRequest(server.port, {
      method: 'POST',
      path: '/desktop/live2d/session/select',
      headers: { ...headers, 'content-type': 'application/json' },
      body: { model: 'deepseek-v4.1-flash', reasoningEffort: 'high' },
    })
    assert.ok(Date.now() - started < 1500)
    assert.equal(selected.status, 504)
    assert.equal(jsonOf(selected).reason, 'model-selection-timeout')
  } finally {
    await server.close()
  }
})

test('discovery is off by default: candidates answer discover-off with 0 list() calls', async () => {
  let listCalls = 0
  const session = createSessionService({
    getController: () => ({
      list: () => { listCalls += 1; return new Promise(() => {}) },
      modelCatalog: async () => null,
    }),
    stateDir: path.join(tempDir('fatfish-p2-off-'), 'state'),
    callTimeoutMs: 40,
  })
  const built = createDesktopRoutes(makeConfig(), { bus: createCueBus({ ringSize: 8 }) }, {
    libDir: tempDir('fatfish-p2-lib-'),
    session,
    call: fakeCallService(),
  })
  const server = await startServer(built)
  try {
    const headers = { authorization: `Bearer ${TOKEN}` }
    const started = Date.now()
    const candidates = await httpRequest(server.port, { path: '/desktop/live2d/session/candidates', headers })
    assert.ok(Date.now() - started < 100)
    assert.equal(candidates.status, 200)
    const body = jsonOf(candidates)
    assert.equal(body.reason, 'discover-off')
    assert.deepEqual(body.sessions, [])
    assert.equal(listCalls, 0, 'the default must never call list()')

    const current = await httpRequest(server.port, { path: '/desktop/live2d/session', headers })
    assert.equal(current.status, 200)
    assert.equal(jsonOf(current).catalogUnavailable, true)

    // Binding is local: a hand-written sessionId still works for the call flow,
    // and the client-provided modelSelection reaches bind.json (discover-off).
    const bound = await httpRequest(server.port, {
      method: 'POST',
      path: '/desktop/live2d/session/bind',
      headers: { ...headers, 'content-type': 'application/json' },
      body: {
        sessionId: 'ses-manual',
        title: '手工会话',
        model: { provider: 'deepseek', model: 'deepseek-v4.1-flash' },
        reasoningEffort: 'high',
      },
    })
    assert.equal(bound.status, 200)
    assert.equal(jsonOf(bound).session.sessionId, 'ses-manual')
    assert.equal(jsonOf(bound).session.title, '手工会话')
    assert.deepEqual(jsonOf(bound).session.model, { provider: 'deepseek', model: 'deepseek-v4.1-flash' })
    assert.equal(jsonOf(bound).session.reasoningEffort, 'high')
    assert.equal(listCalls, 0)

    // The panel reads the same selection back from /session (no discovery).
    const boundSession = await httpRequest(server.port, { path: '/desktop/live2d/session', headers })
    assert.deepEqual(jsonOf(boundSession).session.model, { provider: 'deepseek', model: 'deepseek-v4.1-flash' })
    assert.equal(jsonOf(boundSession).session.reasoningEffort, 'high')

    const cookieBound = await httpRequest(server.port, { path: '/desktop/live2d/info', headers })
    assert.equal(jsonOf(cookieBound).session.discover, false)
  } finally {
    await server.close()
  }
})

test('/info reports the P2 availability flags', async () => {
  const built = createDesktopRoutes(makeConfig(), { bus: createCueBus({ ringSize: 8 }) }, {
    libDir: tempDir('fatfish-p2-lib-'),
    session: fakeSessionService(),
    call: fakeCallService(),
  })
  const server = await startServer(built)
  try {
    const cookie = await bindCookie(server.port)
    const info = await httpRequest(server.port, { path: '/desktop/live2d/info', headers: { cookie } })
    const body = jsonOf(info)
    assert.equal(info.status, 200)
    assert.equal(body.session.available, true)
    assert.equal(body.session.bound, false)
    assert.equal(body.call.available, true)
    assert.equal(body.call.state, 'idle')
  } finally {
    await server.close()
  }
})

test('without the P2 services the routes answer 503 instead of failing', async () => {
  const built = createDesktopRoutes(makeConfig(), { bus: createCueBus({ ringSize: 8 }) }, {
    libDir: tempDir('fatfish-p2-lib-'),
  })
  const server = await startServer(built)
  try {
    const headers = { authorization: `Bearer ${TOKEN}` }
    const session = await httpRequest(server.port, { path: '/desktop/live2d/session', headers })
    assert.equal(session.status, 503)
    assert.equal(jsonOf(session).reason, 'session-unavailable')
    const call = await httpRequest(server.port, { path: '/desktop/live2d/call', headers })
    assert.equal(call.status, 503)
    assert.equal(jsonOf(call).reason, 'call-unavailable')
  } finally {
    await server.close()
  }
})

/* ---------------- Web ops ---------------- */

test('Web session/call ops expose the same data with the same-origin gate', async () => {
  const session = fakeSessionService()
  const call = fakeCallService()
  const route = createModelRoute(makeConfig(), { session, call })

  const current = await route.handle(new Request(`http://x${WEB}?op=session`))
  assert.equal(current.status, 200)
  assert.equal((await current.json()).bound, false)

  const bound = await route.handle(new Request(`http://x${WEB}?op=session-bind`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'sec-fetch-site': 'same-origin' },
    body: JSON.stringify({ sessionId: 'ses-a' }),
  }))
  assert.equal(bound.status, 200)
  assert.equal((await bound.json()).session.sessionId, 'ses-a')

  const crossOrigin = await route.handle(new Request(`http://x${WEB}?op=session-bind`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: 'https://evil.example' },
    body: JSON.stringify({ sessionId: 'ses-a' }),
  }))
  assert.equal(crossOrigin.status, 403)
  assert.equal((await crossOrigin.json()).reason, 'cross-origin')

  const status = await route.handle(new Request(`http://x${WEB}?op=session-status`))
  const statusBody = await status.json()
  assert.equal(status.status, 200)
  assert.deepEqual(Object.keys(statusBody).sort(), [
    'at', 'bound', 'call', 'catalog', 'catalogUnavailable', 'companion', 'degraded', 'missed', 'ok', 'reason', 'screen', 'serverTime', 'session',
  ])
  assert.equal(statusBody.call.state, 'idle')

  const candidates = await route.handle(new Request(`http://x${WEB}?op=session-candidates`))
  assert.equal((await candidates.json()).sessions.length, 2)

  const selected = await route.handle(new Request(`http://x${WEB}?op=session-select`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ sessionId: 'ses-a', model: 'deepseek-v4.1-flash', reasoningEffort: 'high' }),
  }))
  assert.equal(selected.status, 200)
  assert.equal((await selected.json()).session.reasoningEffort, 'high')

  const start = await route.handle(new Request(`http://x${WEB}?op=call`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'start', sessionId: 'ses-a' }),
  }))
  assert.equal(start.status, 200)
  assert.equal((await start.json()).call.state, 'active')

  const state = await route.handle(new Request(`http://x${WEB}?op=call`))
  assert.equal((await state.json()).call.callId, 'c-1')

  const records = await route.handle(new Request(`http://x${WEB}?op=call-records`))
  assert.equal((await records.json()).records.length, 1)

  const acknowledge = await route.handle(new Request(`http://x${WEB}?op=call`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'ack' }),
  }))
  assert.equal((await acknowledge.json()).ok, true)
})
