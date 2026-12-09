/**
 * R10 M1 §4 · the three tray frame-rate tiers (M1-4).
 *
 * Field FAIL (2026-12-03): the shell shipped `fatfish://fps {mode:"tier", …}`
 * but the desktop stage only understood the legacy `{mode:"auto"}`/numeric
 * payloads, and it still honored the retired `localStorage["fatfish.manualFps"]`
 * — a stale "10" kept `data-fatfish-fps=10` after a restart.
 *
 * This file pins the fixed policy:
 *   - `{mode:'tier', tier, fps}` → 省电 15 / 均衡 30 / 性能 60, default 均衡;
 *   - a tier clears the legacy manual override, and the stale localStorage key
 *     is deleted at boot (migration), never written again;
 *   - hidden or 20 s idle → `min(tier, 15)`; activity/speech restores the tier;
 *   - `{mode:'auto'}` and legacy numeric payloads stay supported;
 *   - the persisted tier arrives twice (get_stage_state + report_ready) and the
 *     listener is registered before mount(), so a restart lands on the tier.
 *
 * Run: node --test test/fps-tier.test.mjs
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import {
  DEFAULT_FPS_TIER,
  FPS_TIERS,
  TIER_IDLE_AFTER_MS,
  TIER_IDLE_FPS,
  fpsForTier,
  normalizeFpsTier,
  parseFpsEvent,
  perfFromConfig,
  tierCap,
} from '../src/perf.js'
import {
  applyFpsPayloadToHandle,
  desktopFpsCap,
  fpsTierLabel,
} from '../src/desktop-stage.js'

import { readSourceTree } from './_source-tree.mjs'

// Existence guards read the split tree; the listener-before-mount() ordering
// assertion still reads the entry file (the boot order lives there).
const STAGE_ENTRY = readSourceTree(['src/desktop-stage.js']).text
const STAGE_TREE = readSourceTree(['src/desktop-stage.js', 'src/desktop']).text

function freshHandle() {
  return { fpsCap: 30, manualFps: 0, tier: null, tierFps: 0 }
}

/* ------------------------------------------------------------------ */
/* tier table + payload parsing                                       */
/* ------------------------------------------------------------------ */

test('the tray tiers are exactly 省电 15 / 均衡 30 / 性能 60 (default 均衡)', () => {
  assert.deepEqual({ ...FPS_TIERS }, { eco: 15, balanced: 30, performance: 60 })
  assert.equal(DEFAULT_FPS_TIER, 'balanced')
  assert.equal(fpsForTier('eco'), 15)
  assert.equal(fpsForTier('balanced'), 30)
  assert.equal(fpsForTier('performance'), 60)
  assert.equal(fpsForTier('nope'), 0)
  // Tolerated spellings: case/space, and the numeric tier values.
  assert.equal(normalizeFpsTier(' BALANCED '), 'balanced')
  assert.equal(normalizeFpsTier('60'), 'performance')
  assert.equal(normalizeFpsTier(30), null)
})

test('parseFpsEvent understands the new tier payload, the boot snapshot and the legacy shapes', () => {
  assert.deepEqual(parseFpsEvent({ mode: 'tier', tier: 'eco', fps: 15 }), { kind: 'tier', tier: 'eco', fps: 15 })
  assert.deepEqual(parseFpsEvent({ mode: 'tier', tier: 'performance', fps: 60 }), { kind: 'tier', tier: 'performance', fps: 60 })
  // No fps in the payload: the frozen table fills it in.
  assert.deepEqual(parseFpsEvent({ mode: 'tier', tier: 'balanced' }), { kind: 'tier', tier: 'balanced', fps: 30 })
  // An fps the table does not know is still a valid cap (tier label `null`).
  assert.deepEqual(parseFpsEvent({ mode: 'tier', tier: 'weird', fps: 45 }), { kind: 'tier', tier: null, fps: 45 })
  assert.equal(parseFpsEvent({ mode: 'tier' }), null)
  // Boot snapshot shape (`get_stage_state` / `report_ready`).
  assert.deepEqual(parseFpsEvent({ fpsTier: 'performance' }), { kind: 'tier', tier: 'performance', fps: 60 })
  assert.deepEqual(parseFpsEvent({ mode: 'tier', tier: 'performance', fps: 0 }), { kind: 'tier', tier: 'performance', fps: 60 })
  // Legacy compatibility (must not regress to the old tierless behavior).
  assert.deepEqual(parseFpsEvent({ mode: 'auto' }), { kind: 'auto' })
  assert.deepEqual(parseFpsEvent({ mode: 'fixed', fps: 20 }), { kind: 'manual', fps: 20 })
  assert.deepEqual(parseFpsEvent({ fps: 10 }), { kind: 'manual', fps: 10 })
  assert.deepEqual(parseFpsEvent({ fps: '60' }), { kind: 'manual', fps: 60 })
  assert.deepEqual(parseFpsEvent({ fps: 9999 }), { kind: 'manual', fps: 240 })
  // Junk changes nothing.
  assert.equal(parseFpsEvent({}), null)
  assert.equal(parseFpsEvent(null), null)
  assert.equal(parseFpsEvent('tier'), null)
})

/* ------------------------------------------------------------------ */
/* idle downgrade                                                     */
/* ------------------------------------------------------------------ */

test('a tier is the cap; hidden or 20 s idle drops to min(tier, 15)', () => {
  assert.equal(TIER_IDLE_AFTER_MS, 20_000)
  assert.equal(TIER_IDLE_FPS, 15)
  assert.equal(tierCap({ tierFps: 60 }), 60)
  assert.equal(tierCap({ tierFps: 60, idleMs: 19_999 }), 60)
  assert.equal(tierCap({ tierFps: 60, idleMs: 20_000 }), 15)
  assert.equal(tierCap({ tierFps: 60, hidden: true }), 15)
  assert.equal(tierCap({ tierFps: 30, idleMs: 20_000 }), 15)
  assert.equal(tierCap({ tierFps: 15, idleMs: 999_999 }), 15)
  assert.equal(tierCap({ tierFps: 0 }), 0)
})

test('desktopFpsCap: tier first, legacy manual second, then the perf curve', () => {
  // 性能 60 while active; 15 once idle for 20 s.
  const performance = freshHandle()
  applyFpsPayloadToHandle(performance, { mode: 'tier', tier: 'performance', fps: 60 })
  const perf = perfFromConfig({})
  assert.equal(desktopFpsCap({ handle: performance, idleMs: 0, perf }), 60)
  assert.equal(desktopFpsCap({ handle: performance, idleMs: 20_000, perf }), 15)
  // Companion 2.0: a hidden desktop stage is stopped, not throttled — the page
  // pauses its clock instead of accepting the old `min(tier, 15)` floor.
  assert.equal(desktopFpsCap({ handle: performance, hidden: true, perf }), 0)
  // Speech/tap bump the page's activity clock → back to the tier.
  assert.equal(desktopFpsCap({ handle: performance, idleMs: 3_000, perf }), 60)

  // 省电 15 is already the floor.
  const eco = freshHandle()
  applyFpsPayloadToHandle(eco, { mode: 'tier', tier: 'eco', fps: 15 })
  assert.equal(desktopFpsCap({ handle: eco, idleMs: 0, perf }), 15)
  assert.equal(desktopFpsCap({ handle: eco, idleMs: 60_000, perf }), 15)

  // A legacy numeric override still wins (compatibility), tier untouched.
  applyFpsPayloadToHandle(performance, { mode: 'fixed', fps: 20 })
  assert.equal(performance.tier, 'performance')
  assert.equal(performance.manualFps, 20)
  assert.equal(desktopFpsCap({ handle: performance, idleMs: 0, perf }), 20)

  // No tier at all → the old perf curve (active 30 / idle 20 / deep 15 / hidden 0).
  const plain = freshHandle()
  assert.equal(desktopFpsCap({ handle: plain, idleMs: 0, perf }), 30)
  assert.equal(desktopFpsCap({ handle: plain, idleMs: 20_000, perf }), 20)
  assert.equal(desktopFpsCap({ handle: plain, idleMs: 130_000, perf }), 15)
  assert.equal(desktopFpsCap({ handle: plain, hidden: true, perf }), 0)
})

/* ------------------------------------------------------------------ */
/* payload application + migration                                    */
/* ------------------------------------------------------------------ */

test('a tier payload sets the cap and clears the legacy manual override', () => {
  const handle = freshHandle()
  handle.manualFps = 10 // the stale field value that caused the FAIL
  const result = applyFpsPayloadToHandle(handle, { mode: 'tier', tier: 'balanced', fps: 30 })
  assert.deepEqual(result, { applied: true, kind: 'tier', tier: 'balanced', fps: 30 })
  assert.equal(handle.tier, 'balanced')
  assert.equal(handle.tierFps, 30)
  assert.equal(handle.manualFps, 0, 'the retired manual value must not survive a tier')
  assert.equal(fpsTierLabel(handle), 'balanced')
  assert.equal(desktopFpsCap({ handle, idleMs: 0 }), 30, 'default tier is 30 even after a stale manual 10')

  // Two more tiers keep working in both directions.
  applyFpsPayloadToHandle(handle, { mode: 'tier', tier: 'performance', fps: 60 })
  assert.equal(desktopFpsCap({ handle, idleMs: 0 }), 60)
  applyFpsPayloadToHandle(handle, { mode: 'tier', tier: 'eco', fps: 15 })
  assert.equal(desktopFpsCap({ handle, idleMs: 0 }), 15)

  // Legacy auto clears everything (old 6-item tray "自动").
  applyFpsPayloadToHandle(handle, { mode: 'auto' })
  assert.equal(handle.tier, null)
  assert.equal(handle.tierFps, 0)
  assert.equal(handle.manualFps, 0)
  assert.equal(fpsTierLabel(handle), 'auto')

  // Unknown payloads are inert.
  const before = { ...handle }
  const junk = applyFpsPayloadToHandle(handle, { foo: 1 })
  assert.equal(junk.applied, false)
  assert.deepEqual({ ...handle }, before)
})

test('fpsTierLabel distinguishes tier / legacy manual / auto', () => {
  assert.equal(fpsTierLabel({ tier: 'balanced', tierFps: 30 }), 'balanced')
  assert.equal(fpsTierLabel({ tier: null, tierFps: 0, manualFps: 20 }), 'manual')
  assert.equal(fpsTierLabel({ tier: null, tierFps: 0, manualFps: 0 }), 'auto')
  assert.equal(fpsTierLabel(null), 'auto')
})

/* ------------------------------------------------------------------ */
/* wiring guards (source-level; the policy above is unit-tested)       */
/* ------------------------------------------------------------------ */

test('desktop-stage listens to the tier event, migrates the legacy key and resyncs', () => {
  // The tier payload is routed through the shared applier.
  assert.match(STAGE_TREE, /listen\('fatfish:\/\/fps', event => \{/)
  assert.match(STAGE_TREE, /applyFpsPayload\(payload\)/)
  // Migration: remove (never write) the retired localStorage key, and say so.
  assert.match(STAGE_TREE, /clearLegacyManualFps\(true\)/)
  assert.match(STAGE_TREE, /removeItem\('fatfish\.manualFps'\)/)
  assert.doesNotMatch(STAGE_TREE, /setItem\('fatfish\.manualFps'/)
  assert.match(STAGE_TREE, /legacy fatfish\.manualFps/)
  // The persisted tier arrives from both shell handshakes.
  assert.match(STAGE_TREE, /applyFpsPayload\(\{ mode: 'tier', tier: state\.fpsTier \}\)/)
  assert.match(STAGE_TREE, /applyFpsPayload\(\{ mode: 'tier', tier: result\.fpsTier \}\)/)
  // Listener before mount(): report_ready re-sends the tier, a later listener
  // would miss it (the restart-on-wrong-cap race).
  const listenAt = STAGE_ENTRY.indexOf('await startFpsOverride()')
  const mountAt = STAGE_ENTRY.indexOf('await mount()')
  assert.ok(listenAt > 0 && mountAt > 0)
  assert.ok(listenAt < mountAt, 'startFpsOverride() must run before mount()')
  // Evidence: the tier label and the numeric cap are both mirrored on the page.
  assert.match(STAGE_TREE, /dataset\.fatfishFps = String\(next\)/)
  assert.match(STAGE_TREE, /dataset\.fatfishFpsTier = fpsTierLabel\(handle\)/)
})
