/**
 * AC7 — stage isolation for the P2 companion session.
 *
 * The companion is a second root session talking through the same cue bus. The
 * stage belongs to the *main* conversation, so `bridge/stage-director.js` must:
 *
 *   - never build a cell (or publish a frame) for a `live2d-companion-*` id;
 *   - never let an ignored session steal `activeSession` on turn/start;
 *   - honour `ignoredSessionIds` / `pinnedSessionId` with their setters;
 *   - read `header.origin` / `header.delegationDepth` for subagents (the DSH
 *     Session type only carries `header`, not the old `meta` projection);
 *   - answer `hello()` for an ignored id with a snapshot only.
 *
 * Run: node test/stage-companion.test.mjs
 * Pure Node: mock bus/frames, injected clock, no timers.
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import { createCueBus } from '../bridge/cue-bus.js'
import {
  COMPANION_SESSION_PREFIX,
  createStageDirector,
  isCompanionSessionId,
} from '../bridge/stage-director.js'
import { EVENTS } from '../shared/protocol.js'

const COMPANION_ID = `${COMPANION_SESSION_PREFIX}web`

const CUE_ARGS = {
  emotion: 'happy',
  intensity: 0.7,
  motion: 'none',
  look: 'screen',
  outfit: 'keep',
}

function setup(options = {}) {
  let tick = 1000
  const now = () => {
    tick += 5
    return tick
  }
  const bus = createCueBus({ now })
  const director = createStageDirector({ bus, now, ...options })
  return { bus, director }
}

function frame(type, revision, extra = {}) {
  return { type, attemptId: 'a:1', revision, turn: 1, step: 1, ...extra }
}

function chunk(text, revision, index) {
  return frame('chunk', revision, { index, time: 1001, chunk: { type: 'text-delta', index, text } })
}

function mainTurn(director, session, turn = 1) {
  director.onSessionEvent(session, { type: 'turn/start', seq: turn * 2 - 1, time: 1000, data: { turn } })
  director.onSessionEvent(session, { type: 'turn/end', seq: turn * 2, time: 1010, data: { turn } })
}

test('companion ids are recognised by the frozen prefix', () => {
  assert.equal(isCompanionSessionId('live2d-companion-web'), true)
  assert.equal(isCompanionSessionId('live2d-companion-mobile'), true)
  assert.equal(isCompanionSessionId('s1'), false)
  assert.equal(isCompanionSessionId(null), false)
  assert.equal(isCompanionSessionId({ id: 'live2d-companion-web' }), false)
})

test('a companion turn publishes nothing and never steals activeSession', async () => {
  const { bus, director } = setup()
  const main = { id: 'main-1', header: {} }
  const companion = { id: COMPANION_ID, header: {} }

  mainTurn(director, main, 1)
  await director.whenIdle()
  assert.equal(director.activeSession(), 'main-1')
  const before = bus.snapshot().length

  // The companion session's whole turn — frames, events, tool result.
  const ignoredFrame = director.onAssistantFrame({
    agentId: 'agent-c',
    sessionId: COMPANION_ID,
    agent: { id: 'agent-c', session: companion },
    frame: chunk('主动搭一句话', 2, 0),
  })
  const ignoredEvent = director.onSessionEvent(companion, {
    type: 'turn/start',
    seq: 1,
    time: 2000,
    data: { turn: 1 },
  })
  const ignoredTool = director.onSessionEvent(companion, {
    type: 'tool/result',
    seq: 2,
    time: 2001,
    data: {
      turn: 1,
      step: 1,
      message: {
        toolCallId: 'call-c',
        content: [{ type: 'text', text: JSON.stringify({ accepted: true, cueId: 'cue-c', applied: CUE_ARGS }) }],
      },
    },
  })
  await director.whenIdle()

  assert.equal(ignoredFrame, false)
  assert.equal(ignoredEvent, false)
  assert.equal(ignoredTool, false)
  assert.equal(bus.snapshot().length, before, 'the companion must not publish on the stage bus')
  assert.equal(director.activeSession(), 'main-1', 'activeSession stays on the main conversation')
  assert.deepEqual(director.stateOf(COMPANION_ID).speech, { text: '', done: true })
})

test('an ignored session still lets the main session drive the stage', async () => {
  const { bus, director } = setup({ ignoredSessionIds: ['other-branch'] })
  const ignoredSession = { id: 'other-branch', header: {} }
  const main = { id: 'main-1', header: {} }

  assert.equal(director.onSessionEvent(ignoredSession, {
    type: 'turn/start', seq: 1, time: 1000, data: { turn: 1 },
  }), false)
  assert.equal(director.onAssistantFrame({
    sessionId: 'other-branch',
    agent: { id: 'a', session: ignoredSession },
    frame: chunk('不该出现', 2, 0),
  }), false)
  await director.whenIdle()
  assert.equal(bus.snapshot().length, 0)
  assert.equal(director.activeSession(), null)

  mainTurn(director, main)
  await director.whenIdle()
  assert.equal(director.activeSession(), 'main-1')
  assert.ok(bus.snapshot().length > 0)

  // The setter is the bridge's start/stop hook: removing an id restores it.
  director.removeIgnoredSessionId('other-branch')
  director.onSessionEvent(ignoredSession, {
    type: 'turn/start', seq: 5, time: 3000, data: { turn: 2 },
  })
  await director.whenIdle()
  assert.equal(director.activeSession(), 'other-branch')
  assert.deepEqual(director.ignoredSnapshot().ids, [])
})

test('setIgnoredSessionIds replaces the set and is idempotent', async () => {
  const { director } = setup()
  director.setIgnoredSessionIds(['a', 'b', 'a', null, ''])
  assert.deepEqual(director.ignoredSnapshot().ids.sort(), ['a', 'b'])
  director.addIgnoredSessionId('c')
  assert.deepEqual(director.ignoredSnapshot().ids.sort(), ['a', 'b', 'c'])
  director.setIgnoredSessionIds([])
  assert.deepEqual(director.ignoredSnapshot().ids, [])
  assert.equal(director.isIgnored('live2d-companion-web'), true)
  assert.equal(director.isIgnored('a'), false)
})

test('pinnedSessionId wins over the turn owner and can be cleared', async () => {
  const { director } = setup({ pinnedSessionId: 'pinned-1' })
  assert.equal(director.activeSession(), 'pinned-1')
  const main = { id: 'main-1', header: {} }
  mainTurn(director, main)
  await director.whenIdle()
  assert.equal(director.activeSession(), 'pinned-1', 'a main turn must not unpin the stage')
  assert.equal(director.getPinnedSessionId(), 'pinned-1')

  director.setPinnedSessionId(null)
  assert.equal(director.activeSession(), 'main-1')
})

test('isSubagentSession reads header.origin / header.delegationDepth', async () => {
  const { bus, director } = setup()
  const child = { id: 'child', header: { origin: 'subagent', delegationDepth: 1 } }
  const depthOnly = { id: 'child-2', header: { delegationDepth: 2 } }
  const root = { id: 'root', header: {} }

  assert.equal(director.onAssistantFrame({
    sessionId: 'child',
    agent: { id: 'a1', session: child },
    frame: chunk('子代理', 2, 0),
  }), false)
  assert.equal(director.onSessionEvent(child, {
    type: 'turn/start', seq: 1, time: 1000, data: { turn: 1 },
  }), false)
  assert.equal(director.onSessionEvent(depthOnly, {
    type: 'turn/start', seq: 1, time: 1000, data: { turn: 1 },
  }), false)
  await director.whenIdle()
  assert.equal(bus.snapshot().length, 0)

  director.onSessionEvent(root, { type: 'turn/start', seq: 1, time: 1000, data: { turn: 1 } })
  await director.whenIdle()
  assert.equal(director.activeSession(), 'root')
})

test('hello() answers an ignored id with a snapshot but keeps the active one', async () => {
  const { bus, director } = setup({ pinnedSessionId: 'main-1' })
  director.onSessionEvent({ id: 'main-1', header: {} }, {
    type: 'turn/start', seq: 1, time: 1000, data: { turn: 1 },
  })
  await director.whenIdle()
  const companionHello = director.hello(COMPANION_ID)
  const ignoredHello = director.hello('other-branch')
  director.addIgnoredSessionId('other-branch')
  director.hello(COMPANION_ID)
  await director.whenIdle()

  assert.equal(companionHello.type, EVENTS.hello)
  assert.equal(companionHello.data.sessionId, COMPANION_ID)
  assert.equal(ignoredHello.data.sessionId, 'other-branch')
  assert.equal(director.activeSession(), 'main-1')
  assert.ok(bus.snapshot().filter(item => item.type === EVENTS.hello).length >= 2)
})

test('a companion live2d_perform result never becomes a stage cue', async () => {
  const { bus, director } = setup()
  const companion = { id: COMPANION_ID, header: {} }
  director.onSessionEvent(companion, {
    type: 'tool/call',
    seq: 1,
    time: 2000,
    data: { turn: 1, step: 1, callId: 'call-c', name: 'live2d_perform', arguments: JSON.stringify(CUE_ARGS) },
  })
  director.onSessionEvent(companion, {
    type: 'tool/result',
    seq: 2,
    time: 2001,
    data: {
      turn: 1,
      step: 1,
      message: {
        toolCallId: 'call-c',
        content: [{ type: 'text', text: JSON.stringify({ accepted: true, cueId: 'cue-c', applied: CUE_ARGS }) }],
      },
    },
  })
  await director.whenIdle()
  assert.equal(bus.snapshot().length, 0)
  assert.equal(director.stateOf(COMPANION_ID).lastCue, null)
})

test('the companion session hides live2d_perform/live2d_memory from its tool face', async () => {
  const { createSessionBridge } = await import('../src/companion/session-bridge.js')
  const { createSceneState } = await import('../src/companion/scene-state.js')
  const { createCompanionPolicy } = await import('../src/companion/policy.js')

  const bus = createCueBus()
  const sceneState = createSceneState({ now: () => 1000 })
  const policy = createCompanionPolicy({ now: () => 1000, random: () => 0.5 })
  const restricted = []
  const sections = []
  const agentCtx = {
    systemPrompt: {
      section(options) {
        sections.push(options)
        return () => {}
      },
    },
    tools: {
      restrict(options) {
        restricted.push(options)
        return () => {}
      },
    },
    on() {
      return () => {}
    },
  }
  const fakeAgent = {
    status: 'idle',
    session: { id: COMPANION_ID },
    followup: async () => true,
  }
  const agents = {
    get: () => null,
    resume: async ({ setup }) => {
      setup(agentCtx)
      return { agent: fakeAgent }
    },
    create: async () => {
      throw new Error('a resume failure may create, but a resume success must not')
    },
  }
  const bridge = createSessionBridge({
    agents,
    bus,
    policy,
    sceneState,
    now: () => 1000,
    config: { session: { sessionId: COMPANION_ID } },
  })

  assert.equal(await bridge.start(), true)
  assert.equal(bridge.sessionId, COMPANION_ID)
  assert.equal(isCompanionSessionId(bridge.sessionId), true, 'the bridge session must use the frozen companion prefix')

  // The companion session must not expose the stage-only tools.
  const deny = restricted[0]?.deny || []
  assert.ok(deny.includes('live2d_perform'), 'live2d_perform must be denied on the companion session')
  assert.ok(deny.includes('live2d_memory'), 'live2d_memory must be denied on the companion session')

  // Scene restrictions were removed at the owner's request: no live2d:scene section.
  assert.equal(sections.length, 0)
  await bridge.stop()
})
