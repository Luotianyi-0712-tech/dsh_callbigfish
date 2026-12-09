/**
 * R10 P3-A · browser-extension video ingest (host side).
 *
 * Covers `plugin/bridge/extension-service.js` and the new routes:
 *   - `POST /desktop/live2d/video` with `X-FatFish-Ext: <token>` (from
 *     `<stateDir>/ext-token`, 0600, generated on first use);
 *   - `OPTIONS` preflight for `chrome-extension://<id>` origins with
 *     `Access-Control-Allow-Headers: X-FatFish-Ext, Content-Type`;
 *   - body normalisation `{url,title,currentTime,duration,paused,muted,
 *     playbackRate,fullscreen,at}` + one `video` SSE frame;
 *   - `GET /api/live2d-fatfish?op=ext-token` (same-origin) for the settings copy.
 *
 * Run: node --test test/extension-video.test.mjs
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { assertPrivate } from './_private.mjs'
import {
  EXT_TOKEN_FILE,
  VIDEO_FRESH_MS,
  createExtensionService,
  isExtensionOrigin,
  normalizeVideo,
} from '../bridge/extension-service.js'
import { createDesktopRoutes, createModelRoute } from '../routes.js'
import { createCueBus } from '../bridge/cue-bus.js'

const TOKEN = 'p3-bind-token-0123456789abcdef012345'
const EXT_ORIGIN = 'chrome-extension://abcdefghijklmnopabcdefghijklmnop'

function tempDir(prefix = 'fatfish-ext-') {
  return mkdtempSync(path.join(os.tmpdir(), prefix))
}

function makeConfig(stateDir) {
  return {
    desktop: {
      enabled: true,
      bindToken: TOKEN,
      hostId: 'luo-test',
      label: '姐姐·测试',
      stateDir: stateDir || tempDir('fatfish-ext-state-'),
      extId: 'abcdefghijklmnopabcdefghijklmnop',
    },
  }
}

function captureBus() {
  const bus = createCueBus({ ringSize: 16 })
  const frames = []
  bus.subscribe(frame => frames.push(frame))
  return { bus, frames }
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

/* ------------------------------------------------------------------ */
/* service                                                           */
/* ------------------------------------------------------------------ */

test('the extension token is generated once, 0600, and checked in constant time', () => {
  const dir = tempDir()
  try {
    const service = createExtensionService({ stateDir: dir })
    const token = service.token
    assert.ok(token.length >= 40)
    const file = path.join(dir, EXT_TOKEN_FILE)
    assert.equal(service.tokenFile, file)
    assert.equal(existsSync(file), true)
    assertPrivate(file)
    assert.equal(readFileSync(file, 'utf8').trim(), token)
    assert.equal(service.authorize(token), true)
    assert.equal(service.authorize('nope'), false)
    assert.equal(service.authorize(''), false)
    assert.equal(service.authorize(null), false)

    // A second instance reads the same persisted token (no rotation on boot).
    const second = createExtensionService({ stateDir: dir })
    assert.equal(second.token, token)
    assert.equal(second.tokenSource, 'file')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('normalizeVideo clamps numbers and coerces booleans', () => {
  assert.deepEqual(normalizeVideo({
    url: ' https://example.invalid/watch ',
    title: ' 演示 ',
    currentTime: -5,
    duration: 999_999,
    paused: 'yes',
    muted: true,
    playbackRate: 0.1,
    fullscreen: true,
    at: 123,
  }, { now: () => 999 }), {
    url: 'https://example.invalid/watch',
    title: '演示',
    currentTime: 0,
    duration: 24 * 60 * 60,
    paused: false,
    muted: true,
    playbackRate: 0.25,
    fullscreen: true,
    at: 123,
  })
  assert.equal(normalizeVideo({}, { now: () => 7 }).at, 7)
  assert.equal(normalizeVideo(null).url, '')
  assert.equal(isExtensionOrigin(EXT_ORIGIN), true)
  assert.equal(isExtensionOrigin('moz-extension://abc-def'), true)
  assert.equal(isExtensionOrigin('http://127.0.0.1:3080'), false)
  assert.equal(isExtensionOrigin(''), false)
  assert.equal(VIDEO_FRESH_MS, 5000)
})

/* ------------------------------------------------------------------ */
/* routes                                                            */
/* ------------------------------------------------------------------ */

test('the extension preflight is answered only for extension origins', async () => {
  const stateDir = tempDir()
  const extension = createExtensionService({ stateDir })
  const built = createDesktopRoutes(makeConfig(stateDir), { bus: captureBus().bus }, {
    libDir: tempDir('fatfish-ext-lib-'),
    extension,
  })
  const server = await startServer(built)
  try {
    const preflight = await httpRequest(server.port, {
      method: 'OPTIONS',
      path: '/desktop/live2d/video',
      headers: {
        origin: EXT_ORIGIN,
        'access-control-request-method': 'POST',
        'access-control-request-headers': 'x-fatfish-ext, content-type',
      },
    })
    assert.equal(preflight.status, 204)
    assert.equal(preflight.headers['access-control-allow-origin'], EXT_ORIGIN)
    assert.match(preflight.headers['access-control-allow-headers'], /X-FatFish-Ext/)
    assert.match(preflight.headers['access-control-allow-headers'], /Content-Type/)
    assert.match(preflight.headers['access-control-allow-methods'], /POST/)

    const webPreflight = await httpRequest(server.port, {
      method: 'OPTIONS',
      path: '/desktop/live2d/video',
      headers: { origin: 'https://evil.example' },
    })
    assert.equal(webPreflight.status, 403)
    assert.equal(webPreflight.headers['access-control-allow-origin'], undefined)
  } finally {
    await server.close()
    rmSync(stateDir, { recursive: true, force: true })
  }
})

test('POST /video needs the extension token, then stores and broadcasts the fact', async () => {
  const stateDir = tempDir()
  const extension = createExtensionService({ stateDir, extIdHint: 'abcdefghijklmnopabcdefghijklmnop' })
  const { bus, frames } = captureBus()
  const built = createDesktopRoutes(makeConfig(stateDir), { bus }, {
    libDir: tempDir('fatfish-ext-lib-'),
    extension,
  })
  const server = await startServer(built)
  const videoPath = '/desktop/live2d/video'
  const report = {
    url: 'https://example.invalid/watch?v=1',
    title: '演示视频',
    currentTime: 42.5,
    duration: 600,
    paused: false,
    muted: true,
    playbackRate: 1.5,
    fullscreen: true,
    at: 1_700_000_000_000,
  }
  try {
    const anonymous = await httpRequest(server.port, {
      method: 'POST',
      path: videoPath,
      headers: { origin: EXT_ORIGIN, 'content-type': 'application/json' },
      body: report,
    })
    assert.equal(anonymous.status, 401)
    assert.equal(jsonOf(anonymous).reason, 'bad-token')

    const wrong = await httpRequest(server.port, {
      method: 'POST',
      path: videoPath,
      headers: { origin: EXT_ORIGIN, 'content-type': 'application/json', 'x-fatfish-ext': 'wrong' },
      body: report,
    })
    assert.equal(wrong.status, 401)

    const webPage = await httpRequest(server.port, {
      method: 'POST',
      path: videoPath,
      headers: {
        origin: `http://127.0.0.1:${server.port}`,
        'content-type': 'application/json',
        'x-fatfish-ext': extension.token,
      },
      body: report,
    })
    assert.equal(webPage.status, 403)
    assert.equal(jsonOf(webPage).reason, 'cross-origin')

    const accepted = await httpRequest(server.port, {
      method: 'POST',
      path: videoPath,
      headers: {
        origin: EXT_ORIGIN,
        'content-type': 'application/json',
        'x-fatfish-ext': extension.token,
      },
      body: report,
    })
    assert.equal(accepted.status, 200)
    assert.equal(accepted.headers['access-control-allow-origin'], EXT_ORIGIN)
    const body = jsonOf(accepted)
    assert.equal(body.ok, true)
    assert.equal(body.video.url, report.url)
    assert.equal(body.video.currentTime, 42.5)
    assert.equal(body.video.playbackRate, 1.5)
    assert.equal(body.video.muted, true)

    // One SSE frame on the shared bus, already normalised.
    const frame = frames.filter(item => item.type === 'video').at(-1)
    assert.ok(frame, 'a video frame must be published')
    assert.equal(frame.data.video.title, '演示视频')
    assert.equal(frame.data.video.fullscreen, true)
    assert.equal(extension.latest.url, report.url)

    // Desktop diagnostics read the latest fact with the bind credential.
    const cookieBound = await httpRequest(server.port, {
      method: 'POST',
      path: '/desktop/live2d/auth',
      headers: { authorization: `Bearer ${TOKEN}` },
    })
    assert.equal(cookieBound.status, 200)
    const cookie = (cookieBound.headers['set-cookie'] || [])
      .map(line => String(line).split(';')[0].trim()).filter(Boolean).join('; ')
    const latest = await httpRequest(server.port, { path: videoPath, headers: { cookie } })
    assert.equal(latest.status, 200)
    assert.equal(jsonOf(latest).video.url, report.url)
    assert.equal(jsonOf(latest).stale, false)

    const unauthorized = await httpRequest(server.port, { path: videoPath })
    assert.equal(unauthorized.status, 401)
  } finally {
    await server.close()
    rmSync(stateDir, { recursive: true, force: true })
  }
})

test('/info exposes extension availability but never the token', async () => {
  const stateDir = tempDir()
  const extension = createExtensionService({ stateDir, extIdHint: 'abc' })
  const built = createDesktopRoutes(makeConfig(stateDir), { bus: captureBus().bus }, {
    libDir: tempDir('fatfish-ext-lib-'),
    extension,
  })
  const server = await startServer(built)
  try {
    const cookieBound = await httpRequest(server.port, {
      method: 'POST',
      path: '/desktop/live2d/auth',
      headers: { authorization: `Bearer ${TOKEN}` },
    })
    const cookie = (cookieBound.headers['set-cookie'] || [])
      .map(line => String(line).split(';')[0].trim()).filter(Boolean).join('; ')
    const info = await httpRequest(server.port, { path: '/desktop/live2d/info', headers: { cookie } })
    const body = jsonOf(info)
    assert.equal(body.extension.available, true)
    assert.equal(body.extension.extIdHint, 'abc')
    assert.equal(info.text.includes(extension.token), false, 'the token must never appear in /info')
  } finally {
    await server.close()
    rmSync(stateDir, { recursive: true, force: true })
  }
})

test('GET ?op=ext-token is same-origin only and returns the copyable token', async () => {
  const stateDir = tempDir()
  const extension = createExtensionService({ stateDir, extIdHint: 'extension-id-hint' })
  const route = createModelRoute(makeConfig(stateDir), { extension })
  try {
    const response = await route.handle(new Request('http://x/api/live2d-fatfish?op=ext-token'))
    assert.equal(response.status, 200)
    const body = await response.json()
    assert.equal(body.ok, true)
    assert.equal(body.token, extension.token)
    assert.equal(body.extIdHint, 'extension-id-hint')
    assert.match(body.tokenFile, /ext-token$/)

    // No CORS headers: a cross-site page cannot read it.
    assert.equal(response.headers.get('access-control-allow-origin'), null)

    const missing = createModelRoute(makeConfig(stateDir), {})
    const unavailable = await missing.handle(new Request('http://x/api/live2d-fatfish?op=ext-token'))
    assert.equal(unavailable.status, 503)
    assert.equal((await unavailable.json()).reason, 'extension-unavailable')
  } finally {
    rmSync(stateDir, { recursive: true, force: true })
  }
})
