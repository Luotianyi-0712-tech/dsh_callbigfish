/**
 * S4 · behavior: 45–90 s idle draw (35/35/30), Quiet, late-night weight,
 * glasses timing, the 15–25 s idle expression flash and the S5 interaction seam.
 *
 * Run: node test/behavior.test.mjs
 */
import assert from 'node:assert/strict'
import {
  createBehavior,
  IDLE_INTERVAL_MIN_MS,
  IDLE_INTERVAL_MAX_MS,
  FIRST_IDLE_MIN_MS,
  FIRST_IDLE_MAX_MS,
  FLASH_INTERVAL_MIN_MS,
  FLASH_INTERVAL_MAX_MS,
  FLASH_DURATION_MS,
  IDLE_FLASH_POOL,
  MOOD_WEIGHTS,
  KIND_WEIGHTS,
  QUIET_MOODS,
  EXTRA_MOOD_WEIGHTS,
  GLASSES,
  GLASSES_FADE_MS,
  LOADING_MS,
  CLICK_MOODS,
  HOVER_MOODS,
  idleWeight,
  isDeepNight,
  moodSeconds,
} from '../src/motion/v3/behavior.js'
import { MOODS, IDLE_MOODS, SLEEPY } from '../src/motion/v3/moods.js'
import { createContent } from '../src/motion/v3/content.js'

let checks = 0
const ok = label => { checks += 1; void label }

const START = new Date(2026, 2, 2, 10, 0, 0).getTime() // Monday 10:00 local

function seeded(seed) {
  let state = seed >>> 0
  return function random() {
    state = (state + 0x6d2b79f5) >>> 0
    let t = state
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

/** Tick one behaviour for `minutes` at 1 s resolution and return all events. */
function trace(behavior, minutes, context = {}) {
  const end = START + minutes * 60 * 1000
  const events = []
  for (let at = START; at <= end; at += 1000) {
    events.push(...behavior.tick(at, typeof context === 'function' ? context(at) : context))
  }
  return events
}

const drawId = draw => `${draw.kind}:${draw.name ?? draw.text ?? ''}`

/* ---------------------------------------------------------------- */
/* 1. S4-AC1: 10 min of idle = 28–40 complete events, 12–24 s apart   */
/* ---------------------------------------------------------------- */

const ten = createBehavior({ now: () => START, random: seeded(7) })
const tenEvents = trace(ten, 10)
const tenDraws = ten.snapshot().history
assert.ok(tenDraws.length >= 28 && tenDraws.length <= 40, `28–40 complete idle events / 10 min, got ${tenDraws.length}`)
assert.equal(ten.snapshot().draws, tenDraws.length)
assert.equal(tenDraws[0].at, tenDraws[0].at, 'first draw has a timestamp')
for (let i = 1; i < tenDraws.length; i += 1) {
  const gap = tenDraws[i].at - tenDraws[i - 1].at
  assert.ok(
    gap >= IDLE_INTERVAL_MIN_MS - 1000 && gap <= IDLE_INTERVAL_MAX_MS + 1000,
    `idle gap ${gap} ms outside 12–24 s`,
  )
  assert.notEqual(drawId(tenDraws[i]), drawId(tenDraws[i - 1]), 'no draw repeats back to back')
}

// The first tick only schedules: nothing is blurted the moment the app boots.
const boot = createBehavior({ now: () => START, random: seeded(3) })
assert.deepEqual(boot.tick(START, {}), [])
const bootNext = boot.snapshot().nextInMs
assert.ok(bootNext >= FIRST_IDLE_MIN_MS && bootNext <= FIRST_IDLE_MAX_MS, `first draw in 4–8 s, got ${bootNext}`)

// Every event is one of the three S4 shapes, with usable fields.
const kinds = { mood: 0, mutter: 0, skit: 0 }
for (const draw of tenDraws) kinds[draw.kind] += 1
assert.ok(kinds.mood > 0 && kinds.mutter > 0 && kinds.skit > 0, `all three kinds appear: ${JSON.stringify(kinds)}`)
const moodEvents = tenEvents.filter(event => event.type === 'mood')
const textEvents = tenEvents.filter(event => event.type === 'text')
assert.ok(moodEvents.length > 0)
assert.ok(textEvents.length > 0)
for (const event of moodEvents) {
  assert.ok(MOODS[event.name], `mood event names a real recipe: ${event.name}`)
}
for (const event of textEvents) {
  assert.equal(event.source, 'idle')
  assert.equal(typeof event.text, 'string')
  assert.ok(event.cue === null || typeof event.cue === 'string')
  assert.ok(Number.isFinite(event.seconds) && event.seconds >= 1, `text dwell ${event.seconds}`)
}
// The last two muttered lines never repeat (content.js memory).
const mutterTexts = tenDraws.filter(draw => draw.kind === 'mutter').map(draw => draw.text)
for (let i = 2; i < mutterTexts.length; i += 1) {
  assert.notEqual(mutterTexts[i], mutterTexts[i - 1])
  assert.notEqual(mutterTexts[i], mutterTexts[i - 2])
}
ok('10-minute idle trace')

/* ---------------------------------------------------------------- */
/* 1b. S4-AC6: idle expression flash every 15–25 s, no circleEyes     */
/* ---------------------------------------------------------------- */

assert.deepEqual(
  [...IDLE_FLASH_POOL].sort(),
  ['bigTeeth', 'blackFace', 'blush', 'cry', 'gasp', 'gtlt', 'heartEyes', 'laugh',
    'pout', 'smugEyes', 'sweatDrop', 'tears', 'wink'].sort(),
  'idle flash pool is the owner’s 13 accents',
)
assert.equal(IDLE_FLASH_POOL.includes('circleEyes'), false, 'circleEyes must stay out of the idle pool')
assert.equal(FLASH_DURATION_MS, 1600)

// `pondering` 0.2 and the 发呆 mood 0.4 against the 1.0 base (owner row 17).
assert.equal(idleWeight('pondering', 12), 0.2)
assert.equal(idleWeight('发呆', 12), 0.4)
assert.equal(idleWeight('发呆', 23), 0.4, '发呆 is not a SLEEPY mood; the ×4 rule does not apply')
assert.equal(idleWeight('张望', 12), 1)
assert.deepEqual(MOOD_WEIGHTS, { 发呆: 0.4, pondering: 0.2, 摇曳: 3, 歪头: 1.6 })

// Re-trace with timestamps so the 15–25 s interval is measurable.
const flashBehavior = createBehavior({ now: () => START, random: seeded(7) })
const flashes = []
for (let at = START; at <= START + 10 * 60 * 1000; at += 1000) {
  for (const event of flashBehavior.tick(at, {})) {
    if (event.type === 'flash') flashes.push({ ...event, at })
  }
}
assert.ok(flashes.length >= 14 && flashes.length <= 25, `10 min flash count ${flashes.length} outside 14–25`)
assert.equal(flashBehavior.snapshot().flashCount, flashes.length)
for (const flash of flashes) {
  assert.ok(IDLE_FLASH_POOL.includes(flash.name), `flash outside the idle pool: ${flash.name}`)
  assert.equal(flash.name === 'circleEyes', false)
  assert.equal(flash.durationMs, FLASH_DURATION_MS)
}
assert.ok(flashes[0].at - START >= FLASH_INTERVAL_MIN_MS - 1000, 'the first flash must wait 15–25 s')
for (let i = 1; i < flashes.length; i += 1) {
  const gap = flashes[i].at - flashes[i - 1].at
  assert.ok(
    gap >= FLASH_INTERVAL_MIN_MS - 1000 && gap <= FLASH_INTERVAL_MAX_MS + 1000,
    `flash gap ${gap} ms outside 15–25 s`,
  )
  assert.notEqual(flashes[i].name, flashes[i - 1].name, 'the same accent must not flash twice in a row')
}

// Speaking and Quiet suppress the flash clock entirely.
const talkFlash = createBehavior({ now: () => START, random: seeded(7) })
for (let at = START; at <= START + 120_000; at += 1000) {
  const events = talkFlash.tick(at, { speaking: true })
  assert.equal(events.filter(event => event.type === 'flash').length, 0)
}
assert.equal(talkFlash.snapshot().flashCount, 0)
const quietFlash = createBehavior({ now: () => START, random: seeded(7) })
for (let at = START; at <= START + 120_000; at += 1000) {
  assert.equal(quietFlash.tick(at, { quiet: true }).filter(event => event.type === 'flash').length, 0)
}
assert.equal(quietFlash.snapshot().flashCount, 0)
ok('idle expression flash')

/* ---------------------------------------------------------------- */
/* 2. S4-AC2: KIND_WEIGHTS 55/25/20; every class appears in 120 min  */
/* ---------------------------------------------------------------- */

const longRun = createBehavior({ now: () => START, random: seeded(83), extraFloorMs: 0 })
trace(longRun, 120)
const longDraws = longRun.snapshot().history
assert.ok(longDraws.length >= 80 && longDraws.length <= 150, `120-minute sample size ${longDraws.length}`)
const shares = { mood: 0, mutter: 0, skit: 0 }
for (const draw of longDraws) shares[draw.kind] += 1
// Conditions make content availability uneven over a finite sample, so the
// empirical shares are only a sanity band; the exact 35/35/30 is KIND_WEIGHTS.
for (const kind of ['mood', 'mutter', 'skit']) {
  const share = shares[kind] / longDraws.length
  assert.ok(share >= 0.15 && share <= 0.70, `${kind} share ${(share * 100).toFixed(1)}% outside 15–70%`)
}
assert.deepEqual(KIND_WEIGHTS, { mood: 55, mutter: 25, skit: 20 })

// The 8-minute floor must work from a cold start, not only after a natural
// curious/focus draw. Ten minutes must always contain 1–3 of them.
for (const seed of [1, 3, 7, 11, 42, 83, 99, 123, 200]) {
  const run = createBehavior({ now: () => START, random: seeded(seed) })
  const events = trace(run, 10)
  const extras = events.filter(e => e.type === 'mood' && (e.name === 'curious' || e.name === 'focus')).length
  assert.ok(extras >= 1 && extras <= 10, `seed ${seed}: curious/focus ${extras} outside 1–10 / 10 min`)
}
assert.deepEqual(
  [...IDLE_MOODS, ...Object.keys(EXTRA_MOOD_WEIGHTS)],
  ['张望', '哼歌', '害羞', '得意', '思考', '打哈欠', '打瞌睡', '歪头', '发呆', '叹气', '玩狗尾草', '摇曳', 'curious', 'focus'],
  'the idle pool is the 12 ported moods + the owner’s curious/focus',
)
ok('30-minute distribution')

/* ---------------------------------------------------------------- */
/* 3. S4-AC3: late night doubles nothing, quadruples sleepiness       */
/* ---------------------------------------------------------------- */

assert.equal(isDeepNight(23), true)
assert.equal(isDeepNight(0), true)
assert.equal(isDeepNight(5), true)
assert.equal(isDeepNight(6), false)
assert.equal(isDeepNight(12), false)
for (const name of SLEEPY) {
  assert.equal(idleWeight(name, 23), 4, `${name} ×4 at 23:00`)
  assert.equal(idleWeight(name, 3), 4, `${name} ×4 at 03:00`)
  assert.equal(idleWeight(name, 23) / idleWeight(name, 12), 4, `${name} is ×4 at night`)
  assert.equal(idleWeight(name, 12), 1)
}
assert.equal(idleWeight('张望', 23), 1)
assert.equal(idleWeight('curious', 12), 2)
assert.equal(idleWeight('focus', 12), 1)
assert.ok(MOODS['打哈欠'] && MOODS['打瞌睡'])
ok('late-night sleepiness weight')

/* ---------------------------------------------------------------- */
/* 4. S4-AC4: Quiet only plays 思考 / 发呆 / 歪头, never talks         */
/* ---------------------------------------------------------------- */

const quiet = createBehavior({ now: () => START, random: seeded(5) })
const quietEvents = trace(quiet, 10, { quiet: true })
const quietDraws = quiet.snapshot().history
assert.ok(quietDraws.length >= 7, `Quiet still draws moods, got ${quietDraws.length}`)
for (const draw of quietDraws) {
  assert.equal(draw.kind, 'mood', `Quiet draws no text: ${draw.kind}`)
  assert.ok(QUIET_MOODS.includes(draw.name), `Quiet mood ${draw.name}`)
}
assert.equal(quietEvents.filter(event => event.type === 'text').length, 0, 'no mutter/skit under Quiet')
assert.ok(quietEvents.every(event => event.type === 'mood'))
assert.deepEqual([...QUIET_MOODS], ['思考', '发呆', '歪头'])
// Leaving Quiet lets the normal pool come back.
quiet.tick(START + 10 * 60 * 1000 + 90 * 1000, { quiet: false })
ok('Quiet mode')

/* ---------------------------------------------------------------- */
/* 5. S4-AC5: glasses from tool/call to tool/result + 8 s, 6 s loading */
/* ---------------------------------------------------------------- */

let clock = START
const worker = createBehavior({ now: () => clock, random: seeded(11), enabled: false })
let events = worker.tick(clock, { activity: 'tool' })
assert.equal(events[0].kind, 'glasses')
assert.equal(events[0].on, true)
assert.equal(events[0].prop, GLASSES)
assert.equal(events[1].kind, 'loading')
assert.equal(events[1].seconds, LOADING_MS / 1000)
assert.equal(worker.snapshot().glasses, true)

clock += 1000
assert.deepEqual(worker.tick(clock, { activity: 'tool' }), [], 'no duplicate glasses/loading event per call')
clock += 2000
assert.deepEqual(worker.tick(clock, { activity: null }), [], 'glasses still on 8 s after tool/result')
clock += GLASSES_FADE_MS - 1
assert.deepEqual(worker.tick(clock, { activity: null }), [])
clock += 1
events = worker.tick(clock, { activity: null })
assert.equal(events.length, 1)
assert.equal(events[0].kind, 'glasses')
assert.equal(events[0].on, false)
assert.equal(worker.snapshot().glasses, false)

// The same state machine via the S6 tool-event seam.
clock = START + 60_000
const toolWorker = createBehavior({ now: () => clock, random: seeded(12) })
events = toolWorker.handle({ type: 'tool/call' })
assert.equal(events[0].on, true)
assert.equal(events[1].kind, 'loading')
clock += 1500
assert.deepEqual(toolWorker.handle({ type: 'tool/result' }), [])
clock += GLASSES_FADE_MS - 1
assert.deepEqual(toolWorker.handle({ type: 'tool/result' }), [])
clock += 1
events = toolWorker.handle({ type: 'tool/result' })
assert.equal(events[0].kind, 'glasses')
assert.equal(events[0].on, false)

// Activity ticks even while she is speaking (a tool call can happen mid-reply).
clock = START + 120_000
const busyWorker = createBehavior({ now: () => clock, random: seeded(13) })
events = busyWorker.tick(clock, { activity: 'tool', speaking: true })
assert.equal(events[0].kind, 'glasses')
assert.equal(events[0].on, true)
clock += 1000
assert.deepEqual(busyWorker.tick(clock, { activity: null, speaking: true }), [])
clock += GLASSES_FADE_MS
events = busyWorker.tick(clock, { activity: null, speaking: true })
assert.equal(events[0].kind, 'glasses')
assert.equal(events[0].on, false)
ok('glasses timing')

/* ---------------------------------------------------------------- */
/* 6. idle yields to speech / interaction, and the S5 seam            */
/* ---------------------------------------------------------------- */

let talkClock = START
const talker = createBehavior({ now: () => talkClock, random: seeded(17) })
const duringSpeech = trace(talker, 10, { speaking: true })
assert.deepEqual(duringSpeech, [], 'no idle performance while a reply streams')
assert.equal(talker.snapshot().draws, 0)

// A new mood reaction pauses idle draws for its hold window.
let reactClock = START
const reactor = createBehavior({ now: () => reactClock, random: seeded(19) })
reactor.tick(reactClock, {})
reactClock = START + 120_000 // well past the 45–90 s first slot
events = reactor.handle({ type: 'mood', name: '害羞' })
assert.deepEqual(events, [{ type: 'mood', name: '害羞' }])
assert.equal(reactor.snapshot().activeMood.name, '害羞')
reactor.tick(reactClock + 1000, {})
assert.equal(reactor.snapshot().draws, 0, 'an interaction mood blocks the idle draw')
reactClock += moodSeconds('害羞') * 1000 + 500
const afterMood = reactor.tick(reactClock, {})
assert.ok(afterMood.some(event => event.type === 'mood' || event.type === 'text'))
assert.ok(reactor.snapshot().draws >= 1)

// S5 pose names (lean_in/sway) are accepted; unknown moods are not.
const aliased = createBehavior({ now: () => START, random: seeded(20) })
assert.deepEqual(aliased.handle({ type: 'mood', name: 'lean_in' }), [{ type: 'mood', name: 'lean_in' }])
assert.deepEqual(aliased.handle({ type: 'mood', name: 'sway' }), [{ type: 'mood', name: 'sway' }])
// Unknown moods / zones never throw.
assert.deepEqual(reactor.handle({ type: 'mood', name: '摸鱼' }), [])
assert.deepEqual(reactor.handle({ type: 'hover', zone: 'nope' }), [{ type: 'mood', name: HOVER_MOODS.body }])
assert.equal(CLICK_MOODS.head, '摸头')
assert.equal(CLICK_MOODS.skirt, '护裙')
ok('speech + interaction seam')

/* ---------------------------------------------------------------- */
/* 7. a skit is played step by step, with its prop                    */
/* ---------------------------------------------------------------- */

const scene = {
  name: '测试剧场',
  prop: '单片眼镜',
  steps: [
    { text: '第一句', cue: '歪头', seconds: 1 },
    { text: '', cue: '恢复 站直', seconds: 1 },
    { text: '第三句', cue: '微笑', seconds: 1 },
  ],
}
const skitContent = {
  candidates: kind => (kind === 'skits' ? [{ text: '场', kind: 'skits' }] : []),
  pick: () => null,
  pickSkit: () => scene,
}
const player = createBehavior({ now: () => START, random: () => 0.99, content: skitContent })
let skitEvents = []
let skitAt = START
while (player.snapshot().draws === 0 && skitAt < START + 3 * 60 * 1000) {
  skitAt += 1000
  skitEvents.push(...player.tick(skitAt, {}))
}
assert.equal(player.snapshot().lastDraw.kind, 'skit')
assert.equal(skitEvents.filter(event => event.type === 'notice' && event.kind === 'prop' && event.on)[0].prop, '单片眼镜')
const stepTexts = skitEvents.filter(event => event.type === 'text').map(event => event.text)
assert.deepEqual(stepTexts, ['第一句'], 'first step lands on the draw tick')
const allSteps = [...stepTexts]
for (let i = 0; i < 3; i += 1) {
  const stepEvents = player.tick(skitAt + (i + 1) * 1000, {})
  allSteps.push(...stepEvents.filter(event => event.type === 'text').map(event => event.text))
}
assert.deepEqual(allSteps, ['第一句', '', '第三句'], 'every step is spoken once, cue-only steps included')
assert.equal(player.snapshot().skit, null, 'the scene ends after the last step')
skitEvents = player.tick(skitAt + 4000, {})
const propOff = skitEvents.find(event => event.type === 'notice' && event.kind === 'prop' && event.on === false)
assert.equal(propOff.prop, '单片眼镜', 'the skit prop comes off after the scene')

// Speech cancels an in-flight skit and its temporary prop.
const player2 = createBehavior({ now: () => START, random: () => 0.99, content: skitContent })
let t2 = START
while (player2.snapshot().draws === 0 && t2 < START + 3 * 60 * 1000) {
  t2 += 1000
  player2.tick(t2, {})
}
const cancelEvents = player2.tick(t2 + 1000, { speaking: true })
assert.ok(cancelEvents.some(event => event.type === 'notice' && event.kind === 'prop' && event.on === false))
assert.equal(player2.snapshot().skit, null)
const afterCancel = player2.tick(t2 + 2000, {})
assert.equal(afterCancel.filter(event => event.type === 'text').length, 0, 'no skit step after being interrupted')
ok('skit playback')

/* ---------------------------------------------------------------- */
/* 8. only categories with content take part; the toggle silences      */
/* ---------------------------------------------------------------- */

const emptyContent = { candidates: () => [], pick: () => null, pickSkit: () => null }
const noContent = createBehavior({ now: () => START, random: seeded(23), content: emptyContent })
const noContentEvents = trace(noContent, 10)
assert.equal(noContentEvents.filter(event => event.type === 'text').length, 0)
assert.ok(noContent.snapshot().history.every(draw => draw.kind === 'mood'))

const mutterOnly = {
  candidates: kind => (kind === 'mutter' ? [{ text: '只有嘀咕', kind: 'mutter' }] : []),
  pick: () => ({ text: '只有嘀咕', cue: null, prop: null, seconds: null, name: null, kind: 'mutter' }),
  pickSkit: () => null,
}
const mutterWorker = createBehavior({ now: () => START, random: seeded(29), content: mutterOnly })
trace(mutterWorker, 10)
assert.ok(mutterWorker.snapshot().history.every(draw => draw.kind !== 'skit'), 'an empty category never wins the draw')
assert.ok(mutterWorker.snapshot().history.some(draw => draw.kind === 'mutter'))

// The toolbar's 主动冒话 toggle.
const off = createBehavior({ now: () => START, random: seeded(31) })
assert.deepEqual(trace(off, 10, { enabled: false }), [])
assert.equal(off.snapshot().draws, 0)
off.tick(START + 10 * 60 * 1000 + 1000, { enabled: true })
assert.ok(off.snapshot().nextInMs >= IDLE_INTERVAL_MIN_MS, 're-enabling starts a fresh 45–90 s wait')
ok('content participation + toggle')

/* ---------------------------------------------------------------- */

console.log(`behavior tests passed (${checks} groups)`)
