/**
 * Companion 2.0 · "隐藏 = 停止计算".
 *
 * The desktop stage must STOP when the shell window is hidden — not render at
 * 10 fps. The policy half lives in `src/perf.js`:
 *   - `DEFAULT_PERF.hiddenFPS === 0` and `normalizePerf` accepts 0 (clamp 0..240);
 *   - `stagePauseState()` turns "window hidden / page hidden" into a boolean
 *     pause decision that the page can act on;
 *   - `desktopFpsCap()` (desktop-stage.js) returns 0 while hidden, before the
 *     tier table can apply its old `min(tier, 15)` floor.
 *
 * The behavioural half (the page dispatching `fatfish-stage-pause`, cancelling
 * its loops and pushing a forced mask on resume) is covered by
 * `test/desktop-call-hud.test.mjs`.
 *
 * Run: node --test test/perf-pause.test.mjs
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import {
  DEFAULT_PERF,
  FPS_TIERS,
  normalizePerf,
  perfFromConfig,
  stagePauseState,
  tierCap,
} from '../src/perf.js'
import { desktopFpsCap } from '../src/desktop-stage.js'

test('DEFAULT_PERF hides at 0 fps (stopped, never a 10 fps trickle)', () => {
  assert.equal(DEFAULT_PERF.hiddenFPS, 0)
  assert.equal(DEFAULT_PERF.pauseOnHidden, true)
  // The visible curve is untouched: only `hidden` changed.
  assert.equal(DEFAULT_PERF.activeFPS, 30)
  assert.equal(DEFAULT_PERF.idleFPS, 20)
  assert.equal(DEFAULT_PERF.deepIdleFPS, 15)
  assert.equal(DEFAULT_PERF.speakingFPS, 30)
  // The tray tiers keep their frozen numbers.
  assert.deepEqual({ ...FPS_TIERS }, { eco: 15, balanced: 30, performance: 60 })
})

test('normalizePerf accepts hiddenFPS = 0 and still clamps 0..240', () => {
  assert.equal(normalizePerf({}).hiddenFPS, 0)
  assert.equal(normalizePerf({ hiddenFPS: 0 }).hiddenFPS, 0)
  assert.equal(normalizePerf({ hiddenFPS: '0' }).hiddenFPS, 0)
  assert.equal(normalizePerf({ hiddenFPS: -10 }).hiddenFPS, 0)
  assert.equal(normalizePerf({ hiddenFPS: 12 }).hiddenFPS, 12, 'an explicit legacy value still wins')
  assert.equal(normalizePerf({ hiddenFPS: 999 }).hiddenFPS, 240)
  assert.equal(normalizePerf({ hiddenFPS: 'nope' }).hiddenFPS, 0)
  // A rollback profile with `enabled:false` stays stopped when hidden too.
  assert.equal(normalizePerf({ enabled: false }).hiddenFPS, 0)
  assert.equal(perfFromConfig({}).hiddenFPS, 0)
  assert.equal(perfFromConfig({ perf: { hiddenFPS: 0 } }).hiddenFPS, 0)
})

test('stagePauseState: window-hidden and page-hidden both mean paused', () => {
  assert.deepEqual(stagePauseState({}), { paused: false, reason: null })
  assert.deepEqual(stagePauseState({ windowShown: true, docHidden: false }), { paused: false, reason: null })
  assert.deepEqual(
    stagePauseState({ windowShown: false }),
    { paused: true, reason: 'window-hidden' },
  )
  assert.deepEqual(
    stagePauseState({ docHidden: true }),
    { paused: true, reason: 'page-hidden' },
  )
  // The shell window is the stronger signal (tray「隐藏窗口」).
  assert.deepEqual(
    stagePauseState({ windowShown: false, docHidden: true }),
    { paused: true, reason: 'window-hidden' },
  )
  // Escape hatch: `pauseOnHidden:false` keeps the legacy slowing-down mode.
  const noPause = normalizePerf({ pauseOnHidden: false })
  assert.deepEqual(stagePauseState({ windowShown: false, perf: noPause }), { paused: false, reason: null })
  assert.deepEqual(stagePauseState({ docHidden: true, perf: noPause }), { paused: false, reason: null })
  // Junk never pauses a visible stage.
  assert.equal(stagePauseState({ perf: null, windowShown: 'no' }).paused, false)
})

test('desktopFpsCap returns 0 while hidden, for tier, manual and plain hosts', () => {
  const perf = normalizePerf({})
  const tiered = { tierFps: 60, tier: 'performance', manualFps: 0 }
  assert.equal(desktopFpsCap({ handle: tiered, hidden: true, perf }), 0)
  assert.equal(desktopFpsCap({ handle: { manualFps: 20 }, hidden: true, perf }), 0)
  assert.equal(desktopFpsCap({ handle: {}, hidden: true, perf }), 0)
  // The old 10 fps hidden cap is gone: a configured legacy value is not used
  // while hidden either (the page stops instead of throttling).
  assert.equal(desktopFpsCap({ handle: {}, hidden: true, perf: normalizePerf({ hiddenFPS: 10 }) }), 0)
  // Visible behaviour is unchanged.
  assert.equal(desktopFpsCap({ handle: tiered, hidden: false, idleMs: 0, perf }), 60)
  assert.equal(desktopFpsCap({ handle: tiered, hidden: false, idleMs: 20_000, perf }), 15)
  assert.equal(desktopFpsCap({ handle: { manualFps: 20 }, hidden: false, perf }), 20)
  assert.equal(desktopFpsCap({ handle: {}, hidden: false, idleMs: 0, perf }), 30)
  assert.equal(desktopFpsCap({}), 30, 'no input falls back to the active cap')
})

test('the tier table itself keeps its idle floor (pause happens above it)', () => {
  // `tierCap` is also used by the shell/web surfaces, where "hidden" still means
  // a 15 fps floor; the desktop page never reaches it while paused.
  assert.equal(tierCap({ tierFps: 60, hidden: true }), 15)
  assert.equal(tierCap({ tierFps: 60, idleMs: 20_000 }), 15)
})
