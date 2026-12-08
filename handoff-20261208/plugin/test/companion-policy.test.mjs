/**
 * AC4 · companion policy: delivery dice, speech budgets, DND, quiet hours,
 * de-duplication and the ignored streak.
 *
 *   cd plugin && node test/companion-policy.test.mjs
 *
 * Every timestamp comes from an injected fixed clock and randomness from an
 * injected roll, so the whole file is deterministic and never sleeps.
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

import {
  DND_KEYS,
  DND_NON_BLOCKING_KEYS,
  POLICY_DEFAULTS,
  createCompanionPolicy,
} from '../src/companion/policy.js'

let passed = 0
const failures = []

function test(name, fn) {
  try {
    fn()
    passed += 1
    console.log(`  ok  ${name}`)
  } catch (error) {
    failures.push(`${name}: ${error.message}`)
    console.error(`  FAIL ${name}: ${error.message}`)
  }
}

const DAYTIME = new Date(2026, 0, 1, 10, 0, 0).getTime()

function harness({ config = {}, roll = 0, start = DAYTIME } = {}) {
  let current = start
  const policy = createCompanionPolicy({
    config,
    now: () => current,
    random: () => roll,
  })
  return {
    policy,
    now: () => current,
    start: current,
    set(time) {
      current = time
      return current
    },
    advance(ms) {
      current += ms
      return current
    },
  }
}

function minute(ms) {
  return Math.round(ms / 60_000)
}

console.log('policy defaults and delivery dice')

test('defaults match the frozen config', () => {
  const { policy } = harness()
  const config = policy.config
  assert.equal(config.speakPer10Min, POLICY_DEFAULTS.speakPer10Min)
  assert.equal(config.speakPerHour, 6)
  assert.equal(config.speakPerDay, 30)
  assert.equal(config.textPerHour, 12)
  assert.equal(config.duplicateHashHours, 24)
  assert.equal(config.topicCooldownMin, 10)
  // Field fix: an ignored streak recovers in minutes, not half an hour.
  assert.equal(config.ignored2QuietMin, 5)
  assert.equal(config.ignored3QuietMin, 10)
  assert.equal(config.quietHours.length, 1)
  assert.equal(policy.snapshot().quiet, false)
})

test('delivery chance follows pSpeak + (intensity-5)*8, clamped 10–95', () => {
  const quiet = harness({ config: { screen: { pSpeak: 60 } }, roll: 0.5 })
  assert.equal(quiet.policy.canDeliver({ intensity: 5 }).chance, 60)
  assert.equal(quiet.policy.canDeliver({ intensity: 10 }).chance, 95)
  assert.equal(quiet.policy.canDeliver({ intensity: 0 }).chance, 20)
  assert.equal(quiet.policy.canDeliver({ intensity: 5 }).tier, 'mid')
  assert.equal(quiet.policy.canDeliver({ intensity: 10 }).tier, 'high')
  assert.equal(quiet.policy.canDeliver({ intensity: 0 }).tier, 'low')

  const custom = harness({ config: { screen: { pSpeak: 20 } }, roll: 0 })
  assert.equal(custom.policy.canDeliver({ intensity: 5 }).chance, 20)
})

test('the dice decides delivery, and a scene change skips the dice', () => {
  const miss = harness({ roll: 0.9 })
  const blocked = miss.policy.canDeliver({ intensity: 5 })
  assert.equal(blocked.ok, false)
  assert.equal(blocked.reason, 'chance')

  const hit = harness({ roll: 0.1 })
  const allowed = hit.policy.canDeliver({ intensity: 5 })
  assert.equal(allowed.ok, true)
  assert.equal(allowed.reason, 'ok')

  const sceneChanged = harness({ roll: 0.999 })
  const forced = sceneChanged.policy.canDeliver({ intensity: 5 }, { sceneChanged: true })
  assert.equal(forced.ok, true)
  assert.equal(forced.reason, 'scene-changed')
})

test('every blocking DND key silences delivery and speech', () => {
  for (const key of DND_KEYS.filter(item => !DND_NON_BLOCKING_KEYS.includes(item))) {
    const { policy } = harness()
    policy.setDnd({ [key]: true })
    const deliver = policy.canDeliver({ intensity: 5 })
    assert.equal(deliver.ok, false, `${key}: canDeliver`)
    assert.equal(deliver.reason, `dnd:${key}`)
    const speak = policy.canSpeak({ source: 'companion', text: '一句话', at: DAYTIME })
    assert.equal(speak.ok, false, `${key}: canSpeak`)
    assert.equal(speak.reason, `dnd:${key}`)
    assert.equal(policy.getDnd()[key], true)
    policy.setDnd({ [key]: false })
    assert.equal(policy.getDnd()[key], false)
  }
})

test('a running background subagent never silences her (field bug)', () => {
  const h = harness()
  h.policy.setDnd({ subagentRunning: true })
  assert.equal(h.policy.getDnd().subagentRunning, true, 'the fact stays visible in state/UI')
  const speak = h.policy.canSpeak({ source: 'companion', text: '一句', at: DAYTIME })
  assert.equal(speak.ok, true, 'subagentRunning must not block speech')
  const deliver = h.policy.canDeliver({ intensity: 5 })
  assert.equal(deliver.ok, true, 'subagentRunning must not block delivery')
  // A genuinely busy main turn still wins.
  // mainBusy is a durable turn fact too: visible, but never a speech gate.
  h.policy.setDnd({ mainBusy: true })
  assert.equal(h.policy.canSpeak({ source: 'companion', text: '一句', at: DAYTIME }).ok, true, 'mainBusy must not block speech')
  assert.equal(h.policy.getDnd().mainBusy, true, 'the fact stays visible in state/UI')
})

test('state exposes the ignored-streak deadline and the owner can wake her', () => {
  const h = harness()
  assert.deepEqual(
    { ignoredUntil: h.policy.snapshot().ignoredUntil, remaining: h.policy.snapshot().ignoredRemainingMs },
    { ignoredUntil: null, remaining: 0 },
  )
  h.policy.recordSpoken({ source: 'companion', text: '第一句', at: DAYTIME })
  h.policy.recordSpoken({ source: 'companion', text: '第二句', at: DAYTIME + 1000 })
  const quiet = h.policy.snapshot()
  assert.equal(quiet.ignoredStreak, 2)
  assert.equal(quiet.ignoredUntil, DAYTIME + 1000 + 5 * 60_000)
  assert.ok(quiet.ignoredRemainingMs > 0)
  assert.equal(h.policy.canSpeak({ source: 'companion', text: '第三句', at: DAYTIME + 2000 }).reason, 'ignored-streak')
  // A desktop tap / 「叫醒她」 resets it.
  h.policy.noteUserActivity({ at: DAYTIME + 3000 })
  assert.equal(h.policy.snapshot().ignoredStreak, 0)
  assert.equal(h.policy.snapshot().ignoredUntil, null)
  assert.equal(h.policy.canSpeak({ source: 'companion', text: '第三句', at: DAYTIME + 4000 }).ok, true)
})

test('ambient input/screen-share facts no longer block speech (field fix)', () => {
  for (const key of ['inputActive', 'screenShared']) {
    const h = harness()
    h.policy.setDnd({ [key]: true })
    assert.equal(h.policy.getDnd()[key], true, `${key}: still visible in state`)
    assert.equal(h.policy.canSpeak({ source: 'companion', text: '一句', at: DAYTIME }).ok, true, `${key}: canSpeak`)
    assert.equal(h.policy.canDeliver({ intensity: 5 }).ok, true, `${key}: canDeliver`)
  }
  // Only the three deliberate hard blocks remain.
  for (const key of ['approvalPending', 'fullscreen', 'meeting']) {
    const h = harness()
    h.policy.setDnd({ [key]: true })
    assert.equal(h.policy.canSpeak({ source: 'companion', text: '一句', at: DAYTIME }).reason, `dnd:${key}`)
  }
})

test('sampled facts expire by TTL; durable turn facts stop blocking and expire from state', () => {
  const h = harness({ config: { policy: { dndFactTtlMs: 1000, durableDndTtlMs: 120_000 } } })
  h.policy.setDnd({ fullscreen: true })
  assert.equal(h.policy.canSpeak({ source: 'companion', text: '一句', at: h.now() }).reason, 'dnd:fullscreen')
  h.advance(1001)
  // No producer refreshed the fact (browser paused / vision unavailable):
  // silence must not outlive the fact.
  assert.equal(h.policy.canSpeak({ source: 'companion', text: '一句', at: h.now() }).ok, true)

  h.policy.setDnd({ mainBusy: true })
  h.advance(60000)
  // Still shown (within the durable TTL) but it never blocks speech.
  assert.equal(h.policy.getDnd().mainBusy, true)
  assert.equal(h.policy.canSpeak({ source: 'companion', text: '一句', at: h.now() }).ok, true)
  h.advance(61_000)
  assert.equal(h.policy.getDnd().mainBusy, false, 'a missed turn/end must not stay true forever')
})

test('boot clears durable turn facts and the panel can see their age', () => {
  const h = harness()
  h.policy.setDnd({ mainBusy: true, subagentRunning: true })
  h.advance(30_000)
  const snapshot = h.policy.snapshot()
  assert.equal(snapshot.dnd.mainBusy, true)
  assert.ok(snapshot.dndAgeMs.mainBusy >= 30_000)
  assert.ok(snapshot.dndAgeMs.subagentRunning >= 30_000)

  const after = h.policy.clearDurableDndFacts({ at: h.now() })
  assert.equal(after.mainBusy, false)
  assert.equal(after.subagentRunning, false)
  assert.equal(h.policy.canSpeak({ source: 'companion', text: '一句', at: h.now() }).ok, true)

  // Live facts are NOT touched by the boot clear.
  h.policy.setDnd({ fullscreen: true, approvalPending: true })
  h.policy.clearDurableDndFacts({ at: h.now() })
  assert.equal(h.policy.getDnd().fullscreen, true)
  assert.equal(h.policy.getDnd().approvalPending, true)
  // approvalPending is checked before fullscreen in DND_KEYS order.
  assert.equal(h.policy.canSpeak({ source: 'companion', text: '一句', at: h.now() }).reason, 'dnd:approvalPending')
})

test('runtime boot calls the durable-fact clear', () => {
  const runtime = readFileSync(new URL('../src/companion/runtime.js', import.meta.url), 'utf8')
  assert.match(runtime, /policy\.clearDurableDndFacts\?\.\(\{ at: now\(\) \}\)/)
})

test('setDnd ignores unknown keys and returns the current switches', () => {
  const { policy } = harness()
  const state = policy.setDnd({ mainBusy: true, nope: true })
  assert.equal(state.mainBusy, true)
  assert.equal('nope' in state, false)
})

test('muteFor silences both gates until the window ends, unmute lifts it', () => {
  const { policy, now } = harness()
  const muted = policy.muteFor(60_000)
  assert.equal(muted.muted, true)
  assert.equal(policy.isMuted(now()), true)
  assert.equal(policy.canDeliver({ intensity: 5 }).reason, 'muted')
  const speak = policy.canSpeak({ source: 'companion', text: '嗯', at: now() })
  assert.equal(speak.ok, false)
  assert.equal(speak.reason, 'muted')
  assert.equal(speak.waitUntil, now() + 60_000)
  assert.equal(policy.snapshot().mutedUntil, now() + 60_000)

  assert.equal(policy.canSpeak({ text: '嗯', at: now() + 60_001 }).ok, true)
  policy.unmute()
  assert.equal(policy.isMuted(now()), false)
  assert.equal(policy.canDeliver({ intensity: 5 }).ok, true)
})

console.log('quiet hours')

test('quiet hours span midnight (23:30–08:00)', () => {
  const late = harness({ start: new Date(2026, 0, 1, 23, 45, 0).getTime() })
  const blocked = late.policy.canSpeak({ source: 'companion', text: '晚安', at: late.now() })
  assert.equal(blocked.ok, false)
  assert.equal(blocked.reason, 'quiet-hours')
  const expectedMorning = new Date(2026, 0, 2, 8, 0, 0).getTime()
  assert.equal(blocked.waitUntil, expectedMorning)
  assert.equal(late.policy.canDeliver({ intensity: 5 }).reason, 'quiet-hours')

  const midnight = harness({ start: new Date(2026, 0, 2, 0, 30, 0).getTime() })
  assert.equal(midnight.policy.canSpeak({ text: '还醒着', at: midnight.now() }).reason, 'quiet-hours')
  assert.equal(
    midnight.policy.canSpeak({ text: '还醒着', at: midnight.now() }).waitUntil,
    new Date(2026, 0, 2, 8, 0, 0).getTime(),
  )

  const boundary = harness({ start: new Date(2026, 0, 2, 8, 0, 0).getTime() })
  assert.equal(boundary.policy.canSpeak({ text: '早', at: boundary.now() }).ok, true)
})

test('quiet hours are configurable and an empty list disables them', () => {
  const off = harness({
    config: { policy: { quietHours: [] } },
    start: new Date(2026, 0, 1, 23, 45, 0).getTime(),
  })
  assert.equal(off.policy.canSpeak({ text: '晚安', at: off.now() }).ok, true)
  assert.equal(off.policy.snapshot().quiet, false)

  const custom = harness({
    config: { policy: { quietHours: ['12:00-13:00'] } },
    start: new Date(2026, 0, 1, 12, 30, 0).getTime(),
  })
  assert.equal(custom.policy.canSpeak({ text: '午安', at: custom.now() }).reason, 'quiet-hours')
  assert.equal(
    custom.policy.canSpeak({ text: '午安', at: custom.now() }).waitUntil,
    new Date(2026, 0, 1, 13, 0, 0).getTime(),
  )
})

console.log('speech budgets')

test('at most 3 speeches per 10 minutes, with the exact release time', () => {
  const h = harness()
  h.policy.recordSpoken({ source: 'companion', text: '一', at: h.now() })
  h.advance(60_000)
  h.policy.recordSpoken({ source: 'companion', text: '二', at: h.now() })
  h.advance(60_000)
  h.policy.recordSpoken({ source: 'companion', text: '三', at: h.now() })
  h.advance(60_000)
  h.policy.noteUserActivity({ at: h.now() })

  const blocked = h.policy.canSpeak({ source: 'companion', text: '四', at: h.now() })
  assert.equal(blocked.ok, false)
  assert.equal(blocked.reason, 'budget:10min')
  assert.equal(blocked.waitUntil, h.start + 10 * 60_000)

  assert.equal(h.policy.canSpeak({ text: '四', at: blocked.waitUntil }).ok, true)
  assert.equal(h.policy.snapshot().speak10Min, 3)
})

test('at most 6 speeches per hour across the sliding window', () => {
  const h = harness()
  for (const offset of [0, 1, 11, 12, 21, 22]) {
    h.set(h.start + offset * 60_000)
    h.policy.recordSpoken({ source: 'companion', text: `第${offset}分`, at: h.now() })
  }
  h.set(h.start + 23 * 60_000)
  h.policy.noteUserActivity({ at: h.now() })

  const blocked = h.policy.canSpeak({ text: '再一句', at: h.now() })
  assert.equal(blocked.ok, false)
  assert.equal(blocked.reason, 'budget:hour')
  assert.equal(blocked.waitUntil, h.start + 60 * 60_000)
  assert.equal(h.policy.snapshot().speakHour, 6)
  assert.equal(minute(blocked.waitUntil - h.now()), 37)
})

test('at most 30 speeches per day (configurable for the test)', () => {
  const h = harness({ config: { policy: { speakPerDay: 3, speakPer10Min: 99, speakPerHour: 99 } } })
  for (const offset of [0, 1, 2]) {
    h.set(h.start + offset * 60_000)
    h.policy.recordSpoken({ source: 'companion', text: `第${offset}分`, at: h.now() })
  }
  h.set(h.start + 3 * 60_000)
  h.policy.noteUserActivity({ at: h.now() })
  const blocked = h.policy.canSpeak({ text: '再来', at: h.now() })
  assert.equal(blocked.ok, false)
  assert.equal(blocked.reason, 'budget:day')
  assert.equal(h.policy.snapshot().speakDay, 3)
})

test('textPerHour counts text plus voice together', () => {
  const h = harness({ config: { policy: { textPerHour: 2, speakPer10Min: 99 } } })
  h.policy.recordSpoken({ source: 'companion', text: '文字', at: h.now(), channel: 'text' })
  h.advance(60_000)
  h.policy.recordSpoken({ source: 'companion', text: '语音', at: h.now(), channel: 'voice' })
  h.advance(60_000)
  h.policy.noteUserActivity({ at: h.now() })
  const blocked = h.policy.canSpeak({ text: '第三句', at: h.now() })
  assert.equal(blocked.ok, false)
  assert.equal(blocked.reason, 'text-per-hour')
  assert.equal(h.policy.snapshot().textHour, 2)
})

test('speech budgets are all injected-clock based (nothing leaks from Date.now)', () => {
  const h = harness({ start: new Date(2026, 0, 1, 10, 0, 0).getTime() })
  h.policy.recordSpoken({ text: '一', at: h.now() })
  assert.equal(h.policy.canSpeak({ text: '二', at: h.now() }).ok, true)
  // A fresh policy on a much older clock does not inherit the previous window.
  const other = harness({ start: new Date(2026, 0, 1, 10, 20, 0).getTime() })
  assert.equal(other.policy.snapshot().speakHour, 0)
})

console.log('ignored streak')

test('two ignored speeches silence for 5 minutes, three for 10 minutes', () => {
  const h = harness()
  h.policy.recordSpoken({ source: 'companion', text: '第一句', at: h.now() })
  assert.equal(h.policy.snapshot().ignoredStreak, 1)
  assert.equal(h.policy.canSpeak({ text: '第二句', at: h.now() }).ok, true)
  h.policy.recordSpoken({ source: 'companion', text: '第二句', at: h.now() })
  assert.equal(h.policy.snapshot().ignoredStreak, 2)

  h.advance(60_000)
  const decay = h.policy.canSpeak({ text: '第三句', at: h.now() })
  assert.equal(decay.ok, false)
  assert.equal(decay.reason, 'ignored-streak')
  assert.equal(decay.waitUntil, h.start + 5 * 60_000)

  assert.equal(h.policy.canSpeak({ text: '第三句', at: h.start + 5 * 60_000 }).ok, true)

  h.set(h.start + 5 * 60_000)
  h.policy.recordSpoken({ text: '第三句', at: h.now() })
  assert.equal(h.policy.snapshot().ignoredStreak, 3)
  h.advance(60_000)
  const longDecay = h.policy.canSpeak({ text: '第四句', at: h.now() })
  assert.equal(longDecay.reason, 'ignored-streak')
  assert.equal(longDecay.waitUntil, h.start + 15 * 60_000)
})

test('owner activity resets the ignored streak immediately', () => {
  const h = harness()
  h.policy.recordSpoken({ text: '一', at: h.now() })
  h.policy.recordSpoken({ text: '二', at: h.now() })
  assert.equal(h.policy.canSpeak({ text: '三', at: h.now() }).reason, 'ignored-streak')
  h.policy.noteUserActivity({ at: h.now(), sessionId: 'main' })
  assert.equal(h.policy.snapshot().ignoredStreak, 0)
  assert.equal(h.policy.canSpeak({ text: '三', at: h.now() }).ok, true)
})

console.log('de-duplication')

test('the same hash is not spoken twice within 24 hours', () => {
  const h = harness()
  h.policy.recordSpoken({ source: 'companion', text: '同一画面', hash: 'hash-1', at: h.now() })
  h.advance(60_000)
  h.policy.noteUserActivity({ at: h.now() })
  const blocked = h.policy.canSpeak({ text: '换个说法', hash: 'hash-1', at: h.now() })
  assert.equal(blocked.ok, false)
  assert.equal(blocked.reason, 'duplicate-hash')
  assert.equal(blocked.waitUntil, h.start + 24 * 60 * 60_000)
  assert.equal(h.policy.canSpeak({ text: '别的画面', hash: 'hash-2', at: h.now() }).ok, true)
  h.set(h.start + 24 * 60 * 60_000 + 1)
  assert.equal(h.policy.canSpeak({ text: '同一画面', hash: 'hash-1', at: h.now() }).ok, true)
})

test('an observed hash blocks re-delivery but not the speech about that observation', () => {
  const h = harness()
  const observation = { hash: 'obs-hash', scene: 'sad', gist: '他站在雨里等一个人' }
  h.policy.recordObservation(observation, { at: h.now() })

  // The same frame must not wake the session again…
  const duplicate = h.policy.canDeliver({ ...observation, intensity: 5 }, { at: h.now() })
  assert.equal(duplicate.ok, false)
  assert.equal(duplicate.reason, 'duplicate-hash')

  // …but the reply *to* that frame is still allowed to speak about it.
  assert.equal(h.policy.canSpeak({ text: '他在等人', hash: 'obs-hash', at: h.now() }).ok, true)
})

test('the same scene+gist topic cools down for 10 minutes', () => {
  const h = harness()
  const gist = '他站在雨里等一个人等了整整一个下午直到天黑也没有走开'
  h.policy.recordObservation({ hash: 'a', scene: 'sad', gist }, { at: h.now() })
  const blocked = h.policy.canDeliver(
    { hash: 'b', scene: 'sad', gist: `${gist}，鞋都湿了`, intensity: 5 },
    { at: h.now() },
  )
  assert.equal(blocked.ok, false)
  assert.equal(blocked.reason, 'topic-cooldown')
  assert.equal(blocked.waitUntil, h.start + 10 * 60_000)

  const otherTopic = h.policy.canDeliver({ hash: 'c', scene: 'comedy', gist: '完全不同的画面', intensity: 5 }, { at: h.now() })
  assert.equal(otherTopic.ok, true)

  h.set(h.start + 10 * 60_000 + 1)
  assert.equal(
    h.policy.canDeliver({ hash: 'd', scene: 'sad', gist }, { at: h.now() }).ok,
    true,
  )
})

test('a takeover turn never speaks', () => {
  const { policy } = harness()
  const blocked = policy.canSpeak({ source: 'companion', text: '我也想说', at: DAYTIME, isUserTurn: true })
  assert.equal(blocked.ok, false)
  assert.equal(blocked.reason, 'user-turn')
})

console.log('snapshot')

test('snapshot exposes the UI facts', () => {
  const h = harness()
  h.policy.setDnd({ mainBusy: true })
  h.policy.recordSpoken({ text: '一', hash: 'h-1', at: h.now() })
  h.policy.recordObservation({ hash: 'h-2', scene: 'comedy', gist: '一个笑话' }, { at: h.now() })
  const snapshot = h.policy.snapshot()
  assert.equal(snapshot.speak10Min, 1)
  assert.equal(snapshot.speakHour, 1)
  assert.equal(snapshot.speakDay, 1)
  assert.equal(snapshot.textHour, 1)
  assert.deepEqual(snapshot.dnd, { mainBusy: true, approvalPending: false, subagentRunning: false, fullscreen: false, meeting: false, inputActive: false, screenShared: false })
  assert.equal(snapshot.muted, false)
  assert.equal(snapshot.ignoredStreak, 1)
  assert.equal(snapshot.lastSpokenAt, h.now())
  assert.equal(snapshot.lastSpeechText, '一')
  assert.ok(snapshot.recentHashes >= 2, 'spoken and observed hashes are both retained')
  assert.equal(snapshot.limits.speakPer10Min, 3)
})

test('a custom config is merged over the defaults', () => {
  const h = harness({
    config: { policy: { speakPer10Min: 1, speakPerHour: 2, textPerHour: 3, topicCooldownMin: 5 } },
  })
  assert.equal(h.policy.config.speakPer10Min, 1)
  assert.equal(h.policy.config.speakPerHour, 2)
  assert.equal(h.policy.config.textPerHour, 3)
  assert.equal(h.policy.config.topicCooldownMin, 5)
  assert.equal(h.policy.config.speakPerDay, 30)
})

test('说话间隔：min-gap 阻止连珠炮，窗口过后放行', () => {
  const h = harness({ config: { policy: { minGapSec: 120, speakPer10Min: 99, speakPerHour: 99, speakPerDay: 999, textPerHour: 999, quietHours: [] } } })
  assert.equal(h.policy.config.minGapSec, 120)
  h.policy.recordSpoken({ text: '一' })
  h.advance(30_000)
  const blocked = h.policy.canSpeak({ text: '二', hash: 'h2' })
  assert.equal(blocked.ok, false)
  assert.equal(blocked.reason, 'min-gap')
  assert.equal(blocked.waitUntil, h.now() + 90_000)
  h.advance(91_000)
  const allowed = h.policy.canSpeak({ text: '三', hash: 'h3' })
  assert.equal(allowed.ok, true)
})

test('说话间隔：setMinGap 运行时改值并被快照读到', () => {
  const h = harness({ config: { policy: { quietHours: [] } } })
  assert.equal(h.policy.snapshot().minGapSec, 0)
  assert.equal(h.policy.setMinGap(300), 300)
  assert.equal(h.policy.snapshot().minGapSec, 300)
  h.policy.recordSpoken({ text: '一' })
  h.advance(60_000)
  assert.equal(h.policy.canSpeak({ text: '二', hash: 'h2' }).reason, 'min-gap')
  assert.equal(h.policy.setMinGap(0), 0)
  assert.equal(h.policy.canSpeak({ text: '三', hash: 'h3' }).ok, true)
})

if (failures.length > 0) {
  console.error(`\n${failures.length} policy test(s) failed:`)
  for (const failure of failures) console.error(`  - ${failure}`)
  process.exit(1)
}
console.log(`\n${passed} policy tests passed`)
