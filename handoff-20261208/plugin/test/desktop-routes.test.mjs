/**
 * W2 · desktop routes (AC2).
 *
 * Drives `createDesktopRoutes` through a real node:http server (the same
 * request/response contract `webServer.register` hands a plugin), so status
 * codes, headers, cookie flow, SSE framing and the model path guard are all
 * tested over the wire rather than through mocks.
 *
 * Run: node --test test/desktop-routes.test.mjs
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import {
  mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync,
} from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { assertPrivate } from './_private.mjs'
import {
  createDesktopRoutes, desktopSettings, foldBusState, frameToSse, resolveDesktopBindToken,
} from '../routes.js'
import { createCueBus } from '../bridge/cue-bus.js'
import {
  MODEL_FILE_CANDIDATES, MODEL_FILE_LEGACY, MODEL_FILE_NAME, isModelEntryName, resolveModelFileName,
} from '../shared/model-file.js'

const TOKEN = 'test-bind-token-0123456789abcdef012345'
const MODEL_FILE = '大肥鱼.model3.json'
const MODEL3_PATH = `/desktop/live2d/model/${encodeURIComponent(MODEL_FILE)}`

/* ------------------------------------------------------------------ */
/* fixtures                                                           */
/* ------------------------------------------------------------------ */

function tempDir(prefix) {
  return mkdtempSync(path.join(os.tmpdir(), prefix))
}

function makeModelDir() {
  const root = tempDir('fatfish-model-')
  writeFileSync(path.join(root, MODEL_FILE), JSON.stringify({
    Version: 3,
    FileReferences: {
      Moc: 'model.moc3',
      Textures: ['textures/tex_00.png'],
      Physics: 'model.physics3.json',
      Motions: { Idle: [{ File: 'motions/idle.motion3.json', FadeInTime: 1 }] },
      Expressions: [{ Name: 'smile', File: 'expressions/smile.exp3.json' }],
    },
  }))
  writeFileSync(path.join(root, 'model.moc3'), Buffer.from([0x6d, 0x6f, 0x63, 0x33]))
  writeFileSync(path.join(root, 'model.physics3.json'), '{"Version":3}')
  mkdirSync(path.join(root, 'textures'))
  writeFileSync(path.join(root, 'textures', 'tex_00.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d]))
  mkdirSync(path.join(root, 'motions'))
  writeFileSync(path.join(root, 'motions', 'idle.motion3.json'), '{"Version":3}')
  mkdirSync(path.join(root, 'expressions'))
  writeFileSync(path.join(root, 'expressions', 'smile.exp3.json'), '{"Version":3}')
  // A file outside the model root, used by the traversal tests.
  writeFileSync(path.resolve(root, '..', 'outside-model.txt'), 'secret')
  return root
}

function makeCoreFile() {
  const dir = tempDir('fatfish-core-')
  const file = path.join(dir, 'live2dcubismcore.min.js')
  writeFileSync(file, 'window.Live2DCubismCore={};')
  return { dir, file }
}

function testBus() {
  // W1's real cue bus: the routes must work against the frozen contract
  // (publish/subscribe/snapshot/since), not a hand-rolled stub.
  return createCueBus({ ringSize: 32 })
}

function makeConfig(modelDir, desktop = {}, extra = {}) {
  return {
    modelDir,
    modelFile: MODEL_FILE,
    ...extra,
    desktop: {
      enabled: true,
      bindToken: TOKEN,
      hostId: 'luo-test',
      label: '姐姐·测试',
      stateDir: tempDir('fatfish-state-'),
      ...desktop,
    },
  }
}

/* ------------------------------------------------------------------ */
/* http helpers (mirror webServer.register: exact + prefix matching)   */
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

/** Minimal HTTP request over 127.0.0.1 (path sent verbatim, no client cleanup). */
function httpRequest(port, { method = 'GET', path: requestPath = '/', headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    import('node:http').then(({ request }) => {
      const req = request({
        host: '127.0.0.1',
        port,
        method,
        path: requestPath,
        headers,
      }, res => {
        const chunks = []
        res.on('data', chunk => chunks.push(chunk))
        res.on('end', () => resolve({
          status: res.statusCode,
          headers: res.headers,
          text: Buffer.concat(chunks).toString('utf8'),
          bytes: Buffer.concat(chunks),
        }))
      })
      req.on('error', reject)
      if (body != null) req.write(typeof body === 'string' ? body : JSON.stringify(body))
      req.end()
    }, reject)
  })
}

/** Open an SSE response and let a test wait for a substring. */
function openSse(port, headers = {}) {
  return new Promise((resolve, reject) => {
    import('node:http').then(({ get }) => {
      const req = get({
        host: '127.0.0.1',
        port,
        path: '/desktop/live2d/stream',
        headers,
      }, res => {
        let buffer = ''
        const waiters = []
        const settle = () => {
          for (let i = 0; i < waiters.length; i += 1) {
            const waiter = waiters[i]
            if (buffer.includes(waiter.needle)) {
              waiters.splice(i, 1)
              i -= 1
              waiter.resolve(buffer)
            }
          }
        }
        res.on('data', chunk => {
          buffer += chunk.toString('utf8')
          settle()
        })
        resolve({
          status: res.statusCode,
          headers: res.headers,
          get buffer() { return buffer },
          waitFor(needle, timeoutMs = 2000) {
            if (buffer.includes(needle)) return Promise.resolve(buffer)
            return new Promise((resolveWait, rejectWait) => {
              const waiter = { needle, resolve: resolveWait }
              waiters.push(waiter)
              setTimeout(() => {
                const at = waiters.indexOf(waiter)
                if (at >= 0) {
                  waiters.splice(at, 1)
                  rejectWait(new Error(`timeout waiting for "${needle}"; got: ${buffer.slice(0, 400)}`))
                }
              }, timeoutMs)
            })
          },
          close() {
            try { req.destroy() } catch {}
          },
        })
      })
      req.on('error', reject)
    }, reject)
  })
}

function cookieFrom(response) {
  const raw = response.headers['set-cookie']
  const lines = Array.isArray(raw) ? raw : raw ? [raw] : []
  return lines.map(line => String(line).split(';')[0].trim()).filter(Boolean).join('; ')
}

/** Bind the test token and return the desktop cookie header. */
async function bindCookie(port) {
  const bound = await httpRequest(port, {
    method: 'POST',
    path: '/desktop/live2d/auth',
    headers: { authorization: `Bearer ${TOKEN}` },
  })
  assert.equal(bound.status, 200)
  const cookie = cookieFrom(bound)
  assert.ok(cookie.length > 0)
  return cookie
}

/** Poll the no-auth status route until `predicate` matches. */
async function waitForStatus(port, predicate, timeoutMs = 2000) {
  const started = Date.now()
  let last = null
  while (Date.now() - started < timeoutMs) {
    const response = await httpRequest(port, { path: '/desktop/live2d/status' })
    last = JSON.parse(response.text)
    if (predicate(last)) return last
    await new Promise(resolve => setTimeout(resolve, 25))
  }
  throw new Error(`timeout waiting for desktop status; last=${JSON.stringify(last)}`)
}

/* ------------------------------------------------------------------ */
/* tests                                                              */
/* ------------------------------------------------------------------ */

test('desktop routes answer 404 while desktop.enabled is false', async () => {
  const modelDir = makeModelDir()
  const built = createDesktopRoutes(makeConfig(modelDir, { enabled: false }), null)
  const server = await startServer(built)
  try {
    for (const requestPath of ['/desktop/live2d/stage', '/desktop/live2d/info', '/desktop/live2d/status', '/desktop/live2d/model/x.json']) {
      const response = await httpRequest(server.port, { path: requestPath })
      assert.equal(response.status, 404)
      assert.match(response.text, /desktop disabled/)
    }
    const auth = await httpRequest(server.port, {
      method: 'POST',
      path: '/desktop/live2d/auth',
      headers: { authorization: `Bearer ${TOKEN}` },
    })
    assert.equal(auth.status, 404)
  } finally {
    await server.close()
    rmSync(modelDir, { recursive: true, force: true })
  }
})

test('GET /desktop/live2d/stage serves the built desktop-stage page', async () => {
  const modelDir = makeModelDir()
  const built = createDesktopRoutes(makeConfig(modelDir), null)
  const server = await startServer(built)
  try {
    const response = await httpRequest(server.port, { path: '/desktop/live2d/stage' })
    assert.equal(response.status, 200)
    assert.match(String(response.headers['content-type']), /text\/html/)
    assert.match(response.text, /^<!doctype html>/i)
    // The W2 page: React root + the Tauri-global desktop entry + error layer.
    assert.match(response.text, /data-fatfish-desktop="root"/)
    assert.match(response.text, /id="fatfish-error"/)
    assert.match(response.text, /__FATFISH_DESKTOP__/)
    // AC14: the page is fully self-contained; Cubism Core is NOT a static
    // <script src> (it would be fetched before auth and leak a licensed asset),
    // it is injected by desktop-stage.js after the bind handshake.
    assert.doesNotMatch(response.text, /(?:src|href)="https?:\/\//)
    const scriptSrcs = [...response.text.matchAll(/<script[^>]+src="([^"]+)"/gi)].map(match => match[1])
    assert.deepEqual(scriptSrcs, [])
    assert.doesNotMatch(response.text, /<script[^>]+src=/)

    // The bundle route serves the same generation as the page.
    const bundleResponse = await httpRequest(server.port, { path: '/desktop/live2d/app.js' })
    assert.equal(bundleResponse.status, 200)
    assert.match(String(bundleResponse.headers['content-type']), /text\/javascript/)
    assert.match(bundleResponse.text, /__FATFISH_DESKTOP_EXPORTS__/)
    assert.match(bundleResponse.text, /__FATFISH_DEBUG__/)

    const methodNotAllowed = await httpRequest(server.port, { method: 'POST', path: '/desktop/live2d/stage' })
    assert.equal(methodNotAllowed.status, 405)
  } finally {
    await server.close()
    rmSync(modelDir, { recursive: true, force: true })
  }
})

test('missing desktop-stage build answers 503 with a human hint (never a blank 200)', async () => {
  const modelDir = makeModelDir()
  const emptyLib = tempDir('fatfish-lib-')
  try {
    const built = createDesktopRoutes(makeConfig(modelDir), null, { libDir: emptyLib })
    const server = await startServer(built)
    try {
      const stage = await httpRequest(server.port, { path: '/desktop/live2d/stage' })
      assert.equal(stage.status, 503)
      assert.match(stage.text, /build-desktop-stage\.mjs/)
      assert.match(stage.text, /未构建/)
      const bundle = await httpRequest(server.port, { path: '/desktop/live2d/app.js' })
      assert.equal(bundle.status, 503)
      assert.match(bundle.text, /build-desktop-stage\.mjs/)
    } finally {
      await server.close()
    }
  } finally {
    rmSync(modelDir, { recursive: true, force: true })
    rmSync(emptyLib, { recursive: true, force: true })
  }
})

test('model3 is served with FileReferences rewritten onto the desktop prefix', async () => {
  const modelDir = makeModelDir()
  const built = createDesktopRoutes(makeConfig(modelDir), null)
  const server = await startServer(built)
  try {
    // AC14: licensed assets require the bound cookie (anonymous → 401).
    const cookie = await bindCookie(server.port)
    const anonymous = await httpRequest(server.port, { path: MODEL3_PATH })
    assert.equal(anonymous.status, 401)
    assert.match(anonymous.text, /cookie-or-bearer-required/)

    const response = await httpRequest(server.port, { path: MODEL3_PATH, headers: { cookie } })
    assert.equal(response.status, 200)
    assert.match(String(response.headers['content-type']), /application\/json/)
    const json = JSON.parse(response.text)
    assert.equal(json.FileReferences.Moc, '/desktop/live2d/model/model.moc3')
    assert.deepEqual(json.FileReferences.Textures, ['/desktop/live2d/model/textures/tex_00.png'])
    assert.equal(json.FileReferences.Physics, '/desktop/live2d/model/model.physics3.json')
    assert.equal(json.FileReferences.Motions.Idle[0].File, '/desktop/live2d/model/motions/idle.motion3.json')
    assert.equal(json.FileReferences.Expressions[0].File, '/desktop/live2d/model/expressions/smile.exp3.json')

    // Binary assets, including subdirectories.
    const moc = await httpRequest(server.port, { path: '/desktop/live2d/model/model.moc3', headers: { cookie } })
    assert.equal(moc.status, 200)
    assert.match(String(moc.headers['content-type']), /application\/octet-stream/)
    assert.deepEqual([...moc.bytes], [0x6d, 0x6f, 0x63, 0x33])

    const texture = await httpRequest(server.port, { path: '/desktop/live2d/model/textures/tex_00.png', headers: { cookie } })
    assert.equal(texture.status, 200)
    assert.match(String(texture.headers['content-type']), /image\/png/)
  } finally {
    await server.close()
    rmSync(modelDir, { recursive: true, force: true })
  }
})

/** H30: the pure candidate rule the HTTP resolution above is built on. */
test('H30 · resolveModelFileName prefers ASCII, then the shipped CJK name', () => {
  const present = names => name => names.includes(name)
  // Fresh install (ASCII file on disk).
  assert.equal(resolveModelFileName(MODEL_FILE_NAME, present([MODEL_FILE_NAME])), MODEL_FILE_NAME)
  // Old install: only the CJK file exists -> the ASCII request resolves to it.
  assert.equal(resolveModelFileName(MODEL_FILE_NAME, present([MODEL_FILE_LEGACY])), MODEL_FILE_LEGACY)
  // Both files exist: ASCII wins (the canonical name).
  assert.equal(resolveModelFileName(MODEL_FILE_NAME, present(MODEL_FILE_CANDIDATES)), MODEL_FILE_NAME)
  // Nothing exists: the request is returned unchanged so the 404 names it.
  assert.equal(resolveModelFileName(MODEL_FILE_NAME, present([])), MODEL_FILE_NAME)
  // An owner-configured custom entry name is honoured when it exists.
  assert.equal(resolveModelFileName('custom.model3.json', present(['custom.model3.json'])), 'custom.model3.json')
  // Junk input falls back to the canonical name / a safe probe.
  assert.equal(resolveModelFileName(null, null), MODEL_FILE_NAME)
  assert.equal(resolveModelFileName('  ', present([])), MODEL_FILE_NAME)
  assert.equal(MODEL_FILE_NAME, 'fatfish.model3.json')
  assert.equal(MODEL_FILE_LEGACY, '大肥鱼.model3.json')
  assert.ok(isModelEntryName('fatfish.model3.json') && isModelEntryName('x/y/大肥鱼.model3.json'))
  assert.ok(!isModelEntryName('model.moc3') && !isModelEntryName(''))
  // The ASCII name is pure ASCII (that is the whole point of H30).
  assert.match(MODEL_FILE_NAME, /^[\x20-\x7e]+$/)
})

/**
 * H30: the desktop page always asks for the ASCII name; the host resolves it to
 * the file that actually exists. Real temporary directories, real HTTP — the
 * two layouts (new ASCII install / old shipped CJK install) must both serve.
 */
test('H30 · the ASCII model URL resolves an ASCII or a legacy CJK model file', async () => {
  const ASCII_PATH = '/desktop/live2d/model/fatfish.model3.json'
  const payload = {
    Version: 3,
    FileReferences: { Moc: 'model.moc3', Textures: ['textures/tex_00.png'] },
  }
  const layouts = [
    { tag: 'ascii', file: 'fatfish.model3.json' },
    { tag: 'legacy', file: '大肥鱼.model3.json' },
  ]
  for (const layout of layouts) {
    const modelDir = mkdtempSync(path.join(os.tmpdir(), `fatfish-h30-${layout.tag}-`))
    writeFileSync(path.join(modelDir, layout.file), JSON.stringify(payload))
    writeFileSync(path.join(modelDir, 'model.moc3'), Buffer.from([0x6d, 0x6f, 0x63, 0x33]))
    mkdirSync(path.join(modelDir, 'textures'))
    writeFileSync(path.join(modelDir, 'textures', 'tex_00.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]))
    // The config keeps the default (ASCII); the on-disk name is what varies.
    const config = makeConfig(modelDir)
    delete config.modelFile
    const built = createDesktopRoutes(config, null)
    const server = await startServer(built)
    try {
      const cookie = await bindCookie(server.port)
      const response = await httpRequest(server.port, { path: ASCII_PATH, headers: { cookie } })
      assert.equal(response.status, 200, `${layout.tag}: ASCII URL must serve`)
      const json = JSON.parse(response.text)
      assert.equal(json.FileReferences.Moc, '/desktop/live2d/model/model.moc3')
      assert.deepEqual(json.FileReferences.Textures, ['/desktop/live2d/model/textures/tex_00.png'])

      // The old name is still served directly (bookmarks / offline bundles).
      const legacyPath = `/desktop/live2d/model/${encodeURIComponent('大肥鱼.model3.json')}`
      const legacy = await httpRequest(server.port, { path: legacyPath, headers: { cookie } })
      assert.equal(legacy.status, 200, `${layout.tag}: legacy URL must still serve`)

      // /info names the configured default (the stable ASCII URL).
      const info = JSON.parse((await httpRequest(server.port, { path: '/desktop/live2d/info', headers: { cookie } })).text)
      assert.equal(info.model.file, 'fatfish.model3.json')
      assert.equal(info.model.url, ASCII_PATH)
    } finally {
      await server.close()
      rmSync(modelDir, { recursive: true, force: true })
    }
  }
})

test('model route refuses traversal, encoded traversal and missing files', async () => {
  const modelDir = makeModelDir()
  const built = createDesktopRoutes(makeConfig(modelDir), null)
  const server = await startServer(built)
  try {
    const cookie = await bindCookie(server.port)
    // Auth gate runs before any path handling: an anonymous caller cannot even
    // probe for model files.
    for (const requestPath of ['/desktop/live2d/model/model.moc3', '/desktop/live2d/model/%2e%2e%2foutside-model.txt']) {
      const anonymous = await httpRequest(server.port, { path: requestPath })
      assert.equal(anonymous.status, 401, `${requestPath} anonymous`)
      assert.match(anonymous.text, /cookie-or-bearer-required/)
    }
    // A literal `../` is normalised away by the URL parser before routing, so
    // it never reaches the model handler at all (404 is the correct answer).
    const literal = await httpRequest(server.port, { path: '/desktop/live2d/model/../outside-model.txt', headers: { cookie } })
    assert.ok([400, 404].includes(literal.status), `literal traversal got ${literal.status}`)
    assert.equal(literal.text.includes('secret'), false)

    for (const requestPath of [
      '/desktop/live2d/model/%2e%2e%2foutside-model.txt',
      '/desktop/live2d/model/..%2f..%2fetc%2fpasswd',
      '/desktop/live2d/model/%2e%2e%5coutside-model.txt',
      '/desktop/live2d/model//etc/passwd',
    ]) {
      const response = await httpRequest(server.port, { path: requestPath, headers: { cookie } })
      assert.equal(response.status, 400, `${requestPath} should be rejected, got ${response.status}`)
      assert.match(response.text, /bad file/)
    }
    const missing = await httpRequest(server.port, { path: '/desktop/live2d/model/nope.moc3', headers: { cookie } })
    assert.equal(missing.status, 404)
    const outside = readFileSync(path.resolve(modelDir, '..', 'outside-model.txt'), 'utf8')
    assert.equal(outside, 'secret')
  } finally {
    await server.close()
    rmSync(modelDir, { recursive: true, force: true })
  }
})

test('cubism core requires the cookie, then is served from the configured path', async () => {
  const modelDir = makeModelDir()
  const core = makeCoreFile()
  const built = createDesktopRoutes(makeConfig(modelDir, {}, { corePath: core.file }), null)
  const server = await startServer(built)
  try {
    // AC14: Cubism Core is licensed runtime data; no cookie → 401.
    const anonymous = await httpRequest(server.port, { path: '/desktop/live2d/core' })
    assert.equal(anonymous.status, 401)
    assert.match(anonymous.text, /cookie-or-bearer-required/)
    assert.doesNotMatch(anonymous.text, /Live2DCubismCore/)

    const cookie = await bindCookie(server.port)
    const response = await httpRequest(server.port, { path: '/desktop/live2d/core', headers: { cookie } })
    assert.equal(response.status, 200)
    assert.match(String(response.headers['content-type']), /text\/javascript/)
    assert.match(response.text, /Live2DCubismCore/)
  } finally {
    await server.close()
    rmSync(modelDir, { recursive: true, force: true })
    rmSync(core.dir, { recursive: true, force: true })
  }
})

test('auth binds a bearer token into an HttpOnly cookie', async () => {
  const modelDir = makeModelDir()
  const built = createDesktopRoutes(makeConfig(modelDir), null)
  const server = await startServer(built)
  try {
    const anonymous = await httpRequest(server.port, { method: 'POST', path: '/desktop/live2d/auth' })
    assert.equal(anonymous.status, 401)
    assert.match(anonymous.text, /bearer-required/)

    const wrong = await httpRequest(server.port, {
      method: 'POST',
      path: '/desktop/live2d/auth',
      headers: { authorization: 'Bearer wrong-token' },
    })
    assert.equal(wrong.status, 401)

    const crossOrigin = await httpRequest(server.port, {
      method: 'POST',
      path: '/desktop/live2d/auth',
      headers: { authorization: `Bearer ${TOKEN}`, origin: 'https://evil.invalid' },
    })
    assert.equal(crossOrigin.status, 403)
    assert.match(crossOrigin.text, /cross-origin/)

    const bound = await httpRequest(server.port, {
      method: 'POST',
      path: '/desktop/live2d/auth',
      headers: { authorization: `Bearer ${TOKEN}` },
    })
    assert.equal(bound.status, 200)
    const cookie = cookieFrom(bound)
    assert.match(cookie, /^fatfish_desktop=/)
    const setCookie = String(bound.headers['set-cookie'])
    assert.match(setCookie, /HttpOnly/)
    assert.match(setCookie, /SameSite=Strict/)
    assert.match(setCookie, /Path=\//)
    // The bind token itself never leaves in a header or the body.
    assert.equal(setCookie.includes(TOKEN), false)
    assert.equal(bound.text.includes(TOKEN), false)

    const info = JSON.parse(bound.text)
    assert.equal(info.hostId, 'luo-test')
    assert.equal(info.label, '姐姐·测试')
    assert.equal(info.protocol, 1)
    assert.equal(info.stageVersion, 2)
    assert.equal(info.stage.version, 2)
    assert.equal(info.stage.url, '/desktop/live2d/stage')
    assert.equal(info.lastInteractionAt, null)
    assert.equal(info.interactionCount, 0)
    assert.equal(info.model.file, MODEL_FILE)
    assert.equal(info.model.url, MODEL3_PATH)
    assert.equal(info.surface, 'desktop')
  } finally {
    await server.close()
    rmSync(modelDir, { recursive: true, force: true })
  }
})

test('info/stream/interaction require the bound cookie', async () => {
  const modelDir = makeModelDir()
  const bus = testBus()
  const built = createDesktopRoutes(makeConfig(modelDir), { bus })
  const server = await startServer(built)
  try {
    for (const [method, requestPath] of [['GET', '/desktop/live2d/info'], ['GET', '/desktop/live2d/stream'], ['POST', '/desktop/live2d/interaction']]) {
      const response = await httpRequest(server.port, { method, path: requestPath, body: method === 'POST' ? { kind: 'tap' } : null })
      assert.equal(response.status, 401, `${method} ${requestPath} without cookie`)
    }
    const forged = await httpRequest(server.port, {
      path: '/desktop/live2d/info',
      headers: { cookie: 'fatfish_desktop=forged' },
    })
    assert.equal(forged.status, 401)

    const bound = await httpRequest(server.port, {
      method: 'POST',
      path: '/desktop/live2d/auth',
      headers: { authorization: `Bearer ${TOKEN}` },
    })
    const cookie = cookieFrom(bound)
    assert.ok(cookie.length > 0)

    // Info accepts the cookie, and also a raw Bearer for non-browser tools.
    const info = await httpRequest(server.port, { path: '/desktop/live2d/info', headers: { cookie } })
    assert.equal(info.status, 200)
    assert.equal(JSON.parse(info.text).hostId, 'luo-test')
    const bearerInfo = await httpRequest(server.port, {
      path: '/desktop/live2d/info',
      headers: { authorization: `Bearer ${TOKEN}` },
    })
    assert.equal(bearerInfo.status, 200)

    // Interaction: broadcast on the bus.
    const tap = await httpRequest(server.port, {
      method: 'POST',
      path: '/desktop/live2d/interaction',
      headers: { cookie, 'content-type': 'application/json' },
      body: { kind: 'tap', zone: 'head', x: 12, y: 34, from: 'desktop' },
    })
    assert.equal(tap.status, 200)
    const tapJson = JSON.parse(tap.text)
    assert.equal(tapJson.ok, true)
    assert.equal(tapJson.broadcasted, true)
    assert.equal(tapJson.event.kind, 'tap')
    assert.equal(tapJson.event.zone, 'head')
    assert.equal(bus.seq, 1)
    const broadcast = bus.snapshot().at(-1)
    assert.equal(broadcast.type, 'interaction')
    assert.equal(broadcast.data.kind, 'tap')
    assert.equal(broadcast.data.from, 'desktop')

    const badKind = await httpRequest(server.port, {
      method: 'POST',
      path: '/desktop/live2d/interaction',
      headers: { cookie, 'content-type': 'application/json' },
      body: { kind: 'explode' },
    })
    assert.equal(badKind.status, 400)
  } finally {
    await server.close()
    rmSync(modelDir, { recursive: true, force: true })
  }
})

test('SSE stream sends hello then bus frames', async () => {
  const modelDir = makeModelDir()
  const bus = testBus()
  const built = createDesktopRoutes(makeConfig(modelDir), { bus })
  const server = await startServer(built)
  try {
    const bound = await httpRequest(server.port, {
      method: 'POST',
      path: '/desktop/live2d/auth',
      headers: { authorization: `Bearer ${TOKEN}` },
    })
    const cookie = cookieFrom(bound)
    // Seed the ring first: `hello` must restore the current pose and the
    // unfinished line, then live frames continue from there.
    bus.publish({ type: 'cue', emotion: 'excited', intensity: 0.8, motion: 'hand_raise', look: 'user', outfit: 'P2' })
    bus.publish({ type: 'speech', phase: 'start', id: 'sp-1', text: '主人', done: false })
    bus.publish({ type: 'speech', phase: 'delta', id: 'sp-1', text: '回来啦', done: false })

    const stream = await openSse(server.port, { cookie })
    try {
      assert.equal(stream.status, 200)
      assert.match(String(stream.headers['content-type']), /text\/event-stream/)
      const hello = await stream.waitFor('event: hello')
      assert.match(hello, /"hostId":"luo-test"/)
      assert.match(hello, /"label":"姐姐·测试"/)
      assert.match(hello, /"v":1/)
      assert.match(hello, /retry: 3000/)
      assert.match(hello, /"emotion":"excited"/)
      assert.match(hello, /"text":"主人回来啦"/)
      assert.match(hello, /"done":false/)
      assert.match(hello, /"backlog":3/)

      bus.publish({ type: 'cue', emotion: 'happy', intensity: 0.6, motion: 'point_on', look: 'user', outfit: 'P1' })
      const frame = await stream.waitFor('event: cue')
      assert.match(frame, /"emotion":"happy"/)
      assert.match(frame, new RegExp(`id: ${bus.epoch}:`))
    } finally {
      stream.close()
    }
  } finally {
    await server.close()
    rmSync(modelDir, { recursive: true, force: true })
  }
})

test('GET /desktop/live2d/status reports SSE clients without auth (AC6)', async () => {
  const modelDir = makeModelDir()
  const bus = testBus()
  const built = createDesktopRoutes(makeConfig(modelDir), { bus })
  const server = await startServer(built)
  try {
    // No cookie: the Web overlay must be able to probe this before/without auth.
    const initial = await httpRequest(server.port, { path: '/desktop/live2d/status' })
    assert.equal(initial.status, 200)
    const first = JSON.parse(initial.text)
    assert.deepEqual(
      {
        connected: first.connected,
        clients: first.clients,
        hostId: first.hostId,
        stageVersion: first.stageVersion,
        lastStreamAt: first.lastStreamAt,
      },
      { connected: false, clients: 0, hostId: 'luo-test', stageVersion: 2, lastStreamAt: null },
    )

    const cookie = await bindCookie(server.port)
    const stream = await openSse(server.port, { cookie })
    try {
      await stream.waitFor('event: hello')
      const connected = await waitForStatus(server.port, status => status.connected === true)
      assert.equal(connected.clients, 1)
      assert.equal(typeof connected.lastStreamAt, 'number')
      assert.ok(connected.lastStreamAt > 0)
    } finally {
      stream.close()
    }
    const disconnected = await waitForStatus(server.port, status => status.connected === false)
    assert.equal(disconnected.clients, 0)
  } finally {
    await server.close()
    rmSync(modelDir, { recursive: true, force: true })
  }
})

test('a desktop block opts in; only enabled:false opts out', () => {
  const modelDir = makeModelDir()
  try {
    const implicit = createDesktopRoutes({ modelDir, desktop: { hostId: 'luo-test' } }, null)
    assert.equal(implicit.settings.enabled, true)
    const explicit = createDesktopRoutes({ modelDir, desktop: { enabled: false } }, null)
    assert.equal(explicit.settings.enabled, false)
    const absent = createDesktopRoutes({ modelDir }, null)
    assert.equal(absent.settings.enabled, false)
  } finally {
    rmSync(modelDir, { recursive: true, force: true })
  }
})

test('interaction POST reaches the host consumer (no dead loop) and /info exposes it', async () => {
  const modelDir = makeModelDir()
  const bus = testBus()
  const { createInteractionConsumer } = await import('../bridge/interaction-consumer.js')
  const interactions = createInteractionConsumer({ bus })
  assert.equal(interactions.start(), true)
  const built = createDesktopRoutes(makeConfig(modelDir), { bus, interactions })
  const server = await startServer(built)
  try {
    const bound = await httpRequest(server.port, {
      method: 'POST',
      path: '/desktop/live2d/auth',
      headers: { authorization: `Bearer ${TOKEN}` },
    })
    const cookie = cookieFrom(bound)

    const tap = await httpRequest(server.port, {
      method: 'POST',
      path: '/desktop/live2d/interaction',
      headers: { cookie, 'content-type': 'application/json' },
      body: { kind: 'tap', zone: 'head', x: 12, y: 34, from: 'desktop' },
    })
    assert.equal(tap.status, 200)
    const last = interactions.last()
    assert.deepEqual(
      { kind: last.kind, zone: last.zone, x: last.x, y: last.y, from: last.from },
      { kind: 'tap', zone: 'head', x: 12, y: 34, from: 'desktop' },
    )
    assert.equal(interactions.count, 1)

    const info = await httpRequest(server.port, { path: '/desktop/live2d/info', headers: { cookie } })
    assert.equal(info.status, 200)
    const payload = JSON.parse(info.text)
    assert.equal(payload.interactionCount, 1)
    assert.equal(typeof payload.lastInteractionAt, 'number')
    assert.ok(payload.lastInteractionAt > 0)
  } finally {
    interactions.stop()
    await server.close()
    rmSync(modelDir, { recursive: true, force: true })
  }
})

test('foldBusState restores the live pose but never an old finished line', () => {
  const live = foldBusState([
    { type: 'cue', data: { emotion: 'excited', intensity: 0.9, outfit: 'P3' } },
    { type: 'speech', data: { phase: 'start', text: '第一句' } },
    { type: 'speech', data: { phase: 'delta', text: '还没说完' } },
  ])
  assert.equal(live.emotion, 'excited')
  assert.equal(live.intensity, 0.9)
  assert.equal(live.outfit, 'P3')
  assert.deepEqual(live.speech, { text: '第一句还没说完', done: false })
  assert.equal(live.lastCue.emotion, 'excited')

  const finished = foldBusState([
    { type: 'speech', data: { phase: 'start', text: '旧台词' } },
    { type: 'speech', data: { phase: 'settle', text: '旧台词', done: true } },
  ])
  assert.deepEqual(finished.speech, { text: '', done: true })

  const ended = foldBusState([
    { type: 'speech', data: { phase: 'start', text: '被打断' } },
    { type: 'turn', data: { phase: 'end' } },
  ])
  assert.deepEqual(ended.speech, { text: '', done: true })

  assert.deepEqual(foldBusState(null), {
    emotion: 'neutral',
    intensity: 0.5,
    outfit: 'P1',
    lastCue: null,
    speech: { text: '', done: true },
    // R10 P2/P3/M6: reconnect baselines carry the last call/video/screen facts.
    call: null,
    video: null,
    screen: null,
  })
})

test('bind token is generated once, persisted 0600 and reused', () => {
  const stateDir = tempDir('fatfish-token-')
  try {
    const settings = desktopSettings({ desktop: { enabled: true, stateDir } })
    const first = resolveDesktopBindToken(settings)
    assert.ok(first.token.length >= 32)
    assert.equal(first.source, 'generated')
    const file = path.join(stateDir, 'desktop-token')
    assertPrivate(file)

    const second = resolveDesktopBindToken(settings)
    assert.equal(second.source, 'file')
    assert.equal(second.token, first.token)

    // Config wins over the file and is never written anywhere.
    const fromConfig = resolveDesktopBindToken({ ...settings, bindToken: TOKEN })
    assert.equal(fromConfig.source, 'config')
    assert.equal(fromConfig.token, TOKEN)
    assert.equal(readFileSync(file, 'utf8').trim(), first.token)
  } finally {
    rmSync(stateDir, { recursive: true, force: true })
  }
})

test('H19: the default state dir follows DSH_STATE_DIR / DSH_HOME', () => {
  const saved = { DSH_STATE_DIR: process.env.DSH_STATE_DIR, DSH_HOME: process.env.DSH_HOME }
  const restore = () => {
    for (const key of Object.keys(saved)) {
      if (saved[key] === undefined) delete process.env[key]
      else process.env[key] = saved[key]
    }
  }
  try {
    delete process.env.DSH_STATE_DIR
    delete process.env.DSH_HOME
    assert.equal(
      desktopSettings({ desktop: { enabled: true, profile: 'web' } }).stateDir,
      path.join(os.homedir(), '.dsh', 'state', 'live2d-fatfish', 'web'),
    )
    const dshHome = mkdtempSync(path.join(os.tmpdir(), 'fatfish-dsh-home-'))
    const stateRoot = mkdtempSync(path.join(os.tmpdir(), 'fatfish-dsh-state-'))
    try {
      process.env.DSH_HOME = dshHome
      assert.equal(
        desktopSettings({ desktop: { enabled: true, profile: 'web' } }).stateDir,
        path.join(path.resolve(dshHome), 'state', 'live2d-fatfish', 'web'),
      )
      process.env.DSH_STATE_DIR = stateRoot
      assert.equal(
        desktopSettings({ desktop: { enabled: true, profile: 'web' } }).stateDir,
        path.join(path.resolve(stateRoot), 'live2d-fatfish', 'web'),
      )
      // An explicit desktop.stateDir always wins over the DSH env.
      assert.equal(
        desktopSettings({ desktop: { enabled: true, profile: 'web', stateDir: stateRoot } }).stateDir,
        stateRoot,
      )
    } finally {
      rmSync(dshHome, { recursive: true, force: true })
      rmSync(stateRoot, { recursive: true, force: true })
      restore()
    }
  } finally {
    restore()
  }
})

test('frameToSse normalises flat and enveloped bus frames', () => {
  const flat = frameToSse({ type: 'cue', emotion: 'happy', seq: 3, epoch: 'e', at: 10 })
  assert.equal(flat.type, 'cue')
  assert.equal(flat.data.emotion, 'happy')
  assert.equal(flat.data.seq, 3)
  assert.equal(flat.data.at, 10)
  assert.equal(flat.id, 'e:3')

  const enveloped = frameToSse({ type: 'speech', data: { phase: 'delta', text: 'hi' }, seq: 4 })
  assert.equal(enveloped.data.phase, 'delta')
  assert.equal(enveloped.data.text, 'hi')
  assert.equal(enveloped.data.seq, 4)

  assert.equal(frameToSse(null), null)
  assert.equal(frameToSse({ noType: true }), null)
})

test('A9: GET /desktop/live2d/session-status mirrors the Web op behind desktop auth', async () => {
  const modelDir = makeModelDir()
  const session = {
    async current() {
      return {
        ok: true,
        bound: true,
        session: { sessionId: 'ses-a', title: '修打包脚本', hostId: 'luo-test', status: 'idle' },
        catalog: null,
        catalogUnavailable: true,
        degraded: false,
        reason: null,
        at: 123,
      }
    },
  }
  const call = {
    state() {
      return { call: { state: 'idle', since: null, durationMs: 0, sessionId: null }, missed: 0 }
    },
  }
  const companion = {
    snapshot() {
      return {
        status: 'ready',
        sessionId: 'live2d-companion-linux',
        title: '大肥鱼·陪伴',
        turns: 3,
        policy: {},
        transcript: { mode: 'append', turns: 3, appended: 3, failures: 0, lastError: null },
      }
    },
  }
  const built = createDesktopRoutes(makeConfig(modelDir), null, {
    session,
    call,
    companion,
    screen: { enabled: true },
  })
  const server = await startServer(built)
  try {
    const unauthorized = await httpRequest(server.port, { path: '/desktop/live2d/session-status' })
    assert.equal(unauthorized.status, 401)
    assert.equal(JSON.parse(unauthorized.text).reason, 'cookie-or-bearer-required')

    const cookie = await bindCookie(server.port)
    const response = await httpRequest(server.port, {
      path: '/desktop/live2d/session-status',
      headers: { cookie },
    })
    assert.equal(response.status, 200)
    const body = JSON.parse(response.text)
    assert.equal(body.ok, true)
    assert.equal(body.bound, true)
    assert.equal(body.session.sessionId, 'ses-a')
    assert.equal(body.call.state, 'idle')
    assert.equal(body.missed, 0)
    assert.equal(body.screen.enabled, true)
    assert.equal(body.companion.home.sessionId, 'live2d-companion-linux')
    assert.equal(body.companion.home.title, '大肥鱼·陪伴')
    assert.equal(body.companion.home.transcript.mode, 'append')
  } finally {
    await server.close()
    rmSync(modelDir, { recursive: true, force: true })
  }
})
