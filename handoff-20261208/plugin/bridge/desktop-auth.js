/**
 * W2 · Desktop bind auth (host-only).
 *
 * The desktop shell holds one long-lived **bind token** (from config or the
 * 0600 state file). It exchanges that token once for an HttpOnly cookie, and
 * every later `/desktop/live2d/*` read (SSE, info, interaction) rides the
 * cookie — so the token never appears in a URL, a log line, or a WebView
 * history entry, and page JS can never read the credential.
 *
 * The cookie value is a SHA-256 digest of the token, not the token: the
 * browser stores an opaque value that cannot be replayed against another
 * host's bind token, and the host keeps no per-session table (stateless).
 *
 * Contract (TASK-IMPL.md, frozen):
 *   createDesktopAuth({ token, cookieTtlMs = 12h }) ->
 *     { checkBearer(req), issueCookie(res), checkCookie(req), middleware? }
 *
 * `req`/`res` are node:http objects (the `webServer` route surface); plain
 * `{headers}` / `{setHeader}` mocks work in unit tests. Both checks are
 * constant-time and fail closed: no configured token means no access.
 */

import { createHash, timingSafeEqual } from 'node:crypto'

/** Cookie name carrying the desktop grant. */
export const DESKTOP_COOKIE_NAME = 'fatfish_desktop'
/** 12 h — long enough for a desktop session, short enough to expire overnight. */
export const DESKTOP_COOKIE_TTL_MS = 12 * 60 * 60 * 1000
/** Minimum useful bind-token length; shorter secrets are rejected as unset. */
const MIN_TOKEN_LENGTH = 16

const COOKIE_PREFIX = 'fatfish-desktop-v1\0'

/**
 * Constant-time string compare. Both sides are hashed first so neither the
 * length nor the prefix of the secret leaks through `timingSafeEqual`.
 */
export function constantTimeEqual(left, right) {
  const a = createHash('sha256').update(typeof left === 'string' ? left : '').digest()
  const b = createHash('sha256').update(typeof right === 'string' ? right : '').digest()
  return timingSafeEqual(a, b)
}

/** Parse a `Cookie:` header into a plain object (`a=b; c=d`). */
export function parseCookieHeader(header) {
  const out = Object.create(null)
  if (typeof header !== 'string' || !header) return out
  for (const part of header.split(';')) {
    const at = part.indexOf('=')
    if (at <= 0) continue
    const name = part.slice(0, at).trim()
    if (!name) continue
    let value = part.slice(at + 1).trim()
    if (value.startsWith('"') && value.endsWith('"') && value.length >= 2) value = value.slice(1, -1)
    out[name] = value
  }
  return out
}

/** One request header as a trimmed string (arrays joined, missing -> ''). */
function headerOf(req, name) {
  if (!req || typeof req !== 'object') return ''
  const headers = req.headers && typeof req.headers === 'object' ? req.headers : null
  if (headers) {
    const value = headers[name] ?? headers[name.toLowerCase()]
    if (Array.isArray(value)) return value.join(', ').trim()
    if (typeof value === 'string') return value.trim()
  }
  return ''
}

/**
 * Whether the request reached us over TLS: a TLS socket, an explicit
 * `secure` flag (tests / proxies), or a trusted forwarded proto.
 */
function isSecureRequest(req) {
  if (!req || typeof req !== 'object') return false
  if (req.secure === true) return true
  if (req.socket && req.socket.encrypted === true) return true
  const forwarded = headerOf(req, 'x-forwarded-proto').split(',')[0].trim().toLowerCase()
  return forwarded === 'https'
}

/**
 * @param {{ token?: string, cookieTtlMs?: number, cookieName?: string,
 *           getTokens?: () => string[] }} options
 *   `token` is the legacy bind token; `getTokens()` returns per-device tokens
 *   minted by the pairing flow (CONTRACTS-M5 §A). Either credential is accepted.
 *   With no token at all the auth is `enabled:false` (routes answer 401).
 */
export function createDesktopAuth({
  token,
  cookieTtlMs = DESKTOP_COOKIE_TTL_MS,
  cookieName = DESKTOP_COOKIE_NAME,
  getTokens = null,
} = {}) {
  const bindToken = typeof token === 'string' && token.trim().length >= MIN_TOKEN_LENGTH ? token.trim() : null
  const ttlMs = Number.isFinite(cookieTtlMs) && cookieTtlMs > 0 ? Math.floor(cookieTtlMs) : DESKTOP_COOKIE_TTL_MS
  const maxAgeSec = Math.max(1, Math.floor(ttlMs / 1000))
  const cookieFor = value => createHash('sha256').update(`${COOKIE_PREFIX}${value}`).digest('base64url')
  const bindCookie = bindToken ? cookieFor(bindToken) : null

  /** Every credential this host currently accepts (bind + paired devices). */
  function validTokens() {
    const out = []
    if (bindToken) out.push(bindToken)
    try {
      const extra = typeof getTokens === 'function' ? getTokens() : null
      if (Array.isArray(extra)) {
        for (const value of extra) {
          const text = typeof value === 'string' ? value.trim() : ''
          if (text.length >= MIN_TOKEN_LENGTH && !out.includes(text)) out.push(text)
        }
      }
    } catch {
      /* a broken device store must not take auth down */
    }
    return out
  }

  /** `Authorization: Bearer <token>` — bind token or a paired device token. */
  function bearerOf(req) {
    const header = headerOf(req, 'authorization')
    const match = /^Bearer\s+(.+)$/i.exec(header)
    return match ? match[1].trim() : ''
  }

  function checkBearer(req) {
    const presented = bearerOf(req)
    if (!presented) return false
    return validTokens().some(value => constantTimeEqual(presented, value))
  }

  /** Whether the request carries our grant cookie (issued for any valid token). */
  function checkCookie(req) {
    const cookies = parseCookieHeader(headerOf(req, 'cookie'))
    const value = cookies[cookieName]
    if (typeof value !== 'string' || !value) return false
    return validTokens().some(token => constantTimeEqual(value, cookieFor(token)))
  }

  /**
   * Set the grant cookie on a node:http response. `req` is optional: when it
   * carries a valid Bearer credential the cookie is bound to *that* token
   * (device pairing), otherwise the legacy bind token is used.
   */
  function issueCookie(res, req = null) {
    const presented = req ? bearerOf(req) : ''
    const chosen = presented && validTokens().some(value => constantTimeEqual(presented, value))
      ? presented
      : bindToken
    if (!chosen || !res || typeof res.setHeader !== 'function') return false
    const cookieValue = cookieFor(chosen)
    const parts = [
      `${cookieName}=${cookieValue}`,
      'Path=/',
      'HttpOnly',
      'SameSite=Strict',
      `Max-Age=${maxAgeSec}`,
    ]
    if (isSecureRequest(req)) parts.push('Secure')
    const line = parts.join('; ')
    const previous = typeof res.getHeader === 'function' ? res.getHeader('set-cookie') : undefined
    // Keep any other cookie this route set on the same response.
    const list = Array.isArray(previous) ? previous.slice() : previous ? [String(previous)] : []
    list.push(line)
    res.setHeader('set-cookie', list.length === 1 ? list[0] : list)
    return true
  }

  /** `middleware?(req)` — throws-style guard used by callers that prefer one. */
  function middleware(req) {
    return checkCookie(req) || checkBearer(req)
  }

  return {
    /** Whether any credential (bind or paired device) is configured. */
    get enabled() { return validTokens().length > 0 },
    cookieName,
    ttlMs,
    checkBearer,
    checkCookie,
    issueCookie,
    middleware,
    /** Current accepted credential count (diagnostics only, no values). */
    get credentialCount() { return validTokens().length },
  }
}
