/**
 * S5b wiring tests — the pure half of "plug the interaction state machine into
 * the real page". No DOM, no React, no renderer: the mapping functions the
 * client executes are exported from `stage.js`/`renderer.js` and tested here.
 *
 * Run:  cd plugin && node test/interaction-wiring.test.mjs
 *
 * Covers the S5b acceptance seams that are not already in interaction.test.mjs:
 *   - client event mapping: mood → behavior + renderer + content line,
 *     flash/gesture → performanceEvent, outfit → setOutfit, dragEnd → sway;
 *   - 换装调用: leg ×2 / shoe ×1 outfit events reach `outfitParams` so the
 *     Clothes1/4 override survives the outfit preset;
 *   - 摸头分档: 3 s / 8 s / 20 s release tiers + their mood/line names;
 *   - 右键不 tap: only the primary button is a tap, only mouse button 2 is a
 *     stroke, and a right-button press never creates a tracker tap;
 *   - hover 10 s → 悬停* mood + hover.txt line;
 *   - content line lookup by name (touch / hover / stroke kinds).
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import { createInteraction } from '../src/motion/v3/interaction.js'
import { createContent } from '../src/motion/v3/content.js'
import { outfitParams } from '../src/renderer.js'
import {
  STROKE_BLUSH_MS,
  STROKE_TIERS,
  STROKE_ZONES,
  createTapTracker,
  interactionCallsFor,
  interactionLineFor,
  isPrimaryTapPointer,
  isStrokePointer,
  pickNamedContent,
  strokeTierFor,
} from '../src/stage.js'

/** Fresh state machine on a hand-cranked clock. */
function setup() {
  let clock = 0
  const interaction = createInteraction({ now: () => clock })
  return {
    interaction,
    setClock(value) { clock = value },
    advance(ms) { clock += ms; return clock },
  }
}

const content = createContent({
  now: () => Date.parse('2026-11-29T12:00:00+08:00'),
  random: () => 0.5,
})

/* ------------------------------------------------------------------ */
/* client event mapping                                                */
/* ------------------------------------------------------------------ */

test('mapping: a single face tap → behavior.handle + performanceEvent + content line', () => {
  const { interaction } = setup()
  const events = interaction.tap('faceLeft')
  assert.equal(events[0].type, 'tap')
  const mood = events.find((event) => event.type === 'mood')
  assert.equal(mood.name, '戳脸')
  assert.equal(mood.direction, 'right')

  assert.deepEqual(interactionCallsFor(mood), [
    { target: 'behavior', method: 'handle', args: [{ type: 'mood', name: '戳脸' }] },
    {
      target: 'renderer',
      method: 'performanceEvent',
      args: [{ type: 'mood', name: '戳脸', direction: 'right', pushed: true }],
    },
    { target: 'content', method: 'line', args: [{ name: '戳脸' }] },
  ])
})

test('mapping: right-cheek tap carries direction left; basin has no direction', () => {
  const { interaction } = setup()
  const right = interaction.tap('faceRight').find((event) => event.type === 'mood')
  assert.equal(right.direction, 'left')
  const rightCall = interactionCallsFor(right).find((call) => call.target === 'renderer')
  assert.equal(rightCall.args[0].direction, 'left')

  const { interaction: second } = setup()
  let basin = null
  for (let i = 0; i < 5 && !basin; i += 1) {
    basin = second.tap('body').find((event) => event.type === 'mood' && event.name === '挨打')
  }
  assert.ok(basin, 'five taps reach the basin')
  assert.deepEqual(interactionCallsFor(basin)[1], {
    target: 'renderer',
    method: 'performanceEvent',
    args: [{ type: 'mood', name: '挨打' }],
  })
})

test('mapping: flash / gesture / outfit / dragEnd → renderer + notice calls', () => {
  assert.deepEqual(interactionCallsFor({ type: 'flash', name: '脸红', ms: 3000 }), [{
    target: 'renderer',
    method: 'performanceEvent',
    args: [{ type: 'flash', name: '脸红', ms: 3000 }],
  }])
  assert.deepEqual(interactionCallsFor({ type: 'gesture', name: 'wave_hi' }), [{
    target: 'renderer',
    method: 'performanceEvent',
    args: [{ type: 'gesture', name: 'wave_hi', holdMs: 2400 }],
  }])
  assert.deepEqual(interactionCallsFor({ type: 'outfit', name: 'Clothes4', value: 1 }), [{
    target: 'renderer',
    method: 'setOutfit',
    args: [{ Clothes4: 1 }],
  }])
  assert.deepEqual(interactionCallsFor({ type: 'notice', name: 'dragEnd', sway: 0.5 }), [
    { target: 'renderer', method: 'applyViewSway', args: [0.5] },
    { target: 'client', method: 'showNotice', args: [{ source: 'drag', sway: 0.5 }] },
  ])
  // A still release still ends the drag notice, but never wobbles the view.
  assert.deepEqual(interactionCallsFor({ type: 'notice', name: 'dragEnd', sway: 0 }), [
    { target: 'client', method: 'showNotice', args: [{ source: 'drag', sway: 0 }] },
  ])
  // Tap counting lives in the client; hover/dragStart need no extra bubble.
  assert.deepEqual(interactionCallsFor({ type: 'tap', zone: 'head' }), [])
  assert.deepEqual(interactionCallsFor({ type: 'notice', name: 'hover', zone: 'head' }), [])
  assert.deepEqual(interactionCallsFor({ type: 'bogus' }), [])
  assert.deepEqual(interactionCallsFor(null), [])
})

/* ------------------------------------------------------------------ */
/* 换装调用                                                             */
/* ------------------------------------------------------------------ */

test('outfit: leg ×2 reaches renderer.setOutfit and survives the P1 preset', () => {
  const { interaction, advance } = setup()
  const first = interaction.tap('legLeft')
  assert.equal(first.some((event) => event.type === 'outfit'), false)
  advance(200)
  const second = interaction.tap('legRight')
  const outfit = second.find((event) => event.type === 'outfit')
  assert.ok(outfit, 'the second leg tap toggles Clothes1')
  assert.equal(outfit.name, 'Clothes1')
  assert.equal(outfit.value, 0, 'short skirt -> long skirt')

  const call = interactionCallsFor(outfit)[0]
  assert.equal(call.target, 'renderer')
  assert.equal(call.method, 'setOutfit')
  const clothes = outfitParams('P1', call.args[0])
  assert.equal(clothes.Clothes1, 0, 'override wins over the P1 short skirt')
  assert.equal(clothes.Clothes5, 1, 'other clothes keys keep the preset value')

  // 1.5 s cooldown, then two more taps toggle it back.
  advance(1600)
  interaction.tap('legLeft')
  advance(200)
  const back = interaction.tap('legLeft').find((event) => event.type === 'outfit')
  assert.equal(back.value, 1)
  assert.equal(outfitParams('P1', interactionCallsFor(back)[0].args[0]).Clothes1, 1)
})

test('outfit: one shoe tap takes the shoes off and the override persists', () => {
  const { interaction, advance } = setup()
  const events = interaction.tap('shoe')
  const outfit = events.find((event) => event.type === 'outfit')
  assert.equal(outfit.name, 'Clothes4')
  assert.equal(outfit.value, 1)
  const call = interactionCallsFor(outfit)[0]
  assert.deepEqual(call.args[0], { Clothes4: 1 })
  assert.equal(outfitParams('P1', call.args[0]).Clothes4, 1)

  // After the cooldown the same zone puts them back.
  advance(1600)
  const back = interaction.tap('shoe').find((event) => event.type === 'outfit')
  assert.equal(back.value, 0)
})

/* ------------------------------------------------------------------ */
/* 摸头分档                                                             */
/* ------------------------------------------------------------------ */

test('stroke tiers: 3 s / 8 s / 20 s release boundaries', () => {
  assert.deepEqual(STROKE_TIERS.map((tier) => tier.minMs), [0, 3000, 8000, 20000])
  assert.equal(STROKE_BLUSH_MS, 3000)

  assert.equal(strokeTierFor(0).content, '抚摸头1')
  assert.equal(strokeTierFor(2999).mood, '摸后失落')
  assert.equal(strokeTierFor(3000).mood, '摸后不舍')
  assert.equal(strokeTierFor(3000).content, '抚摸头2')
  assert.equal(strokeTierFor(7999).content, '抚摸头2')
  assert.equal(strokeTierFor(8000).mood, '摸后腻歪')
  assert.equal(strokeTierFor(8000).content, '抚摸头3')
  assert.equal(strokeTierFor(19999).content, '抚摸头3')
  assert.equal(strokeTierFor(20000).mood, '摸后融化')
  assert.equal(strokeTierFor(60000).content, '抚摸头4')

  // Only the shortest tier skips the extra blush flash; all tiers are moods
  // the Body DSL knows (moods.js) and lines that exist in stroke.txt.
  assert.deepEqual(STROKE_TIERS.map((tier) => tier.flash), [false, true, true, true])
  assert.equal(strokeTierFor(NaN).tier, 1, 'a missing duration degrades to tier 1')
  assert.equal(strokeTierFor(-5).tier, 1)
})

test('stroke: every tier has a real stroke.txt line', () => {
  for (const tier of STROKE_TIERS) {
    const row = pickNamedContent(content, 'stroke', tier.content)
    assert.ok(row, `${tier.content} missing from content-data`)
    assert.equal(row.name, tier.content)
    assert.ok(String(row.text || '').length > 0)
  }
})

/* ------------------------------------------------------------------ */
/* 右键不 tap / 摸头区域                                                  */
/* ------------------------------------------------------------------ */

test('right button: never a tap, always the stroke path', () => {
  assert.deepEqual([...STROKE_ZONES], ['head', 'faceLeft', 'faceRight'])

  assert.equal(isPrimaryTapPointer({ pointerType: 'mouse', button: 0 }), true)
  assert.equal(isPrimaryTapPointer({ pointerType: 'mouse', button: 2 }), false)
  assert.equal(isPrimaryTapPointer({ pointerType: 'touch', button: 0 }), true)
  assert.equal(isPrimaryTapPointer(null), false)

  assert.equal(isStrokePointer({ pointerType: 'mouse', button: 2 }), true)
  assert.equal(isStrokePointer({ pointerType: 'mouse', button: 0 }), false)
  assert.equal(isStrokePointer({ pointerType: 'touch', button: 2 }), false)

  // The real hook only calls tracker.start() behind isPrimaryTapPointer(), so
  // a right-button press leaves `end()` with nothing to report.
  const tracker = createTapTracker({ regionFor: () => 'head' })
  const rightDown = { pointerType: 'mouse', button: 2 }
  if (isPrimaryTapPointer(rightDown)) tracker.start(1, 10, 10, 0)
  assert.ok(tracker.snapshot() === null, 'right button never opens a tap')
  assert.equal(tracker.end(1, 10, 10, 40), null)

  const leftDown = { pointerType: 'mouse', button: 0 }
  if (isPrimaryTapPointer(leftDown)) tracker.start(2, 10, 10, 0)
  assert.equal(tracker.end(2, 11, 10, 40)?.region, 'head')
})

/* ------------------------------------------------------------------ */
/* hover + content lookup                                              */
/* ------------------------------------------------------------------ */

test('hover: 10 s on a zone → 悬停* mood + hover.txt line, then a 30 s cooldown', () => {
  const { interaction, setClock } = setup()
  interaction.hover('faceLeft')
  setClock(9999)
  assert.deepEqual(interaction.tick(9999), [], '9.999 s is not a hover yet')

  setClock(10000)
  const events = interaction.tick(10000)
  const mood = events.find((event) => event.type === 'mood')
  assert.equal(mood.name, '悬停脸')
  assert.equal(mood.source, 'hover')
  const calls = interactionCallsFor(mood)
  assert.equal(calls[0].target, 'behavior')
  assert.equal(calls[1].target, 'renderer')
  assert.equal(calls[2].target, 'content')

  const line = interactionLineFor(content, '悬停脸')
  assert.ok(line)
  assert.equal(line.kind, 'hover')
  assert.equal(line.name, '悬停脸')

  setClock(12000)
  assert.deepEqual(interaction.tick(12000), [], 'already fired for this zone')
})

test('content: named lookup covers touch / hover / stroke and misses cleanly', () => {
  assert.equal(interactionLineFor(content, '戳脸').kind, 'touch')
  assert.equal(interactionLineFor(content, '摸头').kind, 'touch')
  assert.equal(interactionLineFor(content, '悬停头').kind, 'hover')
  assert.equal(interactionLineFor(content, '抚摸头2').kind, 'stroke')
  assert.equal(interactionLineFor(content, '不存在的反应'), null)
  assert.equal(interactionLineFor(null, '摸头'), null)
  assert.equal(pickNamedContent(content, 'touch', ''), null)
})
