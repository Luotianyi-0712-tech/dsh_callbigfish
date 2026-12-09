/**
 * R10 · 「让 DSH 看屏幕」 host side.
 *
 * Covers `plugin/bridge/screen-state.js` (default on, 0600 persistence, runtime
 * application) and the screen loop's hard gate: when disabled it must not
 * capture, not call vision and not submit observations (`attempts` stays put),
 * while the rest of the companion is untouched.
 *
 * Run: node --test test/screen-state.test.mjs
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { assertPrivate } from './_private.mjs'
import {
  SCREEN_DEFAULT_ENABLED,
  SCREEN_STATE_FILE,
  createScreenState,
} from '../bridge/screen-state.js'
import { createScreenLoop } from '../src/companion/screen-loop.js'
import { createCompanionPolicy } from '../src/companion/policy.js'
import { readSourceTree } from './_source-tree.mjs'

function tempDir() {
  return mkdtempSync(path.join(os.tmpdir(), 'fatfish-screen-state-'))
}

function fakeCapture() {
  const calls = { request: 0 }
  return {
    calls,
    available: () => true,
    async request() {
      calls.request += 1
      return { jpegBase64: 'ZmFrZQ==', width: 320, height: 180 }
    },
  }
}

function fakeLoopDeps() {
  const submitted = []
  const capture = fakeCapture()
  const vision = { calls: 0, async analyze() { vision.calls += 1; return { scene: 'idle', gist: 'desk', comment: null, intensity: 0.3 } } }
  const bridge = {
    submit(observation) { submitted.push(observation); return { accepted: true } },
    record() {},
    setDnd() {},
    snapshot() { return {} },
  }
  return { capture, vision, bridge, submitted }
}

test('screen state defaults to enabled and persists a 0600 toggle', () => {
  const dir = tempDir()
  try {
    assert.equal(SCREEN_DEFAULT_ENABLED, true)
    const state = createScreenState({ stateDir: dir })
    assert.equal(state.enabled, true)
    assert.equal(state.file, path.join(dir, SCREEN_STATE_FILE))

    const off = state.setEnabled(false)
    assert.equal(off.ok, true)
    assert.equal(off.enabled, false)
    assert.equal(off.changed, true)
    const file = path.join(dir, SCREEN_STATE_FILE)
    assertPrivate(file)
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')).enabled, false)

    // Idempotent writes: no change => no rewrite needed.
    const again = state.setEnabled(false)
    assert.deepEqual({ ok: again.ok, changed: again.changed, enabled: again.enabled }, { ok: true, changed: false, enabled: false })

    // A fresh process restores the persisted choice.
    const reopened = createScreenState({ stateDir: dir })
    assert.equal(reopened.enabled, false)
    reopened.setEnabled(true)
    assert.equal(createScreenState({ stateDir: dir }).enabled, true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('toggling applies to the live companion via toggle({screen})', () => {
  const dir = tempDir()
  const applied = []
  let companion = null
  const state = createScreenState({ stateDir: dir, getCompanion: () => companion })
  try {
    // No runtime yet: unapplied but still persisted.
    const early = state.setEnabled(false)
    assert.equal(early.applied, false)
    assert.equal(state.snapshot().applied, false)

    companion = {
      toggle(patch) { applied.push({ ...patch }); return { screen: patch.screen } },
      screen: { snapshot: () => ({ enabled: applied.at(-1)?.screen !== false }) },
    }
    assert.equal(state.syncCompanion(), true)
    assert.deepEqual(applied.at(-1), { screen: false })

    const on = state.setEnabled(true)
    assert.equal(on.applied, true)
    assert.deepEqual(applied.at(-1), { screen: true })
    assert.equal(state.snapshot().applied, true)
    assert.equal(typeof state.snapshot().lastChangedAt, 'number')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a disabled screen loop never captures, calls vision or submits', async () => {
  const deps = fakeLoopDeps()
  const loop = createScreenLoop({
    capture: deps.capture,
    vision: deps.vision,
    bridge: deps.bridge,
    config: { screen: { intervalSec: 0, pSample: 100 } },
    now: () => 1_700_000_000_000,
    random: () => 0.5,
  })
  try {
    loop.setEnabled(false)
    const skipped = await loop.tick()
    assert.deepEqual(skipped, { ok: false, skipped: 'disabled' })
    assert.equal(loop.snapshot().attempts, 0, '/companion/state screen.attempts must not grow')
    assert.equal(deps.capture.calls.request, 0)
    assert.equal(deps.vision.calls, 0)
    assert.deepEqual(deps.submitted, [])

    // Turning it back on resumes sampling immediately (same loop instance).
    loop.setEnabled(true)
    const ok = await loop.tick()
    assert.equal(ok.ok, true)
    assert.equal(loop.snapshot().attempts, 1)
    assert.equal(deps.capture.calls.request, 1)
    assert.equal(deps.vision.calls, 1)
    assert.equal(deps.submitted.length, 1)
    assert.equal(loop.snapshot().submitted, 1)
  } finally {
    loop.stop()
  }
})

test('inputActive no longer blocks screen observations (delivery + submit)', async () => {
  // Noon local time: the frozen default quiet hours (23:30–08:00) must not mask
  // the inputActive assertion.
  const at = new Date('2026-06-01T12:00:00+08:00').getTime()
  const policy = createCompanionPolicy({ now: () => at, random: () => 0 })
  policy.setDnd({ inputActive: true })
  assert.equal(policy.getDnd().inputActive, true, 'still visible in state')
  assert.equal(policy.canSpeak({ source: 'companion', text: '一句', at }).ok, true, 'inputActive must not silence speech')
  assert.equal(policy.canDeliver({ intensity: 5 }, { at }).ok, true, 'inputActive must not block delivery')

  const deps = fakeLoopDeps()
  const loop = createScreenLoop({
    capture: deps.capture,
    vision: deps.vision,
    bridge: {
      submit(observation) {
        // Same gate the real session bridge applies before accepting.
        const verdict = policy.canDeliver(observation, { at })
        if (!verdict.ok) return { accepted: false, reason: verdict.reason }
        return { accepted: true }
      },
      record() {},
      setDnd(patch, source) { policy.setDnd(patch, { source, at }) },
      snapshot() { return {} },
    },
    config: { screen: { intervalSec: 0, pSample: 100 } },
    now: () => at,
    random: () => 0.5,
  })
  try {
    const result = await loop.tick()
    assert.equal(result.ok, true)
    assert.equal(result.submitted, true)
    assert.equal(loop.snapshot().submitted, 1, 'submitted grows once inputActive is non-blocking')
    assert.equal(loop.snapshot().attempts, 1)
  } finally {
    loop.stop()
  }
})

test('runtime keeps the persisted toggle across start()', () => {
  // Source guard: `start()` used to overwrite the config default after the
  // owner had toggled the switch; the runtime now keeps a mutable value.
  const runtime = readSourceTree(['src/companion/runtime.js']).text
  assert.match(runtime, /let screenEnabled = boolOf\(screenConfig\.enabled, true\)/)
  assert.match(runtime, /screenEnabled = values\.screen/)
})
