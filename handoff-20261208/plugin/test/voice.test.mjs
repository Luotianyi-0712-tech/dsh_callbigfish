/**
 * N4.2 voice tests — run with `node plugin/test/voice.test.mjs`.
 *
 * Covers the parts of the voice pipeline that can be wrong without anyone
 * noticing: WAV facts, clause atSec placement, the 40 ms RMS window and its
 * floor/ceiling mapping, sentence lookup, and every documented failure path of
 * the player and the provider chain.
 */

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { parseWav, readSamples, wavFormatSummary } from '../voice/wav.js'
import { alignSentences, clauseBoundaries, detectSilences, splitClauses, validateClip } from '../voice/timeline.js'
import {
  levelFromFloat32Window,
  nextPowerOfTwo,
  rmsOfFloat32,
  rmsOfInt16,
  rmsToLevel,
  rmsWindows,
  sentenceIndexAt,
  smoothLevel,
  windowSamples,
} from '../voice/level.js'
import { classifyHttpStatus, classifyMediaError, createVoicePlayer } from '../voice/player.js'
import { buildSsml, classifyStatus, contentTypeFor, createVoiceService, providerOrder } from '../voice/service.js'
import {
  DEFAULT_VOICE_MODE,
  VOICE_MODES,
  VOICE_STORAGE_KEY,
  describeMode,
  describeModes,
  nextMode,
  normalizeMode,
  readVoiceMode,
  resolveMode,
  serializeVoiceMode,
  writeVoiceMode,
} from '../src/voice-mode.js'
import {
  VoicePanel,
  audioUrlFor,
  clipsFromManifest,
  formatDuration,
  voiceErrorCode,
} from '../src/voice-panel.js'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const PLUGIN_DIR = path.resolve(HERE, '..')
// `plugin/` usually sits inside the repo root next to `lab/`; a nested git
// worktree (`plugin/.worktrees/<name>`) does not. Walk up to the checkout that
// owns this plugin so the lab fixtures and source checks work in both layouts.
function findRepoRoot(start) {
  let dir = start
  for (let depth = 0; depth < 8; depth += 1) {
    if (existsSync(path.join(dir, 'plugin', 'voice', 'service.js'))) return dir
    const parent = path.dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  return path.dirname(PLUGIN_DIR)
}
const PROJECT = findRepoRoot(PLUGIN_DIR)
const VOICE_DIR = path.join(PROJECT, 'lab', 'voice')

let checks = 0
const ok = label => { checks += 1; void label }

/* ---------------------------------------------------------------- */
/* helpers: synthetic audio, no fixtures needed                      */
/* ---------------------------------------------------------------- */

function tone(sampleRate, ms, { freq = 220, amp = 0.4 } = {}) {
  const count = Math.round((sampleRate * ms) / 1000)
  const out = new Float32Array(count)
  for (let i = 0; i < count; i++) out[i] = Math.sin((2 * Math.PI * freq * i) / sampleRate) * amp
  return out
}

function quiet(sampleRate, ms) {
  return new Float32Array(Math.round((sampleRate * ms) / 1000))
}

function concatFloat(...parts) {
  const total = parts.reduce((sum, part) => sum + part.length, 0)
  const out = new Float32Array(total)
  let at = 0
  for (const part of parts) {
    out.set(part, at)
    at += part.length
  }
  return out
}

function toInt16(samples) {
  const out = new Int16Array(samples.length)
  for (let i = 0; i < samples.length; i++) {
    out[i] = Math.max(-32768, Math.min(32767, Math.round(samples[i] * 32767)))
  }
  return out
}

/** Canonical 44-byte-header PCM WAV, the same layout System.Speech writes. */
function wavPcm16(samples, sampleRate = 24000, channels = 1) {
  const dataBytes = samples.length * 2
  const buffer = Buffer.alloc(44 + dataBytes)
  buffer.write('RIFF', 0, 'ascii')
  buffer.writeUInt32LE(36 + dataBytes, 4)
  buffer.write('WAVE', 8, 'ascii')
  buffer.write('fmt ', 12, 'ascii')
  buffer.writeUInt32LE(16, 16)
  buffer.writeUInt16LE(1, 20)
  buffer.writeUInt16LE(channels, 22)
  buffer.writeUInt32LE(sampleRate, 24)
  buffer.writeUInt32LE(sampleRate * channels * 2, 28)
  buffer.writeUInt16LE(channels * 2, 32)
  buffer.writeUInt16LE(16, 34)
  buffer.write('data', 36, 'ascii')
  buffer.writeUInt32LE(dataBytes, 40)
  for (let i = 0; i < samples.length; i++) buffer.writeInt16LE(samples[i], 44 + i * 2)
  return buffer
}

/* ---------------------------------------------------------------- */
/* 1. WAV facts: duration comes from frames, not from a guess        */
/* ---------------------------------------------------------------- */

const sr = 24000
const oneSecond = wavPcm16(toInt16(tone(sr, 1000)), sr)
const wav = parseWav(oneSecond)
assert.equal(wav.sampleRate, 24000)
assert.equal(wav.channels, 1)
assert.equal(wav.bitsPerSample, 16)
assert.equal(wav.codec, 'pcm_s16le')
assert.equal(wav.frames, 24000)
assert.equal(Math.round(wav.durationMs), 1000)
assert.equal(wav.dataBytes, 48000)
assert.deepEqual(wavFormatSummary(wav), {
  container: 'wav', codec: 'pcm_s16le', sampleRate: 24000, bitsPerSample: 16,
  channels: 1, blockAlign: 2, byteRate: 48000,
})
const decoded = readSamples(wav, oneSecond)
assert.equal(decoded.length, 24000)
assert.ok(Math.abs(decoded[100] - Math.sin((2 * Math.PI * 220 * 100) / sr) * 0.4) < 1e-3, 'samples decode')
assert.throws(() => parseWav(Buffer.from('not a wav at all, definitely not')), /RIFF|short/, 'garbage rejected')
assert.throws(() => parseWav(Buffer.concat([oneSecond.subarray(0, 12), Buffer.alloc(40)])), /missing fmt|missing data/, 'truncated rejected')
ok('wav parsing')

/* ---------------------------------------------------------------- */
/* 2. clause splitting: lossless, punctuation kept                   */
/* ---------------------------------------------------------------- */

const longText = '主人今天又忙到这么晚，本鱼在屏幕旁边看了一整天，尾巴都坐麻了，也没等到你抬头看我一眼。'
const clauses = splitClauses(longText)
assert.equal(clauses.length, 4)
assert.equal(clauses.join(''), longText)
assert.equal(clauses[0], '主人今天又忙到这么晚，')
assert.ok(clauses.every(clause => clause.length > 0))
assert.deepEqual(splitClauses(''), [])
assert.deepEqual(splitClauses('没有标点'), ['没有标点'])
assert.equal(splitClauses('   ').length, 0)
ok('clause splitting')

/* ---------------------------------------------------------------- */
/* 3. atSec lands on real pauses, not on leading/trailing silence    */
/* ---------------------------------------------------------------- */

const spoken = concatFloat(
  tone(sr, 1000), quiet(sr, 300),   // 1.00-1.30 pause
  tone(sr, 1200), quiet(sr, 200),   // 2.50-2.70 pause
  tone(sr, 900),
)
const spokenInfo = parseWav(wavPcm16(toInt16(spoken), sr))
const spokenPcm = readSamples(spokenInfo, wavPcm16(toInt16(spoken), sr))
const aligned = alignSentences({
  text: '第一句比较长，第二句也不短，第三句。',
  pcm: spokenPcm,
  sampleRate: sr,
  durationMs: spokenInfo.durationMs,
})
assert.equal(aligned.method, 'pauses')
assert.equal(aligned.sentences.length, 3)
assert.equal(aligned.sentences[0].atSec, 0, 'first clause starts at 0')
for (let i = 1; i < aligned.sentences.length; i++) {
  assert.ok(aligned.sentences[i].atSec >= aligned.sentences[i - 1].endSec - 1e-6, 'clauses do not overlap')
}
const p1 = aligned.sentences[1].atSec * 1000
const p2 = aligned.sentences[2].atSec * 1000
assert.ok(Math.abs(p1 - 1150) < 40, `boundary 1 at silence centre (got ${p1})`)
assert.ok(Math.abs(p2 - 2600) < 40, `boundary 2 at silence centre (got ${p2})`)
assert.ok(Math.abs(aligned.sentences[2].endSec * 1000 - spokenInfo.durationMs) < 2, 'last clause ends with the clip')

// Trailing silence must never be mistaken for a clause boundary.
const tailPcm = concatFloat(
  tone(sr, 200), quiet(sr, 150), tone(sr, 800), quiet(sr, 600),
)
const tailInfo = parseWav(wavPcm16(toInt16(tailPcm), sr))
const tailAlign = alignSentences({ text: '开头，结尾。', pcm: readSamples(tailInfo, wavPcm16(toInt16(tailPcm), sr)), sampleRate: sr, durationMs: tailInfo.durationMs })
assert.equal(tailAlign.sentences.length, 2)
assert.ok(Math.abs(tailAlign.sentences[1].atSec * 1000 - 275) < 40, 'boundary ignores the 600 ms tail')
ok('pause-based atSec')

// Without pauses the timeline falls back to character proportions and says so.
const flatPcm = tone(sr, 1600)
const flatAlign = alignSentences({ text: '一二三四，五六七八九十，十一。', pcm: flatPcm, sampleRate: sr, durationMs: 1600 })
assert.equal(flatAlign.method, 'proportional')
const weights = [5, 7, 3]
const expected1 = (1600 * weights[0]) / 15
const expected2 = (1600 * (weights[0] + weights[1])) / 15
assert.ok(Math.abs(flatAlign.sentences[1].atSec * 1000 - expected1) < 2, 'proportional boundary 1')
assert.ok(Math.abs(flatAlign.sentences[2].atSec * 1000 - expected2) < 2, 'proportional boundary 2')
assert.ok(flatAlign.sentences.every(sentence => typeof sentence.text === 'string' && sentence.text.length > 0))
ok('proportional fallback')

// A hand-broken clip is rejected instead of playing silently out of sync.
const badClip = {
  file: 'x.wav',
  durationMs: 1000,
  sentences: [
    { text: 'a，', atSec: 0.6, endSec: 1.0 },
    { text: 'b。', atSec: 0.2, endSec: 0.5 },
  ],
}
assert.ok(validateClip(badClip).length > 0, 'overlapping/unsorted clip rejected')
assert.deepEqual(validateClip({
  file: 'x.wav', durationMs: 1000,
  sentences: [{ text: 'a，', atSec: 0, endSec: 0.6 }, { text: 'b。', atSec: 0.6, endSec: 1.0 }],
}), [])
ok('clip validation')

/* ---------------------------------------------------------------- */
/* 4. RMS: 40 ms windows, floor/ceiling, smoothing                   */
/* ---------------------------------------------------------------- */

assert.equal(windowSamples(24000), 960, '40 ms at 24 kHz is 960 samples')
assert.equal(windowSamples(48000), 1920)
assert.equal(nextPowerOfTwo(1920), 2048)
assert.equal(nextPowerOfTwo(4096), 4096)

const sine = tone(sr, 1000, { freq: 1000, amp: 0.5 })
assert.ok(Math.abs(rmsOfFloat32(sine) - 0.353553) < 1e-3, 'sine RMS = amp / sqrt(2)')
assert.equal(rmsOfFloat32(quiet(sr, 100)), 0)
assert.equal(rmsOfFloat32(sine, 100, 100), 0, 'empty range is silence')

const int16Sine = toInt16(tone(sr, 500, { amp: 0.5 }))
assert.ok(Math.abs(rmsOfInt16(int16Sine) - 0.3535) < 2e-3, 'int16 RMS matches')

const levels = rmsWindows(concatFloat(tone(sr, 400, { amp: 0.5 }), quiet(sr, 400)), { sampleRate: sr })
assert.equal(levels.length, 20, '800 ms / 40 ms = 20 windows')
assert.equal(levels[0].atMs, 0)
assert.equal(levels[1].atMs, 40)
const loud = levels[0]
const silent = levels[19]
assert.ok(loud.level > 0.9 && loud.rms > 0.3, `loud window level ${loud.level}`)
assert.equal(silent.level, 0, 'silence maps to 0')
assert.ok(levels.every(entry => entry.level >= 0 && entry.level <= 1))

// Partial windows are dropped: every reported value is exactly one 40 ms frame.
const ragged = rmsWindows(new Float32Array(24000 + 500), { sampleRate: sr })
assert.equal(ragged.length, 25)
assert.equal(ragged[ragged.length - 1].atMs, 24 * 40)

assert.equal(rmsToLevel(0), 0)
assert.equal(rmsToLevel(0.002), 0, 'below floor')
assert.equal(rmsToLevel(0.5), 1, 'above ceiling')
assert.ok(Math.abs(rmsToLevel(0.143) - 0.5) < 2e-3, 'midpoint maps to ~0.5')

// The analyser tail: only the last 40 ms counts, not the whole buffer.
const tail = new Float32Array(4800) // 100 ms at 48 kHz
const tailTone = tone(48000, 40, { freq: 500, amp: 0.05 })
tail.set(tailTone, tail.length - tailTone.length)
const tailLevel = levelFromFloat32Window(tail, { sampleRate: 48000, windowMs: 40 })
assert.ok(Math.abs(tailLevel - (0.035355 - 0.006) / 0.274) < 0.01, `tail level ${tailLevel}`)

assert.equal(smoothLevel(0, 1, { attack: 0.5 }), 0.5, 'attack step')
assert.ok(Math.abs(smoothLevel(1, 0, { release: 0.2 }) - 0.8) < 1e-9, 'release step')
assert.equal(smoothLevel(0.4, 0.4), 0.4)
ok('rms window + level mapping')

/* ---------------------------------------------------------------- */
/* 5. sentence lookup is a half-open interval walk                   */
/* ---------------------------------------------------------------- */

const sentences = [
  { text: 'a，', atSec: 0, endSec: 1.2 },
  { text: 'b，', atSec: 1.2, endSec: 2.5 },
  { text: 'c，', atSec: 2.5, endSec: 4 },
  { text: 'd。', atSec: 4, endSec: 5 },
]
assert.equal(sentenceIndexAt(sentences, 0), 0)
assert.equal(sentenceIndexAt(sentences, 1.199), 0)
assert.equal(sentenceIndexAt(sentences, 1.2), 1, 'boundary belongs to the next clause')
assert.equal(sentenceIndexAt(sentences, 3.99), 2)
assert.equal(sentenceIndexAt(sentences, 4), 3)
assert.equal(sentenceIndexAt(sentences, 99), 3, 'past the end clamps to the last line')
assert.equal(sentenceIndexAt([], 1), -1)
assert.equal(sentenceIndexAt(sentences, NaN), -1)
ok('sentence lookup')

/* ---------------------------------------------------------------- */
/* 6. player: happy path, mouth follows the analyser, onDone fires   */
/* ---------------------------------------------------------------- */

function fakeAudio({ duration = 5 } = {}) {
  const listeners = new Map()
  return {
    src: '',
    currentTime: 0,
    duration,
    ended: false,
    paused: true,
    error: null,
    playing: false,
    play() { this.paused = false; this.playing = true; return Promise.resolve() },
    pause() { this.paused = true; this.playing = false },
    load() {},
    addEventListener(type, fn) { listeners.set(type, [...(listeners.get(type) || []), fn]) },
    removeEventListener(type, fn) { listeners.set(type, (listeners.get(type) || []).filter(item => item !== fn)) },
    emit(type) { for (const fn of listeners.get(type) || []) fn({ type }) },
    listenerCount(type) { return (listeners.get(type) || []).length },
  }
}

function fakeAudioContext({ amplitude = 0.5 } = {}) {
  let amp = amplitude
  const analyser = {
    fftSize: 2048,
    connect() {},
    disconnect() {},
    getFloatTimeDomainData(out) {
      for (let i = 0; i < out.length; i++) out[i] = Math.sin(i * 0.13) * amp
    },
  }
  const ctx = {
    sampleRate: 48000,
    state: 'running',
    destination: {},
    createMediaElementSource: () => ({ connect() {}, disconnect() {} }),
    createAnalyser: () => analyser,
    resume: async () => {},
    close: async () => {},
  }
  return { ctx, analyser, setAmplitude: value => { amp = value } }
}

function playerEnv({ audio = fakeAudio(), context = fakeAudioContext(), response = { ok: true, status: 200 }, fetchError = null, playError = null } = {}) {
  const scheduled = []
  const clock = { ms: 0 }
  const env = {
    audio,
    document: null,
    window: null,
    now: () => clock.ms,
    schedule: fn => { scheduled.push(fn); return scheduled.length },
    cancelSchedule: () => { scheduled.length = 0 },
    createAudioContext: () => context.ctx,
    fetch: async () => {
      if (fetchError) throw fetchError
      return response
    },
  }
  if (playError) audio.play = () => Promise.reject(playError)
  return { env, scheduled, clock, context, audio }
}

{
  const levels = []
  const dones = []
  const errors = []
  const { env, scheduled, audio } = playerEnv()
  const player = createVoicePlayer({
    audioUrl: '/api/live2d-fatfish?op=voice&name=x.wav',
    text: longText,
    sentences,
    onLevel: level => levels.push(level),
    onDone: info => dones.push(info),
    onError: error => errors.push(error),
    env,
  })
  assert.equal(await player.play(), true)
  assert.equal(audio.src.startsWith('/api'), true, 'audio element wired to the url')
  assert.equal(levels[0], 0, 'silence before the first sample')
  assert.equal(player.durationMs, 5000, 'duration from audio metadata')
  assert.equal(player.snapshot.playing, true)

  assert.ok(scheduled.length >= 1, 'rAF ticker scheduled')
  audio.currentTime = 1.3
  const first = player.sample()
  assert.ok(first > 0.5 && first < 0.9, `attack ramps, not snaps (${first})`)
  player.sample()
  assert.ok(player.sample() > 0.9, 'mouth opens on a loud window')
  assert.equal(player.snapshot.sentenceIndex, 1, 'text follows the audio clock')
  assert.equal(player.snapshot.sentence.text, 'b，')

  audio.ended = true
  scheduled.shift()()
  assert.equal(dones.length, 1, 'onDone fires once')
  assert.equal(dones[0].done, true)
  assert.equal(dones[0].lastStopReason, 'ended')
  assert.equal(player.snapshot.playing, false)
  assert.equal(player.level, 0, 'mouth closes at the end')
  assert.equal(errors.length, 0)
  ok('player happy path')
}

/* ---------------------------------------------------------------- */
/* 7. player: stop is an interruption, not a completion              */
/* ---------------------------------------------------------------- */

{
  const dones = []
  const levels = []
  const { env, audio } = playerEnv()
  const player = createVoicePlayer({ audioUrl: '/x.wav', sentences, onLevel: l => levels.push(l), onDone: info => dones.push(info), env })
  await player.play()
  audio.currentTime = 0.7
  player.sample()
  player.stop('interrupt')
  assert.equal(player.snapshot.playing, false)
  assert.equal(player.snapshot.lastStopReason, 'interrupt')
  assert.equal(player.level, 0, 'mouth closes immediately on stop')
  assert.equal(audio.paused, true)
  assert.equal(audio.currentTime, 0, 'rewound so the next play starts clean')
  assert.equal(dones.length, 0, 'an interruption is not a finish')
  assert.equal(levels[levels.length - 1], 0)
  ok('player stop')
}

/* ---------------------------------------------------------------- */
/* 8. player: every transport failure resolves false, never throws   */
/* ---------------------------------------------------------------- */

for (const [status, code] of [[401, 'http_401'], [402, 'http_402'], [403, 'http_403'], [404, 'http_404'], [429, 'http_429'], [500, 'http_5xx']]) {
  const errors = []
  const { env } = playerEnv({ response: { ok: false, status } })
  const player = createVoicePlayer({ audioUrl: '/x.wav', sentences, onError: error => errors.push(error), env })
  assert.equal(await player.play(), false, `HTTP ${status} resolves false`)
  assert.equal(errors.length, 1, `HTTP ${status} reports once`)
  assert.equal(errors[0].code, code)
  assert.equal(player.snapshot.lastError.code, code)
  assert.equal(player.snapshot.playing, false)
}

{
  const errors = []
  const { env } = playerEnv({ fetchError: new TypeError('Failed to fetch') })
  const player = createVoicePlayer({ audioUrl: '/x.wav', onError: error => errors.push(error), env })
  assert.equal(await player.play(), false)
  assert.equal(errors[0].code, 'network')
}
{
  const errors = []
  const abort = Object.assign(new Error('aborted'), { name: 'AbortError' })
  const { env } = playerEnv({ fetchError: abort })
  const player = createVoicePlayer({ audioUrl: '/x.wav', onError: error => errors.push(error), env })
  assert.equal(await player.play(), false)
  assert.equal(errors[0].code, 'timeout')
}
{
  const errors = []
  const blocked = Object.assign(new Error('autoplay blocked'), { name: 'NotAllowedError' })
  const { env } = playerEnv({ playError: blocked })
  const player = createVoicePlayer({ audioUrl: '/x.wav', onError: error => errors.push(error), env })
  assert.equal(await player.play(), false)
  assert.equal(errors[0].code, 'blocked')
}
{
  const errors = []
  const { env, audio } = playerEnv()
  const player = createVoicePlayer({ audioUrl: '/x.wav', onError: error => errors.push(error), env })
  await player.play()
  audio.error = { code: 3, message: 'decode failed' }
  audio.emit('error')
  assert.equal(errors[0].code, 'decode')
  audio.error = { code: 4, message: 'unsupported source' }
  audio.emit('error')
  assert.equal(errors.length, 1, 'the same playback attempt reports once')
}
{
  const errors = []
  const player = createVoicePlayer({ audioUrl: '/x.wav', onError: error => errors.push(error), env: { document: null, window: null } })
  assert.equal(await player.play(), false)
  assert.equal(errors[0].code, 'unsupported', 'no audio element -> graceful fallback')
}
assert.equal(classifyHttpStatus(401), 'http_401')
assert.equal(classifyHttpStatus(503), 'http_5xx')
assert.equal(classifyMediaError({ code: 2 }), 'network')
assert.equal(classifyMediaError(null), 'audio_error')
ok('player error fallback')

/* ---------------------------------------------------------------- */
/* 9. service: asset provider, integrity, fallback chain             */
/* ---------------------------------------------------------------- */

const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'n42-voice-'))
try {
  const samples = toInt16(tone(sr, 1000, { amp: 0.3 }))
  const bytes = wavPcm16(samples, sr)
  writeFileSync(path.join(tmpDir, 'line.wav'), bytes)
  const digest = createHash('sha256').update(bytes).digest('hex')
  const manifest = {
    schemaVersion: 1,
    runId: 'unit',
    clips: [{
      id: 'line', emotion: 'test', file: 'line.wav', sha256: digest, bytes: bytes.length,
      durationMs: 1000, voice: 'test', rate: 0, text: '你好，世界。',
      atSec: 0,
      sentences: [{ text: '你好，', atSec: 0, endSec: 0.5 }, { text: '世界。', atSec: 0.5, endSec: 1 }],
    }],
  }
  writeFileSync(path.join(tmpDir, 'manifest.json'), JSON.stringify(manifest))

  const service = createVoiceService({ dir: tmpDir, provider: 'asset', env: {} })
  const resolved = await service.resolve({ id: 'line' })
  assert.equal(resolved.ok, true)
  assert.equal(resolved.provider, 'asset')
  assert.equal(resolved.durationMs, 1000)
  assert.equal(resolved.contentType, 'audio/wav')
  assert.equal(resolved.sentences.length, 2)
  assert.equal(resolved.file, path.join(tmpDir, 'line.wav'))

  const read = await service.read({ id: 'line' })
  assert.equal(read.ok, true)
  assert.equal(read.integrity, true)
  assert.equal(read.bytes.length, bytes.length)
  assert.equal(read.contentType, 'audio/wav')

  const missing = await service.resolve({ id: 'nope' })
  assert.equal(missing.ok, false)
  assert.equal(missing.code, 'not_found')

  const info = await service.info()
  assert.equal(info.ok, true)
  assert.equal(info.providers.asset.clips, 1)
  assert.equal(info.providers.edge.available, false, 'no token -> edge unavailable')
  assert.equal(info.dir, tmpDir)

  // Tampering is caught rather than streamed.
  writeFileSync(path.join(tmpDir, 'line.wav'), Buffer.concat([bytes, Buffer.from([0, 0])]))
  const tampered = await service.resolve({ id: 'line' })
  assert.equal(tampered.ok, false)
  assert.equal(tampered.code, 'integrity')

  writeFileSync(path.join(tmpDir, 'line.wav'), bytes)

  // An id-only request skips synthesis and goes straight to the asset.
  const sapi = createVoiceService({ dir: tmpDir, provider: 'sapi', env: {}, exec: async () => { throw new Error('must not ssh for an id lookup') } })
  const byId = await sapi.resolve({ id: 'line' })
  assert.equal(byId.ok, true)
  assert.equal(byId.provider, 'asset')
  assert.equal(byId.fallbacks[0].code, 'not_applicable', 'synthesis skipped without text')

  // A dead SSH worker falls back to the shipped clip instead of failing.
  const exec = async () => { throw Object.assign(new Error('ssh: connect to host sapi-worker port 22: Connection refused'), { code: 'ECONNREFUSED' }) }
  writeFileSync(path.join(tmpDir, 'line.wav'), bytes)
  const sapiWorker = createVoiceService({ dir: tmpDir, provider: 'sapi', sapiHost: 'sapi-worker', env: {}, exec })
  const fellBack = await sapiWorker.synthesize({ text: '你好，世界。' })
  assert.equal(fellBack.ok, true)
  assert.equal(fellBack.provider, 'asset')
  assert.equal(fellBack.fallbacks[0].provider, 'sapi')
  assert.ok(['provider_unavailable', 'network'].includes(fellBack.fallbacks[0].code), `sapi failure classified: ${fellBack.fallbacks[0].code}`)

  // Edge without a token never invents audio; it degrades to asset.
  const edge = createVoiceService({ dir: tmpDir, provider: 'edge', env: {} })
  const edgeResult = await edge.resolve({ id: 'line' })
  assert.equal(edgeResult.ok, true)
  assert.equal(edgeResult.provider, 'asset')
  assert.equal(edgeResult.fallbacks[0].code, 'provider_unavailable')

  // 401/402/429 are the codes the route layer must relay.
  assert.equal(classifyStatus(401), 'unauthorized')
  assert.equal(classifyStatus(402), 'payment_required')
  assert.equal(classifyStatus(404), 'not_found')
  assert.equal(classifyStatus(429), 'rate_limited')
  assert.equal(classifyStatus(502), 'server_error')
  assert.deepEqual(providerOrder('asset'), ['asset'])
  assert.deepEqual(providerOrder('sapi'), ['sapi', 'asset'])
  assert.deepEqual(providerOrder('edge'), ['edge', 'asset'])
  assert.equal(contentTypeFor('x.wav'), 'audio/wav')
  assert.equal(contentTypeFor('x.mp3'), 'audio/mpeg')

  // The Edge token is configuration, never a literal in the source tree.
  const source = readFileSync(path.join(PROJECT, 'plugin', 'voice', 'service.js'), 'utf8')
  assert.equal(/6A5AA1D4EAFF4E9FB37E23D68491D6F4/.test(source), false, 'no hardcoded Edge token')
  assert.ok(source.includes('EDGE_TTS_TOKEN'))
  ok('service providers + fallback')
} finally {
  rmSync(tmpDir, { recursive: true, force: true })
}

/* ---------------------------------------------------------------- */
/* 9b. worker defaults + companion language (H11-H14 / H29)          */
/* ---------------------------------------------------------------- */

{
  // H11: the worker directory defaults to *this* machine's temp dir. The old
  // value was an author-only path on the SSH worker's D: drive.
  const sshCalls = []
  const exec = async (file, args) => {
    sshCalls.push({ file, args })
    throw Object.assign(new Error('ssh: connect to host sapi-worker port 22: Connection refused'), { code: 'ECONNREFUSED' })
  }
  const worker = createVoiceService({ provider: 'sapi', sapiHost: 'sapi-worker', exec, env: { LANG: 'zh_CN.UTF-8' } })
  const attempted = await worker.synthesize({ text: '你好。' })
  assert.equal(attempted.ok, false, 'nothing to fall back to without a voice dir')
  assert.equal(attempted.errors[0].provider, 'sapi')
  assert.equal(sshCalls.length, 1, 'one write attempt is the only round trip before it fails')
  const command = sshCalls[0].args[sshCalls[0].args.length - 1]
  assert.ok(command.includes(os.tmpdir()), `worker dir must be the temp dir (got ${command.slice(0, 120)})`)
  assert.equal(/deng/i.test(command), false, 'no author-machine path in the command')
  assert.equal((await worker.info()).providers.sapi.workDir, path.join(os.tmpdir(), 'fatfish-voice'))

  // H12: an unconfigured host fails fast and never spawns ssh.
  let spawns = 0
  const gated = createVoiceService({
    provider: 'sapi',
    exec: async () => { spawns += 1; throw new Error('must not ssh') },
    env: { LANG: 'zh_CN.UTF-8' },
  })
  const noHost = await gated.synthesize({ text: '你好。' })
  assert.equal(spawns, 0, 'an unconfigured sapi host must not run ssh at all')
  assert.equal(noHost.errors[0].code, 'provider_unavailable')
  assert.match(noHost.errors[0].message, /not configured/)
  assert.equal((await gated.info()).providers.sapi.available, false, 'sapi reports itself unavailable')

  // H13 + H29: default voices follow the companion language, not the author's.
  const voicesOf = async (config, env) => (await createVoiceService({ ...config, env }).info()).providers
  const enVoices = await voicesOf({}, { LANG: 'en_US.UTF-8' })
  assert.equal(enVoices.edge.voice, 'en-US-AriaNeural')
  assert.equal(enVoices.sapi.voice, 'Microsoft Zira Desktop')
  const zhVoices = await voicesOf({}, { LANG: 'zh_CN.UTF-8' })
  assert.equal(zhVoices.edge.voice, 'zh-CN-XiaoxiaoNeural')
  assert.equal(zhVoices.sapi.voice, 'Microsoft Huihui Desktop')
  const configured = await voicesOf({ language: 'zh' }, { LANG: 'en_US.UTF-8' })
  assert.equal(configured.edge.voice, 'zh-CN-XiaoxiaoNeural', 'companion.language beats LANG')
  const explicitVoices = await voicesOf({ edgeVoice: 'ja-JP-NanamiNeural', sapiVoice: 'Microsoft Haruka Desktop' }, { LANG: 'en_US.UTF-8' })
  assert.equal(explicitVoices.edge.voice, 'ja-JP-NanamiNeural', 'an explicit voice always wins')
  assert.equal(explicitVoices.sapi.voice, 'Microsoft Haruka Desktop')

  // H14: xml:lang and the voice name come from the same language.
  assert.match(buildSsml({ text: 'hello', voice: 'en-US-AriaNeural', lang: 'en' }), /xml:lang='en-US'/)
  assert.match(buildSsml({ text: '你好', voice: 'zh-CN-XiaoxiaoNeural', lang: 'zh' }), /xml:lang='zh-CN'/)
  assert.match(buildSsml({ text: 'a & b', voice: 'v', lang: 'en' }), /a &amp; b/, 'text stays escaped')

  const frames = []
  class FakeSocket {
    constructor(url) {
      this.url = url
      this.binaryType = ''
      this.sent = []
      frames.push({ opened: url })
      setTimeout(() => { if (typeof this.onopen === 'function') this.onopen() }, 0)
    }
    send(data) {
      this.sent.push(data)
      frames.push({ data })
      if (data.includes('Path:ssml')) {
        // Answer the turn immediately: the provider cannot see an empty turn as
        // audio, and the test must not wait for the 30 s socket timeout.
        setTimeout(() => { if (typeof this.onmessage === 'function') this.onmessage({ data: 'Path:turn.end' }) }, 0)
      }
    }
    close() {}
  }
  const savedWebSocket = globalThis.WebSocket
  globalThis.WebSocket = FakeSocket
  try {
    const edge = createVoiceService({ provider: 'edge', env: { LANG: 'en_US.UTF-8', EDGE_TTS_TOKEN: 'test-token' } })
    const silent = await edge.synthesize({ text: 'good evening' })
    assert.equal(silent.ok, false)
    assert.equal(silent.errors[0].code, 'network', 'an empty turn is a network failure, not audio')
    const ssmlOf = () => frames.map(frame => frame.data).find(data => typeof data === 'string' && data.includes('Path:ssml'))
    const englishSsml = ssmlOf()
    assert.ok(englishSsml, 'a path:ssml frame was sent')
    assert.match(englishSsml, /xml:lang='en-US'/, 'SSML language follows LANG')
    assert.match(englishSsml, /name='en-US-AriaNeural'/, 'voice and lang agree')

    frames.length = 0
    await edge.synthesize({ text: '晚上好', lang: 'zh' })
    const chineseSsml = ssmlOf()
    assert.match(chineseSsml, /xml:lang='zh-CN'/, 'a request-level lang overrides the host language')
    assert.match(chineseSsml, /name='zh-CN-XiaoxiaoNeural'/, 'the request language also picks the voice')
  } finally {
    globalThis.WebSocket = savedWebSocket
  }
  ok('worker defaults + companion language')
}

/* ---------------------------------------------------------------- */
/* 10. voice modes: three states, persisted, asset degrades to off   */
/* ---------------------------------------------------------------- */

assert.deepEqual(VOICE_MODES, ['asset', 'browser-tts', 'off'])
assert.equal(DEFAULT_VOICE_MODE, 'asset')
assert.equal(VOICE_STORAGE_KEY, 'live2d-fatfish.voice.v1')

assert.equal(resolveMode(null), 'asset', 'empty storage -> default asset')
assert.equal(resolveMode(''), 'asset')
assert.equal(resolveMode('off'), 'off')
assert.equal(resolveMode('browser-tts'), 'browser-tts')
assert.equal(resolveMode('nonsense'), 'asset', 'unknown value falls back, never throws')
assert.equal(resolveMode(serializeVoiceMode('off')), 'off', 'JSON envelope parses')
assert.equal(resolveMode({ mode: 'browser-tts' }), 'browser-tts')
assert.equal(resolveMode({ value: 'off' }), 'off')
assert.equal(resolveMode('{"version":1,"mode":"off"}'), 'off')
assert.equal(resolveMode('{"broken"'), 'asset', 'broken JSON falls back')
assert.equal(resolveMode('asset', { assetAvailable: false }), 'off', 'asset without manifest -> off')
assert.equal(resolveMode('browser-tts', { assetAvailable: false }), 'browser-tts', 'other modes unaffected')
assert.equal(normalizeMode('off'), 'off')
assert.equal(normalizeMode('bogus', 'off'), 'off')

assert.equal(nextMode('asset'), 'browser-tts')
assert.equal(nextMode('browser-tts'), 'off')
assert.equal(nextMode('off'), 'asset')
assert.equal(nextMode('bogus'), 'browser-tts', 'unknown normalises to asset first')
assert.equal(describeMode('asset').label, '内置语音')
assert.equal(describeMode('off').id, 'off')
assert.equal(describeModes().length, 3)
assert.ok(describeModes().every(meta => meta.id && meta.label && meta.description))

function fakeStorage(initial = {}) {
  const map = new Map(Object.entries(initial))
  return {
    getItem: key => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => map.set(key, String(value)),
    removeItem: key => map.delete(key),
    dump: () => Object.fromEntries(map),
  }
}

const store = fakeStorage()
assert.equal(readVoiceMode(store), 'asset', 'blank storage -> default')
assert.equal(writeVoiceMode(store, 'browser-tts'), 'browser-tts')
assert.equal(readVoiceMode(store), 'browser-tts', 'round-trips through localStorage')
assert.equal(JSON.parse(store.dump()[VOICE_STORAGE_KEY]).mode, 'browser-tts')
assert.equal(writeVoiceMode(store, 'not-a-mode'), 'asset', 'writing junk saves the default')
assert.equal(readVoiceMode({ getItem() { throw new Error('denied') } }), 'asset', 'throwing read still renders')
assert.equal(writeVoiceMode({ setItem() { throw new Error('quota') } }, 'off'), 'off', 'throwing write does not throw')
assert.equal(readVoiceMode(null), 'asset')
assert.equal(writeVoiceMode(null, 'off'), 'off')
ok('voice mode persistence')
ok('voice mode cycle + labels')

/* ---------------------------------------------------------------- */
/* 11. panel helpers + SSR safety                                    */
/* ---------------------------------------------------------------- */

const clips = clipsFromManifest({
  clips: [
    { id: 'a', emotion: 'happy', text: '早安。', durationMs: 1200, atSec: 0, sentences: [{ text: '早安。', atSec: 0, endSec: 1.2 }], voice: 'v' },
    { id: 'b' },
    { nope: true },
    null,
  ],
})
assert.equal(clips.length, 2, 'only clips with an id survive')
assert.equal(clips[0].text, '早安。')
assert.equal(clips[0].durationMs, 1200)
assert.equal(clips[1].durationMs, 0, 'missing duration defaults to 0')
assert.equal(clips[0].audioUrl, '', 'no audioUrl -> derived from endpoint')
assert.equal(clipsFromManifest({ clips: [{ id: 'h', audioUrl: '/api/live2d-fatfish?op=voice&id=h' }] })[0].audioUrl, '/api/live2d-fatfish?op=voice&id=h', 'Host-provided audioUrl is kept')
assert.deepEqual(clips[1].sentences, [])
assert.deepEqual(clipsFromManifest(null), [])
assert.deepEqual(clipsFromManifest({ clauses: [] }), [])

assert.equal(audioUrlFor('/api/x', 'n42-01-morning'), '/api/x?op=voice&id=n42-01-morning')
assert.equal(audioUrlFor('/api/x', 'a b/c'), '/api/x?op=voice&id=a%20b%2Fc', 'clip ids are encoded')
assert.equal(audioUrlFor('', 'a'), '/api/live2d-fatfish?op=voice&id=a', 'default endpoint')
assert.equal(formatDuration(5730), '5.73s')
assert.equal(formatDuration(undefined), '0.00s')

assert.equal(voiceErrorCode({ status: 404 }), 'http_404')
assert.equal(voiceErrorCode({ status: 429 }), 'http_429')
assert.equal(voiceErrorCode({ name: 'NotAllowedError' }), 'blocked')
assert.equal(voiceErrorCode({ name: 'NotSupportedError' }), 'unsupported')
assert.equal(voiceErrorCode(new TypeError('Failed to fetch')), 'network')
assert.equal(voiceErrorCode({ code: 'http_401' }), 'http_401')
assert.equal(voiceErrorCode(null), 'unknown')

// The module must import and render-to-null without React/DOM (Node tests, SSR).
assert.equal(VoicePanel({}), null, 'no React -> renders null instead of throwing')
ok('panel helpers')

/* ---------------------------------------------------------------- */
/* 10. the shipped clips agree with their manifest                   */
/* ---------------------------------------------------------------- */

const manifestPath = path.join(VOICE_DIR, 'manifest.json')
if (existsSync(manifestPath)) {
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
  assert.equal(manifest.clips.length, 5, 'five real sentences')
  assert.equal(manifest.format.sampleRate, 24000)
  assert.equal(manifest.format.bitsPerSample, 16)
  assert.equal(manifest.format.channels, 1)
  assert.ok(manifest.totalDurationMs > 30000, 'long enough to be speech')
  for (const clip of manifest.clips) {
    assert.deepEqual(validateClip(clip), [], `${clip.id} timings valid`)
    assert.equal(clip.atSec, 0, `${clip.id} is one sentence`)
    assert.ok(clip.sentences.length >= 2, `${clip.id} has clause timings`)
    assert.equal(clip.sentences.map(part => part.text).join(''), clip.text, `${clip.id} text lossless`)
    const buffer = readFileSync(path.join(VOICE_DIR, clip.file))
    assert.equal(buffer.length, clip.bytes, `${clip.id} bytes match manifest`)
    assert.equal(createHash('sha256').update(buffer).digest('hex'), clip.sha256, `${clip.id} sha256 matches`)
    const info = parseWav(buffer)
    assert.equal(Math.round(info.durationMs), clip.durationMs, `${clip.id} duration matches WAV header`)
    assert.equal(info.sampleRate, 24000)
    assert.equal(info.bitsPerSample, 16)
    assert.equal(info.channels, 1)
    assert.equal(info.codec, 'pcm_s16le')
  }
  ok('shipped manifest consistency')
} else {
  console.warn('lab/voice/manifest.json missing — skipping shipped clip checks')
}

/* ---------------------------------------------------------------- */

console.log(`voice tests passed (${checks} groups)`)
if (existsSync(manifestPath)) {
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
  console.log('clips:', manifest.clips.map(clip => `${clip.id}:${clip.durationMs}ms/${clip.sentences.length}句`).join(' '))
  console.log('format:', `${manifest.format.codec} ${manifest.format.sampleRate}Hz ${manifest.format.bitsPerSample}bit ${manifest.format.channels}ch`)
}
