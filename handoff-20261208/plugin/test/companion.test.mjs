/**
 * N6 / M3-4 + M4-2 companion tests.
 *
 *   node plugin/test/companion.test.mjs
 *
 * Covers: 8-state director, four hard mutes, 20-minute speech budget,
 * interruption cap, no consecutive same state, busyUntil/idle overlap, end
 * behaviour, and emotion naturalness (5 tiers, same-emotion <= 2, cliché
 * de-duplication, entropy, mood bias).
 */
import assert from 'node:assert/strict'
import {
  COMPANION_STATES, INTERRUPT_STATES, MUTE_REASONS,
  createCompanionDirector, estimateSpeechMs,
} from '../companion/director.js'
import {
  INTENSITY_TIERS, MAX_SAME_EMOTION_RUN, CLICHE_WINDOW,
  pickCue, tierFor, entropyOf, normalizedEntropy, entropyRatio10,
  maxEmotionRun, emotionCounts,
} from '../companion/emotion.js'

let passed = 0
const failures = []

function test(name, fn) {
  try {
    fn()
    passed++
    console.log(`  ok  ${name}`)
  } catch (error) {
    failures.push(`${name}: ${error.message}`)
    console.error(`  FAIL ${name}: ${error.message}`)
  }
}

function makeDirector(options = {}) {
  let now = options.startAt ?? 0
  const clock = () => now
  const director = createCompanionDirector({ now: clock, ...options })
  return {
    director,
    get now() {
      return now
    },
    setNow(value) {
      now = value
      return now
    },
    advance(ms) {
      now += ms
      return now
    },
  }
}

function runTicks(harness, fromMs, toMs, stepMs = 1000, onTick) {
  const actions = []
  for (let at = fromMs; at <= toMs; at += stepMs) {
    harness.setNow(at)
    const result = harness.director.tick(at)
    actions.push({ at, action: result[0] })
    if (onTick) onTick(at, result[0])
  }
  return actions
}

/* ------------------------------------------------------------------ */
/* director surface                                                   */
/* ------------------------------------------------------------------ */

test('8 states, budget clamp, and snapshot shape are as frozen in WBS 3.7', () => {
  assert.deepEqual(COMPANION_STATES, ['quiet', 'smile', 'tease', 'empathize', 'predict', 'ask', 'pause', 'end'])
  assert.deepEqual(INTERRUPT_STATES, ['ask', 'predict'])
  assert.deepEqual(MUTE_REASONS, ['key-line', 'emotional-peak', 'user-paused', 'spoiler'])
  const harness = makeDirector({ budgetPerMinute: 2 })
  assert.equal(harness.director.budgetPerMinute, 0.8, 'budget clamps at 0.8')
  const slow = createCompanionDirector({ budgetPerMinute: 0.1 })
  assert.equal(slow.budgetPerMinute, 0.4, 'budget clamps at 0.4')
  const snap = harness.director.snapshot(0)
  assert.equal(snap.state, 'quiet')
  assert.equal(snap.muted, false)
  assert.equal(snap.paused, false)
  assert.equal(snap.ended, false)
  assert.equal(snap.muteCounts['key-line'], 0)
  assert.equal(snap.budget.maxInterruptsPerHour, 2)
  assert.equal(typeof snap.busyUntil, 'number')
  assert.ok(estimateSpeechMs('这是一句测试') >= 1800)
})

test('malformed / unknown events never throw', () => {
  const { director } = makeDirector()
  assert.doesNotThrow(() => director.onEvent())
  assert.doesNotThrow(() => director.onEvent({ type: 'nope', payload: null }))
  assert.doesNotThrow(() => director.onEvent({ type: 'subtitle', payload: 'not-an-object', now: 10 }))
  const snap = director.snapshot(20)
  assert.equal(snap.ignoredEvents >= 1, true)
})

/* ------------------------------------------------------------------ */
/* four hard mutes                                                    */
/* ------------------------------------------------------------------ */

test('mute #1: key line (payload.keyLine) blocks speech', () => {
  const harness = makeDirector()
  harness.director.onEvent({
    type: 'subtitle', now: 0,
    payload: { text: '关键台词不要打断', keyLine: true, endMs: 5000, tone: 'funny' },
  })
  const at1 = harness.director.tick(1000)[0]
  assert.equal(at1.kind, 'silent')
  assert.equal(at1.reason, 'key-line')
  const at2 = harness.director.tick(7000)[0]
  assert.notEqual(at2.kind, 'speak')
  const snap = harness.director.snapshot(7000)
  assert.equal(snap.muteCounts['key-line'], 1)
  assert.ok(snap.blockedTicks['key-line'] >= 1)
  assert.equal(snap.spoilerBlocked, 0)
})

test('mute #2: emotional peak (intensity > 0.8) blocks speech', () => {
  const harness = makeDirector()
  harness.director.onEvent({
    type: 'subtitle', now: 0,
    payload: { text: '情绪高点', intensity: 0.81, endMs: 4000, tone: 'sad' },
  })
  const during = harness.director.tick(2000)[0]
  assert.equal(during.kind, 'silent')
  assert.equal(during.reason, 'emotional-peak')
  // still muted after the line ends, until peakHold has elapsed
  const held = harness.director.tick(10000)[0]
  assert.equal(held.kind, 'silent')
  assert.equal(held.reason, 'emotional-peak')
  assert.equal(harness.director.snapshot(10000).muteCounts['emotional-peak'], 1)
  // exact 0.8 is not a peak
  const other = makeDirector()
  other.director.onEvent({ type: 'subtitle', now: 0, payload: { intensity: 0.8, endMs: 1000, tone: 'funny' } })
  assert.notEqual(other.director.tick(1200)[0].reason, 'emotional-peak')
})

test('mute #3: user pause silences everything until resume', () => {
  const harness = makeDirector()
  harness.director.onEvent({ type: 'subtitle', now: 0, payload: { endMs: 2000, tone: 'funny', intensity: 0.4 } })
  harness.director.onEvent({ type: 'pause', now: 1000 })
  for (const at of [1000, 2000, 3000, 5000, 20000]) {
    const action = harness.director.tick(at)[0]
    assert.equal(action.kind, 'silent', `pause leaked at ${at}`)
    assert.equal(action.reason, 'user-paused')
  }
  const paused = harness.director.snapshot(20000)
  assert.equal(paused.paused, true)
  assert.equal(paused.muted, true)
  assert.equal(paused.muteCounts['user-paused'], 1)
  assert.ok(paused.busyUntil > 20000 + 1000 * 60 * 30, 'paused busyUntil is far in the future')
  harness.director.onEvent({ type: 'resume', now: 21000 })
  harness.director.onEvent({ type: 'subtitle', now: 21500, payload: { endMs: 22000, tone: 'funny', intensity: 0.4 } })
  const resumed = harness.director.tick(23000)[0]
  assert.equal(resumed.kind, 'speak')
  assert.equal(harness.director.snapshot(23000).paused, false)
})

test('mute #4: spoiler (payload.future) never speaks or stores future text', () => {
  const harness = makeDirector()
  const futureText = '未来台词：凶手其实是管家'
  harness.director.onEvent({
    type: 'subtitle', now: 0,
    payload: { text: futureText, future: true, endMs: 6000, tone: 'tense' },
  })
  for (let at = 1000; at <= 7000; at += 1000) {
    const action = harness.director.tick(at)[0]
    assert.equal(action.kind, 'silent')
    assert.equal(action.reason, 'spoiler')
    assert.ok(!String(action.text || '').includes('凶手'))
  }
  const snap = harness.director.snapshot(8000)
  assert.equal(snap.spoilerBlocked, 1)
  assert.equal(snap.muteCounts.spoiler, 1)
  assert.ok(!JSON.stringify(snap).includes(futureText))
  // After the spoiler hold, normal lines may flow again.
  harness.director.onEvent({ type: 'subtitle', now: 9000, payload: { endMs: 10000, tone: 'funny', intensity: 0.4 } })
  const after = harness.director.tick(11000)[0]
  assert.equal(after.kind, 'speak')
  assert.ok(!String(after.text).includes('凶手'))
})

/* ------------------------------------------------------------------ */
/* budget / interruptions / state repetition                          */
/* ------------------------------------------------------------------ */

test('20-minute movie: 0.4–0.8 lines/min, budget gaps, no same state twice', () => {
  const harness = makeDirector({ budgetPerMinute: 0.6 })
  const tones = ['funny', 'sad', 'action', 'calm', 'tense', 'funny']
  const actions = []
  for (let t = 0; t <= 20 * 60 * 1000; t += 1000) {
    if (t % 12000 === 0) {
      harness.director.onEvent({
        type: 'subtitle', now: t,
        payload: { text: `第 ${t / 1000}s 字幕`, endMs: t + 3000, tone: tones[(t / 12000) % tones.length], intensity: 0.4 },
      })
    }
    harness.setNow(t)
    const action = harness.director.tick(t)[0]
    actions.push({ at: t, action })
  }
  const speaks = actions.map(item => item.action).filter(action => action.kind === 'speak')
  const minutes = 20
  const rate = speaks.length / minutes
  assert.ok(speaks.length >= 8, `too few lines: ${speaks.length}`)
  assert.ok(speaks.length <= 16, `too many lines: ${speaks.length}`)
  assert.ok(rate >= 0.4 && rate <= 0.8, `rate ${rate}`)
  for (let i = 1; i < speaks.length; i++) {
    const gap = speaks[i].at - speaks[i - 1].at
    assert.ok(gap >= 99000, `budget gap violated: ${gap}ms`)
    assert.notEqual(speaks[i].state, speaks[i - 1].state, `state repeated: ${speaks[i].state}`)
  }
  const snap = harness.director.snapshot(20 * 60 * 1000)
  assert.ok(snap.speakCount >= 8 && snap.speakCount <= 16)
  assert.ok(snap.linesThisHour >= 8)
  assert.equal(Object.keys(snap.stateCounts).length >= 2, true)
  const silentReasons = new Set(actions.map(item => item.action.reason).filter(Boolean))
  assert.ok(silentReasons.has('reaction-window'))
  assert.ok(silentReasons.has('budget-gap') || speaks.length >= 10)
})

test('interruptions (ask/predict) stay <= 2 per hour while ambient lines continue', () => {
  const harness = makeDirector({ budgetPerMinute: 0.6, maxInterruptsPerHour: 2 })
  const tones = ['action', 'calm', 'action', 'calm', 'action', 'funny', 'calm']
  for (let t = 0; t <= 60 * 60 * 1000; t += 1000) {
    if (t % 15000 === 0) {
      harness.director.onEvent({
        type: 'scene', now: t,
        payload: { tone: tones[(t / 15000) % tones.length], intensity: 0.4, future: false },
      })
    }
    harness.setNow(t)
    harness.director.tick(t)
  }
  const snap = harness.director.snapshot(60 * 60 * 1000)
  assert.ok(snap.interruptsThisHour <= 2, `interrupts ${snap.interruptsThisHour}`)
  assert.ok(snap.speakCount >= 10, `not enough ambient speech: ${snap.speakCount}`)
  assert.ok((snap.stateCounts.ask || 0) + (snap.stateCounts.predict || 0) <= 2)
})

test('busyUntil blocks idle chatter while speaking / paused / ended', () => {
  const harness = makeDirector()
  harness.director.onEvent({ type: 'subtitle', now: 0, payload: { endMs: 1000, tone: 'funny', intensity: 0.4 } })
  const action = harness.director.tick(2000)[0]
  assert.equal(action.kind, 'speak')
  assert.ok(harness.director.busyUntil > 2000, 'busyUntil must cover the speech')
  assert.ok(harness.director.busyUntil >= action.busyUntil)
  harness.director.onEvent({ type: 'pause', now: 3000 })
  assert.ok(harness.director.busyUntil > 3000 + 60 * 60 * 30, 'pause suppresses idle chatter')
  harness.director.onEvent({ type: 'resume', now: 4000 })
  harness.director.onEvent({ type: 'end', now: 5000 })
  const end = harness.director.tick(5000)[0]
  assert.equal(end.kind, 'speak')
  assert.equal(end.state, 'end')
  const after = harness.director.tick(9000)[0]
  assert.equal(after.kind, 'silent')
  assert.equal(after.reason, 'ended')
  assert.ok(harness.director.busyUntil > 9000 + 60 * 60 * 30, 'ended suppresses idle chatter')
})

test('all eight states are reachable (quiet/pause + six spoken states)', () => {
  const harness = makeDirector({ budgetPerMinute: 0.6 })
  const states = new Set([harness.director.snapshot(0).state])
  const speakAt = []
  const tickUntil = (from, to, step = 1000) => {
    for (let t = from; t <= to; t += step) {
      harness.setNow(t)
      const action = harness.director.tick(t)[0]
      if (action.kind === 'speak') {
        states.add(action.state)
        speakAt.push({ at: t, state: action.state })
      }
    }
  }
  harness.director.onEvent({ type: 'subtitle', now: 0, payload: { endMs: 500, tone: 'funny', intensity: 0.4 } })
  tickUntil(0, 2000)
  harness.director.onEvent({ type: 'subtitle', now: 101000, payload: { endMs: 101500, tone: 'sad', intensity: 0.4 } })
  tickUntil(101000, 103000)
  harness.director.onEvent({ type: 'subtitle', now: 202000, payload: { endMs: 202500, tone: 'calm', intensity: 0.4 } })
  tickUntil(202000, 204000)
  harness.director.onEvent({ type: 'subtitle', now: 303000, payload: { endMs: 303500, tone: 'action', intensity: 0.4 } })
  tickUntil(303000, 305000)
  harness.director.onEvent({ type: 'subtitle', now: 404000, payload: { endMs: 404500, state: 'ask', intensity: 0.4 } })
  tickUntil(404000, 406000)
  harness.director.onEvent({ type: 'pause', now: 407000 })
  states.add(harness.director.snapshot(407000).state)
  harness.director.onEvent({ type: 'resume', now: 408000 })
  harness.director.onEvent({ type: 'end', now: 505000 })
  tickUntil(505000, 506000)
  for (const state of ['quiet', 'smile', 'tease', 'empathize', 'predict', 'ask', 'pause', 'end']) {
    assert.ok(states.has(state), `state ${state} never reached (got ${[...states].join(',')})`)
  }
  assert.equal(speakAt.length, 6)
})

test('end event emits one closing line and then stays quiet', () => {
  const harness = makeDirector()
  harness.director.onEvent({ type: 'end', now: 0 })
  const first = harness.director.tick(0)[0]
  assert.equal(first.kind, 'speak')
  assert.equal(first.state, 'end')
  assert.equal(first.reason, 'end')
  assert.ok(first.text.length > 0)
  const second = harness.director.tick(5000)[0]
  assert.equal(second.kind, 'silent')
  assert.equal(second.reason, 'ended')
  assert.equal(harness.director.snapshot(5000).ended, true)
})

/* ------------------------------------------------------------------ */
/* emotion naturalness                                               */
/* ------------------------------------------------------------------ */

test('five intensity tiers snap exactly and remain monotonic', () => {
  assert.deepEqual(INTENSITY_TIERS, [0.2, 0.4, 0.6, 0.8, 1.0])
  let last = -Infinity
  for (let x = 0; x <= 1.0001; x += 0.01) {
    const tier = tierFor(x)
    assert.ok(INTENSITY_TIERS.includes(tier), `non-tier ${tier}`)
    assert.ok(tier >= last, `non-monotonic at ${x}`)
    last = tier
  }
  assert.equal(tierFor(0.2), 0.2)
  assert.equal(tierFor(0.4), 0.4)
  assert.equal(tierFor(0.6), 0.6)
  assert.equal(tierFor(0.8), 0.8)
  assert.equal(tierFor(1.0), 1.0)
  assert.equal(tierFor(Number.NaN), 0.6)
})

test('same emotion never runs more than 2, even with a single candidate', () => {
  let history = []
  const picks = []
  for (let i = 0; i < 120; i++) {
    const result = pickCue([{ emotion: 'happy', intensity: 0.6, text: '哈哈' }], history, { valence: 0.4, arousal: 0.6 })
    history = result.history
    picks.push(result)
  }
  assert.ok(maxEmotionRun(history) <= MAX_SAME_EMOTION_RUN, `run ${maxEmotionRun(history)}`)
  assert.ok(picks.some(pick => pick.reason === 'run-limit-fallback'), 'fallback path exercised')
  for (let i = 2; i < picks.length; i++) {
    const three = [picks[i - 2].emotion, picks[i - 1].emotion, picks[i].emotion]
    assert.ok(!(three[0] === three[1] && three[1] === three[2]), `triple ${three.join(',')}`)
  }
})

test('cliché lines are not repeated inside the 8-pick window while variants exist', () => {
  const candidates = Array.from({ length: 12 }, (_, i) => ({
    emotion: ['happy', 'smug', 'excited', 'love'][i % 4],
    intensity: INTENSITY_TIERS[i % INTENSITY_TIERS.length],
    text: `口头禅变体-${i}`,
  }))
  let history = []
  const texts = []
  for (let i = 0; i < 240; i++) {
    const result = pickCue(candidates, history, { valence: 0.3, arousal: 0.5 })
    history = result.history
    texts.push(result.text)
    if (i >= CLICHE_WINDOW) {
      const recent = texts.slice(i - CLICHE_WINDOW, i)
      assert.ok(!recent.includes(result.text), `cliché repeated at ${i}: ${result.text}`)
    }
  }
  assert.equal(new Set(texts).size, candidates.length, 'all variants should be used')
})

test('entropy rewards variety and stays high across a long natural run', () => {
  const candidates = Array.from({ length: 10 }, (_, i) => ({
    emotion: ['neutral', 'happy', 'excited', 'shy', 'sad', 'angry', 'smug', 'confused', 'surprised', 'love'][i],
    intensity: INTENSITY_TIERS[i % INTENSITY_TIERS.length],
    text: `台词-${i}`,
  }))
  let history = []
  let last
  for (let i = 0; i < 120; i++) {
    last = pickCue(candidates, history, { valence: 0.2, arousal: 0.5 })
    history = last.history
  }
  const bits = entropyOf(history)
  assert.ok(bits > 2.4, `entropy too low: ${bits}`)
  assert.ok(normalizedEntropy(history) > 0.8)
  assert.ok(entropyRatio10(history) > 0.7)
  assert.equal(last.entropyOk, true)
  assert.equal(entropyOf([]), 0)
  // a deliberately repetitive run has visibly lower entropy
  const repetitive = Array.from({ length: 120 }, () => ({ emotion: 'happy', text: null }))
  assert.ok(entropyOf(repetitive) < bits)
  assert.ok(entropyRatio10(repetitive) < 0.2)
})

test('mood biases emotion choice and intensity', () => {
  const candidates = [
    { emotion: 'happy', intensity: 0.4, text: '开心' },
    { emotion: 'sad', intensity: 0.4, text: '难过' },
  ]
  const negative = pickCue(candidates, [], { valence: -0.8, arousal: 0.4 })
  assert.equal(negative.emotion, 'sad')
  const positive = pickCue(candidates, [], { valence: 0.8, arousal: 0.4 })
  assert.equal(positive.emotion, 'happy')
  const calm = pickCue([{ emotion: 'neutral', text: '平静' }], [], { valence: 0.1, arousal: 0.1 })
  assert.equal(calm.intensity, 0.2, 'low arousal defaults to a low intensity tier')
  const excited = pickCue([{ emotion: 'neutral', text: '亢奋' }], [], { valence: 0.6, arousal: 0.95 })
  assert.equal(excited.intensity, 0.8, 'high arousal defaults to a high intensity tier')
})

test('pickCue is pure (does not mutate history) and can handle an empty candidate list', () => {
  const history = [{ emotion: 'happy', text: 'A' }, { emotion: 'happy', text: 'B' }]
  const before = JSON.stringify(history)
  const result = pickCue([{ emotion: 'sad', text: 'C' }], history, null)
  assert.equal(JSON.stringify(history), before)
  assert.equal(result.history.length, 3)
  assert.equal(result.emotion, 'sad')
  const empty = pickCue([], [], null)
  assert.equal(empty.cue, null)
  assert.equal(empty.reason, 'no-candidates')
  assert.equal(empty.entropy, 0)
  assert.deepEqual(emotionCounts(history), { happy: 2 })
})

/* ------------------------------------------------------------------ */

if (failures.length) {
  console.error(`\ncompanion tests FAILED: ${failures.length} failure(s), ${passed} passed`)
  for (const failure of failures) console.error(` - ${failure}`)
  process.exit(1)
}
console.log(`\ncompanion tests passed (${passed} checks)`)
