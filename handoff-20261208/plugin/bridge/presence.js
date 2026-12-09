/**
 * W2 · Host presence file (host-only).
 *
 * A second DSH (the Windows "妹妹" or any other host) writes a small JSON file
 * into a well-known per-user directory so the desktop shell can *discover* it
 * without being told a URL. The file is a heartbeat, not a control channel:
 * it contains host identity, the *path* of the desktop grant file and
 * timestamps only — never a token — and it is removed on shutdown so a crashed
 * shell does not keep listing a live host.
 *
 * R10 M1 (§1 of the frozen contract):
 *   - default paths: Windows `%LOCALAPPDATA%\dsh\fatfish-presence.json`,
 *     Linux `$XDG_STATE_HOME/dsh/fatfish-presence.json` (default
 *     `~/.local/state/dsh/fatfish-presence.json`);
 *   - 2 s heartbeat, atomic write (temp + rename), file 0600, dir 0700;
 *   - every failed write/start is appended to `presence-error.log` with the
 *     time, the path and the error code (the token is never involved);
 *   - a failed first write does not leave the heartbeat dead: the timer keeps
 *     retrying, a bounded 10 s retry backs it up, and the *real* outcome is
 *     exposed through `lastError`/`lastWriteAt` for `/info` diagnostics.
 *
 * Deferred first write (Lead R10 follow-up): the shell treats a presence file
 * without `baseUrl`/`port` as `needs-pair`, so the first write waits up to
 * `deferOriginMs` (10 s) for `setInfo({ baseUrl, port })` (the listener origin)
 * and only then falls back to writing a portless heartbeat. Heartbeats that
 * fire during the wait are skipped, so the shell never sees a half-host.
 *
 * Contract:
 *   createPresence({ file, info, heartbeatMs = 2000, deferOriginMs = 10000 }) ->
 *     { start(), stop(), setInfo(), diagnostics(), path, running, writes }
 */

import {
  appendFileSync, chmodSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync,
} from 'node:fs'
import os from 'node:os'
import path from 'node:path'

/** §1: the shell treats a heartbeat older than 3× this (capped 10 s) as dead. */
export const PRESENCE_HEARTBEAT_MS = 2000
export const PRESENCE_VERSION = 1
export const PRESENCE_KIND = 'dsh-live2d-fatfish-presence'
/** A failed start waits this long before one more attempt (Lead R10 ask). */
export const PRESENCE_RETRY_MS = 10_000
/** How long the first write waits for the listener origin before writing null. */
export const PRESENCE_DEFER_ORIGIN_MS = 10_000
/** Identical error-log lines are collapsed within this window (2 s retries). */
const ERROR_LOG_INTERVAL_MS = 30_000
/**
 * Windows makes `rename()` over an open file fail with one of these codes
 * (POSIX allows it). A reader merely holding the heartbeat open must not turn
 * every second beat into a failure: fall back to an in-place write.
 */
const RETRYABLE_RENAME_CODES = new Set(['EPERM', 'EBUSY', 'EACCES'])
/** Keys that must never land in a discoverable file. */
const SECRET_PATTERN = /(token|secret|password|passwd|credential|authorization|cookie)/i
const MAX_INFO_DEPTH = 2

/** Drop secret-ish keys (and clamp depth) from caller-supplied info. */
function sanitizeInfo(value, depth = 0) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean' ? value : undefined
  }
  if (depth >= MAX_INFO_DEPTH) return undefined
  const out = Object.create(null)
  for (const [key, entry] of Object.entries(value)) {
    if (SECRET_PATTERN.test(key)) continue
    const clean = sanitizeInfo(entry, depth + 1)
    if (clean !== undefined) out[key] = clean
  }
  return out
}

/**
 * Default presence path for this platform (§1).
 *
 * Pure and injectable so the Windows layout can be asserted from Linux tests:
 * `defaultPresenceFile({ platform: 'win32', env: { LOCALAPPDATA: 'C:\\Users\\luo\\AppData\\Local' } })`.
 */
export function defaultPresenceFile({
  env = process.env,
  platform = process.platform,
  homedir = os.homedir(),
} = {}) {
  const home = typeof homedir === 'string' && homedir ? homedir : os.homedir()
  if (platform === 'win32') {
    const local = typeof env?.LOCALAPPDATA === 'string' && env.LOCALAPPDATA.trim()
      ? env.LOCALAPPDATA.trim()
      : path.win32.join(home, 'AppData', 'Local')
    return path.win32.join(local, 'dsh', 'fatfish-presence.json')
  }
  // POSIX branches always join with POSIX semantics: this function advertises
  // the *target* platform's layout, so calling it from a Windows test for
  // `platform: 'linux'` must not produce backslashes.
  //
  // H21: macOS used `~/Library/Application Support/dsh` here while the shell
  // reads `$XDG_STATE_HOME` / `~/.local/state` — two files, two truths. Non-
  // Windows now has ONE rule (`paths.rs::local_state_dir`), so the heartbeat is
  // discoverable on macOS too.
  const xdg = typeof env?.XDG_STATE_HOME === 'string' ? env.XDG_STATE_HOME.trim() : ''
  const stateRoot = xdg && path.posix.isAbsolute(xdg) ? xdg : path.posix.join(home, '.local', 'state')
  return path.posix.join(stateRoot, 'dsh', 'fatfish-presence.json')
}

/**
 * Expand `~`, `%VAR%` (Windows) and `$VAR`/`${VAR}` (POSIX) in a configured
 * path. A config copied between machines carries `%LOCALAPPDATA%` verbatim;
 * `path.resolve()` would otherwise resolve it against the plugin directory.
 */
export function expandPresencePath(raw, {
  env = process.env,
  homedir = os.homedir(),
} = {}) {
  let text = typeof raw === 'string' ? raw.trim() : ''
  if (!text) return ''
  const home = typeof homedir === 'string' && homedir ? homedir : os.homedir()
  // `~` expansion is a string substitution, not a join: the path may describe
  // another platform, and `path.join` would use the *host* separator.
  if (text === '~') text = home
  else if (text.startsWith('~/') || text.startsWith('~\\')) text = `${home}${text.slice(1)}`
  text = text.replace(/%([^%\\/]+)%/g, (match, name) => {
    const value = env?.[name]
    return typeof value === 'string' && value ? value : match
  })
  text = text.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)/g, (match, braced, bare) => {
    const value = env?.[braced || bare]
    return typeof value === 'string' && value ? value : match
  })
  return text
}

/**
 * Resolve the configured `desktop.presenceFile`, falling back to the platform
 * default (§1: an unconfigured host still advertises itself).
 */
export function resolvePresenceFile(configured, options = {}) {
  const raw = expandPresencePath(configured, options)
  if (!raw) return defaultPresenceFile(options)
  // An already-absolute path describes its own platform: path.resolve() would
  // rewrite a POSIX path with the host separator on Windows (and vice versa).
  // `platform` is the *target*; a real Windows host with no override still
  // resolves "/abs" against its current drive, exactly as before.
  const platform = options.platform || process.platform
  if (platform !== 'win32' && path.posix.isAbsolute(raw) && path.sep !== '/') return raw
  if (platform === 'win32' && /^[A-Za-z]:[\\/]/.test(raw) && path.sep !== '\\') return raw
  return path.resolve(raw)
}

/**
 * Read a presence file for diagnostics. Never throws; returns the parsed value
 * plus the stat fields `/info` and `op=presence` report.
 */
export function readPresenceFile(file, { now = () => Date.now() } = {}) {
  const target = typeof file === 'string' && file.trim() ? file : null
  const result = {
    ok: false, exists: false, path: target, value: null, mtimeMs: null, size: null, ageMs: null, error: null,
  }
  if (!target) return result
  let stat
  try {
    stat = statSync(target)
  } catch (error) {
    result.error = error?.code === 'ENOENT' ? 'missing' : String(error?.code || error?.message || error)
    return result
  }
  let value = null
  let parseError = null
  try {
    value = JSON.parse(readFileSync(target, 'utf8'))
  } catch (error) {
    parseError = String(error?.message || error)
  }
  return {
    ...result,
    ok: Boolean(value && typeof value === 'object'),
    exists: true,
    value: value && typeof value === 'object' ? value : null,
    mtimeMs: Number.isFinite(stat.mtimeMs) ? stat.mtimeMs : null,
    size: Number.isFinite(stat.size) ? stat.size : null,
    ageMs: Number.isFinite(stat.mtimeMs) ? Math.max(0, now() - stat.mtimeMs) : null,
    error: parseError,
  }
}

/**
 * @param {object} options
 * @param {string} options.file absolute or ~-relative presence path
 * @param {object} [options.info] host identity (`hostId`, `label`, `baseUrl`, `grantFile`…)
 * @param {number} [options.heartbeatMs] rewrite interval (default 2000)
 * @param {number} [options.retryMs] delay before re-attempting a failed start
 * @param {number} [options.maxRetries] bounded retries after a failed start
 * @param {string} [options.errorLog] append-only failure log (`presence-error.log`)
 * @param {object} [options.logger] optional `{ warn, debug }`
 */
export function createPresence({
  file,
  info = {},
  heartbeatMs = PRESENCE_HEARTBEAT_MS,
  retryMs = PRESENCE_RETRY_MS,
  deferOriginMs = PRESENCE_DEFER_ORIGIN_MS,
  maxRetries = 3,
  errorLog = null,
  logger = null,
  hostname = os.hostname(),
  pid = process.pid,
  now = () => Date.now(),
} = {}) {
  const expanded = expandPresencePath(file)
  const target = expanded ? path.resolve(expanded) : null
  const dir = target ? path.dirname(target) : null
  const errorLogPath = typeof errorLog === 'string' && errorLog.trim() ? path.resolve(errorLog) : null
  const interval = Number.isFinite(heartbeatMs) && heartbeatMs >= 100 ? Math.floor(heartbeatMs) : PRESENCE_HEARTBEAT_MS
  const retryDelay = Number.isFinite(retryMs) && retryMs >= 100 ? Math.floor(retryMs) : PRESENCE_RETRY_MS
  const retryLimit = Number.isInteger(maxRetries) && maxRetries >= 0 ? maxRetries : 3
  // `0` disables the wait (bare contexts/tests that have no listener origin).
  const deferMs = Number.isFinite(deferOriginMs) && deferOriginMs > 0
    ? Math.floor(deferOriginMs)
    : 0

  let infoValue = sanitizeInfo(info) || {}
  let timer = null
  let retryTimer = null
  let deferTimer = null
  let pendingFirstWrite = false
  let startedAt = 0
  let writes = 0
  let failures = 0
  let retries = 0
  let lastWriteAt = null
  let lastError = null
  let lastLogKey = ''
  let lastLogAt = 0

  function failureOf(error) {
    if (!error) return { code: null, message: 'unknown error' }
    return {
      code: typeof error.code === 'string' ? error.code : null,
      message: String(error?.message || error),
    }
  }

  /** Append one failure line (path + code, never a token). */
  function logError(stage, code, message) {
    if (!errorLogPath) return false
    const at = now()
    const key = `${stage}:${code || ''}:${message}`
    if (key === lastLogKey && at - lastLogAt < ERROR_LOG_INTERVAL_MS) return false
    lastLogKey = key
    lastLogAt = at
    try {
      mkdirSync(path.dirname(errorLogPath), { recursive: true, mode: 0o700 })
      const line = `[${new Date(at).toISOString()}] stage=${stage} code=${code || 'ERROR'} path=${target || '(none)'}`
        + ` message=${String(message).replace(/\s+/g, ' ').slice(0, 300)}\n`
      appendFileSync(errorLogPath, line, { mode: 0o600 })
      try { chmodSync(errorLogPath, 0o600) } catch {}
      return true
    } catch {
      // The failure log must never break the heartbeat it documents.
      return false
    }
  }

  function recordFailure(stage, error) {
    const { code, message } = failureOf(error)
    failures += 1
    lastError = { at: now(), stage, code, message }
    logger?.warn?.(`live2d-fatfish: presence ${stage} (${code || 'ERROR'}: ${message}) path=${target || '(none)'}`)
    logError(stage, code, message)
    return lastError
  }

  function payload() {
    return {
      v: PRESENCE_VERSION,
      kind: PRESENCE_KIND,
      ...infoValue,
      pid,
      hostname,
      heartbeatMs: interval,
      startedAt,
      updatedAt: now(),
    }
  }

  /** Does the payload carry the host endpoint the shell needs? */
  function originReady() {
    const baseUrl = infoValue.baseUrl
    if (typeof baseUrl === 'string' && baseUrl.trim()) return true
    return Number.isFinite(infoValue.port) && infoValue.port > 0
  }

  function clearDeferTimer() {
    if (!deferTimer) return
    clearTimeout(deferTimer)
    deferTimer = null
  }

  /**
   * The first write (or a deferred fallback). Records the `start-failed`
   * outcome — the R10 field report was "start() failed but only logger.debug
   * knew" — and schedules the bounded 10 s retry.
   */
  function firstWrite() {
    const ok = write()
    if (ok) return true
    logError(
      'start-failed',
      lastError?.code || null,
      `heartbeat installed; first write failed; retry ${Math.min(retries + 1, retryLimit)}/${retryLimit} in ${retryDelay}ms`,
    )
    scheduleRetry('start-failed')
    return false
  }

  /** One heartbeat: never write before the deferred origin decision. */
  function tick() {
    if (pendingFirstWrite) {
      if (!originReady()) return false
      pendingFirstWrite = false
      clearDeferTimer()
    }
    return write()
  }

  /**
   * Wait for `setInfo({ baseUrl, port })` before the very first write so the
   * shell never reads a freshness-valid file with `baseUrl:null` and flips to
   * `needs-pair`. After `deferMs` write the portless fallback anyway.
   */
  function beginDeferredWrite() {
    if (!deferMs) {
      firstWrite()
      return
    }
    pendingFirstWrite = true
    logger?.info?.(`live2d-fatfish: presence waiting up to ${deferMs} ms for the listener origin`)
    deferTimer = setTimeout(() => {
      deferTimer = null
      if (!pendingFirstWrite) return
      pendingFirstWrite = false
      logger?.warn?.(`live2d-fatfish: presence wrote without a listener origin after ${deferMs} ms (baseUrl/port empty)`)
      firstWrite()
    }, deferMs)
    if (typeof deferTimer.unref === 'function') deferTimer.unref()
  }

  /** One atomic write. Records the failure and returns false instead of throwing. */
  function write() {
    if (!target) {
      recordFailure('write-failed', Object.assign(new Error('no presence path'), { code: 'ENOPRESENCE' }))
      return false
    }
    const temp = `${target}.${pid}.${process.hrtime.bigint()}.tmp`
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 })
      const body = `${JSON.stringify(payload(), null, 2)}\n`
      writeFileSync(temp, body, { mode: 0o600 })
      try { chmodSync(temp, 0o600) } catch {}
      try {
        renameSync(temp, target)
      } catch (error) {
        // Windows: a reader holding the target makes replace-by-rename fail
        // (EPERM/EBUSY/EACCES) while an in-place overwrite still works. The body
        // is < 1 KB, so the reader sees either the old or the new snapshot; the
        // 2 s heartbeat then retries the atomic path.
        if (!RETRYABLE_RENAME_CODES.has(error?.code)) throw error
        writeFileSync(target, body, { mode: 0o600 })
        try { chmodSync(target, 0o600) } catch {}
      }
      writes += 1
      lastWriteAt = now()
      if (lastError) {
        // The old code carried the previous failure's code into the recovery
        // line ("recovered code=EPERM"), which read as two failures per event.
        logError('recovered', null, `after ${failures} failure(s)`)
        lastError = null
      }
      return true
    } catch (error) {
      recordFailure('write-failed', error)
      return false
    } finally {
      // A failed rename used to leave the snapshot behind forever. Deleting is
      // best effort: on Windows another process may hold the temp handle.
      try { unlinkSync(temp) } catch {}
    }
  }

  /** One more attempt 10 s later (the heartbeat stays the primary retry loop). */
  function scheduleRetry(stage) {
    if (retryTimer || !target || retries >= retryLimit || retryDelay <= 0) return false
    retries += 1
    logger?.warn?.(`live2d-fatfish: presence ${stage}; retry ${retries}/${retryLimit} in ${retryDelay} ms`)
    logError('retry-scheduled', null, `${stage}; retry ${retries}/${retryLimit} in ${retryDelay}ms`)
    retryTimer = setTimeout(() => {
      retryTimer = null
      if (!target) return
      if (!timer) {
        start()
        return
      }
      const ok = tick()
      if (!ok) scheduleRetry('retry-failed')
    }, retryDelay)
    if (typeof retryTimer.unref === 'function') retryTimer.unref()
    return true
  }

  /**
   * Begin heartbeating (idempotent). The timer is installed even when the very
   * first write fails, so a transient lock/permission problem cannot leave
   * `/info` claiming `running:false` while the path is perfectly valid.
   */
  function start() {
    if (!target) {
      recordFailure('start-failed', Object.assign(new Error('no presence path'), { code: 'ENOPRESENCE' }))
      return false
    }
    if (timer) return true
    startedAt = now()
    // The heartbeat is installed immediately (`running` is honest); the *first
    // file* waits for the listener origin so the shell never sees a half-host.
    timer = setInterval(tick, interval)
    // A presence file must never hold the process open; the host owns its life.
    if (typeof timer.unref === 'function') timer.unref()
    if (originReady()) firstWrite()
    else beginDeferredWrite()
    return true
  }

  /**
   * Stop heartbeating and remove *our own* file (idempotent, ENOENT is success).
   * A file that another instance wrote (different pid or a different
   * `startedAt`) is left alone: disposing a plugin copy must not blind the
   * shell to the copy that is still running.
   */
  function stop() {
    if (timer) {
      clearInterval(timer)
      timer = null
    }
    if (retryTimer) {
      clearTimeout(retryTimer)
      retryTimer = null
    }
    clearDeferTimer()
    pendingFirstWrite = false
    if (!target) return false
    if (!writes) return true
    try {
      const text = readFileSync(target, 'utf8')
      let value = null
      try { value = JSON.parse(text) } catch { value = null }
      if (value && typeof value === 'object') {
        const owner = Number.isFinite(value.pid) ? value.pid : null
        const stamp = Number.isFinite(value.startedAt) ? value.startedAt : null
        if (owner !== null && owner !== pid) {
          logger?.debug?.(`live2d-fatfish: presence kept (owned by pid ${owner}) path=${target}`)
          return true
        }
        if (stamp !== null && startedAt && stamp !== startedAt) {
          logger?.debug?.(`live2d-fatfish: presence kept (newer instance) path=${target}`)
          return true
        }
      }
    } catch (error) {
      if (error && error.code === 'ENOENT') return true
      recordFailure('stop-read-failed', error)
      return false
    }
    try {
      unlinkSync(target)
      return true
    } catch (error) {
      if (error && error.code === 'ENOENT') return true
      recordFailure('stop-failed', error)
      return false
    }
  }

  /**
   * Merge host identity discovered after `start()` (web-server port, grant file)
   * and rewrite immediately so the shell never has to wait a full heartbeat.
   */
  function setInfo(patch = {}) {
    if (!patch || typeof patch !== 'object') return false
    for (const [key, value] of Object.entries(patch)) {
      if (value === null || value === undefined) {
        delete infoValue[key]
        continue
      }
      const clean = sanitizeInfo({ [key]: value })
      if (clean && Object.hasOwn(clean, key)) infoValue[key] = clean[key]
    }
    if (!timer) return true
    if (pendingFirstWrite) {
      // The host just learned its listener origin: write the first heartbeat
      // now instead of waiting for the 10 s fallback.
      if (!originReady()) return true
      pendingFirstWrite = false
      clearDeferTimer()
      firstWrite()
      return true
    }
    write()
    return true
  }

  function diagnostics() {
    return {
      path: target,
      dir,
      running: Boolean(timer),
      heartbeatMs: interval,
      retryMs: retryDelay,
      retries,
      deferOriginMs: deferMs,
      deferred: pendingFirstWrite,
      originReady: originReady(),
      writes,
      failures,
      startedAt: startedAt || null,
      lastWriteAt,
      lastError,
      errorLog: errorLogPath,
      pid,
    }
  }

  return {
    /** Presence file this instance owns (absolute), or null when unset. */
    path: target,
    /** Directory that holds the file (null when unset). */
    dir,
    heartbeatMs: interval,
    start,
    stop,
    setInfo,
    diagnostics,
    get running() { return Boolean(timer) },
    get writes() { return writes },
    get lastWriteAt() { return lastWriteAt },
    get lastError() { return lastError },
    get errorLog() { return errorLogPath },
    /** Current payload without touching the disk (tests / diagnostics). */
    snapshot: payload,
  }
}
