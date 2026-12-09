/**
 * R2-P2 · WP-B · Screen vision backends (CONTRACT §9).
 *
 * One screen frame in, one short structured description out — or null. The
 * caller (screen-loop) treats null as "nothing to say" and never invents a
 * picture: every failure path (tool missing, exec error, timeout, unparseable
 * output) degrades to null.
 *
 * Three backends, in `auto` precedence order:
 *   tool     host registered `vision_analyze` (dsh-vision-plugin 1.4.0 shape:
 *            `{ path, question }` -> text content). Reused, not installed.
 *   command  an external helper configured as `command` with `{file}`.
 *   llm      `ctx.attachments.saveImage` + `ctx.llm.stream` image block.
 *            NOTE: the attachment store PERSISTS the frame, so `auto` never
 *            selects this backend; it needs an explicit `backend: 'llm'`.
 *
 * Contract (frozen):
 *   createVision({ ctx, config, logger, now }) ->
 *     { available(), backend(), analyze(input) }
 *   input = { jpegBase64, width, height, foreground, music, at }
 *   result = null | { scene, comment, intensity, gist, gistShort }
 *
 * Temp JPEGs live in os.tmpdir() under an ASCII name and are removed in a
 * `finally` block — no frame bytes are retained by this module.
 *
 * Research provenance (both MIT, reused as interface reference only):
 *   dsh-vision-plugin 1.4.0 `lib/engine.js` (vision_analyze tool contract,
 *   MIT © 2026 Xin Zhang) and dsh-pet-watch 0.3.2 `watch_loop.py`
 *   (`parse_reply` tolerance for fences/bare sentences, MIT © learner202699).
 */

import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { promises as fsp } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { normalizeScene } from './scene-policy.js'
import { resolveLanguage } from '../../shared/language.js'
import { raceTimeout } from '../shared/util/async.js'

const BACKENDS = new Set(['auto', 'tool', 'command', 'llm', 'off'])
const DATA_URL = /^data:image\/jpe?g;base64,/i
const MAX_COMMENT = 120
const MAX_GIST = 60
const MAX_CLI_OUTPUT = 1024 * 1024
const TIMEOUT = Symbol('vision-timeout')

const DEFAULT_PROMPT = [
  '你是趴在主人桌面上的 Q 版小鲸鱼「大肥鱼」，负责瞄一眼这一帧画面，说一句具体的短话。',
  '只描述这一帧，不猜剧情、不预告后面会发生什么。',
  '返回严格 JSON：{"scene":"...","comment":"...","intensity":5,"gist":"..."}',
  '- scene 只能是 comedy|sad|thriller|action|romance|game|study|coding|music|unknown 之一；',
  '- comment ≤80 字，说画面里正在发生的事，不要「你在看视频」这种空话；',
  '- intensity 是 0–10 的整数：0=静态页面/菜单，5=普通，10=高能画面；',
  '- gist ≤60 字，写这一帧在发生什么，留给下一轮的你看。',
  '只输出这个 JSON，不要解释、不要代码围栏。',
].join('\n')

/** H29: the same vision contract, in the companion's language. */
const DEFAULT_PROMPT_EN = [
  'You are the chibi whale "Da Fei Yu" perched on the owner\'s desktop. Glance at this frame and say one concrete, short line.',
  'Describe only this frame. Do not guess the plot or foreshadow what happens next.',
  'Return strict JSON: {"scene":"...","comment":"...","intensity":5,"gist":"..."}',
  '- scene must be one of comedy|sad|thriller|action|romance|game|study|coding|music|unknown;',
  '- comment <= 80 characters; say what is happening, not "you are watching a video";',
  '- intensity is an integer 0-10: 0=static page/menu, 5=ordinary, 10=high-energy;',
  '- gist <= 60 characters; what is happening in this frame, for the next turn.',
  'Output only that JSON, no prose and no code fence.',
].join('\n')

function sectionOf(config, key) {
  if (config && typeof config === 'object' && !Array.isArray(config) && config[key] && typeof config[key] === 'object') {
    return config[key]
  }
  return config && typeof config === 'object' && !Array.isArray(config) ? config : {}
}

function cleanBase64(value) {
  const raw = typeof value === 'string' ? value.trim() : ''
  return DATA_URL.test(raw) ? raw.slice(raw.indexOf(',') + 1) : raw
}

function textOf(value, max) {
  if (typeof value !== 'string') return ''
  return value.replace(/\s+/g, ' ').trim().slice(0, max)
}

function clampIntensity(value) {
  const n = typeof value === 'string' && value.trim() !== '' ? Number(value.trim()) : Number(value)
  if (!Number.isFinite(n)) return 5
  return Math.max(0, Math.min(10, Math.round(n)))
}

/** First balanced `{...}` object in text (tolerates prose on both sides). */
export function firstJsonObject(text) {
  const start = String(text || '').indexOf('{')
  if (start < 0) return null
  let depth = 0
  let inString = false
  let escaped = false
  for (let i = start; i < text.length; i += 1) {
    const ch = text[i]
    if (inString) {
      if (escaped) escaped = false
      else if (ch === '\\') escaped = true
      else if (ch === '"') inString = false
      continue
    }
    if (ch === '"') { inString = true; continue }
    if (ch === '{') depth += 1
    else if (ch === '}') {
      depth -= 1
      if (depth === 0) return text.slice(start, i + 1)
    }
  }
  return null
}

/** Strip the `[vision] provider/model analyzed …` header and code fences. */
function cleanReply(raw) {
  let out = String(raw || '').trim()
  out = out.replace(/^\[vision\][^\n]*\n+/, '')
  out = out.replace(/^```(?:json|JSON)?\s*/, '').replace(/```\s*$/, '')
  return out.trim()
}

function parsedFromObject(obj) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null
  const comment = textOf(obj.comment, MAX_COMMENT) || null
  const gist = textOf(obj.gist, MAX_GIST)
  if (!comment && !gist) return null
  const finalGist = gist || textOf(comment, MAX_GIST)
  return {
    scene: normalizeScene(obj.scene),
    comment,
    intensity: clampIntensity(obj.intensity),
    gist: finalGist,
    gistShort: finalGist.slice(0, 24),
  }
}

/**
 * Parse one VLM reply. Tolerates code fences, leading/trailing prose, a bare
 * sentence, and `[vision]` tool headers. `allowBare=false` (command backend)
 * demands a JSON object, because arbitrary stderr-ish prose is not a picture.
 */
export function parseVisionReply(raw, { allowBare = true } = {}) {
  const text = cleanReply(raw)
  if (!text) return null

  const candidates = []
  const fenced = /```(?:json|JSON)?\s*([\s\S]*?)```/.exec(text)
  if (fenced?.[1]) candidates.push(fenced[1])
  candidates.push(text)

  let sawBrace = false
  for (const candidate of candidates) {
    const body = firstJsonObject(candidate)
    if (!body) continue
    sawBrace = true
    try {
      const parsed = parsedFromObject(JSON.parse(body))
      if (parsed) return parsed
    } catch {
      // keep trying other candidates, then fall through
    }
  }
  if (sawBrace || !allowBare) return null

  // Bare sentence: the model answered in prose. Keep it as the comment but do
  // not invent a scene or an intensity reading beyond the neutral default.
  const comment = textOf(text, MAX_COMMENT)
  if (!comment) return null
  const gist = textOf(comment, MAX_GIST)
  return {
    scene: 'unknown',
    comment,
    intensity: 5,
    gist,
    gistShort: gist.slice(0, 24),
  }
}

/** Concatenate the text blocks of a `tools.execute` result. */
function resultText(result) {
  if (!result || result.isError) return ''
  const blocks = Array.isArray(result.content) ? result.content : []
  const parts = []
  for (const block of blocks) {
    if (block && block.type === 'text' && typeof block.text === 'string') parts.push(block.text)
  }
  if (parts.length) return parts.join('\n').trim()
  if (typeof result.value === 'string') return result.value.trim()
  if (result.value && typeof result.value.description === 'string') return result.value.description.trim()
  return ''
}

function quoteArg(file) {
  return `"${String(file).replace(/"/g, '\\"')}"`
}

async function writeTempJpeg(jpegBase64) {
  const name = `fatfish-vision-${randomBytes(8).toString('hex')}.jpg`
  const file = path.join(os.tmpdir(), name)
  await fsp.writeFile(file, Buffer.from(jpegBase64, 'base64'))
  return file
}

async function removeTemp(file) {
  if (!file) return
  try {
    await fsp.unlink(file)
  } catch {
    // A missing temp file is fine; the next sample gets a fresh one.
  }
}

/**
 * @param {object} [options]
 * @param {object|null} [options.ctx] host context (`tools`, `llm`, `attachments`)
 * @param {object} [options.config] `vision` section or the whole companion config
 * @param {object} [options.logger]
 * @param {() => number} [options.now]
 * @param {Function} [options.spawnImpl] test seam for the command backend
 */
export function createVision({
  ctx = null,
  config = {},
  logger = null,
  now = Date.now,
  spawnImpl = spawn,
} = {}) {
  const cfg = sectionOf(config, 'vision')
  const configured = typeof cfg.backend === 'string' && BACKENDS.has(cfg.backend) ? cfg.backend : 'auto'
  const toolName = typeof cfg.toolName === 'string' && cfg.toolName.trim() ? cfg.toolName.trim() : 'vision_analyze'
  const command = typeof cfg.command === 'string' ? cfg.command.trim() : ''
  const timeoutMs = Number.isFinite(cfg.timeoutMs) && cfg.timeoutMs > 0 ? cfg.timeoutMs : 20000
  const model = typeof cfg.model === 'string' && cfg.model.trim() ? cfg.model.trim() : null
  const provider = typeof cfg.provider === 'string' && cfg.provider.trim() ? cfg.provider.trim() : null
  // H29: the prompt language follows the companion language unless the host
  // supplies its own prompt. Chinese stays the default for the existing persona.
  const language = resolveLanguage({ configured: cfg.language || config.language })
  const promptForLanguage = language === 'en' ? DEFAULT_PROMPT_EN : DEFAULT_PROMPT
  const basePrompt = typeof cfg.prompt === 'string' && cfg.prompt.trim() ? cfg.prompt.trim() : promptForLanguage

  let callSeq = 0
  let calls = 0
  let failures = 0
  let lastError = null

  function hasTool() {
    try {
      const schemas = ctx?.tools?.schemas?.()
      if (Array.isArray(schemas) && schemas.some(schema => schema && schema.name === toolName)) return true
      if (typeof ctx?.tools?.get === 'function') return Boolean(ctx.tools.get(toolName))
    } catch {
      // A tools service that is not ready is simply "no tool backend".
    }
    return false
  }

  function hasLlm() {
    try {
      return Boolean(ctx?.llm && typeof ctx.llm.stream === 'function'
        && ctx?.attachments && typeof ctx.attachments.saveImage === 'function')
    } catch {
      // A service that is not attached yet must read as "unavailable", not
      // throw: the failure used to swallow the whole diagnostics snapshot.
      return false
    }
  }

  function backend() {
    if (configured !== 'auto') return configured
    if (hasTool()) return 'tool'
    if (command) return 'command'
    // CONTRACT §9 is explicit that `auto` must NOT pick the llm backend: an
    // attachment-library image is persisted, so the privacy-sensitive route is
    // opt-in only (`backend: 'llm'`). Without tool/command the screen layer
    // degrades to "observe nothing" rather than silently storing frames.
    return 'off'
  }

  function available() {
    const b = backend()
    if (b === 'tool') return hasTool()
    if (b === 'command') return Boolean(command)
    if (b === 'llm') return hasLlm()
    return false
  }

  function noteFailure(reason) {
    failures += 1
    lastError = reason
    logger?.warn?.(`vision: ${reason}`)
  }

  function buildQuestion(input) {
    const parts = [basePrompt]
    const foreground = input?.foreground
    if (foreground && typeof foreground === 'object' && textOf(foreground.title, 120)) {
      const proc = textOf(foreground.process, 60)
      parts.push(`当前前台窗口：${proc ? `${proc} — ` : ''}${textOf(foreground.title, 120)}`)
    }
    const music = input?.music
    if (music && typeof music === 'object' && textOf(music.title, 120)) {
      const artist = textOf(music.artist, 80)
      parts.push(`主人正在放：${textOf(music.title, 120)}${artist ? ` — ${artist}` : ''}（${textOf(music.status, 20) || 'unknown'}）`)
    }
    return parts.join('\n\n')
  }

  async function analyzeWithTool(file, question) {
    const tools = ctx?.tools
    if (!tools || typeof tools.execute !== 'function') return null
    const controller = typeof AbortController === 'function' ? new AbortController() : null
    callSeq += 1
    let pending
    try {
      pending = tools.execute({
        callId: `fatfish-vision-${callSeq}`,
        name: toolName,
        arguments: { path: file, question },
        ...(controller ? { signal: controller.signal } : {}),
      })
    } catch (error) {
      noteFailure(`tool execute threw: ${String(error?.message || error)}`)
      return null
    }
    let result
    try {
      result = await raceTimeout(pending, timeoutMs, TIMEOUT)
    } catch (error) {
      noteFailure(`tool ${toolName} failed: ${String(error?.message || error)}`)
      return null
    }
    if (result === TIMEOUT) {
      try { controller?.abort() } catch { /* best effort */ }
      noteFailure(`tool ${toolName} timed out after ${timeoutMs}ms`)
      return null
    }
    if (!result || result.isError) {
      const error = result?.error ?? null
      noteFailure(`tool ${toolName} failed: ${String(error?.info?.code || error?.code || error?.message || 'error')}`)
      return null
    }
    const parsed = parseVisionReply(resultText(result))
    if (!parsed) noteFailure(`tool ${toolName} returned unparseable output`)
    return parsed
  }

  function analyzeWithCommand(file) {
    if (!command) return Promise.resolve(null)
    const quoted = quoteArg(file)
    const rendered = /"{file}"|'{file}'|\{file\}/.test(command)
      ? command.replace(/"{file}"|'{file}'|\{file\}/g, quoted)
      : `${command} ${quoted}`
    return new Promise(resolve => {
      let child
      try {
        // `question` cannot be passed through a shell safely on every platform;
        // the command contract is path-in, JSON-out.
        child = spawnImpl(rendered, { shell: true, windowsHide: true })
      } catch (error) {
        noteFailure(`command spawn failed: ${String(error?.message || error)}`)
        resolve(null)
        return
      }
      if (!child || typeof child.on !== 'function') {
        resolve(null)
        return
      }
      let stdout = ''
      let stderr = ''
      let finished = false
      const finish = value => {
        if (finished) return
        finished = true
        clearTimeout(timer)
        resolve(value)
      }
      const timer = setTimeout(() => {
        try { child.kill?.() } catch { /* already gone */ }
        noteFailure(`command timed out after ${timeoutMs}ms`)
        finish(null)
      }, Math.max(1, timeoutMs))
      child.stdout?.on?.('data', chunk => {
        stdout += String(chunk)
        if (stdout.length > MAX_CLI_OUTPUT) {
          try { child.kill?.() } catch { /* already gone */ }
          noteFailure('command output exceeded the 1 MiB cap')
          finish(null)
        }
      })
      child.stderr?.on?.('data', chunk => { stderr = (stderr + String(chunk)).slice(-2000) })
      child.on('error', error => {
        noteFailure(`command error: ${String(error?.message || error)}`)
        finish(null)
      })
      child.on('close', code => {
        if (code !== 0) {
          noteFailure(`command exited ${code}${stderr ? `: ${stderr.trim().slice(0, 200)}` : ''}`)
          finish(null)
          return
        }
        const parsed = parseVisionReply(stdout, { allowBare: false })
        if (!parsed) noteFailure('command stdout was not a usable JSON object')
        finish(parsed)
      })
    })
  }

  // The configured vision model may be text-only; DSH projects images to a
  // placeholder for such routes, which makes the JSON answer unparseable.
  // Resolve an image-capable model on the same provider once, from the host
  // catalog, and use it for the frame call.
  let resolvedVisionModel = null
  let resolvedAt = 0
  async function pickVisionModel() {
    const llm = ctx?.llm
    const configuredModel = model || null
    if (!llm || typeof llm.listModels !== 'function' || !provider) return configuredModel
    const now = Date.now()
    if (resolvedVisionModel && now - resolvedAt < 5 * 60_000) return resolvedVisionModel
    try {
      const models = await llm.listModels(provider)
      const list = Array.isArray(models) ? models : []
      const configured = list.find(entry => entry && entry.id === configuredModel)
      const supportsImage = entry => Array.isArray(entry?.inputModalities) && entry.inputModalities.includes('image')
      if (configured && supportsImage(configured)) {
        resolvedVisionModel = configuredModel
      } else {
        const capable = list.filter(supportsImage)
        const preferred = capable.find(entry => /flash|gemini|vision|vl/i.test(String(entry.id || ''))) || capable[0]
        if (preferred && preferred.id) {
          resolvedVisionModel = String(preferred.id)
          logger?.warn?.(`live2d vision: configured model "${configuredModel || 'unset'}" is text-only; using "${resolvedVisionModel}" for screen frames`)
        } else {
          resolvedVisionModel = configuredModel
        }
      }
    } catch (error) {
      logger?.warn?.(`live2d vision: model capability lookup failed (${String(error?.message || error)})`)
      resolvedVisionModel = configuredModel
    }
    resolvedAt = now
    return resolvedVisionModel
  }

  async function analyzeWithLlm(jpegBase64, question) {
    const attachments = ctx?.attachments
    const llm = ctx?.llm
    if (!attachments || typeof attachments.saveImage !== 'function' || !llm || typeof llm.stream !== 'function') return null
    const controller = typeof AbortController === 'function' ? new AbortController() : null
    let reference
    try {
      reference = await attachments.saveImage({
        data: Buffer.from(jpegBase64, 'base64'),
        mediaType: 'image/jpeg',
        name: `fatfish-vision-${Date.now().toString(36)}.jpg`,
      })
    } catch (error) {
      noteFailure(`attachment save failed: ${String(error?.message || error)}`)
      return null
    }
    const collect = (async () => {
      let text = ''
      const chosenModel = await pickVisionModel()
      const stream = llm.stream({
        ...(provider ? { provider } : {}),
        ...(chosenModel ? { model: chosenModel } : {}),
        messages: [{
          role: 'user',
          content: [
            { type: 'image', attachment: reference },
            { type: 'text', text: question },
          ],
        }],
        ...(controller ? { signal: controller.signal } : {}),
      })
      for await (const chunk of stream) {
        if (chunk && chunk.type === 'text-delta' && typeof chunk.text === 'string') text += chunk.text
      }
      return text
    })()
    let text
    try {
      text = await raceTimeout(collect, timeoutMs, TIMEOUT)
    } catch (error) {
      noteFailure(`llm backend failed: ${String(error?.message || error)}`)
      return null
    }
    if (text === TIMEOUT) {
      try { controller?.abort() } catch { /* best effort */ }
      noteFailure(`llm backend timed out after ${timeoutMs}ms`)
      return null
    }
    const parsed = parseVisionReply(text)
    if (!parsed) noteFailure('llm backend returned unparseable output')
    return parsed
  }

  /**
   * Analyze one frame. Always resolves; null means "no usable reading" and the
   * caller must skip the sample rather than fabricate one.
   */
  async function analyze(input) {
    const jpegBase64 = cleanBase64(input?.jpegBase64)
    if (!jpegBase64) {
      noteFailure('analyze called without jpegBase64')
      return null
    }
    const b = backend()
    if (!available()) {
      noteFailure(`vision backend "${b}" is unavailable`)
      return null
    }
    calls += 1
    const question = buildQuestion(input)
    let file = null
    try {
      if (b === 'tool') {
        file = await writeTempJpeg(jpegBase64)
        return await analyzeWithTool(file, question)
      }
      if (b === 'command') {
        file = await writeTempJpeg(jpegBase64)
        return await analyzeWithCommand(file)
      }
      if (b === 'llm') return await analyzeWithLlm(jpegBase64, question)
      return null
    } catch (error) {
      noteFailure(`analyze failed: ${String(error?.message || error)}`)
      return null
    } finally {
      // The frame is on disk only for the duration of the model call.
      await removeTemp(file)
    }
  }

  return {
    available,
    backend,
    analyze,
    /** Diagnostics for the panel/tests; not part of the frozen return shape. */
    snapshot: () => ({ backend: backend(), available: available(), configured, calls, failures, lastError, at: now() }),
  }
}
