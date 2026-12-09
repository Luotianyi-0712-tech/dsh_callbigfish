/*
 * Host HTTP primitives shared by both surfaces: the Web route writes fetch
 * Responses, the desktop route owns raw node:http req/res. Keeping the body
 * readers here means one hard cap and one error vocabulary.
 */
import { COMPANION_JSON_MAX_BODY } from './limits.js'

/** Read one header from a node request (string, trimmed). */
function desktopHeader(req, name) {
  const headers = req && req.headers && typeof req.headers === 'object' ? req.headers : null
  if (!headers) return ''
  const value = headers[name] ?? headers[name.toLowerCase()]
  if (Array.isArray(value)) return value.join(', ').trim()
  return typeof value === 'string' ? value.trim() : ''
}

function isHeadRequest(req) {
  return Boolean(req && req.method === 'HEAD')
}

function sendText(req, res, status, text, headers = {}) {
  const body = String(text)
  res.writeHead(status, {
    'content-type': 'text/plain; charset=utf-8',
    'content-length': String(Buffer.byteLength(body)),
    'cache-control': 'no-store',
    ...headers,
  })
  res.end(isHeadRequest(req) ? undefined : body)
}

function sendJson(req, res, status, value, headers = {}) {
  const body = JSON.stringify(value)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': String(Buffer.byteLength(body)),
    'cache-control': 'no-store',
    ...(status === 401 ? { 'www-authenticate': 'Bearer realm="live2d-fatfish"' } : {}),
    ...headers,
  })
  res.end(isHeadRequest(req) ? undefined : body)
}

function sendBytes(req, res, status, bytes, headers = {}) {
  res.writeHead(status, {
    'content-length': String(bytes.length),
    'cache-control': 'public, max-age=3600',
    ...headers,
  })
  res.end(isHeadRequest(req) ? undefined : bytes)
}

/** Read a request body with a hard cap; rejects oversized/invalid bodies. */
function readRequestBody(req, limit) {
  return new Promise(resolve => {
    let size = 0
    const chunks = []
    let done = false
    const finish = (ok, reason, text) => {
      if (done) return
      done = true
      resolve({ ok, reason, text })
    }
    req.on('data', chunk => {
      if (done) return
      size += chunk.length
      if (size > limit) {
        // Do not destroy the socket here: the handler still owes the caller a
        // 413. Pausing stops the flood; the response closes the connection.
        finish(false, 'body-too-large')
        try { req.pause() } catch {}
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => finish(true, null, Buffer.concat(chunks).toString('utf8')))
    req.on('error', () => finish(false, 'unreadable-body'))
  })
}

async function readJsonBody(request, limit) {
  let text
  try {
    text = await request.text()
  } catch {
    return { ok: false, reason: 'unreadable-body' }
  }
  if (text.length > limit) return { ok: false, reason: 'body-too-large' }
  if (!text.trim()) return { ok: true, body: {} }
  try {
    const body = JSON.parse(text)
    if (!body || typeof body !== 'object' || Array.isArray(body)) return { ok: false, reason: 'invalid-body' }
    return { ok: true, body }
  } catch {
    return { ok: false, reason: 'invalid-json' }
  }
}

function json(body, status = 200) {
  return Response.json(body, {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  })
}

/** Parse one desktop JSON body; returns `{ok, body}` or a ready `{status, reason}`. */
async function readJsonRequest(req, limit = COMPANION_JSON_MAX_BODY) {
  const body = await readRequestBody(req, limit)
  if (!body.ok) return { ok: false, status: body.reason === 'body-too-large' ? 413 : 400, reason: body.reason }
  let parsed = null
  try {
    parsed = body.text.trim() ? JSON.parse(body.text) : {}
  } catch {
    return { ok: false, status: 400, reason: 'invalid-json' }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, status: 400, reason: 'invalid-body' }
  }
  return { ok: true, body: parsed }
}

export {
  desktopHeader, isHeadRequest, sendText, sendJson, sendBytes,
  readRequestBody, json, readJsonBody, readJsonRequest,
}
