/**
 * AC2 + AC3 · persistent companion session bridge.
 *
 *   cd plugin && node test/companion-session.test.mjs
 *
 * Uses a fake `agents` registry (`create/resume/get`), a fake agent context
 * (scoped prompt section, tool restriction, event listeners), the real cue-bus,
 * policy and scene state, and an injected clock — no live DSH host, no sleeps
 * beyond a couple of event-loop ticks for the queue drain.
 */
import assert from 'node:assert/strict'

import os from 'node:os'

import { createCueBus } from '../bridge/cue-bus.js'
import { createCompanionPolicy } from '../src/companion/policy.js'
import { createSceneState } from '../src/companion/scene-state.js'
import { createObservation } from '../src/companion/observation.js'
import { createSessionBridge, resolveSessionCwd } from '../src/companion/session-bridge.js'

let passed = 0
const failures = []

async function test(name, fn) {
  try {
    await fn()
    passed += 1
    console.log(`  ok  ${name}`)
  } catch (error) {
    failures.push(`${name}: ${error.stack || error.message}`)
    console.error(`  FAIL ${name}: ${error.message}`)
  }
}

const BASE = new Date(2026, 0, 1, 10, 0, 0).getTime()
const SESSION_ID = 'live2d-companion-web'

function fakeAgent(id, agentCtx = null) {
  const events = []
  const session = {
    id,
    log: events,
    /** Mimic `Session.append([[type, data, opts], …])` incl. sync dispatch. */
    append(batch) {
      const inputs = Array.isArray(batch) && Array.isArray(batch[0]) ? batch : []
      const committed = inputs.map(input => {
        const [type, data, opts] = input
        const event = {
          type,
          data,
          ...(opts && typeof opts === 'object' ? opts : {}),
          seq: events.length,
          time: BASE,
        }
        events.push(event)
        return event
      })
      if (agentCtx) for (const event of committed) agentCtx.emit('session/event', session, event)
      return committed
    },
  }
  return {
    id,
    status: 'idle',
    session,
    followups: [],
    followup(message) {
      this.followups.push(message)
    },
    cancel() {
      this.cancelled = true
    },
  }
}

function fakeAgentCtx() {
  const listeners = new Map()
  const sections = []
  const restrictions = []
  return {
    sections,
    restrictions,
    listeners,
    systemPrompt: {
      section(config) {
        sections.push(config)
        return () => {
          const index = sections.indexOf(config)
          if (index >= 0) sections.splice(index, 1)
        }
      },
    },
    tools: {
      restrict(filter) {
        restrictions.push(filter)
        return () => {}
      },
    },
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
  const calls = { get: [], resume: [], create: [] }
  const state = { resumeError: null, createError: null, existing: null, latest: null, disposed: 0 }

  function publish(id, options) {
    const agentCtx = fakeAgentCtx()
    const agent = fakeAgent(id, agentCtx)
    const handle = {
      agent,
      dispose: async () => {
        state.disposed += 1
      },
    }
    state.latest = { agent, agentCtx, handle }
    options.setup?.(agentCtx, agent)
    return handle
  }

  const agents = {
    get(id) {
      calls.get.push(id)
      return state.existing ?? null
    },
    async resume(options) {
      calls.resume.push(options)
      if (state.resumeError) throw state.resumeError
      return publish(options.resumeSessionId, options)
    },
    async create(options) {
      calls.create.push(options)
      if (state.createError) throw state.createError
      return publish(options.sessionId, options)
    },
  }
  return { agents, calls, state }
}

function fakeLogger() {
  return {
    warns: [],
    warn(message, detail) {
      this.warns.push({ message, detail })
    },
  }
}

function harness({
  config = {},
  sessionTitle = null,
  agents: agentsOverride = null,
  scene = 'unknown',
  workspaces = null,
  voice = null,
} = {}) {
  let current = BASE
  const fake = agentsOverride ?? fakeAgents()
  const logger = fakeLogger()
  const policy = createCompanionPolicy({ config, now: () => current, random: () => 0 })
  const sceneState = createSceneState({ scene, now: () => current })
  const bus = createCueBus({ now: () => current })
  const bridge = createSessionBridge({
    agents: fake.agents,
    workspaces,
    sessionTitle,
    bus,
    policy,
    sceneState,
    config,
    logger,
    now: () => current,
    random: () => 0,
    voice,
  })
  return {
    bridge,
    policy,
    sceneState,
    bus,
    agents: fake.agents,
    calls: fake.calls,
    agentState: fake.state,
    logger,
    now: () => current,
    advance(ms) {
      current += ms
      return current
    },
    set(time) {
      current = time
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

async function startedHarness(options = {}) {
  const h = harness(options)
  const ok = await h.bridge.start()
  assert.equal(ok, true, 'bridge.start() should resolve true')
  return h
}

function observationAt(h, extra = {}) {
  return createObservation({ source: 'screen', scene: 'sad', gist: '他站在雨里等一个人', intensity: 7, at: h.now(), ...extra })
}

function speechFrames(bus) {
  return bus.snapshot().filter(frame => frame.type === 'speech')
}

function cueFrames(bus) {
  return bus.snapshot().filter(frame => frame.type === 'cue')
}

function emitChunks(agentCtx, agent, { attemptId = 'a1', turn = 1, chunks = [], outcome = 'committed' } = {}) {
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
      outcome: outcome === 'abandoned' ? { kind: 'abandoned' } : { kind: 'committed', eventType: 'assistant/message', seq: 5 },
    },
  })
}

function emitSessionEvent(agentCtx, event) {
  agentCtx.emit('session/event', { id: SESSION_ID }, event)
}

function emitTurnEnd(agentCtx, turn, at = BASE) {
  emitSessionEvent(agentCtx, { type: 'turn/end', data: { turn }, time: at, seq: 9 })
}

function tick() {
  return new Promise(resolve => setTimeout(resolve, 10))
}

console.log('start: resume → create → failed')

await test('resume succeeds on the persisted companion session id', async () => {
  const h = await startedHarness()
  assert.equal(h.calls.resume.length, 1)
  assert.equal(h.calls.create.length, 0)
  assert.equal(h.calls.get[0], SESSION_ID)
  assert.equal(h.calls.resume[0].resumeSessionId, SESSION_ID)
  assert.deepEqual(h.calls.resume[0].agentOptions, {
    provider: 'dsh-opencode-go',
    model: 'deepseek-v4.1-flash',
    reasoningEffort: 'low',
  })
  assert.equal(h.bridge.status, 'ready')
  assert.equal(h.bridge.sessionId, SESSION_ID)
  assert.equal(h.bridge.agent.id, SESSION_ID)
  const snapshot = h.bridge.snapshot()
  assert.equal(snapshot.ok, true)
  assert.equal(snapshot.status, 'ready')
  assert.equal(snapshot.title, '大肥鱼·陪伴')
  assert.equal(snapshot.error, null)
  assert.ok(snapshot.startedAt > 0)
})

await test('an already-registered agent is attached instead of create/resume', async () => {
  const existing = fakeAgent(SESSION_ID)
  const fake = fakeAgents()
  fake.state.existing = existing
  const h = harness({ agents: fake })
  assert.equal(await h.bridge.start(), true)
  assert.equal(h.calls.resume.length, 0)
  assert.equal(h.calls.create.length, 0)
  assert.equal(h.bridge.agent, existing)
})

await test('resume failure warns and creates a fresh session once', async () => {
  const fake = fakeAgents()
  fake.state.resumeError = new Error('session not found')
  const h = harness({ agents: fake })
  assert.equal(await h.bridge.start(), true)
  assert.equal(h.calls.resume.length, 1)
  assert.equal(h.calls.create.length, 1)
  assert.equal(h.calls.create[0].sessionId, SESSION_ID)
  // W5b: no author path in the default config — her home is the user's home.
  assert.equal(h.calls.create[0].meta.cwd, os.homedir())
  assert.ok(
    h.logger.warns.some(entry => entry.message === 'companion resume failed; creating a new session'),
    'resume failure must be logged with the frozen warning text',
  )
  assert.equal(h.bridge.status, 'ready')
})

await test('create failure marks the bridge failed and never retries or opens a second session', async () => {
  const fake = fakeAgents()
  fake.state.resumeError = new Error('missing')
  fake.state.createError = new Error('boom')
  const h = harness({ agents: fake })

  assert.equal(await h.bridge.start(), false)
  assert.equal(h.bridge.status, 'failed')
  const snapshot = h.bridge.snapshot()
  assert.equal(snapshot.ok, false)
  assert.ok(String(snapshot.error).includes('create failed'))
  assert.ok(String(snapshot.error).includes('boom'))

  assert.equal(await h.bridge.start(), false)
  assert.equal(await h.bridge.start(), false)
  assert.equal(h.calls.create.length, 1, 'create must not be retried')
  assert.equal(h.calls.resume.length, 1, 'resume must not be retried')
  assert.equal(h.agentState.latest, null, 'no second session was created')
})

await test('companion.session.enabled=false keeps the bridge disabled', async () => {
  const h = harness({ config: { session: { enabled: false } } })
  assert.equal(await h.bridge.start(), false)
  assert.equal(h.bridge.status, 'disabled')
  const result = h.bridge.submit(observationAt(h))
  assert.equal(result.accepted, false)
  assert.equal(result.reason, 'disabled')
})

await test('a configured sessionId wins over the constructor argument', async () => {
  const h = harness({ config: { session: { sessionId: 'live2d-companion-custom' } } })
  assert.equal(await h.bridge.start(), true)
  assert.equal(h.bridge.sessionId, 'live2d-companion-custom')
  assert.equal(h.calls.resume[0].resumeSessionId, 'live2d-companion-custom')
})

console.log('setup: tool restriction; scene restriction removed')

await test('setup denies the stage tools and no longer registers live2d:scene', async () => {
  const h = await startedHarness()
  assert.equal(h.agentCtx.sections.some(item => item.name === 'live2d:scene'), false, 'scene section must be gone')
  assert.deepEqual(h.agentCtx.restrictions[0], { deny: ['live2d_perform', 'live2d_memory'] })
})

await test('session title is renamed when a title service is injected', async () => {
  const renames = []
  const sessionTitle = {
    rename(session, title) {
      renames.push({ session, title })
    },
  }
  const h = await startedHarness({ sessionTitle })
  assert.equal(renames.length, 1)
  assert.equal(renames[0].title, '大肥鱼·陪伴')
  assert.equal(renames[0].session.id, SESSION_ID)
})

console.log('inbound: observations')

await test('a deliverable observation becomes one user-role notice', async () => {
  const h = await startedHarness()
  const observation = observationAt(h, { foreground: { title: '某视频', process: 'Chrome' } })
  const result = h.bridge.submit(observation)

  assert.equal(result.accepted, true)
  assert.equal(result.reason, 'ok')
  assert.equal(result.observationId, observation.id)
  assert.equal(h.agent.followups.length, 1)

  const message = h.agent.followups[0]
  assert.equal(message.role, 'user')
  assert.deepEqual(message.source, { kind: 'live2d:observation', form: 'notice', summary: '观察' })
  assert.equal(message.content.length, 1)
  assert.equal(message.content[0].type, 'text')
  assert.ok(message.content[0].text.startsWith('[观察] 来源=屏幕'))
  assert.ok(message.content[0].text.includes('场景=悲伤电影'))
  assert.ok(message.content[0].text.includes('前台：Chrome — 某视频'))
  assert.ok(message.content[0].text.includes('强度=7/10'))
  assert.ok(message.id.startsWith('obs-'))
})

await test('the observation memory is passed as 最近 on the next message', async () => {
  const h = await startedHarness({ scene: 'sad' })
  h.bridge.submit(observationAt(h, { gist: '第一轮：他站在雨里' }))
  emitChunks(h.agentCtx, h.agent, { turn: 1, chunks: ['嗯'] })
  emitTurnEnd(h.agentCtx, 1, h.now())

  h.advance(30_000)
  h.bridge.submit(observationAt(h, { gist: '第二轮：她转身走了', hash: undefined }))
  assert.equal(h.agent.followups.length, 2)
  assert.ok(h.agent.followups[1].content[0].text.includes('最近：第一轮：他站在雨里'))
})

await test('a blocked observation is recorded but never sent', async () => {
  const h = await startedHarness()
  h.policy.muteFor(60_000)
  const result = h.bridge.submit(observationAt(h))
  assert.equal(result.accepted, false)
  assert.equal(result.reason, 'muted')
  assert.equal(h.agent.followups.length, 0)
  const snapshot = h.bridge.snapshot()
  assert.equal(snapshot.lastObservation.observationId ?? snapshot.lastObservation.id, result.observationId)
  assert.equal(snapshot.policy.muted, true)
})

await test('submit before start only records the observation', async () => {
  const h = harness()
  const result = h.bridge.submit(observationAt(h))
  assert.equal(result.accepted, false)
  assert.equal(result.reason, 'not-ready')
  assert.equal(h.bridge.snapshot().lastObservation.scene, 'sad')
})

console.log('outbound: turn/end only, idempotent')

await test('chunks accumulate but nothing is published before turn/end', async () => {
  const h = await startedHarness({ scene: 'sad' })
  h.bridge.submit(observationAt(h))
  emitChunks(h.agentCtx, h.agent, { turn: 1, chunks: ['你', '好'] })
  assert.equal(speechFrames(h.bus).length, 0, 'assistant-stream end must not publish')
  assert.equal(cueFrames(h.bus).length, 0)

  emitTurnEnd(h.agentCtx, 1, h.now())
  const speeches = speechFrames(h.bus)
  assert.equal(speeches.length, 1)
  assert.equal(speeches[0].data.text, '你好')
  assert.equal(speeches[0].data.phase, 'settle')
  assert.equal(speeches[0].data.turn, null)
  assert.equal(speeches[0].data.done, true)
  assert.equal(speeches[0].data.source, 'companion')
  assert.equal(speeches[0].data.scene, 'sad')
  assert.equal(speeches[0].data.id, `${'sp-c-' + SESSION_ID}:1`)

  const cues = cueFrames(h.bus)
  assert.equal(cues.length, 1)
  assert.equal(cues[0].data.emotion, 'sad')
  assert.equal(cues[0].data.motion, 'none')
  assert.equal(cues[0].data.look, 'screen')
  assert.equal(cues[0].data.outfit, 'keep')
  assert.ok(cues[0].seq < speeches[0].seq, 'cue goes out before the speech settle')

  const snapshot = h.bridge.snapshot()
  assert.equal(snapshot.published, 1)
  assert.equal(snapshot.turns, 1)
  assert.equal(snapshot.lastSpeech.text, '你好')
  assert.equal(snapshot.lastSpeech.turn, 1)
})

await test('replaying turn/end does not publish the same speech twice', async () => {
  const h = await startedHarness()
  h.bridge.submit(observationAt(h))
  emitChunks(h.agentCtx, h.agent, { turn: 1, chunks: ['只', '说', '一', '次'] })
  emitTurnEnd(h.agentCtx, 1, h.now())
  assert.equal(speechFrames(h.bus).length, 1)

  emitTurnEnd(h.agentCtx, 1, h.now())
  emitTurnEnd(h.agentCtx, 1, h.now())
  assert.equal(speechFrames(h.bus).length, 1, 'same turn id replays must be dropped')
})

await test('one observation produces exactly one speech', async () => {
  const h = await startedHarness()
  h.bridge.submit(observationAt(h))
  emitChunks(h.agentCtx, h.agent, { turn: 1, chunks: ['嗯'] })
  emitTurnEnd(h.agentCtx, 1, h.now())
  assert.equal(speechFrames(h.bus).length, 1)
  assert.equal(h.bridge.snapshot().published, 1)
})

await test('an abandoned attempt is dropped, the committed attempt is spoken', async () => {
  const h = await startedHarness()
  h.bridge.submit(observationAt(h))
  emitChunks(h.agentCtx, h.agent, { attemptId: 'a1', turn: 1, chunks: ['坏', '的'], outcome: 'abandoned' })
  emitChunks(h.agentCtx, h.agent, { attemptId: 'a2', turn: 1, chunks: ['好', '的'] })
  emitTurnEnd(h.agentCtx, 1, h.now())
  assert.equal(speechFrames(h.bus).length, 1)
  assert.equal(speechFrames(h.bus)[0].data.text, '好的')
})

await test('an empty turn is recorded as silent', async () => {
  const h = await startedHarness()
  h.bridge.submit(observationAt(h))
  emitTurnEnd(h.agentCtx, 1, h.now())
  assert.equal(speechFrames(h.bus).length, 0)
  assert.equal(h.bridge.snapshot().lastSilent.reason, 'empty')
})

console.log('owner takeover is never spoken')

await test('a real user message on the companion session silences that turn', async () => {
  const h = await startedHarness()
  h.bridge.submit(observationAt(h))

  emitSessionEvent(h.agentCtx, {
    type: 'user/message',
    data: { message: { id: 'm1', role: 'user', content: [{ type: 'text', text: '我自己来' }], source: { kind: 'user' } } },
    time: h.now(),
    seq: 3,
  })
  emitChunks(h.agentCtx, h.agent, { turn: 1, chunks: ['不该', '播出'] })
  emitTurnEnd(h.agentCtx, 1, h.now())

  assert.equal(speechFrames(h.bus).length, 0)
  const snapshot = h.bridge.snapshot()
  assert.equal(snapshot.externalTurns, 1)
  assert.equal(snapshot.lastExternalTurn.turn, 1)
  assert.equal(snapshot.lastSpeech, null)
})

await test('host-injected context messages do not count as a takeover', async () => {
  const h = await startedHarness()
  h.bridge.submit(observationAt(h))

  for (const kind of ['runtime-context', 'live2d:observation']) {
    emitSessionEvent(h.agentCtx, {
      type: 'user/message',
      data: { message: { id: `m-${kind}`, role: 'user', content: [{ type: 'text', text: 'ctx' }], source: { kind, form: 'snapshot', summary: '状态' } } },
      time: h.now(),
      seq: 3,
    })
  }
  emitChunks(h.agentCtx, h.agent, { turn: 1, chunks: ['可', '以', '说'] })
  emitTurnEnd(h.agentCtx, 1, h.now())

  assert.equal(speechFrames(h.bus).length, 1)
  assert.equal(h.bridge.snapshot().externalTurns, 0)
})

await test('DSH direct user/message data (no {message} wrapper) stays internal', async () => {
  const h = await startedHarness()
  h.bridge.submit(observationAt(h))
  // Real DSH 0.2.1-rc.2 session events put the message itself in `data`; the
  // wrapped shape is only a compatibility path. This exact shape used to be
  // misread as a takeover and silenced every companion turn.
  emitSessionEvent(h.agentCtx, {
    type: 'user/message',
    data: { id: 'm-direct', role: 'user', content: [{ type: 'text', text: '观察' }], source: { kind: 'live2d:observation', form: 'notice', summary: '观察' } },
    time: h.now(),
    seq: 3,
  })
  emitChunks(h.agentCtx, h.agent, { turn: 1, chunks: ['可', '以', '说'] })
  emitTurnEnd(h.agentCtx, 1, h.now())
  assert.equal(speechFrames(h.bus).length, 1)
  assert.equal(h.bridge.snapshot().externalTurns, 0)
})

await test('a plain message without a source is treated as the owner taking over', async () => {
  const h = await startedHarness()
  h.bridge.submit(observationAt(h))
  emitSessionEvent(h.agentCtx, {
    type: 'user/message',
    data: { message: { id: 'm2', role: 'user', content: [{ type: 'text', text: '手打一句' }] } },
    time: h.now(),
    seq: 3,
  })
  emitChunks(h.agentCtx, h.agent, { turn: 1, chunks: ['不', '说'] })
  emitTurnEnd(h.agentCtx, 1, h.now())
  assert.equal(speechFrames(h.bus).length, 0)
})

console.log('queue: max 2, TTL 10 s, drained one per turn end')

await test('a running session queues at most two observations, dropping the oldest', async () => {
  const h = await startedHarness()
  h.agent.status = 'running'

  const results = [
    h.bridge.submit(observationAt(h, { gist: '第一帧', hash: undefined })),
    h.bridge.submit(observationAt(h, { gist: '第二帧', hash: undefined })),
    h.bridge.submit(observationAt(h, { gist: '第三帧', hash: undefined })),
  ]
  assert.ok(results.every(item => item.accepted === true && item.reason === 'queued'))
  assert.equal(h.bridge.snapshot().queue.length, 2)
  assert.equal(h.agent.followups.length, 0, 'never steer the running turn')

  h.agent.status = 'idle'
  emitTurnEnd(h.agentCtx, 99, h.now())
  await tick()
  assert.equal(h.agent.followups.length, 1, 'one observation drains per turn end')
  assert.ok(h.agent.followups[0].content[0].text.includes('最近：第一帧'), 'the second (not the dropped first) entry was delivered')
  assert.equal(h.bridge.snapshot().queue.length, 1)
})

await test('queued observations older than the TTL are dropped without delivery', async () => {
  const h = await startedHarness()
  h.agent.status = 'running'
  h.bridge.submit(observationAt(h, { gist: '过期一帧', hash: undefined }))
  h.bridge.submit(observationAt(h, { gist: '过期两帧', hash: undefined }))
  assert.equal(h.bridge.snapshot().queue.length, 2)

  h.advance(10_001)
  h.agent.status = 'idle'
  emitTurnEnd(h.agentCtx, 99, h.now())
  await tick()

  assert.equal(h.agent.followups.length, 0)
  assert.equal(h.bridge.snapshot().queue.length, 0)
  assert.equal(h.bridge.snapshot().queue.expired, 2)
})

console.log('policy forwarding + lifecycle')

await test('bridge forwards mute / dnd / scene to the shared policy and state', async () => {
  const h = await startedHarness()
  assert.equal(h.bridge.setDnd({ mainBusy: true }).mainBusy, true)
  assert.equal(h.bridge.snapshot().policy.dnd.mainBusy, true)
  assert.equal(h.bridge.muteFor(30_000).muted, true)
  assert.equal(h.bridge.snapshot().policy.muted, true)
  h.bridge.unmute()
  assert.equal(h.bridge.snapshot().policy.muted, false)

  const scene = h.bridge.setScene('comedy')
  assert.equal(scene.current, 'comedy')
  assert.equal(h.bridge.snapshot().scene.current, 'comedy')
})

await test('DND source survives the session bridge (host true vs browser false)', async () => {
  const h = await startedHarness()
  assert.equal(h.bridge.setDnd({ fullscreen: true }, { source: 'host' }).fullscreen, true)
  assert.equal(h.bridge.setDnd({ fullscreen: false }, { source: 'browser' }).fullscreen, true)
  assert.equal(h.bridge.snapshot().policy.dnd.fullscreen, true)
  assert.equal(h.policy.canSpeak({ at: h.now() }).reason, 'dnd:fullscreen')
})

await test('stop clears listeners, queue and disposes the owned session', async () => {
  const h = await startedHarness()
  const agentCtx = h.agentCtx
  h.agent.status = 'running'
  h.bridge.submit(observationAt(h))
  assert.equal(h.bridge.snapshot().queue.length, 1)

  await h.bridge.stop()
  assert.equal(h.bridge.status, 'stopped')
  assert.equal(h.bridge.snapshot().ok, false)
  assert.equal(h.bridge.snapshot().queue.length, 0)
  assert.equal(h.agentState.disposed, 1)
  for (const listeners of agentCtx.listeners.values()) assert.equal(listeners.length, 0)
})

await test('a turn that overruns replyTimeoutMs is dropped and counted', async () => {
  const h = await startedHarness({ config: { session: { replyTimeoutMs: 20 } } })
  h.bridge.submit(observationAt(h))
  emitChunks(h.agentCtx, h.agent, { turn: 1, chunks: ['超', '时'] })
  await new Promise(resolve => setTimeout(resolve, 45))

  assert.equal(h.bridge.snapshot().timeoutCount, 1)
  assert.equal(h.bridge.snapshot().lastSilent.reason, 'timeout')
  emitTurnEnd(h.agentCtx, 1, h.now())
  assert.equal(speechFrames(h.bus).length, 0, 'a timed-out turn never speaks')
})

await test('snapshot exposes the documented turn counters', async () => {
  const h = await startedHarness({ scene: 'sad' })
  h.bridge.submit(observationAt(h))
  emitChunks(h.agentCtx, h.agent, { turn: 1, chunks: ['好'] })
  emitTurnEnd(h.agentCtx, 1, h.now())

  const snapshot = h.bridge.snapshot()
  for (const key of [
    'ok', 'status', 'sessionId', 'title', 'startedAt', 'error', 'scene', 'policy',
    'queue', 'lastObservation', 'lastSpeech', 'lastSilent', 'turns', 'published',
    'externalTurns', 'timeoutCount',
  ]) {
    assert.ok(key in snapshot, `snapshot.${key} is missing`)
  }
  assert.equal(snapshot.turns, 1)
  assert.equal(snapshot.published, 1)
  assert.equal(snapshot.externalTurns, 0)
  assert.equal(snapshot.queue.max, 2)
  assert.equal(snapshot.queue.ttlMs, 10_000)
  assert.equal(snapshot.scene.current, 'sad')
})

/* ---------------------------------------------------------------- */
/* B1/B2 · workspace registration + human-mode transcript            */
/* ---------------------------------------------------------------- */

function voiceStub({ text = '诶，这段我熟。\n后面要出事。', texts = null } = {}) {
  const spoken = []
  let index = 0
  const next = () => (Array.isArray(texts) && texts.length > 0
    ? texts[Math.min(index++, texts.length - 1)]
    : text)
  return {
    spoken,
    available: () => true,
    speak: async ({ at }) => {
      const line = next()
      return {
        ok: true,
        silent: false,
        act: 'react',
        text: line,
        beats: line.split('\n'),
        emotion: 'smug',
        intensity: 0.7,
        latencyMs: 5,
        utterance: { text: line, at, mode: 'watch', emotion: 'smug' },
      }
    },
    commit: result => {
      spoken.push(result.utterance?.text || '')
      return { ok: true }
    },
    noteUser: () => ({ ok: true }),
    setMode: () => null,
    snapshot: () => ({ mode: 'human' }),
  }
}

await test('B1: a started Session joins the Workspace at session.cwd', async () => {
  const calls = []
  const workspaces = {
    async resolveByPath(dir) {
      return {
        path: dir,
        async attachSession(id) { calls.push({ dir, id }) },
      }
    },
  }
  const h = await startedHarness({ workspaces })
  assert.deepEqual(calls, [{ dir: os.homedir(), id: SESSION_ID }])
  assert.equal(h.bridge.snapshot().workspace.attached, true)
})

await test('B1: a workspace failure only warns and keeps the bridge ready', async () => {
  const workspaces = { async resolveByPath() { throw new Error('missing') } }
  const h = await startedHarness({ workspaces })
  assert.equal(h.bridge.status, 'ready')
  assert.equal(h.bridge.snapshot().workspace.attached, false)
  assert.ok(h.logger.warns.some(entry => entry.message.includes('did not join the workspace')))
})

await test('B1: a late Workspace service is picked up by a later joinWorkspace()', async () => {
  let registry = null
  const calls = []
  const h = await startedHarness({ workspaces: () => registry })
  assert.equal(h.bridge.snapshot().workspace.attached, false)

  registry = {
    async resolveByPath(dir) {
      return { path: dir, async attachSession(id) { calls.push({ dir, id }) } }
    },
  }
  const joined = await h.bridge.joinWorkspace()
  assert.deepEqual(joined, { ok: true })
  assert.deepEqual(calls, [{ dir: os.homedir(), id: SESSION_ID }])
  assert.equal(h.bridge.snapshot().workspace.attached, true)
})

await test('W5b: her home directory is the user home unless `companion.session.cwd` says otherwise', async () => {
  // Pure resolver: no author path, config wins, no home -> null (not '/').
  assert.equal(resolveSessionCwd(''), os.homedir())
  assert.equal(resolveSessionCwd('   '), os.homedir())
  assert.equal(resolveSessionCwd('/srv/her-home'), '/srv/her-home')
  assert.equal(resolveSessionCwd(undefined, { homedir: () => '' }), null)
  assert.equal(resolveSessionCwd(null, { homedir: () => { throw new Error('no home') } }), null)
  // End to end: the created session and its workspace both use that path.
  const calls = []
  const workspaces = {
    async resolveByPath(dir) { return { path: dir, async attachSession(id) { calls.push({ dir, id }) } } },
  }
  const fake = fakeAgents()
  fake.state.resumeError = new Error('no saved session') // force the create path
  const h = await startedHarness({ agents: fake, workspaces, config: { session: { enabled: true, cwd: '/srv/her-home' } } })
  assert.equal(h.calls.create[0].meta.cwd, '/srv/her-home')
  assert.deepEqual(calls, [{ dir: '/srv/her-home', id: SESSION_ID }])
})

await test('B2: human mode appends one completed turn and never re-speaks it', async () => {
  const voice = voiceStub()
  const h = await startedHarness({
    voice,
    config: { session: { enabled: true, transcript: 'append', transcriptMinGapMs: 0 }, quietHours: [] },
  })
  h.bridge.submit(observationAt(h, { comment: '总裁被泼了一身咖啡', hash: 'h-transcript-1' }))
  await tick()

  const log = h.agent.session.log
  assert.deepEqual(log.map(event => event.type), [
    'turn/start', 'step/start', 'user/message', 'assistant/message', 'step/end', 'turn/end',
  ])
  assert.equal(log[0].data.turn, 1)
  const user = log[2].data
  const assistant = log[3].data.message
  assert.equal(user.role, 'user')
  assert.equal(user.source.kind, 'live2d:observation')
  assert.match(user.content[0].text, /观察/)
  assert.equal(assistant.role, 'assistant')
  assert.equal(assistant.source.kind, 'model')
  assert.ok(assistant.source.provider && assistant.source.model)
  assert.equal(assistant.content[0].text, '诶，这段我熟。\n后面要出事。')
  assert.deepEqual(log[5].data.reason, { kind: 'completed' })

  const snapshot = h.bridge.snapshot()
  assert.equal(snapshot.turns, 1, 'the transcribed turn counts as a turn')
  assert.equal(snapshot.externalTurns, 0, 'our own append must not look external')
  assert.equal(speechFrames(h.bus).length, 1, 'the transcript must not publish a second speech')
  assert.equal(snapshot.voice.transcript.appended, 1)
  assert.equal(snapshot.voice.transcript.turns, 1)
})

await test('B2: lines inside transcriptMinGapMs merge into one turn', async () => {
  const voice = voiceStub({ texts: ['第一句。', '第二句。', '第三句。'] })
  const h = await startedHarness({
    voice,
    config: { session: { transcript: 'append', transcriptMinGapMs: 60_000 }, quietHours: [] },
  })
  h.bridge.submit(observationAt(h, { hash: 'h-merge-1', gist: '第一眼' }))
  await tick()
  assert.equal(h.bridge.snapshot().turns, 1)

  h.advance(10_000)
  // A human is around, so the ignored streak does not silence the next lines.
  h.policy.noteUserActivity({ at: h.now() })
  h.bridge.submit(observationAt(h, { hash: 'h-merge-2', gist: '第二眼' }))
  await tick()
  assert.equal(h.bridge.snapshot().turns, 1, 'the second line is still buffered')
  assert.equal(h.bridge.snapshot().voice.transcript.pending, 1)

  h.advance(10_000)
  h.policy.noteUserActivity({ at: h.now() })
  h.bridge.submit(observationAt(h, { hash: 'h-merge-3', gist: '第三眼' }))
  await tick()
  assert.equal(h.bridge.snapshot().voice.transcript.pending, 2)

  h.bridge.flushTranscript()
  const starts = h.agent.session.log.filter(event => event.type === 'turn/start')
  assert.equal(starts.length, 2)
  assert.equal(starts.at(-1).data.turn, 2)
  const assistant = h.agent.session.log.filter(event => event.type === 'assistant/message').at(-1)
  assert.equal(assistant.data.message.content[0].text, '第二句。\n第三句。')
  assert.equal(h.bridge.snapshot().voice.transcript.merged, 1)
})

await test('B2: transcript="off" restores the ledger-only behaviour', async () => {
  const voice = voiceStub()
  const h = await startedHarness({
    voice,
    config: { session: { transcript: 'off' }, quietHours: [] },
  })
  h.bridge.submit(observationAt(h, { hash: 'h-off' }))
  await tick()
  assert.equal(h.agent.session.log.length, 0)
  assert.equal(h.bridge.snapshot().turns, 0)
  assert.equal(h.bridge.snapshot().voice.published, 1)
})

if (failures.length > 0) {
  console.error(`\n${failures.length} session test(s) failed:`)
  for (const failure of failures) console.error(`  - ${failure}`)
  process.exit(1)
}
console.log(`\n${passed} session tests passed`)
