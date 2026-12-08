/**
 * AC8 — P2 companion routes (desktop + Web).
 *
 * Drives the real `createDesktopRoutes` table over a node:http server and the
 * Web `createModelRoute` handler with a Request, against a fake companion
 * runtime. Proves the §12 surface:
 *
 *   - screen-frame: cookie + origin + body cap, unknown id → 404, frame → the
 *     waiting capture client;
 *   - desktop companion state/mute/scene/toggle/music;
 *   - Web `op=companion-state&since` hands a companion speech out exactly once;
 *   - no credential ever appears in a state payload;
 *   - a desktop SSE connection is what makes capture "available".
 *
 * Run: node test/companion-routes.test.mjs
 * No real capture/vision/session: the runtime double records what it is asked.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import {
  COMPANION_FRAME_MAX_BODY,
  companionStatePayload,
  createCompanionFeed,
  createDesktopRoutes,
  createModelRoute,
  foldBusState,
} from '../routes.js'
import { createCueBus } from '../bridge/cue-bus.js'

const TOKEN = 'companion-bind-token-0123456789abcdef'
const WEB = '/api/live2d-fatfish'

/* ------------------------------------------------------------------ */
/* fakes                                                              */
/* ------------------------------------------------------------------ */

function fakeCompanion() {
  const calls = []
  const state = {
    enabled: { screen: true, browser: true },
    mutedUntil: null,
    scene: {
      current: { scene: 'sad', label: '悲伤电影', confidence: 0.82, at: 1000, previous: 'comedy' },
      previous: { scene: 'comedy' },
      transitions: 1,
    },
    queue: { length: 0, max: 2, ttlMs: 10000 },
    lastSpeech: { id: 'sp-c-x:1', text: '这一幕有点戳人。', at: 1200, turn: 1 },
    pending: new Set(['cap-1']),
    frames: [],
    music: null,
    resolveCalls: [],
    availableCalls: [],
  }
  return {
    calls,
    state,
    snapshot() {
      return {
        ok: true,
        status: 'ready',
        sessionId: 'live2d-companion-web',
        title: '大肥鱼·陪伴',
        scene: state.scene,
        policy: {
          speakPer10Min: 3,
          speakPerHour: 6,
          speakPerDay: 30,
          mutedUntil: state.mutedUntil,
          ignoredStreak: 0,
          // A runtime bug / debug field must never leak a credential.
          token: 'must-not-leak',
          bindToken: 'must-not-leak-either',
        },
        queue: state.queue,
        lastSpeech: state.lastSpeech,
        lastObservation: { id: 'obs-screen-1', scene: 'sad', at: 900 },
        turns: 4,
        published: 3,
        music: state.music,
        screen: { status: 'live', enabled: true, samples: 2 },
        browser: { status: 'idle', enabled: true },
        capture: { available: state.availableCalls.at(-1) || false, pending: state.pending.size },
        bindToken: 'must-not-leak',
      }
    },
    setScene(scene, meta = {}) {
      calls.push(['setScene', scene, meta])
      state.scene = {
        current: { scene, label: scene, confidence: meta.force ? 1 : 0.6, at: 5000 },
        previous: state.scene.previous,
        transitions: state.scene.transitions + 1,
      }
      return { changed: true, previous: state.scene.previous?.scene ?? null, current: state.scene.current }
    },
    setDnd(patch) {
      calls.push(['setDnd', patch])
      return patch
    },
    muteFor(ms, reason) {
      calls.push(['muteFor', ms, reason])
      state.mutedUntil = 5000 + ms
      return state.mutedUntil
    },
    unmute() {
      calls.push(['unmute'])
      state.mutedUntil = null
      return null
    },
    toggle(patch) {
      calls.push(['toggle', patch])
      if (typeof patch.screen === 'boolean') state.enabled.screen = patch.screen
      if (typeof patch.browser === 'boolean') state.enabled.browser = patch.browser
      return { enabled: { ...state.enabled } }
    },
    music: {
      set(music) {
        calls.push(['music', music])
        state.music = { ...music }
        return true
      },
      get() {
        return state.music
      },
    },
    capture: {
      setAvailable(value) {
        state.availableCalls.push(value)
        calls.push(['setAvailable', value])
      },
      resolve(id, payload) {
        state.resolveCalls.push({ id, payload })
        if (!state.pending.has(id)) return false
        state.pending.delete(id)
        state.frames.push(payload)
        return true
      },
    },
  }
}

function tempDir(prefix) {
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
      stateDir: tempDir('fatfish-companion-state-'),
    },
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

function cookieFrom(response) {
  const raw = response.headers['set-cookie']
  const lines = Array.isArray(raw) ? raw : raw ? [raw] : []
  return lines.map(line => String(line).split(';')[0].trim()).filter(Boolean).join('; ')
}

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

function jsonRequest(port, { method = 'GET', path: requestPath, headers = {}, body = null }) {
  return httpRequest(port, { method, path: requestPath, headers, body }).then(response => ({
    ...response,
    json: (() => {
      try { return JSON.parse(response.text) } catch { return null }
    })(),
  }))
}

/* ------------------------------------------------------------------ */
/* desktop surface                                                    */
/* ------------------------------------------------------------------ */

test('screen-frame needs cookie + origin, then resolves the waiting capture', async () => {
  const companion = fakeCompanion()
  const libDir = tempDir('fatfish-companion-lib-')
  const built = createDesktopRoutes(makeConfig(), null, { companion, libDir })
  const server = await startServer(built)
  const framePath = '/desktop/live2d/screen-frame'
  const ORIGIN = { origin: `http://127.0.0.1:${server.port}` }
  try {
    const anonymous = await httpRequest(server.port, {
      method: 'POST',
      path: framePath,
      headers: { 'content-type': 'application/json', ...ORIGIN },
      body: { id: 'cap-1' },
    })
    assert.equal(anonymous.status, 401)

    const cookie = await bindCookie(server.port)
    const crossOrigin = await httpRequest(server.port, {
      method: 'POST',
      path: framePath,
      headers: { cookie, 'content-type': 'application/json', origin: 'https://evil.invalid' },
      body: { id: 'cap-1' },
    })
    // Origin may only be compared against the actual Host header; 127.0.0.1
    // never equals evil.invalid, so this must be rejected.
    assert.equal(crossOrigin.status, 403)
    assert.match(crossOrigin.text, /cross-origin/)

    const unknown = await httpRequest(server.port, {
      method: 'POST',
      path: framePath,
      headers: { cookie, 'content-type': 'application/json', ...ORIGIN },
      body: { id: 'cap-missing', jpegBase64: 'AAAA' },
    })
    assert.equal(unknown.status, 404)
    assert.match(unknown.text, /unknown-id/)

    const oversized = await httpRequest(server.port, {
      method: 'POST',
      path: framePath,
      headers: { cookie, 'content-type': 'application/json', ...ORIGIN },
      body: 'A'.repeat(COMPANION_FRAME_MAX_BODY + 1),
    })
    assert.equal(oversized.status, 413)
    assert.match(oversized.text, /body-too-large/)

    const frame = {
      id: 'cap-1',
      jpegBase64: Buffer.from('fake-jpeg').toString('base64'),
      width: 1280,
      height: 720,
      foreground: { title: '电影', process: 'chrome' },
      fullscreen: true,
      inputIdleMs: 4200,
      music: { title: '歌', artist: '歌手', status: 'playing' },
      at: 1234,
    }
    const accepted = await httpRequest(server.port, {
      method: 'POST',
      path: framePath,
      headers: { cookie, 'content-type': 'application/json', ...ORIGIN },
      body: frame,
    })
    assert.equal(accepted.status, 200)
    assert.deepEqual(JSON.parse(accepted.text), { ok: true, accepted: true })
    assert.equal(companion.state.frames.length, 1)
    assert.equal(companion.state.frames[0].width, 1280)
    assert.equal(companion.state.frames[0].jpegBase64, frame.jpegBase64)
    assert.ok(COMPANION_FRAME_MAX_BODY >= 4 * 1024 * 1024 - 1)
  } finally {
    await server.close()
    rmSync(libDir, { recursive: true, force: true })
  }
})

test('companion state / mute / scene / toggle / music work over the wire', async () => {
  const companion = fakeCompanion()
  const libDir = tempDir('fatfish-companion-lib-')
  const built = createDesktopRoutes(makeConfig(), null, { companion, libDir })
  const server = await startServer(built)
  try {
    const cookie = await bindCookie(server.port)
    const ORIGIN = { origin: `http://127.0.0.1:${server.port}` }
    const auth = { cookie, 'content-type': 'application/json', ...ORIGIN }

    const state = await jsonRequest(server.port, { path: '/desktop/live2d/companion/state', headers: { cookie } })
    assert.equal(state.status, 200)
    assert.equal(state.json.ok, true)
    assert.equal(state.json.status, 'ready')
    assert.equal(state.json.scene.current.scene, 'sad')
    assert.equal(state.json.budget.speakPer10Min, 3)
    assert.equal(state.json.queue.max, 2)
    assert.equal(state.json.lastSpeech.text, '这一幕有点戳人。')
    assert.equal(state.json.screen.status, 'live')
    assert.equal(JSON.stringify(state.json).includes('must-not-leak'), false)
    assert.equal('token' in state.json, false)

    const mute = await jsonRequest(server.port, {
      method: 'POST', path: '/desktop/live2d/companion/mute', headers: auth, body: { minutes: 15 },
    })
    assert.equal(mute.status, 200)
    assert.equal(mute.json.ok, true)
    assert.ok(mute.json.mutedUntil > Date.now())
    assert.deepEqual(companion.calls.find(call => call[0] === 'muteFor'), ['muteFor', 15 * 60_000, 'user'])

    const scene = await jsonRequest(server.port, {
      method: 'POST', path: '/desktop/live2d/companion/scene', headers: auth, body: { scene: 'thriller', force: true },
    })
    assert.equal(scene.status, 200)
    assert.equal(scene.json.ok, true)
    assert.equal(scene.json.changed, true)
    assert.equal(scene.json.current.scene, 'thriller')
    assert.deepEqual(companion.calls.find(call => call[0] === 'setScene'), ['setScene', 'thriller', { force: true }])

    const toggle = await jsonRequest(server.port, {
      method: 'POST', path: '/desktop/live2d/companion/toggle', headers: auth, body: { screen: false },
    })
    assert.equal(toggle.status, 200)
    assert.deepEqual(toggle.json.enabled, { screen: false, browser: true })

    const music = await jsonRequest(server.port, {
      method: 'POST',
      path: '/desktop/live2d/companion/music',
      headers: auth,
      body: { title: '夜曲', artist: '周杰伦', status: 'playing', position: 12, duration: 240 },
    })
    assert.equal(music.status, 200)
    assert.equal(companion.state.music.title, '夜曲')

    const dnd = await jsonRequest(server.port, {
      method: 'POST',
      path: '/desktop/live2d/companion/dnd',
      headers: auth,
      body: { fullscreen: true, inputIdleMs: 500, foreground: { title: 'Teams', process: 'Teams.exe' } },
    })
    assert.equal(dnd.status, 200)
    assert.deepEqual(dnd.json.dnd, { fullscreen: true, inputActive: true, meeting: true })
    assert.deepEqual(companion.calls.find(call => call[0] === 'setDnd'), ['setDnd', { fullscreen: true, inputActive: true, meeting: true }])

    const badMute = await jsonRequest(server.port, {
      method: 'POST', path: '/desktop/live2d/companion/mute', headers: auth, body: {},
    })
    assert.equal(badMute.status, 400)

    const crossOrigin = await jsonRequest(server.port, {
      method: 'POST',
      path: '/desktop/live2d/companion/mute',
      headers: { cookie, 'content-type': 'application/json', origin: 'https://evil.invalid' },
      body: { minutes: 1 },
    })
    assert.equal(crossOrigin.status, 403)
  } finally {
    await server.close()
    rmSync(libDir, { recursive: true, force: true })
  }
})

test('companion routes answer 503 (not 404) when the runtime is absent', async () => {
  const libDir = tempDir('fatfish-companion-lib-')
  const built = createDesktopRoutes(makeConfig(), null, { companion: null, libDir })
  const server = await startServer(built)
  try {
    const cookie = await bindCookie(server.port)
    const state = await jsonRequest(server.port, { path: '/desktop/live2d/companion/state', headers: { cookie } })
    assert.equal(state.status, 503)
    assert.equal(state.json.reason, 'companion-disabled')
  } finally {
    await server.close()
    rmSync(libDir, { recursive: true, force: true })
  }
})

test('a desktop SSE client drives capture availability', async () => {
  const companion = fakeCompanion()
  const libDir = tempDir('fatfish-companion-lib-')
  const built = createDesktopRoutes(makeConfig(), null, { companion, libDir })
  const server = await startServer(built)
  let stream = null
  try {
    const cookie = await bindCookie(server.port)
    assert.equal(built.streamClients, 0)
    stream = await new Promise((resolve, reject) => {
      import('node:http').then(({ get }) => {
        const req = get(
          { host: '127.0.0.1', port: server.port, path: '/desktop/live2d/stream', headers: { cookie } },
          res => resolve({ status: res.statusCode, req, res }),
        )
        req.on('error', reject)
      }, reject)
    })
    assert.equal(stream.status, 200)
    let waited = 0
    while (built.streamClients === 0 && waited < 2000) {
      await new Promise(resolve => setTimeout(resolve, 20))
      waited += 20
    }
    assert.equal(built.streamClients, 1)
    assert.equal(companion.state.availableCalls.at(-1), true)
    stream.req.destroy()
    stream = null
    waited = 0
    while (built.streamClients !== 0 && waited < 2000) {
      await new Promise(resolve => setTimeout(resolve, 20))
      waited += 20
    }
    assert.equal(companion.state.availableCalls.at(-1), false)
  } finally {
    try { stream?.req?.destroy() } catch {}
    await server.close()
    rmSync(libDir, { recursive: true, force: true })
  }
})

/* ------------------------------------------------------------------ */
/* Web surface (`/api/live2d-fatfish?op=companion-*`)                 */
/* ------------------------------------------------------------------ */

test('Web companion-state hands each companion speech out once (§12 since)', async () => {
  const bus = createCueBus({ ringSize: 32 })
  const companion = fakeCompanion()
  const feed = createCompanionFeed({ bus })
  const route = createModelRoute({}, { companion, companionFeed: feed })
  try {
    const publishSpeech = (id, text) => bus.publish({
      type: 'speech',
      data: {
        phase: 'settle',
        id,
        turn: null,
        text,
        done: true,
        source: 'companion',
        scene: 'sad',
        at: Date.now(),
      },
    })

    publishSpeech('sp-c-web:1', '这一段别说话，先看着。')
    let response = await route.handle(new Request(`http://x${WEB}?op=companion-state&since=0`))
    assert.equal(response.status, 200)
    let body = await response.json()
    assert.equal(body.ok, true)
    assert.equal(body.speech.text, '这一段别说话，先看着。')
    assert.ok(body.seq > 0)
    assert.equal(body.scene.current.scene, 'sad')
    assert.equal(body.budget.speakPer10Min, 3)
    assert.equal(body.queue.max, 2)
    assert.equal(body.lastSpeech.text, '这一幕有点戳人。')

    // The page stores `seq`; the same line is never served twice.
    response = await route.handle(new Request(`http://x${WEB}?op=companion-state&since=${body.seq}`))
    body = await response.json()
    assert.equal(body.speech, null)

    publishSpeech('sp-c-web:2', '嗯…这里我知道。')
    response = await route.handle(new Request(`http://x${WEB}?op=companion-state&since=${body.seq}`))
    body = await response.json()
    assert.equal(body.speech.text, '嗯…这里我知道。')

    // cue frames are delivered on the same seq stream.
    bus.publish({
      type: 'cue',
      data: { emotion: 'sad', intensity: 0.4, motion: 'none', look: 'screen', outfit: 'keep', source: 'companion', at: Date.now() },
    })
    response = await route.handle(new Request(`http://x${WEB}?op=companion-state&since=${body.seq}`))
    body = await response.json()
    assert.equal(body.speech, null)
    assert.equal(body.cue.emotion, 'sad')
  } finally {
    feed.close()
  }
})

test('Web companion POSTs enforce same-origin and reach the runtime', async () => {
  const companion = fakeCompanion()
  const route = createModelRoute({}, { companion })

  const crossOrigin = await route.handle(new Request(`http://x${WEB}?op=companion-mute`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: 'https://evil.invalid' },
    body: JSON.stringify({ minutes: 5 }),
  }))
  assert.equal(crossOrigin.status, 403)

  const mute = await route.handle(new Request(`http://x${WEB}?op=companion-mute`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: 'http://x' },
    body: JSON.stringify({ minutes: 5 }),
  }))
  assert.equal(mute.status, 200)
  assert.equal((await mute.json()).ok, true)

  const scene = await route.handle(new Request(`http://x${WEB}?op=companion-scene`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: 'http://x' },
    body: JSON.stringify({ scene: 'comedy', force: true }),
  }))
  const sceneBody = await scene.json()
  assert.equal(sceneBody.ok, true)
  assert.equal(sceneBody.current.scene, 'comedy')

  const toggle = await route.handle(new Request(`http://x${WEB}?op=companion-toggle`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: 'http://x' },
    body: JSON.stringify({ browser: false }),
  }))
  assert.deepEqual((await toggle.json()).enabled, { screen: true, browser: false })
})

test('Web companion ops answer 503 while the runtime is absent', async () => {
  const route = createModelRoute({}, {})
  const state = await route.handle(new Request(`http://x${WEB}?op=companion-state`))
  assert.equal(state.status, 503)
  assert.equal((await state.json()).reason, 'companion-disabled')
  const mute = await route.handle(new Request(`http://x${WEB}?op=companion-mute`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: 'http://x' },
    body: JSON.stringify({ minutes: 1 }),
  }))
  assert.equal(mute.status, 503)
})

/* ------------------------------------------------------------------ */
/* backlog + payload guards                                           */
/* ------------------------------------------------------------------ */

test('foldBusState ignores companion frames so a reopened desktop never replays them', () => {
  const state = foldBusState([
    { type: 'speech', data: { phase: 'start', text: '', source: 'companion' } },
    { type: 'speech', data: { phase: 'delta', text: '主动话', source: 'companion' } },
    {
      type: 'speech',
      data: { phase: 'settle', id: 'sp-c-x:1', text: '主动话。', done: true, source: 'companion' },
    },
    { type: 'cue', data: { emotion: 'sad', intensity: 0.3, motion: 'none', look: 'screen', outfit: 'keep', source: 'companion' } },
  ])
  assert.deepEqual(state.speech, { text: '', done: true })
  assert.equal(state.emotion, 'neutral')
  assert.equal(state.lastCue, null)
})

test('companionStatePayload redacts credentials at any depth', () => {
  const payload = companionStatePayload({
    snapshot: () => ({
      status: 'ready',
      policy: { mutedUntil: null },
      scene: { current: { scene: 'music' } },
      nested: { deeper: { token: 'nope', authorization: 'nope' }, ok: 1 },
    }),
  })
  const text = JSON.stringify(payload)
  assert.equal(text.includes('nope'), false)
  assert.equal(payload.scene.current.scene, 'music')
  assert.equal(payload.status, 'ready')
})

/* ------------------------------------------------------------------ */
/* real runtime integration (no agents: session layer disabled)       */
/* ------------------------------------------------------------------ */

test('the real companion runtime fits the route contract', async () => {
  const { createCompanionRuntime } = await import('../src/companion/runtime.js')
  const bus = createCueBus({ ringSize: 32 })
  const runtime = createCompanionRuntime({
    ctx: null,
    bus,
    config: {
      companion: {
        enabled: true,
        session: { enabled: false, sessionId: 'live2d-companion-web' },
        screen: { enabled: false },
        browser: { enabled: false },
      },
    },
  })
  assert.ok(runtime, 'runtime must be built')
  assert.ok(runtime.capture, 'runtime.capture must exist for screen-frame')
  assert.equal(typeof runtime.capture.resolve, 'function')

  // The route state payload reads the real snapshot without inventing fields.
  let payload = companionStatePayload(runtime)
  assert.equal(payload.ok, true)
  assert.equal(payload.enabled, true)
  assert.ok(payload.scene && typeof payload.scene === 'object')
  assert.ok(payload.budget && typeof payload.budget === 'object')
  assert.ok(payload.queue && Number.isFinite(payload.queue.max))

  // music: the normalized row (not music.snapshot()'s diagnostics envelope).
  runtime.music.set({ title: '夜曲', artist: '周杰伦', status: 'playing', position: 12, duration: 240 })
  payload = companionStatePayload(runtime)
  assert.equal(payload.music.title, '夜曲')
  assert.equal(payload.music.artist, '周杰伦')

  // scene + mute land in the same payload the panel reads.
  runtime.setScene('comedy', { force: true })
  runtime.muteFor(15 * 60_000)
  payload = companionStatePayload(runtime)
  assert.equal(payload.scene.current.scene, 'comedy')
  assert.ok(payload.policy.mutedUntil > Date.now())
  runtime.unmute()
  assert.equal(companionStatePayload(runtime).mutedUntil, null, 'top-level mutedUntil normalises policy\'s 0')

  // capture: request -> screen.request on the bus -> resolve -> frame.
  runtime.capture.setAvailable(true)
  const pending = runtime.capture.request({ maxSide: 1280 })
  const request = bus.snapshot().find(frame => frame.type === 'screen.request')
  assert.ok(request, 'capture.request must publish screen.request')
  const jpegBase64 = Buffer.from('fake-jpeg-bytes').toString('base64')
  assert.equal(runtime.capture.resolve(request.data.id, {
    jpegBase64,
    width: 640,
    height: 360,
    foreground: { title: '电影', process: 'chrome' },
    fullscreen: false,
    inputIdleMs: 1200,
    music: { title: '夜曲', artist: '周杰伦', status: 'playing' },
    at: 4321,
  }), true)
  const frame = await pending
  assert.equal(frame.width, 640)
  assert.equal(frame.height, 360)
  assert.equal(frame.jpegBase64, jpegBase64)
  assert.equal(frame.music.title, '夜曲')
  assert.equal(runtime.capture.resolve('cap-missing', { jpegBase64, width: 1, height: 1 }), false)
  runtime.capture.setAvailable(false)

  // toggle answers the per-layer enabled flags the panel relies on.
  const toggled = companionStatePayload(runtime)
  assert.equal(toggled.enabled, true)
  runtime.toggle({ screen: false })
  assert.equal(companionStatePayload(runtime).screen.enabled, false)
})

test('screen-frame accepts a frame from the real runtime over the wire', async () => {
  const { createCompanionRuntime } = await import('../src/companion/runtime.js')
  const bus = createCueBus({ ringSize: 32 })
  const runtime = createCompanionRuntime({
    ctx: null,
    bus,
    config: { companion: { enabled: true, session: { enabled: false }, screen: { enabled: false }, browser: { enabled: false } } },
  })
  const libDir = tempDir('fatfish-companion-lib-')
  const built = createDesktopRoutes(makeConfig(), null, { companion: runtime, libDir })
  const server = await startServer(built)
  try {
    const cookie = await bindCookie(server.port)
    const ORIGIN = { origin: `http://127.0.0.1:${server.port}` }
    runtime.capture.setAvailable(true)
    const pending = runtime.capture.request({ maxSide: 1280 })
    const request = bus.snapshot().filter(frame => frame.type === 'screen.request').at(-1)
    assert.ok(request)
    const jpegBase64 = Buffer.from('wire-jpeg').toString('base64')
    const accepted = await httpRequest(server.port, {
      method: 'POST',
      path: '/desktop/live2d/screen-frame',
      headers: { cookie, 'content-type': 'application/json', ...ORIGIN },
      body: { id: request.data.id, jpegBase64, width: 320, height: 180, at: Date.now() },
    })
    assert.equal(accepted.status, 200)
    assert.deepEqual(JSON.parse(accepted.text), { ok: true, accepted: true })
    const frame = await pending
    assert.equal(frame.width, 320)

    const state = await jsonRequest(server.port, { path: '/desktop/live2d/companion/state', headers: { cookie } })
    assert.equal(state.status, 200)
    assert.equal(state.json.status, 'session-disabled')
    assert.equal(state.json.capture.lastFrameAt > 0, true)
  } finally {
    await server.close()
    rmSync(libDir, { recursive: true, force: true })
  }
})
