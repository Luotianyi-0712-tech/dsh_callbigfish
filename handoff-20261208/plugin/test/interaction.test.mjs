/**
 * S5 pure-layer tests — regions + interaction state machine.
 *
 * Run:  cd plugin && node test/interaction.test.mjs
 * Pure Node: no DOM, no renderer, no timers; the clock is injected.
 *
 * Covers the S5 acceptance points that do not need the browser:
 *   - one fixed point per region, alpha-mask misses, outfit band remapping;
 *   - single-tap reactions for all 11 zones;
 *   - same-side face ×3 → 戳脸 + 脸红 (direction mirrored);
 *   - body ×3 → lean, 4th → sway, 5th → basin;
 *   - legs ×2 → Clothes1 toggle, after cooldown ×2 → toggle back;
 *   - shoe ×1 → Clothes4 toggle, after cooldown → toggle back;
 *   - 5 total taps → basin; window expiry resets totals;
 *   - hover 10 s, 30 s cooldown, zone change restarts the timer;
 *   - priority conflict: 4th tap on a shoe does not sway, 5th reaches basin;
 *   - cooldown degradation: a second basin inside 8 s falls back to a tap;
 *   - drag returns a 0–1 sway intensity (no window physics).
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import {
  REGION_BANDS,
  REGION_NAMES,
  OUTFIT_REGION_FLAGS,
  flagsForOutfit,
  flagsFromClothes,
  pointInMask,
  regionAt,
} from '../src/motion/v3/regions.js'
import {
  BASIN_COOLDOWN_MS,
  CLICK_WINDOW_MS,
  FACE_BLUSH_MS,
  HOVER_COOLDOWN_MS,
  HOVER_MS,
  createInteraction,
  swayIntensityFor,
} from '../src/motion/v3/interaction.js'

const BOUNDS = Object.freeze({ x: 100, y: 100, width: 200, height: 400 })
const at = (u, v) => ({ x: BOUNDS.x + u * BOUNDS.width, y: BOUNDS.y + v * BOUNDS.height })

/** Fresh state machine with a hand-cranked clock. */
function setup(options = {}) {
  let clock = 0
  const interaction = createInteraction({ now: () => clock, ...options })
  return {
    interaction,
    now: () => clock,
    advance(ms) {
      clock += ms
      return clock
    },
    tap(zone) {
      return interaction.tap(zone)
    },
  }
}

const actionsOf = (events) => events.filter((event) => event.type !== 'tap')
const findByType = (events, type) => events.find((event) => event.type === type)
const namesOf = (events) => events.map((event) => event.name).filter(Boolean)

/* ------------------------------------------------------------------ */
/* regions                                                             */
/* ------------------------------------------------------------------ */

test('regions: every band resolves one fixed point; left/right split at u=0.5', () => {
  assert.deepEqual(REGION_NAMES, [
    'head', 'faceLeft', 'faceRight', 'handLeft', 'handRight',
    'body', 'skirt', 'legLeft', 'legRight', 'shoe', 'tail',
  ])
  assert.ok(Object.isFrozen(REGION_BANDS))

  const cases = [
    [0.5, 0.05, 'head'],
    [0.25, 0.25, 'faceLeft'],
    [0.75, 0.25, 'faceRight'],
    [0.25, 0.45, 'handLeft'],
    [0.75, 0.45, 'handRight'],
    [0.5, 0.6, 'body'],
    [0.5, 0.73, 'skirt'],
    [0.4, 0.85, 'legLeft'],
    [0.6, 0.85, 'legRight'],
    [0.4, 0.97, 'shoe'],
    [0.62, 0.97, 'shoe'],
  ]
  for (const [u, v, expected] of cases) {
    assert.equal(regionAt(at(u, v), BOUNDS), expected, `(${u}, ${v})`)
  }

  // The tail peeks out on both lower flanks and beats the band underneath.
  assert.equal(regionAt(at(0.1, 0.75), BOUNDS), 'tail')
  assert.equal(regionAt(at(0.9, 0.75), BOUNDS), 'tail')
  // ... but not above the tail band.
  assert.equal(regionAt(at(0.1, 0.4), BOUNDS), 'handLeft')
})

test('regions: long skirt covers body/legs and a tucked tail becomes skirt', () => {
  const body = at(0.5, 0.6)
  const leg = at(0.4, 0.85)
  const tail = at(0.1, 0.75)

  assert.equal(regionAt(tail, BOUNDS, { tailOff: true }), 'skirt')
  assert.equal(regionAt(tail, BOUNDS, { outfit: 'P3' }), 'skirt')
  assert.equal(regionAt(tail, BOUNDS, { outfit: 'P1' }), 'tail')

  assert.equal(regionAt(body, BOUNDS, { longSkirt: true }), 'skirt')
  assert.equal(regionAt(leg, BOUNDS, { longSkirt: true }), 'skirt')
  assert.equal(regionAt(leg, BOUNDS, { outfit: 'P3' }), 'skirt')
  assert.equal(regionAt(leg, BOUNDS, { outfit: 'P1' }), 'legLeft')
  // Shoes and hands are never remapped by the skirt.
  assert.equal(regionAt(at(0.4, 0.97), BOUNDS, { outfit: 'P3' }), 'shoe')
  assert.equal(regionAt(at(0.25, 0.45), BOUNDS, { outfit: 'P3' }), 'handLeft')

  // Explicit booleans win over the outfit id.
  assert.equal(regionAt(tail, BOUNDS, { outfit: 'P3', tailOff: false }), 'tail')
  assert.equal(regionAt(leg, BOUNDS, { outfit: 'P3', longSkirt: false }), 'legLeft')
})

test('regions: clothes parameters map to flags and drive regionAt', () => {
  assert.deepEqual(flagsForOutfit('P3'), { longSkirt: true, tailOff: true })
  assert.deepEqual(flagsForOutfit('P1'), { longSkirt: false, tailOff: false })
  assert.deepEqual(flagsForOutfit('nope'), {})
  assert.deepEqual(flagsFromClothes({ Clothes1: 0 }), { longSkirt: true })
  assert.deepEqual(flagsFromClothes({ Clothes5: 0 }), { tailOff: true })
  assert.deepEqual(flagsFromClothes({ Clothes1: 1, Clothes5: 1 }), {
    longSkirt: false,
    tailOff: false,
  })

  const tail = at(0.1, 0.75)
  assert.equal(regionAt(tail, BOUNDS, { clothes: { Clothes1: 0, Clothes5: 1 } }), 'tail')
  assert.equal(regionAt(tail, BOUNDS, { clothes: { Clothes1: 0, Clothes5: 0 } }), 'skirt')
  assert.equal(regionAt(at(0.4, 0.85), BOUNDS, { clothes: { Clothes1: 0 } }), 'skirt')
})

test('regions: optional alpha mask rejects transparent points', () => {
  const width = 20
  const height = 40
  const opaque = { width, height, alpha: new Array(width * height).fill(255) }
  const blank = { width, height, alpha: new Array(width * height).fill(0) }
  const head = at(0.5, 0.05)

  assert.equal(regionAt(head, BOUNDS, { mask: opaque }), 'head')
  assert.equal(regionAt(head, BOUNDS, { mask: blank }), null)
  assert.equal(pointInMask(opaque, head, BOUNDS), true)
  assert.equal(pointInMask(blank, head, BOUNDS), false)

  // Threshold is honored (mask alpha 10 passes only a <=10 threshold).
  const faint = { width, height, alpha: new Array(width * height).fill(10) }
  assert.equal(regionAt(head, BOUNDS, { mask: faint }), null)
  assert.equal(regionAt(head, BOUNDS, { mask: faint, alphaThreshold: 5 }), 'head')

  // Outside the model rect is a miss even with a fully opaque mask.
  assert.equal(regionAt({ x: 99, y: 200 }, BOUNDS, { mask: opaque }), null)
  assert.equal(regionAt({ x: 301, y: 200 }, BOUNDS), null)
})

test('regions: flags are frozen data, not call-time state', () => {
  assert.ok(Object.isFrozen(OUTFIT_REGION_FLAGS))
  assert.ok(Object.isFrozen(OUTFIT_REGION_FLAGS.P3))
})

/* ------------------------------------------------------------------ */
/* single taps                                                         */
/* ------------------------------------------------------------------ */

test('interaction: one tap per zone produces its own reaction', () => {
  const cases = [
    ['head', { type: 'mood', name: '摸头' }],
    ['faceLeft', { type: 'mood', name: '戳脸', direction: 'right', pushed: true }],
    ['faceRight', { type: 'mood', name: '戳脸', direction: 'left', pushed: true }],
    ['handLeft', { type: 'gesture', name: 'wave_hi' }],
    ['handRight', { type: 'gesture', name: 'wave_hi' }],
    ['body', { type: 'mood', name: '开心' }],
    ['skirt', { type: 'mood', name: '护裙' }],
    ['legLeft', { type: 'mood', name: '害羞' }],
    ['legRight', { type: 'mood', name: '害羞' }],
    ['shoe', { type: 'outfit', name: 'Clothes4', value: 1, previous: 0 }],
    ['tail', { type: 'mood', name: '震惊' }],
  ]

  for (const [zone, expected] of cases) {
    const h = setup()
    const events = h.tap(zone)
    const tap = events[0]
    assert.equal(tap.type, 'tap', zone)
    assert.equal(tap.zone, zone, zone)
    assert.equal(tap.count, 1, zone)
    assert.equal(tap.total, 1, zone)

    const action = findByType(events, expected.type)
    assert.ok(action, `${zone}: missing ${expected.type} action (${namesOf(events)})`)
    for (const [key, value] of Object.entries(expected)) {
      assert.equal(action[key], value, `${zone}: ${key}`)
    }
  }

  const h = setup()
  assert.deepEqual(h.tap('nope'), [])
  assert.equal(h.interaction.snapshot().total, 0)
})

/* ------------------------------------------------------------------ */
/* multi-tap priority                                                  */
/* ------------------------------------------------------------------ */

test('face: three taps on the same cheek blush, mirror the head, leave total alone', () => {
  const h = setup()
  h.tap('faceLeft')
  h.advance(100)
  h.tap('faceLeft')
  h.advance(100)
  const events = h.tap('faceLeft')

  const mood = findByType(events, 'mood')
  assert.equal(mood.name, '戳脸')
  assert.equal(mood.direction, 'right') // left cheek → head to the viewer's right
  assert.equal(mood.pushed, true)
  assert.equal(mood.count, 3)
  assert.equal(mood.priority, 2)

  const flash = findByType(events, 'flash')
  assert.equal(flash.name, '脸红')
  assert.equal(flash.ms, FACE_BLUSH_MS)
  assert.equal(flash.zone, 'faceLeft')

  // 3 total taps must not steal the 5-tap basin.
  assert.equal(findByType(events, 'tap').total, 3)
  assert.ok(!namesOf(events).includes('挨打'))
})

test('body: 3rd tap leans, 4th sways without clearing total, 5th hits the basin', () => {
  const h = setup()
  h.tap('body')
  h.advance(100)
  h.tap('body')
  h.advance(100)

  const third = h.tap('body')
  const lean = findByType(third, 'mood')
  assert.equal(lean.name, 'lean_in')
  assert.equal(lean.count, 3)
  assert.equal(lean.priority, 3)

  h.advance(100)
  const fourth = h.tap('body')
  const sway = findByType(fourth, 'mood')
  assert.equal(sway.name, 'sway')
  assert.equal(sway.priority, 6)
  assert.equal(findByType(fourth, 'tap').total, 4)

  h.advance(100)
  const fifth = h.tap('body')
  const basin = findByType(fifth, 'mood')
  assert.equal(basin.name, '挨打')
  assert.equal(basin.priority, 1)
  assert.equal(findByType(fifth, 'tap').total, 5)
  assert.ok(!namesOf(fifth).includes('sway'))

  // The basin clears every counter.
  const state = h.interaction.snapshot()
  assert.equal(state.total, 0)
  assert.equal(state.counts.body, 0)
})

test('legs: two taps toggle Clothes1, after the cooldown two more toggle it back', () => {
  const h = setup()
  h.tap('legLeft')
  h.advance(100)
  const second = h.tap('legLeft')
  const firstToggle = findByType(second, 'outfit')
  assert.equal(firstToggle.name, 'Clothes1')
  assert.equal(firstToggle.value, 0) // long skirt
  assert.equal(firstToggle.previous, 1)
  assert.equal(firstToggle.count, 2)
  assert.equal(h.interaction.snapshot().outfit.Clothes1, 0)

  h.advance(1500) // cooldown is inclusive: exactly 1.5 s is allowed
  h.tap('legRight')
  h.advance(100)
  const fourth = h.tap('legLeft')
  const secondToggle = findByType(fourth, 'outfit')
  assert.equal(secondToggle.name, 'Clothes1')
  assert.equal(secondToggle.value, 1) // back to the short skirt
  assert.equal(secondToggle.previous, 0)
  assert.equal(secondToggle.count, 2)
  assert.equal(h.interaction.snapshot().outfit.Clothes1, 1)

  // Legs are a region action, so the 4th total tap must not become a sway.
  assert.ok(!namesOf(fourth).includes('sway'))
})

test('shoe: one tap takes the shoes off, after the cooldown one tap puts them on', () => {
  const h = setup()
  const first = h.tap('shoe')
  const off = findByType(first, 'outfit')
  assert.equal(off.name, 'Clothes4')
  assert.equal(off.value, 1)
  assert.equal(off.previous, 0)
  assert.equal(off.priority, 5)

  h.advance(1499)
  const early = h.tap('shoe') // still cooling → no toggle and no sway fallback
  assert.equal(findByType(early, 'outfit'), undefined)
  assert.equal(findByType(early, 'tap').total, 2)

  h.advance(1)
  const second = h.tap('shoe')
  const on = findByType(second, 'outfit')
  assert.equal(on.name, 'Clothes4')
  assert.equal(on.value, 0)
  assert.equal(on.previous, 1)
  assert.equal(h.interaction.snapshot().outfit.Clothes4, 0)
})

test('total: five taps in the window hit the basin regardless of zone', () => {
  const h = setup()
  const zones = ['head', 'faceRight', 'handLeft', 'body', 'tail']
  let last = []
  for (const zone of zones) {
    h.advance(50)
    last = h.tap(zone)
  }
  const mood = findByType(last, 'mood')
  assert.equal(mood.name, '挨打')
  assert.equal(findByType(last, 'tap').total, 5)
})

test('window: taps older than 2.5 s stop counting after a tick', () => {
  const h = setup()
  h.tap('body')
  h.advance(100)
  h.tap('body')
  assert.equal(h.interaction.snapshot().counts.body, 2)

  h.advance(CLICK_WINDOW_MS + 1)
  h.interaction.tick(h.now())
  assert.equal(h.interaction.snapshot().total, 0)

  const events = h.tap('body')
  assert.equal(findByType(events, 'tap').total, 1)
  assert.equal(findByType(events, 'mood').name, '开心')
  assert.ok(!namesOf(events).includes('lean_in'))
})

/* ------------------------------------------------------------------ */
/* hover                                                               */
/* ------------------------------------------------------------------ */

test('hover: 10 s on one zone reacts once, then a 30 s cooldown applies', () => {
  const h = setup()
  h.interaction.hover('head')
  h.advance(HOVER_MS - 1)
  assert.deepEqual(h.interaction.tick(h.now()), [])

  h.advance(1)
  const events = h.interaction.tick(h.now())
  const mood = findByType(events, 'mood')
  assert.equal(mood.name, '悬停头')
  assert.equal(mood.zone, 'head')
  const notice = findByType(events, 'notice')
  assert.equal(notice.name, 'hover')
  assert.equal(notice.zone, 'head')

  // Staying on the same zone does not fire twice.
  h.advance(1000)
  assert.deepEqual(h.interaction.tick(h.now()), [])

  // Leave and come back inside the 30 s cooldown: no reaction.
  h.interaction.hover(null)
  h.advance(1000)
  h.interaction.hover('head')
  h.advance(HOVER_MS)
  assert.deepEqual(h.interaction.tick(h.now()), [])

  // Once the cooldown is over the 10 s timer fires again.
  h.advance(HOVER_COOLDOWN_MS - (h.now() - 10000))
  const again = h.interaction.tick(h.now())
  assert.equal(findByType(again, 'mood').name, '悬停头')
})

test('hover: changing zone restarts the 10 s timer', () => {
  const h = setup()
  h.interaction.hover('head')
  h.advance(5000)
  h.interaction.hover('faceRight')
  h.advance(5000)
  assert.deepEqual(h.interaction.tick(h.now()), [])

  h.advance(5000)
  const events = h.interaction.tick(h.now())
  assert.equal(findByType(events, 'mood').name, '悬停脸')
})

/* ------------------------------------------------------------------ */
/* priority conflicts and cooldown degradation                         */
/* ------------------------------------------------------------------ */

test('priority: after body x3 the 4th tap on a shoe outfits instead of swaying, 5th is the basin', () => {
  const h = setup()
  h.tap('body')
  h.advance(100)
  h.tap('body')
  h.advance(100)
  h.tap('body') // lean_in
  h.advance(100)

  const fourth = h.tap('shoe')
  assert.equal(findByType(fourth, 'tap').total, 4)
  const outfit = findByType(fourth, 'outfit')
  assert.equal(outfit.name, 'Clothes4')
  assert.ok(!namesOf(fourth).includes('sway'))
  assert.ok(!namesOf(fourth).includes('挨打'))

  h.advance(100)
  const fifth = h.tap('head')
  assert.equal(findByType(fifth, 'tap').total, 5)
  assert.equal(findByType(fifth, 'mood').name, '挨打')
})

test('cooldown: a second basin inside 8 s degrades to a single reaction', () => {
  const h = setup()
  for (let i = 0; i < 5; i += 1) {
    h.advance(50)
    h.tap('head')
  }
  h.advance(50)
  assert.ok(h.now() < BASIN_COOLDOWN_MS + 250)

  let fifth = []
  for (let i = 0; i < 5; i += 1) {
    h.advance(50)
    fifth = h.tap('head')
  }
  const mood = findByType(fifth, 'mood')
  assert.equal(mood.name, '摸头')
  assert.equal(mood.degraded, 'basin')
  assert.ok(!namesOf(fifth).includes('挨打'))
})

/* ------------------------------------------------------------------ */
/* drag                                                                */
/* ------------------------------------------------------------------ */

test('drag: start/end notices carry a 0–1 sway intensity, not window physics', () => {
  const h = setup()
  assert.deepEqual(h.interaction.dragEnd({ dx: 10 }), []) // not dragging yet

  const start = h.interaction.dragStart({ zone: 'head' })
  assert.equal(start[0].type, 'notice')
  assert.equal(start[0].name, 'dragStart')
  assert.equal(h.interaction.snapshot().dragging, true)

  h.advance(100)
  const end = h.interaction.dragEnd({ dx: 120, dy: 0, durationMs: 1000 })
  const notice = end[0]
  assert.equal(notice.type, 'notice')
  assert.equal(notice.name, 'dragEnd')
  assert.equal(notice.intensity, 0.5)
  assert.equal(notice.sway, 0.5)
  assert.equal(h.interaction.snapshot().dragging, false)

  assert.equal(swayIntensityFor({ distance: 0 }), 0)
  assert.equal(swayIntensityFor({ distance: 240 }), 1)
  assert.equal(swayIntensityFor({ distance: 900 }), 1)
  assert.equal(swayIntensityFor({ dx: 3, dy: 4 }), 5 / 240)
  // A fast flick reaches the same intensity with less distance.
  assert.ok(Math.abs(swayIntensityFor({ distance: 120, durationMs: 100 }) - 1200 / 1800) < 1e-9)
})
