/**
 * R10 · screen-observation toggle routes.
 *
 *   GET/POST /desktop/live2d/companion/screen   (Bearer/cookie, origin gate)
 *   GET  ?op=screen-state     / POST ?op=screen-toggle   (same-origin Web)
 *
 * The toggle must publish one `screen.state` SSE frame and must not disturb the
 * companion/session/call surfaces.
 *
 * Run: node --test test/screen-routes.test.mjs
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtempSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { createDesktopRoutes, createModelRoute } from '../routes.js'
import { createCueBus } from '../bridge/cue-bus.js'
import { createScreenState } from '../bridge/screen-state.js'

const TOKEN = 'screen-toggle-token-0123456789abcdef'
const SCREEN_PATH = '/desktop/live2d/companion/screen'

function tempDir() {
  return mkdtempSync(path.join(os.tmpdir(), 'fatfish-screen-routes-'))
}

function makeConfig(stateDir) {
  return {
    desktop: {
      enabled: true,
      bindToken: TOKEN,
      hostId: 'luo-test',
      label: '姐姐·测试',
      stateDir,
    },
  }
}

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

test('desktop screen route: auth, toggle and one SSE frame', async () => {
  const stateDir = tempDir()
  const screen = createScreenState({ stateDir })
  const bus = createCueBus({ ringSize: 16 })
  const frames = []
  bus.subscribe(frame => frames.push(frame))
  const built = createDesktopRoutes(makeConfig(stateDir), { bus }, { libDir: tempDir(), screen })
  const server = await startServer(built)
  const headers = { authorization: `Bearer ${TOKEN}` }
  try {
    const anonymous = await httpRequest(server.port, { path: SCREEN_PATH })
    assert.equal(anonymous.status, 401)

    const initial = await httpRequest(server.port, { path: SCREEN_PATH, headers })
    assert.equal(initial.status, 200)
    assert.deepEqual({ enabled: jsonOf(initial).enabled }, { enabled: true })

    const off = await httpRequest(server.port, {
      method: 'POST',
      path: SCREEN_PATH,
      headers: { ...headers, 'content-type': 'application/json' },
      body: { enabled: false },
    })
    assert.equal(off.status, 200)
    assert.equal(jsonOf(off).enabled, false)
    assert.equal(screen.enabled, false)
    const frame = frames.filter(item => item.type === 'screen.state').at(-1)
    assert.ok(frame, 'toggling publishes a screen.state frame')
    assert.equal(frame.data.enabled, false)

    const crossOrigin = await httpRequest(server.port, {
      method: 'POST',
      path: SCREEN_PATH,
      headers: { ...headers, origin: 'https://evil.example', 'content-type': 'application/json' },
      body: { enabled: true },
    })
    assert.equal(crossOrigin.status, 403)

    const invalid = await httpRequest(server.port, {
      method: 'POST',
      path: SCREEN_PATH,
      headers: { ...headers, 'content-type': 'application/json' },
      body: { enabled: 'yes' },
    })
    assert.equal(invalid.status, 400)
    assert.equal(jsonOf(invalid).reason, 'enabled-required')
  } finally {
    await server.close()
  }
})

test('Web ops expose and toggle the same state; session-status carries it', async () => {
  const stateDir = tempDir()
  const screen = createScreenState({ stateDir })
  const bus = createCueBus({ ringSize: 16 })
  const frames = []
  bus.subscribe(frame => frames.push(frame))
  const session = {
    async current() {
      return { ok: true, bound: false, session: null, catalog: null, catalogUnavailable: true, degraded: false, at: 1 }
    },
  }
  const call = {
    state() {
      return { ok: true, call: { state: 'idle', since: null, durationMs: 0, sessionId: null }, missed: 0, serverTime: 1 }
    },
  }
  const route = createModelRoute(makeConfig(stateDir), { screen, bus, session, call })

  const state = await route.handle(new Request('http://x/api/live2d-fatfish?op=screen-state'))
  assert.equal(state.status, 200)
  assert.equal((await state.json()).enabled, true)

  const toggled = await route.handle(new Request('http://x/api/live2d-fatfish?op=screen-toggle', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'sec-fetch-site': 'same-origin' },
    body: JSON.stringify({ enabled: false }),
  }))
  assert.equal(toggled.status, 200)
  assert.equal((await toggled.json()).enabled, false)
  assert.equal(frames.filter(item => item.type === 'screen.state').at(-1)?.data.enabled, false)

  const crossOrigin = await route.handle(new Request('http://x/api/live2d-fatfish?op=screen-toggle', {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: 'https://evil.example' },
    body: JSON.stringify({ enabled: true }),
  }))
  assert.equal(crossOrigin.status, 403)

  const status = await route.handle(new Request('http://x/api/live2d-fatfish?op=session-status'))
  const statusBody = await status.json()
  assert.deepEqual(statusBody.screen, { enabled: false })
  // The rest of the companion surfaces keep answering.
  assert.equal(statusBody.call.state, 'idle')
})
