/*
 * Host auth: same-origin gates for both surfaces, loopback detection, and the
 * desktop bind token / grant file lifecycle. The token is never logged and
 * never returned to a client.
 */
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { randomBytes } from 'node:crypto'
import path from 'node:path'
import { desktopHeader } from './http.js'

/** Same-origin gate for companion POSTs (`Origin` absent = non-browser). */
function companionOriginOk(request, publicUrl = null) {
  // Browsers label the request itself; that survives proxies that rewrite
  // `Origin`/`Host` and is the cheapest reliable same-origin signal.
  let fetchSite = ''
  try { fetchSite = String(request.headers.get('sec-fetch-site') || '').toLowerCase() } catch {}
  if (fetchSite === 'cross-site') return false
  if (fetchSite === 'same-origin' || fetchSite === 'same-site') return true

  let origin = ''
  try { origin = request.headers.get('origin') || '' } catch { origin = '' }
  if (!origin || origin === 'null') return !origin
  let parsed
  try {
    parsed = new URL(origin)
  } catch {
    return false
  }
  // The `/api` route is served by DSH itself, so the page's origin is the
  // request URL's origin. `Host` is a forbidden fetch header and is not
  // reliably readable from a Request, hence this comparison comes first.
  try {
    const self = new URL(request.url)
    if (self.origin === parsed.origin) return true
    if (self.host === parsed.host) return true
  } catch {}
  let host = ''
  try { host = request.headers.get('host') || '' } catch { host = '' }
  if (host && parsed.host === host) return true
  if (publicUrl) {
    try {
      if (new URL(publicUrl).host === parsed.host) return true
    } catch {}
  }
  return false
}

/**
 * Bind token resolution: config first, then the 0600 state file, else a new
 * 32-byte token persisted to that file. The token is never logged and never
 * returned to a client.
 */
export function resolveDesktopBindToken(settings, logger = null) {
  if (settings.bindToken) return { token: settings.bindToken, source: 'config', file: null }
  const file = settings.tokenFile
  try {
    const text = readFileSync(file, 'utf8').trim()
    if (text.length >= 16) return { token: text, source: 'file', file }
  } catch (error) {
    if (error && error.code !== 'ENOENT') {
      logger?.warn?.(`live2d-fatfish: desktop token file unreadable (${String(error?.message || error)})`)
    }
  }
  const token = randomBytes(32).toString('base64url')
  try {
    mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
    writeFileSync(file, `${token}\n`, { mode: 0o600 })
    try { chmodSync(file, 0o600) } catch {}
    return { token, source: 'generated', file }
  } catch (error) {
    logger?.warn?.(`live2d-fatfish: desktop token not persisted (${String(error?.message || error)})`)
    return { token, source: 'ephemeral', file: null }
  }
}

/**
 * Ensure the grant file the presence JSON advertises exists (0600) and holds
 * the token the desktop routes actually accept.
 *
 * `resolveDesktopBindToken` prefers a configured `desktop.bindToken` and then
 * leaves `file: null` — a same-machine shell that only reads the presence file
 * would have nothing to bind with. Persisting the effective token to the state
 * file (the frozen §1 `grantFile` mechanism) keeps config-first hosts
 * discoverable without asking the owner to copy a token into hosts.json.
 *
 * The path is returned even when the token is already persisted, so callers can
 * advertise it. The token is never logged.
 */
export function ensureDesktopGrantFile(settings, resolved, logger = null) {
  const file = settings && typeof settings.tokenFile === 'string' && settings.tokenFile.trim()
    ? settings.tokenFile
    : null
  const token = resolved && typeof resolved.token === 'string' && resolved.token.length >= 16
    ? resolved.token
    : null
  if (!file || !token) return null
  try {
    let current = null
    try {
      current = readFileSync(file, 'utf8').trim()
    } catch (error) {
      if (error && error.code !== 'ENOENT') {
        logger?.warn?.(`live2d-fatfish: desktop grant file unreadable (${String(error?.message || error)})`)
      }
    }
    if (current !== token) {
      mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
      writeFileSync(file, `${token}\n`, { mode: 0o600 })
    }
    try { chmodSync(file, 0o600) } catch {}
    return file
  } catch (error) {
    logger?.warn?.(`live2d-fatfish: desktop grant file not written (${String(error?.message || error)})`)
    return null
  }
}

/** Loopback hostname (`localhost`, `127.x`, `::1`), brackets stripped. */
function isLoopbackHostname(hostname) {
  const name = String(hostname || '').trim().toLowerCase().replace(/^\[|\]$/g, '')
  return name === 'localhost' || name === '::1' || name === '0:0:0:0:0:0:0:1' || /^127\./.test(name)
}

/** `127.0.0.1:8080` / `[::1]:8080` -> the loopback verdict of the bare host. */
function isLoopbackHostHeader(host) {
  const text = String(host || '').trim().toLowerCase()
  if (!text) return false
  if (text.startsWith('[')) {
    const end = text.indexOf(']')
    return end > 0 ? isLoopbackHostname(text.slice(1, end)) : false
  }
  return isLoopbackHostname(text.split(':')[0])
}

/**
 * R10 follow-up (code-review B2): Origin / `Sec-Fetch-Site` gate for desktop
 * POSTs, mirroring the Web API's `companionOriginOk`.
 *
 * - a browser-labelled `cross-site` request is rejected;
 * - `same-origin`/`same-site` is accepted;
 * - no `Origin` at all is a non-browser caller (curl) and stays allowed;
 * - otherwise the origin must be the same host (directly or via a proxy's
 *   forwarded host / the configured publicUrl), or a loopback origin talking
 *   to a loopback listener ("同源或本机").
 */
function desktopOriginOk(req, settings) {
  const fetchSite = desktopHeader(req, 'sec-fetch-site').toLowerCase()
  if (fetchSite === 'cross-site') return false
  if (fetchSite === 'same-origin' || fetchSite === 'same-site') return true
  const origin = desktopHeader(req, 'origin')
  if (!origin || origin === 'null') return !origin
  let parsed
  try {
    parsed = new URL(origin)
  } catch {
    return false
  }
  const host = desktopHeader(req, 'host')
  const forwarded = desktopHeader(req, 'x-forwarded-host')
  for (const candidate of [host, forwarded]) {
    if (candidate && parsed.host === candidate) return true
  }
  if (isLoopbackHostname(parsed.hostname) && (isLoopbackHostHeader(host) || isLoopbackHostHeader(forwarded))) {
    return true
  }
  if (settings.publicUrl) {
    try {
      if (new URL(settings.publicUrl).host === parsed.host) return true
    } catch {}
  }
  return false
}

/** Same-origin gate for state-changing POSTs (no Origin = non-browser client). */
function originAllowed(req, settings) {
  const origin = desktopHeader(req, 'origin')
  if (!origin || origin === 'null') return !origin
  let parsed
  try {
    parsed = new URL(origin)
  } catch {
    return false
  }
  const host = desktopHeader(req, 'host')
  if (host && parsed.host === host) return true
  if (settings.publicUrl) {
    try {
      if (new URL(settings.publicUrl).host === parsed.host) return true
    } catch {}
  }
  // A WebView2/Tauri page loaded from the host's own loopback origin is the
  // normal case; anything else is a cross-origin caller and gets 403.
  return false
}

export {
  companionOriginOk, desktopOriginOk, originAllowed,
  isLoopbackHostname, isLoopbackHostHeader,
}
