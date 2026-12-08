/**
 * N5 · screen module unit tests.
 *
 * Run: node plugin/test/screen.test.mjs
 * Covers SRT tolerances, ±2s alignment, zero-spoiler gate, pause/rewind mute,
 * frame diff, keyframe policy, pipeline pause silence, OCR degradation, and
 * the capture module's no-persistence/no-DOM behaviour.
 */

import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'

import {
  parseSrt,
  parseTimestamp,
  alignSrt,
  spoilerGate,
  isSpoilerSafe,
  createSpoilerGate,
} from '../screen/srt.js'
import { assertNoSpoilers, SPOILER_POLICY } from '../screen/spoiler.js'
import {
  FRAME_W,
  FRAME_H,
  downscaleGray,
  scoreFrame,
  sceneChange,
  pickKeyframes,
  createScreenPipeline,
  createScreenState,
} from '../screen/pipeline.js'
import { createScreenCapture } from '../screen/capture.js'
import { createRemoteOcr } from '../screen/ocr-client.js'
import {
  decodeImagePayload,
  createScreenOcr,
  handleScreenOcrRequest,
  sniffImage,
} from '../screen/ocr.js'

let checks = 0
const ok = () => { checks += 1 }

/* ---------------------------------------------------------------- */
/* 1. SRT parsing tolerances                                         */
/* ---------------------------------------------------------------- */

const srtFixture = '\uFEFF1\r\n00:00:01,000 --> 00:00:03,500\r\n你好\r\n世界\r\n\r\n' +
  '00:00:04.250 --> 00:00:06.000\r\n<i>第二句</i>\r\n\r\n' +
  'this block has no timestamp and must be ignored\r\n\r\n' +
  '3\r\n00:00:59,999-->00:01:02,001\r\n<font color="#fff">第三句</font>\r\n\r\n' +
  '4\r\n00:00:10,000 --> 00:00:09,000\r\n倒序时间要容错\r\n\r\n' +
  '5\r\n00:00:20,000 --> 00:00:21,000\r\n   \r\n'
const cues = parseSrt(srtFixture)
assert.equal(cues.length, 4, `4 valid cues, got ${cues.length}`)
assert.equal(cues[0].text, '你好\n世界')
assert.equal(cues[0].startMs, 1000)
assert.equal(cues[0].endMs, 3500)
assert.equal(cues[1].text, '第二句')
assert.equal(cues[1].startMs, 4250)
assert.equal(cues[1].endMs, 6000)
const third = cues.find(cue => cue.text === '第三句')
assert.equal(third.startMs, 59999)
assert.equal(third.endMs, 62001)
const reversed = cues.find(cue => cue.text === '倒序时间要容错')
assert.equal(reversed.startMs, 9000, 'reversed timestamps are swapped')
assert.equal(reversed.endMs, 10000)
assert.deepEqual(cues.map(cue => cue.startMs), [1000, 4250, 9000, 59999], 'cues are sorted')
assert.ok(cues.every(cue => cue.startMs <= cue.endMs))
assert.equal(parseTimestamp('01:02:03,004'), 3723004)
assert.equal(parseTimestamp('1:2:3.4'), 3723400)
assert.equal(parseTimestamp('00:00:01'), 1000)
assert.equal(parseTimestamp('not a time'), null)
assert.deepEqual(parseSrt(''), [])
assert.deepEqual(parseSrt(null), [])
ok()

/* ---------------------------------------------------------------- */
/* 2. alignment ±2s                                                  */
/* ---------------------------------------------------------------- */

const timeline = [
  { id: 1, startMs: 0, endMs: 3000, text: '第一句' },
  { id: 2, startMs: 3000, endMs: 6000, text: '第二句' },
  { id: 3, startMs: 9000, endMs: 12000, text: '第三句' },
]
{
  const inside = alignSrt(timeline, 1500)
  assert.equal(inside.current.text, '第一句')
  assert.equal(inside.next.text, '第二句')
  assert.equal(inside.at.offsetMs, 1500)
  assert.equal(inside.at.inCue, true)
  assert.equal(inside.at.cueIndex, 0)
}
{
  const boundary = alignSrt(timeline, 3000)
  assert.equal(boundary.current.text, '第二句', 'start boundary belongs to the new cue')
  assert.equal(boundary.at.offsetMs, 0)
}
{
  const justEnded = alignSrt(timeline, 7000)
  assert.equal(justEnded.current.text, '第二句', 'short gap keeps the cue that just ended')
  assert.equal(justEnded.at.inCue, false)
  assert.equal(justEnded.next.text, '第三句')
}
{
  const longGap = alignSrt(timeline, 8500)
  assert.equal(longGap.current, null, 'gap beyond leadMs has no current cue')
  assert.equal(longGap.next.text, '第三句')
}
{
  const afterEnd = alignSrt(timeline, 12000 + 2000)
  assert.equal(afterEnd.current.text, '第三句', '±2s after the cue ends it is still current')
  assert.equal(alignSrt(timeline, 12001 + 2001).current, null)
}
for (const cue of timeline) {
  for (const offset of [0, 500, 1999, 2000]) {
    const atStart = alignSrt(timeline, cue.startMs + offset)
    assert.equal(atStart.current?.id, cue.id, `cue ${cue.id} aligns +${offset}ms after start`)
    const atEnd = alignSrt(timeline, cue.endMs - 1 - Math.min(offset, cue.endMs - cue.startMs - 2))
    assert.equal(atEnd.current?.id, cue.id, `cue ${cue.id} aligns near its end`)
  }
}
assert.equal(alignSrt(timeline, 1500, { leadMs: 0 }).current.text, '第一句')
assert.equal(alignSrt(timeline, 7000, { leadMs: 0 }).current, null, 'leadMs option is honoured')
assert.equal(alignSrt([], 1000).current, null)
ok()

/* ---------------------------------------------------------------- */
/* 3. spoiler gate: zero future cues, pause and rewind mute          */
/* ---------------------------------------------------------------- */

for (let now = 0; now <= 14000; now += 50) {
  const visible = spoilerGate(timeline, now)
  for (const cue of visible) assert.ok(cue.startMs <= now, `no future cue at ${now}ms (got ${cue.startMs})`)
  assert.equal(isSpoilerSafe(visible, now, { leadMs: 0 }), true)
  assertNoSpoilers(timeline, now)
  const withLead = spoilerGate(timeline, now, { leadMs: 2000 })
  for (const cue of withLead) assert.ok(cue.startMs <= now + 2000, `leadMs 2000 respected at ${now}ms`)
}
assert.equal(SPOILER_POLICY.futureTimelineVisible, false)
assert.equal(spoilerGate(timeline, 0).length, 1)
assert.equal(spoilerGate(timeline, 2999).length, 1)
assert.deepEqual(spoilerGate(timeline, 3000).map(cue => cue.text), ['第一句', '第二句'], 'boundary keeps both, newer last')
assert.equal(spoilerGate(timeline, 13000).length, 0, 'ended cues are not shown with tailMs 0')

const gate = createSpoilerGate({ leadMs: 0 })
assert.deepEqual(gate.snapshot().mode, 'idle')
assert.deepEqual(gate.visible(timeline), [], 'idle is muted')
gate.tick({ nowMs: 1500 })
assert.equal(gate.snapshot().mode, 'playing')
assert.equal(gate.snapshot().muted, false)
assert.equal(gate.visible(timeline)[0].text, '第一句')
gate.tick({ nowMs: 1500, playing: false })
assert.equal(gate.snapshot().mode, 'paused')
assert.deepEqual(gate.visible(timeline), [], 'paused is silent')
assert.equal(gate.align(timeline).current, null)
gate.tick({ nowMs: 1500, playing: true })
assert.equal(gate.visible(timeline).length, 1, 'resume restores the same cue')
gate.tick({ nowMs: 6000 })
gate.tick({ nowMs: 1000 })
assert.equal(gate.snapshot().mode, 'reviewing')
assert.deepEqual(gate.visible(timeline), [], 'rewind is muted')
gate.tick({ nowMs: 3000 })
assert.equal(gate.snapshot().mode, 'reviewing', 'still rewatching')
assert.deepEqual(gate.visible(timeline), [])
gate.tick({ nowMs: 6000 })
assert.equal(gate.snapshot().mode, 'playing', 'caught up to where playback left off')
assert.equal(gate.snapshot().muted, false)
gate.tick({ nowMs: 9000, ended: true })
assert.equal(gate.snapshot().mode, 'ended')
assert.deepEqual(gate.visible(timeline), [], 'ended is silent')
gate.reset({ nowMs: 0 })
assert.equal(gate.snapshot().mode, 'idle')
assert.equal(gate.snapshot().muted, true)
ok()

/* ---------------------------------------------------------------- */
/* 4. frame diff + keyframe policy                                   */
/* ---------------------------------------------------------------- */

const grayA = new Uint8Array(FRAME_W * FRAME_H).fill(100)
const grayB = new Uint8Array(FRAME_W * FRAME_H).fill(200)
const grayBlack = new Uint8Array(FRAME_W * FRAME_H)
const grayWhite = new Uint8Array(FRAME_W * FRAME_H).fill(255)
assert.equal(scoreFrame(grayA, grayA), 0)
assert.equal(scoreFrame(grayBlack, grayWhite), 1)
assert.ok(Math.abs(scoreFrame(grayA, grayB) - 100 / 255) < 1e-9)
assert.equal(scoreFrame(null, grayA), 0)
assert.equal(scoreFrame(grayA, new Uint8Array(4)), 0, 'size mismatch is not comparable -> 0')
assert.equal(sceneChange(0.11), false)
assert.equal(sceneChange(0.12), true)
assert.equal(sceneChange(0.5, { threshold: 0.6 }), false)

const twoByTwo = new Uint8ClampedArray([
  0, 0, 0, 255, 255, 255, 255, 255,
  255, 255, 255, 255, 0, 0, 0, 255,
])
const small = downscaleGray(twoByTwo, 2, 2, { width: 1, height: 1 })
assert.equal(small.length, 1)
assert.ok(small[0] >= 126 && small[0] <= 129, `2x2 average gray, got ${small[0]}`)
const big = downscaleGray(new Uint8ClampedArray(FRAME_W * FRAME_H * 4).fill(128), FRAME_W, FRAME_H)
assert.equal(big.length, FRAME_W * FRAME_H)
assert.equal(downscaleGray(null, 10, 10, { width: 4, height: 3 }).length, 12)

const picked = pickKeyframes([
  { at: 0, score: 0 },
  { at: 1000, score: 0.01 },
  { at: 6000, score: 0.01 },
  { at: 7000, score: 0.5 },
  { at: 8000, score: 0.01 },
  { at: 13000, score: 0.01 },
], { everyMs: 5000, sceneThreshold: 0.12 })
assert.deepEqual(picked.map(frame => [frame.at, frame.keyReason]), [
  [0, 'start'], [6000, 'interval'], [7000, 'scene'], [13000, 'interval'],
])
const capped = pickKeyframes(
  Array.from({ length: 10 }, (_, i) => ({ at: i * 6000, score: 0.01 })),
  { everyMs: 5000, max: 3 },
)
assert.equal(capped.length, 3)
assert.deepEqual(capped.map(frame => frame.at), [42000, 48000, 54000], 'max keeps the newest keyframes')
ok()

/* ---------------------------------------------------------------- */
/* 5. pipeline: frames -> keyframes -> OCR, pause silence           */
/* ---------------------------------------------------------------- */

function fakeCapture() {
  let frameHandler = null
  let stateHandler = null
  const capture = {
    paused: false,
    started: 0,
    snapshot() {
      return { status: capture.paused ? 'paused' : 'live', paused: capture.paused, frames: 0, displaySurface: 'monitor', sourceName: 'fake' }
    },
    setFrameHandler(fn) { frameHandler = fn; return capture },
    setStateHandler(fn) { stateHandler = fn; return capture },
    start() { capture.started += 1; capture.paused = false; stateHandler?.(capture.snapshot()); return capture.snapshot() },
    pause() { capture.paused = true; stateHandler?.(capture.snapshot()) },
    resume() { capture.paused = false; stateHandler?.(capture.snapshot()) },
    stop() { capture.paused = true },
    emit(frame) { return frameHandler?.(frame) },
  }
  return capture
}

const ocrCalls = []
let ocrMode = 'ok'
async function fakeOcr(input) {
  ocrCalls.push(input)
  if (ocrMode === 'fail') return { ok: false, reason: 'no-engine' }
  if (ocrMode === 'hang') return new Promise(() => {})
  return { ok: true, text: '台词', confidence: 88, ms: 12 }
}

const capture = fakeCapture()
const state = createScreenState()
const keyframes = []
const pipeline = createScreenPipeline({
  capture,
  ocr: fakeOcr,
  state,
  now: () => 100000,
  keyframeEveryMs: 5000,
  sceneThreshold: 0.12,
  ocrTimeoutMs: 50,
  onKeyframe: frame => keyframes.push(frame),
})
await pipeline.start()
assert.equal(state.mode, 'live')
const frame = (at, fill) => ({ at, wallAt: at, gray: new Uint8Array(FRAME_W * FRAME_H).fill(fill), image: 'data:image/jpeg;base64,AAAA' })

assert.ok(pipeline.ingest(frame(1000, 100)).keyframe)
await pipeline.flush()
assert.equal(keyframes.length, 1)
assert.equal(keyframes[0].reason, 'start')
assert.equal(ocrCalls.length, 1)
assert.equal(state.subtitle.text, '台词')
assert.equal(state.subtitle.ok, true)
assert.equal(state.ocr.ok, 1)
assert.equal(state.frames, 1)

assert.equal(pipeline.ingest(frame(2000, 100)).keyframe, null, 'static frame is not a keyframe')
assert.equal(ocrCalls.length, 1)
assert.ok(pipeline.ingest(frame(3000, 200)).keyframe, 'big change is a scene keyframe')
await pipeline.flush()
assert.equal(ocrCalls.length, 2)
assert.equal(state.lastKeyframeAt, 3000)

const framesWhilePaused = state.frames
pipeline.pause()
assert.equal(state.mode, 'paused')
assert.equal(capture.paused, true)
assert.equal(state.paused, true)
assert.equal(pipeline.ingest(frame(4000, 255)), null, 'paused pipeline ignores frames')
assert.equal(state.frames, framesWhilePaused, 'paused pipeline does not count frames')
assert.equal(ocrCalls.length, 2, 'paused pipeline does not OCR')
assert.equal(pipeline.snapshot().ocr.pending, 0)

pipeline.resume()
assert.equal(state.mode, 'live')
assert.equal(capture.paused, false)
assert.ok(pipeline.ingest(frame(7000, 255)).keyframe)
await pipeline.flush()
assert.equal(ocrCalls.length, 3, 'resume starts OCR again')
assert.equal(pipeline.snapshot().ocr.pending, 0)

ocrMode = 'fail'
assert.ok(pipeline.ingest(frame(18000, 0)).keyframe)
await pipeline.flush()
assert.equal(state.subtitle.ok, false)
assert.equal(state.subtitle.reason, 'no-engine')
assert.equal(state.ocr.failures, 1)
assert.equal(state.mode, 'live', 'OCR failure never stops the pipeline')

ocrMode = 'ok'
assert.ok(pipeline.ingest(frame(19000, 255)).keyframe)
await pipeline.flush()
assert.equal(state.subtitle.ok, true)
assert.equal(state.subtitle.text, '台词')

ocrMode = 'hang'
assert.ok(pipeline.ingest(frame(26000, 0)).keyframe)
await pipeline.flush()
assert.equal(state.subtitle.ok, false)
assert.equal(state.subtitle.reason, 'timeout', 'timeout degrades to ok:false')
assert.equal(state.mode, 'live')
assert.equal(state.ocr.inFlight, false)
ocrMode = 'ok'

pipeline.setAlignment({ current: null, next: { startMs: 99999 }, at: { cueIndex: -1 } })
assert.equal(pipeline.snapshot().alignment.at.cueIndex, -1)
const snap = pipeline.snapshot()
for (const field of ['mode', 'frames', 'lastFrameAt', 'paused', 'avgChange', 'ocr', 'keyframes', 'ring']) {
  assert.ok(Object.hasOwn(snap, field), `snapshot has ${field}`)
}
assert.equal(snap.ring.capacity, 180)
assert.equal(snap.ring.frameSize.width, FRAME_W)
assert.ok(snap.avgChange >= 0 && snap.avgChange <= 1)
pipeline.stop()
assert.equal(state.mode, 'stopped')
assert.equal(pipeline.ingest(frame(27000, 100)), null)
ok()

/* ---------------------------------------------------------------- */
/* 6. capture without a DOM degrades, never throws                  */
/* ---------------------------------------------------------------- */

{
  const captureNode = createScreenCapture({})
  const result = await captureNode.start()
  assert.equal(result.status, 'error')
  assert.equal(result.reason, 'unsupported')
  assert.equal(captureNode.snapshot().paused, true)
  assert.equal(captureNode.snapshot().frames, 0)
  assert.equal(captureNode.grabImage(), null)
  assert.equal(captureNode.sampleNow(), null)
  const stopped = captureNode.stop()
  assert.equal(stopped.status, 'stopped')
  const captureSource = await readFile(new URL('../screen/capture.js', import.meta.url), 'utf8')
  for (const banned of ['localStorage', 'indexedDB', 'writeFile', 'showSaveFilePicker', 'node:fs']) {
    assert.equal(captureSource.includes(banned), false, `capture must not use ${banned}`)
  }
  assert.ok(captureSource.includes('getDisplayMedia'), 'capture uses getDisplayMedia')
  assert.ok(captureSource.includes('frameRate: REQUESTED_FRAME_RATE'))
}
ok()

/* ---------------------------------------------------------------- */
/* 7. OCR degradation + host request contract                       */
/* ---------------------------------------------------------------- */

{
  const missing = createScreenOcr({ roots: ['/nonexistent/n5-tesseract-root'] })
  const bad = await missing.recognize(Buffer.from('not-an-image'))
  assert.equal(bad.ok, false)
  assert.equal(bad.reason, 'bad-image', 'garbage never reaches tesseract')
  assert.equal(missing.snapshot().failures, 1)
  const tiny = await missing.recognize(Buffer.from([0x89, 0x50, 0x4e, 0x47]))
  assert.equal(tiny.ok, false)
  assert.equal(tiny.reason, 'bad-image')
  // A real 1x1 PNG passes image sniffing, then fails on the missing engine
  // (not on the image path), which is the intended graceful degradation.
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl2nGQAAAAASUVORK5CYII=', 'base64')
  assert.equal(sniffImage(png), 'image/png')
  const noEngine = await missing.recognize(png)
  assert.equal(noEngine.ok, false)
  assert.match(noEngine.reason, /tesseract\.js not found/, 'valid image reaches engine resolution')
}
{
  const decoded = decodeImagePayload('data:image/jpeg;base64,AAAA')
  assert.equal(decoded.ok, false, '3-byte fake JPEG is rejected before tesseract')
  assert.equal(decoded.reason, 'bad-image')
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl2nGQAAAAASUVORK5CYII=', 'base64')
  assert.equal(sniffImage(png), 'image/png')
  const validPng = decodeImagePayload(png)
  assert.equal(validPng.ok, true)
  assert.equal(validPng.mime, 'image/png')
  assert.equal(decodeImagePayload('nonsense!!').ok, false)
  assert.equal(decodeImagePayload('data:image/png;base64,AAAA', { maxBytes: 1 }).reason, 'image-too-large')
  assert.equal(decodeImagePayload(null).reason, 'missing-image')
}
{
  const fake = {
    async recognize() { return { ok: true, text: '你好', confidence: 90, ms: 5 } },
  }
  const request = new Request('https://example.test/api/live2d-fatfish?op=screen-ocr', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ image: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl2nGQAAAAASUVORK5CYII=' }),
  })
  const response = await handleScreenOcrRequest(request, { ocr: fake })
  const body = await response.json()
  assert.equal(response.status, 200)
  assert.equal(body.ok, true)
  assert.equal(body.text, '你好')
  assert.ok(body.bytes > 50, 'valid PNG bytes reach the OCR engine')

  const badImageRequest = new Request('https://example.test/', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ image: 'data:image/png;base64,AAAA' }),
  })
  const badImage = await handleScreenOcrRequest(badImageRequest, { ocr: fake })
  assert.equal(badImage.status, 400)
  assert.equal((await badImage.json()).reason, 'bad-image')

  const badJson = await handleScreenOcrRequest(new Request('https://example.test/', { method: 'POST', body: '{' }), { ocr: fake })
  assert.equal(badJson.status, 400)
  assert.equal((await badJson.json()).reason, 'invalid-json')

  const noImage = await handleScreenOcrRequest(new Request('https://example.test/', { method: 'POST', body: '{}' }), { ocr: fake })
  assert.equal(noImage.status, 400)
  assert.equal((await noImage.json()).reason, 'missing-image')

  const noEngine = await handleScreenOcrRequest(new Request('https://example.test/', { method: 'POST', body: '{}' }), {})
  assert.equal(noEngine.status, 503)
  assert.equal((await noEngine.json()).reason, 'ocr-unavailable')
}
{
  const okFetch = async () => ({ ok: true, status: 200, async json() { return { ok: true, text: '字幕', confidence: 80, ms: 10 } } })
  const remote = createRemoteOcr({ fetchImpl: okFetch })
  const result = await remote.recognize({ image: 'data:image/jpeg;base64,AAAA' })
  assert.equal(result.ok, true)
  assert.equal(result.text, '字幕')
  const bad = await createRemoteOcr({ fetchImpl: async () => { throw new Error('down') } }).recognize({ image: 'data:image/jpeg;base64,AAAA' })
  assert.equal(bad.ok, false)
  assert.equal(bad.reason, 'network')
  const http = await createRemoteOcr({ fetchImpl: async () => ({ ok: false, status: 503, async json() { return { reason: 'ocr-unavailable' } } }) }).recognize({ image: 'data:image/jpeg;base64,AAAA' })
  assert.equal(http.ok, false)
  assert.equal(http.reason, 'ocr-unavailable')
  const badImage = await createRemoteOcr({ fetchImpl: okFetch }).recognize({ image: 'not-a-data-url' })
  assert.equal(badImage.reason, 'bad-image')
}
ok()

console.log(`screen.test.mjs PASS · ${checks} sections`)
