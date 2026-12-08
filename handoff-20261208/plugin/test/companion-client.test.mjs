/**
 * AC9 — Web overlay companion subscription.
 *
 * The Web overlay must show a companion line without a second character:
 *
 *   - it polls `GET /api/live2d-fatfish?op=companion-state&since=<seq>` once a
 *     second (no SSE, per §12) and plays each companion speech once;
 *   - the main conversation's live text always wins; a companion line is only
 *     shown while the main turn is idle and the line is ≤20 s old;
 *   - the desktop handover still hides the whole Web overlay (same rule as the
 *     pre-P2 presence poll);
 *   - `client.js` no longer instantiates the retired screen runtime, and the
 *     ScreenPanel was replaced by CompanionPanel.
 *
 * `src/client.js` resolves React lazily (a stub in Node), so the helpers below
 * are imported directly instead of restating their logic in the test.
 *
 * Run: node test/companion-client.test.mjs
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

import {
  BUBBLE_MIN_VISIBLE_MS,
  COMPANION_POLL_INTERVAL_MS,
  COMPANION_SPEECH_WINDOW_MS,
  COMPANION_STATE_URL,
  bubbleHoldRemaining,
  companionLiveOf,
  companionSpeechDecision,
  createCompanionPoll,
  isCompanionLine,
  shouldRenderWebOverlay,
} from '../src/client.js'
import { companionBudgetRows } from '../src/panels.js'

const CLIENT_SRC = readFileSync(fileURLToPath(new URL('../src/client.js', import.meta.url)), 'utf8')
const PANELS_SRC = readFileSync(fileURLToPath(new URL('../src/panels.js', import.meta.url)), 'utf8')

const START = 1_000_000

function response(json, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    async json() { return json },
  }
}

function speech(seq, text, at = START) {
  return { id: `sp-c-${seq}`, text, at, turn: null, scene: 'sad', seq }
}

/**
 * Mirrors the two Stage effects:
 *  1. accept a companion speech only when the poll state advanced (`lastSeq`);
 *  2. the main conversation can drop the shown line, and a later main settle
 *     never re-accepts the same speech (the effect does not re-run).
 */
function overlayStep({ poll, live, now, state = { shown: null, lastSeq: 0 }, windowMs = COMPANION_SPEECH_WINDOW_MS }) {
  if (live && live.done === false) {
    return { live, shown: null, lastSeq: state.lastSeq, reason: 'main-took-over' }
  }
  if (poll.current.seq !== state.lastSeq) {
    const incoming = poll.current.speech
    const decision = incoming && (!state.shown || state.shown.id !== incoming.id)
      ? companionSpeechDecision({ live, speech: incoming, now, windowMs })
      : { ok: false, reason: 'no-speech' }
    if (decision.ok) {
      return {
        live: companionLiveOf(incoming),
        shown: incoming,
        lastSeq: poll.current.seq,
        reason: decision.reason,
      }
    }
    return { live: state.shown ? companionLiveOf(state.shown) : live, shown: state.shown, lastSeq: poll.current.seq, reason: decision.reason }
  }
  return { live: state.shown ? companionLiveOf(state.shown) : live, shown: state.shown, lastSeq: state.lastSeq, reason: 'unchanged' }
}

test('companion constants match the frozen §12 cadence', () => {
  assert.equal(COMPANION_POLL_INTERVAL_MS, 1000)
  assert.equal(COMPANION_SPEECH_WINDOW_MS, 20_000)
  assert.equal(COMPANION_STATE_URL, '/api/live2d-fatfish?op=companion-state')
})

test('the poll asks for new lines only and accepts each speech once', async () => {
  const calls = []
  const queue = [
    response({ ok: true, seq: 1, speech: speech(1, '这一幕别说话。'), cue: { emotion: 'sad', intensity: 0.4 }, status: 'ready' }),
    // Same seq, no new line: the host already handed it out to this client.
    response({ ok: true, seq: 1, speech: null, cue: null, status: 'ready' }),
    response({ ok: true, seq: 2, speech: speech(2, '嗯…我在。'), cue: null, status: 'ready' }),
  ]
  const poll = createCompanionPoll({
    fetchImpl: async (url, init) => {
      calls.push({ url, init })
      return queue.shift() || response({ ok: true, seq: 2, speech: null, status: 'ready' })
    },
    now: () => START + 500,
  })
  let notifications = 0
  const off = poll.subscribe(() => { notifications += 1 })

  assert.equal(await poll.check(), true)
  assert.equal(calls[0].url, '/api/live2d-fatfish?op=companion-state&since=0')
  assert.equal(calls[0].init.credentials, 'same-origin')
  assert.equal(poll.current.seq, 1)
  assert.equal(poll.current.speech.text, '这一幕别说话。')
  assert.equal(poll.current.speech.receivedAt, START + 500)
  assert.equal(poll.current.status, 'ready')
  assert.equal(notifications, 1)

  assert.equal(await poll.check(), false)
  assert.equal(calls[1].url, '/api/live2d-fatfish?op=companion-state&since=1')
  assert.equal(poll.current.speech.text, '这一幕别说话。', 'the last line stays visible, but is not re-served')

  assert.equal(await poll.check(), true)
  assert.equal(calls[2].url, '/api/live2d-fatfish?op=companion-state&since=1')
  assert.equal(poll.current.speech.text, '嗯…我在。')
  assert.equal(notifications, 2)
  off()
})

test('the poll survives a broken host and never starts twice', async () => {
  const offline = createCompanionPoll({ fetchImpl: async () => { throw new Error('offline') } })
  assert.equal(await offline.check(), false)
  assert.match(offline.lastError, /offline/)
  const broken = createCompanionPoll({ fetchImpl: async () => response({ error: 'nope' }, 503) })
  assert.equal(await broken.check(), false)
  assert.match(broken.lastError, /503/)

  const never = createCompanionPoll({ fetchImpl: async () => response({ ok: true, seq: 0 }) })
  assert.equal(never.start(), true)
  assert.equal(never.start(), false)
  never.stop()
  assert.equal(never.running, false)
  assert.equal(await never.check(), false, 'a stopped poll stops talking to the host')
  assert.equal(never.start(), true, 'an explicit start re-arms the poll (overlay remount)')
  never.stop()
})

test('main live text always wins; companion lines only fill an idle stage', () => {
  const busy = { sessionId: 'main', text: '主会话正在说话', done: false, seq: 10 }
  const idle = { sessionId: 'main', text: '上一句说完了', done: true, seq: 10 }
  const empty = { sessionId: 'main', text: '', done: true, seq: 11 }

  assert.deepEqual(
    companionSpeechDecision({ live: busy, speech: speech(3, '插一句'), now: START }),
    { ok: false, reason: 'main-busy' },
  )
  // Settled main text is retained by the DSH store (`done: true`): it must not
  // count as busy, otherwise a companion line can never show after turn one.
  assert.deepEqual(
    companionSpeechDecision({ live: idle, speech: speech(3, '插一句'), now: START }),
    { ok: true, reason: 'ok' },
  )
  // Thinking (no text yet, turn open) yields.
  assert.deepEqual(
    companionSpeechDecision({ live: { sessionId: 'main', text: '', done: false }, speech: speech(3, '插一句'), now: START }),
    { ok: false, reason: 'main-busy' },
  )
  assert.deepEqual(
    companionSpeechDecision({ live: empty, speech: speech(3, '插一句'), now: START }),
    { ok: true, reason: 'ok' },
  )
  // A page opened long after the line was spoken must not blurt it out.
  assert.deepEqual(
    companionSpeechDecision({ live: empty, speech: speech(3, '旧话', START - 21_000), now: START }),
    { ok: false, reason: 'stale' },
  )
  assert.deepEqual(companionSpeechDecision({ live: empty, speech: null, now: START }), { ok: false, reason: 'no-speech' })
})

test('a companion line is played once, yields to the main turn, and never replays', async () => {
  let now = START
  const poll = createCompanionPoll({
    fetchImpl: async () => response({ ok: true, seq: 1, speech: speech(1, '这一段有点难。', now), status: 'ready' }),
    now: () => now,
  })
  await poll.check()

  const idle = { sessionId: 'main', text: '', done: true, seq: 1 }
  let state = { shown: null, lastSeq: 0 }
  state = overlayStep({ poll, live: idle, now, state })
  assert.equal(state.live.text, '这一段有点难。')
  assert.equal(state.live.done, true)
  assert.equal(state.live.companion, true)
  assert.equal(state.live.sessionId, 'live2d-companion')
  assert.equal(state.reason, 'ok')

  // Same poll state → no second playback (the effect does not re-run).
  state = overlayStep({ poll, live: idle, now: now + 100, state })
  assert.equal(state.reason, 'unchanged')
  assert.equal(state.shown.id, 'sp-c-1')

  // A new main turn with NO text yet (thinking) still takes the stage.
  const thinking = { sessionId: 'main', text: '', done: false, seq: 2, lastType: 'user/message' }
  state = overlayStep({ poll, live: thinking, now: now + 150, state })
  assert.equal(state.live, thinking)
  assert.equal(state.shown, null)
  assert.equal(state.reason, 'main-took-over')

  // Main conversation starts streaming → the companion live is dropped.
  const busy = { sessionId: 'main', text: '主人发话了', done: false, seq: 2 }
  state = overlayStep({ poll, live: busy, now: now + 200, state })
  assert.equal(state.live, busy)
  assert.equal(state.shown, null)
  assert.equal(state.reason, 'main-took-over')

  // Main settles → the old companion line is not played again.
  const settled = { sessionId: 'main', text: '主人发话了', done: true, seq: 2 }
  const after = overlayStep({ poll, live: settled, now: now + 300, state })
  assert.equal(after.live, settled)
  assert.equal(after.shown, null)
})

test('desktop online hides the Web overlay (existing handover, unchanged)', () => {
  assert.equal(shouldRenderWebOverlay({ desktopConnected: true, desktopKnown: true }), false)
  assert.equal(shouldRenderWebOverlay({ desktopConnected: true, desktopKnown: false }), false)
  // First probe in flight → stay hidden instead of flashing a second fish.
  assert.equal(shouldRenderWebOverlay({ desktopConnected: false, desktopKnown: false }), false)
  assert.equal(shouldRenderWebOverlay({ desktopConnected: false, desktopKnown: true }), true)
})

test('CompanionPanel state helpers read a partial runtime without inventing numbers', () => {
  const rows = companionBudgetRows({
    budget: { windows: { tenMin: 2, hour: 4, day: 7 } },
  })
  assert.deepEqual(rows, [['10 分钟', 2], ['1 小时', 4], ['今天', 7]])
  // A snapshot that only carries the configured limits shows limits, not fake counts.
  const limits = companionBudgetRows({ policy: { speakPer10Min: 3, speakPerHour: 6, speakPerDay: 30 } })
  assert.deepEqual(limits, [['预算', '10 分钟 ≤ 3 · 1 小时 ≤ 6 · 今天 ≤ 30']])
  assert.deepEqual(companionBudgetRows(null), [])
})

test('client.js wiring: companion poll, main priority, no screen runtime', () => {
  // AC11 also guards this, but the overlay contract belongs with AC9.
  assert.doesNotMatch(CLIENT_SRC, /from '\.\/screen-runtime\.js'/, 'the screen runtime import must be gone')
  assert.doesNotMatch(CLIENT_SRC, /createScreenRuntime\s*\(/, 'client.js must not instantiate screen-runtime')
  assert.match(CLIENT_SRC, /createCompanionPoll\s*\(/)
  assert.match(CLIENT_SRC, /companionSpeechDecision\s*\(/)
  assert.match(CLIENT_SRC, /shouldRenderWebOverlay\s*\(/)
  assert.match(CLIENT_SRC, /CompanionPanel/)
  assert.doesNotMatch(CLIENT_SRC, /ScreenPanel/)
  assert.match(PANELS_SRC, /export function CompanionPanel/)
  assert.match(PANELS_SRC, /live2d-companion-panel/)
})

/* ------------------------------------------------------------------ */
/* R10 M1 §6 · companion speaking posture + 4 s bubble floor          */
/* ------------------------------------------------------------------ */

test('isCompanionLine recognises the flag and the test/companion sources', () => {
  assert.equal(isCompanionLine(null), false)
  assert.equal(isCompanionLine({}), false)
  assert.equal(isCompanionLine({ companion: true }), true)
  assert.equal(isCompanionLine({ source: 'test' }), true)
  assert.equal(isCompanionLine({ source: 'companion' }), true)
  assert.equal(isCompanionLine({ source: 'host' }), false)
  assert.equal(isCompanionLine({ companion: false, source: 'test' }), true)

  // A companion speech record carries its source into the synthetic live state.
  const live = companionLiveOf({ id: 'sp-test-1', text: '主人，本鱼在呢。', at: 1234, source: 'test' })
  assert.equal(live.companion, true)
  assert.equal(live.source, 'test')
  assert.equal(isCompanionLine(live), true)
})

test('the bubble floor keeps a settled line on screen for 4 s', () => {
  assert.equal(BUBBLE_MIN_VISIBLE_MS, 4000)
  // An unshown bubble has no floor to wait for.
  assert.equal(bubbleHoldRemaining({ shownAt: 0, now: 1000 }), 0)
  // Freshly shown: the full floor remains.
  assert.equal(bubbleHoldRemaining({ shownAt: 1000, now: 1000 }), 4000)
  assert.equal(bubbleHoldRemaining({ shownAt: 1000, now: 2500 }), 2500)
  // Exactly at the floor (and later) the bubble may hide.
  assert.equal(bubbleHoldRemaining({ shownAt: 1000, now: 5000 }), 0)
  assert.equal(bubbleHoldRemaining({ shownAt: 1000, now: 9000 }), 0)
  // A clock that went backwards is treated as "just shown" (never shortens the
  // floor below 4 s); performance.now() is monotonic in a real page.
  assert.equal(bubbleHoldRemaining({ shownAt: 5000, now: 1000 }), 4000)
  // The floor is used by the speech-player hide path (source-level guard).
  assert.match(CLIENT_SRC, /hideBubbleAfter\(8000\)/)
  assert.match(CLIENT_SRC, /bubbleHoldRemaining\(/)

  // §6 wiring: the speaking posture for a companion/test line is driven by the
  // bubble, and the after-reply neutral is deferred while it is still visible.
  assert.match(CLIENT_SRC, /setPerformanceContext\(bubbleVisible \? 'speaking' : 'idle'\)/)
  assert.match(CLIENT_SRC, /companionLineRef\.current && bubbleVisibleRef\.current/)
})
