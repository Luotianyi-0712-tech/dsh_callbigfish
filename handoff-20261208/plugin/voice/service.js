/**
 * Host-side voice service.
 *
 * The Host route (owned by Lead) should never talk to a TTS engine directly:
 * it asks this service for a clip, and the service knows how to find one on
 * disk (`asset`), synthesize one on the Windows box (`sapi`) or over Edge's
 * websocket (`edge`). Every failure comes back as `{ ok:false, code }` and the
 * provider chain falls back on the retryable codes, so a dead SSH box degrades
 * to the shipped clips instead of a 500.
 *
 * Secrets are never hardcoded: the Edge provider needs `EDGE_TTS_TOKEN` in the
 * environment and reports `provider_unavailable` without it.
 */

import { createHash } from 'node:crypto'
import { execFile } from 'node:child_process'
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { defaultVoices, normalizeLanguage, resolveLanguage, textLocale } from '../shared/language.js'
import { parseWav, readSamples, wavFormatSummary } from './wav.js'
import { alignSentences } from './timeline.js'

const execFileAsync = promisify(execFile)

export const PROVIDERS = ['asset', 'sapi', 'edge']

/** Canonical error codes shared with the route layer. */
export const ERROR_CODES = [
  'not_found',
  'unauthorized',
  'payment_required',
  'rate_limited',
  'server_error',
  'network',
  'timeout',
  'provider_unavailable',
  'bad_request',
  'integrity',
  'unsupported_format',
  'not_applicable',
]

/** Codes that justify trying the next provider in the chain. */
const RETRYABLE = new Set(['not_found', 'unauthorized', 'payment_required', 'rate_limited', 'server_error', 'network', 'timeout', 'provider_unavailable', 'not_applicable'])

export function classifyStatus(status) {
  const n = Number(status)
  if (n === 401 || n === 403) return 'unauthorized'
  if (n === 402) return 'payment_required'
  if (n === 404) return 'not_found'
  if (n === 408) return 'timeout'
  if (n === 429) return 'rate_limited'
  if (n >= 500 && n <= 599) return 'server_error'
  if (n >= 400) return 'bad_request'
  return 'network'
}

export function classifyError(error) {
  if (!error) return 'provider_unavailable'
  if (typeof error.code === 'string' && ERROR_CODES.includes(error.code)) return error.code
  const status = error.status || error.statusCode
  if (Number.isFinite(Number(status)) && Number(status) >= 400) return classifyStatus(status)
  const message = String(error.message || error)
  if (/timed out|timeout|ETIMEDOUT/i.test(message)) return 'timeout'
  if (/ENOTFOUND|ECONNREFUSED|ECONNRESET|EHOSTUNREACH|EAI_AGAIN|network/i.test(message)) return 'network'
  if (/spawn|ssh|powershell|not recognized|No such file/i.test(message)) return 'provider_unavailable'
  return 'provider_unavailable'
}

const CONTENT_TYPES = {
  '.wav': 'audio/wav',
  '.mp3': 'audio/mpeg',
  '.ogg': 'audio/ogg',
  '.m4a': 'audio/mp4',
}

export function contentTypeFor(file) {
  return CONTENT_TYPES[path.extname(String(file || '')).toLowerCase()] || 'application/octet-stream'
}

function normalizeProvider(name) {
  return PROVIDERS.includes(name) ? name : 'asset'
}

/** Provider chain: requested provider first, then the shipped clips. */
export function providerOrder(primary) {
  const first = normalizeProvider(primary)
  return first === 'asset' ? ['asset'] : [first, 'asset']
}

function escapeXml(text) {
  return String(text)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')
}

/**
 * One SSML document, with `xml:lang` and `voice` from the same language.
 *
 * `xml:lang='zh-CN'` used to be a literal here, so English sentences were
 * segmented and stressed with Chinese rules. Kept as a pure export so the
 * frame can be asserted without a websocket.
 */
export function buildSsml({ text, voice, lang }) {
  return `<speak version='1.0' xmlns='http://www.w3.org/2001/10/synthesis' xml:lang='${textLocale(lang)}'><voice name='${escapeXml(voice)}'><prosody rate='+0%'>${escapeXml(text)}</prosody></voice></speak>`
}

function sha256(buffer) {
  return createHash('sha256').update(buffer).digest('hex')
}

function safeRelative(name) {
  if (typeof name !== 'string' || name.length === 0 || name.length > 240) return null
  if (name.includes('\\') || name.includes('\0') || name.startsWith('/')) return null
  const parts = name.split('/')
  if (parts.some(part => part === '..' || part === '.')) return null
  if (!Object.hasOwn(CONTENT_TYPES, path.extname(name).toLowerCase())) return null
  return name
}

export function createVoiceService(config = {}) {
  const dir = config.dir ? path.resolve(config.dir) : null
  const primary = normalizeProvider(config.provider)
  const env = config.env || process.env
  const exec = config.exec || execFileAsync
  const logger = config.logger || null
  const generatedDir = path.resolve(config.generatedDir || (dir ? path.join(dir, 'generated') : path.join(process.cwd(), 'voice-generated')))
  // Companion language (H29): explicit config, then LANG/LC_ALL, then Intl.
  const language = resolveLanguage({ configured: config.language, env })
  // The SAPI worker is an *optional* remote box. Its working directory must be
  // a path that exists on that box for free, and there is no default host:
  // an unconfigured `sapi` provider fails fast instead of spending 10 s per
  // sentence on `ssh` against a machine that was only on the author's LAN
  // (H11/H12).
  const sapiWorkDir = config.sapiWorkDir || env.VOICE_SAPI_DIR || path.join(os.tmpdir(), 'fatfish-voice')
  const sapiHost = config.sapiHost || env.VOICE_SAPI_HOST || null
  const voices = defaultVoices(language)
  const sapiVoice = config.sapiVoice || env.VOICE_SAPI_VOICE || voices.sapi
  const edgeVoice = config.edgeVoice || env.VOICE_EDGE_VOICE || voices.edge

  let manifestCache = null
  let manifestStamp = 0

  function log(level, message, extra) {
    if (logger && typeof logger[level] === 'function') logger[level](message, extra)
  }

  async function loadManifest({ force = false } = {}) {
    if (!dir) return null
    const file = config.manifestPath || path.join(dir, 'manifest.json')
    try {
      const info = await stat(file)
      if (!force && manifestCache && info.mtimeMs === manifestStamp) return manifestCache
      const parsed = JSON.parse(await readFile(file, 'utf8'))
      manifestCache = parsed
      manifestStamp = info.mtimeMs
      return parsed
    } catch (error) {
      log('warn', 'voice manifest unavailable', { file, error: String(error?.message || error) })
      return null
    }
  }

  function clipsOf(manifest) {
    if (!manifest || !Array.isArray(manifest.clips)) return []
    return manifest.clips
  }

  async function findClip({ id, text }) {
    const manifest = await loadManifest()
    const clips = clipsOf(manifest)
    if (id) {
      const byId = clips.find(clip => clip.id === id)
      if (byId) return byId
    }
    if (typeof text === 'string' && text.trim()) {
      const wanted = text.trim()
      return clips.find(clip => clip.text === wanted) || null
    }
    return null
  }

  async function assetProvider({ id, text }) {
    if (!dir) return { ok: false, code: 'provider_unavailable', message: 'voice dir not configured' }
    const clip = await findClip({ id, text })
    if (!clip) return { ok: false, code: 'not_found', message: id ? `clip not found: ${id}` : 'clip not found for text' }
    const relative = safeRelative(clip.file)
    if (!relative) return { ok: false, code: 'bad_request', message: `unsafe clip file name: ${clip.file}` }
    const file = path.resolve(dir, relative)
    if (!file.startsWith(path.resolve(dir) + path.sep)) return { ok: false, code: 'bad_request', message: 'clip escapes voice dir' }
    const buffer = await readFile(file)
    if (clip.sha256 && sha256(buffer) !== clip.sha256) {
      return { ok: false, code: 'integrity', message: `sha256 mismatch for ${clip.id}` }
    }
    return { ok: true, clip, file, bytes: buffer.length, contentType: contentTypeFor(file) }
  }

  /**
   * Synthesize on the Windows worker through PowerShell System.Speech, then
   * pull the WAV back as base64. One SSH round trip to write the script, one to
   * run it, one to read the audio — no scp dependency in the Host process.
   */
  async function sapiProvider({ id, text, voice, lang }) {
    // Synthesis needs text; an id-only lookup belongs to the asset provider.
    if (!text || !text.trim()) return { ok: false, code: 'not_applicable', message: 'sapi needs text' }
    // No host configured means "there is no SAPI worker", not "try some LAN
    // machine for 10 s". Fail fast so the chain reaches the shipped clips.
    if (!sapiHost) {
      return {
        ok: false,
        code: 'provider_unavailable',
        message: 'sapi host not configured (voice.sapiHost / VOICE_SAPI_HOST)',
      }
    }
    const clipId = id || `gen-${sha256(text).slice(0, 10)}`
    const voiceName = voice || (normalizeLanguage(lang) ? defaultVoices(lang).sapi : sapiVoice)
    const workDir = String(sapiWorkDir).replace(/[\\/]+$/, '')
    const remoteFile = `${workDir}/${clipId}.wav`
    const ps = [
      "$ErrorActionPreference = 'Stop'",
      'Add-Type -AssemblyName System.Speech',
      `$out = '${workDir.replace(/'/g, "''")}'`,
      'New-Item -ItemType Directory -Force -Path $out | Out-Null',
      `$voice = '${String(voiceName).replace(/'/g, "''")}'`,
      '$fmt = [System.Speech.AudioFormat.SpeechAudioFormatInfo]::new(24000, [System.Speech.AudioFormat.AudioBitsPerSample]::Sixteen, [System.Speech.AudioFormat.AudioChannel]::Mono)',
      `$path = '${remoteFile.replace(/'/g, "''")}'`,
      'if (Test-Path $path) { Remove-Item $path -Force }',
      '$synth = [System.Speech.Synthesis.SpeechSynthesizer]::new()',
      'try {',
      '  $synth.SelectVoice($voice)',
      '  $synth.Rate = 0',
      '  $synth.SetOutputToWaveFile($path, $fmt)',
      `  $synth.Speak([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${Buffer.from(text, 'utf8').toString('base64')}')))`,
      '} finally { $synth.Dispose() }',
      'Write-Output "OK"',
    ].join('\r\n')
    const encoded = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(ps, 'utf8')]).toString('base64')
    const remoteScript = `${workDir}/${clipId}.ps1`
    const ssh = async (psCommand, timeout = 90000) => {
      const result = await exec('ssh', ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10', sapiHost, `powershell -NoProfile -Command "${psCommand}"`], { timeout })
      return String(result && result.stdout ? result.stdout : '')
    }
    const writeCommand = `[IO.Directory]::CreateDirectory('${workDir}') | Out-Null; [IO.File]::WriteAllBytes('${remoteScript}', [Convert]::FromBase64String('${encoded}'))`
    await ssh(writeCommand)
    await ssh(`& '${remoteScript}'`, 120000)
    const b64 = (await ssh(`[Convert]::ToBase64String([IO.File]::ReadAllBytes('${remoteFile}'))`)).trim()
    if (!b64) throw Object.assign(new Error('sapi produced no audio'), { code: 'provider_unavailable' })
    const buffer = Buffer.from(b64, 'base64')
    const info = parseWav(buffer)
    const pcm = readSamples(info, buffer)
    const aligned = alignSentences({ text, pcm, sampleRate: info.sampleRate, durationMs: info.durationMs })
    const file = dir ? path.join(dir, 'generated', `${clipId}.wav`) : path.join(generatedDir, `${clipId}.wav`)
    await mkdir(path.dirname(file), { recursive: true })
    await writeFile(file, buffer)
    const clip = {
      id: clipId,
      file: path.relative(dir || generatedDir, file).split(path.sep).join('/'),
      sha256: sha256(buffer),
      bytes: buffer.length,
      durationMs: Math.round(info.durationMs),
      voice: voiceName,
      rate: 0,
      provider: 'sapi',
      text,
      sentences: aligned.sentences,
      timelineMethod: aligned.method,
      format: wavFormatSummary(info),
    }
    return { ok: true, clip, file, bytes: buffer.length, contentType: 'audio/wav' }
  }

  /**
   * Edge TTS over the public websocket. Kept behind an env token because the
   * endpoint is not an official API; when it is unavailable (WSS filtered,
   * quota) the chain falls back to `asset`.
   */
  async function edgeProvider({ id, text, lang }) {
    const token = env.EDGE_TTS_TOKEN
    if (!token) return { ok: false, code: 'provider_unavailable', message: 'EDGE_TTS_TOKEN is not set' }
    if (typeof WebSocket !== 'function') return { ok: false, code: 'provider_unavailable', message: 'global WebSocket is unavailable' }
    if (!text || !text.trim()) return { ok: false, code: 'not_applicable', message: 'edge needs text' }
    const clipId = id || `gen-${sha256(text).slice(0, 10)}`
    // Voice and `xml:lang` come from the same language: a request-level `lang`
    // overrides the host's, otherwise the configured/default voice is used.
    const requestLang = normalizeLanguage(lang)
    const voice = config.edgeVoice || env.VOICE_EDGE_VOICE || (requestLang ? defaultVoices(requestLang).edge : edgeVoice)
    const langTag = requestLang || language
    const url = `wss://speech.platform.bing.com/consumer/speech/synthesize/readaloud/edge/v1?TrustedClientToken=${token}`
    const audio = await new Promise((resolve, reject) => {
      const chunks = []
      let settled = false
      const finish = error => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        try { socket.close() } catch { /* ignore */ }
        if (error) reject(error)
        else resolve(Buffer.concat(chunks))
      }
      const socket = new WebSocket(url)
      socket.binaryType = 'arraybuffer'
      const timer = setTimeout(() => finish(Object.assign(new Error('edge tts timed out'), { code: 'timeout' })), 30000)
      socket.onopen = () => {
        const ts = new Date().toISOString()
        socket.send(`X-Timestamp:${ts}\r\nContent-Type:application/json; charset=utf-8\r\nPath:speech.config\r\n\r\n{"context":{"synthesis":{"audio":{"metadataoptions":{"sentenceBoundaryEnabled":"false","wordBoundaryEnabled":"false"},"outputFormat":"audio-24khz-48kbitrate-mono-mp3"}}}}\r\n`)
        const ssml = buildSsml({ text, voice, lang: langTag })
        socket.send(`X-RequestId:${createHash('sha256').update(clipId).digest('hex').slice(0, 32)}\r\nContent-Type:application/ssml+xml\r\nX-Timestamp:${ts}Z\r\nPath:ssml\r\n\r\n${ssml}`)
      }
      socket.onmessage = event => {
        if (typeof event.data === 'string') {
          if (event.data.includes('Path:turn.end')) finish(null)
          return
        }
        const buffer = Buffer.from(event.data)
        const index = buffer.indexOf('Path:audio\r\n')
        if (index >= 0) chunks.push(buffer.subarray(index + 12))
      }
      socket.onerror = () => finish(Object.assign(new Error('edge websocket error'), { code: 'network' }))
      socket.onclose = () => finish(chunks.length ? null : Object.assign(new Error('edge socket closed without audio'), { code: 'network' }))
    })
    if (!audio || audio.length === 0) return { ok: false, code: 'network', message: 'edge returned no audio' }
    await mkdir(generatedDir, { recursive: true })
    const file = path.resolve(generatedDir, `${clipId}.mp3`)
    await writeFile(file, audio)
    const sentences = alignSentences({ text, pcm: null, sampleRate: 24000, durationMs: 0 }).sentences
      .map(sentence => ({ ...sentence, atSec: 0, endSec: 0 }))
    return {
      ok: true,
      clip: {
        id: clipId,
        file: path.relative(dir || generatedDir, file).split(path.sep).join('/'),
        sha256: sha256(audio),
        bytes: audio.length,
        durationMs: 0,
        voice,
        rate: 0,
        provider: 'edge',
        text,
        sentences,
        timelineMethod: 'unavailable-mp3',
        format: { container: 'mp3', codec: 'mp3', sampleRate: 24000, bitsPerSample: 0, channels: 1 },
      },
      file,
      bytes: audio.length,
      contentType: 'audio/mpeg',
    }
  }

  const providers = { asset: assetProvider, sapi: sapiProvider, edge: edgeProvider }

  async function resolve({ id, text, provider, voice, lang } = {}) {
    const order = providerOrder(provider || primary)
    const errors = []
    for (const name of order) {
      const started = Date.now()
      try {
        const result = await providers[name]({ id, text, voice, lang })
        if (result.ok) {
          return {
            ok: true,
            provider: name,
            fallbacks: errors,
            clip: result.clip,
            file: result.file,
            bytes: result.bytes,
            contentType: result.contentType,
            durationMs: result.clip.durationMs,
            sentences: result.clip.sentences,
            latencyMs: Date.now() - started,
          }
        }
        const code = result.code || 'provider_unavailable'
        errors.push({ provider: name, code, message: result.message || code })
        if (!RETRYABLE.has(code)) return { ok: false, code, errors, provider: name, latencyMs: Date.now() - started }
      } catch (error) {
        const code = classifyError(error)
        errors.push({ provider: name, code, message: String(error?.message || error) })
        if (!RETRYABLE.has(code)) return { ok: false, code, errors, provider: name, latencyMs: Date.now() - started }
      }
    }
    const last = errors[errors.length - 1]
    return { ok: false, code: last ? last.code : 'not_found', errors, provider: order[order.length - 1] }
  }

  async function synthesize({ text, id, provider, voice, lang } = {}) {
    if (!text || !String(text).trim()) return { ok: false, code: 'bad_request', message: 'text required' }
    return resolve({ id, text, provider: provider || primary, voice, lang })
  }

  async function read({ id, name } = {}) {
    if (!dir) return { ok: false, code: 'provider_unavailable', message: 'voice dir not configured' }
    let relative = safeRelative(name)
    let clip = null
    if (!relative && id) {
      const found = await findClip({ id })
      if (found) {
        relative = safeRelative(found.file)
        clip = found
      }
    }
    if (!relative) return { ok: false, code: 'not_found' }
    const file = path.resolve(dir, relative)
    if (!file.startsWith(path.resolve(dir) + path.sep)) return { ok: false, code: 'bad_request' }
    try {
      const bytes = await readFile(file)
      const integrity = clip && clip.sha256 ? sha256(bytes) === clip.sha256 : true
      return { ok: true, bytes, file, clip, contentType: contentTypeFor(file), integrity }
    } catch (error) {
      return { ok: false, code: classifyError(error), message: String(error?.message || error) }
    }
  }

  async function info() {
    const manifest = await loadManifest({ force: true })
    const clips = clipsOf(manifest)
    return {
      ok: Boolean(manifest),
      dir,
      provider: primary,
      language,
      providers: {
        asset: { available: Boolean(manifest && clips.length), clips: clips.length },
        // No host configured means the provider cannot run at all: report that
        // instead of claiming `available: true` (H12).
        sapi: { available: Boolean(sapiHost), host: sapiHost, voice: sapiVoice, workDir: sapiWorkDir, requires: 'ssh + PowerShell System.Speech' },
        edge: { available: Boolean(env.EDGE_TTS_TOKEN), voice: edgeVoice, tokenEnv: 'EDGE_TTS_TOKEN' },
      },
      manifest: manifest
        ? { runId: manifest.runId || null, generatedAt: manifest.generatedAt || null, clipCount: clips.length, format: manifest.format || null }
        : null,
    }
  }

  return {
    dir,
    provider: primary,
    loadManifest,
    list: async () => clipsOf(await loadManifest()),
    resolve,
    synthesize,
    read,
    info,
    providers: Object.keys(providers),
  }
}
