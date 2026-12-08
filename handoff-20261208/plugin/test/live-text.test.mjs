/**
 * Live-text fold + the session-switch replay guards.
 * Pure logic only; the React hook's armed gate is mirrored by lastType.
 */
import assert from 'node:assert/strict'
import { emptyLiveText, reduceLiveText, foldLiveEntries } from '../src/live-text.js'

const ev = (type, data = {}) => ({ event: { type, data } })

// A full turn: user → delta → settle
let s = emptyLiveText()
s = reduceLiveText(s, ev('user/message'))
assert.equal(s.lastType, 'user/message')
s = reduceLiveText(s, ev('assistant/live-chunk', { chunk: { type: 'text-delta', text: '你好' } }))
assert.equal(s.text, '你好')
assert.equal(s.lastType, 'assistant/live-chunk')
s = reduceLiveText(s, ev('assistant/message', { message: { content: [{ type: 'text', text: '你好呀' }] } }))
assert.equal(s.text, '你好呀')
assert.equal(s.done, true)
assert.equal(s.lastType, 'assistant/message')

// Replaying only history yields lastType=assistant/message, which the hook uses
// to refuse arming on a session switch (no old reply may drive the stage).
const history = foldLiveEntries([
  ev('user/message'),
  ev('assistant/live-chunk', { chunk: { type: 'text-delta', text: '旧回复' } }),
  ev('assistant/message', { message: { content: [{ type: 'text', text: '旧回复' }] } }),
])
assert.equal(history.lastType, 'assistant/message')

// A new user message after history resets the text and arms a new turn.
let next = reduceLiveText(history, ev('user/message'))
assert.equal(next.text, '')
assert.equal(next.lastType, 'user/message')
next = reduceLiveText(next, ev('assistant/live-chunk', { chunk: { type: 'text-delta', text: '新回复' } }))
assert.equal(next.text, '新回复')

// Reasoning / tool deltas never reach the bubble.
const tool = reduceLiveText(next, ev('assistant/live-chunk', { chunk: { type: 'reasoning-delta', text: '思考' } }))
assert.equal(tool.text, '新回复')

console.log('live-text tests passed (4 groups)')

// R8: tool call/result extraction for the v3 performance context.
import { toolEventsOf } from '../src/live-text.js'
const tools = toolEventsOf([
  ev('user/message'),
  { event: { type: 'tool/call', time: 100, data: { name: 'live2d_perform' } } },
  { event: { type: 'tool/result', time: 200, data: { name: 'live2d_perform' } } },
  ev('assistant/message'),
])
assert.equal(tools.length, 2)
assert.deepEqual(tools.map(t => t.type), ['tool/call', 'tool/result'])
assert.equal(tools[0].name, 'live2d_perform')
assert.equal(tools[0].time, 100)
assert.deepEqual(toolEventsOf(null), [])
