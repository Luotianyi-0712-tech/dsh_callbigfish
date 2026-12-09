import assert from 'node:assert/strict'
import { createTool } from '../tool.js'
import { PerformanceDirector, validateCue, foldPerformanceEvent } from '../director.js'
import { EMOTIONS, MOTIONS, LOOKS, OUTFITS, SYSTEM_PROMPT, CONTRACT_VERSION } from '../contract.js'
import * as contract from '../contract.js'
import * as renderer from '../src/renderer.js'

const { tool, director } = createTool(new PerformanceDirector({ now: (() => { let t = 0; return () => (t += 2000) })() }))
assert.equal(CONTRACT_VERSION, '0.1.0')
assert.equal(tool.name, 'live2d_perform')
assert.deepEqual(tool.parameters.properties.emotion.enum, EMOTIONS)
assert.deepEqual(tool.parameters.properties.motion.enum, MOTIONS)
assert.deepEqual(tool.parameters.properties.look.enum, LOOKS)
assert.deepEqual(tool.parameters.properties.outfit.enum, OUTFITS)
// W10: the four performance tables are re-exported from contract.js, not copied.
// Strict equality (same object) is the point: editing contract.js can never
// drift from what the stage paints.
for (const name of ['EMOTION_ATOMS', 'OUTFIT_PRESETS', 'MOTION_PARAMS', 'LOOK_PARAMS']) {
  assert.equal(renderer[name], contract[name], `renderer.${name} must be contract.${name}`)
}
assert.ok(!JSON.stringify(tool.parameters).includes('[joy]'))
assert.ok(!JSON.stringify(tool.parameters).includes('[motion:'))
assert.ok(SYSTEM_PROMPT.includes('call live2d_perform'))
assert.ok(!SYSTEM_PROMPT.includes('[joy]'))

const good = { emotion: 'shy', intensity: 0.7, motion: 'hand_raise', look: 'user', outfit: 'P3' }
assert.deepEqual(validateCue(good), [])
const r1 = director.submit(good)
assert.equal(r1.accepted, true)
assert.equal(r1.applied.outfit, 'P3')
assert.equal(r1.params.key5, 1)
assert.equal(r1.params.Clothes1, 0)
assert.equal(r1.params.Movement2, 1)

const invalid = { ...good, emotion: 'hacker' }
assert.ok(validateCue(invalid).length > 0)
const r2 = director.submit(invalid)
assert.equal(r2.accepted, false)
assert.equal(r2.code, 'INVALID_CUE')

const fast = new PerformanceDirector({ now: () => 1000 })
assert.equal(fast.submit(good).accepted, true)
const rate = fast.submit(good)
assert.equal(rate.accepted, false)
assert.equal(rate.code, 'RATE_LIMIT')

// A submitted cue is applied immediately, so a later cue replaces it rather
// than filling a backlog. Rate limiting still spaces the beats.
const q = new PerformanceDirector({ now: (() => { let t = 0; return () => (t += 2000) })() })
for (let i = 0; i < 6; i++) {
  const r = q.submit(good)
  assert.equal(r.accepted, true)
  assert.equal(r.queueDepth, 1)
}

const state0 = { lastCue: null, cueCount: 0, pending: null }
const call = { type: 'tool/call', time: 12, data: { callId: 'c1', name: 'live2d_perform', arguments: JSON.stringify({ ...good, extra: 'must be stripped' }) } }
const pending = foldPerformanceEvent(state0, call)
assert.equal(pending.cueCount, 0)
assert.equal(pending.pending.args.emotion, 'shy')
assert.equal('extra' in pending.pending.args, false)
const accepted = {
  type: 'tool/result',
  data: { message: { toolCallId: 'c1', content: [{ type: 'text', text: JSON.stringify({ accepted: true, cueId: 'cue-1', applied: { emotion: 'shy', intensity: 0.7, motion: 'hand_raise', look: 'user', outfit: 'P3' } }) }] } },
}
const state1 = foldPerformanceEvent(pending, accepted)
assert.equal(state1.cueCount, 1)
assert.equal(state1.lastCue.emotion, 'shy')
assert.equal('extra' in state1.lastCue, false)
const rejected = {
  type: 'tool/result',
  data: { message: { toolCallId: 'c1', content: [{ type: 'text', text: JSON.stringify({ accepted: false, code: 'RATE_LIMIT', message: 'wait' }) }] } },
}
const rejectedState = foldPerformanceEvent(pending, rejected)
assert.equal(rejectedState.cueCount, 0)
assert.equal(rejectedState.lastCue, null)
const state2 = foldPerformanceEvent(state1, { type: 'turn/end' })
assert.equal(state2.lastCue, null)
const state3 = foldPerformanceEvent(state2, { type: 'tool/call', data: { name: 'other' } })
assert.equal(state3, state2)
console.log('P6 contract tests passed')

// Host registration smoke: a mock ctx must receive the native tool and prompt section.
const { apply } = await import('../index.js')
const reg = { tools: [], prompts: [], projections: [] }
apply({ tools: { register: t => reg.tools.push(t) }, systemPrompt: { section: s => reg.prompts.push(s) }, sessionProjections: { register: d => reg.projections.push(d) } })
assert.equal(reg.tools.length, 1)
assert.equal(reg.tools[0].name, 'live2d_perform')
assert.equal(reg.prompts.length, 1)
assert.ok(reg.prompts[0].text.includes('live2d_perform'))
// R10 P2 added `live2d.companion` next to the performance projection.
assert.equal(reg.projections.length, 2)
assert.deepEqual(reg.projections.map(item => item.key), ['live2d.performance', 'live2d.companion'])
const okTool = await reg.tools[0].execute({ emotion: 'shy', intensity: 0.6, motion: 'none', look: 'user', outfit: 'keep' }, {})
assert.equal(okTool.accepted, true)
console.log('P6 host registration passed')
