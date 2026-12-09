/**
 * R10 M6 · offline stage ("standby but alive").
 *
 * Drives `bootDesktop` with a fake Tauri page (no network) and proves the frozen
 * offline contract:
 *   - `window.__FATFISH_OFFLINE__` enters offline mode;
 *   - no `/api/*` or `/desktop/*` request is ever made (fetch is a tripwire);
 *   - fake info + `dataset.fatfishDesktop='offline'` / `fatfishOffline='1'`;
 *   - `report_ready` + `fit_window` still run, and the offline pill's 重试 calls
 *     the local `retry_conn` command;
 *   - bundled model/core URLs are handed to the Stage;
 *   - a missing core shows「离线模型缺失」instead of a white page.
 *
 * Run: node --test test/desktop-offline.test.mjs
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  OFFLINE_INFO,
  bootDesktop,
  desktopFitSize,
  resolveOfflineConfig,
  rewriteAssetUrl,
} from '../src/desktop-stage.js'

import { readSourceTree } from './_source-tree.mjs'

// src/desktop-stage.js keeps the boot sequence; the helpers move to
// src/desktop/**. Existence assertions read the tree, the offline-before-auth
// ordering assertion reads the entry file (order must stay in the entry).
const STAGE_ENTRY = readSourceTree(['src/desktop-stage.js']).text
const STAGE_TREE = readSourceTree(['src/desktop-stage.js', 'src/desktop']).text

function makeElement(id = '') {
  const listeners = new Map()
  return {
    id,
    dataset: {},
    style: { cssText: '' },
    textContent: '',
    hidden: false,
    children: [],
    appendChild(child) { this.children.push(child) },
    addEventListener(type, fn) { listeners.set(type, fn) },
    removeEventListener() {},
    setAttribute() {},
    remove() {},
    click() { listeners.get('click')?.({ preventDefault() {} }) },
    getBoundingClientRect() { return { width: 640, height: 900, left: 0, top: 0 } },
    querySelector() { return null },
    classList: { add() {}, remove() {} },
  }
}

function makeHarness({ core = true, modelReady = true } = {}) {
  const elements = new Map()
  // Only the page's own static ids are auto-created; unknown ids stay absent so
  // `body.appendChild` registration is observable (the offline pill).
  const STATIC_IDS = new Set([
    'root', 'live2d-fatfish-stage', 'fatfish-status',
    'fatfish-error', 'fatfish-error-title', 'fatfish-error-message',
    'fatfish-error-hint', 'fatfish-retry',
  ])
  const get = id => {
    if (!elements.has(id) && STATIC_IDS.has(id)) elements.set(id, makeElement(id))
    return elements.get(id) || null
  }
  const stageNode = get('live2d-fatfish-stage')
  if (modelReady) stageNode.dataset.status = 'ready'
  const head = makeElement('head')
  const body = makeElement('body')
  body.appendChild = child => {
    body.children.push(child)
    if (child && typeof child.id === 'string' && child.id) elements.set(child.id, child)
  }
  const fetchCalls = []
  const invokeCalls = []
  const listeners = []

  const doc = {
    documentElement: makeElement('html'),
    head,
    body,
    hidden: false,
    readyState: 'complete',
    getElementById(id) { return get(id) },
    createElement(tag) {
      const el = makeElement(tag)
      // `loadCubismCore` relies on script.onload/onerror after appendChild.
      if (tag === 'script') {
        el.__isScript = true
      }
      return el
    },
    addEventListener() {},
    removeEventListener() {},
    querySelector() { return null },
    querySelectorAll() { return [] },
  }
  head.appendChild = child => {
    head.children.push(child)
    // A ready core resolves; the missing-core case rejects on the next tick.
    Promise.resolve().then(() => {
      if (core) {
        harness.win.Live2DCubismCore = { Model: { prototype: {} } }
        child.onload?.()
      } else {
        child.onerror?.()
      }
    })
  }

  const win = {
    __FATFISH_OFFLINE__: { assetBase: '/offline', label: '离线' },
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    fetch: async url => {
      fetchCalls.push(String(url))
      throw new Error(`offline page must not fetch: ${url}`)
    },
    setTimeout: () => 0,
    clearTimeout() {},
    setInterval: () => 0,
    clearInterval() {},
    addEventListener() {},
    removeEventListener() {},
    MutationObserver: class { observe() {} disconnect() {} },
    matchMedia: () => ({ matches: false }),
    console: { info() {}, warn() {}, error() {}, log() {} },
  }
  win.React = {
    createElement: (type, props, ...children) => ({ type, props, children }),
    Fragment: 'Fragment',
  }
  win.ReactDOM = { createRoot: () => ({ render() {}, unmount() {} }) }
  // The desktop banner normally supplies these; the fake Stage keeps the test
  // from loading the real bundle while still exercising the boot wiring.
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
        if (command === 'get_stage_state') return { scale: 1.1, fpsTier: 'balanced', compact: false, panelOpen: false }
        if (command === 'window_state') return { visible: true, panelOpen: false, compact: false }
        return {}
      },
    },
    event: {
      listen: async name => { listeners.push(name); return () => {} },
    },
  }
  const harness = { win, doc, fetchCalls, invokeCalls, listeners, elements: get }
  return harness
}

test('resolveOfflineConfig detects the flag and builds bundled URLs', () => {
  assert.equal(resolveOfflineConfig({}).enabled, false)
  assert.equal(resolveOfflineConfig({ __FATFISH_OFFLINE__: 'yes' }).enabled, false)
  const config = resolveOfflineConfig({ __FATFISH_OFFLINE__: { assetBase: '/offline/', label: '离线' } })
  assert.equal(config.enabled, true)
  assert.equal(config.assetBase, '/offline')
  assert.equal(config.label, '离线')
  // H30: ASCII canonical URL; the host/offline bundle resolves the real file.
  assert.equal(config.modelUrl, '/offline/model/fatfish.model3.json')
  assert.equal(config.coreUrl, '/offline/core/live2dcubismcore.min.js')
  // Defaults when the injected object is sparse.
  const bare = resolveOfflineConfig({ __FATFISH_OFFLINE__: {} })
  assert.equal(bare.assetBase, '/offline')
  assert.equal(bare.label, '离线')
  assert.equal(OFFLINE_INFO.hostId, 'offline')
  assert.equal(OFFLINE_INFO.protocol, 1)
  assert.equal(OFFLINE_INFO.stageVersion, 2)
})

test('rewriteAssetUrl maps host asset routes onto the bundled base', () => {
  assert.equal(rewriteAssetUrl('/api/live2d-fatfish?op=model3', '/offline'), '/offline/model/fatfish.model3.json')
  assert.equal(rewriteAssetUrl('/api/live2d-fatfish?op=core', '/offline'), '/offline/core/live2dcubismcore.min.js')
  assert.equal(rewriteAssetUrl('/api/live2d-fatfish?op=file&name=textures/a.png', '/offline'), '/offline/model/textures/a.png')
  assert.equal(rewriteAssetUrl('/api/live2d-fatfish?op=model3'), '/desktop/live2d/model/fatfish.model3.json')
  assert.equal(rewriteAssetUrl('https://example.invalid/x', '/offline'), 'https://example.invalid/x')
})

test('offline boot makes zero host requests and reports the offline state', async () => {
  const harness = makeHarness()
  const handle = await bootDesktop({ win: harness.win, doc: harness.doc })
  try {
    assert.equal(handle.offline, true)
    assert.equal(handle.info.hostId, 'offline')
    assert.equal(handle.info.label, '离线')
    assert.equal(handle.info.offline, true)
    assert.equal(handle.protocol, 1)
    assert.equal(handle.sessionId, 'offline-local')
    assert.equal(handle.scale, 1.1, 'the persisted stage scale still applies')

    // No host HTTP at all: every fetch would have been recorded.
    assert.deepEqual(harness.fetchCalls, [])
    // Local commands still run: ready + fit.
    const commands = harness.invokeCalls.map(call => call.command)
    assert.ok(commands.includes('report_ready'))
    assert.ok(commands.includes('fit_window'))
    assert.ok(commands.includes('set_stage_scale'))
    const fit = harness.invokeCalls.find(call => call.command === 'fit_window')
    // The persisted scale (1.1) still sizes the offline fish window.
    assert.deepEqual({ width: fit.args.width, height: fit.args.height }, desktopFitSize(1.1))

    // Dataset + offline pill.
    assert.equal(harness.doc.documentElement.dataset.fatfishDesktop, 'offline')
    assert.equal(harness.doc.documentElement.dataset.fatfishOffline, '1')
    assert.equal(harness.doc.documentElement.dataset.fatfishOfflineBase, '/offline')
    assert.equal(harness.doc.documentElement.dataset.fatfishSession, 'offline-local')
    const pill = harness.doc.getElementById('fatfish-offline-pill')
    assert.ok(pill, 'the offline pill exists')
    const retry = pill.children.find(child => child && child.id === 'fatfish-offline-retry')
      || pill.children[1]
    retry.click()
    assert.ok(harness.invokeCalls.some(call => call.command === 'retry_conn'), '重试 calls the local retry_conn')
    // Local (Tauri) listeners are fine; audio/voice/screen paths are not started.
    assert.ok(harness.listeners.includes('fatfish://fps'))
    assert.ok(harness.listeners.includes('fatfish://panel'))
    assert.ok(harness.listeners.includes('fatfish://compact'))
  } finally {
    try { handle.stop?.() } catch {}
  }
})

test('a missing bundled core shows 离线模型缺失 instead of a white page', async () => {
  const harness = makeHarness({ core: false })
  const handle = await bootDesktop({ win: harness.win, doc: harness.doc })
  assert.equal(handle.state, 'error')
  const title = harness.doc.getElementById('fatfish-error-title').textContent
  assert.equal(title, '离线模型缺失')
  assert.equal(harness.doc.documentElement.dataset.fatfishDesktop, 'offline')
  assert.ok(harness.doc.getElementById('fatfish-offline-pill'))
  assert.deepEqual(harness.fetchCalls, [])
})

test('desktop-stage keeps the offline branch before any host handshake', () => {
  assert.match(STAGE_TREE, /if \(offlineMode\) \{/)
  assert.match(STAGE_TREE, /await bootOffline\(\)/)
  assert.match(STAGE_TREE, /const authed = await authenticateFromHash\(\)/)
  const offlineAt = STAGE_ENTRY.indexOf('await bootOffline()')
  const authAt = STAGE_ENTRY.indexOf('const authed = await authenticateFromHash()')
  assert.ok(offlineAt > 0 && authAt > 0 && offlineAt < authAt, 'offline returns before auth/info')
  // Interaction POSTs are local-only offline.
  assert.match(STAGE_TREE, /R10 M6: the offline stage has no interaction route/)
  // Bundled URLs reach the Stage and the core loader.
  assert.match(STAGE_TREE, /modelUrl: offlineMode \? offlineConfig\.modelUrl : null/)
  assert.match(STAGE_TREE, /coreUrl: offlineMode \? offlineConfig\.coreUrl : null/)
  assert.match(STAGE_TREE, /loadCubismCore\(\{ win, doc, url: offlineConfig\.coreUrl \}\)/)
  // Offline copy + retry command.
  assert.match(STAGE_TREE, /离线 · 等待 DSH 恢复/)
  assert.match(STAGE_TREE, /safeInvoke\('retry_conn'\)/)
  assert.match(STAGE_TREE, /离线模型缺失/)
})
