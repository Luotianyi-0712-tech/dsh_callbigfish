/**
 * N4B planner tests.
 *
 * Run: node test/planner.test.mjs
 * Style follows p6-contract.test.mjs: plain asserts, printed summary, non-zero
 * exit on failure. The shared rules module (owned by the Speech Agent) is the
 * real dependency here — these tests fail loudly if it is missing rather than
 * silently passing against a stub.
 */
import assert from 'node:assert/strict'
import { createPlanner, planCacheKey, classifyPlannerFailure, loadSharedPlan, PLANNER_DEFAULTS } from '../planner.js'
import { parsePlannerResponse, beatsToPlan, extractJsonObject } from '../planner-schema.js'
import { buildPlannerMessages, PLANNER_SYSTEM_PROMPT } from '../planner-prompt.js'
import { createModelRoute } from '../routes.js'

const shared = await loadSharedPlan()
assert.ok(shared, 'shared/plan.js is missing — Speech Agent has not landed it yet')
assert.equal(typeof shared.planFromRules, 'function')
assert.equal(typeof shared.normalizePlan, 'function')

let passed = 0
const failures = []
function check(name, fn) {
  try {
    fn()
    passed += 1
  } catch (error) {
    failures.push(`${name}: ${error.message}`)
  }
}
async function checkAsync(name, fn) {
  try {
    await fn()
    passed += 1
  } catch (error) {
    failures.push(`${name}: ${error.message}`)
  }
}

/* ------------------------------------------------------------------ */
/* helpers                                                             */
/* ------------------------------------------------------------------ */

function streamOf(text, { chunks = 3 } = {}) {
  const size = Math.max(1, Math.ceil(text.length / chunks))
  return (async function* () {
    for (let i = 0; i < text.length; i += size) {
      yield { type: 'text-delta', index: 0, text: text.slice(i, i + size) }
    }
    yield { type: 'finish', reason: 'stop' }
  })()
}

/** ctx whose llm.stream is scripted; records the options it received. */
function mockCtx(handler, { session } = {}) {
  const calls = []
  return {
    calls,
    ctx: {
      ...(session ? { session: { get: (id) => (id === session.id ? session : null) } } : {}),
      llm: {
        stream(options) {
          calls.push(options)
          return handler(options, calls.length)
        },
      },
    },
  }
}

function planFor(text, beats) {
  return JSON.stringify({ version: 1, beats })
}

const clock = () => {
  let t = 1_000_000
  return { now: () => t, tick: (ms) => { t += ms }, set: (v) => { t = v } }
}

const LONG_TEXT = '先说结论：这次瓶颈不在渲染，而在订阅链路。'.repeat(1)
  + '第一，订阅链路每条消息都会重建一次模型，代价远大于绘制。'.repeat(3)
  + '第二，缓存的键没有带上版本号，热更新之后会读到旧帧。'.repeat(3)
  + '所以本鱼建议先修链路，再谈性能。'

const GOOD_BEATS = (text) => {
  const len = text.length
  const beats = [{ startChar: 0, endChar: Math.min(20, len), emotion: 'happy', intensity: 0.8, motion: 'hand_raise', look: 'user', outfit: 'keep' }]
  const mid = Math.min(150, len - 1)
  if (mid > 27 && len - 1 - mid >= 27) beats.push({ startChar: mid, endChar: Math.min(mid + 20, len), emotion: 'neutral', intensity: 0.5, motion: 'none', look: 'screen', outfit: 'keep' })
  beats.push({ startChar: Math.max(0, len - 20), endChar: len, emotion: 'smug', intensity: 0.6, motion: 'point_on', look: 'user', outfit: 'keep' })
  // keep ascending + no overlap
  return beats.filter((beat, index, all) => index === 0 || beat.startChar >= all[index - 1].endChar)
}

/* ------------------------------------------------------------------ */
/* 1. shared contract sanity                                           */
/* ------------------------------------------------------------------ */

check('rules plan covers text and is deterministic', () => {
  const a = shared.planFromRules('主人早安呀，本鱼等你等到尾巴都打结了。')
  const b = shared.planFromRules('主人早安呀，本鱼等你等到尾巴都打结了。')
  assert.ok(a && Array.isArray(a.segments) && a.segments.length >= 1)
  assert.deepEqual(a, b)
  assert.equal(a.segments[0].startChar, 0)
  assert.equal(a.segments.at(-1).endChar, a.text.length)
})

check('rules plan gives >=3 beats on a 500-char reply', () => {
  const big = LONG_TEXT.repeat(Math.ceil(500 / LONG_TEXT.length)).slice(0, 500)
  const plan = shared.planFromRules(big)
  assert.ok(plan, 'rules plan must exist for long text')
  assert.ok(plan.segments.length >= 3, `expected >=3 beats, got ${plan.segments.length}`)
  for (const segment of plan.segments) assert.ok(segment.endChar - segment.startChar <= 40)
})

/* ------------------------------------------------------------------ */
/* 2. no route -> rules only                                           */
/* ------------------------------------------------------------------ */

await checkAsync('no route: rules plan, zero llm calls', async () => {
  const c = clock()
  const planner = createPlanner({ ctx: {}, config: {}, now: c.now })
  const out = await planner.plan('主人早安呀，本鱼等你等到尾巴都打结了。')
  assert.equal(out.planSource, 'rules')
  assert.equal(out.reason, 'no-route')
  assert.ok(out.plan && out.plan.segments.length >= 1)
  assert.equal(planner.stats().llmCalls, 0)
})

await checkAsync('no llm service but configured route: falls back, no throw', async () => {
  const c = clock()
  const planner = createPlanner({ ctx: {}, config: { planner: { provider: 'p', model: 'm' } }, now: c.now })
  const out = await planner.plan('今天好累')
  assert.equal(out.planSource, 'rules')
  assert.equal(out.reason, 'no-llm')
})

/* ------------------------------------------------------------------ */
/* 3. happy path                                                       */
/* ------------------------------------------------------------------ */

await checkAsync('valid llm plan is returned as planSource=llm', async () => {
  const c = clock()
  const text = '主人早安呀，本鱼等你等到尾巴都打结了。'
  const { ctx, calls } = mockCtx(() => streamOf(planFor(text, GOOD_BEATS(text))))
  const planner = createPlanner({ ctx, config: { planner: { provider: 'deepseek', model: 'v4' } }, now: c.now })
  const out = await planner.plan(text, { sessionId: 's-1' })
  assert.equal(out.planSource, 'llm')
  assert.ok(out.plan)
  assert.equal(out.plan.segments[0].startChar, 0)
  assert.equal(out.plan.segments.at(-1).endChar, text.length)
  assert.ok(out.rules, 'rules plan is always included')
  assert.equal(calls.length, 1)
  assert.equal(calls[0].provider, 'deepseek')
  assert.equal(calls[0].model, 'v4')
  assert.equal(calls[0].temperature, PLANNER_DEFAULTS.temperature)
  assert.equal(calls[0].maxTokens, PLANNER_DEFAULTS.maxTokens)
  assert.ok(Array.isArray(calls[0].messages) && calls[0].messages.length > 1)
  assert.ok(String(calls[0].system).includes('表演导演'))
})

await checkAsync('route comes from the session request/header when config has none', async () => {
  const c = clock()
  const text = '主人早安呀，本鱼等你等到尾巴都打结了。'
  const { ctx, calls } = mockCtx(() => streamOf(planFor(text, GOOD_BEATS(text))), {
    session: { id: 'sess-9', header: { config: { provider: 'dsh-opencode-go', model: 'deepseek-v4.1-flash', reasoningEffort: 'high' } } },
  })
  const planner = createPlanner({ ctx, config: {}, now: c.now })
  await planner.plan(text, { sessionId: 'sess-9' })
  assert.equal(calls.length, 1)
  assert.equal(calls[0].provider, 'dsh-opencode-go')
  assert.equal(calls[0].model, 'deepseek-v4.1-flash')
  assert.equal(calls[0].reasoningEffort, 'high')
  assert.equal(calls[0].sessionId, 'sess-9')
})

/* ------------------------------------------------------------------ */
/* 4. timeout / 429 / quota / invalid output                           */
/* ------------------------------------------------------------------ */

await checkAsync('timeout aborts the call and falls back within budget', async () => {
  const c = clock()
  const { ctx } = mockCtx(() => (async function* () { await new Promise(() => {}) })())
  const planner = createPlanner({
    ctx,
    config: { planner: { provider: 'p', model: 'm', timeoutMs: 40 } },
    now: c.now,
  })
  const started = performance.now()
  const out = await planner.plan('主人早安呀，本鱼等你等到尾巴都打结了。')
  const elapsed = performance.now() - started
  assert.equal(out.planSource, 'rules')
  assert.equal(out.reason, 'timeout')
  assert.ok(out.plan, 'rules plan must still be returned')
  assert.ok(elapsed < 1000, `fallback took ${elapsed.toFixed(0)}ms`)
})

await checkAsync('429 / RATE_LIMIT falls back to rules', async () => {
  const c = clock()
  const { ctx } = mockCtx(() => (async function* () { throw Object.assign(new Error('rate limited'), { code: 'RATE_LIMIT', status: 429 }) })())
  const planner = createPlanner({ ctx, config: { planner: { provider: 'p', model: 'm' } }, now: c.now })
  const out = await planner.plan('今天好累')
  assert.equal(out.planSource, 'rules')
  assert.equal(out.reason, 'rate-limit')
})

await checkAsync('QUOTA message falls back to rules', async () => {
  const c = clock()
  const { ctx } = mockCtx(() => (async function* () { throw new Error('QUOTA: 当前请求的额度已用尽') })())
  const planner = createPlanner({ ctx, config: { planner: { provider: 'p', model: 'm' } }, now: c.now })
  const out = await planner.plan('今天好累')
  assert.equal(out.planSource, 'rules')
  assert.equal(out.reason, 'rate-limit')
})

await checkAsync('invalid JSON -> plan:null + rules reason', async () => {
  const c = clock()
  const { ctx } = mockCtx(() => streamOf('抱歉，我不会 JSON'))
  const planner = createPlanner({ ctx, config: { planner: { provider: 'p', model: 'm' } }, now: c.now })
  const out = await planner.plan('主人早安呀，本鱼等你等到尾巴都打结了。')
  assert.equal(out.plan, null)
  assert.equal(out.planSource, 'rules')
  assert.equal(out.reason, 'invalid-json')
  assert.ok(out.rules && out.rules.segments.length >= 1, 'client still gets a usable rules plan')
})

await checkAsync('schema violation (bad emotion) -> plan:null + schema reason', async () => {
  const c = clock()
  const text = '主人早安呀，本鱼等你等到尾巴都打结了。'
  const bad = text
  const { ctx } = mockCtx(() => streamOf(planFor(bad, [{ startChar: 0, endChar: 6, emotion: 'joy', intensity: 0.8 }])))
  const planner = createPlanner({ ctx, config: { planner: { provider: 'p', model: 'm' } }, now: c.now })
  const out = await planner.plan(text)
  assert.equal(out.plan, null)
  assert.equal(out.planSource, 'rules')
  assert.ok(String(out.reason).startsWith('schema:'), out.reason)
})

await checkAsync('plan that does not span the text -> uncovered-or-invalid', async () => {
  const c = clock()
  const text = '主人早安呀，本鱼等你等到尾巴都打结了。今天也要好好吃饭。'
  const { ctx } = mockCtx(() => streamOf(planFor(text, [
    { startChar: 0, endChar: 6, emotion: 'happy', intensity: 0.8 },
    { startChar: 20, endChar: 22, emotion: 'neutral', intensity: 0.5 },
  ])))
  const planner = createPlanner({ ctx, config: { planner: { provider: 'p', model: 'm' } }, now: c.now })
  const out = await planner.plan(text)
  assert.equal(out.plan, null)
  assert.equal(out.planSource, 'rules')
  assert.equal(out.reason, 'uncovered-or-invalid')
})

await checkAsync('fenced JSON is accepted', async () => {
  const c = clock()
  const text = '主人早安呀，本鱼等你等到尾巴都打结了。'
  const fenced = '```json\n' + planFor(text, GOOD_BEATS(text)) + '\n```'
  const { ctx } = mockCtx(() => streamOf(fenced))
  const planner = createPlanner({ ctx, config: { planner: { provider: 'p', model: 'm' } }, now: c.now })
  const out = await planner.plan(text)
  assert.equal(out.planSource, 'llm')
})

/* ------------------------------------------------------------------ */
/* 5. cache + throttle                                                 */
/* ------------------------------------------------------------------ */

await checkAsync('cache: same text hits cache, no second llm call', async () => {
  const c = clock()
  const text = '主人早安呀，本鱼等你等到尾巴都打结了。'
  const { ctx, calls } = mockCtx(() => streamOf(planFor(text, GOOD_BEATS(text))))
  const planner = createPlanner({ ctx, config: { planner: { provider: 'p', model: 'm' } }, now: c.now })
  const first = await planner.plan(text, { sessionId: 's-a' })
  assert.equal(first.cached, undefined)
  const second = await planner.plan(text, { sessionId: 's-b' })
  assert.equal(second.planSource, 'llm')
  assert.equal(second.cached, true)
  assert.equal(calls.length, 1)
  assert.equal(planner.stats().cacheHits, 1)
})

await checkAsync('cache bounded at 64 entries (LRU)', async () => {
  const c = clock()
  let calls = 0
  const { ctx } = mockCtx((options) => {
    calls += 1
    // valid single-window plan for whatever text was sent
    const text = options.messages.at(-1).content[0].text
    const len = Number((text.match(/text\.length = (\d+)/) || [])[1] || 10)
    return streamOf(JSON.stringify({ version: 1, beats: [{ startChar: 0, endChar: Math.min(40, len), emotion: 'neutral', intensity: 0.5, motion: 'none', look: 'user', outfit: 'keep' }] }))
  })
  const planner = createPlanner({ ctx, config: { planner: { provider: 'p', model: 'm' } }, now: c.now })
  for (let i = 0; i < 70; i++) {
    await planner.plan(`文本 ${i}`.padEnd(10, '啊'), { sessionId: `s-${i}` })
    c.tick(2000)
  }
  assert.equal(planner.stats().cacheSize, 64)
  assert.equal(planner.stats().cacheSize <= 64, true)
})

await checkAsync('one llm request per session per 2s', async () => {
  const c = clock()
  const text = '主人早安呀，本鱼等你等到尾巴都打结了。'
  // Plan derived from the requested text length so a changed text still validates.
  const { ctx, calls } = mockCtx((options) => {
    const req = options.messages.at(-1).content[0].text
    const len = Number((req.match(/text\.length = (\d+)/) || [])[1] || text.length)
    const beats = len < 40
      ? [{ startChar: 0, endChar: len, emotion: 'happy', intensity: 0.8, motion: 'hand_raise', look: 'user', outfit: 'keep' }]
      : [{ startChar: 0, endChar: 12, emotion: 'happy', intensity: 0.8, motion: 'hand_raise', look: 'user', outfit: 'keep' },
         { startChar: len - 20, endChar: len, emotion: 'smug', intensity: 0.6, motion: 'point_on', look: 'user', outfit: 'keep' }]
    return streamOf(JSON.stringify({ version: 1, beats }))
  })
  const planner = createPlanner({ ctx, config: { planner: { provider: 'p', model: 'm' } }, now: c.now })
  await planner.plan(text, { sessionId: 's-1' })
  c.tick(500)
  const throttled = await planner.plan(text, { sessionId: 's-1' })
  assert.equal(throttled.reason, 'throttled')
  assert.equal(throttled.planSource, 'rules')
  assert.ok(throttled.plan, 'throttled call still returns a rules plan')
  assert.equal(calls.length, 1)
  c.tick(1600)
  // different text so the cache cannot answer for us — this proves the window opened
  const third = await planner.plan(text + '晚安', { sessionId: 's-1' })
  assert.equal(third.planSource, 'llm')
  assert.equal(calls.length, 2)
})

/* ------------------------------------------------------------------ */
/* 6. schema helpers / route                                          */
/* ------------------------------------------------------------------ */

check('extractJsonObject survives prose and fences', () => {
  assert.equal(extractJsonObject('前言 {"a":1} 后话').a, 1)
  assert.equal(extractJsonObject('```json\n{"a":{"b":2}}\n```').a.b, 2)
  assert.equal(extractJsonObject('no json here'), null)
})

check('parsePlannerResponse defaults motion/look/outfit', () => {
  const out = parsePlannerResponse('{"version":1,"beats":[{"startChar":0,"endChar":5,"emotion":"happy","intensity":0.8}]}')
  assert.equal(out.ok, true)
  assert.equal(out.value.beats[0].motion, 'none')
  assert.equal(out.value.beats[0].look, 'user')
  assert.equal(out.value.beats[0].outfit, 'keep')
})

check('beatsToPlan keeps offsets and text', () => {
  const plan = beatsToPlan({ beats: [{ startChar: 0, endChar: 3, emotion: 'happy', intensity: 1, motion: 'none', look: 'user', outfit: 'keep' }] }, 'abc')
  assert.deepEqual(plan, {
    version: 1,
    text: 'abc',
    segments: [{ startChar: 0, endChar: 3, emotion: 'happy', intensity: 1, motion: 'none', look: 'user', outfit: 'keep' }],
  })
})

check('prompt carries the window rules and enums', () => {
  const { system, messages } = buildPlannerMessages({ text: 'abc', maxBeats: 4 })
  assert.ok(system.includes('startChar = 0'))
  assert.ok(system.includes('endChar = text.length'))
  assert.ok(system.includes('hand_raise'))
  assert.ok(system.includes('tracking_lost'))
  assert.equal(messages.at(-1).role, 'user')
  assert.ok(messages.at(-1).content[0].text.includes('maxBeats = 4'))
})

check('classifyPlannerFailure maps codes', () => {
  assert.equal(classifyPlannerFailure(Object.assign(new Error('x'), { code: 'planner-timeout' })), 'timeout')
  assert.equal(classifyPlannerFailure(new Error('429 too many requests')), 'rate-limit')
  assert.equal(classifyPlannerFailure(new Error('QUOTA 已用尽')), 'rate-limit')
  assert.equal(classifyPlannerFailure(new Error('boom')), 'error')
})

check('planCacheKey separates provider/model/prompt', () => {
  const a = planCacheKey({ text: 't', provider: 'p1', model: 'm' })
  const b = planCacheKey({ text: 't', provider: 'p2', model: 'm' })
  assert.notEqual(a, b)
  assert.match(a, /^[0-9a-f]{64}$/)
})

await checkAsync('POST ?op=plan returns llm JSON; GET stays untouched', async () => {
  const c = clock()
  const text = '主人早安呀，本鱼等你等到尾巴都打结了。'
  const { ctx } = mockCtx(() => streamOf(planFor(text, GOOD_BEATS(text))))
  const planner = createPlanner({ ctx, config: { planner: { provider: 'p', model: 'm' } }, now: c.now })
  const route = createModelRoute({}, { planner })
  const res = await route.handle(new Request('http://x/api/live2d-fatfish?op=plan', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text, sessionId: 's-route' }),
  }))
  assert.equal(res.status, 200)
  const body = await res.json()
  assert.equal(body.planSource, 'llm')
  assert.equal(body.schemaVersion, 1)

  const bad = await route.handle(new Request('http://x/api/live2d-fatfish?op=plan', { method: 'POST', body: '{' }))
  assert.equal(bad.status, 400)

  const empty = await route.handle(new Request('http://x/api/live2d-fatfish?op=plan', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: '  ' }),
  }))
  assert.equal(empty.status, 400)

  const other = await route.handle(new Request('http://x/api/live2d-fatfish?op=other', { method: 'POST' }))
  assert.equal(other.status, 405)

  // GET path unchanged: no modelDir configured -> 503 JSON, exactly as before.
  const get = await route.handle(new Request('http://x/api/live2d-fatfish?op=info'))
  assert.equal(get.status, 503)
})

await checkAsync('POST ?op=plan without a planner answers 503 (no throw)', async () => {
  const route = createModelRoute({})
  const res = await route.handle(new Request('http://x/api/live2d-fatfish?op=plan', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: 'hi' }),
  }))
  assert.equal(res.status, 503)
})

/* ------------------------------------------------------------------ */

if (failures.length) {
  console.error(`planner tests FAILED: ${failures.length} failure(s), ${passed} passed`)
  for (const failure of failures) console.error(' -', failure)
  process.exit(1)
}
console.log(`planner tests passed (${passed} checks)`)
console.log(`shared/plan.js loaded from ../shared/plan.js (PLAN_VERSION=${shared.PLAN_VERSION})`)
