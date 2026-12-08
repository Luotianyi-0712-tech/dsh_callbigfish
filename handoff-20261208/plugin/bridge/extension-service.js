/**
 * R10 P3-A · browser-extension ingest service (host side).
 *
 * The MV3 extension posts one video fact per second with `X-FatFish-Ext: <token>`.
 * The token lives in `<stateDir>/ext-token` (0600, generated on first use, never
 * logged). The latest fact is kept in memory and republished on the stage bus as
 * `{type:'video', data:{video}}`, so the desktop stage can later subtitle/align
 * without the extension ever touching the page DOM.
 *
 * Origin policy: browser-extension origins (`chrome-extension://<id>`, also the
 * Firefox/Safari spellings) are the only cross-origin callers accepted; the
 * preflight echoes that exact origin so the browser stops at one extension.
 */

import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { randomBytes, timingSafeEqual } from 'node:crypto'
import path from 'node:path'

export const EXT_TOKEN_FILE = 'ext-token'
export const EXT_TOKEN_MIN_CHARS = 16
/** A fact older than this is stale (§P3-A reports at 1 Hz). */
export const VIDEO_FRESH_MS = 5000
const MAX_URL = 2048
const MAX_TITLE = 300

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

function boundedNumber(value, fallback, min, max) {
  const n = Number(value)
  if (!Number.isFinite(n)) return fallback
  return Math.min(max, Math.max(min, n))
}

/** Normalise one extension report (unknown keys dropped, numbers clamped). */
export function normalizeVideo(body, { now = () => Date.now() } = {}) {
  const value = body && typeof body === 'object' && !Array.isArray(body) ? body : {}
  const url = typeof value.url === 'string' ? value.url.trim().slice(0, MAX_URL) : ''
  const title = typeof value.title === 'string' ? value.title.trim().slice(0, MAX_TITLE) : ''
  return {
    url,
    title,
    currentTime: boundedNumber(value.currentTime, 0, 0, 24 * 60 * 60),
    duration: boundedNumber(value.duration, 0, 0, 24 * 60 * 60),
    paused: value.paused === true,
    muted: value.muted === true,
    playbackRate: boundedNumber(value.playbackRate, 1, 0.25, 16),
    fullscreen: value.fullscreen === true,
    at: Number.isFinite(value.at) ? Math.floor(value.at) : now(),
  }
}

/** True for the browser-extension origins the extension may call with. */
export function isExtensionOrigin(origin) {
  return /^(chrome|moz|safari-web|ms-browser)-extension:\/\/[a-z0-9_-]+$/i.test(String(origin || '').trim())
}

/**
 * @param {object} options
 * @param {string} [options.stateDir] `<stateDir>/ext-token`
 * @param {string} [options.extIdHint] configured extension id (settings copy)
 * @param {object} [options.logger]
 * @param {Function} [options.now]
 */
export function createExtensionService({
  stateDir = null,
  extIdHint = null,
  logger = null,
  now = () => Date.now(),
} = {}) {
  const dir = resolveStateDir(stateDir)
  const tokenFile = dir ? path.join(dir, EXT_TOKEN_FILE) : null
  let token = null
  let tokenSource = 'none'
  let latest = null
  let latestAt = 0

  /** Read the persisted token, generating a 0600 file on first use. */
  function ensureToken() {
    if (token) return token
    if (!tokenFile) {
      token = randomBytes(32).toString('base64url')
      tokenSource = 'ephemeral'
      return token
    }
    try {
      const existing = readFileSync(tokenFile, 'utf8').trim()
      if (existing.length >= EXT_TOKEN_MIN_CHARS) {
        token = existing
        tokenSource = 'file'
        try { chmodSync(tokenFile, 0o600) } catch {}
        return token
      }
    } catch (error) {
      if (error && error.code !== 'ENOENT') {
        // Never quote the file content in a log; only the failure.
        logger?.warn?.(`live2d-fatfish: ext-token unreadable (${String(error?.message || error)})`)
      }
    }
    const generated = randomBytes(32).toString('base64url')
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 })
      writeFileSync(tokenFile, `${generated}\n`, { mode: 0o600 })
      try { chmodSync(tokenFile, 0o600) } catch {}
      token = generated
      tokenSource = 'generated'
    } catch (error) {
      logger?.warn?.(`live2d-fatfish: ext-token not persisted (${String(error?.message || error)})`)
      token = generated
      tokenSource = 'ephemeral'
    }
    return token
  }

  /** Constant-time token comparison; never logs either side. */
  function authorize(supplied) {
    const provided = typeof supplied === 'string' ? supplied.trim() : ''
    if (!provided) return false
    const expected = ensureToken()
    const left = Buffer.from(provided)
    const right = Buffer.from(expected)
    if (left.length !== right.length) return false
    try {
      return timingSafeEqual(left, right)
    } catch {
      return false
    }
  }

  /** Store the newest fact and return it. */
  function ingest(body) {
    latest = normalizeVideo(body, { now })
    latestAt = now()
    return latest
  }

  function snapshot() {
    return {
      tokenFile,
      tokenSource,
      extIdHint: extIdHint || null,
      latest,
      latestAt,
      stale: latest ? now() - latestAt > VIDEO_FRESH_MS : true,
    }
  }

  return {
    tokenFile,
    get token() { return ensureToken() },
    get tokenSource() { return tokenSource },
    get extIdHint() { return extIdHint || null },
    authorize,
    ingest,
    snapshot,
    get latest() { return latest },
    get latestAt() { return latestAt },
  }
}
