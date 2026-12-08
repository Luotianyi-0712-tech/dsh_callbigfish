/**
 * 说话间隔 = 节拍模式（companion 2.2）
 *
 * 用户原话：「说话间隔设成 15 秒」= 每过 15 秒必须根据观察到的东西说一次，
 * 不能随机、不能因为「没什么可说的」就不说。
 *
 * 钉住：
 *   a) 到点后即使 intensity=1、骰子返回 99（必不出）也会说；
 *   b) 未到 15 秒仍被 min-gap 拦住；
 *   c) 静音 / 安静时段 / 安静档 / 硬 DND 仍能拦，ambient DND（inputActive 等）不拦；
 *   d) 节拍模式下 screen-loop 跳过 pSample 骰子、有效间隔 ≤ N、不再给浏览器层让位；
 *   e) 没有观察时沉默，且 lastSilent.reason = 'cadence-no-observation'；
 *   f) 预算（10 分钟 / 小时 / 今天 / textPerHour）到顶，节拍照样说；
 *   g) 普通（未设间隔）行为不变：强度门槛、导演沉默、骰子、浏览器让位照旧。
 *
 * Run: node --test test/companion-cadence.test.mjs
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

import { createCompanionPolicy } from '../src/companion/policy.js'
import { createSceneState } from '../src/companion/scene-state.js'
import { createSessionBridge } from '../src/companion/session-bridge.js'
import { createObservation, hasObservationMaterial } from '../src/companion/observation.js'
import { createScreenLoop } from '../src/companion/screen-loop.js'
import { createCompanionRuntime } from '../src/companion/runtime.js'
import { planAct } from '../src/companion/voice/director.js'
import { buildVoicePrompt } from '../src/companion/voice/prompt.js'
import { createVoiceEngine } from '../src/companion/voice/index.js'
import { createCueBus } from '../bridge/cue-bus.js'

const BASE = new Date(2026, 0, 1, 10, 0, 0).getTime() // 白天：默认安静时段之外
// `createSessionBridge` 的默认 sessionId（config.session.sessionId 缺省时用它），
// 假 host 的事件也按这个 id 投递。
const SESSION_ID = 'live2d-companion-web'
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

/* ------------------------------------------------------------------ */
/* helpers                                                             */
/* ------------------------------------------------------------------ */

function cadenceConfig(extra = {}) {
  return {
    policy: { minGapSec: 15, quietHours: [], ...(extra.policy || {}) },
    screen: { pSpeak: 40, intervalSec: 12, pSample: 0, ...(extra.screen || {}) },
    browser: { enabled: false },
    session: { enabled: true, transcript: 'off', ...(extra.session || {}) },
    ...(extra.companion || {}),
  }
}

function policyHarness({ config = cadenceConfig(), start = BASE, roll = 0.99 } = {}) {
  let current = start
  const policy = createCompanionPolicy({ config, now: () => current, random: () => roll })
  return {
    policy,
    now: () => current,
    start: current,
    advance(ms) {
      current += ms
      return current
    },
    set(time) {
      current = time
      return current
    },
  }
}

function voiceStub({ texts = ['诶，这段我熟。', '后面要出事。'] } = {}) {
  const calls = []
  let index = 0
  return {
    calls,
    available: () => true,
    async speak(input) {
      calls.push(input)
      const line = texts[Math.min(index++, texts.length - 1)]
      return {
        ok: true,
        silent: false,
        act: 'react',
        text: line,
        beats: [line],
        emotion: 'smug',
        intensity: 0.7,
        utterance: { text: line, at: input.at, mode: 'watch', emotion: 'smug' },
      }
    },
    commit: () => ({ ok: true }),
    noteUser: () => ({ ok: true }),
    setMode: () => null,
    snapshot: () => ({ mode: 'human' }),
  }
}

function voiceHarness({ config = cadenceConfig(), voice = voiceStub() } = {}) {
  let current = BASE
  const policy = createCompanionPolicy({ config, now: () => current, random: () => 0.99 })
  const sceneState = createSceneState({ now: () => current })
  const bus = createCueBus({ ringSize: 64, now: () => current })
  const bridge = createSessionBridge({
    agents: null,
    bus,
    policy,
    sceneState,
    config,
    now: () => current,
    random: () => 0.99,
    sessionId: SESSION_ID,
    voice,
  })
  return {
    bridge,
    policy,
    voice,
    bus,
    now: () => current,
    advance(ms) {
      current += ms
      return current
    },
    set(time) {
      current = time
      return current
    },
  }
}

function speechFrames(bus) {
  return bus.snapshot().filter(frame => frame.type === 'speech')
}

function observationAt(h, extra = {}) {
  return createObservation({
    source: 'screen',
    scene: 'comedy',
    gist: '画面里有人被泼了一身咖啡',
    comment: '总裁被泼了一身咖啡，僵在原地。',
    intensity: 8,
    at: h.now(),
    ...extra,
  })
}

/* ---------------- classic 会话路径的假宿主（只测节拍投递） ---------------- */

function fakeAgentCtx() {
  const listeners = new Map()
  return {
    listeners,
    systemPrompt: { section: () => () => {} },
    tools: { restrict: () => () => {} },
    on(name, listener) {
      if (!listeners.has(name)) listeners.set(name, [])
      listeners.get(name).push(listener)
      return () => {
        const list = listeners.get(name) ?? []
        const index = list.indexOf(listener)
        if (index >= 0) list.splice(index, 1)
      }
    },
    emit(name, ...args) {
      for (const listener of [...(listeners.get(name) ?? [])]) listener(...args)
    },
  }
}

function fakeAgents() {
  const state = { latest: null }
  function publish(id, options) {
    const agentCtx = fakeAgentCtx()
    const events = []
    const agent = {
      id,
      status: 'idle',
      followups: [],
      session: { id, log: events, append: () => events },
      followup(message) {
        this.followups.push(message)
      },
      cancel() {},
    }
    state.latest = { agent, agentCtx }
    options.setup?.(agentCtx, agent)
    return { agent, dispose: async () => {} }
  }
  return {
    state,
    agents: {
      get: () => null,
      async resume(options) {
        return publish(options.resumeSessionId, options)
      },
      async create(options) {
        return publish(options.sessionId, options)
      },
    },
  }
}

function classicHarness({ config = cadenceConfig() } = {}) {
  let current = BASE
  const fake = fakeAgents()
  const policy = createCompanionPolicy({ config, now: () => current, random: () => 0.99 })
  // 场景一开始就是 comedy，避免「场景变化必送达」把节拍投递的判定搅乱。
  const sceneState = createSceneState({ scene: 'comedy', now: () => current })
  const bus = createCueBus({ ringSize: 64, now: () => current })
  const bridge = createSessionBridge({
    agents: fake.agents,
    bus,
    policy,
    sceneState,
    config,
    now: () => current,
    random: () => 0.99,
    sessionId: SESSION_ID,
  })
  return {
    bridge,
    policy,
    bus,
    now: () => current,
    advance(ms) {
      current += ms
      return current
    },
    get agent() {
      return fake.state.latest?.agent
    },
    get agentCtx() {
      return fake.state.latest?.agentCtx
    },
  }
}

function emitChunks(agentCtx, agent, { turn = 1, chunks = [] } = {}) {
  const attemptId = `a${turn}`
  agentCtx.emit('agent/assistant-stream', { agent, frame: { type: 'start', attemptId, revision: 1, turn, step: 1 } })
  for (const text of chunks) {
    agentCtx.emit('agent/assistant-stream', {
      agent,
      frame: { type: 'chunk', attemptId, revision: 1, index: 0, chunk: { type: 'text-delta', text } },
    })
  }
  agentCtx.emit('agent/assistant-stream', {
    agent,
    frame: {
      type: 'end',
      attemptId,
      revision: 1,
      index: chunks.length,
      outcome: { kind: 'committed', eventType: 'assistant/message', seq: 5 },
    },
  })
}

function emitTurnEnd(agentCtx, turn, at) {
  agentCtx.emit('session/event', { id: SESSION_ID }, { type: 'turn/end', data: { turn }, time: at, seq: 9 })
}

/* ================================================================== */
/* a) 到点必说：强度 1 + 骰子 99                                       */
/* ================================================================== */

test('a) 到点后强度 1、骰子 99 也必须说；b) 未到 15 秒被 min-gap 拦住', () => {
  const h = policyHarness()
  const material = { scene: 'comedy', gist: '画面里有人被泼了一身咖啡', intensity: 1, hash: 'cad-1' }

  // 还没说过：节拍本来就已经到点（dueAt 0 = 现在），骰子不参与。
  assert.deepEqual(h.policy.snapshot().cadence, { enabled: true, dueAt: 0, due: true })
  assert.equal(h.policy.canDeliver(material).reason, 'cadence')
  assert.equal(h.policy.canSpeak({ text: '嗯', at: h.now() }).reason, 'cadence')

  h.policy.recordSpoken({ text: '第一句', at: h.now() })
  assert.deepEqual(h.policy.snapshot().cadence, { enabled: true, dueAt: BASE + 15_000, due: false })

  // b) 14.999 秒：min-gap 仍然拦住，waitUntil 是精确的到点时刻。
  h.advance(14_999)
  const early = h.policy.canSpeak({ text: '太早', at: h.now() })
  assert.equal(early.ok, false)
  assert.equal(early.reason, 'min-gap')
  assert.equal(early.waitUntil, BASE + 15_000)
  // 投递面也没被节拍强行放行（骰子仍是 99）。
  assert.equal(h.policy.canDeliver({ ...material, hash: 'cad-2' }).ok, false)

  // a) 15 秒整：即使强度 1、骰子 99，两个闸门都放行。
  h.advance(1)
  const due = h.policy.canSpeak({ text: '到点了', at: h.now() })
  assert.equal(due.ok, true)
  assert.equal(due.reason, 'cadence')
  assert.equal(h.policy.canDeliver({ ...material, hash: 'cad-2' }).reason, 'cadence')

  const snapshot = h.policy.snapshot()
  assert.deepEqual(snapshot.cadence, { enabled: true, dueAt: BASE + 15_000, due: true })
  // 设置页仍在读的字段保持原样（0 = 现在就能说）。
  assert.equal(snapshot.nextSpeakAt, BASE + 15_000)
  assert.equal(snapshot.gapRemainingMs, 0)
  assert.equal(snapshot.minGapSec, 15)
})

/* ================================================================== */
/* c) 用户显式关掉的东西仍然算数                                       */
/* ================================================================== */

test('c) 静音 / 安静时段 / 安静档 / 硬 DND 仍然拦得住节拍', () => {
  // 静音
  const muted = policyHarness()
  muted.policy.muteFor(60_000)
  assert.equal(muted.policy.canSpeak({ text: '嗯', at: muted.now() }).reason, 'muted')
  assert.equal(muted.policy.canDeliver({ gist: '画面', intensity: 1 }, { at: muted.now() }).reason, 'muted')

  // 安静时段（默认 23:30–08:00；这里不覆盖 quietHours，让出厂配置生效）
  const late = policyHarness({
    config: { policy: { minGapSec: 15 }, screen: { pSpeak: 40 } },
    start: new Date(2026, 0, 1, 23, 45, 0).getTime(),
  })
  assert.equal(late.policy.snapshot().quiet, true)
  assert.equal(late.policy.canSpeak({ text: '晚安', at: late.now() }).reason, 'quiet-hours')
  assert.equal(late.policy.canDeliver({ gist: '画面', intensity: 1 }, { at: late.now() }).reason, 'quiet-hours')

  // 安静档：用户显式选的档位优先于间隔。
  const quiet = policyHarness()
  quiet.policy.setPassion('quiet')
  assert.equal(quiet.policy.canSpeak({ text: '嗯', at: quiet.now() }).reason, 'passion-quiet')
  assert.equal(quiet.policy.canDeliver({ gist: '画面', intensity: 9 }, { at: quiet.now() }).reason, 'passion-quiet')

  // 真正不可用的硬 DND。
  for (const key of ['approvalPending', 'fullscreen', 'meeting']) {
    const h = policyHarness()
    h.policy.setDnd({ [key]: true })
    assert.equal(h.policy.canSpeak({ text: '嗯', at: h.now() }).reason, `dnd:${key}`, `${key}: speak`)
    assert.equal(h.policy.canDeliver({ gist: '画面', intensity: 9 }, { at: h.now() }).reason, `dnd:${key}`, `${key}: deliver`)
    assert.equal(h.policy.snapshot().dnd[key], true, 'the fact stays visible in state/UI')
  }

  // 非阻断的 ambient / turn 事实不拦节拍（也不被加进阻断名单）。
  const ambient = policyHarness()
  ambient.policy.setDnd({ mainBusy: true, subagentRunning: true, inputActive: true, screenShared: true })
  assert.equal(ambient.policy.canSpeak({ text: '嗯', at: ambient.now() }).reason, 'cadence')
  assert.equal(ambient.policy.canDeliver({ gist: '画面', intensity: 1 }, { at: ambient.now() }).reason, 'cadence')
})

/* ================================================================== */
/* f) 预算到顶也照说                                                   */
/* ================================================================== */

test('f) 说话预算（10 分钟 / 小时 / 今天 / textPerHour）到顶，节拍照样说', () => {
  const h = policyHarness({
    config: cadenceConfig({
      policy: {
        minGapSec: 15,
        quietHours: [],
        speakPer10Min: 1,
        speakPerHour: 1,
        speakPerDay: 1,
        textPerHour: 1,
      },
    }),
  })
  h.policy.recordSpoken({ text: '第一句', hash: 'same-frame', at: h.now() })
  assert.equal(h.policy.snapshot().speak10Min, 1)
  assert.equal(h.policy.snapshot().speakDay, 1)

  h.advance(16_000)
  // 同一画面、同一 hash、预算全满：普通模式必拦，节拍模式必须放行。
  const verdict = h.policy.canSpeak({ text: '第二句', hash: 'same-frame', at: h.now() })
  assert.equal(verdict.ok, true)
  assert.equal(verdict.reason, 'cadence')
  assert.equal(h.policy.canDeliver({ gist: '同一画面', hash: 'same-frame', intensity: 1 }, { at: h.now() }).reason, 'cadence')

  // 没有节拍时，这些预算是真的会拦（对照组：证明不是把预算删掉了）。
  const plain = policyHarness({
    config: cadenceConfig({
      policy: { minGapSec: 0, quietHours: [], speakPer10Min: 1, speakPerHour: 1, speakPerDay: 1, textPerHour: 1 },
    }),
  })
  plain.policy.recordSpoken({ text: '第一句', hash: 'same-frame', at: plain.now() })
  plain.advance(16_000)
  assert.equal(plain.policy.canSpeak({ text: '第二句', hash: 'fresh', at: plain.now() }).reason, 'budget:10min')
})

/* ================================================================== */
/* 导演 / 提示词：不让配合沉默                                         */
/* ================================================================== */

test('导演：节拍到点时低强度也开口；没有材料才沉默（不再看 intensity）', () => {
  const ledger = { lastUser: null, lastSpoken: { at: BASE - 1_000 }, threads: () => [] }
  const mild = { intensity: 1, gist: '窗外下雨了', comment: null }

  // 普通模式行为不变：强度 1、刚说过话 → 沉默。
  assert.equal(planAct({ observation: mild, ledger, now: () => BASE }).act, 'silent')

  const cadence = planAct({ observation: mild, ledger, now: () => BASE, cadence: true })
  assert.equal(cadence.act, 'react')
  assert.equal(cadence.reason, 'cadence')

  // 只有场景标签 / 强度数字、没有可说的材料 → 允许沉默，但原因写清楚。
  const bare = { intensity: 9, scene: 'comedy' }
  const blind = planAct({ observation: bare, ledger, now: () => BASE, cadence: true })
  assert.equal(blind.act, 'silent')
  assert.equal(blind.reason, 'cadence-no-observation')
  assert.equal(hasObservationMaterial(bare), false)

  // 安静档优先于节拍。
  assert.equal(planAct({ observation: mild, ledger, now: () => BASE, cadence: true, passion: 'quiet' }).reason, 'passion-quiet')

  // 提示词里带一句「到点必说」，让模型知道这一拍不许沉默。
  const prompt = buildVoicePrompt({ act: 'react', observation: mild, cadence: true, now: () => BASE })
  assert.match(prompt.messages[0].content[0].text, /\[节拍\].*必须开口/)
  assert.doesNotMatch(buildVoicePrompt({ act: 'react', observation: mild, now: () => BASE }).messages[0].content[0].text, /\[节拍\]/)
})

test('引擎：节拍一拍不接受模型 silent，会重写成一句；两次都沉默才算失败', async () => {
  const responses = ['{"silent":true}', '{"beats":["窗外下雨了。"],"emotion":"neutral"}']
  let index = 0
  const calls = []
  const llm = {
    stream(options) {
      calls.push(options)
      const response = responses[Math.min(index, responses.length - 1)]
      index += 1
      return (async function* generate() {
        yield { type: 'text-delta', text: response }
      })()
    },
  }
  const config = { companion: { session: { provider: 'p', model: 'm' }, voice: { mode: 'human', timeoutMs: 500 } } }
  const engine = createVoiceEngine({ llm, config, now: () => BASE })
  const result = await engine.speak({ observation: { gist: '窗外下雨', intensity: 1 }, cadence: true, at: BASE })
  assert.equal(result.ok, true)
  assert.equal(result.silent, false)
  assert.deepEqual(result.beats, ['窗外下雨了。'])
  assert.equal(calls.length, 2)
  assert.match(calls[0].messages[0].content[0].text, /\[节拍\]/)
  assert.match(calls[1].messages.at(-1).content[0].text, /这一轮是到点的一拍/)

  // 模型两次都沉默：这是失败（不静默地漏一拍），不是「成功的不说」。
  let silentIndex = 0
  const silentLlm = {
    stream() {
      silentIndex += 1
      return (async function* generate() {
        yield { type: 'text-delta', text: '{"silent":true}' }
      })()
    },
  }
  const stubborn = createVoiceEngine({ llm: silentLlm, config, now: () => BASE })
  const failed = await stubborn.speak({ observation: { gist: 'x', intensity: 1 }, cadence: true, at: BASE })
  assert.equal(failed.ok, false)
  assert.equal(failed.reason, 'cadence-silent')
  assert.equal(silentIndex, 2)
})

/* ================================================================== */
/* 端到端（voice 路径）：到点必说，按 lastSpokenAt 计时                */
/* ================================================================== */

test('a) voice 端到端：16 秒后强度 1 的观察照样说出口（骰子 99）', async () => {
  const h = voiceHarness()
  const first = h.bridge.submit(observationAt(h))
  assert.equal(first.accepted, true)
  await sleep(10)
  assert.equal(speechFrames(h.bus).length, 1)
  assert.equal(h.bridge.snapshot().policy.lastSpokenAt, BASE)
  assert.equal(h.bridge.snapshot().cadence.due, false)

  h.advance(16_000)
  const second = h.bridge.submit(observationAt(h, { gist: '画面还是那个画面', intensity: 1 }))
  assert.equal(second.accepted, true)
  await sleep(10)
  assert.equal(speechFrames(h.bus).length, 2)
  assert.equal(h.bridge.snapshot().policy.lastSpokenAt, BASE + 16_000)
  assert.equal(h.bridge.snapshot().cadence.due, false)
  assert.equal(h.bridge.snapshot().cadence.dueAt, BASE + 31_000)
})

test('b) voice 端到端：5 秒后的观察被 min-gap 拦住，不说、只记原因', async () => {
  const h = voiceHarness()
  h.bridge.submit(observationAt(h))
  await sleep(10)
  assert.equal(speechFrames(h.bus).length, 1)

  h.advance(5_000)
  const blocked = h.bridge.submit(observationAt(h, { gist: '第二条', hash: undefined }))
  assert.equal(blocked.accepted, false)
  assert.equal(blocked.reason, 'min-gap')
  await sleep(10)
  assert.equal(speechFrames(h.bus).length, 1, '间隔里绝不发布')
  assert.equal(h.bridge.snapshot().lastSilent.reason, 'min-gap')
  assert.equal(h.bridge.snapshot().policy.lastSpokenAt, BASE, '发布失败/被丢弃不重置计时')
})

/* ================================================================== */
/* 节拍心跳：到点用最近一条观察开口                                    */
/* ================================================================== */

test('cadenceTick：到点用 14 秒时被拦下的那条观察开口（不必等下一次采样）', async () => {
  const h = voiceHarness()
  h.bridge.submit(observationAt(h))
  await sleep(10)
  assert.equal(speechFrames(h.bus).length, 1)

  h.advance(14_000)
  const held = observationAt(h, { gist: '十四秒时看到的画面' })
  assert.equal(h.bridge.submit(held).reason, 'min-gap')

  // 还没到点：心跳什么都不做，也不写 lastSilent。
  const early = h.bridge.cadenceTick({ at: h.now() })
  assert.equal(early.ok, false)
  assert.equal(early.reason, 'not-due')

  h.advance(1_000)
  const tick = h.bridge.cadenceTick({ at: h.now() })
  assert.equal(tick.ok, true)
  assert.equal(tick.reason, 'cadence')
  await sleep(10)
  assert.equal(speechFrames(h.bus).length, 2)
  // 用的是那条被拦下的观察，不是凭空编的。
  assert.equal(h.voice.calls.at(-1).observation.hash, held.hash)
  assert.equal(h.voice.calls.at(-1).cadence, true)
  assert.equal(h.bridge.snapshot().policy.lastSpokenAt, h.now())
})

test('e) 到点但没有可用观察 → 沉默 + lastSilent=cadence-no-observation', async () => {
  const h = voiceHarness()
  // 上一拍已经说过一句（模拟：屏幕层刚刚说过的画面）。
  const spokenAbout = observationAt(h, { gist: '上一拍说过的画面' })
  h.bridge.record(spokenAbout)
  h.policy.recordSpoken({ text: '第一句', hash: spokenAbout.hash, at: h.now() })

  h.advance(16_000)
  const tick = h.bridge.cadenceTick({ at: h.now() })
  assert.equal(tick.ok, false)
  assert.equal(tick.reason, 'cadence-no-observation')
  assert.equal(h.bridge.snapshot().lastSilent.reason, 'cadence-no-observation')
  assert.equal(speechFrames(h.bus).length, 0, '没有观察就绝不凭空编一句')

  // 新的观察一到，同一拍就能恢复说话。
  const fresh = observationAt(h, { gist: '新出现的一幕' })
  assert.equal(h.bridge.submit(fresh).accepted, true)
  await sleep(10)
  assert.equal(speechFrames(h.bus).length, 1)
})

test('e) 静音时心跳不冒泡：仍被用户的显式设置拦住', () => {
  const h = voiceHarness()
  h.policy.muteFor(60_000, 'user')
  const tick = h.bridge.cadenceTick({ at: h.now() })
  assert.equal(tick.ok, false)
  assert.equal(tick.reason, 'muted')
  assert.equal(h.bridge.snapshot().lastSilent.reason, 'muted')
  assert.equal(speechFrames(h.bus).length, 0)
})

test('f) 端到端：预算用完（speakPer10Min=1）后节拍照样说', async () => {
  const voice = voiceStub({ texts: ['第一句。', '第二句。'] })
  const h = voiceHarness({
    voice,
    config: cadenceConfig({ policy: { minGapSec: 15, quietHours: [], speakPer10Min: 1, speakPerHour: 99, speakPerDay: 999, textPerHour: 99 } }),
  })
  h.bridge.submit(observationAt(h))
  await sleep(10)
  assert.equal(speechFrames(h.bus).length, 1)
  assert.equal(h.bridge.snapshot().policy.speak10Min, 1)

  h.advance(16_000)
  const second = h.bridge.submit(observationAt(h, { gist: '换了个画面' }))
  assert.equal(second.accepted, true)
  await sleep(10)
  assert.equal(speechFrames(h.bus).length, 2, '预算满了也不能让节拍落空')
  assert.equal(h.bridge.snapshot().policy.speak10Min, 2)
})

/* ================================================================== */
/* classic 会话路径：到点把最近一条观察再投一次                        */
/* ================================================================== */

test('classic：节拍到点会把最近一条观察再投给陪伴会话（会话路径也能跟上节拍）', async () => {
  const h = classicHarness()
  assert.equal(await h.bridge.start(), true)

  // 第一拍：从未说过 → 节拍已到点，直接投递。
  h.bridge.submit(observationAt(h))
  assert.equal(h.agent.followups.length, 1)
  emitChunks(h.agentCtx, h.agent, { turn: 1, chunks: ['诶，这段我熟。'] })
  emitTurnEnd(h.agentCtx, 1, h.now())
  assert.equal(speechFrames(h.bus).length, 1)
  assert.equal(h.policy.snapshot().lastSpokenAt, BASE)

  // 14 秒时来了一条观察：还没到点 → 投递被普通闸门拦下，但进了 bridge 的记忆。
  h.advance(14_000)
  const held = observationAt(h, { gist: '十四秒时看到的画面' })
  const early = h.bridge.submit(held)
  assert.equal(early.accepted, false)
  assert.equal(h.agent.followups.length, 1)

  // 到点：心跳把这条观察再投一次，不需要等新的采样。
  h.advance(1_000)
  const tick = h.bridge.cadenceTick({ at: h.now() })
  assert.equal(tick.ok, true)
  assert.equal(tick.reason, 'cadence')
  assert.equal(h.agent.followups.length, 2)
  assert.match(h.agent.followups[1].content[0].text, /十四秒时看到的画面/)

  // 这一轮落字后照样发布（会话路径的节拍点也会真的出声）。
  emitChunks(h.agentCtx, h.agent, { turn: 2, chunks: ['后面要出事。'] })
  emitTurnEnd(h.agentCtx, 2, h.now())
  assert.equal(speechFrames(h.bus).length, 2)
  assert.equal(h.policy.snapshot().lastSpokenAt, h.now())

  // 心跳不会每秒重投：刚说过，下一拍还没到。
  assert.equal(h.bridge.cadenceTick({ at: h.now() }).reason, 'not-due')
  assert.equal(h.agent.followups.length, 2)
})

/* ================================================================== */
/* d) screen-loop：采样必须跟得上节拍                                  */
/* ================================================================== */

const FRAME = {
  id: 'cap-cadence',
  jpegBase64: Buffer.from('fake-jpeg-bytes').toString('base64'),
  width: 1280,
  height: 720,
  foreground: { title: 'Chrome — 某视频', process: 'chrome.exe' },
  fullscreen: false,
  inputIdleMs: 120,
  music: null,
  at: 0,
}

function makeCapture() {
  const calls = []
  return {
    calls,
    available: () => true,
    async request(options) {
      calls.push(options)
      return FRAME
    },
  }
}

function makeVision() {
  const calls = []
  return {
    calls,
    async analyze(input) {
      calls.push(input)
      return { scene: 'comedy', comment: '画面里有人在笑。', intensity: 6, gist: '有人在笑' }
    },
  }
}

function makeBridge() {
  const submissions = []
  return {
    submissions,
    submit(observation) {
      submissions.push(observation)
      return { accepted: true, reason: 'ok', observationId: observation.id }
    },
  }
}

function cadenceLoop({ gapMs, screen = {}, browserActive = true } = {}) {
  const capture = makeCapture()
  const vision = makeVision()
  const bridge = makeBridge()
  let gap = gapMs
  const loop = createScreenLoop({
    capture,
    vision,
    bridge,
    config: { screen: { intervalSec: 12, pSample: 0, maxSilenceSec: 120, ...screen } },
    now: () => 0,
    random: () => 99,
    isBrowserActive: () => browserActive,
    cadenceGapMs: () => gap,
  })
  return {
    loop,
    capture,
    vision,
    bridge,
    setGap(next) {
      gap = next
    },
  }
}

test('d) screen-loop：节拍模式下 pSample=0 + 骰子 99 + 浏览器活跃，照样截屏', async () => {
  const h = cadenceLoop({ gapMs: 15_000 })
  await h.loop.tick(0)
  assert.equal(h.capture.calls.length, 1)
  // 12 秒（intervalSec）那一刻：普通模式会被骰子/浏览器让位拦下，节拍模式必须采样。
  await h.loop.tick(12_000)
  assert.equal(h.capture.calls.length, 2)
  assert.equal(h.loop.snapshot().skipped.sample, undefined)
  assert.equal(h.loop.snapshot().skipped['browser-active'], undefined)
  assert.deepEqual(h.loop.snapshot().cadence, { enabled: true, gapMs: 15_000 })
  assert.equal(h.bridge.submissions.length, 2)
})

test('d) screen-loop：N 比 intervalSec 短时有效间隔压到 N', async () => {
  const h = cadenceLoop({ gapMs: 15_000, screen: { intervalSec: 60 } })
  await h.loop.tick(0)
  assert.equal(h.capture.calls.length, 1)
  await h.loop.tick(14_999)
  assert.equal(h.capture.calls.length, 1, '差 1 毫秒也不提前')
  assert.equal(h.loop.snapshot().skipped.interval, 1)
  await h.loop.tick(15_000)
  assert.equal(h.capture.calls.length, 2, '每 N 秒至少有一次观察')
})

test('d/g) 对照组：关掉节拍后，骰子、浏览器让位、间隔照旧生效', async () => {
  const plain = cadenceLoop({ gapMs: 0 })
  // 浏览器活跃时普通模式连第一次采样都不做（既有行为，节拍模式才改动它）。
  await plain.loop.tick(0)
  assert.equal(plain.capture.calls.length, 0)
  await plain.loop.tick(12_000)
  assert.equal(plain.capture.calls.length, 0)
  assert.equal(plain.loop.snapshot().skipped['browser-active'], 2)
  assert.deepEqual(plain.loop.snapshot().cadence, { enabled: false, gapMs: 0 })

  const dice = cadenceLoop({ gapMs: 0, browserActive: false })
  await dice.loop.tick(0)
  assert.equal(dice.capture.calls.length, 1)
  await dice.loop.tick(12_000)
  assert.equal(dice.capture.calls.length, 1)
  assert.equal(dice.loop.snapshot().skipped.sample, 1)
})

/* ================================================================== */
/* runtime 接线                                                       */
/* ================================================================== */

test('runtime：设置里的「说话间隔」接到策略与屏幕层（真 runtime）', async () => {
  const bus = createCueBus({ ringSize: 32 })
  const runtime = createCompanionRuntime({
    ctx: null,
    bus,
    config: {
      companion: {
        enabled: true,
        session: { enabled: false },
        screen: { enabled: true, intervalSec: 60, pSample: 0, maxSilenceSec: 999 },
        browser: { enabled: false },
        policy: { minGapSec: 0, quietHours: [] },
      },
    },
  })
  assert.equal(runtime.snapshot().policy.cadence.enabled, false)
  assert.equal(runtime.snapshot().screen.cadence.enabled, false)

  // 设置页写 15 秒（真实路径：applySettings → policy.setMinGap）。
  const applied = runtime.applySettings({ minGapSec: 15 })
  assert.equal(applied.minGapSec, 15)
  assert.equal(runtime.snapshot().policy.cadence.enabled, true)
  assert.deepEqual(runtime.snapshot().screen.cadence, { enabled: true, gapMs: 15_000 })

  // 屏幕层必须按 N 秒采样：intervalSec=60 被压到 15 秒。
  runtime.capture.setAvailable(true)
  const first = runtime.screen.tick(0)
  const request = bus.snapshot().find(frame => frame.type === 'screen.request')
  assert.ok(request, 'first cadence tick must request a frame')
  runtime.capture.resolve(request.data.id, { jpegBase64: 'AAAA', width: 32, height: 18 })
  await first
  assert.equal(runtime.screen.snapshot().captures, 1)

  const second = runtime.screen.tick(15_000)
  const next = bus.snapshot().filter(frame => frame.type === 'screen.request').at(-1)
  runtime.capture.resolve(next.data.id, { jpegBase64: 'BBBB', width: 32, height: 18 })
  await second
  assert.equal(runtime.screen.snapshot().captures, 2, '15 秒那一拍必须重新采样')
})

test('runtime：节拍心跳在启动时登记、停止时清理（接线回归）', () => {
  const source = readFileSync(new URL('../src/companion/runtime.js', import.meta.url), 'utf8')
  assert.match(source, /const CADENCE_TICK_MS = 1000/)
  assert.match(source, /session\?\.cadenceTick\?\.\(\)/)
  assert.match(source, /startCadenceTicker\(\)/)
  assert.match(source, /stopCadenceTicker\(\)/)
  assert.match(source, /cadenceGapMs: \(\) => Number\(policy\.config\?\.minGapSec\) \* 1000 \|\| 0/)
})
