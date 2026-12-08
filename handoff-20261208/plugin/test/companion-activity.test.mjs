/**
 * R10 hotfix · owner activity / 「叫醒她」.
 *
 *   - a desktop interaction (`/desktop/live2d/interaction`) resets the ignored
 *     streak (`policy.noteUserActivity`);
 *   - `POST /desktop/live2d/companion/activity` (Bearer/cookie, origin gate) and
 *     the same-origin `POST ?op=companion-activity` reset it too and drop the
 *     stale `subagentRunning` fact;
 *   - `?op=session-status` exposes the quiet deadline for the panel line
 *     「她暂时安静：还需 X 分」.
 *
 * Run: node --test test/companion-activity.test.mjs
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtempSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { createDesktopRoutes, createModelRoute } from '../routes.js'
import { createCueBus } from '../bridge/cue-bus.js'

const TOKEN = 'activity-token-0123456789abcdef012345'
const ACTIVITY_PATH = '/desktop/live2d/companion/activity'
const INTERACTION_PATH = '/desktop/live2d/interaction'

function tempDir() {
  return mkdtempSync(path.join(os.tmpdir(), 'fatfish-activity-'))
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

function fakeCompanion() {
  const calls = []
  let ignoredRemainingMs = 3 * 60_000
  let ignoredUntil = 1_700_000_000_000
  return {
    calls,
    snapshot() {
      return {
        status: 'ready',
        policy: {
          ignoredStreak: ignoredRemainingMs > 0 ? 2 : 0,
          ignoredUntil,
          ignoredRemainingMs,
          dnd: { mainBusy: false, subagentRunning: true, fullscreen: false },
        },
        lastSilent: { reason: 'ignored-streak', at: 1 },
      }
    },
    noteUserActivity(patch) {
      calls.push(['noteUserActivity', patch?.at])
      ignoredRemainingMs = 0
      ignoredUntil = null
    },
    setDnd(patch, source) {
      calls.push(['setDnd', patch, source])
      return patch
    },
    get ignoredRemainingMs() { return ignoredRemainingMs },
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

test('a desktop interaction resets the ignored streak', async () => {
  const stateDir = tempDir()
  const companion = fakeCompanion()
  const built = createDesktopRoutes(makeConfig(stateDir), { bus: createCueBus({ ringSize: 8 }) }, {
    libDir: tempDir(),
    companion,
  })
  const server = await startServer(built)
  try {
    const cookie = await bindCookie(server.port)
    const tap = await httpRequest(server.port, {
      method: 'POST',
      path: INTERACTION_PATH,
      headers: { cookie, 'content-type': 'application/json' },
      body: { kind: 'tap', zone: 'head', x: 10, y: 20, at: 1234 },
    })
    assert.equal(tap.status, 200)
    assert.ok(companion.calls.some(call => call[0] === 'noteUserActivity'))
    assert.equal(companion.ignoredRemainingMs, 0)
  } finally {
    await server.close()
  }
})

test('POST /companion/activity resets activity and stale subagent facts', async () => {
  const stateDir = tempDir()
  const companion = fakeCompanion()
  const built = createDesktopRoutes(makeConfig(stateDir), { bus: createCueBus({ ringSize: 8 }) }, {
    libDir: tempDir(),
    companion,
  })
  const server = await startServer(built)
  const headers = { authorization: `Bearer ${TOKEN}` }
  try {
    const anonymous = await httpRequest(server.port, { method: 'POST', path: ACTIVITY_PATH })
    assert.equal(anonymous.status, 401)

    const crossOrigin = await httpRequest(server.port, {
      method: 'POST',
      path: ACTIVITY_PATH,
      headers: { ...headers, origin: 'https://evil.example' },
    })
    assert.equal(crossOrigin.status, 403)

    const response = await httpRequest(server.port, {
      method: 'POST',
      path: ACTIVITY_PATH,
      headers,
      body: {},
    })
    assert.equal(response.status, 200)
    const body = jsonOf(response)
    assert.equal(body.ok, true)
    assert.equal(body.ignoredRemainingMs, 0)
    assert.equal(body.ignoredUntil, null)
    assert.ok(companion.calls.some(call => call[0] === 'setDnd' && call[1].subagentRunning === false))
  } finally {
    await server.close()
  }
})

test('without the companion runtime the activity route answers 503', async () => {
  const stateDir = tempDir()
  const built = createDesktopRoutes(makeConfig(stateDir), { bus: createCueBus({ ringSize: 8 }) }, { libDir: tempDir() })
  const server = await startServer(built)
  try {
    const response = await httpRequest(server.port, {
      method: 'POST',
      path: ACTIVITY_PATH,
      headers: { authorization: `Bearer ${TOKEN}` },
      body: {},
    })
    assert.equal(response.status, 503)
    assert.equal(jsonOf(response).reason, 'companion-disabled')
  } finally {
    await server.close()
  }
})

test('Web op companion-activity and session-status expose the quiet state', async () => {
  const stateDir = tempDir()
  const companion = fakeCompanion()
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
  const route = createModelRoute(makeConfig(stateDir), { companion, session, call })

  const status = await route.handle(new Request('http://x/api/live2d-fatfish?op=session-status'))
  const statusBody = await status.json()
  assert.equal(statusBody.companion.status, 'ready')
  assert.equal(statusBody.companion.ignoredRemainingMs, 3 * 60_000)
  assert.equal(statusBody.companion.lastSilent.reason, 'ignored-streak')
  assert.equal(statusBody.companion.dnd.subagentRunning, true)

  const crossOrigin = await route.handle(new Request('http://x/api/live2d-fatfish?op=companion-activity', {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: 'https://evil.example' },
    body: '{}',
  }))
  assert.equal(crossOrigin.status, 403)

  const woke = await route.handle(new Request('http://x/api/live2d-fatfish?op=companion-activity', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'sec-fetch-site': 'same-origin' },
    body: '{}',
  }))
  assert.equal(woke.status, 200)
  assert.equal((await woke.json()).ignoredRemainingMs, 0)
  const after = await (await route.handle(new Request('http://x/api/live2d-fatfish?op=session-status'))).json()
  assert.equal(after.companion.ignoredRemainingMs, 0)
})
