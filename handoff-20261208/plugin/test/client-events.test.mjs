/**
 * S6b — client event wiring (pure half).
 *
 * Covers the seams `src/client.js` actually executes, without React or a DOM:
 *
 *   - tool/call → 开工 notice + 问候 mood, later calls → 思考, result → 完成 + nod
 *     (docs/port/METHOD.md §5.7, SLICES S6-AC1/AC2);
 *   - `live.done` → exactly one `turn/end` per settled turn (no duplicate 完成);
 *   - notice text resolution: the name-matched `events.txt` row, the event's own
 *     text, or the short fallback (there is no 思考 row in the content files);
 *   - the bridge's moods are real DeepFish moods the Behavior layer accepts;
 *   - the speaking director nods every 1.2–2.4 s and gestures every 5–9 s while
 *     `face.speaking` is true, and is silent otherwise;
 *   - bridge/speaking events reach the engine unchanged (mood, nod, gesture).
 *
 * Run:  cd plugin && node test/client-events.test.mjs
 * Pure Node: no DOM, no timers; time is injected through `at` / `tick(now)` and
 * the speaking director's clock is the `dtMs` argument.
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import {
  createEventBridge,
  createTurnEndGate,
  noticeLineFor,
  NOTICE_FALLBACKS,
  START_COOLDOWN_MS,
} from '../src/motion/v3/events.js'
import { createSpeakingDirector, SPEAKING_GESTURES } from '../src/motion/v3/speaking-director.js'
import { createContent } from '../src/motion/v3/content.js'
import { createBehavior } from '../src/motion/v3/behavior.js'
import { createEngine } from '../src/motion/v3/engine.js'
import { MOODS } from '../src/motion/v3/moods.js'
import { pickNamedContent } from '../src/stage.js'

const STEP = 1000 / 60

/** Deterministic PRNG (mulberry32) so a seed is all a test needs. */
function mulberry32(seed) {
  let a = seed >>> 0
  return function random() {
    a = (a + 0x6D2B79F5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

/** Feed one client event at `atMs` and drain the bridge at the same instant. */
function pump(bridge, atMs, event) {
  if (event) bridge.feed({ ...event, at: atMs })
  return bridge.tick(atMs)
}

/** The content instance the client shares with Behavior (fixed local noon). */
function makeContent() {
  return createContent({
    now: () => new Date(2026, 10, 21, 12, 0, 0).getTime(),
    random: mulberry32(5),
  })
}

test('wiring: first tool/call is 开工, later calls are 思考, result is 完成 + nod', () => {
  const bridge = createEventBridge({ now: () => 0 })

  // What the client's `tool` store effect feeds and then dispatches.
  assert.deepEqual(pump(bridge, 0, { type: 'tool/call', name: 'bash' }), [
    { type: 'notice', event: '开工' },
    { type: 'mood', name: '问候' },
  ])
  assert.deepEqual(pump(bridge, 1000, { type: 'tool/call', name: 'read' }), [
    { type: 'notice', event: '思考' },
    { type: 'mood', name: '思考' },
  ])
  assert.deepEqual(pump(bridge, 2000, { type: 'tool/result', name: 'read' }), [
    { type: 'notice', event: '完成' },
    { type: 'nod', size: 1 },
  ])
  // The 完成 nod is engine-shaped: engineEvent(event) can take it as-is.
  const nod = pump(bridge, 3000, { type: 'tool/call' })
    .find(event => event.type === 'nod') || null
  // Third quiet trigger was dropped, so the call behaviour is "nothing".
  assert.equal(nod, null)
})

test('wiring: live.done feeds exactly one turn/end per settled turn', () => {
  const gate = createTurnEndGate()
  const live = (done, seq, sessionId = 's1') => ({ sessionId, done, seq })

  // Mount: the store starts not-done.
  assert.equal(gate.feed(live(false, 0)), false)
  assert.equal(gate.feed(live(false, 1)), false, 'a streaming turn is not a turn end')
  assert.equal(gate.feed(live(true, 2)), true, 'done → one turn/end')
  // `live.done` stays true for every later event of the same turn.
  assert.equal(gate.feed(live(true, 3)), false)
  assert.equal(gate.feed(live(true, 4)), false)
  // The next turn clears done, then settles again.
  assert.equal(gate.feed(live(false, 5)), false)
  assert.equal(gate.feed(live(true, 6)), true, 'the next turn may end again')

  // Switching back to an already-settled session is remembered, not replayed.
  assert.equal(gate.feed(live(true, 7, 's2')), false)
  assert.equal(gate.feed(live(true, 8, 's2')), false)
  // A fresh session that is still streaming arms the edge normally.
  assert.equal(gate.feed(live(false, 9, 's3')), false)
  assert.equal(gate.feed(live(true, 10, 's3')), true)

  // `reset()` (session switch) forgets the edge; the next snapshot only primes.
  gate.reset()
  assert.equal(gate.feed(live(true, 11)), false)
  assert.equal(gate.feed(live(false, 12)), false)
  assert.equal(gate.feed(live(true, 13)), true)
})

test('wiring: one tool round = 开工 1 次 + 思考限流 + 完成 1 次 nod', () => {
  const bridge = createEventBridge({ now: () => 0 })
  const gate = createTurnEndGate()
  const notices = []
  const nods = []
  const drain = at => {
    for (const event of bridge.tick(at)) {
      if (event.type === 'notice') notices.push(event.event)
      if (event.type === 'nod') nods.push(event)
    }
  }

  // The live store starts mid-turn; the tool store then feeds call → call → result.
  assert.equal(gate.feed({ sessionId: 's1', done: false }), false)
  bridge.feed({ type: 'tool/call', at: 0 })
  drain(0)
  bridge.feed({ type: 'tool/call', at: 100 })
  drain(100)
  bridge.feed({ type: 'tool/result', at: 1000 })
  drain(1000)

  // The turn settles: the gate forwards exactly one turn/end, which must not
  // repeat the result's 完成.
  assert.equal(gate.feed({ sessionId: 's1', done: true }), true)
  bridge.feed({ type: 'turn/end', at: 1000 })
  drain(1000)
  assert.equal(gate.feed({ sessionId: 's1', done: true }), false, 'duplicate live.done must not re-feed turn/end')
  drain(2000)

  assert.deepEqual(notices, ['开工', '思考', '完成'], 'one turn produced one 开工/思考/完成 line each')
  assert.equal(nods.length, 1, 'a tool/result + turn/end pair must nod exactly once')
  assert.deepEqual(nods[0], { type: 'nod', size: 1 })
})

test('wiring: live.done is the turn/end alias the client relies on', () => {
  const bridge = createEventBridge({ now: () => 0 })
  // A direct feed (the client only ever forwards `turn/end`, but the alias is
  // what live-text settles with) must behave identically.
  assert.deepEqual(pump(bridge, 0, { type: 'live.done' }), [
    { type: 'notice', event: '完成' },
    { type: 'nod', size: 1 },
  ])
})

test('wiring: notice text comes from the name-matched events.txt row', () => {
  const content = makeContent()
  const random = mulberry32(11)

  for (const name of ['开工', '完成']) {
    const row = pickNamedContent(content, 'events', name, {}, random)
    assert.ok(row, `${name}: events.txt has no row`)
    assert.ok(row.text.trim(), `${name}: content row has no text`)
    assert.ok(row.cue, `${name}: content row has no Body DSL cue`)
    const line = noticeLineFor({ type: 'notice', event: name }, row)
    assert.equal(line.text, row.text)
    assert.equal(line.cue, row.cue)
    assert.ok(line.seconds > 0 && line.seconds < 10, `${name}: dwell ${line.seconds}`)
  }

  // There is no 思考 row: the fallback label keeps the bubble honest, and the
  // mood/cue side of the reaction still fires.
  assert.equal(pickNamedContent(content, 'events', '思考', {}, random), null)
  const fallback = noticeLineFor({ type: 'notice', event: '思考' }, null)
  assert.deepEqual(fallback, { text: NOTICE_FALLBACKS.思考, cue: null, seconds: null })
  assert.ok(fallback.text)

  // An event's own text wins over the content row (a Host hook can override).
  const overridden = noticeLineFor(
    { type: 'notice', event: '开工', text: '自定义台词' },
    { text: '内容台词', cue: '看过来', seconds: 3 },
  )
  assert.equal(overridden.text, '自定义台词')
  assert.equal(overridden.cue, '看过来', 'the cue is still performed')
  assert.equal(overridden.seconds, 3)

  // Nothing to say at all → null, so the client shows no empty bubble.
  assert.equal(noticeLineFor({ type: 'notice', event: '未知' }, null), null)
})

test('wiring: bridge moods are real mood recipes the Behavior layer holds', () => {
  assert.ok(MOODS.问候, 'missing 问候 mood')
  assert.ok(MOODS.思考, 'missing 思考 mood')

  const behavior = createBehavior({
    now: () => 0,
    random: mulberry32(3),
    content: makeContent(),
  })
  for (const name of ['问候', '思考']) {
    const events = behavior.handle({ type: 'mood', name })
    assert.ok(
      events.some(event => event.type === 'mood' && event.name === name),
      `${name} was not accepted by Behavior`,
    )
    // The held mood blocks an idle draw, so the reaction is not painted over.
    assert.equal(behavior.snapshot().activeMood?.name, name)
  }
})

test('wiring: speaking director nods/gestures while talking and is silent otherwise', () => {
  const director = createSpeakingDirector({ random: mulberry32(7) })
  const events = []
  let t = 0
  // The client passes `speaking: Number(face.speaking) > 0.05`.
  for (let i = 0; i < 200; i += 1) {
    t += 50
    events.push(...director.tick(50, { speaking: true }).map(event => ({ ...event, t })))
  }
  const nods = events.filter(event => event.type === 'nod')
  const gestures = events.filter(event => event.type === 'gesture')
  assert.ok(nods.length >= 3, `only ${nods.length} nods in 10 s`)
  assert.ok(gestures.length >= 1, 'no hand gesture while talking')
  for (const nod of nods) assert.ok(nod.size >= 0.6 && nod.size <= 1, `nod size ${nod.size}`)
  for (const gesture of gestures) assert.ok(SPEAKING_GESTURES.includes(gesture.name), `bad gesture ${gesture.name}`)
  // No nod/gesture stacking: at most one event per tick is enforced by the
  // module's own tests; here the shapes only need to be engine-compatible.
  for (let i = 1; i < nods.length; i += 1) {
    assert.ok(nods[i].t - nods[i - 1].t >= 1000, `nods ${nods[i].t - nods[i - 1].t} ms apart`)
    assert.ok(nods[i].t - nods[i - 1].t <= 2600, `nods ${nods[i].t - nods[i - 1].t} ms apart`)
  }

  // Stopping speech clears the clocks; the silence emits nothing.
  director.tick(50, { speaking: false })
  const quiet = []
  for (let i = 0; i < 200; i += 1) quiet.push(...director.tick(50, { speaking: false }))
  assert.deepEqual(quiet, [], 'the speaking director acted while silent')
})

test('wiring: bridge and speaking events reach the engine unchanged', () => {
  const engine = createEngine({ seed: 5 })

  // mood: the renderer's performanceEvent path does exactly this.
  engine.applyEvent({ type: 'mood', name: '问候' })
  assert.equal(engine.mood, '问候')

  // nod/gesture: the renderer's engineEvent path forwards the event object.
  const director = createSpeakingDirector({ random: mulberry32(9) })
  let applied = 0
  for (let i = 0; i < 400; i += 1) {
    for (const event of director.tick(STEP, { speaking: true })) {
      engine.applyEvent(event)
      applied += 1
    }
  }
  assert.ok(applied >= 2, `no speaking events reached the engine (${applied})`)
  const before = engine.snapshot().counts
  assert.ok(before.nodCount >= 2, `engine nodded ${before.nodCount} times`)
  assert.ok(engine.snapshot().hand.target, 'a speaking gesture never reached the hand lane')

  // The bridge's quiet window still gates a burst of tool calls.
  const bridge = createEventBridge({ now: () => 0 })
  let noticeable = 0
  for (let i = 0; i < 10; i += 1) {
    bridge.feed({ type: 'tool/call', at: i * 100 })
    noticeable += bridge.tick(i * 100).filter(event => event.type === 'notice').length
  }
  assert.equal(noticeable, 3, `开工 + two 思考 in ${START_COOLDOWN_MS / 1000} s, got ${noticeable}`)
})
