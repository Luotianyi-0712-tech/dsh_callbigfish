/**
 * R10 P2-B · call state machine + records (host is the only clock).
 *
 * States: `idle → ringing → active → ended` (`missed` is an ended flag).
 * Every transition publishes one `{type:'call', data:{call}}` frame on the
 * shared cue bus, so the desktop SSE stage and the Web poller see the same
 * truth. Duration is always `now - startedAt` on the host; clients render the
 * host's `startedAt`/`serverTime` and never accumulate their own seconds.
 *
 * Records live in `<stateDir>/calls.jsonl` (append-only, 500 records / 90 days,
 * compacted in place when either bound is exceeded) and carry a 3-line template
 * summary (≤120 chars) generated in the same request as the hangup.
 *
 * Contract: CONTRACTS-P2P3.md §P2-B.
 */

import {
  chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync,
} from 'node:fs'
import path from 'node:path'

export const CALL_RECORD_LIMIT = 500
export const CALL_RECORD_MAX_AGE_MS = 90 * 24 * 60 * 60 * 1000
/** §P2-B: an unanswered ring auto-ends as missed after 20 s. */
export const CALL_RING_TIMEOUT_MS = 20_000
/** Keep the ended summary on screen for a minute, then return to idle. */
export const CALL_AUTO_IDLE_MS = 60_000
/**
 * AC/owner rule: any normal call of at least 1 s gets an automatic summary, and an
 * unanswered ring does too (with an explicit "未接来电" line). Only an abnormal
 * end (`endReason:'error'`) may leave `summary:null`.
 */
export const CALL_SUMMARY_MIN_MS = 1000
const SUMMARY_MAX_CHARS = 120

function text(value, max = 200) {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (!trimmed) return null
  return trimmed.length > max ? trimmed.slice(0, max) : trimmed
}

/** `723000` -> `12 分 03 秒` (hours only when needed). */
export function formatCallDuration(ms) {
  const total = Math.max(0, Math.floor((Number(ms) || 0) / 1000))
  const hours = Math.floor(total / 3600)
  const minutes = Math.floor((total % 3600) / 60)
  const seconds = total % 60
  const pad = value => String(value).padStart(2, '0')
  if (hours > 0) return `${hours} 小时 ${pad(minutes)} 分`
  if (minutes > 0) return `${minutes} 分 ${pad(seconds)} 秒`
  return `${seconds} 秒`
}

/**
 * The 3-line template summary (§P2-B "可为模板，不接 LLM").
 * Returns `{at, text}` or null when the call is too short to be worth one.
 */
export function buildCallSummary({
  title = null,
  model = null,
  reasoningEffort = null,
  durationMs = 0,
  caller = 'user',
  missed = false,
} = {}, { at = Date.now(), minMs = CALL_SUMMARY_MIN_MS } = {}) {
  const who = text(title, 60) || '这条会话'
  if (missed === true) {
    // An unanswered ring is still a call event: summarize it explicitly.
    const missing = ['未接来电：「' + who + '」', '响了 20 秒没有接起来', '通话未接通，已记录。']
    const textValue = missing.join('\n')
    return { at, text: textValue.length > SUMMARY_MAX_CHARS ? textValue.slice(0, SUMMARY_MAX_CHARS) : textValue }
  }
  if (!Number.isFinite(durationMs) || durationMs < minMs) return null
  const line1 = caller === 'companion' ? `她打来陪了你 ${formatCallDuration(durationMs)}。` : `和「${who}」聊了 ${formatCallDuration(durationMs)}。`
  const bits = []
  if (text(model, 80)) bits.push(`模型 ${text(model, 80)}`)
  if (text(reasoningEffort, 40)) bits.push(`思考 ${text(reasoningEffort, 40)}`)
  const line2 = bits.length ? bits.join(' · ') : '陪伴通话'
  const line3 = '通话已记录。'
  const joined = [line1, line2, line3].join('\n')
  return {
    at,
    text: joined.length > SUMMARY_MAX_CHARS ? joined.slice(0, SUMMARY_MAX_CHARS) : joined,
  }
}

/** One JSONL record shape (v1). `summary` is null when none was generated. */
export function callRecordOf(call, context = {}, summary = null) {
  return {
    v: 1,
    callId: call.callId,
    caller: call.caller === 'companion' ? 'companion' : 'user',
    sessionId: call.sessionId,
    title: text(context.title, 120) || null,
    host: text(context.hostId, 120) || null,
    model: text(context.model, 120) || null,
    reasoningEffort: text(context.reasoningEffort, 40) || null,
    startedAt: call.startedAt,
    endedAt: call.endedAt,
    durationMs: call.durationMs,
    endReason: call.endReason,
    missed: call.missed === true,
    summary: summary && typeof summary.text === 'string' ? { at: summary.at, text: summary.text } : null,
  }
}

function resolveStateDir(stateDir) {
  const raw = typeof stateDir === 'string' && stateDir.trim() ? stateDir.trim() : ''
  if (!raw) return null
  let expanded = raw
  if (expanded === '~' || expanded.startsWith('~/')) {
    expanded = path.join(process.env.HOME || process.env.USERPROFILE || '', expanded.slice(1))
  }
  expanded = expanded.replace(/%([^%]+)%/g, (match, name) => {
    const value = process.env[name]
    return typeof value === 'string' && value ? value : match
  })
  return path.resolve(expanded)
}

function parseLines(raw) {
  const out = []
  for (const line of String(raw || '').split('\n')) {
    const trimmed = line.trim()
    if (!trimmed) continue
    try {
      const value = JSON.parse(trimmed)
      if (value && typeof value === 'object' && typeof value.callId === 'string') out.push(value)
    } catch {
      // A torn line (host killed mid-append) is skipped, never fatal.
    }
  }
  return out
}

/**
 * @param {object} options
 * @param {object|null} [options.bus] W1 cue bus (`publish` gets the call frame)
 * @param {string} [options.stateDir] `calls.jsonl` lives here
 * @param {object|null} [options.sessionService] resolves the bound session
 * @param {Function} [options.resolveSession] `(sessionId) => session|null`
 * @param {Function} [options.now]
 * @param {number} [options.ringTimeoutMs]
 * @param {number} [options.autoIdleMs]
 * @param {number} [options.recordLimit]
 * @param {number} [options.summaryMinMs]
 * @param {object} [options.logger]
 */
export function createCallService({
  bus = null,
  stateDir = null,
  sessionService = null,
  resolveSession = null,
  now = () => Date.now(),
  ringTimeoutMs = CALL_RING_TIMEOUT_MS,
  autoIdleMs = CALL_AUTO_IDLE_MS,
  recordLimit = CALL_RECORD_LIMIT,
  summaryMinMs = CALL_SUMMARY_MIN_MS,
  logger = null,
} = {}) {
  const dir = resolveStateDir(stateDir)
  const file = dir ? path.join(dir, 'calls.jsonl') : null
  const limit = Number.isInteger(recordLimit) && recordLimit > 0 ? recordLimit : CALL_RECORD_LIMIT
  const ringMs = Number.isFinite(ringTimeoutMs) && ringTimeoutMs >= 50 ? Math.floor(ringTimeoutMs) : CALL_RING_TIMEOUT_MS
  const idleMs = Number.isFinite(autoIdleMs) && autoIdleMs > 0 ? Math.floor(autoIdleMs) : 0

  let phase = 'idle'
  let callId = null
  let sessionId = null
  let startedAt = null
  let ringingAt = null
  let endedAt = null
  let endReason = null
  let missed = false
  let summary = null
  let caller = 'user'
  let context = {}
  let ringTimer = null
  let idleTimer = null
  let recordsCache = null
  let missedAckedAt = 0

  function readRecords({ force = false } = {}) {
    if (recordsCache && !force) return recordsCache
    if (!file) return (recordsCache = [])
    try {
      recordsCache = parseLines(readFileSync(file, 'utf8'))
    } catch (error) {
      if (error && error.code !== 'ENOENT') logger?.warn?.(`live2d-fatfish: calls.jsonl unreadable (${String(error?.message || error)})`)
      recordsCache = []
    }
    return recordsCache
  }

  function prune(records) {
    const cutoff = now() - CALL_RECORD_MAX_AGE_MS
    const fresh = records.filter(record => Number.isFinite(record.endedAt) && record.endedAt >= cutoff)
    return fresh.length > limit ? fresh.slice(fresh.length - limit) : fresh
  }

  function persist(records) {
    if (!file) return
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 })
      const body = records.map(record => JSON.stringify(record)).join('\n')
      const temp = `${file}.${process.pid}.tmp`
      writeFileSync(temp, body ? `${body}\n` : '', { mode: 0o600 })
      try { chmodSync(temp, 0o600) } catch {}
      renameSync(temp, file)
    } catch (error) {
      logger?.warn?.(`live2d-fatfish: calls.jsonl not written (${String(error?.message || error)})`)
    }
  }

  function appendRecord(record) {
    const records = [...readRecords(), record]
    const pruned = prune(records)
    recordsCache = pruned
    persist(pruned)
    return record
  }

  function durationMs() {
    if (phase === 'active' && Number.isFinite(startedAt)) return Math.max(0, now() - startedAt)
    if (Number.isFinite(endedAt) && Number.isFinite(startedAt)) return Math.max(0, endedAt - startedAt)
    return 0
  }

  /** Wire shape: contract §P2-A projection `call` + the record-relevant extras. */
  function snapshot() {
    return {
      state: phase,
      callId,
      sessionId,
      since: Number.isFinite(startedAt) ? startedAt : (Number.isFinite(ringingAt) ? ringingAt : null),
      startedAt,
      endedAt,
      durationMs: durationMs(),
      endReason,
      missed,
      summary,
      caller,
      title: context.title || null,
      model: context.model || null,
      reasoningEffort: context.reasoningEffort || null,
      serverTime: now(),
    }
  }

  function publish() {
    try {
      bus?.publish?.({ type: 'call', data: { call: snapshot() } })
    } catch (error) {
      logger?.warn?.(`live2d-fatfish: call frame not published (${String(error?.message || error)})`)
    }
  }

  function clearTimers() {
    if (ringTimer) {
      clearTimeout(ringTimer)
      ringTimer = null
    }
    if (idleTimer) {
      clearTimeout(idleTimer)
      idleTimer = null
    }
  }

  function boundSessionId() {
    return sessionService?.binding?.sessionId || null
  }

  async function resolve(id) {
    if (!id) return null
    if (typeof resolveSession === 'function') {
      try {
        return await resolveSession(id)
      } catch {
        return null
      }
    }
    if (sessionService && typeof sessionService.resolveSession === 'function') {
      try {
        return await sessionService.resolveSession(id)
      } catch {
        return null
      }
    }
    if (sessionService && typeof sessionService.current === 'function') {
      try {
        const result = await sessionService.current()
        if (result?.session && result.session.sessionId === id) return result.session
      } catch {
        return null
      }
    }
    return null
  }

  function scheduleAutoIdle() {
    clearTimers()
    if (!idleMs) return
    idleTimer = setTimeout(() => {
      idleTimer = null
      if (phase !== 'ended') return
      phase = 'idle'
      callId = null
      sessionId = null
      startedAt = null
      ringingAt = null
      endedAt = null
      endReason = null
      missed = false
      summary = null
      caller = 'user'
      context = {}
      publish()
    }, idleMs)
    if (typeof idleTimer.unref === 'function') idleTimer.unref()
  }

  function reasonOrNull(value) {
    return typeof value === 'string' ? value : null
  }

  /** §P2-B: `POST /call {action:'start', sessionId?}`. */
  async function start({ sessionId: requested = null, source = 'user' } = {}) {
    if (phase === 'active' || phase === 'ringing') {
      return { ok: false, reason: 'call-in-progress', status: 409, call: snapshot() }
    }
    const id = text(requested, 200) || boundSessionId()
    if (!id) return { ok: false, reason: 'session-required', status: 400 }
    const session = await resolve(id)
    if (sessionService && !session) {
      return { ok: false, reason: 'session-not-found', status: 404 }
    }
    clearTimers()
    phase = 'active'
    callId = `c-${now()}-${Math.random().toString(36).slice(2, 6)}`
    sessionId = id
    startedAt = now()
    ringingAt = null
    endedAt = null
    endReason = null
    missed = false
    summary = null
    caller = source === 'companion' ? 'companion' : 'user'
    context = {
      title: text(session?.title, 120),
      hostId: session?.hostId || null,
      model: session?.model?.model || null,
      reasoningEffort: session?.reasoningEffort || null,
    }
    publish()
    return { ok: true, callId, startedAt, serverTime: now(), call: snapshot() }
  }

  /** Incoming ring (§3.3): unanswered after `ringTimeoutMs` becomes missed. */
  async function ring({ sessionId: requested = null, session = null } = {}) {
    if (phase === 'active' || phase === 'ringing') {
      return { ok: false, reason: 'call-in-progress', status: 409, call: snapshot() }
    }
    const id = text(requested, 200) || boundSessionId()
    if (!id) return { ok: false, reason: 'session-required', status: 400 }
    const resolved = session || await resolve(id)
    clearTimers()
    phase = 'ringing'
    callId = `c-${now()}-${Math.random().toString(36).slice(2, 6)}`
    sessionId = id
    startedAt = null
    ringingAt = now()
    endedAt = null
    endReason = null
    missed = false
    summary = null
    caller = 'companion'
    context = {
      title: text(resolved?.title, 120),
      hostId: resolved?.hostId || null,
      model: resolved?.model?.model || null,
      reasoningEffort: resolved?.reasoningEffort || null,
    }
    ringTimer = setTimeout(() => {
      ringTimer = null
      end({ reason: 'timeout', missed: true, silent: true }).catch(() => {})
    }, ringMs)
    if (typeof ringTimer.unref === 'function') ringTimer.unref()
    publish()
    return { ok: true, callId, startedAt: null, serverTime: now(), call: snapshot() }
  }

  /** Answer a ringing call (`ringing → active`). */
  function answer() {
    if (phase !== 'ringing') return { ok: false, reason: 'no-incoming-call', status: 409 }
    clearTimers()
    phase = 'active'
    startedAt = now()
    publish()
    return { ok: true, callId, startedAt, serverTime: now(), call: snapshot() }
  }

  /** Decline a ringing call (`endReason:'declined'`, not missed). */
  function decline() {
    if (phase !== 'ringing') return { ok: false, reason: 'no-incoming-call', status: 409 }
    return end({ reason: 'declined', missed: false, silent: true })
  }

  /** §P2-B: `POST /call {action:'end'}`. */
  async function end({ callId: requested = null, reason = 'hangup', missed: forcedMissed = false, silent = false } = {}) {
    if (phase !== 'active' && phase !== 'ringing') {
      return { ok: false, reason: 'no-call', status: 409 }
    }
    const requestedId = text(requested, 120)
    if (requestedId && requestedId !== callId) {
      return { ok: false, reason: 'call-mismatch', status: 409, call: snapshot() }
    }
    clearTimers()
    endedAt = now()
    endReason = reasonOrNull(reason) || 'hangup'
    // A declined ring is not a missed call; only the unanswered timeout (or an
    // explicit flag) marks it missed.
    missed = forcedMissed === true
    const duration = phase === 'active' && Number.isFinite(startedAt) ? Math.max(0, endedAt - startedAt) : 0
    const finished = caller === 'companion' ? 'companion' : 'user'
    // AC: any normal end (>= 1 s) and any missed ring gets a summary; only an
    // abnormal error end may leave it null.
    const recordSummary = endReason === 'error'
      ? null
      : buildCallSummary({
        title: context.title,
        model: context.model,
        reasoningEffort: context.reasoningEffort,
        durationMs: duration,
        caller: finished,
        missed,
      }, { at: endedAt, minMs: summaryMinMs })
    summary = recordSummary
    const record = callRecordOf({
      callId,
      caller: finished,
      sessionId,
      startedAt,
      endedAt,
      durationMs: duration,
      endReason,
      missed,
    }, context, recordSummary)
    appendRecord(record)
    phase = 'ended'
    if (!silent) publish()
    scheduleAutoIdle()
    return { ok: true, record, call: snapshot() }
  }

  /** Clear the red-dot count (§3.6: only after the owner actually looks). */
  function acknowledgeMissed(at = now()) {
    missedAckedAt = Number.isFinite(at) ? at : now()
    return { ok: true, missed: missedCount() }
  }

  /** Missed calls not yet acknowledged (last 24 h). */
  function missedCount() {
    const cutoff = Math.max(missedAckedAt, now() - 24 * 60 * 60 * 1000)
    return readRecords().filter(record => record.missed === true && Number.isFinite(record.endedAt) && record.endedAt > cutoff).length
  }

  /** `GET /call/records?limit=` — newest first. */
  function records({ limit: requested = 50 } = {}) {
    const max = Number.isFinite(requested) && requested > 0 ? Math.min(limit, Math.floor(requested)) : Math.min(50, limit)
    const all = readRecords()
    return { ok: true, records: all.slice(Math.max(0, all.length - max)).reverse(), missed: missedCount() }
  }

  /** `GET /call` payload. */
  function state() {
    return { ok: true, call: snapshot(), missed: missedCount(), serverTime: now() }
  }

  function stop() {
    clearTimers()
  }

  return {
    file,
    state,
    snapshot,
    start,
    ring,
    answer,
    decline,
    end,
    records,
    acknowledgeMissed,
    missedCount,
    stop,
    get phase() { return phase },
    get callId() { return callId },
  }
}
