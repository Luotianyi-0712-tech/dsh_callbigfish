/**
 * N6 / M4-1 memory tests.
 *
 *   node plugin/test/memory.test.mjs
 *
 * Covers: three layers, evidence gate, long-term inference ban, TTL/retention,
 * de-duplication, recall, mood weighting, cursor + settings restart recovery,
 * atomic persistence, corrupt-file safety, clear, and the planner brief
 * (cap + redaction + no inference).
 */
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createMemoryStore, EVIDENCE_SOURCES, LONG_TERM_KINDS } from '../memory/store.js'
import { buildMemoryBrief, formatPosition, redactText, selectEntries } from '../memory/select.js'

let passed = 0
const failures = []
const tempDirs = []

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

function tempDir(label = 'memory') {
  const dir = mkdtempSync(path.join(os.tmpdir(), `fatfish-${label}-`))
  tempDirs.push(dir)
  return dir
}

function clockAt(start = 1_750_000_000_000) {
  let now = start
  return {
    now: () => now,
    tick: ms => {
      now += ms
      return now
    },
    set: ms => {
      now = ms
      return now
    },
  }
}

const userSaid = (at, detail) => ({ source: 'user-said', at, ...(detail ? { detail } : {}) })

/* ------------------------------------------------------------------ */
/* API shape + evidence gate                                          */
/* ------------------------------------------------------------------ */

test('createMemoryStore exposes the frozen WBS API', () => {
  const dir = tempDir()
  const store = createMemoryStore({ dir, clock: () => 1000 })
  for (const method of ['session', 'remember', 'recall', 'mood', 'setMood', 'cursor', 'settings', 'clear', 'load', 'flush', 'snapshot']) {
    assert.equal(typeof store[method], 'function', `missing ${method}`)
  }
  assert.equal(store.shortTerm.layer, 'shortTerm')
  assert.equal(store.longTerm.layer, 'longTerm')
  const handle = store.session('s1')
  assert.equal(handle.layer, 'session')
  assert.equal(handle.id, 's1')
  assert.deepEqual(EVIDENCE_SOURCES, ['user-said', 'tool-event', 'screen-observation'])
  assert.deepEqual(LONG_TERM_KINDS, ['fact', 'preference', 'relationship', 'work'])
})

test('remember without evidence is rejected with reason no-evidence', () => {
  const store = createMemoryStore({ dir: tempDir(), clock: () => 1000 })
  store.session('s1')
  const cases = [
    {},
    { evidence: null },
    { evidence: [] },
    { evidence: 'user-said' },
    { evidence: { source: 'user-said' } }, // missing at
    { evidence: { at: 1000 } }, // missing source
    { evidence: { source: 'guess', at: 1000 } },
  ]
  for (const extra of cases) {
    const result = store.remember({ layer: 'shortTerm', kind: 'event', text: '随便猜的', ...extra })
    assert.equal(result.ok, false, JSON.stringify(extra))
    const expected = extra.evidence?.source === 'guess' ? 'inference-source' : 'no-evidence'
    assert.equal(result.reason, expected, JSON.stringify(extra))
  }
  assert.equal(store.snapshot().counts.total, 0)
})

test('three layers store independently and session is runtime-only', () => {
  const dir = tempDir()
  const clock = clockAt()
  const store = createMemoryStore({ dir, clock: clock.now })
  store.session('s1')
  assert.equal(store.remember({ layer: 'session', kind: 'event', text: '当前会话的上下文', evidence: userSaid(clock.now()) }).ok, true)
  assert.equal(store.remember({ layer: 'shortTerm', kind: 'movie', text: '今天看了一部电影', evidence: { source: 'screen-observation', at: clock.now() } }).ok, true)
  assert.equal(store.remember({ layer: 'longTerm', kind: 'preference', text: '主人喜欢白米饭', evidence: userSaid(clock.now()) }).ok, true)
  const snap = store.snapshot()
  assert.deepEqual(snap.counts, { session: 1, shortTerm: 1, longTerm: 1, total: 3 })
  store.flush()
  const restarted = createMemoryStore({ dir, clock: clock.now })
  assert.equal(restarted.session('s1').entries.length, 0, 'session layer must not survive restart')
  assert.equal(restarted.snapshot().counts.shortTerm, 1)
  assert.equal(restarted.snapshot().counts.longTerm, 1)
})

test('bound session handles stay isolated when the active session switches', () => {
  const clock = clockAt()
  const store = createMemoryStore({ dir: tempDir(), clock: clock.now })
  const a = store.session('session-a')
  a.remember({ kind: 'event', text: 'A 会话的记忆', evidence: userSaid(clock.now()) })
  const b = store.session('session-b')
  assert.equal(b.entries.length, 0)
  b.remember({ kind: 'event', text: 'B 会话的记忆', evidence: userSaid(clock.now()) })
  assert.equal(a.entries.length, 1)
  assert.equal(b.entries.length, 1)
  assert.equal(a.entries[0].text, 'A 会话的记忆')
  assert.equal(b.entries[0].text, 'B 会话的记忆')
  assert.equal(a.recall('A').length, 1)
  assert.equal(a.recall('B').length, 0)
  // Writing through the old handle must not hijack the active session.
  a.remember({ kind: 'event', text: 'A 的第二条', evidence: userSaid(clock.now()) })
  assert.equal(store.activeSessionId, 'session-b')
  assert.equal(b.entries.length, 1)
  assert.equal(a.entries.length, 2)
})

test('long-term memory accepts only explicit fact/preference/relationship/work', () => {
  const clock = clockAt()
  const store = createMemoryStore({ dir: tempDir(), clock: clock.now })
  for (const kind of LONG_TERM_KINDS) {
    const result = store.remember({ layer: 'longTerm', kind, text: `${kind} 事实`, evidence: userSaid(clock.now()) })
    assert.equal(result.ok, true, kind)
  }
  for (const kind of ['event', 'observation', 'movie', 'mood']) {
    const result = store.remember({ layer: 'longTerm', kind, text: '推断出来的长期记忆', evidence: userSaid(clock.now()) })
    assert.equal(result.ok, false)
    assert.equal(result.reason, 'inference-rejected', kind)
  }
  const inferred = store.remember({ layer: 'longTerm', kind: 'fact', text: '我猜主人喜欢猫', evidence: userSaid(clock.now()), inferred: true })
  assert.equal(inferred.ok, false)
  assert.equal(inferred.reason, 'inference-rejected')
  const inferenceSource = store.remember({ layer: 'longTerm', kind: 'preference', text: '模型推断', evidence: { source: 'inference', at: clock.now() } })
  assert.equal(inferenceSource.ok, false)
  assert.equal(inferenceSource.reason, 'inference-source')
  assert.equal(store.snapshot().counts.longTerm, LONG_TERM_KINDS.length)
})

/* ------------------------------------------------------------------ */
/* TTL / retention / dedupe / recall                                  */
/* ------------------------------------------------------------------ */

test('TTL entries are invisible after expiry (recall, mood, snapshot)', () => {
  const clock = clockAt()
  const store = createMemoryStore({ dir: tempDir(), clock: clock.now })
  const added = store.remember({
    layer: 'shortTerm', kind: 'event', text: '限时心情记录',
    evidence: { source: 'tool-event', at: clock.now() }, ttlMs: 5000,
    valence: 0.9, arousal: 0.8,
  })
  assert.equal(added.ok, true)
  assert.equal(store.remember({
    layer: 'shortTerm', kind: 'event', text: '没有 TTL 的记录',
    evidence: { source: 'tool-event', at: clock.now() }, valence: -0.2, arousal: 0.2,
  }).ok, true)
  clock.tick(4000)
  assert.equal(store.recall('限时').length, 1)
  clock.tick(2000)
  const moodAfterExpiry = store.mood()
  assert.ok(moodAfterExpiry.samples <= 1, 'expired emotional entry must not stay in mood')
  assert.equal(store.recall('限时').length, 0)
  const snap = store.snapshot()
  assert.equal(snap.counts.shortTerm, 1)
  assert.ok(store.mood().valence < 0.1, 'expired positive emotion must not dominate mood')
})

test('retentionDays prune short-term but never long-term facts', () => {
  const clock = clockAt()
  const store = createMemoryStore({ dir: tempDir(), clock: clock.now })
  store.settings({ retentionDays: 7 })
  store.remember({ layer: 'shortTerm', kind: 'event', text: '七天前的短期记忆', evidence: { source: 'tool-event', at: clock.now() } })
  store.remember({ layer: 'longTerm', kind: 'fact', text: '长期事实', evidence: userSaid(clock.now()) })
  clock.tick(8 * 24 * 60 * 60 * 1000)
  assert.equal(store.recall('七天前').length, 0)
  assert.equal(store.recall('长期事实').length, 1)
  assert.equal(store.snapshot().counts.shortTerm, 0)
})

test('duplicate text updates evidence instead of adding rows', () => {
  const clock = clockAt()
  const store = createMemoryStore({ dir: tempDir(), clock: clock.now })
  const first = store.remember({
    layer: 'longTerm', kind: 'preference', text: '主人喜欢白米饭',
    evidence: userSaid(clock.now(), '第一次'),
  })
  clock.tick(1000)
  const second = store.remember({
    layer: 'longTerm', kind: 'preference', text: '主人喜欢 白米饭。',
    evidence: userSaid(clock.now(), '第二次'), confidence: 0.9,
  })
  assert.equal(first.ok, true)
  assert.equal(second.ok, true)
  assert.equal(second.duplicate, true)
  assert.equal(second.entry.seen, 2)
  assert.equal(second.entry.evidence.length, 2)
  assert.equal(second.entry.confidence, 0.9)
  assert.equal(store.snapshot().counts.longTerm, 1)
  // Same text in another layer is a different memory.
  store.remember({ layer: 'shortTerm', kind: 'event', text: '主人喜欢白米饭', evidence: { source: 'tool-event', at: clock.now() } })
  assert.equal(store.snapshot().counts.shortTerm, 1)
})

test('recall ranks, filters by layer/kind, and respects limit', () => {
  const clock = clockAt()
  const store = createMemoryStore({ dir: tempDir(), clock: clock.now })
  store.remember({ layer: 'longTerm', kind: 'preference', text: '主人喜欢看科幻电影', evidence: userSaid(clock.now()), confidence: 0.9 })
  store.remember({ layer: 'shortTerm', kind: 'movie', text: '今天看的电影是沙丘', evidence: { source: 'screen-observation', at: clock.now() } })
  store.remember({ layer: 'shortTerm', kind: 'event', text: '电影中场休息', evidence: { source: 'tool-event', at: clock.now() } })
  const all = store.recall('电影')
  assert.equal(all.length, 3)
  assert.equal(store.recall('电影', { limit: 1 }).length, 1)
  const longOnly = store.recall('电影', { layer: 'longTerm' })
  assert.equal(longOnly.length, 1)
  assert.equal(longOnly[0].kind, 'preference')
  assert.equal(store.recall('电影', { layer: 'shortTerm', limit: 1 }).length, 1)
  assert.equal(store.recall('不存在的内容').length, 0)
})

/* ------------------------------------------------------------------ */
/* mood / cursor / settings / clear                                   */
/* ------------------------------------------------------------------ */

test('mood is a recency+confidence weighted aggregate of emotional entries', () => {
  const clock = clockAt()
  const store = createMemoryStore({ dir: tempDir(), clock: clock.now })
  store.remember({
    layer: 'shortTerm', kind: 'event', text: '开心的事', evidence: { source: 'tool-event', at: clock.now() },
    valence: 0.8, arousal: 0.8, confidence: 1,
  })
  clock.tick(60 * 1000)
  store.remember({
    layer: 'shortTerm', kind: 'event', text: '平静的事', evidence: { source: 'tool-event', at: clock.now() },
    valence: 0.1, arousal: 0.2, confidence: 1,
  })
  const mood = store.mood()
  assert.ok(mood.valence > 0.3 && mood.valence < 0.8, `valence ${mood.valence}`)
  assert.ok(mood.arousal > 0.4 && mood.arousal < 0.8, `arousal ${mood.arousal}`)
  assert.equal(mood.samples, 2)
  assert.equal(mood.source, 'memory')
  const explicit = store.setMood({ valence: -0.6, arousal: 0.3, label: '低落' })
  assert.equal(explicit.ok, true)
  assert.equal(store.mood().label, '低落')
  assert.equal(store.mood().source, 'explicit')
  assert.equal(store.remember({
    layer: 'shortTerm', kind: 'event', text: '又一次开心', evidence: { source: 'tool-event', at: clock.now() },
    valence: 0.7, arousal: 0.5,
  }).ok, true)
  assert.equal(store.mood().source, 'memory', 'new emotional evidence refines explicit mood')
  store.flush()
  const restarted = createMemoryStore({ dir: store.dir, clock: clock.now })
  assert.equal(restarted.mood().source, 'memory')
})

test('cursor get/set is keyed, persisted, and restart-safe', () => {
  const clock = clockAt()
  const dir = tempDir()
  const store = createMemoryStore({ dir, clock: clock.now })
  store.cursor('movie:dune', { positionMs: 125000, label: '沙丘', episode: '1' })
  store.cursor('game:minecraft', 3600000)
  assert.equal(store.cursor('movie:dune').positionMs, 125000)
  assert.equal(store.cursor('movie:dune').label, '沙丘')
  assert.equal(store.cursor('game:minecraft').positionMs, 3600000)
  assert.equal(Object.keys(store.cursor()).length, 2)
  assert.equal(store.cursor('missing'), null)
  store.flush()
  const restarted = createMemoryStore({ dir, clock: clock.now })
  assert.equal(restarted.cursor('movie:dune').positionMs, 125000)
  assert.equal(restarted.cursor('game:minecraft').positionMs, 3600000)
  assert.equal(restarted.cursor('movie:dune').source, 'screen-observation')
})

test('settings are persisted and a disabled store stops storing/recalling', () => {
  const clock = clockAt()
  const dir = tempDir()
  const store = createMemoryStore({ dir, clock: clock.now })
  store.remember({ layer: 'longTerm', kind: 'preference', text: '喜欢白米饭', evidence: userSaid(clock.now()) })
  assert.deepEqual(store.settings(), { enabled: true, retentionDays: 7 })
  store.settings({ enabled: false })
  const rejected = store.remember({ layer: 'longTerm', kind: 'fact', text: '关闭后的事实', evidence: userSaid(clock.now()) })
  assert.equal(rejected.ok, false)
  assert.equal(rejected.reason, 'disabled')
  assert.deepEqual(store.recall('白米饭'), [])
  const brief = buildMemoryBrief(store, { now: clock.now() })
  assert.equal(brief.disabled, true)
  assert.equal(brief.text, '')
  assert.equal(store.settings({ retentionDays: 0 }).ok, false)
  store.settings({ enabled: true, retentionDays: 30 })
  store.flush()
  const restarted = createMemoryStore({ dir, clock: clock.now })
  assert.deepEqual(restarted.settings(), { enabled: true, retentionDays: 30 })
  assert.equal(restarted.recall('白米饭').length, 1)
})

test('clear removes one layer, cursors, or everything without touching settings', () => {
  const clock = clockAt()
  const store = createMemoryStore({ dir: tempDir(), clock: clock.now })
  store.settings({ retentionDays: 3 })
  store.session('s1')
  store.remember({ layer: 'session', kind: 'event', text: '会话', evidence: userSaid(clock.now()) })
  store.remember({ layer: 'shortTerm', kind: 'event', text: '短期', evidence: { source: 'tool-event', at: clock.now() } })
  store.remember({ layer: 'longTerm', kind: 'preference', text: '长期', evidence: userSaid(clock.now()) })
  store.cursor('movie:x', 1000)
  assert.equal(store.clear('shortTerm').cleared, 1)
  assert.equal(store.snapshot().counts.shortTerm, 0)
  assert.equal(store.clear('longTerm').cleared, 1)
  assert.equal(store.snapshot().counts.longTerm, 0)
  assert.equal(store.clear('cursor').cleared, 1)
  assert.equal(store.cursor('movie:x'), null)
  assert.equal(store.clear('session').cleared, 1)
  store.remember({ layer: 'longTerm', kind: 'fact', text: '再次', evidence: userSaid(clock.now()) })
  store.cursor('movie:y', 2000)
  const all = store.clear('all')
  assert.ok(all.cleared >= 1)
  assert.equal(store.snapshot().counts.total, 0)
  assert.equal(store.cursor('movie:y'), null)
  assert.deepEqual(store.settings(), { enabled: true, retentionDays: 3 })
})

/* ------------------------------------------------------------------ */
/* persistence                                                        */
/* ------------------------------------------------------------------ */

test('flush is atomic (tmp+rename) and leaves no temp file', () => {
  const clock = clockAt()
  const dir = tempDir()
  const store = createMemoryStore({ dir, clock: clock.now })
  store.remember({ layer: 'longTerm', kind: 'fact', text: '原子写', evidence: userSaid(clock.now()) })
  store.remember({ layer: 'shortTerm', kind: 'event', text: '短期', evidence: { source: 'tool-event', at: clock.now() } })
  const result = store.flush()
  assert.equal(result.ok, true)
  const files = readdirSync(dir)
  assert.deepEqual(files, ['memory.json'])
  const raw = JSON.parse(readFileSync(path.join(dir, 'memory.json'), 'utf8'))
  assert.equal(raw.schema, 'dsh.live2d.memory')
  assert.equal(raw.version, 1)
  assert.equal(raw.layers.longTerm.length, 1)
  assert.equal(raw.layers.shortTerm.length, 1)
  assert.ok(raw.savedAt)
})

test('restart restores entries, cursor, settings, mood; session does not leak', () => {
  const clock = clockAt()
  const dir = tempDir()
  const first = createMemoryStore({ dir, clock: clock.now })
  first.session('restart-session')
  first.remember({ layer: 'session', kind: 'event', text: '重启前当前会话', evidence: userSaid(clock.now()) })
  first.remember({
    layer: 'longTerm', kind: 'preference', text: '主人喜欢科幻', evidence: userSaid(clock.now()),
    valence: 0.5, arousal: 0.4,
  })
  first.remember({ layer: 'shortTerm', kind: 'movie', text: '昨天看到沙丘 30 分钟', evidence: { source: 'screen-observation', at: clock.now() } })
  first.cursor('movie:dune', { positionMs: 1800000, label: '沙丘' })
  first.settings({ retentionDays: 14 })
  first.flush()
  clock.tick(5000)
  const second = createMemoryStore({ dir, clock: clock.now })
  assert.equal(second.activeSessionId, null)
  assert.equal(second.session('restart-session').entries.length, 0)
  assert.equal(second.recall('科幻', { layer: 'longTerm' }).length, 1)
  assert.equal(second.recall('沙丘', { layer: 'shortTerm' }).length, 1)
  assert.equal(second.cursor('movie:dune').positionMs, 1800000)
  assert.equal(second.settings().retentionDays, 14)
  assert.ok(second.mood().valence > 0.4)
  // new writes survive another restart too
  second.remember({ layer: 'longTerm', kind: 'fact', text: '重启后写入', evidence: userSaid(clock.now()) })
  second.flush()
  const third = createMemoryStore({ dir, clock: clock.now })
  assert.equal(third.recall('重启后写入').length, 1)
})

test('corrupt memory file is quarantined instead of crashing', () => {
  const dir = tempDir()
  writeFileSync(path.join(dir, 'memory.json'), '{not json')
  const store = createMemoryStore({ dir, clock: () => 1000 })
  assert.equal(store.snapshot().counts.total, 0)
  assert.ok(store.stats.loadError)
  assert.ok(readdirSync(dir).some(name => name.includes('.corrupt-')))
})

test('entries missing evidence are dropped when loading a tampered file', () => {
  const dir = tempDir()
  writeFileSync(path.join(dir, 'memory.json'), JSON.stringify({
    schema: 'dsh.live2d.memory',
    version: 1,
    settings: { enabled: true, retentionDays: 7 },
    mood: { valence: 0, arousal: 0.3, label: 'neutral', source: 'default', updatedAt: 1 },
    cursors: {},
    layers: {
      shortTerm: [
        { kind: 'event', text: '没有证据的伪造条目', confidence: 0.9, createdAt: 1000, updatedAt: 1000 },
        { kind: 'event', text: '有证据的条目', evidence: [{ source: 'user-said', at: 1000 }], confidence: 0.8, createdAt: 1000, updatedAt: 1000 },
      ],
      longTerm: [],
    },
  }))
  const store = createMemoryStore({ dir, clock: () => 2000 })
  assert.equal(store.snapshot().counts.shortTerm, 1)
  assert.equal(store.recall('有证据').length, 1)
  assert.equal(store.recall('伪造').length, 0)
})

/* ------------------------------------------------------------------ */
/* planner brief                                                      */
/* ------------------------------------------------------------------ */

test('buildMemoryBrief is capped, includes cursor/ mood, and excludes inference', () => {
  const clock = clockAt()
  const store = createMemoryStore({ dir: tempDir(), clock: clock.now })
  store.remember({ layer: 'longTerm', kind: 'preference', text: '主人喜欢科幻电影', evidence: userSaid(clock.now()), valence: 0.6, arousal: 0.5 })
  store.remember({ layer: 'shortTerm', kind: 'movie', text: '今天看沙丘', evidence: { source: 'screen-observation', at: clock.now() } })
  // Inferred short-term observations are allowed in storage but must stay out of prompts.
  assert.equal(store.remember({
    layer: 'shortTerm', kind: 'observation', text: '我猜主人其实喜欢恐怖片',
    evidence: { source: 'tool-event', at: clock.now() }, inferred: true,
  }).ok, true)
  store.cursor('movie:dune', { positionMs: 600000, label: '沙丘' })
  const brief = buildMemoryBrief(store, { now: clock.now(), limit: 5 })
  assert.ok(brief.text.includes('已确认的陪伴记忆'))
  assert.ok(brief.text.includes('主人喜欢科幻电影'))
  assert.ok(brief.text.includes('《沙丘》看到 10:00'))
  assert.ok(!brief.text.includes('恐怖片'), 'inferred entry leaked into brief')
  assert.ok(brief.entries.length <= 5)
  assert.equal(brief.entries.filter(entry => entry.kind === 'progress').length <= 1, true)
  assert.equal(brief.disabled, false)
  for (const entry of brief.entries) {
    assert.ok(entry.source && entry.source !== 'inference')
    assert.ok(entry.at)
  }
})

test('buildMemoryBrief redacts paths/secrets/emails/phones/URLs', () => {
  const clock = clockAt()
  const store = createMemoryStore({ dir: tempDir(), clock: clock.now })
  const secretText = '密钥 sk-abcdefghijklmnop 在 /home/user/private/secret.txt，邮箱 someone@example.com，电话 13800138000，链接 https://secret.example/key'
  store.remember({ layer: 'longTerm', kind: 'fact', text: secretText, evidence: userSaid(clock.now()) })
  const brief = buildMemoryBrief(store, { now: clock.now() })
  assert.ok(!brief.text.includes('sk-abcdefghijklmnop'))
  assert.ok(!brief.text.includes('/home/user'))
  assert.ok(!brief.text.includes('someone@example.com'))
  assert.ok(!brief.text.includes('13800138000'))
  assert.ok(!brief.text.includes('secret.example'))
  assert.ok(brief.text.includes('<密钥>'))
  assert.ok(brief.text.includes('<路径>'))
  assert.ok(brief.text.includes('<邮箱>'))
  assert.ok(brief.text.includes('<电话>'))
  assert.ok(brief.text.includes('<链接>'))
  assert.ok(brief.redacted >= 4)
  assert.equal(redactText('a@b.com 10:00'), '<邮箱> 10:00')
})

test('buildMemoryBrief enforces maxChars and entry limit', () => {
  const clock = clockAt()
  const store = createMemoryStore({ dir: tempDir(), clock: clock.now })
  for (let i = 0; i < 20; i++) {
    store.remember({
      layer: i % 2 === 0 ? 'longTerm' : 'shortTerm',
      kind: i % 2 === 0 ? 'preference' : 'event',
      text: `第 ${i} 条记忆：` + '主人喜欢的东西'.repeat(6),
      evidence: i % 2 === 0 ? userSaid(clock.now()) : { source: 'tool-event', at: clock.now() },
    })
  }
  const brief = buildMemoryBrief(store, { now: clock.now(), limit: 9, maxChars: 420 })
  assert.ok(brief.entries.length <= 9)
  assert.ok(brief.text.length <= 540, `text ${brief.text.length}`)
  assert.equal(brief.truncated, true)
  const tiny = buildMemoryBrief(store, { now: clock.now(), limit: 3, maxChars: 200 })
  assert.ok(tiny.entries.length <= 3)
  assert.ok(tiny.text.length <= 320)
})

test('selectEntries returns evidence-backed entries only and formatPosition works', () => {
  const clock = clockAt()
  const store = createMemoryStore({ dir: tempDir(), clock: clock.now })
  store.remember({ layer: 'longTerm', kind: 'preference', text: '偏好', evidence: userSaid(clock.now()) })
  store.remember({ layer: 'shortTerm', kind: 'event', text: '事件', evidence: { source: 'tool-event', at: clock.now() } })
  store.remember({ layer: 'shortTerm', kind: 'event', text: '推断', evidence: { source: 'tool-event', at: clock.now() }, inferred: true })
  const entries = selectEntries(store, { now: clock.now() })
  assert.equal(entries.length, 2)
  assert.ok(entries.every(entry => entry.source === 'user-said' || entry.source === 'tool-event'))
  assert.equal(formatPosition(0), '0:00')
  assert.equal(formatPosition(125000), '2:05')
  assert.equal(formatPosition(3723000), '1:02:03')
  assert.equal(formatPosition(-1), '')
})

/* ------------------------------------------------------------------ */

for (const dir of tempDirs) {
  try {
    rmSync(dir, { recursive: true, force: true })
  } catch {}
}

if (failures.length) {
  console.error(`\nmemory tests FAILED: ${failures.length} failure(s), ${passed} passed`)
  for (const failure of failures) console.error(` - ${failure}`)
  process.exit(1)
}
console.log(`\nmemory tests passed (${passed} checks)`)
