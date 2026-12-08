/**
 * R10 M5 · server pairing + device tokens (host side).
 *
 * A new desktop finds the host, shows a 6-digit code, and the owner approves it
 * in the DSH panel. The host then mints one independent token per device
 * (`devices.json`, 0600) so revoking one shell never affects another; the
 * legacy `desktop.bindToken` keeps working (compatibility).
 *
 * Contract: CONTRACTS-M5.md §A.
 *   POST /desktop/live2d/pair/offer  {code, secret, deviceName}
 *   GET  /desktop/live2d/pair/status?code=&secret=
 *   GET  ?op=pair-pending | POST ?op=pair-approve {code,allow} | ?op=device-revoke
 *
 * Pairing state lives in memory and is mirrored to `devices.json`:
 *   { devices:[{deviceId,name,token,createdAt,lastSeenAt}],
 *     pending:[{code,secret,deviceName,requestedAt,expiresAt,state,attempts,deviceId,token}] }
 * The file is 0600/atomic; `pending[].token` is the one-time token handed back
 * to the desktop on approval and cleared once the code TTL ends.
 */

import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import {
  chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync,
} from 'node:fs'
import path from 'node:path'

export const PAIR_CODE_TTL_MS = 120_000
export const PAIR_RATE_LIMIT = 5
export const PAIR_RATE_WINDOW_MS = 60_000
export const PAIR_MAX_ATTEMPTS = 5
export const PAIR_MAX_PENDING = 20
export const DEVICE_TOKEN_BYTES = 24 // base64url -> 32 chars
const PENDING_KEEP_MS = 10 * 60_000
const LAST_SEEN_WRITE_MS = 60_000

function text(value, max = 120) {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (!trimmed) return null
  return trimmed.length > max ? trimmed.slice(0, max) : trimmed
}

/** Constant-time compare of two non-empty strings. */
export function sameSecret(left, right) {
  const a = Buffer.from(typeof left === 'string' ? left : '')
  const b = Buffer.from(typeof right === 'string' ? right : '')
  if (a.length !== b.length || a.length === 0) return false
  try {
    return timingSafeEqual(a, b)
  } catch {
    return false
  }
}

/** Validate one pair offer; returns `{ok, reason}` (never echoes the secret). */
export function validatePairOffer({ code, secret, deviceName } = {}) {
  const digits = typeof code === 'string' ? code.trim() : ''
  if (!/^\d{6}$/.test(digits)) return { ok: false, reason: 'code-invalid' }
  const key = typeof secret === 'string' ? secret.trim() : ''
  if (key.length < 16 || key.length > 200) return { ok: false, reason: 'secret-invalid' }
  const name = text(deviceName, 60)
  return { ok: true, code: digits, secret: key, deviceName: name || '桌面设备' }
}

/** Pairing secrets are stored hashed (`devices.json` never holds the plaintext). */
export function hashPairSecret(secret) {
  return createHash('sha256').update(String(secret ?? '')).digest('base64url')
}

/** Last three digits are enough for the operator to match the desktop display. */
export function maskPairCode(code) {
  const digits = String(code || '')
  return digits.length === 6 ? `•••${digits.slice(3)}` : '••••••'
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

function newDeviceId(now) {
  return `dev-${now()}-${randomBytes(4).toString('hex')}`
}

function newDeviceToken() {
  return randomBytes(DEVICE_TOKEN_BYTES).toString('base64url')
}

function safeDevice(device) {
  return {
    deviceId: device.deviceId,
    name: device.name,
    createdAt: device.createdAt,
    lastSeenAt: device.lastSeenAt,
  }
}

/**
 * @param {object} options
 * @param {string} [options.stateDir] `devices.json` lives here
 * @param {string} [options.hostId] advertised host id
 * @param {string} [options.label] advertised label
 * @param {Function} [options.now]
 * @param {object} [options.logger]
 */
export function createDeviceService({
  stateDir = null,
  hostId = null,
  label = null,
  now = () => Date.now(),
  codeTtlMs = PAIR_CODE_TTL_MS,
  rateLimit = PAIR_RATE_LIMIT,
  rateWindowMs = PAIR_RATE_WINDOW_MS,
  maxAttempts = PAIR_MAX_ATTEMPTS,
  logger = null,
} = {}) {
  const dir = resolveStateDir(stateDir)
  const file = dir ? path.join(dir, 'devices.json') : null
  const ttl = Number.isFinite(codeTtlMs) && codeTtlMs >= 1000 ? Math.floor(codeTtlMs) : PAIR_CODE_TTL_MS
  const limit = Number.isInteger(rateLimit) && rateLimit > 0 ? rateLimit : PAIR_RATE_LIMIT
  const windowMs = Number.isFinite(rateWindowMs) && rateWindowMs >= 1000 ? Math.floor(rateWindowMs) : PAIR_RATE_WINDOW_MS
  const attemptsMax = Number.isInteger(maxAttempts) && maxAttempts > 0 ? maxAttempts : PAIR_MAX_ATTEMPTS

  let devices = []
  let pending = []
  const rate = new Map() // ip -> epoch ms list
  let lastSeenFlushAt = 0

  /** Load `devices.json` (tolerates a missing/corrupt file). */
  ;(() => {
    if (!file) return
    try {
      const parsed = JSON.parse(readFileSync(file, 'utf8'))
      if (parsed && typeof parsed === 'object') {
        if (Array.isArray(parsed.devices)) {
          devices = parsed.devices.filter(item => item && typeof item.deviceId === 'string' && typeof item.token === 'string')
            .map(item => ({
              deviceId: item.deviceId,
              name: text(item.name, 60) || '桌面设备',
              token: item.token,
              createdAt: Number.isFinite(item.createdAt) ? item.createdAt : now(),
              lastSeenAt: Number.isFinite(item.lastSeenAt) ? item.lastSeenAt : null,
            }))
        }
        if (Array.isArray(parsed.pending)) {
          pending = parsed.pending.filter(item => item && typeof item.code === 'string')
        }
      }
    } catch (error) {
      if (error && error.code !== 'ENOENT') {
        logger?.warn?.(`live2d-fatfish: devices.json unreadable (${String(error?.message || error)})`)
      }
    }
  })()

  function persist() {
    if (!file) return
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 })
      const body = `${JSON.stringify({ devices, pending }, null, 2)}\n`
      const temp = `${file}.${process.pid}.tmp`
      writeFileSync(temp, body, { mode: 0o600 })
      try { chmodSync(temp, 0o600) } catch {}
      renameSync(temp, file)
    } catch (error) {
      logger?.warn?.(`live2d-fatfish: devices.json not written (${String(error?.message || error)})`)
    }
  }

  function prune() {
    const at = now()
    pending = pending.filter(item => {
      const expired = Number.isFinite(item.expiresAt) && at > item.expiresAt
      if (expired && item.state === 'approved') item.token = null
      const stale = expired && at > item.expiresAt + PENDING_KEEP_MS
      return !stale
    })
    pending = pending.slice(-PAIR_MAX_PENDING)
  }

  /** Sliding-window rate limit per client IP. */
  function rateAllowed(ip) {
    const key = typeof ip === 'string' && ip ? ip : 'unknown'
    const at = now()
    const recent = (rate.get(key) || []).filter(time => at - time < windowMs)
    if (recent.length >= limit) {
      rate.set(key, recent)
      return false
    }
    recent.push(at)
    rate.set(key, recent)
    return true
  }

  function findPending(code) {
    return pending.find(item => item.code === code) || null
  }

  /** `POST /pair/offer`. */
  function offer({ code, secret, deviceName } = {}, { ip = 'unknown' } = {}) {
    if (!rateAllowed(ip)) return { ok: false, reason: 'rate-limited', status: 429 }
    const valid = validatePairOffer({ code, secret, deviceName })
    if (!valid.ok) return { ok: false, reason: valid.reason, status: 400 }
    prune()
    const existing = findPending(valid.code)
    const at = now()
    const entry = {
      code: valid.code,
      secretHash: hashPairSecret(valid.secret),
      deviceName: valid.deviceName,
      requestedAt: at,
      expiresAt: at + ttl,
      state: 'pending',
      attempts: 0,
      deviceId: null,
      token: null,
      hostId,
      label,
    }
    if (existing) Object.assign(existing, entry)
    else pending.push(entry)
    persist()
    return { ok: true, expiresAt: entry.expiresAt }
  }

  /**
   * `GET /pair/status?code=&secret=`.
   * A secret mismatch counts as one failed attempt; five wrong tries void the
   * code, and the desktop sees `denied` on the next poll.
   */
  function status({ code, secret } = {}) {
    prune()
    const entry = findPending(typeof code === 'string' ? code.trim() : '')
    if (!entry) return { ok: true, state: 'expired', reason: 'unknown-code' }
    if (!sameSecret(hashPairSecret(secret), entry.secretHash)) {
      entry.attempts = (Number.isFinite(entry.attempts) ? entry.attempts : 0) + 1
      if (entry.attempts >= attemptsMax) {
        entry.state = 'denied'
        entry.token = null
        entry.deviceId = null
      }
      persist()
      return { ok: false, reason: 'bad-secret', status: 403 }
    }
    if (entry.state === 'approved') {
      return {
        ok: true,
        state: entry.token ? 'approved' : 'expired',
        ...(entry.token ? { token: entry.token } : {}),
        hostId: entry.hostId || hostId,
        label: entry.label || label,
      }
    }
    if (entry.state === 'denied') return { ok: true, state: 'denied' }
    if (now() > entry.expiresAt) {
      entry.state = 'expired'
      entry.token = null
      persist()
      return { ok: true, state: 'expired' }
    }
    return { ok: true, state: 'pending' }
  }

  /** `GET ?op=pair-pending` — safe views for the DSH panel. */
  function waiting() {
    prune()
    return {
      ok: true,
      devices: devices.map(safeDevice),
      pending: pending
        // Approved requests move to the paired-device list immediately.
        .filter(item => item.state !== 'approved')
        .map(item => ({
          code: item.code,
          codeMasked: maskPairCode(item.code),
          deviceName: item.deviceName,
          requestedAt: item.requestedAt,
          expiresAt: item.expiresAt,
          state: now() > item.expiresAt ? 'expired' : item.state,
          expiresInMs: Math.max(0, item.expiresAt - now()),
        })),
    }
  }

  /** `POST ?op=pair-approve {code, allow}`. */
  function approve({ code, allow } = {}) {
    prune()
    const entry = findPending(typeof code === 'string' ? code.trim() : '')
    if (!entry) return { ok: false, reason: 'pair-not-found', status: 404 }
    if (now() > entry.expiresAt) {
      entry.state = 'expired'
      entry.token = null
      persist()
      return { ok: false, reason: 'pair-expired', status: 410 }
    }
    if (allow !== true) {
      entry.state = 'denied'
      entry.token = null
      persist()
      return { ok: true, denied: true, device: null }
    }
    // Idempotent: a second click on "allow" keeps the same device/token.
    if (entry.state === 'approved') {
      const existing = devices.find(item => item.deviceId === entry.deviceId)
      return { ok: true, denied: false, device: existing ? safeDevice(existing) : null }
    }
    const token = newDeviceToken()
    const device = {
      deviceId: newDeviceId(now),
      name: entry.deviceName,
      token,
      createdAt: now(),
      lastSeenAt: null,
    }
    devices.push(device)
    entry.state = 'approved'
    entry.deviceId = device.deviceId
    // The plaintext token is only for `/pair/status` (until the code TTL).
    entry.token = token
    persist()
    return { ok: true, denied: false, device: safeDevice(device) }
  }

  /** `POST ?op=device-revoke {deviceId}`. */
  function revoke({ deviceId } = {}) {
    const id = typeof deviceId === 'string' ? deviceId.trim() : ''
    if (!id) return { ok: false, reason: 'device-required', status: 400 }
    const before = devices.length
    devices = devices.filter(item => item.deviceId !== id)
    for (const entry of pending) {
      if (entry.deviceId === id) {
        entry.token = null
        entry.deviceId = null
        entry.state = 'denied'
      }
    }
    if (devices.length !== before) persist()
    return { ok: true, revoked: devices.length !== before }
  }

  /** The token list `/desktop/live2d/*` auth accepts (bindToken is separate). */
  function tokens() {
    return devices.map(item => item.token)
  }

  /** Constant-time token check used by the desktop auth layer. */
  function verifyToken(token) {
    const value = typeof token === 'string' ? token : ''
    if (!value) return null
    const device = devices.find(item => sameSecret(value, item.token))
    if (!device) return null
    const at = now()
    device.lastSeenAt = at
    if (at - lastSeenFlushAt >= LAST_SEEN_WRITE_MS) {
      lastSeenFlushAt = at
      persist()
    }
    return safeDevice(device)
  }

  /** `/info` summary — counts only, never a token. */
  function snapshot() {
    return {
      devices: devices.length,
      pending: pending.filter(item => item.state === 'pending' && now() <= item.expiresAt).length,
      codeTtlMs: ttl,
      rateLimit: limit,
    }
  }

  return {
    file,
    offer,
    status,
    pendingList: waiting,
    waiting,
    approve,
    revoke,
    tokens,
    verifyToken,
    snapshot,
    get devices() { return devices.map(safeDevice) },
    get deviceCount() { return devices.length },
  }
}
