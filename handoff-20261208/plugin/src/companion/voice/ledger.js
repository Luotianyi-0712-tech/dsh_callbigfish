/**
 * Dialogue ledger — the small, durable state that makes her sound continuous.
 *
 * The companion used to regenerate every line from a single observation packet:
 * it never knew what it had just said, what the owner answered, or which topic
 * was still open. This ledger is the missing state:
 *
 *   - `recent`    the last few utterances (hers and the owner's), verbatim;
 *   - `threads`   1–3 open loops ("这男主会不会黑化"), with age;
 *   - `bits`      running jokes / callbacks ("管男主叫木头");
 *   - `mood`      the emotion of her last line, so the face can carry over;
 *   - `lastCall`  the last call, for "昨天你陪我看了…";
 *   - `mode`      watch | call | banter.
 *
 * It is deliberately tiny (≤ 2 KB), survives plugin restarts, and is rendered
 * into a compact `[你们刚才]` digest that the speech prompt reads. It never
 * stores tool output, file contents or secrets: only dialogue text.
 *
 * Time is injected (`now`) and persistence is atomic (tmp + rename) so tests
 * can run without a real clock or disk races.
 */

import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import path from 'node:path'

export const LEDGER_VERSION = 1

export const LEDGER_DEFAULTS = Object.freeze({
  maxRecent: 8,
  maxThreads: 3,
  maxBits: 5,
  retentionDays: 7,
  maxDigestChars: 600,
  threadTtlMin: 45,
  maxTextChars: 200,
  /** The same line said twice inside this window is a bug, not a callback. */
  duplicateWindowMs: 30_000,
  /** A user message this soon after her line counts as "he answered her". */
  replyWindowMs: 90_000,
})

const MODES = new Set(['watch', 'call', 'banter'])
const THREAD_ACTIONS = new Set(['open', 'continue', 'close', 'none'])
const DAY_MS = 24 * 60 * 60 * 1000
const MINUTE_MS = 60 * 1000

function finiteOr(value, fallback) {
  const number = Number(value)
  return Number.isFinite(number) ? number : fallback
}

function positiveOr(value, fallback) {
  const number = finiteOr(value, fallback)
  return number > 0 ? number : fallback
}

/** Harness-generated continuation/error text is not owner speech. */
export function isOwnerSpeech(value) {
  const text = typeof value === 'string' ? value : ''
  if (!text) return false
  if (/^任务异常终止|tool call aborted|Error: tool call aborted/i.test(text)) return false
  if (/"command"\s*:/.test(text) && /tool call|异常终止/.test(text)) return false
  return true
}

function textOf(value, max) {
  if (typeof value !== 'string') return ''
  const trimmed = value.replace(/\s+/g, ' ').trim()
  if (!trimmed) return ''
  return trimmed.length > max ? trimmed.slice(0, max) : trimmed
}

function modeOf(value, fallback = 'watch') {
  return MODES.has(value) ? value : fallback
}

/** `30 秒前` / `2 分钟前` / `1 小时前` / `昨天 23:10` / `3 天前`. */
export function relativeTime(at, now = Date.now()) {
  if (!Number.isFinite(at)) return ''
  const delta = Math.max(0, now - at)
  if (delta < 20_000) return '刚刚'
  if (delta < MINUTE_MS) return `${Math.max(1, Math.round(delta / 1000))} 秒前`
  if (delta < 60 * MINUTE_MS) return `${Math.max(1, Math.round(delta / MINUTE_MS))} 分钟前`
  if (delta < 6 * 60 * MINUTE_MS) return `${Math.max(1, Math.round(delta / (60 * MINUTE_MS)))} 小时前`
  const date = new Date(at)
  const pad = value => String(value).padStart(2, '0')
  const clock = `${pad(date.getHours())}:${pad(date.getMinutes())}`
  const today = new Date(now)
  const startOfToday = new Date(today.getFullYear(), today.getMonth(), today.getDate()).getTime()
  if (at >= startOfToday) return `今天 ${clock}`
  if (at >= startOfToday - DAY_MS) return `昨天 ${clock}`
  return `${Math.max(2, Math.round((now - at) / DAY_MS))} 天前`
}

function emptyState(now = Date.now()) {
  return {
    version: LEDGER_VERSION,
    updatedAt: now,
    mode: 'watch',
    mood: null,
    lastSpoken: null,
    lastUser: null,
    lastSilent: null,
    lastCall: null,
    recent: [],
    threads: [],
    bits: [],
    counters: { spoken: 0, userMessages: 0, silent: 0 },
  }
}

function normalizeEntries(list, limit, normalize) {
  if (!Array.isArray(list)) return []
  const out = []
  for (const entry of list) {
    const value = normalize(entry)
    if (value) out.push(value)
  }
  return out.slice(-limit)
}

function normalizeThread(entry) {
  if (!entry || typeof entry !== 'object') return null
  const topic = textOf(entry.topic, 24)
  if (!topic) return null
  return {
    id: typeof entry.id === 'string' && entry.id ? entry.id : `t-${textOf(topic, 12)}`,
    topic,
    openedAt: finiteOr(entry.openedAt, Date.now()),
    lastAt: finiteOr(entry.lastAt, Date.now()),
    mentions: Math.max(1, Math.round(finiteOr(entry.mentions, 1))),
  }
}

/** Normalize a persisted file. A torn/invalid ledger degrades to empty. */
export function normalizeLedger(raw, { now = Date.now, config = LEDGER_DEFAULTS } = {}) {
  const base = emptyState(now())
  if (!raw || typeof raw !== 'object' || raw.version !== LEDGER_VERSION) return base
  const cfg = { ...LEDGER_DEFAULTS, ...(config || {}) }
  const recent = normalizeEntries(raw.recent, cfg.maxRecent, entry => {
    if (!entry || typeof entry !== 'object') return null
    const text = textOf(entry.text, cfg.maxTextChars)
    if (!text) return null
    if (entry.role === 'user' && !isOwnerSpeech(text)) return null
    const role = entry.role === 'user' ? 'user' : 'her'
    return {
      role,
      text,
      at: finiteOr(entry.at, base.updatedAt),
      mode: modeOf(entry.mode, 'watch'),
      emotion: typeof entry.emotion === 'string' ? entry.emotion : null,
    }
  })
  const threads = normalizeEntries(raw.threads, cfg.maxThreads, normalizeThread)
  const bits = normalizeEntries(raw.bits, cfg.maxBits, entry => {
    if (!entry || typeof entry !== 'object') return null
    const text = textOf(entry.text, 20)
    if (!text) return null
    return { text, at: finiteOr(entry.at, base.updatedAt), uses: Math.max(1, Math.round(finiteOr(entry.uses, 1))) }
  })
  const lastSpoken = raw.lastSpoken && typeof raw.lastSpoken === 'object'
    ? {
      text: textOf(raw.lastSpoken.text, cfg.maxTextChars),
      at: finiteOr(raw.lastSpoken.at, base.updatedAt),
      mode: modeOf(raw.lastSpoken.mode, 'watch'),
      emotion: typeof raw.lastSpoken.emotion === 'string' ? raw.lastSpoken.emotion : null,
    }
    : null
  const rawLastUser = raw.lastUser && typeof raw.lastUser === 'object' && isOwnerSpeech(raw.lastUser.text)
    ? raw.lastUser
    : null
  const lastUser = rawLastUser
    ? {
      text: textOf(rawLastUser.text, cfg.maxTextChars),
      at: finiteOr(rawLastUser.at, base.updatedAt),
      sessionId: typeof rawLastUser.sessionId === 'string' ? rawLastUser.sessionId : null,
      repliedToHer: rawLastUser.repliedToHer === true,
      mode: modeOf(rawLastUser.mode, 'watch'),
    }
    : null
  const lastCall = raw.lastCall && typeof raw.lastCall === 'object'
    ? {
      at: finiteOr(raw.lastCall.at, 0),
      durationMs: Math.max(0, finiteOr(raw.lastCall.durationMs, 0)),
    }
    : null
  const mood = raw.mood && typeof raw.mood === 'object' && typeof raw.mood.emotion === 'string'
    ? {
      emotion: raw.mood.emotion,
      intensity: Math.max(0, Math.min(1, finiteOr(raw.mood.intensity, 0.5))),
      at: finiteOr(raw.mood.at, base.updatedAt),
    }
    : null
  return {
    ...base,
    updatedAt: finiteOr(raw.updatedAt, base.updatedAt),
    mode: modeOf(raw.mode, 'watch'),
    mood,
    lastSpoken: lastSpoken && lastSpoken.text ? lastSpoken : null,
    lastUser: lastUser && lastUser.text ? lastUser : null,
    lastSilent: raw.lastSilent && typeof raw.lastSilent === 'object'
      ? { at: finiteOr(raw.lastSilent.at, 0), reason: textOf(raw.lastSilent.reason, 40) }
      : null,
    lastCall,
    recent,
    threads,
    bits,
    counters: {
      spoken: Math.max(0, Math.round(finiteOr(raw.counters?.spoken, 0))),
      userMessages: Math.max(0, Math.round(finiteOr(raw.counters?.userMessages, 0))),
      silent: Math.max(0, Math.round(finiteOr(raw.counters?.silent, 0))),
    },
  }
}

function compactTopic(value) {
  return textOf(value, 24)
    .replace(/[「」『』"'“”‘’，。！？!?、；;：:\s]/g, '')
    .slice(0, 16)
}

function topicsMatch(a, b) {
  const left = compactTopic(a)
  const right = compactTopic(b)
  if (!left || !right) return false
  if (left === right) return true
  return left.length >= 2 && right.length >= 2 && (left.includes(right) || right.includes(left))
}

/**
 * @param {object} [options]
 * @param {string|null} [options.file] full path of the JSON ledger
 * @param {string|null} [options.dir] directory (a default file name is used)
 * @param {() => number} [options.now]
 * @param {object} [options.config]
 * @param {object|null} [options.logger]
 */
export function createDialogueLedger({
  file = null,
  dir = null,
  now = Date.now,
  config = {},
  logger = null,
} = {}) {
  const clock = typeof now === 'function' ? now : Date.now
  const cfg = { ...LEDGER_DEFAULTS, ...(config || {}) }
  const target = (() => {
    if (typeof file === 'string' && file.trim()) return path.resolve(file.trim())
    if (typeof dir === 'string' && dir.trim()) return path.resolve(dir.trim(), 'dialogue-ledger.json')
    return null
  })()

  let state = emptyState(clock())
  let dirty = false

  function warn(message) {
    try {
      logger?.warn?.(message)
    } catch {
      // A broken logger must never take the ledger down.
    }
  }

  function ensureDir() {
    if (!target) return
    mkdirSync(path.dirname(target), { recursive: true })
  }

  function load() {
    if (!target) return state
    try {
      const raw = readFileSync(target, 'utf8')
      state = normalizeLedger(JSON.parse(raw), { now: clock, config: cfg })
    } catch (error) {
      if (error && error.code !== 'ENOENT') {
        warn(`live2d voice: ledger unreadable (${String(error?.message || error)}); starting empty`)
      }
      state = emptyState(clock())
    }
    dirty = false
    return state
  }

  function prune(at = clock()) {
    const floor = at - cfg.retentionDays * DAY_MS
    state.recent = state.recent.filter(entry => entry.at >= floor)
    state.threads = state.threads.filter(entry => entry.lastAt >= floor)
    state.bits = state.bits.filter(entry => entry.at >= floor)
    if (state.lastSpoken && state.lastSpoken.at < floor) state.lastSpoken = null
    if (state.lastUser && state.lastUser.at < floor) state.lastUser = null
  }

  function write() {
    if (!target) {
      dirty = false
      return
    }
    try {
      ensureDir()
      const body = JSON.stringify(state, null, 2)
      if (Buffer.byteLength(body) > 32 * 1024) {
        // Defensive: a normal ledger is < 2 KB. Never let a bug write a huge file.
        warn('live2d voice: ledger exceeds 32 KB; trimming to the newest entries')
        state.recent = state.recent.slice(-cfg.maxRecent)
        state.threads = state.threads.slice(-cfg.maxThreads)
        state.bits = state.bits.slice(-cfg.maxBits)
      }
      const tmp = `${target}.${process.pid}.tmp`
      writeFileSync(tmp, JSON.stringify(state, null, 2), { mode: 0o600 })
      renameSync(tmp, target)
      try {
        chmodSync(target, 0o600)
      } catch {
        // Windows ignores POSIX modes; the file still lives under the user dir.
      }
      dirty = false
    } catch (error) {
      warn(`live2d voice: ledger write failed (${String(error?.message || error)})`)
    }
  }

  function commit(at = clock()) {
    state.updatedAt = at
    prune(at)
    dirty = true
    write()
    return snapshot()
  }

  function snapshot() {
    return JSON.parse(JSON.stringify(state))
  }

  function setMode(mode, { at } = {}) {
    const next = modeOf(mode)
    if (state.mode === next) return snapshot()
    state.mode = next
    return commit(Number.isFinite(at) ? at : clock())
  }

  function noteSpoken({ text = '', at, mode = null, emotion = null, thread = null, bit = null } = {}) {
    const stamp = Number.isFinite(at) ? at : clock()
    const clean = textOf(text, cfg.maxTextChars)
    if (!clean) return { ok: false, reason: 'empty' }
    const last = state.recent.filter(entry => entry.role === 'her').slice(-1)[0] || null
    if (last && last.text === clean && stamp - last.at < cfg.duplicateWindowMs) {
      return { ok: false, reason: 'duplicate' }
    }
    const entry = {
      role: 'her',
      text: clean,
      at: stamp,
      mode: modeOf(mode, state.mode),
      emotion: typeof emotion === 'string' ? emotion : null,
    }
    state.recent.push(entry)
    while (state.recent.length > cfg.maxRecent) state.recent.shift()
    state.lastSpoken = { text: clean, at: stamp, mode: entry.mode, emotion: entry.emotion }
    if (entry.emotion) {
      state.mood = { emotion: entry.emotion, intensity: 0.6, at: stamp }
    }
    if (thread) applyThread(thread, stamp)
    if (typeof bit === 'string' && bit.trim()) noteBit(bit, stamp)
    state.counters.spoken += 1
    commit(stamp)
    return { ok: true, entry: { ...entry } }
  }

  function noteUser({ text = '', at, sessionId = null, mode = null, isReply = null } = {}) {
    const stamp = Number.isFinite(at) ? at : clock()
    const clean = textOf(text, cfg.maxTextChars)
    if (!clean) return { ok: false, reason: 'empty' }
    if (!isOwnerSpeech(clean)) return { ok: false, reason: 'not-owner-speech' }
    const recentHer = state.lastSpoken
    const replied = typeof isReply === 'boolean'
      ? isReply
      : Boolean(recentHer && stamp >= recentHer.at && stamp - recentHer.at <= cfg.replyWindowMs)
    state.recent.push({ role: 'user', text: clean, at: stamp, mode: modeOf(mode, state.mode), emotion: null })
    while (state.recent.length > cfg.maxRecent) state.recent.shift()
    state.lastUser = {
      text: clean,
      at: stamp,
      sessionId: typeof sessionId === 'string' ? sessionId : null,
      repliedToHer: replied,
      mode: modeOf(mode, state.mode),
    }
    state.counters.userMessages += 1
    commit(stamp)
    return { ok: true, replied }
  }

  function noteSilent({ at, reason = 'director' } = {}) {
    const stamp = Number.isFinite(at) ? at : clock()
    state.lastSilent = { at: stamp, reason: textOf(reason, 40) || 'director' }
    state.counters.silent += 1
    commit(stamp)
    return { ok: true }
  }

  function noteCall({ at, durationMs = 0 } = {}) {
    const stamp = Number.isFinite(at) ? at : clock()
    if (!(durationMs >= 0)) return { ok: false, reason: 'bad-duration' }
    state.lastCall = { at: stamp, durationMs: Math.max(0, Math.round(durationMs)) }
    commit(stamp)
    return { ok: true }
  }

  function noteBit(value, at = clock()) {
    const clean = textOf(value, 20)
    if (!clean) return null
    const existing = state.bits.find(entry => topicsMatch(entry.text, clean))
    if (existing) {
      existing.uses += 1
      existing.at = at
      return existing
    }
    state.bits.push({ text: clean, at, uses: 1 })
    while (state.bits.length > cfg.maxBits) state.bits.shift()
    return state.bits[state.bits.length - 1]
  }

  function findThread(topic) {
    return state.threads.find(entry => topicsMatch(entry.topic, topic)) || null
  }

  function applyThread(thread, at = clock()) {
    if (!thread || typeof thread !== 'object') return null
    const action = THREAD_ACTIONS.has(thread.action) ? thread.action : 'none'
    if (action === 'none') return null
    const topic = textOf(thread.topic, 24)
    if (!topic) {
      // `continue` without a topic means "the most recent one".
      if (action === 'continue' && state.threads.length > 0) {
        const latest = state.threads[state.threads.length - 1]
        latest.lastAt = at
        latest.mentions += 1
        return latest
      }
      return null
    }
    if (action === 'close') {
      const found = findThread(topic)
      if (!found) return null
      state.threads = state.threads.filter(entry => entry !== found)
      return { closed: found.topic }
    }
    const found = findThread(topic)
    if (found) {
      found.lastAt = at
      found.mentions += 1
      return found
    }
    if (action === 'continue' && !found) {
      // Continuing a thread we never recorded: treat it as opening it.
    }
    const entry = {
      id: `t-${Math.abs(hashString(compactTopic(topic))).toString(36)}`,
      topic,
      openedAt: at,
      lastAt: at,
      mentions: 1,
    }
    state.threads.push(entry)
    if (state.threads.length > cfg.maxThreads) state.threads.shift()
    return entry
  }

  /** Open loops the caller can use without re-reading the digest. */
  function threads({ at = clock(), limit = cfg.maxThreads } = {}) {
    const floor = at - Math.max(1, finiteOr(cfg.threadTtlMin, 45)) * MINUTE_MS
    return state.threads
      .filter(entry => entry.lastAt >= floor)
      .slice(-limit)
      .map(entry => ({ ...entry }))
  }

  /**
   * The `[你们刚才]` block. Facts and verbatim quotes only; no summaries.
   *
   * @param {object} [options]
   * @param {number} [options.at]
   * @param {{active?:boolean, since?:number}|null} [options.call]
   * @param {number} [options.maxChars]
   */
  function digest({ at, call = null, maxChars = cfg.maxDigestChars } = {}) {
    const stamp = Number.isFinite(at) ? at : clock()
    prune(stamp)
    const lines = []

    if (call && call.active === true) {
      const since = Number.isFinite(call.since) ? call.since : stamp
      const minutes = Math.max(0, Math.round((stamp - since) / MINUTE_MS))
      lines.push(`[现在] 视频通话中，已经 ${minutes > 0 ? `${minutes} 分钟` : '刚开始'}`)
    }

    const hers = state.recent.filter(entry => entry.role === 'her').slice(-3)
    const owner = state.recent.filter(entry => entry.role === 'user').slice(-2)
    const lastHer = hers[hers.length - 1] || null
    const lastOwner = owner[owner.length - 1] || null
    // "He answered her" is the 90 s reply window set by noteUser, not mere
    // time ordering: a task instruction 8 minutes later is not a reply.
    const ownerAnsweredHer = Boolean(lastHer && lastOwner && state.lastUser?.repliedToHer === true && lastOwner.at >= lastHer.at)
    const sheAnsweredHim = Boolean(lastHer && lastOwner && lastHer.at > lastOwner.at)
    if (lastOwner && !ownerAnsweredHer) {
      // He spoke first; her line may be the answer to it. Show his words
      // before hers so the model sees the actual exchange order.
      lines.push(`- 主人刚才说：「${textOf(lastOwner.text, 60)}」（${relativeTime(lastOwner.at, stamp)}）`)
    }
    if (lastHer) {
      lines.push(`- 你${relativeTime(lastHer.at, stamp)}说：「${textOf(lastHer.text, 60)}」${sheAnsweredHim ? '（这是接他那句）' : ''}`)
      if (ownerAnsweredHer) {
        lines.push(`- 主人回你：「${textOf(lastOwner.text, 60)}」（他接了）`)
      } else if (lastOwner && lastOwner.at > lastHer.at) {
        lines.push(`- 主人后来说：「${textOf(lastOwner.text, 60)}」（${relativeTime(lastOwner.at, stamp)}，不是回你）`)
      }
      for (const earlier of hers.slice(0, -1).reverse()) {
        lines.push(`- 再往前你说：「${textOf(earlier.text, 40)}」（${relativeTime(earlier.at, stamp)}）`)
      }
    } else if (lastOwner) {
      lines.push(`- 主人刚才说：「${textOf(lastOwner.text, 60)}」（${relativeTime(lastOwner.at, stamp)}）`)
    }

    const liveThreads = threads({ at: stamp, limit: 2 })
    if (liveThreads.length > 0) {
      const parts = liveThreads.map(entry => `${entry.topic}（从 ${relativeTime(entry.openedAt, stamp)}开始）`)
      lines.push(`- 开着的话题：${parts.join('；')}`)
    }
    if (state.bits.length > 0) {
      const parts = state.bits.slice(-3).map(entry => `「${entry.text}」用过 ${entry.uses} 次`)
      lines.push(`- 你们的梗：${parts.join('；')}`)
    }
    if (state.lastCall && stamp - state.lastCall.at < cfg.retentionDays * DAY_MS) {
      const second = Math.max(0, Math.round(state.lastCall.durationMs / 1000))
      const minutes = Math.floor(second / 60)
      const rest = second % 60
      const length = minutes > 0 ? `${minutes} 分 ${String(rest).padStart(2, '0')} 秒` : `${rest} 秒`
      lines.push(`- 上次通话：${relativeTime(state.lastCall.at, stamp)}，聊了 ${length}`)
    }

    if (lines.length === 0) return ''
    const header = '[你们刚才]'
    const body = lines.join('\n')
    const full = `${header}\n${body}`
    if (full.length <= maxChars) return full
    // Cut on a line boundary so the block never ends mid-quote.
    let out = header
    for (const line of lines) {
      if (out.length + line.length + 1 > maxChars) break
      out += `\n${line}`
    }
    return out
  }

  function snapshot() {
    return {
      ...JSON.parse(JSON.stringify(state)),
      file: target,
      recentCount: state.recent.length,
      threadCount: state.threads.length,
      stale: !target,
    }
  }

  function close() {
    if (dirty) write()
    return snapshot()
  }

  // Load at construction so a resumed plugin starts with the same threads.
  load()

  return {
    noteSpoken,
    noteUser,
    noteSilent,
    noteCall,
    noteBit,
    setMode,
    applyThread,
    threads,
    digest,
    snapshot,
    close,
    get file() {
      return target
    },
    get mode() {
      return state.mode
    },
    get lastSpoken() {
      return state.lastSpoken ? { ...state.lastSpoken } : null
    },
    get lastUser() {
      return state.lastUser ? { ...state.lastUser } : null
    },
  }
}

function hashString(value) {
  let hash = 0
  for (let i = 0; i < value.length; i += 1) {
    hash = (hash << 5) - hash + value.charCodeAt(i)
    hash |= 0
  }
  return hash
}

/** Exposed for tests: a stable, small ledger without disk. */
export function memoryLedger({ now = Date.now, config = {} } = {}) {
  return createDialogueLedger({ now, config })
}
