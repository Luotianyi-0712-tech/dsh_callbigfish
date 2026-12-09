/**
 * R10 P3-B · compact (picture-in-picture) page side.
 *
 * The shell emits `fatfish://compact {on,reason}` when a video goes fullscreen;
 * the page must shrink itself (`set_stage_scale(0.6)` + `fit_window(220,300)`)
 * and restore the saved fish geometry on exit. The shell anchors the shrunk
 * window bottom-right with a subtitle margin — the page only issues the calls.
 *
 * Run: node --test test/desktop-compact.test.mjs
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import {
  COMPACT_HEIGHT,
  COMPACT_SCALE,
  COMPACT_WIDTH,
  compactPlan,
  createCompactApplier,
  desktopFitSize,
  parseCompactEvent,
} from '../src/desktop-stage.js'

import { readSourceTree } from './_source-tree.mjs'

// Existence guards read the split tree; the compact-bridge-before-mount()
// ordering assertion still reads the entry file.
const STAGE_ENTRY = readSourceTree(['src/desktop-stage.js']).text
const STAGE_TREE = readSourceTree(['src/desktop-stage.js', 'src/desktop']).text

test('parseCompactEvent reads the shell payload and ignores junk', () => {
  assert.equal(parseCompactEvent({ on: true, reason: 'fullscreen' }), true)
  assert.equal(parseCompactEvent({ on: false, reason: 'fullscreen' }), false)
  assert.equal(parseCompactEvent({ on: 'yes' }), null)
  assert.equal(parseCompactEvent({}), null)
  assert.equal(parseCompactEvent(null), null)
})

test('compactPlan enters with set_stage_scale(0.6) then fit_window(220,300)', () => {
  assert.equal(COMPACT_SCALE, 0.6)
  assert.equal(COMPACT_WIDTH, 220)
  assert.equal(COMPACT_HEIGHT, 300)
  const plan = compactPlan({ on: true, scale: 1 })
  assert.deepEqual(plan.saved, { scale: 1, width: desktopFitSize(1).width, height: desktopFitSize(1).height })
  assert.deepEqual(plan.calls, [
    { command: 'set_stage_scale', args: { scale: 0.6 } },
    { command: 'fit_window', args: { width: 220, height: 300 } },
  ])
  // The current fish scale is clamped and saved so a restore is exact.
  const scaled = compactPlan({ on: true, scale: 1.25 })
  assert.equal(scaled.saved.scale, 1.25)
  assert.equal(scaled.saved.width, desktopFitSize(1.25).width)
  assert.equal(scaled.saved.height, desktopFitSize(1.25).height)
})

test('compactPlan leaves with fit_window(saved) then set_stage_scale(saved)', () => {
  const saved = { scale: 1.4, width: 896, height: 1260 }
  assert.deepEqual(compactPlan({ on: false, saved }), {
    saved: null,
    calls: [
      { command: 'fit_window', args: { width: 896, height: 1260 } },
      { command: 'set_stage_scale', args: { scale: 1.4 } },
    ],
  })
  assert.deepEqual(compactPlan({ on: false, saved: null }), { saved: null, calls: [] })
})

test('createCompactApplier applies once per transition and restores exactly', async () => {
  const calls = []
  const datasets = []
  const applier = createCompactApplier({
    invoke: async (command, args) => { calls.push({ command, args }); return null },
    getScale: () => 1.25,
    setDataset: value => datasets.push(value),
  })
  try {
    assert.equal(applier.compact, false)
    assert.equal(await applier.apply(true), true)
    assert.equal(applier.compact, true)
    assert.deepEqual(datasets, ['on'])
    assert.deepEqual(calls, [
      { command: 'set_stage_scale', args: { scale: 0.6 } },
      { command: 'fit_window', args: { width: 220, height: 300 } },
    ])
    assert.deepEqual(applier.saved, {
      scale: 1.25,
      width: desktopFitSize(1.25).width,
      height: desktopFitSize(1.25).height,
    })

    // The shell re-sends the same state; it must be a no-op.
    assert.equal(await applier.apply(true), false)
    assert.equal(calls.length, 2)
    assert.deepEqual(datasets, ['on'])

    assert.equal(await applier.apply(false), true)
    assert.equal(applier.compact, false)
    assert.deepEqual(datasets, ['on', 'off'])
    assert.deepEqual(calls.slice(2), [
      {
        command: 'fit_window',
        args: { width: desktopFitSize(1.25).width, height: desktopFitSize(1.25).height },
      },
      { command: 'set_stage_scale', args: { scale: 1.25 } },
    ])
    // Leave twice: nothing to restore.
    assert.equal(await applier.apply(false), false)
    assert.equal(calls.length, 4)
  } finally {
    applier.apply(false)
  }
})

test('entering compact closes an open panel before shrinking the window', async () => {
  const calls = []
  let panelOpen = true
  let closed = 0
  const applier = createCompactApplier({
    invoke: async (command, args) => { calls.push({ command, args }) },
    getScale: () => 1,
    setDataset: () => {},
    isPanelOpen: () => panelOpen,
    closePanel: async () => { closed += 1; panelOpen = false },
  })
  assert.equal(await applier.apply(true), true)
  assert.equal(closed, 1)
  assert.deepEqual(calls.map(call => call.command), ['set_stage_scale', 'fit_window'])
})

test('the desktop page listens for fatfish://compact and guards UI fits', () => {
  // Listener registered next to the other shell bridges, before mount().
  assert.match(STAGE_TREE, /listen\('fatfish:\/\/compact'/)
  assert.match(STAGE_TREE, /const on = parseCompactEvent\(payload\)/)
  assert.match(STAGE_TREE, /void compact\.apply\(on\)/)
  const listenAt = STAGE_ENTRY.indexOf('await startCompactBridge()')
  const mountAt = STAGE_ENTRY.indexOf('await mount()')
  assert.ok(listenAt > 0 && mountAt > 0 && listenAt < mountAt, 'compact listener must exist before mount()')
  // Observability + poll fallback for shell-side/CDP toggles.
  assert.match(STAGE_TREE, /dataset\.fatfishCompact = value/)
  assert.match(STAGE_TREE, /dataset\.fatfishCompact = compact\.compact \? 'on' : 'off'/)
  assert.match(STAGE_TREE, /state\.compact/)
  assert.match(STAGE_TREE, /syncPanelFromShell\(state\.panelOpen\)/)
  // Compact owns the geometry: wheel and regular refits stay out of the way.
  assert.match(STAGE_TREE, /if \(compact\.compact\) return null/)
  assert.match(STAGE_TREE, /compact\.compact\) return/)
})
