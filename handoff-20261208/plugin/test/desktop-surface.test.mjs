/**
 * W2/W3 · `stage.surface` default + bridge wiring.
 *
 * WBS §3.4 / §1: `stage.surface` defaults to `'web'` (the Web overlay keeps
 * working); `desktop` is only active when the config opts in. The desktop
 * bridge must own a started interaction consumer and stop it on dispose.
 *
 * R10 M1 adds the presence regression: a configured `presenceFile` must
 * actually heartbeat (the old code read `ctx.webServer` outside an inject
 * scope, threw `cannot get property "webServer" without inject`, and reported
 * `running:false` forever).
 *
 * Run: node test/desktop-surface.test.mjs
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { assertPrivate } from './_private.mjs'
import { createBridge, desktopOptions } from '../index.js'

function captureLogger() {
  const lines = []
  return {
    lines,
    info: message => lines.push(String(message)),
    warn: message => lines.push(`WARN ${String(message)}`),
    debug: () => {},
  }
}

function mockCtx() {
  const disposers = []
  return {
    logger: captureLogger(),
    on() {
      return () => {}
    },
    effect(fn) {
      const dispose = fn()
      if (typeof dispose === 'function') disposers.push(dispose)
      return dispose
    },
    disposeAll() {
      for (const dispose of disposers.splice(0)) dispose()
    },
  }
}

/** A context whose `webServer` is only reachable through `inject`, like cordis. */
function mockCtxWithServer(origin) {
  const ctx = mockCtx()
  ctx.inject = (names, callback) => {
    if (!Array.isArray(names) || !names.includes('webServer')) return
    const webServer = {
      getOrigin: () => origin,
      get port() { return Number(new URL(origin).port) || undefined },
    }
    callback({ webServer, effect: fn => fn() })
  }
  return ctx
}

function tempDir() {
  return mkdtempSync(path.join(os.tmpdir(), 'fatfish-surface-'))
}

async function waitFor(predicate, timeoutMs = 2000) {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    if (predicate()) return true
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  return predicate()
}

test('surface defaults to web; desktop only when configured', () => {
  assert.deepEqual(
    { enabled: desktopOptions({}).enabled, surface: desktopOptions({}).surface },
    { enabled: false, surface: 'web' },
  )
  // A desktop block opts the bridge in, but the stage still defaults to web.
  const optedIn = desktopOptions({ desktop: {} })
  assert.equal(optedIn.enabled, true)
  assert.equal(optedIn.surface, 'web')
  assert.equal(desktopOptions({ desktop: { enabled: false } }).enabled, false)
  // Explicit overrides win, in either location.
  assert.equal(desktopOptions({ desktop: {}, stage: { surface: 'desktop' } }).surface, 'desktop')
  assert.equal(desktopOptions({ desktop: { surface: 'desktop' } }).surface, 'desktop')
  assert.equal(desktopOptions({ desktop: {}, stage: { surface: 'web' } }).surface, 'web')
})

test('createBridge starts the interaction consumer and stops it on dispose', () => {
  const ctx = mockCtx()
  const bridge = createBridge(ctx, { desktop: { enabled: true, bindToken: 'test-token-0123456789abcdef' } })
  try {
    assert.ok(bridge, 'bridge must exist when desktop is enabled')
    assert.equal(bridge.config.surface, 'web')
    assert.ok(bridge.interactions, 'bridge must own an interaction consumer')
    assert.equal(bridge.interactions.running, true)
    assert.equal(bridge.interactions.last(), null)

    // A desktop tap published on the host bus reaches the consumer (the
    // `/desktop/live2d/interaction` route is the real publisher; see
    // desktop-routes.test.mjs for the over-the-wire proof).
    bridge.bus.publish({ type: 'interaction', kind: 'tap', zone: 'head', x: 10, y: 20, from: 'desktop', at: 1234 })
    assert.deepEqual(
      { kind: bridge.interactions.last().kind, zone: bridge.interactions.last().zone, at: bridge.interactions.last().at },
      { kind: 'tap', zone: 'head', at: 1234 },
    )
    assert.equal(bridge.interactions.count, 1)

    // Other bridge traffic never becomes an interaction.
    bridge.bus.publish({ type: 'cue', emotion: 'happy', intensity: 0.6 })
    assert.equal(bridge.interactions.count, 1)
  } finally {
    ctx.disposeAll()
  }
  assert.equal(bridge.bus.closed, true)
  assert.equal(bridge.interactions.running, false)
})

test('createBridge stays null when desktop is absent or explicitly disabled', () => {
  assert.equal(createBridge(mockCtx(), {}), null)
  assert.equal(createBridge(mockCtx(), { desktop: { enabled: false } }), null)
})

/* ------------------------------------------------------------------ */
/* R10 M1 §1 · presence actually starts (regression)                  */
/* ------------------------------------------------------------------ */

test('a configured presenceFile heartbeats with the listener origin and a 0600 grant file', async () => {
  const dir = tempDir()
  const presenceFile = path.join(dir, 'dsh', 'fatfish-presence.json')
  const stateDir = path.join(dir, 'state')
  const token = 'presence-regression-token-0123456789abcdef'
  const ctx = mockCtxWithServer('http://127.0.0.1:3199')
  const bridge = createBridge(ctx, {
    desktop: {
      enabled: true,
      bindToken: token,
      hostId: 'lin-test',
      label: '姐姐·测试',
      identity: 'host',
      presenceFile,
      stateDir,
    },
  })
  try {
    assert.ok(await waitFor(() => existsSync(presenceFile)), 'presence file must appear at boot')
    assert.ok(bridge.presence, 'the bridge must own the presence instance')
    assert.equal(bridge.presence.running, true)

    const text = readFileSync(presenceFile, 'utf8')
    const value = JSON.parse(text)
    assert.equal(value.hostId, 'lin-test')
    assert.equal(value.label, '姐姐·测试')
    assert.equal(value.baseUrl, 'http://127.0.0.1:3199')
    assert.equal(value.port, 3199)
    assert.equal(value.heartbeatMs, 2000)
    assert.equal(value.protocol, 1)
    assert.equal(value.stageVersion, 2)
    assert.equal(value.pid, process.pid)

    // `grantFile` is the persisted 0600 token *file*, and the file holds the
    // same token the routes accept; the token text never enters the presence.
    const grantFile = value.grantFile
    assert.equal(grantFile, path.join(stateDir, 'desktop-token'))
    assert.equal(existsSync(grantFile), true)
    assertPrivate(grantFile)
    assert.equal(readFileSync(grantFile, 'utf8').trim(), token)
    assert.equal(text.includes(token), false)

    const diagnostics = bridge.presence.diagnostics()
    assert.equal(diagnostics.running, true)
    assert.ok(diagnostics.writes >= 1)
    assert.equal(diagnostics.lastError, null)
    assert.equal(diagnostics.errorLog, path.join(stateDir, 'presence-error.log'))
  } finally {
    ctx.disposeAll()
  }
  assert.equal(existsSync(presenceFile), false, 'dispose removes our own heartbeat file')
  rmSync(dir, { recursive: true, force: true })
})

test('presence still starts when reading ctx.webServer would throw (old running:false bug)', async () => {
  const dir = tempDir()
  const presenceFile = path.join(dir, 'presence.json')
  const ctx = mockCtx()
  // cordis' context proxy throws for a service that was not injected.
  Object.defineProperty(ctx, 'webServer', {
    get() {
      throw new Error('cannot get property "webServer" without inject')
    },
  })
  const bridge = createBridge(ctx, {
    desktop: {
      enabled: true,
      bindToken: 'no-server-token-0123456789abcdef',
      presenceFile,
      stateDir: path.join(dir, 'state'),
    },
  })
  try {
    assert.ok(await waitFor(() => existsSync(presenceFile)))
    assert.equal(bridge.presence.running, true)
    const value = JSON.parse(readFileSync(presenceFile, 'utf8'))
    // No listener yet: the baseUrl/port are simply absent instead of a throw.
    assert.equal(value.port ?? null, null)
    assert.equal(value.grantFile, path.join(dir, 'state', 'desktop-token'))
  } finally {
    ctx.disposeAll()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a desktop host without presenceFile uses the platform default path', () => {
  const options = desktopOptions({ desktop: {} })
  assert.equal(typeof options.presenceFile, 'string')
  assert.ok(options.presenceFile.endsWith(path.join('dsh', 'fatfish-presence.json')))
})
