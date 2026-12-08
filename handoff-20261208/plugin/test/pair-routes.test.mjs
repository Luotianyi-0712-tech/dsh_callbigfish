/**
 * R10 M5 · pairing routes + per-device credential over the wire.
 *
 * Proves the frozen M5 surface:
 *   - POST /desktop/live2d/pair/offer (Tauri-origin CORS only, no token, 429 at
 *     five offers/minute);
 *   - GET /desktop/live2d/pair/status (secret check, pending → approved with a
 *     one-time token);
 *   - Web ops pair-pending / pair-approve / device-revoke (same-origin);
 *   - a paired device token authenticates `/desktop/live2d/*` exactly like the
 *     legacy bind token, and revocation kills only that device.
 *
 * Run: node --test test/pair-routes.test.mjs
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtempSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { createDesktopRoutes, createModelRoute } from '../routes.js'
import { createCueBus } from '../bridge/cue-bus.js'
import { createDeviceService } from '../bridge/device-service.js'

const TOKEN = 'm5-bind-token-0123456789abcdef012345'
const SECRET = 'pair-secret-0123456789abcdef'
const TAURI_ORIGIN = 'tauri://localhost'

function tempDir(prefix = 'fatfish-pair-') {
  return mkdtempSync(path.join(os.tmpdir(), prefix))
}

function makeConfig(stateDir) {
  return {
    desktop: {
      enabled: true,
      bindToken: TOKEN,
      hostId: 'luo-test',
      label: '姐姐·测试',
      stateDir,
    },
  }
}

function matchRoute(routes, pathname) {
  for (const route of routes) {
    if (route.kind === 'exact' && route.path === pathname) return route
    if (route.kind === 'prefix' && (pathname === route.path || pathname.startsWith(`${route.path}/`))) return route
  }
  return null
}

async function startServer(built) {
  const server = createServer((req, res) => {
    const pathname = new URL(req.url || '/', 'http://x').pathname
    const route = matchRoute(built.routes, pathname)
    if (!route) {
      res.writeHead(404)
      res.end()
      return
    }
    Promise.resolve(route.handler(req, res)).catch(() => {
      try { res.destroy() } catch {}
    })
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  return {
    port: server.address().port,
    close: () => new Promise(resolve => server.close(() => resolve())),
  }
}

function httpRequest(port, { method = 'GET', path: requestPath = '/', headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    import('node:http').then(({ request }) => {
      const req = request({ host: '127.0.0.1', port, method, path: requestPath, headers }, res => {
        const chunks = []
        res.on('data', chunk => chunks.push(chunk))
        res.on('end', () => resolve({
          status: res.statusCode,
          headers: res.headers,
          text: Buffer.concat(chunks).toString('utf8'),
        }))
      })
      req.on('error', reject)
      if (body != null) req.write(typeof body === 'string' ? body : JSON.stringify(body))
      req.end()
    }, reject)
  })
}

function jsonOf(response) {
  try { return JSON.parse(response.text) } catch { return null }
}

async function makeHarness() {
  const stateDir = tempDir()
  const device = createDeviceService({ stateDir, hostId: 'luo-test', label: '姐姐·测试' })
  const built = createDesktopRoutes(makeConfig(stateDir), { bus: createCueBus({ ringSize: 8 }) }, {
    libDir: tempDir('fatfish-pair-lib-'),
    device,
  })
  const server = await startServer(built)
  const web = createModelRoute(makeConfig(stateDir), { device })
  return { stateDir, device, built, server, web }
}

function offerBody(code = '123456', deviceName = '客厅 PC') {
  return { code, secret: SECRET, deviceName }
}

test('pair/offer answers only the Tauri origins and counts against the rate limit', async () => {
  const harness = await makeHarness()
  try {
    const preflight = await httpRequest(harness.server.port, {
      method: 'OPTIONS',
      path: '/desktop/live2d/pair/offer',
      headers: { origin: TAURI_ORIGIN, 'access-control-request-method': 'POST' },
    })
    assert.equal(preflight.status, 204)
    assert.equal(preflight.headers['access-control-allow-origin'], TAURI_ORIGIN)
    assert.match(preflight.headers['access-control-allow-headers'], /content-type/i)

    const crossOrigin = await httpRequest(harness.server.port, {
      method: 'POST',
      path: '/desktop/live2d/pair/offer',
      headers: { origin: 'https://evil.example', 'content-type': 'application/json' },
      body: offerBody(),
    })
    assert.equal(crossOrigin.status, 403)
    assert.equal(jsonOf(crossOrigin).reason, 'cross-origin')

    const valid = await httpRequest(harness.server.port, {
      method: 'POST',
      path: '/desktop/live2d/pair/offer',
      headers: { origin: TAURI_ORIGIN, 'content-type': 'application/json' },
      body: offerBody('123456'),
    })
    assert.equal(valid.status, 200)
    assert.equal(valid.headers['access-control-allow-origin'], TAURI_ORIGIN)
    const body = jsonOf(valid)
    assert.equal(body.ok, true)
    assert.equal(typeof body.expiresAt, 'number')

    // Five offers per minute; the sixth (including the one above) is throttled.
    for (let i = 0; i < 4; i += 1) {
      const response = await httpRequest(harness.server.port, {
        method: 'POST',
        path: '/desktop/live2d/pair/offer',
        headers: { origin: TAURI_ORIGIN, 'content-type': 'application/json' },
        body: offerBody(String(200000 + i)),
      })
      assert.equal(response.status, 200)
    }
    const limited = await httpRequest(harness.server.port, {
      method: 'POST',
      path: '/desktop/live2d/pair/offer',
      headers: { origin: TAURI_ORIGIN, 'content-type': 'application/json' },
      body: offerBody('999999'),
    })
    assert.equal(limited.status, 429)
    assert.equal(jsonOf(limited).reason, 'rate-limited')
  } finally {
    await harness.server.close()
  }
})

test('pair/status checks the secret and returns the device token once approved', async () => {
  const harness = await makeHarness()
  try {
    const offer = await httpRequest(harness.server.port, {
      method: 'POST',
      path: '/desktop/live2d/pair/offer',
      headers: { origin: TAURI_ORIGIN, 'content-type': 'application/json' },
      body: offerBody('123456'),
    })
    assert.equal(offer.status, 200)

    const pending = await httpRequest(harness.server.port, {
      path: '/desktop/live2d/pair/status?code=123456&secret=' + SECRET,
      headers: { origin: TAURI_ORIGIN },
    })
    assert.equal(pending.status, 200)
    assert.equal(jsonOf(pending).state, 'pending')

    const bad = await httpRequest(harness.server.port, {
      path: '/desktop/live2d/pair/status?code=123456&secret=wrong-secret-000000',
      headers: { origin: TAURI_ORIGIN },
    })
    assert.equal(bad.status, 403)
    assert.equal(jsonOf(bad).reason, 'bad-secret')

    // The owner approves from the DSH page (same-origin Web op).
    const approved = await harness.web.handle(new Request('http://x/api/live2d-fatfish?op=pair-approve', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'sec-fetch-site': 'same-origin' },
      body: JSON.stringify({ code: '123456', allow: true }),
    }))
    assert.equal(approved.status, 200)
    const approval = await approved.json()
    assert.equal(approval.ok, true)
    assert.equal(approval.device.name, '客厅 PC')
    assert.equal('token' in approval.device, false)

    const status = await httpRequest(harness.server.port, {
      path: '/desktop/live2d/pair/status?code=123456&secret=' + SECRET,
      headers: { origin: TAURI_ORIGIN },
    })
    const statusBody = jsonOf(status)
    assert.equal(status.status, 200)
    assert.equal(statusBody.state, 'approved')
    assert.equal(typeof statusBody.token, 'string')
    assert.equal(statusBody.hostId, 'luo-test')

    // The pending view for the panel lists the device, never the token.
    const pendingView = await harness.web.handle(new Request('http://x/api/live2d-fatfish?op=pair-pending'))
    const pendingBody = await pendingView.json()
    assert.equal(pendingBody.ok, true)
    assert.equal(pendingBody.devices.length, 1)
    assert.equal(pendingBody.devices[0].name, '客厅 PC')
    assert.equal(pendingBody.pending.length, 0, 'an approved code leaves the waiting list')
  } finally {
    await harness.server.close()
  }
})

test('a paired device token authenticates like bindToken; revoke kills only it', async () => {
  const harness = await makeHarness()
  try {
    await harness.server.close()
    const server = await startServer(harness.built)
    try {
      await httpRequest(server.port, {
        method: 'POST',
        path: '/desktop/live2d/pair/offer',
        headers: { origin: TAURI_ORIGIN, 'content-type': 'application/json' },
        body: offerBody('123456', '客厅 PC'),
      })
      const approval = await harness.web.handle(new Request('http://x/api/live2d-fatfish?op=pair-approve', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ code: '123456', allow: true }),
      }))
      const deviceId = (await approval.json()).device.deviceId
      const status = await httpRequest(server.port, {
        path: '/desktop/live2d/pair/status?code=123456&secret=' + SECRET,
      })
      const deviceToken = jsonOf(status).token
      assert.equal(typeof deviceToken, 'string')

      // Bearer: device token reaches /info (and the response never echoes it).
      const info = await httpRequest(server.port, {
        path: '/desktop/live2d/info',
        headers: { authorization: `Bearer ${deviceToken}` },
      })
      assert.equal(info.status, 200)
      assert.equal(jsonOf(info).pairing.devices, 1)
      assert.equal(info.text.includes(deviceToken), false)

      // Cookie: the device token can bind a cookie too (same as bindToken).
      const bound = await httpRequest(server.port, {
        method: 'POST',
        path: '/desktop/live2d/auth',
        headers: { authorization: `Bearer ${deviceToken}` },
      })
      assert.equal(bound.status, 200)
      const cookie = (bound.headers['set-cookie'] || [])
        .map(line => String(line).split(';')[0].trim()).filter(Boolean).join('; ')
      const withCookie = await httpRequest(server.port, { path: '/desktop/live2d/info', headers: { cookie } })
      assert.equal(withCookie.status, 200)

      // The legacy bind token keeps working alongside devices.
      const bindInfo = await httpRequest(server.port, {
        path: '/desktop/live2d/info',
        headers: { authorization: `Bearer ${TOKEN}` },
      })
      assert.equal(bindInfo.status, 200)

      const crossOrigin = await harness.web.handle(new Request('http://x/api/live2d-fatfish?op=device-revoke', {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: 'https://evil.example' },
        body: JSON.stringify({ deviceId }),
      }))
      assert.equal(crossOrigin.status, 403)

      const revoked = await harness.web.handle(new Request('http://x/api/live2d-fatfish?op=device-revoke', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ deviceId }),
      }))
      assert.equal(revoked.status, 200)
      assert.equal((await revoked.json()).revoked, true)

      const afterRevoke = await httpRequest(server.port, {
        path: '/desktop/live2d/info',
        headers: { authorization: `Bearer ${deviceToken}` },
      })
      assert.equal(afterRevoke.status, 401)
      // A cookie minted for the revoked device stops working as well.
      const staleCookie = await httpRequest(server.port, { path: '/desktop/live2d/info', headers: { cookie } })
      assert.equal(staleCookie.status, 401)
      const bindStillOk = await httpRequest(server.port, {
        path: '/desktop/live2d/info',
        headers: { authorization: `Bearer ${TOKEN}` },
      })
      assert.equal(bindStillOk.status, 200)
    } finally {
      await server.close()
    }
  } finally {
    /* the first server instance was closed above */
  }
})
