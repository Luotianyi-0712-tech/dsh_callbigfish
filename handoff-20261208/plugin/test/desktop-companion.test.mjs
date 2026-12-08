/**
 * WP-D · desktop companion bridge (headless, no Tauri).
 *
 * Covers the two Windows-shell seams the desktop page owns:
 *   - `bus-client` carries the host's `screen.request` frame (contract §13);
 *   - `desktop-stage` maps a Tauri `capture_screen` result onto the
 *     `POST /desktop/live2d/screen-frame` body (contract §12) without ever
 *     breaking the stage on failure;
 *   - `read_smtc` → `POST /desktop/live2d/companion/music` polls every 5 s and
 *     stops while the page/window is hidden.
 *
 * The Tauri commands themselves are not started here: `invoke`/`fetch` are
 * injected fakes, so this file runs anywhere Node runs.
 *
 * Run: node test/desktop-companion.test.mjs
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import { createBusClient } from '../src/bus-client.js'
import {
  createCompanionBridge,
  musicBody,
  screenFrameBody,
} from '../src/desktop-stage.js'

const flush = () => new Promise(resolve => setImmediate(resolve))

class FakeEventSource {
  static last = null

  constructor(url) {
    this.url = url
    this.listeners = new Map()
    this.closed = false
    FakeEventSource.last = this
  }

  addEventListener(type, fn) {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set())
    this.listeners.get(type).add(fn)
  }

  close() {
    this.closed = true
  }

  emit(type, data) {
    const frame = { data: JSON.stringify(data) }
    for (const fn of this.listeners.get(type) || []) fn(frame)
  }
}

function createFakeBus() {
  const handlers = new Map()
  return {
    on(type, fn) {
      if (!handlers.has(type)) handlers.set(type, new Set())
      handlers.get(type).add(fn)
      return () => handlers.get(type)?.delete(fn)
    },
    emit(type, data) {
      for (const fn of handlers.get(type) || []) fn(data)
    },
    count(type) {
      return handlers.get(type)?.size || 0
    },
  }
}

function createInvoke(table = {}) {
  const calls = []
  async function invoke(command, args) {
    calls.push({ command, args })
    const handler = table[command]
    if (typeof handler === 'function') return handler(args)
    return handler
  }
  invoke.calls = calls
  return invoke
}

function createFetch(responder = () => ({ ok: true, status: 200 })) {
  const posts = []
  async function fetchImpl(url, init) {
    posts.push({ url, init })
    return responder(url, init)
  }
  fetchImpl.posts = posts
  return fetchImpl
}

function createLogger() {
  const warns = []
  return { warns, warn: message => warns.push(String(message)) }
}

/* ------------------------------------------------------------------ */
/* bus-client: screen.request is an event we actually subscribe to      */
/* ------------------------------------------------------------------ */

test('bus-client subscribes to screen.request and emits the parsed frame', () => {
  const bus = createBusClient({
    url: '/desktop/live2d/stream',
    EventSource: FakeEventSource,
    retryDelays: [1],
  })
  assert.equal(bus.connect(), true)
  const source = FakeEventSource.last
  const seen = []
  bus.on('screen.request', data => seen.push(data))

  source.emit('screen.request', { id: 'cap-1', maxSide: 1280, at: 42 })
  source.emit('screen.request', { id: 'cap-2', maxSide: 640, at: 43 })

  assert.deepEqual(seen, [
    { id: 'cap-1', maxSide: 1280, at: 42 },
    { id: 'cap-2', maxSide: 640, at: 43 },
  ])
  bus.close()
})

/* ------------------------------------------------------------------ */
/* pure body assembly                                                   */
/* ------------------------------------------------------------------ */

test('screenFrameBody maps the Tauri capture result onto the route body', () => {
  const request = { id: 'cap-7', maxSide: 1280, at: 1700000000000 }
  const frame = {
    ok: true,
    jpegBase64: 'QUJD',
    width: 1279.6,
    height: 719.4,
    foreground: { title: 'Chrome', process: 'chrome.exe' },
    fullscreen: true,
    lastInputMs: 4321,
  }
  assert.deepEqual(screenFrameBody(request, frame), {
    id: 'cap-7',
    jpegBase64: 'QUJD',
    width: 1280,
    height: 719,
    foreground: { title: 'Chrome', process: 'chrome.exe' },
    fullscreen: true,
    inputIdleMs: 4321,
    at: 1700000000000,
  })
})

test('screenFrameBody tolerates missing optional fields and rejects bad frames', () => {
  const request = { id: 'cap-8', at: 5 }
  const bare = { ok: true, jpegBase64: 'QQ==', width: '320', height: '180' }
  assert.deepEqual(screenFrameBody(request, bare), {
    id: 'cap-8',
    jpegBase64: 'QQ==',
    width: 320,
    height: 180,
    foreground: null,
    fullscreen: false,
    inputIdleMs: 0,
    at: 5,
  })

  assert.equal(screenFrameBody(null, bare), null)
  assert.equal(screenFrameBody({}, bare), null)
  assert.equal(screenFrameBody(request, null), null)
  assert.equal(screenFrameBody(request, { ok: false, error: 'boom' }), null)
  assert.equal(screenFrameBody(request, { ...bare, jpegBase64: '' }), null)
  assert.equal(screenFrameBody(request, { ...bare, width: 0 }), null)
  assert.equal(screenFrameBody(request, { ...bare, height: -1 }), null)
})

test('musicBody maps SMTC state and clears on an empty session', () => {
  assert.deepEqual(
    musicBody({
      ok: true,
      available: true,
      title: '  晴天  ',
      artist: '周杰伦',
      album: '叶惠美',
      status: 'playing',
      position: 12.3456,
      duration: 269,
    }),
    {
      title: '晴天',
      artist: '周杰伦',
      album: '叶惠美',
      status: 'playing',
      position: 12.346,
      duration: 269,
    },
  )

  // No session at all: the host clears its music state via the empty title.
  assert.deepEqual(musicBody({ ok: true, available: false, title: null }), {
    title: '',
    artist: '',
    album: '',
    status: 'stopped',
    position: 0,
    duration: 0,
  })
  assert.equal(musicBody({ ok: false, error: 'GSMTC unavailable' }), null)
  assert.equal(musicBody(null), null)
})

/* ------------------------------------------------------------------ */
/* bridge behaviour                                                     */
/* ------------------------------------------------------------------ */

test('companion bridge turns screen.request into capture_screen + screen-frame POST', async () => {
  const bus = createFakeBus()
  const logger = createLogger()
  const invoke = createInvoke({
    read_foreground: () => ({ ok: true, fullscreen: false, lastInputMs: 900, foreground: { title: 'Cursor', process: 'Cursor.exe' } }),
    capture_screen: () => ({
      ok: true,
      jpegBase64: 'QUJD',
      width: 640,
      height: 360,
      foreground: { title: 'Cursor', process: 'Cursor.exe' },
      fullscreen: false,
      lastInputMs: 900,
    }),
  })
  const fetchImpl = createFetch()
  const bridge = createCompanionBridge({
    bus,
    invoke,
    fetchImpl,
    logger,
    intervalMs: 5000,
    setIntervalFn: () => 1,
    clearIntervalFn: () => {},
    isActive: () => false,
  })
  bridge.start()
  bus.emit('screen.request', { id: 'cap-9', maxSide: 2000, at: 1234 })
  await flush()

  const captures = invoke.calls.filter(call => call.command === 'capture_screen')
  assert.deepEqual(captures, [{ command: 'capture_screen', args: { maxSide: 2000 } }])
  const frames = fetchImpl.posts.filter(post => post.url === '/desktop/live2d/screen-frame')
  assert.equal(frames.length, 1)
  const post = frames[0]
  assert.equal(post.init.method, 'POST')
  assert.equal(post.init.credentials, 'include')
  assert.equal(post.init.headers['content-type'], 'application/json')
  assert.deepEqual(JSON.parse(post.init.body), {
    id: 'cap-9',
    jpegBase64: 'QUJD',
    width: 640,
    height: 360,
    foreground: { title: 'Cursor', process: 'Cursor.exe' },
    fullscreen: false,
    inputIdleMs: 900,
    at: 1234,
  })
  assert.deepEqual(logger.warns, [])
  assert.equal(bridge.snapshot().framesPosted, 1)
  bridge.stop()
})

test('companion bridge warns and keeps going when capture or POST fails', async () => {
  const bus = createFakeBus()
  const logger = createLogger()
  const failing = createInvoke({
    read_foreground: () => ({ ok: true, fullscreen: false, lastInputMs: 900, foreground: { title: '', process: '' } }),
    capture_screen: () => { throw new Error('windows only') },
  })
  const fetchImpl = createFetch()
  const bridge = createCompanionBridge({
    bus,
    invoke: failing,
    fetchImpl,
    logger,
    intervalMs: 5000,
    setIntervalFn: () => 1,
    clearIntervalFn: () => {},
    isActive: () => false,
  })
  bridge.start()
  bus.emit('screen.request', { id: 'cap-bad', maxSide: 1280, at: 1 })
  await flush()

  assert.equal(fetchImpl.posts.filter(post => post.url === '/desktop/live2d/screen-frame').length, 0)
  assert.equal(logger.warns.length, 1)
  assert.match(logger.warns[0], /capture_screen failed \(cap-bad\): windows only/)
  assert.equal(bridge.snapshot().frameErrors, 1)

  // A frame that exists but cannot be posted is warn-only too.
  failing.calls.length = 0
  fetchImpl.posts.length = 0
  const rejectingFetch = createFetch(() => ({ ok: false, status: 500 }))
  const bridge2 = createCompanionBridge({
    bus,
    invoke: createInvoke({
      read_foreground: () => ({ ok: true, fullscreen: false, lastInputMs: 900, foreground: { title: '', process: '' } }),
      capture_screen: () => ({ ok: true, jpegBase64: 'QQ==', width: 10, height: 10 }),
    }),
    fetchImpl: rejectingFetch,
    logger,
    intervalMs: 5000,
    setIntervalFn: () => 1,
    clearIntervalFn: () => {},
    isActive: () => false,
  })
  bridge2.start()
  bus.emit('screen.request', { id: 'cap-500', maxSide: 1280, at: 2 })
  await flush()
  assert.equal(rejectingFetch.posts.filter(post => post.url === '/desktop/live2d/screen-frame').length, 1)
  assert.match(logger.warns.at(-1), /screen-frame POST failed \(cap-500\): HTTP 500/)
  assert.equal(bridge2.snapshot().frameErrors, 1)
  bridge.stop()
  bridge2.stop()
})

test('companion bridge polls read_smtc every interval, pauses when inactive, stops cleanly', async () => {
  const bus = createFakeBus()
  const logger = createLogger()
  const invoke = createInvoke({
    read_foreground: () => ({
      ok: true,
      fullscreen: false,
      lastInputMs: 1200,
      foreground: { title: 'Chrome', process: 'chrome' },
    }),
    read_smtc: () => ({
      ok: true,
      available: true,
      title: '晴天',
      artist: '周杰伦',
      album: '叶惠美',
      status: 'playing',
      position: 3.5,
      duration: 269,
    }),
  })
  const fetchImpl = createFetch()
  const intervals = []
  const clears = []
  let tick = null
  let open = true
  const bridge = createCompanionBridge({
    bus,
    invoke,
    fetchImpl,
    logger,
    intervalMs: 5000,
    setIntervalFn: (fn, ms) => { tick = fn; intervals.push(ms); return 7 },
    clearIntervalFn: id => clears.push(id),
    isActive: () => open,
  })

  bridge.start()
  await flush()
  assert.deepEqual(intervals, [5000])
  assert.equal(invoke.calls[0].command, 'read_smtc')
  assert.equal(invoke.calls[1].command, 'read_foreground')
  assert.equal(fetchImpl.posts.length, 2)
  assert.equal(fetchImpl.posts[0].url, '/desktop/live2d/companion/music')
  assert.deepEqual(JSON.parse(fetchImpl.posts[0].init.body), {
    title: '晴天',
    artist: '周杰伦',
    album: '叶惠美',
    status: 'playing',
    position: 3.5,
    duration: 269,
  })
  assert.equal(bridge.snapshot().musicPosts, 1)
  assert.equal(bridge.snapshot().dndPosts, 1)

  // The interval tick polls both producers again.
  tick()
  await flush()
  assert.equal(invoke.calls.length, 4)

  // Hidden/paused: music poll refused, but the timer and DND poll stay alive
  // (fullscreen hides the window; the fact must not expire).
  bridge.setActive(false)
  assert.deepEqual(clears, [])
  assert.equal(await bridge.pollMusic(), null)
  assert.equal(invoke.calls.length, 4)

  // Visible again: one immediate music poll on the existing timer.
  bridge.setActive(true)
  assert.deepEqual(intervals, [5000])
  await flush()
  assert.equal(invoke.calls.length, 6)

  bridge.stop()
  assert.deepEqual(clears, [7])
  assert.equal(bus.count('screen.request'), 0)
  bus.emit('screen.request', { id: 'cap-after-stop', at: 3 })
  await flush()
  assert.equal(invoke.calls.length, 6)
})

test('companion bridge starts paused when the page is hidden and posts no session', async () => {
  const bus = createFakeBus()
  const logger = createLogger()
  const invoke = createInvoke({
    read_smtc: () => ({ ok: true, available: false, title: null, status: 'stopped' }),
    read_foreground: () => ({ ok: true, fullscreen: true, lastInputMs: 0, foreground: { title: '', process: '' } }),
  })
  const fetchImpl = createFetch()
  const bridge = createCompanionBridge({
    bus,
    invoke,
    fetchImpl,
    logger,
    intervalMs: 5000,
    setIntervalFn: () => 1,
    clearIntervalFn: () => {},
    isActive: () => false,
  })
  bridge.start()
  await flush()
  // Hidden start still polls DND (fullscreen guard hides the window); music
  // stays paused.
  assert.equal(fetchImpl.posts.length, 1)
  assert.equal(fetchImpl.posts[0].url, '/desktop/live2d/companion/dnd')
  assert.equal(invoke.calls.length, 1)
  assert.equal(invoke.calls[0].command, 'read_foreground')

  bridge.setActive(true)
  await flush()
  assert.equal(invoke.calls.length, 3)
  assert.equal(fetchImpl.posts.length, 3)
  const music = fetchImpl.posts.find(post => post.url === '/desktop/live2d/companion/music')
  const dnd = fetchImpl.posts.find(post => post.url === '/desktop/live2d/companion/dnd')
  assert.deepEqual(JSON.parse(music.init.body), {
    title: '',
    artist: '',
    album: '',
    status: 'stopped',
    position: 0,
    duration: 0,
  })
  assert.equal(JSON.parse(dnd.init.body).fullscreen, true)
  bridge.stop()
})
