/**
 * AC1 · scene matrix, scene text and the debounced scene state machine.
 *
 *   cd plugin && node test/companion-scene.test.mjs
 *
 * Locks: all 10 scene classes carry real rules/examples; `renderScene` has the
 * frozen structure (current + previous + retired rules + baseline); a new scene
 * needs two consistent readings unless forced.
 * Pure Node: fixed clock, no timers, no network.
 */
import assert from 'node:assert/strict'

import {
  SCENE_IDS,
  SCENE_LABELS,
  SCENE_BASELINE,
  normalizeScene,
  sceneRules,
  renderScene,
  clockText,
} from '../src/companion/scene-policy.js'
import { createSceneState } from '../src/companion/scene-state.js'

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

function fixedClock(start) {
  let value = start
  return {
    now: () => value,
    set(next) {
      value = next
      return value
    },
    advance(ms) {
      value += ms
      return value
    },
  }
}

const BASE = new Date(2026, 0, 1, 10, 0, 0).getTime()

console.log('scene-policy: 10-class matrix')

test('SCENE_IDS contains exactly the ten frozen classes', () => {
  assert.deepEqual(
    [...SCENE_IDS].sort(),
    ['action', 'coding', 'comedy', 'game', 'music', 'romance', 'sad', 'study', 'thriller', 'unknown'],
  )
  assert.equal(SCENE_IDS.length, 10)
})

test('every scene id has a Chinese label', () => {
  for (const id of SCENE_IDS) {
    assert.equal(typeof SCENE_LABELS[id], 'string', `missing label for ${id}`)
    assert.ok(SCENE_LABELS[id].length > 0, `empty label for ${id}`)
  }
})

test('every scene class carries real rules and at least two examples', () => {
  for (const id of SCENE_IDS) {
    const rules = sceneRules(id)
    assert.equal(rules.id, id)
    assert.equal(rules.label, SCENE_LABELS[id])
    assert.ok(Array.isArray(rules.allow) && rules.allow.length >= 1, `${id}: allow`)
    assert.ok(Array.isArray(rules.forbid) && rules.forbid.length >= 1, `${id}: forbid`)
    assert.equal(typeof rules.tone, 'string')
    assert.ok(rules.tone.length >= 4, `${id}: tone`)
    assert.equal(typeof rules.length, 'string')
    assert.ok(rules.length.length > 0, `${id}: length`)
    assert.equal(typeof rules.frequency, 'string')
    assert.ok(rules.frequency.length > 0, `${id}: frequency`)
    assert.ok(Array.isArray(rules.examples) && rules.examples.length >= 2, `${id}: examples`)
    for (const example of rules.examples) {
      assert.equal(typeof example, 'string')
      assert.ok(example.trim().length > 0, `${id}: empty example`)
    }
  }
})

test('comedy / sad keep the matrix semantics (A/B contrast)', () => {
  const comedy = sceneRules('comedy')
  const sad = sceneRules('sad')
  assert.ok(comedy.allow.includes('顺梗升级'))
  assert.ok(comedy.forbid.includes('解释笑点'))
  assert.ok(comedy.frequency.includes('30s'))
  assert.ok(sad.allow.includes('允许沉默'))
  assert.ok(sad.forbid.includes('上价值'))
  assert.ok(sad.forbid.includes('玩梗谐音'))
  assert.ok(sad.frequency.includes('一句'))
  // Comedy does not allow the sad rules, and vice versa: the two tones cannot
  // be collapsed into one generic prompt.
  assert.notDeepEqual(comedy.allow, sad.allow)
  assert.notEqual(comedy.tone, sad.tone)
})

test('sceneRules returns copies, not the shared matrix', () => {
  const first = sceneRules('comedy')
  first.allow.push('mutated')
  first.examples.length = 0
  const second = sceneRules('comedy')
  assert.ok(!second.allow.includes('mutated'))
  assert.ok(second.examples.length >= 2)
})

test('normalizeScene accepts ids, Chinese labels and aliases', () => {
  assert.equal(normalizeScene('comedy'), 'comedy')
  assert.equal(normalizeScene('喜剧'), 'comedy')
  assert.equal(normalizeScene('搞笑'), 'comedy')
  assert.equal(normalizeScene('悲伤电影'), 'sad')
  assert.equal(normalizeScene('悲剧'), 'sad')
  assert.equal(normalizeScene('恐怖片'), 'thriller')
  assert.equal(normalizeScene('惊悚/恐怖'), 'thriller')
  assert.equal(normalizeScene('动作片'), 'action')
  assert.equal(normalizeScene('恋爱'), 'romance')
  assert.equal(normalizeScene('游戏'), 'game')
  assert.equal(normalizeScene('学习/课程'), 'study')
  assert.equal(normalizeScene('写代码'), 'coding')
  assert.equal(normalizeScene('音乐'), 'music')
  assert.equal(normalizeScene(' Sad '), 'sad')
})

test('normalizeScene falls back to unknown for anything else', () => {
  assert.equal(normalizeScene('not-a-scene'), 'unknown')
  assert.equal(normalizeScene(''), 'unknown')
  assert.equal(normalizeScene(null), 'unknown')
  assert.equal(normalizeScene(undefined), 'unknown')
  assert.equal(normalizeScene(42), 'unknown')
  assert.equal(normalizeScene({ scene: '喜剧' }), 'comedy')
})

console.log('renderScene: frozen structure')

test('renderScene without previous has no from→to and no retired-rule line', () => {
  const at = new Date(2026, 0, 1, 9, 30, 5).getTime()
  const text = renderScene({ scene: 'sad', confidence: 0.82, at })
  const lines = text.split('\n')
  assert.equal(lines.length, 6)
  assert.equal(lines[0], `[场景] 当前=悲伤电影（置信度 0.82） | at=09:30:05`)
  assert.ok(!text.includes('上一场景'))
  assert.ok(!text.includes('旧规则'))
  assert.ok(text.includes('底线：'))
  assert.ok(text.includes(SCENE_BASELINE))
})

test('renderScene with a previous scene renders from→to, the retired list and the baseline', () => {
  const at = new Date(2026, 0, 1, 0, 41, 12).getTime()
  const text = renderScene(
    { scene: 'sad', confidence: 0.82, at, source: 'classifier' },
    { scene: 'comedy', confidence: 0.7, at: at - 60_000 },
  )
  const expected = [
    '[场景] 当前=悲伤电影（置信度 0.82） | 上一场景=喜剧 | at=00:41:12',
    '旧规则（喜剧：可以顺梗升级、点荒诞细节、自嘲）自本条起失效。',
    '语气：低、慢、承认。先接住情绪，不分析、不玩梗、不上价值。',
    '可以：说人物处境；允许沉默；承认自己被戳中。',
    '禁止：玩梗谐音；上价值；比惨；拆催泪结构。',
    '输出：8–20 字；一段最多一句；不确定就只做表情，不说话。',
    '底线：只依据当前画面和已经看过的片段；绝不预告将要发生的事。',
  ].join('\n')
  assert.equal(text, expected)
  // AC1: 当前 / 上一场景 / from→to / 作废清单 / 底线 all present.
  assert.ok(text.includes('当前=悲伤电影'))
  assert.ok(text.includes('上一场景=喜剧'))
  assert.ok(text.includes('旧规则（喜剧：'))
  assert.ok(text.includes('自本条起失效'))
  assert.ok(text.includes('底线：'))
})

test('renderScene accepts a previous scene id string and an unknown current scene', () => {
  const at = BASE
  const text = renderScene({ scene: 'comedy', confidence: 0.5, at }, 'sad')
  assert.ok(text.includes('当前=喜剧'))
  assert.ok(text.includes('上一场景=悲伤电影'))
  assert.ok(text.includes('旧规则（悲伤电影：可以'))
})

test('renderScene never spoils and always carries the silence hint', () => {
  for (const id of SCENE_IDS) {
    const text = renderScene({ scene: id, confidence: 0.6, at: BASE })
    assert.ok(text.includes('绝不预告将要发生的事'), `${id}: baseline`)
    assert.ok(text.includes('不确定就只做表情，不说话'), `${id}: silence hint`)
  }
})

test('renderScene clamps confidence display and falls back to the injected clock', () => {
  const clock = fixedClock(BASE)
  const text = renderScene({ scene: 'music' }, null, { now: clock.now })
  assert.ok(text.includes(`at=${clockText(BASE)}`))
  assert.ok(text.includes('（置信度 0.50）'))
  const missing = renderScene(null, null, { now: clock.now })
  assert.ok(missing.includes('当前=未知'))
})

console.log('scene-state: debounce and force')

test('state starts on the given scene with no previous', () => {
  const clock = fixedClock(BASE)
  const state = createSceneState({ scene: 'comedy', confidence: 0.9, source: 'initial', now: clock.now })
  const current = state.get()
  assert.equal(current.scene, 'comedy')
  assert.equal(current.label, '喜剧')
  assert.equal(current.confidence, 0.9)
  assert.equal(current.source, 'initial')
  assert.equal(current.since, BASE)
  assert.equal(current.previous, null)
  assert.ok(state.text().includes('当前=喜剧'))
  assert.ok(!state.text().includes('上一场景'))
})

test('a new scene needs two consistent readings before switching', () => {
  const clock = fixedClock(BASE)
  const state = createSceneState({ scene: 'comedy', confidence: 0.9, now: clock.now })

  clock.advance(1000)
  const first = state.observe({ scene: 'sad', confidence: 0.7, at: clock.now() })
  assert.equal(first.changed, false)
  assert.equal(first.applied, false)
  assert.equal(first.current, 'comedy')
  assert.deepEqual(first.pending, { scene: 'sad', count: 1 })
  assert.equal(state.get().scene, 'comedy')

  clock.advance(1000)
  const second = state.observe({ scene: 'sad', confidence: 0.8, at: clock.now() })
  assert.equal(second.changed, true)
  assert.equal(second.applied, true)
  assert.equal(second.previous, 'comedy')
  assert.equal(second.current, 'sad')
  assert.equal(second.pending, null)

  const current = state.get()
  assert.equal(current.scene, 'sad')
  assert.equal(current.confidence, 0.8)
  assert.equal(current.previous, 'comedy')
  assert.equal(current.since, clock.now())
  const text = state.text()
  assert.ok(text.includes('当前=悲伤电影'))
  assert.ok(text.includes('上一场景=喜剧'))
  assert.ok(text.includes('旧规则（喜剧：'), 'old rules are retired in the new text')
  const allowLine = text.split('\n').find(line => line.startsWith('可以：'))
  assert.ok(allowLine.includes('说人物处境'))
  assert.ok(!allowLine.includes('顺梗升级'), 'the retired comedy rule no longer reads as current rules')
})

test('an interleaved scene resets the debounce counter', () => {
  const clock = fixedClock(BASE)
  const state = createSceneState({ scene: 'comedy', now: clock.now })

  state.observe({ scene: 'sad', at: clock.now() })
  state.observe({ scene: 'thriller', at: clock.now() })
  const pending = state.snapshot().pending
  assert.deepEqual(pending, { scene: 'thriller', count: 1 })

  const third = state.observe({ scene: 'thriller', at: clock.now() })
  assert.equal(third.changed, true)
  assert.equal(state.get().scene, 'thriller')
  assert.equal(state.get().previous, 'comedy')
})

test('re-observing the current scene clears a pending switch', () => {
  const clock = fixedClock(BASE)
  const state = createSceneState({ scene: 'comedy', now: clock.now })
  state.observe({ scene: 'sad', at: clock.now() })
  const same = state.observe({ scene: 'comedy', at: clock.now() })
  assert.equal(same.changed, false)
  assert.equal(same.pending, null)
  assert.equal(state.snapshot().pending, null)
})

test('force applies immediately (owner said so / first frame)', () => {
  const clock = fixedClock(BASE)
  const state = createSceneState({ scene: 'unknown', now: clock.now })
  const forced = state.observe({ scene: 'game', confidence: 0.55, source: 'classifier', force: true, at: clock.now() })
  assert.equal(forced.changed, true)
  assert.equal(forced.current, 'game')
  assert.equal(forced.previous, 'unknown')
  assert.equal(state.get().source, 'classifier')
  assert.equal(state.text().includes('上一场景=未知'), true)
})

test('set() forces by default with owner confidence and source', () => {
  const clock = fixedClock(BASE)
  const state = createSceneState({ scene: 'unknown', now: clock.now })
  const result = state.set('sad', { at: clock.now() })
  assert.equal(result.changed, true)
  assert.equal(result.current, 'sad')
  assert.equal(state.get().confidence, 1)
  assert.equal(state.get().source, 'user')
})

test('snapshot counts transitions and keeps the last applied previous', () => {
  const clock = fixedClock(BASE)
  const state = createSceneState({ scene: 'unknown', now: clock.now })
  state.set('comedy', { at: clock.now() })
  state.set('sad', { at: clock.now() })
  const snapshot = state.snapshot()
  assert.deepEqual(snapshot, {
    current: 'sad',
    previous: 'comedy',
    pending: null,
    transitions: 2,
  })
})

test('a scene switch only mutates the closure: text() changes without a new state', () => {
  const clock = fixedClock(BASE)
  const state = createSceneState({ scene: 'comedy', now: clock.now })
  state.set('coding', { at: clock.now() })
  assert.ok(state.text().includes('当前=写代码'))
  assert.ok(state.text().includes('禁止：卖萌'))
  assert.ok(!state.text().includes('禁止：解释笑点'), 'coding text no longer contains comedy forbid rules')
  assert.ok(state.text().includes('旧规则（喜剧：'))
  assert.ok(!state.text().includes('语气：接梗'), 'comedy tone is gone from the active tone line')
})

if (failures.length > 0) {
  console.error(`\n${failures.length} scene test(s) failed:`)
  for (const failure of failures) console.error(`  - ${failure}`)
  process.exit(1)
}
console.log(`\n${passed} scene tests passed`)
