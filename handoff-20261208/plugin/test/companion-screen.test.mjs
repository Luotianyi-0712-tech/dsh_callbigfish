/**
 * R2-P2 · WP-B · screen perception tests (AC5).
 *
 * Covers the four screen-side modules without touching the network, a real
 * Chrome, a real vision model, or real time:
 *   - capture-client: request/resolve/timeout/validation, bus contract;
 *   - screen-loop: 12 s rhythm, pSample dice, maxSilence force, failure skips,
 *     observation fields, memory ring;
 *   - vision: auto backend priority, tool + command fakes, fence/bare parsing,
 *     ASCII temp file created and deleted in `finally`;
 *   - music-state: normalization and empty-title clearing.
 *
 * Run: cd plugin && node test/companion-screen.test.mjs
 */
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { existsSync, readFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { PassThrough } from 'node:stream'

import { createCaptureClient } from '../src/companion/capture-client.js'
import { createScreenLoop } from '../src/companion/screen-loop.js'
import { createVision, parseVisionReply } from '../src/companion/vision.js'
import { createMusicState } from '../src/companion/music-state.js'

/* ------------------------------------------------------------------ */
/* tiny runner (no node:test dependency, async-aware)                  */

let passed = 0
const failures = []

async function test(name, fn) {
  try {
    await fn()
    passed += 1
    console.log(`  ok  ${name}`)
  } catch (error) {
    failures.push(`${name}: ${error.message}`)
    console.error(`  FAIL ${name}: ${error.message}`)
  }
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

/* ------------------------------------------------------------------ */
/* harness helpers                                                     */

function makeBus() {
  const events = []
  return {
    events,
    publish(event) {
      events.push({ ...event, seq: events.length + 1 })
      return { seq: events.length }
    },
  }
}

function makeCapture({ available = true, frame = null } = {}) {
  const calls = []
  let frames = frame
  return {
    calls,
    available: () => available,
    setAvailable(value) { available = value === true },
    setFrame(next) { frames = next },
    async request(options) {
      calls.push(options)
      return frames
    },
  }
}

function makeVision(results = [null]) {
  const calls = []
  let index = 0
  return {
    calls,
    async analyze(input) {
      calls.push(input)
      const value = results[Math.min(index, results.length - 1)]
      index += 1
      return typeof value === 'function' ? value(input) : value
    },
  }
}

function makeBridge({ accepted = true } = {}) {
  const submissions = []
  return {
    submissions,
    submit(observation) {
      submissions.push(observation)
      return { accepted, reason: accepted ? 'ok' : 'rejected', observationId: observation.id }
    },
  }
}

const FRAME = {
  id: 'cap-1',
  jpegBase64: Buffer.from('fake-jpeg-bytes').toString('base64'),
  width: 1280,
  height: 720,
  foreground: { title: 'Chrome — 某视频', process: 'chrome.exe' },
  fullscreen: false,
  inputIdleMs: 120,
  music: null,
  at: 0,
}

const READING = {
  scene: 'sad',
  comment: '她一个人坐在窗边，没开灯。',
  intensity: 7,
  gist: '女主角独自坐在窗边',
  gistShort: '女主角独自坐在窗边',
}

function makeLoop(overrides = {}) {
  return createScreenLoop({
    capture: overrides.capture ?? makeCapture({ frame: FRAME }),
    vision: overrides.vision ?? makeVision([READING]),
    bridge: overrides.bridge ?? makeBridge(),
    music: overrides.music ?? null,
    config: overrides.config ?? {},
    now: overrides.now ?? (() => 0),
    random: overrides.random ?? (() => 0),
    logger: null,
    isBrowserActive: overrides.isBrowserActive ?? (() => false),
  })
}

/* ================================================================== */
/* capture-client                                                      */

await test('capture: unavailable request resolves null and publishes nothing', async () => {
  const bus = makeBus()
  let clock = 1000
  const capture = createCaptureClient({ bus, now: () => clock })
  assert.equal(await capture.request({ maxSide: 1280 }), null)
  assert.equal(bus.events.length, 0)
  assert.deepEqual(capture.snapshot().pending, 0)
})

await test('capture: available request publishes screen.request and resolves a valid frame', async () => {
  const bus = makeBus()
  let clock = 5000
  const capture = createCaptureClient({ bus, now: () => clock })
  capture.setAvailable(true)
  const pending = capture.request({ maxSide: 1024, at: 4000 })
  assert.equal(bus.events.length, 1)
  assert.equal(bus.events[0].type, 'screen.request')
  assert.deepEqual(bus.events[0].data, { id: 'cap-1', maxSide: 1024, at: 4000 })

  clock = 5100
  const ok = capture.resolve('cap-1', {
    jpegBase64: FRAME.jpegBase64,
    width: 640,
    height: 360,
    foreground: { title: '视频', process: 'chrome.exe' },
    fullscreen: true,
    inputIdleMs: 99,
    music: { title: '歌' },
    at: 5050,
  })
  assert.equal(ok, true)
  const frame = await pending
  assert.equal(frame.id, 'cap-1')
  assert.equal(frame.width, 640)
  assert.equal(frame.height, 360)
  assert.equal(frame.fullscreen, true)
  assert.equal(frame.inputIdleMs, 99)
  assert.equal(frame.at, 5050)
  assert.equal(frame.foreground.title, '视频')
  const snapshot = capture.snapshot()
  assert.equal(snapshot.pending, 0)
  assert.equal(snapshot.requests, 1)
  assert.equal(snapshot.lastFrameAt, 5100)
  assert.equal(snapshot.lastError, null)
})

await test('capture: timeout resolves null, counts it, and clears pending', async () => {
  const bus = makeBus()
  const capture = createCaptureClient({ bus, timeoutMs: 20 })
  capture.setAvailable(true)
  const started = Date.now()
  const frame = await capture.request()
  assert.equal(frame, null)
  assert.ok(Date.now() - started < 50)
  const snapshot = capture.snapshot()
  assert.equal(snapshot.pending, 0)
  assert.equal(snapshot.timeouts, 1)
  assert.equal(snapshot.lastError, 'timeout')
})

await test('capture: unknown id and malformed payload answer false; a corrected retry still lands', async () => {
  const bus = makeBus()
  const capture = createCaptureClient({ bus, timeoutMs: 200 })
  capture.setAvailable(true)
  const pending = capture.request()
  assert.equal(capture.resolve('cap-999', { jpegBase64: 'x', width: 2, height: 2 }), false)
  assert.equal(capture.resolve('cap-1', { jpegBase64: '', width: 2, height: 2 }), false)
  assert.equal(capture.resolve('cap-1', { jpegBase64: 'abcd', width: 0, height: 2 }), false)
  assert.equal(capture.snapshot().pending, 1)
  assert.equal(capture.resolve('cap-1', { jpegBase64: 'abcd', width: 2, height: 2 }), true)
  const frame = await pending
  assert.equal(frame.width, 2)
})

await test('capture: oversized base64 and data-URL prefix', async () => {
  const bus = makeBus()
  const capture = createCaptureClient({ bus, maxBytes: 8 })
  capture.setAvailable(true)
  const first = capture.request()
  assert.equal(capture.resolve('cap-1', { jpegBase64: '0123456789', width: 2, height: 2 }), false)
  assert.equal(capture.resolve('cap-1', {
    jpegBase64: 'data:image/jpeg;base64,abcd',
    width: 2,
    height: 2,
  }), true)
  const frame = await first
  assert.equal(frame.jpegBase64, 'abcd')
})

await test('capture: losing the desktop resolves pending requests immediately', async () => {
  const bus = makeBus()
  const capture = createCaptureClient({ bus, timeoutMs: 5000 })
  capture.setAvailable(true)
  const pending = capture.request()
  capture.setAvailable(false)
  assert.equal(await pending, null)
  assert.equal(capture.snapshot().pending, 0)
  assert.equal(capture.snapshot().cancelled, 1)
})

/* ================================================================== */
/* screen-loop                                                         */

await test('screen-loop: first tick is forced and produces one screen observation', async () => {
  const capture = makeCapture({ frame: FRAME })
  const vision = makeVision([READING])
  const bridge = makeBridge()
  const loop = makeLoop({ capture, vision, bridge, random: () => 99 })
  const result = await loop.tick(1_000_000)
  assert.equal(result.ok, true)
  assert.equal(capture.calls.length, 1)
  assert.equal(vision.calls.length, 1)
  assert.equal(bridge.submissions.length, 1)
  const obs = bridge.submissions[0]
  assert.equal(obs.source, 'screen')
  assert.equal(obs.scene, 'sad')
  assert.equal(obs.sceneConfidence, 0.6)
  assert.equal(obs.comment, READING.comment)
  assert.equal(obs.gist, READING.gist)
  assert.equal(obs.intensity, 7)
  assert.equal(obs.foreground.title, 'Chrome — 某视频')
  assert.match(obs.hash, /^[0-9a-f]{40}$/)
  // The screenshot is only ever handed to vision; observation carries no bytes.
  assert.equal('jpegBase64' in obs, false)
  assert.equal(JSON.stringify(obs).includes('fake-jpeg-bytes'), false)
  const snapshot = loop.snapshot()
  assert.equal(snapshot.attempts, 1)
  assert.equal(snapshot.samples, 1)
  assert.equal(snapshot.captures, 1)
  assert.equal(snapshot.visionCalls, 1)
  assert.equal(snapshot.observations, 1)
  assert.equal(snapshot.submitted, 1)
  assert.equal(snapshot.lastSampleAt, 1_000_000)
})

await test('screen-loop: 12 s rhythm (±10%) gates the next sampling decision', async () => {
  const capture = makeCapture({ frame: FRAME })
  const vision = makeVision([READING])
  const loop = makeLoop({ capture, vision, random: () => 0 })
  await loop.tick(0)
  assert.equal(capture.calls.length, 1)

  await loop.tick(11_999)
  assert.equal(capture.calls.length, 1)
  assert.equal(loop.snapshot().skipped.interval, 1)

  await loop.tick(12_000)
  assert.equal(capture.calls.length, 2)
  assert.equal(loop.snapshot().skipped.interval, 1)
})

await test('screen-loop: pSample miss means no screenshot and no model call', async () => {
  const capture = makeCapture({ frame: FRAME })
  const vision = makeVision([READING])
  const loop = makeLoop({ capture, vision, random: () => 99 })
  await loop.tick(0)
  assert.equal(capture.calls.length, 1)
  await loop.tick(12_000)
  assert.equal(capture.calls.length, 1)
  assert.equal(vision.calls.length, 1)
  assert.equal(loop.snapshot().skipped.sample, 1)
})

await test('screen-loop: maxSilence forces a look even when the dice miss', async () => {
  const capture = makeCapture({ frame: FRAME })
  const vision = makeVision([READING])
  const loop = makeLoop({ capture, vision, random: () => 99 })
  await loop.tick(0)
  assert.equal(capture.calls.length, 1)
  // A normal 12 s decision misses the dice; the gap keeps growing.
  await loop.tick(12_000)
  assert.equal(capture.calls.length, 1)
  assert.equal(loop.snapshot().skipped.sample, 1)
  // Past maxSilence the next decision is forced even with random() → 99.
  await loop.tick(120_000)
  assert.equal(capture.calls.length, 2)
  assert.equal(vision.calls.length, 2)
})

await test('screen-loop: disabled / unavailable / browser-active all skip before capture', async () => {
  const capture = makeCapture({ frame: FRAME })
  const vision = makeVision([READING])

  const disabled = makeLoop({ capture, vision, config: { screen: { enabled: false } } })
  assert.equal((await disabled.tick(0)).skipped, 'disabled')
  assert.equal(disabled.snapshot().enabled, false)

  const unavailable = makeCapture({ frame: FRAME })
  unavailable.available = () => false
  const noDesktop = makeLoop({ capture: unavailable, vision })
  assert.equal((await noDesktop.tick(0)).skipped, 'capture-unavailable')

  const browser = makeLoop({ capture, vision, isBrowserActive: () => true })
  assert.equal((await browser.tick(0)).skipped, 'browser-active')

  assert.equal(capture.calls.length, 0)
  assert.equal(vision.calls.length, 0)
})

await test('screen-loop: a failed capture or model call is skipped, never fabricated', async () => {
  const vision = makeVision([READING])
  const noFrame = makeCapture({ frame: null })
  const captureLoop = makeLoop({ capture: noFrame, vision })
  assert.equal((await captureLoop.tick(0)).skipped, 'capture-failed')
  assert.equal(vision.calls.length, 0)
  assert.equal(captureLoop.snapshot().observations, 0)

  const capture = makeCapture({ frame: FRAME })
  const blind = makeVision([null])
  const bridge = makeBridge()
  const visionLoop = makeLoop({ capture, vision: blind, bridge })
  assert.equal((await visionLoop.tick(0)).skipped, 'vision-failed')
  assert.equal(bridge.submissions.length, 0)
  assert.equal(visionLoop.snapshot().skipped['vision-failed'], 1)
  assert.equal(visionLoop.snapshot().lastSampleAt, null)
})

await test('screen-loop: observation carries music-state and keeps a bounded gist ring', async () => {
  const music = createMusicState({ now: () => 0 })
  music.set({ title: '某首歌', artist: '某歌手', status: 'playing' })
  const capture = makeCapture({ frame: FRAME })
  const vision = makeVision([
    { ...READING, gist: '第一轮的画面' },
    { ...READING, gist: '第二轮的画面' },
    { ...READING, gist: '第三轮的画面' },
  ])
  const bridge = makeBridge()
  const loop = makeLoop({ capture, vision, bridge, music, config: { screen: { memoryRounds: 2 } } })

  await loop.tick(0)
  assert.equal(bridge.submissions[0].music.title, '某首歌')
  assert.equal(bridge.submissions[0].music.status, 'playing')

  await loop.tick(120_000)
  await loop.tick(240_000)
  const snapshot = loop.snapshot()
  assert.deepEqual(snapshot.recent, ['第二轮的画面', '第三轮的画面'])
  assert.equal(snapshot.music.title, '某首歌')
  assert.equal(snapshot.observations, 3)
})

await test('screen-loop: start/stop are idempotent and stop leaves manual ticks usable', async () => {
  const loop = makeLoop({ random: () => 0 })
  loop.start()
  loop.start()
  await sleep(5)
  loop.stop()
  loop.stop()
  const result = await loop.tick(1_000_000)
  assert.equal(result.ok, true)
})

/* ================================================================== */
/* vision                                                              */

function makeToolCtx({ result = null, schemas = [{ name: 'vision_analyze' }], onExecute = null } = {}) {
  const calls = []
  return {
    calls,
    ctx: {
      tools: {
        schemas: () => schemas,
        async execute(input) {
          calls.push(input)
          if (onExecute) return onExecute(input)
          return result
        },
      },
    },
  }
}

const JPEG_B64 = Buffer.from('fake-jpeg-bytes').toString('base64')

function toolResult(text) {
  return {
    isError: false,
    value: { description: text },
    content: [{ type: 'text', text }],
  }
}

await test('vision: auto picks the registered vision_analyze tool and deletes the temp JPEG', async () => {
  let seenPath = null
  const harness = makeToolCtx({
    onExecute: input => {
      seenPath = input.arguments.path
      assert.equal(existsSync(seenPath), true, 'temp file must exist during the call')
      assert.ok(readFileSync(seenPath).length > 0)
      const head = `[vision] qwen3.7-plus analyzed ${seenPath}\n\n`
      return toolResult(`${head}\`\`\`json\n{"scene":"悲剧","comment":"她哭了，但没出声。","intensity":11,"gist":"女主角在哭"}\n\`\`\``)
    },
  })
  const vision = createVision({ ctx: harness.ctx, config: {} })
  assert.equal(vision.backend(), 'tool')
  assert.equal(vision.available(), true)

  const reading = await vision.analyze({ jpegBase64: JPEG_B64, width: 1280, height: 720 })
  assert.deepEqual(reading, {
    scene: 'sad',
    comment: '她哭了，但没出声。',
    intensity: 10,
    gist: '女主角在哭',
    gistShort: '女主角在哭',
  })
  assert.match(path.basename(seenPath), /^fatfish-vision-[0-9a-f]{16}\.jpg$/)
  assert.equal(existsSync(seenPath), false, 'temp file must be deleted in finally')
  assert.match(harness.calls[0].callId, /^fatfish-vision-\d+$/)
  assert.equal(harness.calls[0].arguments.question.includes('只描述这一帧'), true)
})

await test('vision: H29 English companion gets an English prompt (config beats env)', async () => {
  const harness = makeToolCtx({ result: toolResult('[vision] a/b analyzed /tmp/x.jpg\n\n{"scene":"game","comment":"He just cleared the boss.","intensity":7,"gist":"boss cleared"}') })
  const vision = createVision({ ctx: harness.ctx, config: { language: 'en' } })
  const reading = await vision.analyze({ jpegBase64: JPEG_B64 })
  assert.equal(reading.scene, 'game')
  assert.equal(reading.comment, 'He just cleared the boss.')
  assert.equal(harness.calls[0].arguments.question.includes('Describe only this frame'), true)
  assert.equal(harness.calls[0].arguments.question.includes('只描述这一帧'), false)
})

await test('vision: tool backend tolerates a bare sentence and strips the tool header', async () => {
  const harness = makeToolCtx({
    result: toolResult('[vision] a/b analyzed /tmp/x.jpg\n\n画面里有人在跑步'),
  })
  const vision = createVision({ ctx: harness.ctx })
  const reading = await vision.analyze({ jpegBase64: JPEG_B64 })
  assert.equal(reading.scene, 'unknown')
  assert.equal(reading.comment, '画面里有人在跑步')
  assert.equal(reading.intensity, 5)
})

await test('vision: tool failure, throw, timeout, and junk output all return null', async () => {
  const failed = makeToolCtx({ result: { isError: true, content: [{ type: 'text', text: 'boom' }], error: { message: 'boom' } } })
  assert.equal(await createVision({ ctx: failed.ctx }).analyze({ jpegBase64: JPEG_B64 }), null)

  const thrown = makeToolCtx({ onExecute: () => { throw new Error('nope') } })
  assert.equal(await createVision({ ctx: thrown.ctx }).analyze({ jpegBase64: JPEG_B64 }), null)

  let timed = null
  const timeout = makeToolCtx({ onExecute: input => { timed = input; return new Promise(() => {}) } })
  const vision = createVision({ ctx: timeout.ctx, config: { vision: { timeoutMs: 15 } } })
  const started = Date.now()
  assert.equal(await vision.analyze({ jpegBase64: JPEG_B64 }), null)
  assert.ok(Date.now() - started < 50)
  assert.equal(timed.signal.aborted, true, 'timeout must abort the tool signal')

  const junk = makeToolCtx({ result: toolResult('{"foo":1}') })
  assert.equal(await createVision({ ctx: junk.ctx }).analyze({ jpegBase64: JPEG_B64 }), null)
})

await test('vision: auto prefers tool then command; llm is explicit-only; otherwise off', async () => {
  const toolCtx = makeToolCtx({ result: toolResult('{}') }).ctx
  const both = createVision({ ctx: toolCtx, config: { vision: { command: 'vision.exe {file}' } } })
  assert.equal(both.backend(), 'tool')

  const noTool = { tools: { schemas: () => [], execute: async () => null } }
  const command = createVision({ ctx: noTool, config: { vision: { command: 'vision.exe {file}' } } })
  assert.equal(command.backend(), 'command')

  const llmCtx = {
    tools: { schemas: () => [], execute: async () => null },
    llm: { stream: async function* () {} },
    attachments: { saveImage: async () => ({ id: 'a' }) },
  }
  // CONTRACT §9: `auto` never selects the llm backend (attachments persist).
  const autoLlm = createVision({ ctx: llmCtx })
  assert.equal(autoLlm.backend(), 'off')

  const llm = createVision({ ctx: llmCtx, config: { vision: { backend: 'llm' } } })
  assert.equal(llm.backend(), 'llm')
  assert.equal(llm.available(), true)

  const off = createVision({ ctx: null })
  assert.equal(off.backend(), 'off')
  assert.equal(off.available(), false)
  assert.equal(await off.analyze({ jpegBase64: JPEG_B64 }), null)
})


function makeSpawn(behaviour) {
  const calls = []
  const spawnImpl = (command, options) => {
    calls.push({ command, options })
    const child = new EventEmitter()
    child.stdout = new PassThrough()
    child.stderr = new PassThrough()
    child.kill = () => {
      child.emit('close', -1)
    }
    setTimeout(() => behaviour(child, command), 0)
    return child
  }
  return { calls, spawnImpl }
}

await test('vision: command backend replaces {file}, takes stdout JSON, and deletes the temp JPEG', async () => {
  let seenFile = null
  const fake = makeSpawn((child, command) => {
    const match = /"([^"]+fatfish-vision-[0-9a-f]+\.jpg)"/.exec(command)
    seenFile = match ? match[1] : null
    assert.ok(seenFile && existsSync(seenFile), 'command must receive an existing temp file')
    assert.equal(command.includes('{file}'), false)
    child.stdout.end(JSON.stringify({ scene: 'game', comment: '这一枪漂亮。', intensity: 8, gist: '玩家一枪爆头' }))
    child.emit('close', 0)
  })
  const vision = createVision({
    config: { vision: { backend: 'command', command: 'vision.exe --json {file}', timeoutMs: 500 } },
    spawnImpl: fake.spawnImpl,
  })
  assert.equal(vision.backend(), 'command')
  const reading = await vision.analyze({ jpegBase64: JPEG_B64 })
  assert.equal(reading.scene, 'game')
  assert.equal(reading.comment, '这一枪漂亮。')
  assert.equal(reading.intensity, 8)
  assert.equal(fake.calls.length, 1)
  assert.equal(fake.calls[0].options.shell, true)
  assert.equal(existsSync(seenFile), false)
})

await test('vision: command failure and bare stdout are not turned into a comment', async () => {
  const failing = makeSpawn(child => {
    child.stdout.end('')
    child.emit('close', 2)
  })
  const failed = createVision({
    config: { vision: { backend: 'command', command: 'vision.exe {file}' } },
    spawnImpl: failing.spawnImpl,
  })
  assert.equal(await failed.analyze({ jpegBase64: JPEG_B64 }), null)

  const prose = makeSpawn(child => {
    child.stdout.end('画面里好像有人在笑')
    child.emit('close', 0)
  })
  const bare = createVision({
    config: { vision: { backend: 'command', command: 'vision.exe {file}' } },
    spawnImpl: prose.spawnImpl,
  })
  assert.equal(await bare.analyze({ jpegBase64: JPEG_B64 }), null)
})

await test('vision: parse tolerates fences, prose, and clamps intensity', () => {
  assert.deepEqual(parseVisionReply('废话前言\n```json\n{"scene":"喜剧","comment":"这梗接得妙","intensity":-3,"gist":"两人互怼"}\n```\n后记'), {
    scene: 'comedy',
    comment: '这梗接得妙',
    intensity: 0,
    gist: '两人互怼',
    gistShort: '两人互怼',
  })
  assert.equal(parseVisionReply(''), null)
  assert.equal(parseVisionReply('{"comment":""}'), null)
})

/* ================================================================== */
/* music-state                                                         */

await test('music-state: normalizes a reading and clears on an empty title', () => {
  let clock = 100
  const music = createMusicState({ now: () => clock })
  const stored = music.set({
    title: '  某首歌 ',
    artist: ' 某歌手 ',
    album: ' 专辑 ',
    status: 'PLAYING',
    position: 12.5,
    duration: 200,
    at: 99,
  })
  assert.equal(stored.title, '某首歌')
  assert.equal(stored.artist, '某歌手')
  assert.equal(stored.status, 'playing')
  assert.equal(stored.position, 12.5)
  assert.equal(stored.duration, 200)
  assert.equal(stored.at, 99)

  const copy = music.get()
  copy.title = '改不动'
  assert.equal(music.get().title, '某首歌')

  clock = 200
  assert.equal(music.set({ title: '   ' }), null)
  assert.equal(music.get(), null)
  assert.equal(music.snapshot().music, null)
  assert.equal(music.snapshot().sets, 2)
})

await test('music-state: clear is idempotent and snapshot keeps counters', () => {
  const music = createMusicState({ now: () => 7 })
  music.set({ title: 'x', status: 'weird' })
  assert.equal(music.get().status, 'unknown')
  music.clear()
  music.clear()
  const snapshot = music.snapshot()
  assert.equal(snapshot.music, null)
  assert.equal(snapshot.clears, 2)
  assert.equal(snapshot.updatedAt, 7)
})

/* ------------------------------------------------------------------ */

if (failures.length) {
  console.error(`\ncompanion screen tests FAILED: ${failures.length} failure(s), ${passed} passed`)
  for (const failure of failures) console.error(` - ${failure}`)
  process.exit(1)
}
console.log(`\ncompanion screen tests passed (${passed} checks)`)
