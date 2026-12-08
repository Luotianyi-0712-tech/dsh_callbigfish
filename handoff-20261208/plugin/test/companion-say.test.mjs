/**
 * R10 M1 §5 · `companion-say` (the owner's deterministic stage probe) and §1
 * read-only presence diagnostics.
 *
 * Proves, over the wire where it matters:
 *
 *   - `POST /desktop/live2d/companion/say` needs a Bearer token or the bind
 *     cookie (exactly the `/info` gate), then publishes one cue + one settled
 *     `source:'test'` speech onto the shared bus so the stage speaks now;
 *   - `POST /api/live2d-fatfish?op=companion-say` does the same for the
 *     same-origin Web page without a credential, and rejects cross-origin;
 *   - text is required, ≤200 characters, and `emotion` is validated;
 *   - the same text inside 10 s is deduped (no second speech);
 *   - no bus → 503 `{ok:false,reason:'bus-unavailable'}`;
 *   - `GET ?op=presence` and `/info.presence` report the *real* heartbeat state
 *     (path/running/writes/error/on-disk freshness) without a restart.
 *
 * Run: node --test test/companion-say.test.mjs
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import {
  COMPANION_SAY_MAX_CHARS,
  createDesktopRoutes,
  createModelRoute,
} from '../routes.js'
import { createCueBus } from '../bridge/cue-bus.js'

const TOKEN = 'say-bind-token-0123456789abcdef0123'
const SAY_PATH = '/desktop/live2d/companion/say'
const INFO_PATH = '/desktop/live2d/info'
const WEB = '/api/live2d-fatfish'

/* ------------------------------------------------------------------ */
/* fixtures                                                           */
/* ------------------------------------------------------------------ */

function tempDir(prefix = 'fatfish-say-') {
  return mkdtempSync(path.join(os.tmpdir(), prefix))
}

function makeConfig(extra = {}) {
  return {
    ...extra,
    desktop: {
      enabled: true,
      bindToken: TOKEN,
      hostId: 'luo-test',
      label: '姐姐·测试',
      stateDir: tempDir('fatfish-say-state-'),
      ...(extra.desktop || {}),
    },
  }
}

function collectFrames() {
  const bus = createCueBus({ ringSize: 32 })
  const frames = []
  bus.subscribe(frame => frames.push(frame))
  return { bus, frames }
}

/** The bridge object the routes read (`bus` today, `presence` for `/info`). */
function makeBridge({ bus, presence = null } = {}) {
  return { bus, presence }
}

function fakePresence({ path: file, errorLog = null, lastError = null } = {}) {
  const at = Date.now()
  const diagnostics = {
    path: file,
    running: true,
    heartbeatMs: 2000,
    retryMs: 10_000,
    retries: 0,
    writes: 3,
    failures: lastError ? 1 : 0,
    startedAt: at - 6000,
    lastWriteAt: at - 120,
    lastError,
    errorLog,
    pid: process.pid,
  }
  return {
    path: file,
    running: true,
    heartbeatMs: 2000,
    diagnostics: () => diagnostics,
  }
}

/* ------------------------------------------------------------------ */
/* http helpers                                                       */
/* ------------------------------------------------------------------ */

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

async function postSay(port, body, headers = { authorization: `Bearer ${TOKEN}` }) {
  const response = await httpRequest(port, {
    method: 'POST',
    path: SAY_PATH,
    headers: { 'content-type': 'application/json', ...headers },
    body,
  })
  return { ...response, json: jsonOf(response) }
}

/* ------------------------------------------------------------------ */
/* desktop surface                                                    */
/* ------------------------------------------------------------------ */

test('companion/say needs the /info credential, then publishes one cue + one test speech', async () => {
  const { bus, frames } = collectFrames()
  const built = createDesktopRoutes(makeConfig(), makeBridge({ bus }), { libDir: tempDir('fatfish-say-lib-') })
  const server = await startServer(built)
  const text = '主人，本鱼在呢。'
  try {
    const anonymous = await postSay(server.port, { text }, {})
    assert.equal(anonymous.status, 401)
    assert.equal(anonymous.json.ok, false)
    assert.equal(anonymous.json.reason, 'cookie-or-bearer-required')
    assert.equal(frames.length, 0, 'an unauthenticated probe must publish nothing')

    const response = await postSay(server.port, { text, emotion: 'happy' })
    assert.equal(response.status, 200)
    assert.equal(response.json.ok, true)
    assert.match(response.json.id, /^sp-test-\d+$/)
    assert.equal(typeof response.json.at, 'number')

    // One cue (so the face/gesture changes) and one settled speech, both
    // marked `source:'test'` so the stage treats them as a companion line.
    assert.equal(frames.length, 2)
    const [cue, speech] = frames
    assert.equal(cue.type, 'cue')
    assert.equal(cue.data.emotion, 'happy')
    assert.equal(cue.data.source, 'test')
    assert.equal(speech.type, 'speech')
    assert.equal(speech.data.phase, 'settle')
    assert.equal(speech.data.text, text)
    assert.equal(speech.data.id, response.json.id)
    assert.equal(speech.data.source, 'test')
    assert.equal(speech.data.companion, true)
    assert.equal(speech.data.at, response.json.at)
  } finally {
    await server.close()
  }
})

test('companion/say rejects cross-site browsers (Origin / Sec-Fetch-Site) and allows same-origin/loopback', async () => {
  const { bus, frames } = collectFrames()
  const built = createDesktopRoutes(makeConfig(), makeBridge({ bus }), { libDir: tempDir('fatfish-say-lib-') })
  const server = await startServer(built)
  const origin = `http://127.0.0.1:${server.port}`
  const auth = { authorization: `Bearer ${TOKEN}` }
  try {
    // A browser page on another site must never reach a state-changing probe.
    const crossOrigin = await postSay(server.port, { text: '跨源' }, { ...auth, origin: 'https://evil.example' })
    assert.equal(crossOrigin.status, 403)
    assert.deepEqual(crossOrigin.json, { ok: false, reason: 'cross-origin' })
    assert.equal(frames.length, 0)

    // The browser's own label is enough even when Origin looks convincing.
    const crossSite = await postSay(
      server.port,
      { text: '跨站' },
      { ...auth, origin, 'sec-fetch-site': 'cross-site' },
    )
    assert.equal(crossSite.status, 403)
    assert.equal(frames.length, 0)

    // Same-origin is the desktop stage's normal case.
    const sameOrigin = await postSay(server.port, { text: '同源' }, { ...auth, origin, 'sec-fetch-site': 'same-origin' })
    assert.equal(sameOrigin.status, 200)
    assert.equal(sameOrigin.json.ok, true)
    assert.equal(frames.length, 2)

    // "本机" rule: a loopback origin talking to a loopback listener is allowed
    // even when the port differs (the shell may be proxied/re-bound).
    const loopback = await postSay(server.port, { text: '本机' }, { ...auth, origin: 'http://localhost:40000' })
    assert.equal(loopback.status, 200)
    assert.equal(frames.length, 4)

    // A non-loopback origin with a mismatched Host stays rejected.
    const lan = await postSay(server.port, { text: '别的机器' }, { ...auth, origin: 'http://10.0.0.7:8080' })
    assert.equal(lan.status, 403)
    assert.equal(frames.length, 4)
  } finally {
    await server.close()
  }
})

test('the bind cookie is enough and the response text can carry any emotion', async () => {
  const { bus, frames } = collectFrames()
  const built = createDesktopRoutes(makeConfig(), makeBridge({ bus }), { libDir: tempDir('fatfish-say-lib-') })
  const server = await startServer(built)
  try {
    const bound = await httpRequest(server.port, {
      method: 'POST',
      path: '/desktop/live2d/auth',
      headers: { authorization: `Bearer ${TOKEN}` },
    })
    assert.equal(bound.status, 200)
    const raw = bound.headers['set-cookie']
    const cookie = (Array.isArray(raw) ? raw : raw ? [raw] : [])
      .map(line => String(line).split(';')[0].trim()).join('; ')
    assert.ok(cookie.length > 0)

    const response = await postSay(server.port, { text: '咕噜～' }, { cookie })
    assert.equal(response.status, 200)
    assert.equal(response.json.ok, true)
    const cue = frames.find(frame => frame.type === 'cue')
    assert.equal(cue.data.emotion, 'neutral', 'no emotion means a neutral cue')
  } finally {
    await server.close()
  }
})

test('companion/say validates text and emotion', async () => {
  const { bus } = collectFrames()
  const built = createDesktopRoutes(makeConfig(), makeBridge({ bus }), { libDir: tempDir('fatfish-say-lib-') })
  const server = await startServer(built)
  try {
    const missing = await postSay(server.port, {})
    assert.equal(missing.status, 400)
    assert.equal(missing.json.reason, 'text-required')

    const blank = await postSay(server.port, { text: '   ' })
    assert.equal(blank.status, 400)
    assert.equal(blank.json.reason, 'text-required')

    const tooLong = await postSay(server.port, { text: '咕'.repeat(COMPANION_SAY_MAX_CHARS + 1) })
    assert.equal(tooLong.status, 400)
    assert.equal(tooLong.json.reason, 'text-too-long')

    const atLimit = await postSay(server.port, { text: '咕'.repeat(COMPANION_SAY_MAX_CHARS) })
    assert.equal(atLimit.status, 200)
    assert.equal(atLimit.json.ok, true)

    const badEmotion = await postSay(server.port, { text: '第二句', emotion: 'furious' })
    assert.equal(badEmotion.status, 400)
    assert.equal(badEmotion.json.reason, 'invalid-emotion')

    const invalidJson = await postSay(server.port, '{not json')
    assert.equal(invalidJson.status, 400)
    assert.equal(invalidJson.json.reason, 'invalid-json')
  } finally {
    await server.close()
  }
})

test('the same text is deduped for 10 s; a different line still speaks', async () => {
  const { bus, frames } = collectFrames()
  const built = createDesktopRoutes(makeConfig(), makeBridge({ bus }), { libDir: tempDir('fatfish-say-lib-') })
  const server = await startServer(built)
  try {
    const first = await postSay(server.port, { text: '重复的一句' })
    assert.equal(first.status, 200)
    assert.equal(first.json.deduped, undefined)
    assert.equal(frames.length, 2)

    const second = await postSay(server.port, { text: '重复的一句' })
    assert.equal(second.status, 200)
    assert.equal(second.json.ok, true)
    assert.equal(second.json.deduped, true)
    assert.equal(second.json.id, first.json.id)
    assert.equal(second.json.at, first.json.at)
    assert.equal(frames.length, 2, 'a duplicate must not publish again')

    const third = await postSay(server.port, { text: '换一句' })
    assert.equal(third.status, 200)
    assert.equal(third.json.deduped, undefined)
    assert.notEqual(third.json.id, first.json.id)
    assert.equal(frames.length, 4)
  } finally {
    await server.close()
  }
})

test('no bus answers 503 bus-unavailable', async () => {
  // `bridge: null` means the cue bus never got wired (desktop bridge failed).
  const built = createDesktopRoutes(makeConfig(), null, { libDir: tempDir('fatfish-say-lib-') })
  const server = await startServer(built)
  try {
    const response = await postSay(server.port, { text: '有人吗' })
    assert.equal(response.status, 503)
    assert.deepEqual(response.json, { ok: false, reason: 'bus-unavailable' })
  } finally {
    await server.close()
  }
})

/* ------------------------------------------------------------------ */
/* Web op + presence diagnostics                                     */
/* ------------------------------------------------------------------ */

test('the Web op=companion-say works same-origin without a credential and blocks cross-origin', async () => {
  const { bus, frames } = collectFrames()
  const route = createModelRoute(makeConfig(), { bus, presence: null })

  const sameOrigin = await route.handle(new Request(`http://x${WEB}?op=companion-say`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'sec-fetch-site': 'same-origin' },
    body: JSON.stringify({ text: '网页里的测试台词', emotion: 'shy' }),
  }))
  assert.equal(sameOrigin.status, 200)
  const body = await sameOrigin.json()
  assert.equal(body.ok, true)
  assert.match(body.id, /^sp-test-\d+$/)
  assert.equal(frames.length, 2)
  assert.equal(frames[1].data.text, '网页里的测试台词')
  assert.equal(frames[1].data.source, 'test')

  const crossOrigin = await route.handle(new Request(`http://x${WEB}?op=companion-say`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: 'https://evil.example' },
    body: JSON.stringify({ text: '不该出现' }),
  }))
  assert.equal(crossOrigin.status, 403)
  assert.deepEqual(await crossOrigin.json(), { ok: false, reason: 'cross-origin' })
  assert.equal(frames.length, 2)

  const missing = await route.handle(new Request(`http://x${WEB}?op=companion-say`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({}),
  }))
  assert.equal(missing.status, 400)
  assert.deepEqual(await missing.json(), { ok: false, reason: 'text-required' })

  const noBus = createModelRoute(makeConfig(), {})
  const unavailable = await noBus.handle(new Request(`http://x${WEB}?op=companion-say`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: '没有总线' }),
  }))
  assert.equal(unavailable.status, 503)
  assert.deepEqual(await unavailable.json(), { ok: false, reason: 'bus-unavailable' })
})

test('op=presence reports the heartbeat without a credential', async () => {
  const dir = tempDir('fatfish-say-presence-')
  const presenceFile = path.join(dir, 'fatfish-presence.json')
  const grantFile = path.join(dir, 'desktop-token')
  const now = Date.now()
  writeFileSync(presenceFile, JSON.stringify({
    v: 1,
    kind: 'dsh-live2d-fatfish-presence',
    hostId: 'win-local',
    baseUrl: 'http://127.0.0.1:8080',
    port: 8080,
    protocol: 1,
    stageVersion: 2,
    grantFile,
    pid: process.pid,
    hostname: '言灵-时间零',
    heartbeatMs: 2000,
    startedAt: now - 60_000,
    updatedAt: now - 200,
  }))
  try {
    const route = createModelRoute(
      { desktop: { enabled: true, presenceFile, stateDir: dir } },
      { presence: () => fakePresence({ path: presenceFile }) },
    )
    const response = await route.handle(new Request(`http://x${WEB}?op=presence`))
    assert.equal(response.status, 200)
    const body = await response.json()
    assert.equal(body.ok, true)
    assert.equal(body.presence.running, true)
    assert.equal(body.presence.heartbeatMs, 2000)
    assert.equal(body.presence.writes, 3)
    assert.equal(body.presence.error, null)
    assert.equal(body.file.exists, true)
    assert.equal(body.file.stale, false)
    assert.equal(body.file.grantFile, grantFile)
    assert.equal(body.file.port, 8080)
    assert.equal(body.file.baseUrl, 'http://127.0.0.1:8080')
    assert.ok(body.file.ageMs >= 0)

    // A failing heartbeat is diagnosable from the same op.
    const failing = createModelRoute(
      { desktop: { enabled: true, presenceFile, stateDir: dir } },
      {
        presence: () => fakePresence({
          path: presenceFile,
          errorLog: path.join(dir, 'presence-error.log'),
          lastError: { at: now, stage: 'write-failed', code: 'EPERM', message: 'denied' },
        }),
      },
    )
    const failed = await failing.handle(new Request(`http://x${WEB}?op=presence`))
    const failedBody = await failed.json()
    assert.equal(failedBody.presence.error.code, 'EPERM')
    assert.equal(failedBody.presence.errorLog, path.join(dir, 'presence-error.log'))
    assert.equal(failedBody.file.exists, true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('/info.presence carries the real heartbeat state (running/error/path/updatedAt)', async () => {
  const dir = tempDir('fatfish-say-info-')
  const presenceFile = path.join(dir, 'fatfish-presence.json')
  const grantFile = path.join(dir, 'desktop-token')
  const now = Date.now()
  writeFileSync(presenceFile, JSON.stringify({
    v: 1, kind: 'dsh-live2d-fatfish-presence', hostId: 'win-local', grantFile, pid: process.pid,
    heartbeatMs: 2000, startedAt: now - 5000, updatedAt: now - 100,
  }))
  const config = makeConfig({ desktop: { presenceFile, stateDir: dir } })
  const built = createDesktopRoutes(config, makeBridge({ bus: collectFrames().bus, presence: fakePresence({ path: presenceFile }) }), { libDir: tempDir('fatfish-say-lib-') })
  const server = await startServer(built)
  try {
    const unauthorized = await httpRequest(server.port, { path: INFO_PATH })
    assert.equal(unauthorized.status, 401)

    const response = await httpRequest(server.port, {
      path: INFO_PATH,
      headers: { authorization: `Bearer ${TOKEN}` },
    })
    assert.equal(response.status, 200)
    const info = jsonOf(response)
    assert.equal(info.presence.file, presenceFile)
    assert.equal(info.presence.running, true)
    assert.equal(info.presence.writes, 3)
    assert.equal(info.presence.error, null)
    assert.equal(info.presence.grantFile, grantFile)
    assert.equal(typeof info.presence.updatedAt, 'number')
    assert.equal(info.presence.onDisk.exists, true)
    assert.equal(info.presence.onDisk.ok, true)
  } finally {
    await server.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
