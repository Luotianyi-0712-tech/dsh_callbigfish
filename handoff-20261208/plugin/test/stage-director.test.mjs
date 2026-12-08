/**
 * W1 · host stage director.
 *
 * Folds the model's live text into the protocol v1 stream and proves the frozen
 * order: hello -> turn.start -> speech.start/delta/settle (with the rules plan)
 * -> plan -> turn.end, plus manual cues, revision dedupe and subagent filtering.
 *
 * Run:  cd plugin && node --test test/stage-director.test.mjs
 * Pure Node: no DOM, no timers, no LLM. Mock frames only.
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import { createCueBus } from '../bridge/cue-bus.js'
import { createStageDirector } from '../bridge/stage-director.js'
import { EVENTS } from '../shared/protocol.js'

const CUE_ARGS = {
  emotion: 'happy',
  intensity: 0.8,
  motion: 'hand_raise',
  look: 'user',
  outfit: 'P2',
}

function setup() {
  let tick = 1000
  const now = () => {
    tick += 5
    return tick
  }
  const bus = createCueBus({ now })
  const director = createStageDirector({ bus })
  return { bus, director }
}

function frame(type, revision, extra = {}) {
  return { type, attemptId: 's1:1', revision, turn: 1, step: 1, ...extra }
}

function chunk(text, revision, index, time = 1001) {
  return frame('chunk', revision, { index, time, chunk: { type: 'text-delta', index, text } })
}

function shapeOf(frames) {
  return frames.map(item => {
    if (item.type === EVENTS.turn || item.type === EVENTS.speech) return `${item.type}:${item.data.phase}`
    return item.type
  })
}

test('a stream folds into hello -> turn -> speech -> plan -> turn.end', async () => {
  const { bus, director } = setup()
  const session = { id: 's1', meta: {} }
  const agent = { id: 'agent-1', session }

  director.hello('s1')
  director.onSessionEvent(session, { type: 'turn/start', seq: 1, time: 1000, data: { turn: 1 } })
  director.onAssistantFrame({ agentId: 'agent-1', sessionId: 's1', agent, frame: frame('start', 1) })
  director.onAssistantFrame({ agentId: 'agent-1', sessionId: 's1', agent, frame: chunk('你好', 2, 0) })
  director.onAssistantFrame({ agentId: 'agent-1', sessionId: 's1', agent, frame: chunk('呀', 3, 1) })
  director.onAssistantFrame({ agentId: 'agent-1', sessionId: 's1', agent, frame: frame('end', 4, { index: 2 }) })
  director.onSessionEvent(session, { type: 'turn/end', seq: 2, time: 1010, data: { turn: 1, reason: { kind: 'completed' } } })
  await director.whenIdle()

  const frames = bus.snapshot()
  assert.deepEqual(shapeOf(frames), [
    'hello',
    'turn:start',
    'speech:start',
    'speech:delta',
    'speech:delta',
    'speech:settle',
    'plan',
    'turn:end',
  ])
  assert.deepEqual(frames.map(item => item.seq), [1, 2, 3, 4, 5, 6, 7, 8])
  for (const item of frames) {
    assert.equal(item.epoch, bus.epoch)
    assert.equal(item.data.sessionId, 's1')
  }

  assert.equal(frames[0].data.v, 1)
  assert.equal(frames[1].data.turn, 1)

  const deltas = frames.filter(item => item.type === EVENTS.speech && item.data.phase === 'delta')
  assert.deepEqual(deltas.map(item => item.data.text), ['你好', '呀'])
  assert.equal(deltas[0].data.done, false)

  const settled = frames.find(item => item.type === EVENTS.speech && item.data.phase === 'settle')
  assert.equal(settled.data.text, '你好呀')
  assert.equal(settled.data.done, true)
  assert.equal(settled.data.planSource, 'rules')
  assert.ok(settled.data.plan)
  assert.ok(Array.isArray(settled.data.plan.segments))
  assert.ok(settled.data.plan.segments.length >= 1)
  assert.deepEqual(settled.data.plan.text, '你好呀')

  const plan = frames.find(item => item.type === EVENTS.plan)
  assert.equal(plan.data.planSource, 'rules')
  assert.ok(plan.data.cues.length >= 1)
  assert.ok(plan.data.cues[0].emotion)
  assert.ok(Number.isInteger(plan.data.cues[0].startChar))

  assert.equal(frames[frames.length - 1].data.reason, 'completed')
  assert.deepEqual(director.stateOf('s1').speech, { text: '你好呀', done: true })
})

test('duplicate revisions and turns are ignored', async () => {
  const { bus, director } = setup()
  const session = { id: 's1', meta: {} }
  const agent = { id: 'agent-1', session }

  director.onSessionEvent(session, { type: 'turn/start', seq: 1, time: 1000, data: { turn: 1 } })
  director.onSessionEvent(session, { type: 'turn/start', seq: 1, time: 1000, data: { turn: 1 } })
  const delta = chunk('一次', 2, 0)
  director.onAssistantFrame({ agentId: 'agent-1', sessionId: 's1', agent, frame: frame('start', 1) })
  director.onAssistantFrame({ agentId: 'agent-1', sessionId: 's1', agent, frame: delta })
  director.onAssistantFrame({ agentId: 'agent-1', sessionId: 's1', agent, frame: delta })
  director.onAssistantFrame({ agentId: 'agent-1', sessionId: 's1', agent, frame: chunk('重复', 2, 1) })
  director.onAssistantFrame({ agentId: 'agent-1', sessionId: 's1', agent, frame: frame('end', 3) })
  await director.whenIdle()

  const frames = bus.snapshot()
  assert.equal(frames.filter(item => item.type === EVENTS.turn && item.data.phase === 'start').length, 1)
  const deltas = frames.filter(item => item.type === EVENTS.speech && item.data.phase === 'delta')
  assert.deepEqual(deltas.map(item => item.data.text), ['一次'])
  const settled = frames.filter(item => item.type === EVENTS.speech && item.data.phase === 'settle')
  assert.equal(settled.length, 1)
  assert.equal(settled[0].data.text, '一次')
  assert.equal(frames.at(-1).type, EVENTS.plan)
})

test('subagent sessions never reach the stage, forked sessions still do', async () => {
  const { bus, director } = setup()
  const childSession = { id: 's2', meta: { origin: 'subagent', delegationDepth: 1, parentSession: 's1' } }
  const child = { id: 'agent-2', session: childSession }
  const forkedSession = { id: 's3', meta: { parentSession: 's1', isSeeded: true } }
  const forked = { id: 'agent-3', session: forkedSession }

  director.onAssistantFrame({
    agentId: 'agent-2',
    sessionId: 's2',
    agent: child,
    frame: chunk('子代理的话', 2, 0),
  })
  director.onSessionEvent(childSession, { type: 'turn/start', seq: 1, time: 1000, data: { turn: 1 } })
  await director.whenIdle()
  assert.equal(bus.snapshot().length, 0)

  director.onAssistantFrame({
    agentId: 'agent-3',
    sessionId: 's3',
    agent: forked,
    frame: chunk('分支会话的话', 2, 0),
  })
  director.onAssistantFrame({
    agentId: 'agent-3',
    sessionId: 's3',
    agent: forked,
    frame: frame('end', 3),
  })
  await director.whenIdle()
  const frames = bus.snapshot()
  assert.equal(frames.length, 5) // turn.start, speech.start, speech.delta, speech.settle, plan
  assert.equal(frames[0].type, EVENTS.turn)
  assert.equal(frames[0].data.phase, 'start')
  assert.equal(frames[0].data.sessionId, 's3')
  assert.equal(frames.filter(item => item.type === EVENTS.speech && item.data.phase === 'settle').length, 1)
})

test('turn.end settles a speech whose attempt end frame was never seen', async () => {
  const { bus, director } = setup()
  const session = { id: 's1', meta: {} }
  const agent = { id: 'agent-1', session }

  director.onSessionEvent(session, { type: 'turn/start', seq: 1, time: 1000, data: { turn: 1 } })
  director.onAssistantFrame({ agentId: 'agent-1', sessionId: 's1', agent, frame: chunk('半句话', 2, 0) })
  director.onSessionEvent(session, { type: 'turn/end', seq: 2, time: 1002, data: { turn: 1, reason: { kind: 'completed' } } })
  await director.whenIdle()

  const frames = bus.snapshot()
  assert.deepEqual(shapeOf(frames), ['turn:start', 'speech:start', 'speech:delta', 'speech:settle', 'plan', 'turn:end'])
  assert.equal(frames.find(item => item.type === EVENTS.speech && item.data.phase === 'settle').data.text, '半句话')
})

test('an accepted live2d_perform publishes a manual cue and saves mood/outfit', async () => {
  const { bus, director } = setup()
  const session = { id: 's1', meta: {} }

  director.onSessionEvent(session, {
    type: 'tool/call',
    seq: 1,
    time: 2000,
    data: { turn: 1, step: 1, callId: 'call-1', name: 'live2d_perform', arguments: JSON.stringify(CUE_ARGS) },
  })
  director.onSessionEvent(session, {
    type: 'tool/result',
    seq: 2,
    time: 2001,
    data: {
      turn: 1,
      step: 1,
      message: {
        toolCallId: 'call-1',
        content: [{ type: 'text', text: JSON.stringify({ accepted: true, cueId: 'cue-1', applied: CUE_ARGS }) }],
      },
    },
  })
  await director.whenIdle()

  const cues = bus.snapshot().filter(item => item.type === EVENTS.cue)
  assert.equal(cues.length, 1)
  assert.equal(cues[0].data.source, 'manual')
  assert.equal(cues[0].data.id, 'call-1')
  assert.equal(cues[0].data.emotion, 'happy')
  assert.equal(cues[0].data.outfit, 'P2')
  assert.equal(cues[0].data.at, 2000)

  const state = director.stateOf('s1')
  assert.equal(state.emotion, 'happy')
  assert.equal(state.intensity, 0.8)
  assert.equal(state.outfit, 'P2')
  assert.equal(state.lastCue.motion, 'hand_raise')

  director.onSessionEvent(session, {
    type: 'tool/result',
    seq: 3,
    time: 2002,
    data: {
      turn: 1,
      step: 1,
      message: {
        toolCallId: 'call-1',
        content: [{ type: 'text', text: JSON.stringify({ accepted: true, cueId: 'cue-1', applied: CUE_ARGS }) }],
      },
    },
  })
  await director.whenIdle()
  assert.equal(bus.snapshot().filter(item => item.type === EVENTS.cue).length, 1)
})

test('a rejected or invalid manual cue never reaches the bus', async () => {
  const { bus, director } = setup()
  const session = { id: 's1', meta: {} }

  director.onSessionEvent(session, {
    type: 'tool/result',
    seq: 1,
    time: 2000,
    data: {
      turn: 1,
      step: 1,
      message: {
        toolCallId: 'call-2',
        content: [{ type: 'text', text: JSON.stringify({ accepted: false, code: 'RATE_LIMIT' }) }],
      },
    },
  })
  director.onSessionEvent(session, {
    type: 'tool/result',
    seq: 2,
    time: 2001,
    data: {
      turn: 1,
      step: 1,
      message: {
        toolCallId: 'call-3',
        content: [{ type: 'text', text: JSON.stringify({ accepted: true, applied: { emotion: 'nope' } }) }],
      },
    },
  })
  await director.whenIdle()

  assert.equal(bus.snapshot().filter(item => item.type === EVENTS.cue).length, 0)
  assert.equal(director.stateOf('s1').emotion, 'neutral')
})

test('onToolResult() accepts the direct exec/result shape', () => {
  const { bus, director } = setup()
  const session = { id: 's4', meta: {} }
  const agent = { id: 'agent-4', session }
  const value = { accepted: true, cueId: 'cue-9', applied: CUE_ARGS }

  const published = director.onToolResult(
    { agent, call: { id: 'call-9', name: 'live2d_perform', arguments: JSON.stringify(CUE_ARGS) } },
    { content: [{ type: 'text', text: JSON.stringify(value) }] },
  )

  assert.ok(published)
  assert.equal(published.type, EVENTS.cue)
  assert.equal(published.data.sessionId, 's4')
  assert.equal(published.data.source, 'manual')
  assert.equal(bus.snapshot().filter(item => item.type === EVENTS.cue).length, 1)
  assert.equal(director.stateOf('s4').outfit, 'P2')
})

test('hello() is always the first frame and stateOf() is safe before any turn', () => {
  const { bus, director } = setup()
  assert.equal(director.activeSession(), null)
  assert.deepEqual(director.stateOf('nobody'), {
    emotion: 'neutral',
    intensity: 0.5,
    outfit: 'P1',
    hidden: false,
    lastCue: null,
    speech: { text: '', done: true },
    turn: null,
  })

  const hello = director.hello('s1')
  assert.equal(hello.type, EVENTS.hello)
  assert.equal(hello.seq, 1)
  assert.equal(hello.data.v, 1)
  assert.equal(hello.data.sessionId, 's1')
  assert.deepEqual(hello.data.limits, { cps: 12, maskIntervalMs: 250 })
  assert.equal(hello.data.state.outfit, 'P1')
  assert.equal(director.activeSession(), 's1')
})
