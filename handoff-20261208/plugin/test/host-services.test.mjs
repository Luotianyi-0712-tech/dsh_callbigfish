/**
 * N4.2/N5/N6 host-service route tests.
 *
 * No network, no Chrome: memory store on a temp dir, a tiny WAV + manifest for
 * the voice asset provider, and a fake OCR engine to prove the route contract
 * without downloading tesseract language data.
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { createMemoryStore } from '../memory/store.js'
import { createMemoryTool } from '../memory-tool.js'
import { createVoiceService } from '../voice/service.js'
import { createModelRoute } from '../routes.js'

const ROOT = '/api/live2d-fatfish'
let passed = 0
const failures = []
async function check(name, fn) {
  try {
    await fn()
    passed++
  } catch (error) {
    failures.push(`${name}: ${error?.message || error}`)
  }
}

function tmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

function tinyWav(ms = 120, sampleRate = 24000) {
  const samples = Math.round((sampleRate * ms) / 1000)
  const data = Buffer.alloc(samples * 2)
  for (let i = 0; i < samples; i++) data.writeInt16LE(Math.round(Math.sin((i / sampleRate) * 2 * Math.PI * 220) * 6000), i * 2)
  const header = Buffer.alloc(44)
  header.write('RIFF', 0)
  header.writeUInt32LE(36 + data.length, 4)
  header.write('WAVEfmt ', 8)
  header.writeUInt32LE(16, 16)
  header.writeUInt16LE(1, 20)
  header.writeUInt16LE(1, 22)
  header.writeUInt32LE(sampleRate, 24)
  header.writeUInt32LE(sampleRate * 2, 28)
  header.writeUInt16LE(2, 32)
  header.writeUInt16LE(16, 34)
  header.write('data', 36)
  header.writeUInt32LE(data.length, 40)
  return Buffer.concat([header, data])
}

const dir = tmpDir('fatfish-host-services-')
const voiceDir = path.join(dir, 'voice')
fs.mkdirSync(voiceDir, { recursive: true })
const wav = tinyWav()
fs.writeFileSync(path.join(voiceDir, 'test-clip.wav'), wav)
const sha256 = crypto.createHash('sha256').update(wav).digest('hex')
fs.writeFileSync(path.join(voiceDir, 'manifest.json'), JSON.stringify({
  schemaVersion: 1,
  runId: 'test',
  provider: 'sapi',
  format: { container: 'wav', codec: 'pcm_s16le', sampleRate: 24000, bitsPerSample: 16, channels: 1 },
  clips: [{
    id: 'test-clip',
    emotion: 'morning',
    file: 'test-clip.wav',
    sha256,
    bytes: wav.length,
    durationMs: 120,
    text: '测试语音',
    atSec: 0,
    sentences: [{ text: '测试语音', startMs: 0, endMs: 120, atSec: 0, endSec: 0.12 }],
  }],
}))

const memory = createMemoryStore({ dir: path.join(dir, 'memory'), autoFlush: true })
const voice = createVoiceService({ dir: voiceDir })
const fakeOcr = { recognize: async () => ({ ok: true, text: '主人晚上好', confidence: 91, ms: 3, lang: 'chi_sim' }) }
const route = createModelRoute({}, { memory, voice, screenOcr: fakeOcr })

await check('GET settings reports all services', async () => {
  const res = await route.handle(new Request(`http://x${ROOT}?op=settings`))
  assert.equal(res.status, 200)
  const body = await res.json()
  assert.equal(body.memory.enabled, true)
  assert.equal(body.voice.available, true)
  assert.equal(body.screen.ocr, true)
})

await check('POST memory remember refuses missing evidence', async () => {
  const res = await route.handle(new Request(`http://x${ROOT}?op=memory`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'remember', layer: 'longTerm', kind: 'preference', text: '主人最喜欢白米饭' }),
  }))
  const body = await res.json()
  assert.equal(body.ok, false)
  assert.equal(body.reason, 'no-evidence')
})

await check('POST memory remember + recall round trip', async () => {
  const at = Date.now()
  const res = await route.handle(new Request(`http://x${ROOT}?op=memory`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      action: 'remember',
      layer: 'longTerm',
      kind: 'preference',
      text: '主人最喜欢白米饭',
      evidence: [{ source: 'user-said', at, detail: '我最喜欢白米饭了' }],
      confidence: 0.9,
      valence: 0.6,
      arousal: 0.4,
    }),
  }))
  const body = await res.json()
  assert.equal(body.ok, true, JSON.stringify(body))
  assert.equal(body.entry.layer, 'longTerm')
  const recall = await route.handle(new Request(`http://x${ROOT}?op=memory`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'recall', query: '白米饭', layer: 'longTerm' }),
  }))
  const recalled = await recall.json()
  assert.equal(recalled.ok, true)
  assert.ok(recalled.count >= 1)
  assert.ok(recalled.entries.some(e => e.text.includes('白米饭')))
  const brief = await route.handle(new Request(`http://x${ROOT}?op=memory-brief`))
  const briefBody = await brief.json()
  assert.equal(briefBody.ok, true)
  assert.ok(briefBody.text.includes('白米饭'))
})

await check('GET memory snapshot has counts + mood', async () => {
  const res = await route.handle(new Request(`http://x${ROOT}?op=memory`))
  const body = await res.json()
  assert.equal(body.ok, true)
  assert.ok(body.snapshot.counts.longTerm >= 1)
  assert.ok(body.snapshot.mood && typeof body.snapshot.mood.label === 'string')
})

await check('memory settings disable hides recall', async () => {
  const off = await route.handle(new Request(`http://x${ROOT}?op=memory`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'settings', settings: { enabled: false } }),
  }))
  const body = await off.json()
  assert.equal(body.ok, true)
  assert.equal(body.settings.enabled, false)
  const recall = await route.handle(new Request(`http://x${ROOT}?op=memory`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'recall', query: '白米饭' }),
  }))
  const recalled = await recall.json()
  assert.equal(recalled.count, 0)
  await route.handle(new Request(`http://x${ROOT}?op=memory`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'settings', settings: { enabled: true } }),
  }))
})

await check('memory cursor round trip', async () => {
  const at = Date.now()
  const res = await route.handle(new Request(`http://x${ROOT}?op=memory`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'cursor', key: 'movie:test', positionMs: 125000, label: '鲸鱼食堂', evidence: [{ source: 'screen-observation', at }] }),
  }))
  const body = await res.json()
  assert.equal(body.ok, true)
  assert.equal(body.cursor.positionMs, 125000)
  const moved = await route.handle(new Request(`http://x${ROOT}?op=memory`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'cursor', key: 'movie:test', positionMs: 130000 }),
  }))
  const movedBody = await moved.json()
  assert.equal(movedBody.cursor.positionMs, 130000)
})

await check('memory store survives restart and keeps cursor', async () => {
  memory.flush()
  const again = createMemoryStore({ dir: path.join(dir, 'memory') })
  again.load()
  assert.equal(again.lastLoadError, null)
  const snapshot = again.snapshot()
  assert.ok(snapshot.counts.longTerm >= 1)
  assert.equal(snapshot.cursors['movie:test'].positionMs, 130000)
})

await check('memory tool requires evidence and stores user-said', async () => {
  const store = createMemoryStore({ dir: path.join(dir, 'memory-tool') })
  const { tool } = createMemoryTool({ store })
  const noEvidence = await tool.execute({ action: 'remember', text: '主人怕黑', kind: 'fact', layer: 'longTerm' }, {})
  assert.equal(noEvidence.ok, false)
  assert.equal(noEvidence.reason, 'evidence-required')
  const ok = await tool.execute({
    action: 'remember', text: '主人怕黑', kind: 'fact', layer: 'longTerm', evidence: '我有点怕黑',
  }, { agent: { id: 'session-test' } })
  assert.equal(ok.ok, true)
  const recall = await tool.execute({ action: 'recall', query: '怕黑' }, {})
  assert.equal(recall.ok, true)
  assert.ok(recall.entries.some(entry => entry.text === '主人怕黑'))
})

await check('GET voice-manifest is sanitized and serves the clip', async () => {
  const manifest = await route.handle(new Request(`http://x${ROOT}?op=voice-manifest`))
  const body = await manifest.json()
  assert.equal(body.ok, true)
  assert.equal(body.clips.length, 1)
  assert.equal(body.clips[0].id, 'test-clip')
  assert.ok(!JSON.stringify(body).includes(voiceDir), 'must not leak absolute paths')
  const clip = await route.handle(new Request(`http://x${ROOT}?op=voice&id=test-clip`))
  assert.equal(clip.status, 200)
  assert.equal(clip.headers.get('content-type'), 'audio/wav')
  const bytes = Buffer.from(await clip.arrayBuffer())
  assert.equal(bytes.length, wav.length)
})

await check('GET voice rejects unknown / traversal ids', async () => {
  const missing = await route.handle(new Request(`http://x${ROOT}?op=voice&id=${encodeURIComponent('../manifest.json')}`))
  assert.equal(missing.status, 404)
  const unknown = await route.handle(new Request(`http://x${ROOT}?op=voice&id=nope`))
  assert.equal(unknown.status, 404)
})

await check('POST voice synthesizes asset or reports not_found without crashing', async () => {
  const res = await route.handle(new Request(`http://x${ROOT}?op=voice`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: '测试语音', id: 'test-clip' }),
  }))
  assert.equal(res.status, 200)
  const body = await res.json()
  // The asset provider only matches by text; the clip text is 测试语音.
  assert.equal(body.ok, true)
  assert.ok(body.audioUrl === `${ROOT}?op=voice&id=test-clip` || body.audioUrl === `${ROOT}?op=voice&name=test-clip.wav`, body.audioUrl)
  const served = await route.handle(new Request(`http://x${body.audioUrl.replace(/^\/api\/live2d-fatfish/, ROOT)}`))
  assert.equal(served.status, 200)
  assert.equal(Buffer.from(await served.arrayBuffer()).length, wav.length)
})

await check('POST screen-ocr returns OCR text through the route', async () => {
  const res = await route.handle(new Request(`http://x${ROOT}?op=screen-ocr`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ image: `data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==`, mime: 'image/png' }),
  }))
  assert.equal(res.status, 200)
  const body = await res.json()
  assert.equal(body.ok, true)
  assert.equal(body.text, '主人晚上好')
})

await check('screen-ocr without an engine answers 503 JSON', async () => {
  const bare = createModelRoute({}, {})
  const res = await bare.handle(new Request(`http://x${ROOT}?op=screen-ocr`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ image: 'x' }),
  }))
  assert.equal(res.status, 503)
  const body = await res.json()
  assert.equal(body.ok, false)
})

await check('model route still answers 503 when modelDir is absent', async () => {
  const res = await route.handle(new Request(`http://x${ROOT}?op=info`))
  assert.equal(res.status, 503)
})

fs.rmSync(dir, { recursive: true, force: true })

if (failures.length) {
  console.error(`host service tests FAILED: ${failures.length}`)
  for (const failure of failures) console.error(' -', failure)
  process.exit(1)
}
console.log(`host service tests passed (${passed} groups)`)
