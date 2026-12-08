/**
 * Companion 2.0 · desktop stage call HUD + "hidden = stopped".
 *
 * Two contracts, one fake desktop page (no browser, no Tauri, no network):
 *
 *   1. HUD — a 92×26 capsule fixed to the page's top-right. It reads the host
 *      `call` clock (`since`/`durationMs`, never a local second counter):
 *      「接通中…」 while ringing, `mm:ss` (or `h:mm:ss`) while active, and it
 *      fades out (180 ms) on ended/idle. `pointer-events:none`, no hang-up
 *      button. DOM handle: `#fatfish-call-hud[data-visible|data-phase|data-state]`.
 *   2. Pause — hiding the shell window must STOP the stage: `fpsCap === 0`,
 *      `data-fatfish-fps="0"`, the page's mask/hover/HUD timers cleared, and a
 *      `fatfish-stage-pause {paused:true}` event for `Stage` to cancel its rAF
 *      clock and stop the PIXI ticker. Showing it returns to the live tier and
 *      forces one alpha frame.
 *   3. Reveal — `ringing/connecting → active` adds `fatfish-call-reveal` to the
 *      stage for 700 ms (clip-path + filter CSS only), then removes it; a
 *      mid-call reconnect never replays it and reduced motion skips it.
 *
 * Run: node --test test/desktop-call-hud.test.mjs
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

import {
  CALL_HUD_CONNECTING_LABEL,
  CALL_HUD_DOT_ID,
  CALL_HUD_FADE_MS,
  CALL_HUD_ID,
  CALL_HUD_CLOCK_ID,
  CALL_HUD_STYLE_ID,
  CALL_REVEAL_CLASS,
  CALL_REVEAL_MS,
  CALL_REVEAL_STYLE_ID,
  callFromStatusPayload,
  formatClock,
  hudViewFor,
  shouldPlayCallReveal,
} from '../src/desktop-stage.js'

const CLIENT_SRC = readFileSync(fileURLToPath(new URL('../src/client.js', import.meta.url)), 'utf8')

/* ------------------------------------------------------------------ */
/* formatClock                                                         */
/* ------------------------------------------------------------------ */

test('formatClock: mm:ss under an hour, h:mm:ss past one hour', () => {
  assert.equal(formatClock(0), '00:00')
  assert.equal(formatClock(1), '00:00')
  assert.equal(formatClock(999), '00:00')
  assert.equal(formatClock(1000), '00:01')
  assert.equal(formatClock(59_999), '00:59')
  assert.equal(formatClock(60_000), '01:00')
  assert.equal(formatClock(65_000), '01:05')
  assert.equal(formatClock(3_599_000), '59:59')
  assert.equal(formatClock(3_600_000), '1:00:00')
  assert.equal(formatClock(3_661_000), '1:01:01')
  assert.equal(formatClock(36_000_000), '10:00:00')
  // Never negative, never NaN.
  assert.equal(formatClock(-5000), '00:00')
  assert.equal(formatClock(Number.NaN), '00:00')
  assert.equal(formatClock(undefined), '00:00')
  assert.equal(formatClock('nope'), '00:00')
  assert.equal(formatClock('65000'), '01:05')
})

/* ------------------------------------------------------------------ */
/* hudViewFor                                                          */
/* ------------------------------------------------------------------ */

test('hudViewFor: idle/ended are hidden, ended keeps its phase for the fade', () => {
  assert.deepEqual(hudViewFor(null, 0), {
    visible: false, phase: 'idle', label: '', elapsedMs: 0, state: 'idle',
  })
  assert.deepEqual(hudViewFor({}, 0), {
    visible: false, phase: 'idle', label: '', elapsedMs: 0, state: 'idle',
  })
  assert.equal(hudViewFor({ state: 'idle' }, 0).visible, false)
  const ended = hudViewFor({ state: 'ended', durationMs: 9000 }, 0)
  assert.equal(ended.visible, false)
  assert.equal(ended.phase, 'ended')
  assert.equal(ended.label, '')
  assert.equal(hudViewFor({ state: 'missed' }, 0).phase, 'ended')
  // Junk in, hidden out — never a thrown render.
  assert.equal(hudViewFor('ringing', 0).visible, false)
  assert.equal(hudViewFor([], 0).visible, false)
})

test('hudViewFor: the connecting beat says 接通中…, never 00:00', () => {
  for (const state of ['ringing', 'dialing', 'connecting', 'starting', 'incoming']) {
    const view = hudViewFor({ state, since: null }, 1_700_000_000_000)
    assert.equal(view.visible, true, state)
    assert.equal(view.phase, 'connecting', state)
    assert.equal(view.label, CALL_HUD_CONNECTING_LABEL)
    assert.equal(CALL_HUD_CONNECTING_LABEL, '接通中…')
  }
  // A "locally just dialed" frame that the host has not echoed yet.
  const pending = hudViewFor({ state: 'idle', pending: true }, 0)
  assert.equal(pending.visible, true)
  assert.equal(pending.phase, 'connecting')
  assert.equal(pending.label, '接通中…')
  // `pending` must never override a real active call.
  assert.equal(hudViewFor({ state: 'active', since: 1000, pending: true }, 2000).phase, 'active')
})

test('hudViewFor: active reads the host `since` base, not a local counter', () => {
  const now = 1_700_000_000_000
  const view = hudViewFor({ state: 'active', since: now - 65_400, durationMs: 999_999 }, now)
  assert.equal(view.visible, true)
  assert.equal(view.phase, 'active')
  assert.equal(view.label, '01:05')
  assert.equal(view.elapsedMs, 65_400, 'host since wins over durationMs')
  // The label advances with the wall clock but never re-counts from zero.
  assert.equal(hudViewFor({ state: 'active', since: now - 65_400 }, now + 1000).label, '01:06')
  assert.equal(hudViewFor({ state: 'active', since: now - 65_400 }, now + 3600_000).label, '1:01:05')
  // Clock skew: a `since` in the future clamps to 00:00 instead of going negative.
  assert.equal(hudViewFor({ state: 'active', since: now + 5000 }, now).label, '00:00')
})

test('hudViewFor: an older host without `since` falls back to durationMs + snapshot age', () => {
  const now = 1_700_000_000_000
  // durationMs measured by the host, snapshot taken 1000 ms ago.
  const view = hudViewFor({ state: 'active', durationMs: 5000, serverTime: now - 1000 }, now)
  assert.equal(view.elapsedMs, 6000)
  assert.equal(view.label, '00:06')
  // No serverTime at all: show the host's own number (frozen between frames).
  assert.equal(hudViewFor({ state: 'active', durationMs: 5000 }, now).label, '00:05')
  // Active with no timing fields at all is still a visible 00:00, not a crash.
  assert.equal(hudViewFor({ state: 'active' }, now).label, '00:00')
})

/* ------------------------------------------------------------------ */
/* callFromStatusPayload                                               */
/* ------------------------------------------------------------------ */

test('callFromStatusPayload normalises GET /desktop/live2d/call', () => {
  const call = callFromStatusPayload({
    ok: true,
    call: { state: 'active', since: 1000, durationMs: 2000, sessionId: 's-1' },
    missed: 0,
    serverTime: 3000,
  })
  assert.deepEqual(call, {
    state: 'active',
    since: 1000,
    durationMs: 2000,
    sessionId: 's-1',
    serverTime: 3000,
  })
  // The host time is taken from the envelope when the call itself has none.
  assert.equal(callFromStatusPayload({ call: { state: 'ringing' }, serverTime: 42 }).serverTime, 42)
  // Missing/garbage payloads are ignored (the HUD keeps the last SSE frame).
  assert.equal(callFromStatusPayload(null), null)
  assert.equal(callFromStatusPayload({}), null)
  assert.equal(callFromStatusPayload({ call: null }), null)
  assert.equal(callFromStatusPayload({ call: 'active' }), null)
  // Fields are coerced so a malformed host cannot poison the timer maths.
  const bare = callFromStatusPayload({ call: {} })
  assert.deepEqual(
    { state: bare.state, since: bare.since, durationMs: bare.durationMs },
    { state: 'idle', since: null, durationMs: 0 },
  )
})

/* ------------------------------------------------------------------ */
/* fake desktop page                                                   */
/* ------------------------------------------------------------------ */

class FakeEventSource {
  static instances = []
  constructor(url) {
    this.url = url
    this.listeners = new Map()
    this.closed = false
    FakeEventSource.instances.push(this)
  }
  addEventListener(type, fn) {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set())
    this.listeners.get(type).add(fn)
  }
  emit(type, payload) {
    for (const fn of this.listeners.get(type) || []) fn({ type, data: JSON.stringify(payload) })
  }
  open() { this.onopen?.() }
  close() { this.closed = true }
}

function makeElement(tag = 'div') {
  const listeners = new Map()
  const classes = new Set()
  const el = {
    tagName: String(tag).toUpperCase(),
    id: '',
    className: '',
    dataset: {},
    attrs: {},
    style: {},
    textContent: '',
    children: [],
    hidden: false,
    setAttribute(name, value) { this.attrs[String(name)] = String(value) },
    getAttribute(name) { return this.attrs[String(name)] ?? null },
    appendChild(child) {
      this.children.push(child)
      if (this.__registry && child && child.id) this.__registry.set(child.id, child)
      return child
    },
    addEventListener(type, fn) { listeners.set(type, fn) },
    removeEventListener() {},
    click() { listeners.get('click')?.({ preventDefault() {} }) },
    querySelector() { return null },
    classList: {
      add(...names) {
        for (const name of names) classes.add(name)
        el.className = [...classes].join(' ')
      },
      remove(...names) {
        for (const name of names) classes.delete(name)
        el.className = [...classes].join(' ')
      },
      contains(name) { return classes.has(name) },
      toggle(name, force) {
        if (force === true) { classes.add(name); el.className = [...classes].join(' '); return true }
        classes.delete(name)
        el.className = [...classes].join(' ')
        return false
      },
    },
    getBoundingClientRect() { return { left: 0, top: 0, width: 640, height: 900 } },
  }
  return el
}

function jsonResponse(body, status = 200) {
  return { ok: status >= 200 && status < 300, status, json: async () => body }
}

const STATIC_IDS = [
  'root', 'live2d-fatfish-stage', 'fatfish-status',
  'fatfish-error', 'fatfish-error-title', 'fatfish-error-message',
  'fatfish-error-hint', 'fatfish-retry',
]

/**
 * Boot the real `bootDesktop()` against a fake Tauri page.
 *
 * Timers are virtual (captured with their callback's function name) so the
 * 500 ms window poll and the 1 Hz HUD/poll tickers can be stepped by hand and
 * the test never leaks a real interval.
 */
function makeHarness({ call = null, reducedMotion = false } = {}) {
  const elements = new Map()
  const registry = elements
  const get = id => {
    if (!elements.has(id) && STATIC_IDS.includes(id)) elements.set(id, makeElement(id === 'root' ? 'div' : 'div'))
    return elements.get(id) || null
  }
  const stage = get('live2d-fatfish-stage')
  stage.dataset.status = 'ready'
  const docListeners = new Map()
  const doc = {
    documentElement: (() => {
      const el = makeElement('html')
      el.__registry = registry
      return el
    })(),
    hidden: false,
    readyState: 'complete',
    getElementById: id => get(id),
    createElement: tag => {
      const el = makeElement(tag)
      el.__registry = registry
      return el
    },
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, [])
      docListeners.get(type).push(fn)
    },
    removeEventListener() {},
    querySelector() { return null },
    querySelectorAll() { return [] },
  }
  const head = makeElement('head')
  head.__registry = registry
  doc.head = head
  const body = makeElement('body')
  body.__registry = registry
  doc.body = body

  const intervals = new Map()
  const timeouts = new Map()
  const fetchCalls = []
  const invokeCalls = []
  const pauseEvents = []
  const maskCalls = []
  const windowListeners = new Map()
  const tauriListeners = []
  let nextTimer = 1
  const state = { visible: true }
  let callPayload = call

  const win = {
    Live2DCubismCore: { Model: { prototype: {} } },
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    innerWidth: 640,
    innerHeight: 900,
    devicePixelRatio: 1,
    location: { hash: '', pathname: '/desktop/live2d/stage', search: '' },
    console: { info() {}, warn() {}, error() {}, log() {} },
    fetch: async (url, init = {}) => {
      const href = String(url)
      fetchCalls.push({ url: href, init })
      if (href === '/desktop/live2d/auth') return jsonResponse({ ok: true, bound: true })
      if (href === '/desktop/live2d/info') {
        return jsonResponse({
          protocol: 1,
          hostId: 'harness-host',
          label: '测试宿主',
          stageVersion: 2,
          perf: {},
        })
      }
      if (href === '/desktop/live2d/call') {
        return jsonResponse(callPayload == null
          ? { ok: true, call: { state: 'idle', since: null, durationMs: 0 }, serverTime: Date.now() }
          : callPayload)
      }
      return jsonResponse({ ok: true })
    },
    setInterval: (fn, ms) => {
      const id = nextTimer++
      intervals.set(id, { id, fn, ms })
      return id
    },
    clearInterval: id => { intervals.delete(id) },
    setTimeout: (fn, ms) => {
      const id = nextTimer++
      timeouts.set(id, { id, fn, ms })
      return id
    },
    clearTimeout: id => { timeouts.delete(id) },
    addEventListener(type, fn) {
      if (!windowListeners.has(type)) windowListeners.set(type, [])
      windowListeners.get(type).push(fn)
    },
    removeEventListener() {},
    dispatchEvent(event) {
      if (event && event.type === 'fatfish-stage-pause') pauseEvents.push(event)
      return true
    },
    CustomEvent: class CustomEvent {
      constructor(type, init = {}) {
        this.type = type
        this.detail = init.detail
      }
    },
    // Records every alpha-mask read so "resume forced one frame" is observable.
    __FATFISH_DEBUG__: {
      mask: force => {
        maskCalls.push({ force: force === true, at: Date.now() })
        return {
          width: 2,
          height: 2,
          alpha: new Uint8Array([0, 255, 128, 64]),
          bounds: { x: 0, y: 0, width: 10, height: 20 },
        }
      },
      region: () => null,
      hover: () => {},
    },
    MutationObserver: class { observe() {} disconnect() {} },
    matchMedia: () => ({ matches: reducedMotion === true }),
    history: { replaceState() {} },
  }
  win.React = {
    createElement: (type, props, ...children) => ({ type, props, children }),
    Fragment: 'Fragment',
  }
  win.ReactDOM = { createRoot: () => ({ render() {}, unmount() {} }) }
  win.__FATFISH_DESKTOP_EXPORTS__ = {
    Stage: function Stage() { return null },
    Stores: {
      activeSession: { set() {}, subscribe: () => () => {}, get: () => null },
      liveText: { set() {}, subscribe: () => () => {}, get: () => ({}) },
      toolActivity: { set() {}, subscribe: () => () => {}, get: () => null },
    },
  }
  win.__TAURI__ = {
    core: {
      invoke: async (command, args) => {
        invokeCalls.push({ command, args })
        if (command === 'report_ready') return { fpsTier: 'balanced' }
        if (command === 'get_stage_state') return { scale: 1, fpsTier: 'balanced', compact: false, panelOpen: false }
        if (command === 'window_state') return { visible: state.visible, compact: false, panelOpen: false }
        if (command === 'capture_screen') return null
        return {}
      },
    },
    event: {
      listen: async name => { tauriListeners.push(name); return () => {} },
    },
  }

  return {
    win,
    doc,
    head,
    body,
    state,
    fetchCalls,
    invokeCalls,
    pauseEvents,
    maskCalls,
    intervals,
    timeouts,
    docListeners,
    setVisible: visible => { state.visible = visible },
    setCallPayload: payload => { callPayload = payload },
    /** Run every captured interval whose period is `ms` once, awaiting async fns. */
    async flush(ms) {
      for (const entry of [...intervals.values()]) {
        if (entry.ms === ms) await entry.fn()
      }
    },
    intervalNamed(name) {
      return [...intervals.values()].filter(entry => entry.fn && entry.fn.name === name)
    },
    element: id => elements.get(id) || null,
  }
}

async function bootStage(options = {}) {
  const harness = makeHarness(options)
  const hadEventSource = Object.hasOwn(globalThis, 'EventSource')
  const previousEventSource = globalThis.EventSource
  if (options.eventSource !== false) globalThis.EventSource = FakeEventSource
  FakeEventSource.instances = []
  const { bootDesktop } = await import('../src/desktop-stage.js')
  const handle = await bootDesktop({ win: harness.win, doc: harness.doc })
  await new Promise(resolve => setImmediate(resolve))
  return {
    harness,
    handle,
    restore() {
      try { handle?.bus?.close?.() } catch {}
      if (hadEventSource) globalThis.EventSource = previousEventSource
      else delete globalThis.EventSource
    },
  }
}

function emitCall(harness, call) {
  const source = FakeEventSource.instances.at(-1)
  assert.ok(source, 'the page must have opened an SSE stream')
  source.emit('call', { call })
  return source
}

/* ------------------------------------------------------------------ */
/* HUD contract                                                        */
/* ------------------------------------------------------------------ */

test('the HUD is a 92×26 top-right capsule with the frozen tokens', async () => {
  const { harness, handle, restore } = await bootStage()
  try {
    assert.equal(handle.state, 'ready')
    const hud = harness.element(CALL_HUD_ID)
    assert.ok(hud, 'the HUD element must exist')
    assert.equal(hud.tagName, 'DIV')
    // No hang-up button: exactly the dot + the clock, nothing interactive.
    assert.equal(hud.children.length, 2)
    assert.equal(hud.children.some(child => child.tagName === 'BUTTON'), false)
    const dot = harness.element(CALL_HUD_DOT_ID)
    const clock = harness.element(CALL_HUD_CLOCK_ID)
    assert.equal(dot.tagName, 'SPAN')
    assert.equal(clock.tagName, 'SPAN')

    // Chrome contract.
    assert.equal(hud.getAttribute('role'), 'timer')
    assert.equal(hud.getAttribute('aria-live'), 'off')
    assert.equal(hud.getAttribute('data-fatfish-ui'), '1', 'never a passthrough hit target')
    const css = hud.style.cssText || ''
    for (const fragment of [
      'position:fixed', 'top:8px', 'right:10px',
      'width:92px', 'height:26px', 'border-radius:999px',
      'background:rgba(7,16,25,.78)',
      'border:1px solid rgba(255,255,255,.12)',
      'backdrop-filter:blur(8px)',
      'pointer-events:none',
      'font-size:13px', 'font-weight:600',
      'font-variant-numeric:tabular-nums',
      'color:#E9F2FF',
      'PingFang SC', 'Microsoft YaHei',
      `transition:opacity ${CALL_HUD_FADE_MS}ms`,
    ]) {
      assert.ok(css.includes(fragment), `HUD style must include ${fragment}: ${css}`)
    }
    assert.match(dot.style.cssText, /width:6px/)
    assert.match(dot.style.cssText, /height:6px/)
    assert.match(dot.style.cssText, /background:#FF5C7A/)
    // Breathing lives in the stylesheet so reduced-motion can switch it off.
    const style = harness.element(CALL_HUD_STYLE_ID)
    assert.ok(style, 'a <style> block must be injected')
    assert.match(style.textContent, /@keyframes fatfish-call-breathe/)
    assert.match(style.textContent, /1\.6s/)
    assert.match(style.textContent, /prefers-reduced-motion: reduce/)
    assert.match(style.textContent, /animation:none/)
    // Idle at boot: hidden, no clock text, no leftover label.
    assert.equal(hud.dataset.visible, 'false')
    assert.equal(clock.textContent, '')
    assert.equal(handle.callHud.visible, false)
  } finally {
    restore()
  }
})

test('SSE call frames drive the HUD: connecting → host-clock timer → fade out', async () => {
  const { harness, handle, restore } = await bootStage()
  try {
    const hud = harness.element(CALL_HUD_ID)
    const clock = harness.element(CALL_HUD_CLOCK_ID)

    // ringing → 接通中…, not 00:00.
    emitCall(harness, { state: 'ringing', since: null, durationMs: 0 })
    assert.equal(hud.dataset.visible, 'true')
    assert.equal(hud.dataset.phase, 'connecting')
    assert.equal(hud.dataset.state, 'ringing')
    assert.equal(clock.textContent, '接通中…')
    assert.equal(hud.style.opacity, '1')
    assert.equal(handle.callSource, 'bus')
    assert.equal(handle.callHud.visible, true)

    // active → the timer is the host `since` (Date.now() - since), mm:ss.
    const since = Date.now() - 65_400
    emitCall(harness, { state: 'active', since, durationMs: 65_400, callId: 'c-1' })
    assert.equal(hud.dataset.phase, 'active')
    assert.equal(hud.dataset.state, 'active')
    assert.equal(clock.textContent, '01:05')
    assert.equal(harness.doc.documentElement.dataset.fatfishCall, 'active')
    assert.equal(harness.doc.documentElement.dataset.fatfishCallSince, String(since))
    assert.equal(harness.doc.documentElement.dataset.fatfishCallSource, 'bus')

    // The 1 Hz HUD tick keeps reading the same host base (no local accumulation).
    const hudTicker = harness.intervalNamed('syncCallHud')
    assert.equal(hudTicker.length, 1, 'exactly one 1 Hz HUD ticker')
    await hudTicker[0].fn()
    assert.equal(clock.textContent, '01:05')
    assert.equal(harness.element(CALL_HUD_ID), hud, 'one HUD, never duplicated')

    // ended → hidden immediately (the 180 ms transition is CSS-only).
    emitCall(harness, { state: 'ended', since, durationMs: 70_000, endReason: 'hangup' })
    assert.equal(hud.dataset.visible, 'false')
    assert.equal(hud.dataset.phase, 'ended')
    assert.equal(hud.style.opacity, '0')
    assert.equal(clock.textContent, '')
    assert.equal(handle.callHud.visible, false)
    assert.equal(harness.doc.documentElement.dataset.fatfishCall, 'ended')
    assert.equal(harness.doc.documentElement.dataset.fatfishCallSince, '')

    // A reconnect mid-call restores the running timer from the hello snapshot.
    emitCall(harness, { state: 'idle', since: null, durationMs: 0 })
    const source = FakeEventSource.instances.at(-1)
    source.emit('hello', {
      hostId: 'harness-host',
      sessionId: 'harness-host',
      v: 1,
      state: { call: { state: 'active', since: Date.now() - 125_400, durationMs: 125_400 } },
    })
    assert.equal(hud.dataset.visible, 'true')
    assert.equal(clock.textContent, '02:05')
    assert.equal(handle.callSource, 'hello')
  } finally {
    restore()
  }
})

test('a call cannot be "hung up" from the desktop HUD (display only)', async () => {
  const { harness, restore } = await bootStage()
  try {
    emitCall(harness, { state: 'active', since: Date.now() - 5000 })
    const posted = harness.fetchCalls.filter(call => call.init && call.init.method === 'POST')
    assert.equal(
      posted.some(call => call.url === '/desktop/live2d/call'),
      false,
      'the page must never POST /call (no accidental hang-up)',
    )
    const hud = harness.element(CALL_HUD_ID)
    assert.match(hud.style.cssText, /pointer-events:none/)
    assert.equal(hud.children.some(child => child.tagName === 'BUTTON'), false)
    const invoked = harness.invokeCalls.map(call => call.command)
    assert.equal(invoked.includes('call'), false)
  } finally {
    restore()
  }
})

/* ------------------------------------------------------------------ */
/* 接通成体：桌面舞台 reveal                                            */
/* ------------------------------------------------------------------ */

test('shouldPlayCallReveal: 只有连接态落到接通的瞬间播一次', () => {
  for (const from of ['ringing', 'dialing', 'connecting', 'starting', 'pending', 'incoming', 'RINGING']) {
    assert.equal(shouldPlayCallReveal(from, 'active'), true, from)
  }
  for (const to of ['in-call', 'in_call', 'connected', 'ongoing', 'answered']) {
    assert.equal(shouldPlayCallReveal('ringing', to), true, to)
  }
  assert.equal(shouldPlayCallReveal(null, 'active'), false, '进页已在通话 → 不重播')
  assert.equal(shouldPlayCallReveal(undefined, 'active'), false)
  assert.equal(shouldPlayCallReveal('idle', 'active'), false)
  assert.equal(shouldPlayCallReveal('active', 'active'), false)
  assert.equal(shouldPlayCallReveal('ringing', 'ended'), false)
  assert.equal(shouldPlayCallReveal('ringing', 'active', { reducedMotion: true }), false)
})

test('接通瞬间给舞台挂 700ms 的 fatfish-call-reveal（CSS 注入 + 自动摘掉）', async () => {
  const { harness, handle, restore } = await bootStage()
  try {
    const stage = harness.element('live2d-fatfish-stage')
    assert.ok(stage)
    assert.equal(stage.classList.contains(CALL_REVEAL_CLASS), false)

    // 来电 / 连接中都不播：只有真正接通才算「从条纹里聚合成实体」。
    emitCall(harness, { state: 'ringing', since: null, durationMs: 0 })
    assert.equal(stage.classList.contains(CALL_REVEAL_CLASS), false)

    emitCall(harness, { state: 'active', since: Date.now() - 500, durationMs: 500 })
    assert.equal(stage.classList.contains(CALL_REVEAL_CLASS), true)
    assert.equal(handle.mirroredCallState, 'active')
    assert.equal(handle.callRevealFrom, 'ringing')
    assert.ok(handle.callRevealAt > 0)
    assert.equal(handle.snapshot().callRevealFrom, 'ringing')

    const style = harness.element(CALL_REVEAL_STYLE_ID)
    assert.ok(style, 'clip-path/filter CSS must be injected once')
    assert.match(style.textContent, /@keyframes fatfish-call-reveal/)
    assert.match(style.textContent, /clip-path:inset\(46% 0 46% 0\)/)
    assert.match(style.textContent, /filter:blur\(8px\) brightness\(1\.6\) saturate\(0\)/)
    assert.match(style.textContent, new RegExp(`${CALL_REVEAL_MS}ms`))
    assert.match(style.textContent, /prefers-reduced-motion: reduce/)
    assert.match(style.textContent, /animation:none/)
    assert.equal(harness.head.children.filter(child => child.id === CALL_REVEAL_STYLE_ID).length, 1)

    const revealTimers = [...harness.timeouts.values()].filter(entry => entry.ms === CALL_REVEAL_MS)
    assert.equal(revealTimers.length, 1, 'exactly one 700ms removal timer')
    revealTimers[0].fn()
    assert.equal(stage.classList.contains(CALL_REVEAL_CLASS), false, '700ms 后自动摘掉')

    // 同一通电话里后续 active 帧不重播。
    emitCall(harness, { state: 'active', since: Date.now() - 2000, durationMs: 2000 })
    assert.equal(stage.classList.contains(CALL_REVEAL_CLASS), false)
  } finally {
    restore()
  }
})

test('mid-call 重连（hello 快照 active）不重播成体动画', async () => {
  const { harness, restore } = await bootStage()
  try {
    emitCall(harness, { state: 'idle', since: null, durationMs: 0 })
    const source = FakeEventSource.instances.at(-1)
    source.emit('hello', {
      hostId: 'harness-host',
      sessionId: 'harness-host',
      v: 1,
      state: { call: { state: 'active', since: Date.now() - 3000, durationMs: 3000 } },
    })
    const stage = harness.element('live2d-fatfish-stage')
    assert.equal(stage.classList.contains(CALL_REVEAL_CLASS), false)
    assert.equal(harness.element(CALL_REVEAL_STYLE_ID), null, '不播就不注入动画 CSS')
  } finally {
    restore()
  }
})

test('prefers-reduced-motion: reduce 直接成体，不加 class、不注入动画', async () => {
  const { harness, restore } = await bootStage({ reducedMotion: true })
  try {
    emitCall(harness, { state: 'ringing', since: null, durationMs: 0 })
    emitCall(harness, { state: 'active', since: Date.now() - 200, durationMs: 200 })
    const stage = harness.element('live2d-fatfish-stage')
    assert.equal(stage.classList.contains(CALL_REVEAL_CLASS), false)
    assert.equal(harness.element(CALL_REVEAL_STYLE_ID), null)
  } finally {
    restore()
  }
})

/* ------------------------------------------------------------------ */
/* hidden = stopped                                                    */
/* ------------------------------------------------------------------ */

test('hiding the window stops the stage (fpsCap 0, loops cleared, pause event)', async () => {
  const { harness, handle, restore } = await bootStage()
  try {
    const html = harness.doc.documentElement
    assert.equal(handle.state, 'ready')
    assert.equal(handle.snapshot().fpsCap, 30, 'balanced tier while visible')
    assert.equal(html.dataset.fatfishFps, '30')
    assert.equal(html.dataset.fatfishStagePaused, 'false')
    assert.equal(handle.snapshot().timers.mask, true)
    assert.equal(handle.snapshot().timers.hover, true)
    assert.equal(handle.snapshot().timers.callHud, true)
    assert.equal(harness.pauseEvents.length, 0, 'boot must not dispatch a pause')

    // The shell reports "hidden" on the 500 ms poll.
    harness.setVisible(false)
    await harness.flush(500)

    const snapshot = handle.snapshot()
    assert.equal(snapshot.windowShown, false)
    assert.equal(snapshot.stagePaused, true)
    assert.equal(snapshot.pauseReason, 'window-hidden')
    // AC2 evidence: 0 fps — stopped, not throttled.
    assert.equal(snapshot.fpsCap, 0)
    assert.equal(html.dataset.fatfishFps, '0')
    assert.equal(html.dataset.fatfishStagePaused, 'true')
    // Every page-owned loop is gone (nothing schedules a next frame).
    assert.equal(snapshot.timers.mask, false, 'alpha-mask loop stopped')
    assert.equal(snapshot.timers.hover, false, 'hover sampler stopped')
    assert.equal(snapshot.timers.callHud, false, 'HUD ticker stopped')
    assert.equal(snapshot.timers.callPoll, false, 'fallback poll stopped')
    // `Stage` is told synchronously to cancel its rAF clock + ticker.
    assert.equal(harness.pauseEvents.length, 1)
    assert.equal(harness.pauseEvents[0].type, 'fatfish-stage-pause')
    assert.equal(harness.pauseEvents[0].detail.paused, true)
    assert.equal(harness.pauseEvents[0].detail.reason, 'window-hidden')
    // Polling for the window state itself is not a render loop: it stays.
    assert.equal(snapshot.timers.windowPause, true)

    // A repeated "still hidden" poll is a no-op (no event storm).
    await harness.flush(500)
    assert.equal(harness.pauseEvents.length, 1)

    // While paused, nothing reads pixels: the forced flag is not consumed.
    const masksWhilePaused = harness.maskCalls.length
    const countWhilePaused = handle.maskCount
    await harness.flush(250)
    assert.equal(harness.maskCalls.length, masksWhilePaused, 'no mask work while hidden')

    // Showing it returns to the current tier immediately and forces a mask.
    harness.setVisible(true)
    await harness.flush(500)
    const resumed = handle.snapshot()
    assert.equal(resumed.stagePaused, false)
    assert.equal(resumed.pauseReason, null)
    assert.equal(resumed.fpsCap, 30)
    assert.equal(html.dataset.fatfishFps, '30')
    assert.equal(resumed.timers.mask, true)
    assert.equal(resumed.timers.hover, true)
    assert.equal(resumed.timers.callHud, true)
    assert.equal(harness.pauseEvents.length, 2)
    assert.equal(harness.pauseEvents[1].detail.paused, false)
    assert.equal(harness.maskCalls.at(-1).force, true, 'resume pushes a forced alpha frame')
    assert.ok(resumed.maskCount > countWhilePaused, 'the forced frame reached update_mask')
  } finally {
    restore()
  }
})

test('a page that reports itself hidden pauses the same way (visibilitychange)', async () => {
  const { harness, handle, restore } = await bootStage()
  try {
    const listeners = harness.docListeners.get('visibilitychange') || []
    assert.ok(listeners.length >= 1, 'the page must listen to visibilitychange')
    harness.doc.hidden = true
    for (const fn of listeners) fn()
    assert.equal(handle.snapshot().stagePaused, true)
    assert.equal(handle.snapshot().pauseReason, 'page-hidden')
    assert.equal(handle.snapshot().fpsCap, 0)
    assert.equal(harness.doc.documentElement.dataset.fatfishFps, '0')
    assert.equal(harness.pauseEvents.at(-1).detail.paused, true)

    harness.doc.hidden = false
    for (const fn of listeners) fn()
    assert.equal(handle.snapshot().stagePaused, false)
    assert.equal(handle.snapshot().fpsCap, 30)
  } finally {
    restore()
  }
})

test('client.js really consumes the pause event (rAF + ticker off)', () => {
  // The other half of the chain lives in client.js (out of this work package's
  // write scope). Keep these checks token-level so a refactor of the handler
  // body does not fight the test, while a *removed* pause path still fails.
  assert.match(CLIENT_SRC, /fatfish-stage-pause/)
  assert.match(CLIENT_SRC, /setShellPaused\(/)
  assert.match(CLIENT_SRC, /setPaused\?\.\(/)
  // `shellPaused` tears the rAF clock effect down; its cleanup cancels the frame.
  assert.match(CLIENT_SRC, /shellPaused\) return undefined/)
  assert.match(CLIENT_SRC, /cancelAnimationFrame\(rafRef\.current\)/)
  // The renderer pause stops the single PIXI ticker (physics/mouth/lip-sync).
  const rendererSrc = readFileSync(fileURLToPath(new URL('../src/renderer.js', import.meta.url)), 'utf8')
  assert.match(rendererSrc, /setPaused\(paused\) \{/)
  assert.match(rendererSrc, /if \(paused\) app\.ticker\.stop\(\)/)
  assert.match(rendererSrc, /else app\.ticker\.start\(\)/)
})

/* ------------------------------------------------------------------ */
/* local 1 Hz fallback                                                 */
/* ------------------------------------------------------------------ */

test('without the SSE bus the HUD is fed by the 1 Hz /desktop/live2d/call poll', async () => {
  const { harness, handle, restore } = await bootStage({ eventSource: false })
  try {
    assert.equal(handle.busStatus, 'unsupported')
    const snapshot = handle.snapshot()
    assert.equal(snapshot.timers.callPoll, true, 'the fallback poll must run when SSE is down')
    assert.ok(
      harness.fetchCalls.some(call => call.url === '/desktop/live2d/call'),
      'the fallback uses the desktop call route (same host clock as session-status)',
    )

    // The host answers an active call; one poll tick renders it.
    harness.setCallPayload({
      ok: true,
      call: { state: 'active', since: Date.now() - 125_400, durationMs: 125_400 },
      missed: 0,
      serverTime: Date.now(),
    })
    const poll = harness.intervalNamed('pollCallState')
    assert.equal(poll.length, 1)
    await poll[0].fn()
    const hud = harness.element(CALL_HUD_ID)
    assert.equal(hud.dataset.visible, 'true')
    assert.equal(hud.dataset.phase, 'active')
    assert.equal(harness.element(CALL_HUD_CLOCK_ID).textContent, '02:05')
    assert.equal(handle.callSource, 'poll')
    assert.equal(handle.snapshot().callPollErrors, 0)

    // Hiding the window stops the poll too; showing it restarts it.
    harness.setVisible(false)
    await harness.flush(500)
    assert.equal(harness.element(CALL_HUD_ID).dataset.visible, 'true', 'last view kept while hidden')
    assert.equal(handle.snapshot().timers.callPoll, false)
    harness.setVisible(true)
    await harness.flush(500)
    assert.equal(handle.snapshot().timers.callPoll, true)
    assert.equal(handle.snapshot().stagePaused, false)

    // A busy poll must never be able to hang the timer up either.
    assert.equal(
      harness.fetchCalls.some(call => call.url === '/desktop/live2d/call' && call.init?.method === 'POST'),
      false,
    )
  } finally {
    restore()
  }
})

test('the fallback poll stops after 3 failures instead of hammering a dead host', async () => {
  const { harness, handle, restore } = await bootStage({ eventSource: false })
  try {
    const failing = makeHarnessFailFetch(harness)
    const poll = harness.intervalNamed('pollCallState')
    assert.equal(poll.length, 1)
    for (let i = 0; i < 3; i += 1) await poll[0].fn()
    assert.equal(handle.snapshot().timers.callPoll, false, 'no infinite hammering of a dead host')
    assert.equal(handle.snapshot().callPollErrors, 3)
    failing.restore()
    // No HUD data was fabricated while the poll was failing.
    assert.equal(handle.callHud.visible, false)
  } finally {
    restore()
  }
})

/** Point the harness fetch at a failing `/desktop/live2d/call` for one test. */
function makeHarnessFailFetch(harness) {
  const original = harness.win.fetch
  harness.win.fetch = async (url, init) => {
    if (String(url) === '/desktop/live2d/call') return { ok: false, status: 503, json: async () => ({}) }
    return original(url, init)
  }
  return { restore() { harness.win.fetch = original } }
}
