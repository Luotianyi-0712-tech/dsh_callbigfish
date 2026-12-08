/**
 * 会说话 2.1 · voice core (P0).
 *
 * Covers the four new pure layers plus the engine:
 *   - dialogue ledger: verbatim recent, open threads, persistence, digest;
 *   - humanize: markdown/assistant-register rejection, 1–2 beats, budgets;
 *   - reply: tolerant JSON parsing, silent, invalid enums, raw fallback;
 *   - director: reply / continue / react / open / silent;
 *   - prompt: role card + digest + moment + act, in that order;
 *   - engine: one LLM call, retry on register violations, ledger write-back.
 *
 * Run: node --test test/voice-humanlike.test.mjs
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { createDialogueLedger, relativeTime } from '../src/companion/voice/ledger.js'
import {
  MAX_BEAT_CHARS,
  MAX_TOTAL_CHARS,
  composeSpeech,
  normalizeBeats,
  registerViolations,
  spokenStats,
  splitBeats,
  stripFormatting,
  stripWrapping,
} from '../src/companion/voice/humanize.js'
import { isOwnerSpeech } from '../src/companion/voice/ledger.js'
import { parseVoiceReply } from '../src/companion/voice/reply.js'
import { emotionFromText, intensityFromText } from '../src/companion/voice/emotion.js'
import { planAct, actInstruction } from '../src/companion/voice/director.js'
import { buildVoicePrompt } from '../src/companion/voice/prompt.js'
import { createVoiceEngine, resolveVoiceConfig } from '../src/companion/voice/index.js'

const MINUTE = 60_000
const T0 = Date.UTC(2026, 11, 6, 12, 0, 0)

function fixedClock(start = T0) {
  let value = start
  const now = () => value
  now.advance = ms => { value += ms; return value }
  now.set = next => { value = next; return value }
  return now
}

function observation(overrides = {}) {
  return {
    source: 'screen',
    at: T0,
    scene: 'comedy',
    sceneConfidence: 0.82,
    intensity: 6,
    gist: '总裁被泼咖啡',
    comment: '总裁被泼了一身咖啡，僵在原地，秘书在旁边憋笑。',
    hash: 'h1',
    ...overrides,
  }
}

/* ------------------------------------------------------------------ */
/* ledger                                                             */
/* ------------------------------------------------------------------ */

test('ledger: spoken and owner replies become a verbatim digest', () => {
  const now = fixedClock()
  const ledger = createDialogueLedger({ now })
  ledger.noteSpoken({ text: '噗，我没笑。我耳朵先不听话了。', at: now(), mode: 'watch', emotion: 'happy' })
  now.advance(10_000)
  ledger.noteUser({ text: '哈哈确实', at: now(), sessionId: 's1' })
  const digest = ledger.digest({ at: now() })
  assert.match(digest, /你刚刚说/)
  assert.match(digest, /耳朵先不听话/)
  assert.match(digest, /主人回你/)
  assert.match(digest, /哈哈确实/)
  assert.match(digest, /他接了/)
})

test('ledger: a late unrelated message is not reported as a reply', () => {
  const now = fixedClock()
  const ledger = createDialogueLedger({ now })
  ledger.noteSpoken({ text: '这男主也太木了。', at: now() })
  now.advance(8 * 60_000)
  ledger.noteUser({ text: '看结果', at: now() })
  const digest = ledger.digest({ at: now() })
  assert.match(digest, /主人后来说/)
  assert.match(digest, /不是回你/)
  assert.doesNotMatch(digest, /他接了/)
})

test('ledger: threads open, continue and close', () => {
  const now = fixedClock()
  const ledger = createDialogueLedger({ now })
  ledger.noteSpoken({ text: '这男主也太木了。', at: now(), thread: { action: 'open', topic: '男主木头' } })
  now.advance(MINUTE)
  ledger.noteSpoken({ text: '还是那副木头样。', at: now(), thread: { action: 'continue', topic: '木头' } })
  let digest = ledger.digest({ at: now() })
  assert.match(digest, /开着的话题：男主木头/)
  assert.equal(ledger.threads({ at: now() })[0].mentions, 2)
  ledger.noteSpoken({ text: '算了不聊他了。', at: now(), thread: { action: 'close', topic: '木头' } })
  digest = ledger.digest({ at: now() })
  assert.doesNotMatch(digest, /开着的话题/)
})

test('ledger: persists across instances and tolerates a corrupt file', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'voice-ledger-'))
  const file = path.join(dir, 'dialogue-ledger.json')
  try {
    const now = fixedClock()
    const first = createDialogueLedger({ file, now })
    first.noteSpoken({ text: '这片子我看过。', at: now(), thread: { action: 'open', topic: '看过这片' } })
    first.close()
    const second = createDialogueLedger({ file, now })
    assert.match(second.digest({ at: now() }), /这片子我看过/)
    assert.match(second.digest({ at: now() }), /看过这片/)
    // A torn file must not crash: the ledger starts empty and rewrites.
    writeFileSync(file, '{not json')
    const third = createDialogueLedger({ file, now })
    assert.equal(third.digest({ at: now() }), '')
    third.noteSpoken({ text: '还在。', at: now() })
    assert.match(third.digest({ at: now() }), /还在/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('ledger: duplicate lines inside the window are rejected; old ones pruned', () => {
  const now = fixedClock()
  const ledger = createDialogueLedger({ now })
  assert.equal(ledger.noteSpoken({ text: '行吧。', at: now() }).ok, true)
  assert.equal(ledger.noteSpoken({ text: '行吧。', at: now() }).reason, 'duplicate')
  now.advance(31_000)
  assert.equal(ledger.noteSpoken({ text: '行吧。', at: now() }).ok, true)
  now.advance(8 * 24 * 60 * MINUTE)
  const digest = ledger.digest({ at: now() })
  assert.equal(digest, '')
})

test('ledger: digest has a hard character budget and ignores empty text', () => {
  const now = fixedClock()
  const ledger = createDialogueLedger({ now })
  for (let i = 0; i < 8; i += 1) {
    ledger.noteSpoken({ text: `第${i}句话，说得有点长有点啰嗦，还要再长一点才够。`, at: now(), thread: { action: 'open', topic: `话题${i}` } })
    now.advance(MINUTE)
  }
  const digest = ledger.digest({ at: now(), maxChars: 240 })
  assert.ok(digest.length <= 240, `digest too long: ${digest.length}`)
  assert.equal(ledger.noteSpoken({ text: '   ', at: now() }).ok, false)
})

test('ledger: relative time reads like Chinese', () => {
  assert.equal(relativeTime(T0 - 5_000, T0), '刚刚')
  assert.equal(relativeTime(T0 - 2 * MINUTE, T0), '2 分钟前')
  assert.equal(relativeTime(T0 - 61 * MINUTE, T0), '1 小时前')
})

/* ------------------------------------------------------------------ */
/* humanize                                                           */
/* ------------------------------------------------------------------ */

test('humanize: strips markdown and code, keeps speech punctuation', () => {
  const text = stripFormatting('## 结论\n- **第一点**：`npm test`\n> 引用\n[链接](https://x.y)\n```js\ncode\n```')
  assert.doesNotMatch(text, /#|\*\*|`|```|\(https?/)
  assert.match(text, /第一点/)
})

test('humanize: detects assistant register and markdown', () => {
  assert.deepEqual(registerViolations('首先，我们要看日志；总之问题不大。'), ['assistant-connector'])
  assert.ok(registerViolations('希望这对你有帮助。').includes('assistant-offer'))
  assert.ok(registerViolations('作为一只鲸鱼娘，我建议你……').includes('self-description'))
  assert.ok(registerViolations('1. 打开文件\n2. 保存').includes('markdown-list'))
  assert.deepEqual(registerViolations('诶，这男主也太木了。'), [])
})

test('humanize: splitBeats keeps at most two short beats', () => {
  const beats = splitBeats('噗，我没笑。我耳朵先不听话了。这句是第三句。')
  assert.equal(beats.length, 2)
  for (const beat of beats) assert.ok(beat.length <= MAX_BEAT_CHARS, `too long: ${beat}`)
  assert.ok(beats.join('').length <= MAX_TOTAL_CHARS)
})

test('humanize: a long paragraph trails off instead of hard-cutting mid-word', () => {
  const beats = splitBeats('这一场戏我从头到尾看下来，觉得导演的处理其实很有想法，但是节奏上确实有点问题，尤其是中间那段。而且配乐也太满了，几乎每一场都在铺，听得我有点累。')
  assert.ok(beats.length >= 1)
  assert.ok(beats.join('').length <= MAX_TOTAL_CHARS)
  assert.ok(beats[beats.length - 1].endsWith('……'), `expected trailing ellipsis: ${JSON.stringify(beats)}`)
})

test('humanize: normalizeBeats clamps, cleans and reports register problems', () => {
  const normalized = normalizeBeats(['**首先**，我们看这个。', '然后呢'])
  assert.ok(normalized.beats.length >= 1)
  assert.ok(normalized.violations.includes('markdown-bold') || normalized.violations.includes('assistant-connector'))
  assert.equal(composeSpeech(['a', 'b']), 'a\nb')
})

test('ledger: harness continuation / tool-error text is not owner speech', () => {
  assert.equal(isOwnerSpeech('他妈的继续啊，凭什么异常停止'), true)
  assert.equal(isOwnerSpeech('任务异常终止，继续 Error: tool call aborted'), false)
  assert.equal(isOwnerSpeech('Error: tool call aborted 输入 {"command":"x"}'), false)
  const now = fixedClock()
  const ledger = createDialogueLedger({ now })
  assert.equal(ledger.noteUser({ text: '任务异常终止，继续 Error: tool call aborted', at: now() }).reason, 'not-owner-speech')
  assert.equal(ledger.digest({ at: now() }), '')
})

test('humanize: wrapping quotes and brackets are not part of the line', () => {
  assert.equal(stripWrapping('「怪我怪我。」'), '怪我怪我。')
  assert.equal(stripWrapping('（行吧）'), '行吧')
  assert.equal(stripWrapping('『行吧』'), '行吧')
  assert.equal(composeSpeech(normalizeBeats(['「噗。」', '「西装先反应过来。」']).beats), '噗。\n西装先反应过来。')
})

test('humanize: spokenStats measures length variance and particles', () => {
  const stats = spokenStats('嗯。\n诶，这段鼓一进，我尾巴先动了。')
  assert.equal(stats.beats, 2)
  assert.ok(stats.particles >= 2)
  assert.ok(stats.coefficient > 0)
})

/* ------------------------------------------------------------------ */
/* reply / emotion                                                    */
/* ------------------------------------------------------------------ */

test('reply: parses a clean object', () => {
  const result = parseVoiceReply('{"beats":["噗。","西装比人先反应过来。"],"emotion":"happy","intensity":0.7,"thread":{"action":"open","topic":"西装"},"bit":"管他叫西装哥"}')
  assert.equal(result.ok, true)
  assert.deepEqual(result.beats, ['噗。', '西装比人先反应过来。'])
  assert.equal(result.emotion, 'happy')
  assert.equal(result.intensity, 0.7)
  assert.deepEqual(result.thread, { action: 'open', topic: '西装' })
  assert.equal(result.bit, '管他叫西装哥')
})

test('reply: tolerates fences and prose around the JSON', () => {
  const result = parseVoiceReply('好的，这是台词：\n```json\n{"beats":["嗯。"],"emotion":"neutral"}\n```\n希望你喜欢。')
  assert.equal(result.ok, true)
  assert.deepEqual(result.beats, ['嗯。'])
})

test('reply: silent is a valid answer', () => {
  const result = parseVoiceReply('{"silent":true,"beats":[]}')
  assert.equal(result.ok, true)
  assert.equal(result.silent, true)
  assert.deepEqual(result.beats, [])
})

test('reply: invalid enums fall back instead of breaking', () => {
  const result = parseVoiceReply('{"beats":["行吧。"],"emotion":"furious","intensity":9,"thread":{"action":"dance"}}')
  assert.equal(result.ok, true)
  assert.equal(result.emotion, null)
  assert.ok(result.intensity <= 1)
  assert.equal(result.thread, null)
})

test('reply: raw speech without JSON is kept as one beat', () => {
  const result = parseVoiceReply('诶，这男主也太木了。')
  assert.equal(result.ok, true)
  assert.equal(result.source, 'text')
  assert.deepEqual(result.beats, ['诶，这男主也太木了。'])
})

test('reply: assistant register in raw fallback is rejected', () => {
  const result = parseVoiceReply('首先，我们要看这段剧情，总之很精彩。')
  assert.equal(result.ok, false)
  assert.ok(result.violations.includes('assistant-connector'))
})

test('emotion: fallback follows the words, not the scene', () => {
  assert.equal(emotionFromText('笑死，这段也太好笑了。'), 'happy')
  assert.equal(emotionFromText('我鼻子有点酸。'), 'sad')
  assert.equal(emotionFromText('喂，靠过来一点。'), 'love')
  assert.equal(emotionFromText('啊？等等，什么情况。'), 'confused')
  assert.ok(intensityFromText('不是吧！') >= intensityFromText('嗯。'))
})

/* ------------------------------------------------------------------ */
/* director                                                           */
/* ------------------------------------------------------------------ */

test('director: owner just spoke and she has not answered → reply', () => {
  const now = fixedClock()
  const ledger = createDialogueLedger({ now })
  ledger.noteSpoken({ text: '这男主也太木了。', at: now() - 20_000 })
  ledger.noteUser({ text: '就你话多', at: now() - 5_000 })
  const act = planAct({ observation: observation(), ledger, now })
  assert.equal(act.act, 'reply')
})

test('director: salient event → react; matching thread → continue', () => {
  const now = fixedClock()
  const ledger = createDialogueLedger({ now })
  ledger.noteSpoken({ text: '这男主也太木了。', at: now() - 10 * MINUTE, thread: { action: 'open', topic: '男主木头' } })
  const salient = planAct({ observation: observation({ intensity: 9 }), ledger, now })
  assert.equal(salient.act, 'react')
  const threaded = planAct({ observation: observation({ intensity: 4, gist: '男主木头脸又出来了' }), ledger, now })
  assert.equal(threaded.act, 'continue')
  assert.equal(threaded.threadHint, '男主木头')
})

test('director: quiet screen and recent line → silent', () => {
  const now = fixedClock()
  const ledger = createDialogueLedger({ now })
  ledger.noteSpoken({ text: '嗯。', at: now() - MINUTE })
  const act = planAct({ observation: observation({ intensity: 2, gist: '静态页面' }), ledger, now })
  assert.equal(act.act, 'silent')
  assert.equal(actInstruction('silent').includes('沉默'), true)
})

test('director: long silence with mild material → open', () => {
  const now = fixedClock()
  const ledger = createDialogueLedger({ now })
  ledger.noteSpoken({ text: '嗯。', at: now() - 20 * MINUTE })
  const act = planAct({ observation: observation({ intensity: 4, gist: '画面没什么变化' }), ledger, now })
  assert.equal(act.act, 'open')
})

/* ------------------------------------------------------------------ */
/* prompt                                                             */
/* ------------------------------------------------------------------ */

test('prompt: card → digest → moment → act, and no rule matrix', () => {
  const now = fixedClock()
  const ledger = createDialogueLedger({ now })
  ledger.noteSpoken({ text: '噗，我没笑。', at: now() - 30_000 })
  const prompt = buildVoicePrompt({
    mode: 'watch',
    act: 'react',
    observation: observation(),
    digest: ledger.digest({ at: now() }),
    now,
  })
  const user = prompt.messages[0].content[0].text
  assert.match(prompt.system, /大肥鱼/)
  assert.match(prompt.system, /不是每句都要有效果/)
  assert.ok(user.indexOf('[你们刚才]') < user.indexOf('[此刻]'))
  assert.ok(user.indexOf('[此刻]') < user.indexOf('[这一轮]'))
  assert.match(user, /总裁被泼/)
  assert.doesNotMatch(prompt.system, /禁止：|输出：6–18 字|旧规则/)
})

test('prompt: call mode carries the call register and duration', () => {
  const now = fixedClock()
  const prompt = buildVoicePrompt({
    mode: 'call',
    act: 'reply',
    call: { active: true, since: now() - 3 * MINUTE },
    observation: null,
    digest: '[你们刚才]\n- 主人刚才说：「今天累死了」',
    now,
  })
  const user = prompt.messages[0].content[0].text
  assert.match(prompt.system, /视频通话/)
  assert.match(prompt.system, /不写清单/)
  assert.match(user, /已经聊了 3 分钟/)
})

/* ------------------------------------------------------------------ */
/* engine                                                             */
/* ------------------------------------------------------------------ */

function mockLlm(responses) {
  let index = 0
  const calls = []
  return {
    calls,
    stream(options) {
      calls.push(options)
      const response = responses[Math.min(index, responses.length - 1)]
      index += 1
      return (async function* generate() {
        if (response && typeof response === 'object' && response.error) throw response.error
        yield { type: 'text-delta', text: response }
      })()
    },
  }
}

function voiceConfig(overrides = {}) {
  return {
    companion: {
      session: { provider: 'test-provider', model: 'test-model' },
      voice: { mode: 'human', timeoutMs: 500, ...overrides },
    },
  }
}

test('engine: one call, JSON parsed, ledger written', async () => {
  const now = fixedClock()
  const llm = mockLlm(['{"beats":["噗。","西装比人先反应过来。"],"emotion":"happy","intensity":0.7,"thread":{"action":"open","topic":"西装"}}'])
  const engine = createVoiceEngine({ llm, config: voiceConfig(), now })
  const result = await engine.speak({ observation: observation(), mode: 'watch', act: 'react' })
  assert.equal(result.ok, true)
  assert.equal(result.silent, false)
  assert.deepEqual(result.beats, ['噗。', '西装比人先反应过来。'])
  assert.equal(result.emotion, 'happy')
  assert.equal(llm.calls.length, 1)
  assert.equal(llm.calls[0].provider, 'test-provider')
  assert.match(llm.calls[0].system, /大肥鱼/)
  const digest = engine.digest({ at: now() })
  assert.match(digest, /西装比人先反应过来/)
  assert.match(digest, /开着的话题：西装/)
})

test('engine: a register violation triggers one rewrite', async () => {
  const llm = mockLlm([
    '{"beats":["首先，我们要分析这段剧情。"],"emotion":"neutral"}',
    '{"beats":["诶，这段我熟。"],"emotion":"happy"}',
  ])
  const engine = createVoiceEngine({ llm, config: voiceConfig(), now: fixedClock() })
  const result = await engine.speak({ observation: observation(), mode: 'watch', act: 'react' })
  assert.equal(result.ok, true)
  assert.deepEqual(result.beats, ['诶，这段我熟。'])
  assert.equal(llm.calls.length, 2)
  assert.match(llm.calls[1].messages.at(-1).content[0].text, /上一版被退回了/)
})

test('engine: model silence is a success and is recorded', async () => {
  const now = fixedClock()
  const llm = mockLlm(['{"silent":true}'])
  const engine = createVoiceEngine({ llm, config: voiceConfig(), now })
  const result = await engine.speak({ observation: observation({ intensity: 2 }), mode: 'watch', act: 'silent' })
  assert.equal(result.ok, true)
  assert.equal(result.silent, true)
  assert.equal(llm.calls.length, 0)
  assert.equal(engine.snapshot().stats.silences, 1)
})

test('engine: classic mode never calls the model', async () => {
  const llm = mockLlm(['{"beats":["不应该出现"]}'])
  const engine = createVoiceEngine({ llm, config: voiceConfig({ mode: 'classic' }), now: fixedClock() })
  const result = await engine.speak({ observation: observation(), mode: 'watch', act: 'react' })
  assert.equal(result.ok, false)
  assert.equal(result.reason, 'classic-mode')
  assert.equal(llm.calls.length, 0)
})

test('engine: a timeout degrades to a failure, not a throw', async () => {
  const llm = {
    stream() {
      return (async function* hang() {
        await new Promise(() => {})
        yield { type: 'text-delta', text: 'never' }
      })()
    },
  }
  const engine = createVoiceEngine({ llm, config: voiceConfig({ timeoutMs: 20 }), now: fixedClock() })
  const result = await engine.speak({ observation: observation(), mode: 'watch', act: 'react' })
  assert.equal(result.ok, false)
  assert.match(result.reason, /timeout/)
})

test('engine: no llm → unavailable; noteUser reaches the digest', async () => {
  const now = fixedClock()
  const engine = createVoiceEngine({ llm: null, config: voiceConfig(), now })
  assert.equal(engine.available(), false)
  engine.noteUser({ text: '今天好累', at: now(), sessionId: 's1' })
  assert.match(engine.digest({ at: now() }), /今天好累/)
})

test('engine: config resolves route from companion.session', () => {
  const cfg = resolveVoiceConfig({ companion: { voice: { mode: 'human' }, session: { provider: 'p', model: 'm' } } })
  assert.equal(cfg.provider, 'p')
  assert.equal(cfg.model, 'm')
  assert.equal(cfg.mode, 'human')
})

/* ------------------------------------------------------------------ */
/* call register                                                      */
/* ------------------------------------------------------------------ */

test('call-voice: renders a phone-call register with duration and digest', async () => {
  const { renderCallVoiceSection } = await import('../src/companion/call-voice.js')
  const now = T0 + 3 * MINUTE
  const text = renderCallVoiceSection({
    call: { state: 'active', sessionId: 's1', startedAt: T0 },
    digest: '[你们刚才]\n- 主人刚才说：「今天累死了」',
    now,
  })
  assert.match(text, /打视频/)
  assert.match(text, /已经聊了 3 分钟/)
  assert.match(text, /不写清单/)
  assert.match(text, /今天累死了/)
  assert.ok(text.length <= 900)
})

test('call-voice: active call registers a scoped section and hangup disposes it', async () => {
  const { createCallVoice, CALL_SECTION_NAME } = await import('../src/companion/call-voice.js')
  const sections = []
  let disposed = 0
  const agent = {
    id: 's1',
    ctx: {
      systemPrompt: {
        section(options) {
          sections.push(options)
          return () => { disposed += 1 }
        },
      },
    },
  }
  const voice = createCallVoice({
    agents: { get: id => (id === 's1' ? agent : null) },
    config: { companion: { voice: { call: { enabled: true } } } },
    getDigest: () => '[你们刚才]\n- 主人刚才说：「在吗」',
    now: T0,
  })
  assert.equal(voice.enabled, true)
  voice.start()
  voice.handleCall({ state: 'active', sessionId: 's1', startedAt: T0 - MINUTE })
  assert.equal(sections.length, 1)
  assert.equal(sections[0].name, CALL_SECTION_NAME)
  assert.equal(typeof sections[0].text, 'function')
  assert.match(sections[0].text(), /打视频/)
  assert.equal(voice.snapshot().registeredAgentId, 's1')
  voice.handleCall({ state: 'ended', sessionId: 's1', durationMs: MINUTE })
  assert.equal(disposed, 1)
  assert.equal(voice.snapshot().registeredAgentId, null)
  voice.stop()
})

test('call-voice: a non-live agent is registered when agent/created fires', async () => {
  const { createCallVoice } = await import('../src/companion/call-voice.js')
  const listeners = new Map()
  const hostCtx = {
    on(name, listener) {
      listeners.set(name, listener)
      return () => listeners.delete(name)
    },
  }
  let live = null
  let disposed = 0
  const agent = {
    id: 's2',
    ctx: { systemPrompt: { section: () => () => { disposed += 1 } } },
  }
  const voice = createCallVoice({
    hostCtx,
    agents: { get: () => live },
    config: { companion: { voice: { call: { enabled: true } } } },
    now: T0,
  })
  voice.start()
  voice.handleCall({ state: 'active', sessionId: 's2', startedAt: T0 })
  assert.equal(voice.snapshot().pending, true)
  assert.equal(voice.snapshot().registeredAgentId, null)
  live = agent
  listeners.get('agent/created')({ agent })
  assert.equal(voice.snapshot().registeredAgentId, 's2')
  voice.handleCall({ state: 'ended' })
  assert.equal(disposed, 1)
  voice.stop()
})

test('call-voice: disabled by default', async () => {
  const { createCallVoice } = await import('../src/companion/call-voice.js')
  const voice = createCallVoice({ config: { companion: { voice: {} } } })
  assert.equal(voice.enabled, false)
  voice.handleCall({ state: 'active', sessionId: 's1' })
  assert.equal(voice.snapshot().registeredAgentId, null)
})

/* ------------------------------------------------------------------ */
/* session bridge integration                                         */
/* ------------------------------------------------------------------ */

test('session-bridge: human voice publishes beats + a text-matched cue', async () => {
  const { createSessionBridge } = await import('../src/companion/session-bridge.js')
  const { createCompanionPolicy } = await import('../src/companion/policy.js')
  const { createSceneState } = await import('../src/companion/scene-state.js')
  const { createCueBus } = await import('../bridge/cue-bus.js')
  const bus = createCueBus()
  const now = fixedClock()
  const policy = createCompanionPolicy({ config: { quietHours: [] }, now })
  const sceneState = createSceneState({ now })
  const spoken = []
  const voice = {
    available: () => true,
    speak: async () => ({
      ok: true,
      silent: false,
      act: 'react',
      beats: ['诶，这段我熟。', '后面要出事。'],
      text: '诶，这段我熟。\n后面要出事。',
      emotion: 'smug',
      intensity: 0.7,
      latencyMs: 120,
      utterance: { text: '诶，这段我熟。\n后面要出事。', at: now(), mode: 'watch', emotion: 'smug' },
    }),
    commit: result => { spoken.push(result.utterance.text); return { ok: true } },
    noteUser: () => ({ ok: true }),
    setMode: () => null,
  }
  const bridge = createSessionBridge({
    agents: null,
    bus,
    policy,
    sceneState,
    voice,
    sessionId: 'test-companion',
    now,
    config: { session: { enabled: true } },
  })
  const result = bridge.submit(observation({ intensity: 8 }))
  assert.equal(result.accepted, true)
  assert.equal(result.reason, 'voice')
  await new Promise(resolve => setTimeout(resolve, 20))
  const frames = bus.snapshot()
  const speech = frames.find(frame => frame.type === 'speech')
  const cue = frames.find(frame => frame.type === 'cue')
  assert.ok(speech, 'a speech frame must be published')
  assert.equal(speech.data.text, '诶，这段我熟。\n后面要出事。')
  assert.equal(speech.data.companion, true)
  assert.ok(Array.isArray(speech.data.beats))
  assert.ok(speech.data.plan, 'a voice line carries its own plan')
  assert.ok(cue, 'a cue frame must be published')
  assert.equal(cue.data.emotion, 'smug')
  assert.equal(cue.data.look, 'user')
  assert.deepEqual(spoken, ['诶，这段我熟。\n后面要出事。'])
  const snapshot = bridge.snapshot()
  assert.equal(snapshot.voice.published, 1)
})

test('companion-observe: same-origin probe feeds one manual observation', async () => {
  const { createModelRoute } = await import('../routes.js')
  const submitted = []
  const route = createModelRoute({}, {
    companion: {
      submit(observation) {
        submitted.push(observation)
        return { accepted: true, reason: 'voice', observationId: 'obs-manual-1' }
      },
    },
  })
  const response = await route.handle(new Request('http://x/api/live2d-fatfish?op=companion-observe', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'sec-fetch-site': 'same-origin' },
    body: JSON.stringify({ scene: 'comedy', comment: '总裁被泼了一身咖啡。', intensity: 6 }),
  }))
  assert.equal(response.status, 200)
  const body = await response.json()
  assert.equal(body.ok, true)
  assert.equal(body.accepted, true)
  assert.equal(body.observationId, 'obs-manual-1')
  assert.equal(submitted.length, 1)
  assert.equal(submitted[0].source, 'manual')
  assert.equal(submitted[0].comment, '总裁被泼了一身咖啡。')
})
