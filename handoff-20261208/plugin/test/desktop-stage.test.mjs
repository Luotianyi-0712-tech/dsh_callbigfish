/**
 * W2 · desktop page pure helpers (no DOM, no React).
 *
 * `src/desktop-stage.js` is the React entry, but its asset rewrite / scale /
 * mask-payload math is pure and import-safe in Node, so the desktop contract is
 * tested without a browser:
 *   - `/api/live2d-fatfish?op=…` → `/desktop/live2d/…` (fetch + XHR, migrated
 *     from the deleted `stage-page.js:44-81`);
 *   - fixed 640×800 × scale window sizing, 0.6–1.8 clamp and ±0.1 wheel step;
 *   - H2: the effective cap is derived from the work-area height, so a 1080p@150%
 *     laptop and this 2560x1600@150% screen both keep the head on screen;
 *   - `update_mask` payload shape `{width,height,alpha,bounds:{x,y,w,h},scaleFactor}`.
 *
 * Run: node test/desktop-stage.test.mjs
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import {
  DESKTOP_BASE_HEIGHT,
  DESKTOP_BASE_WIDTH,
  DESKTOP_PROTOCOL,
  bytesToBase64,
  createRefitBudget,
  clampDesktopScale,
  desktopMaxScale,
  desktopFitSize,
  readWorkHeightCss,
  CAPTURE_VISIBLE_NOTICE,
  captureNotice,
  detectSurfacePlatform,
  noteCapturePolicy,
  dispatchSyntheticPointerMove,
  loadCubismCore,
  nextDesktopLiveState,
  maskPayloadFrom,
  nextDesktopScale,
  patchAssetNetwork,
  rewriteAssetUrl,
} from '../src/desktop-stage.js'
import { CALL_POLL_MAX_FAILURES, CALL_POLL_MS, CALL_STATUS_URL } from '../src/desktop/pure/constants.js'
import { createBusClient } from '../src/bus-client.js'

test('call HUD fallback poll constants are defined (regression: deleted definitions)', () => {
  // 33205f0 deleted these three constants but left three references in the call
  // boot path; the online `mount()` then threw ReferenceError before the stage
  // could report ready. They live in the pure constants module now, and this
  // test is the guard against another silent deletion.
  assert.equal(CALL_STATUS_URL, '/desktop/live2d/call')
  assert.equal(CALL_POLL_MS, 1000)
  assert.equal(CALL_POLL_MAX_FAILURES, 3)
})

/* ------------------------------------------------------------------ */
/* asset rewrite (stage-page.js parity)                                */
/* ------------------------------------------------------------------ */

test('rewriteAssetUrl maps the renderer core/model3/file URLs onto the desktop prefix', () => {
  assert.equal(DESKTOP_PROTOCOL, 1)
  assert.equal(rewriteAssetUrl('/api/live2d-fatfish?op=core'), '/desktop/live2d/core')
  // H30: the page asks for the stable ASCII name; the host resolves the file
  // that exists (ASCII first, then the shipped 大肥鱼.model3.json).
  assert.equal(
    rewriteAssetUrl('/api/live2d-fatfish?op=model3'),
    '/desktop/live2d/model/fatfish.model3.json',
  )
  // No `op` means model3 (the renderer's `MODEL_URL` is exactly this).
  assert.equal(
    rewriteAssetUrl('/api/live2d-fatfish'),
    '/desktop/live2d/model/fatfish.model3.json',
  )
  // op=file keeps sub-directories but encodes each segment.
  assert.equal(
    rewriteAssetUrl('/api/live2d-fatfish?op=file&name=Animation/IDLE.motion3.json'),
    '/desktop/live2d/model/Animation/IDLE.motion3.json',
  )
  assert.equal(
    rewriteAssetUrl('/api/live2d-fatfish?op=file&name=textures-2048/texture 00.png'),
    '/desktop/live2d/model/textures-2048/texture%2000.png',
  )
  // Unknown ops and non-API URLs are untouched (planner/memory stay on /api).
  assert.equal(rewriteAssetUrl('/api/live2d-fatfish?op=plan'), '/api/live2d-fatfish?op=plan')
  assert.equal(rewriteAssetUrl('/api/live2d-fatfish?op=voice'), '/api/live2d-fatfish?op=voice')
  assert.equal(rewriteAssetUrl('/desktop/live2d/model/x.png'), '/desktop/live2d/model/x.png')
  assert.equal(rewriteAssetUrl('https://example.invalid/a.png'), 'https://example.invalid/a.png')
  assert.equal(rewriteAssetUrl(null), null)
})

test('patchAssetNetwork rewrites fetch and XHR once (idempotent)', async () => {
  const fetchCalls = []
  const baseFetch = function baseFetch(input, init) {
    fetchCalls.push({ input: typeof input === 'string' ? input : input && input.url, init })
    return Promise.resolve({ ok: true })
  }
  class FakeXHR {
    constructor() { this.opened = null }
    open(method, url, ...rest) {
      this.method = method
      this.opened = url
      this.rest = rest
    }
  }
  const win = { fetch: baseFetch, XMLHttpRequest: FakeXHR }
  patchAssetNetwork(win)
  patchAssetNetwork(win) // second call must not wrap again

  await win.fetch('/api/live2d-fatfish?op=core')
  assert.equal(fetchCalls.at(-1).input, '/desktop/live2d/core')
  await win.fetch({ url: '/api/live2d-fatfish?op=model3' })
  assert.equal(fetchCalls.at(-1).input, '/desktop/live2d/model/fatfish.model3.json')
  await win.fetch('/some/other/url')
  assert.equal(fetchCalls.at(-1).input, '/some/other/url')

  const xhr = new win.XMLHttpRequest()
  xhr.open('GET', '/api/live2d-fatfish?op=file&name=大肥鱼.moc3')
  assert.equal(xhr.opened, '/desktop/live2d/model/%E5%A4%A7%E8%82%A5%E9%B1%BC.moc3')

  assert.equal(win.__FATFISH_FETCH_PATCHED__, true)
  assert.equal(win.XMLHttpRequest.prototype.__fatfishPatched, true)
})

/* ------------------------------------------------------------------ */
/* scale → fixed window size                                           */
/* ------------------------------------------------------------------ */

test('window size is fixed 640×800 × scale, never derived from model bounds', () => {
  // H1: one base box for page / shell bootstrap / tauri.conf (was 640x900 /
  // 640x800 / 720x900).
  assert.equal(DESKTOP_BASE_WIDTH, 640)
  assert.equal(DESKTOP_BASE_HEIGHT, 800)
  assert.deepEqual(desktopFitSize(1), { width: 640, height: 800 })
  assert.deepEqual(desktopFitSize(0.6), { width: 384, height: 480 })
  assert.deepEqual(desktopFitSize(1.8), { width: 1152, height: 1440 })
  assert.deepEqual(desktopFitSize(1.25), { width: 800, height: 1000 })
  // Out-of-range values clamp to the frozen 0.6–1.8 window band.
  assert.deepEqual(desktopFitSize(0.2), { width: 384, height: 480 })
  assert.deepEqual(desktopFitSize(5), { width: 1152, height: 1440 })
  assert.deepEqual(desktopFitSize('nope'), { width: 640, height: 800 })
})

test('H2: the scale cap is derived from the work-area height', () => {
  // The single table both sides pin (`core/src/state.rs` has the same rows).
  const cases = [
    [693, 0.85],   // 1920x1080 @150% -> 680 CSS tall, fits 693
    [1019, 1.25],  // 2560x1600 @150% (this machine) -> 1000, fits 1019
    [748, 0.9],    // 2560x1600 @200% -> 720, fits 748
    [1392, 1.7],   // 3840x2160 @150% -> 1360, fits 1392
    [728, 0.9],    // 1366x768 @100% -> 720, fits 728
    [1040, 1.3],   // 1920x1080 @100% -> 1040, exactly fits
  ]
  for (const [work, expected] of cases) {
    assert.equal(desktopMaxScale(work), expected, `work ${work}`)
    const size = desktopFitSize(expected, desktopMaxScale(work))
    assert.ok(size.height <= work + 0.5, `window ${size.height} taller than work ${work}`)
  }
  // Unknown/degenerate input keeps the hard cap; tiny screens the floor.
  assert.equal(desktopMaxScale(0), 1.8)
  assert.equal(desktopMaxScale(NaN), 1.8)
  assert.equal(desktopMaxScale(300), 0.6)
  // A persisted 1.8 on a short screen is folded before the first fit.
  assert.equal(clampDesktopScale(1.8, desktopMaxScale(693)), 0.85)
  assert.equal(clampDesktopScale(1.8, desktopMaxScale(1019)), 1.25)
  assert.equal(clampDesktopScale(0.7, desktopMaxScale(1019)), 0.7)
})

test('H2/H7: the work height prefers the shell, then screen.availHeight', () => {
  const win = { screen: { availHeight: 693 } }
  assert.equal(readWorkHeightCss(win), 693)
  // The shell's physical work area wins (and is converted to CSS px).
  assert.equal(readWorkHeightCss(win, { workArea: { height: 1528 }, scaleFactor: 1.5 }), 1528 / 1.5)
  // Degenerate shell state falls back to the WebView screen, then to 0.
  assert.equal(readWorkHeightCss(win, { workArea: { height: 0 }, scaleFactor: 1.5 }), 693)
  assert.equal(readWorkHeightCss({}, null), 0)
  assert.equal(readWorkHeightCss(null, null), 0)
})

test('wheel scale steps ±0.1 and clamps at both ends', () => {
  assert.equal(clampDesktopScale(1), 1)
  assert.equal(clampDesktopScale(0.2), 0.6)
  assert.equal(clampDesktopScale(9), 1.8)
  assert.equal(clampDesktopScale(undefined), 1)
  assert.equal(nextDesktopScale(1, -1), 1.1)
  assert.equal(nextDesktopScale(1, 1), 0.9)
  assert.equal(nextDesktopScale(0.6, 1), 0.6)
  assert.equal(nextDesktopScale(1.8, -1), 1.8)
  assert.equal(nextDesktopScale(0.65, -1), 0.75) // preserves a non-grid persisted scale
  assert.equal(nextDesktopScale(1.25, -1), 1.35)
  assert.equal(nextDesktopScale(1.25, 1), 1.15)
  // H2: the wheel obeys the per-screen cap, not only the hard 1.8.
  assert.equal(nextDesktopScale(0.85, -1, 0.85), 0.85)
  assert.equal(nextDesktopScale(0.8, -1, 0.85), 0.85)
  assert.equal(clampDesktopScale(1.5, 0.85), 0.85)
})

/* ------------------------------------------------------------------ */
/* H22: platform capture policy                                        */
/* ------------------------------------------------------------------ */

test('H22: the recording notice appears off Windows only', () => {
  const ua = value => ({ navigator: { userAgent: value } })
  assert.equal(detectSurfacePlatform(ua('Mozilla/5.0 (Windows NT 10.0; Win64; x64)')), 'windows')
  assert.equal(detectSurfacePlatform(ua('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)')), 'macos')
  assert.equal(detectSurfacePlatform(ua('Mozilla/5.0 (X11; Linux x86_64)')), 'linux')
  assert.equal(detectSurfacePlatform({}), 'unknown')
  // `WDA_EXCLUDEFROMCAPTURE` is Windows-only, so only there is nothing to say.
  assert.equal(captureNotice('windows'), null)
  assert.equal(captureNotice('unknown'), null)
  assert.equal(captureNotice('macos'), CAPTURE_VISIBLE_NOTICE)
  assert.equal(captureNotice('linux'), CAPTURE_VISIBLE_NOTICE)
  assert.match(CAPTURE_VISIBLE_NOTICE, /录屏/)
  // The pill is appended once and is pointer-events:none (never blocks a tap).
  const appended = []
  const body = { appendChild: node => { appended.push(node); return node } }
  const doc = {
    documentElement: { dataset: {} },
    body,
    createElement: () => ({ id: '', style: { cssText: '' }, setAttribute() {}, textContent: '' }),
    getElementById: id => appended.find(node => node.id === id) || null,
  }
  const pill = noteCapturePolicy(ua('Mozilla/5.0 (X11; Linux x86_64)'), doc)
  assert.equal(pill.textContent, CAPTURE_VISIBLE_NOTICE)
  assert.equal(doc.documentElement.dataset.fatfishCapturePolicy, 'linux')
  assert.match(pill.style.cssText, /pointer-events:none/)
  assert.equal(noteCapturePolicy(ua('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)'), doc), null, 'only once')
  // Windows adds nothing at all.
  const winDoc = { documentElement: { dataset: {} }, body: { appendChild: () => {} }, createElement: () => ({}), getElementById: () => null }
  assert.equal(noteCapturePolicy(ua('Mozilla/5.0 (Windows NT 10.0)'), winDoc), null)
  assert.equal(winDoc.documentElement.dataset.fatfishCapturePolicy, 'windows')
})

/* ------------------------------------------------------------------ */
/* mask payload                                                        */
/* ------------------------------------------------------------------ */

test('maskPayloadFrom emits the WBS §2.2 update_mask shape', () => {
  const alpha = new Uint8Array([0, 255, 128, 64])
  const payload = maskPayloadFrom({
    width: 2,
    height: 2,
    alpha,
    bounds: { x: 1.5, y: 2, width: 10, height: 20 },
  }, 1.25)
  assert.deepEqual(payload, {
    width: 2,
    height: 2,
    alpha: Buffer.from(alpha).toString('base64'),
    bounds: { x: 1.5, y: 2, w: 10, h: 20 },
    scaleFactor: 1.25,
  })
  // width/height are the mask's own pixels, bounds are CSS viewport rect.
  assert.equal(payload.bounds.w, 10)
  assert.equal(payload.bounds.h, 20)
  assert.equal(maskPayloadFrom(null), null)
  assert.equal(maskPayloadFrom({ width: 2, height: 2, alpha: new Uint8Array(3) }), null)
  assert.equal(maskPayloadFrom({ width: 0, height: 0, alpha: new Uint8Array(0) }), null)
})

test('bytesToBase64 matches Buffer for every tail length', () => {
  for (let length = 0; length <= 7; length += 1) {
    const bytes = new Uint8Array(length)
    for (let i = 0; i < length; i += 1) bytes[i] = (i * 37 + 11) & 0xff
    assert.equal(bytesToBase64(bytes), Buffer.from(bytes).toString('base64'), `length ${length}`)
  }
})

/* ------------------------------------------------------------------ */
/* Cubism Core dynamic load (AC14)                                     */
/* ------------------------------------------------------------------ */

function coreFixture() {
  const win = { Live2DCubismCore: null }
  win.setTimeout = (fn, ms) => setTimeout(fn, ms)
  win.clearTimeout = id => clearTimeout(id)
  const appended = []
  const doc = {
    createElement: tag => ({ tagName: String(tag).toUpperCase(), dataset: {}, src: '', async: false }),
    head: {
      appendChild: element => {
        appended.push(element)
      },
    },
  }
  return { win, doc, appended }
}

test('loadCubismCore injects the host route only when called (no static page src)', async () => {
  const { win, doc, appended } = coreFixture()
  const pending = loadCubismCore({ win, doc })
  assert.equal(appended.length, 1)
  assert.equal(appended[0].tagName, 'SCRIPT')
  assert.equal(appended[0].src, '/desktop/live2d/core')
  assert.equal(appended[0].dataset.fatfishCore, '1')
  win.Live2DCubismCore = {}
  appended[0].onload()
  assert.equal(await pending, true)
})

test('loadCubismCore reports false on a 401/network error and on a bad 200', async () => {
  const failing = coreFixture()
  const pending = loadCubismCore({ win: failing.win, doc: failing.doc })
  failing.appended[0].onerror()
  assert.equal(await pending, false)

  // onload without the global (e.g. an auth/HTML error page returned 200) is
  // still a failure, not a half-initialized stage.
  const bad = coreFixture()
  const pendingBad = loadCubismCore({ win: bad.win, doc: bad.doc })
  bad.appended[0].onload()
  assert.equal(await pendingBad, false)
})

test('loadCubismCore times out and is a no-op when already loaded', async () => {
  const win = { Live2DCubismCore: {}, setTimeout: () => 1, clearTimeout: () => {} }
  assert.equal(await loadCubismCore({ win, doc: {} }), true)

  const slow = { setTimeout: fn => { fn(); return 1 }, clearTimeout: () => {} }
  const doc = { createElement: () => ({ dataset: {} }), head: { appendChild: () => {} } }
  assert.equal(await loadCubismCore({ win: slow, doc, timeoutMs: 1 }), false)
})

/* ------------------------------------------------------------------ */
/* refit budget: cross-screen/DPI refits without a feedback loop       */
/* ------------------------------------------------------------------ */

test('createRefitBudget allows 3 refits per 5s, then re-arms after the window', () => {
  let clock = 0
  const budget = createRefitBudget({ now: () => clock })
  for (let i = 0; i < 3; i += 1) {
    assert.equal(budget.allow(), true, `refit ${i + 1} should be allowed`)
    budget.note()
    clock += 100 // real refits are spaced by the 300 ms debounce
  }
  assert.equal(budget.allow(), false)
  assert.deepEqual(budget.snapshot(), { fits: 3, max: 3, windowMs: 5000 })

  // Still inside the sliding window: stay closed.
  clock = 4900
  assert.equal(budget.allow(), false)
  // The first fit (at 0 ms) ages out at 5000 ms → one slot is free again (a
  // later monitor/DPI change can refit; not a permanent one-shot).
  clock = 5000
  assert.equal(budget.allow(), true)
  budget.note()
  assert.equal(budget.snapshot().fits, 3)

  budget.reset()
  assert.equal(budget.snapshot().fits, 0)
  assert.equal(budget.allow(), true)
})

test('createRefitBudget honours custom window/max and does not count allowed()', () => {
  let clock = 100
  const budget = createRefitBudget({ windowMs: 1000, max: 1, now: () => clock })
  assert.equal(budget.allow(), true)
  assert.equal(budget.snapshot().fits, 0) // allow() only queries; note() records
  budget.note()
  assert.equal(budget.allow(), false)
  clock += 1000
  assert.equal(budget.allow(), true)
})

/* ------------------------------------------------------------------ */
/* passthrough cursor: synthetic pointermove targets the window        */
/* ------------------------------------------------------------------ */

function pointerMoveFixture({ topmost = null } = {}) {
  const received = []
  class FakePointerEvent {
    constructor(type, init) {
      this.type = type
      this.init = init
      this.target = null
      this.clientX = init.clientX
      this.clientY = init.clientY
      this.isTrusted = false
    }
  }
  const win = {
    PointerEvent: FakePointerEvent,
    dispatchEvent(event) {
      event.target = this
      received.push(event)
      return true
    },
  }
  const doc = {
    elementFromPoint: () => topmost,
  }
  return { win, doc, received }
}

test('dispatchSyntheticPointerMove dispatches on window, not on the hit element', () => {
  const { win, doc, received } = pointerMoveFixture({ topmost: { closest: () => null } })
  const event = dispatchSyntheticPointerMove({ win, doc, x: 280, y: 300 })
  assert.ok(event, 'event must be created')
  assert.equal(received.length, 1)
  assert.equal(received[0].target, win) // Window target reaches capture + bubble
  assert.equal(event.type, 'pointermove')
  assert.equal(event.init.bubbles, true)
  assert.equal(event.init.clientX, 280)
  assert.equal(event.init.clientY, 300)
  assert.equal(event.init.isTrusted, undefined) // synthetic, never trusted
})

test('dispatchSyntheticPointerMove skips UI chrome, bad inputs and missing globals', () => {
  const ui = pointerMoveFixture({ topmost: { closest: () => ({}) } })
  assert.equal(dispatchSyntheticPointerMove({ win: ui.win, doc: ui.doc, x: 1, y: 2 }), null)
  assert.equal(ui.received.length, 0)

  const plain = pointerMoveFixture()
  assert.equal(dispatchSyntheticPointerMove({ win: plain.win, doc: plain.doc, x: Number.NaN, y: 2 }), null)
  assert.equal(dispatchSyntheticPointerMove({ win: plain.win, doc: plain.doc, x: 1, y: undefined }), null)
  assert.equal(dispatchSyntheticPointerMove({ win: null, doc: plain.doc, x: 1, y: 2 }), null)

  const noCtor = { dispatchEvent: () => true }
  assert.equal(dispatchSyntheticPointerMove({ win: noCtor, doc: plain.doc, x: 1, y: 2 }), null)
})

/* ------------------------------------------------------------------ */
/* AC5: host SSE speech → bus-client text → desktop live state         */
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
    for (const fn of this.listeners.get(type) || []) {
      fn({ type, data: JSON.stringify(payload) })
    }
  }
  open() { this.onopen?.() }
  close() { this.closed = true }
}

test('AC5: SSE speech deltas accumulate into the desktop live state', () => {
  FakeEventSource.instances = []
  const bus = createBusClient({ EventSource: FakeEventSource, retryDelays: [10] })
  let live = nextDesktopLiveState(null, { sessionId: 'session-1' })
  let planSource = null
  const renders = []
  bus.on('plan', data => {
    if (typeof data?.planSource === 'string') planSource = data.planSource
  })
  bus.onText(({ text, done, plan }) => {
    const hostPlan = plan && typeof plan === 'object' ? plan : null
    live = nextDesktopLiveState(live, {
      text,
      done,
      lastType: 'speech',
      plan: hostPlan,
      planSource: hostPlan ? (planSource || 'host') : null,
    })
    renders.push({ text: live.text, done: live.done, seq: live.seq })
  })
  bus.connect()
  const source = FakeEventSource.instances.at(-1)
  source.open()

  source.emit('speech', { phase: 'start', id: 'sp-1', text: '', done: false })
  source.emit('speech', { phase: 'delta', id: 'sp-1', text: '主人', done: false })
  source.emit('speech', { phase: 'delta', id: 'sp-1', text: '，回来啦', done: false })
  assert.equal(live.text, '主人，回来啦')
  assert.equal(live.done, false)
  assert.equal(renders.length, 3)
  assert.deepEqual(renders.map(entry => entry.text), ['', '主人', '主人，回来啦'])
  assert.deepEqual(renders.map(entry => entry.done), [false, false, false])

  // settle carries the authoritative full line and closes the reveal.
  source.emit('speech', { phase: 'settle', id: 'sp-1', text: '主人，回来啦。', done: true })
  assert.equal(live.text, '主人，回来啦。')
  assert.equal(live.done, true)
  assert.equal(live.seq, 4) // one bump per live update
  assert.equal(bus.snapshot().done, true)

  // AC7: the host's plan frame (same order stage-director emits it: settle
  // text first, then plan) reaches the desktop live state, so client.js can
  // skip its own /api planner fetch and use the host beats.
  const HOST_PLAN = { cps: 12, beats: [{ at: 0, cue: { emotion: 'happy' } }] }
  source.emit('plan', { id: 'sp-1', text: '主人，回来啦。', plan: HOST_PLAN, planSource: 'llm' })
  assert.deepEqual(live.plan, HOST_PLAN)
  assert.equal(live.planSource, 'llm')
  assert.equal(live.done, true)

  // A new turn clears the previous plan (desktop-stage does this on turn.start).
  const nextTurn = nextDesktopLiveState(live, { text: '', done: false, plan: null, planSource: null, lastType: 'turn/start' })
  assert.equal(nextTurn.plan, null)
  assert.equal(nextTurn.planSource, null)
  // Omitting `plan` keeps the previous plan (delta frames never clear it).
  assert.deepEqual(nextDesktopLiveState(live, { text: 'x', done: false }).plan, HOST_PLAN)
  bus.close()
})

test('M1 §6: a companion/test line stays flagged in the desktop live state', () => {
  const base = nextDesktopLiveState(null, { sessionId: 'session-1' })
  assert.equal(base.companion, false)
  assert.equal(base.source, null)

  const testLine = nextDesktopLiveState(base, {
    text: '主人，本鱼在呢。',
    done: true,
    lastType: 'speech',
    companion: true,
    source: 'test',
  })
  assert.equal(testLine.companion, true)
  assert.equal(testLine.source, 'test')
  assert.equal(testLine.done, true)

  // A normal reply clears the flag: only an explicit `companion:true` keeps it,
  // so a companion line can never leak into the next turn.
  const normal = nextDesktopLiveState(testLine, { text: '正常回复', done: false, lastType: 'speech' })
  assert.equal(normal.companion, false)
  assert.equal(normal.source, null)
  const reset = nextDesktopLiveState(normal, { text: '', done: false, companion: false, source: null, lastType: 'turn/start' })
  assert.equal(reset.companion, false)
  assert.equal(reset.source, null)

  // A Web-shape live record (the synthetic companion turn) is recognised too.
  assert.equal(nextDesktopLiveState(null, { text: 'x', companion: true }).companion, true)
})

