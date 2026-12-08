/**
 * W2 · desktop bind auth (AC2).
 *
 * Covers `plugin/bridge/desktop-auth.js`: constant-time bearer/cookie checks,
 * the HttpOnly/SameSite cookie attributes, `Secure` on TLS, and the fail-closed
 * behaviour when no bind token is configured.
 *
 * Run: node --test test/desktop-auth.test.mjs
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  createDesktopAuth,
  constantTimeEqual,
  parseCookieHeader,
  DESKTOP_COOKIE_NAME,
} from '../bridge/desktop-auth.js'

const TOKEN = 'bind-token-0123456789abcdef0123456789'
const BAD_TOKEN = 'not-the-bind-token-000000000000'

function fakeRequest({ authorization, cookie, secure } = {}) {
  const headers = {}
  if (authorization !== undefined) headers.authorization = authorization
  if (cookie !== undefined) headers.cookie = cookie
  return { headers, secure: Boolean(secure) }
}

function fakeResponse() {
  const headers = new Map()
  return {
    headers,
    setHeader(name, value) { headers.set(String(name).toLowerCase(), value) },
    getHeader(name) { return headers.get(String(name).toLowerCase()) },
    setCookies() {
      const value = headers.get('set-cookie')
      return Array.isArray(value) ? value : value ? [value] : []
    },
  }
}

/** Extract `name=value` pairs into a request-style `Cookie` header. */
function cookieHeaderFrom(setCookieLines) {
  return setCookieLines
    .map(line => String(line).split(';')[0].trim())
    .filter(Boolean)
    .join('; ')
}

test('constant-time compare matches equal strings only', () => {
  assert.equal(constantTimeEqual('abc', 'abc'), true)
  assert.equal(constantTimeEqual('abc', 'abd'), false)
  assert.equal(constantTimeEqual('abc', 'abcd'), false)
  assert.equal(constantTimeEqual('', ''), true)
})

test('cookie header parsing handles spacing, quotes and empties', () => {
  const parsed = parseCookieHeader(`a=1; ${DESKTOP_COOKIE_NAME}=xyz; quoted="q v"; broken; =nope`)
  assert.equal(parsed.a, '1')
  assert.equal(parsed[DESKTOP_COOKIE_NAME], 'xyz')
  assert.equal(parsed.quoted, 'q v')
  assert.equal(parsed[''], undefined)
})

test('bearer check accepts only the configured token', () => {
  const auth = createDesktopAuth({ token: TOKEN })
  assert.equal(auth.enabled, true)
  assert.equal(auth.checkBearer(fakeRequest({ authorization: `Bearer ${TOKEN}` })), true)
  assert.equal(auth.checkBearer(fakeRequest({ authorization: `bearer ${TOKEN}` })), true)
  assert.equal(auth.checkBearer(fakeRequest({ authorization: `Bearer ${BAD_TOKEN}` })), false)
  assert.equal(auth.checkBearer(fakeRequest({ authorization: TOKEN })), false)
  assert.equal(auth.checkBearer(fakeRequest({})), false)
  assert.equal(auth.checkBearer(fakeRequest({ authorization: 'Basic abc' })), false)
})

test('issueCookie + checkCookie round-trips and sets hardened attributes', () => {
  const auth = createDesktopAuth({ token: TOKEN, cookieTtlMs: 60 * 60 * 1000 })
  const res = fakeResponse()
  assert.equal(auth.issueCookie(res), true)
  const lines = res.setCookies()
  assert.equal(lines.length, 1)
  const line = lines[0]
  assert.match(line, new RegExp(`^${DESKTOP_COOKIE_NAME}=`))
  assert.match(line, /HttpOnly/)
  assert.match(line, /SameSite=Strict/)
  assert.match(line, /Path=\//)
  // 1 h -> 3600 s
  assert.match(line, /Max-Age=3600/)
  // Plain HTTP keeps the cookie usable on 127.0.0.1.
  assert.doesNotMatch(line, /Secure/)

  const cookie = cookieHeaderFrom(lines)
  assert.equal(auth.checkCookie(fakeRequest({ cookie })), true)
  assert.equal(auth.checkCookie(fakeRequest({ cookie: `${DESKTOP_COOKIE_NAME}=forged` })), false)
  assert.equal(auth.checkCookie(fakeRequest({})), false)
  // A bearer token is not a cookie.
  assert.equal(auth.checkCookie(fakeRequest({ cookie: `${DESKTOP_COOKIE_NAME}=${TOKEN}` })), false)

  // The cookie value is a digest, never the bind token itself.
  assert.equal(cookie.includes(TOKEN), false)
})

test('issueCookie adds Secure for TLS requests only', () => {
  const auth = createDesktopAuth({ token: TOKEN })
  const plain = fakeResponse()
  auth.issueCookie(plain, { headers: {}, secure: false })
  assert.doesNotMatch(plain.setCookies()[0], /Secure/)

  const tls = fakeResponse()
  auth.issueCookie(tls, { headers: {}, secure: true })
  assert.match(tls.setCookies()[0], /Secure/)

  const forwarded = fakeResponse()
  auth.issueCookie(forwarded, { headers: { 'x-forwarded-proto': 'https' }, socket: {} })
  assert.match(forwarded.setCookies()[0], /Secure/)
})

test('issueCookie keeps a previously set cookie on the response', () => {
  const auth = createDesktopAuth({ token: TOKEN })
  const res = fakeResponse()
  res.setHeader('set-cookie', 'other=1; Path=/')
  auth.issueCookie(res)
  const lines = res.setCookies()
  assert.equal(lines.length, 2)
  assert.equal(lines[0], 'other=1; Path=/')
  assert.match(lines[1], /^fatfish_desktop=/)
})

test('a missing or too-short token fails closed', () => {
  for (const token of [undefined, '', 'short-token']) {
    const auth = createDesktopAuth({ token })
    assert.equal(auth.enabled, false)
    assert.equal(auth.checkBearer(fakeRequest({ authorization: `Bearer ${token || ''}` })), false)
    assert.equal(auth.checkCookie(fakeRequest({ cookie: `${DESKTOP_COOKIE_NAME}=x` })), false)
    const res = fakeResponse()
    assert.equal(auth.issueCookie(res), false)
    assert.equal(res.setCookies().length, 0)
  }
})
