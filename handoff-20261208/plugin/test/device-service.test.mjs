/**
 * R10 M5 · device pairing + token service.
 *
 * Covers `plugin/bridge/device-service.js`: offer validation, per-IP rate
 * limiting, 120 s TTL, five wrong secrets voiding the code, approval minting a
 * per-device token (returned once via status, same until TTL), revocation, and
 * the 0600 `devices.json` persistence (secret hashed, devices reloadable).
 *
 * Run: node --test test/device-service.test.mjs
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { assertPrivate } from './_private.mjs'
import {
  PAIR_CODE_TTL_MS,
  PAIR_MAX_ATTEMPTS,
  PAIR_RATE_LIMIT,
  createDeviceService,
  hashPairSecret,
  maskPairCode,
  sameSecret,
  validatePairOffer,
} from '../bridge/device-service.js'

function tempDir() {
  return mkdtempSync(path.join(os.tmpdir(), 'fatfish-device-'))
}

function makeService(overrides = {}) {
  const dir = overrides.dir || tempDir()
  let clock = overrides.start ?? 1_700_000_000_000
  const service = createDeviceService({
    stateDir: dir,
    hostId: overrides.hostId ?? 'luo-test',
    label: overrides.label ?? '姐姐·测试',
    now: () => clock,
    codeTtlMs: overrides.codeTtlMs,
    rateLimit: overrides.rateLimit,
    rateWindowMs: overrides.rateWindowMs,
    maxAttempts: overrides.maxAttempts,
    logger: overrides.logger,
  })
  return {
    service,
    dir,
    advance(ms) { clock += ms },
    get clock() { return clock },
    cleanup() { rmSync(dir, { recursive: true, force: true }) },
  }
}

const SECRET = 'secret-0123456789abcdef'

test('offer validation, code masking and secret hashing', () => {
  assert.equal(PAIR_CODE_TTL_MS, 120_000)
  assert.equal(PAIR_RATE_LIMIT, 5)
  assert.equal(PAIR_MAX_ATTEMPTS, 5)
  assert.deepEqual(validatePairOffer({ code: '123456', secret: SECRET, deviceName: '客厅 PC' }), {
    ok: true, code: '123456', secret: SECRET, deviceName: '客厅 PC',
  })
  assert.equal(validatePairOffer({ code: '12345', secret: SECRET }).reason, 'code-invalid')
  assert.equal(validatePairOffer({ code: '12345a', secret: SECRET }).reason, 'code-invalid')
  assert.equal(validatePairOffer({ code: '123456', secret: 'short' }).reason, 'secret-invalid')
  assert.equal(validatePairOffer({ code: '123456', secret: SECRET }).deviceName, '桌面设备')
  assert.equal(maskPairCode('123456'), '•••456')
  assert.equal(maskPairCode('xyz'), '••••••')
  assert.equal(sameSecret('abc', 'abc'), true)
  assert.equal(sameSecret('abc', 'abd'), false)
  assert.equal(sameSecret('', ''), false)
  assert.equal(hashPairSecret(SECRET), hashPairSecret(SECRET))
  assert.notEqual(hashPairSecret(SECRET), SECRET)
})

test('offer registers a pending code; status is pending until approval', () => {
  const ctx = makeService()
  try {
    const offer = ctx.service.offer({ code: '123456', secret: SECRET, deviceName: '客厅 PC' }, { ip: '10.0.0.2' })
    assert.equal(offer.ok, true)
    assert.equal(offer.expiresAt, ctx.clock + PAIR_CODE_TTL_MS)

    const pending = ctx.service.status({ code: '123456', secret: SECRET })
    assert.deepEqual({ ok: pending.ok, state: pending.state }, { ok: true, state: 'pending' })

    const view = ctx.service.pendingList()
    assert.equal(view.pending.length, 1)
    assert.equal(view.pending[0].code, '123456')
    assert.equal(view.pending[0].codeMasked, '•••456')
    assert.equal(view.pending[0].deviceName, '客厅 PC')
    assert.equal('token' in view.pending[0], false, 'pending view never carries a token')

    // The file is 0600 and the pairing secret is stored hashed, never plaintext.
    const file = path.join(ctx.dir, 'devices.json')
    assertPrivate(file)
    const stored = readFileSync(file, 'utf8')
    assert.equal(stored.includes(SECRET), false)
    assert.equal(JSON.parse(stored).pending[0].secretHash, hashPairSecret(SECRET))
  } finally {
    ctx.cleanup()
  }
})

test('per-IP rate limit: 5 offers per minute', () => {
  const ctx = makeService({ rateLimit: 5, rateWindowMs: 60_000 })
  try {
    for (let i = 0; i < 5; i += 1) {
      const result = ctx.service.offer({ code: String(100000 + i), secret: SECRET }, { ip: '10.0.0.2' })
      assert.equal(result.ok, true)
    }
    const blocked = ctx.service.offer({ code: '999999', secret: SECRET }, { ip: '10.0.0.2' })
    assert.deepEqual({ ok: blocked.ok, reason: blocked.reason, status: blocked.status }, {
      ok: false, reason: 'rate-limited', status: 429,
    })
    // Another IP is unaffected.
    assert.equal(ctx.service.offer({ code: '888888', secret: SECRET }, { ip: '10.0.0.3' }).ok, true)
    // The sliding window frees up after a minute.
    ctx.advance(61_000)
    assert.equal(ctx.service.offer({ code: '777777', secret: SECRET }, { ip: '10.0.0.2' }).ok, true)
  } finally {
    ctx.cleanup()
  }
})

test('five wrong secrets void the code', () => {
  const ctx = makeService()
  try {
    ctx.service.offer({ code: '123456', secret: SECRET }, { ip: '10.0.0.2' })
    for (let i = 0; i < 4; i += 1) {
      const bad = ctx.service.status({ code: '123456', secret: 'wrong-secret-0000' })
      assert.deepEqual({ ok: bad.ok, reason: bad.reason, status: bad.status }, {
        ok: false, reason: 'bad-secret', status: 403,
      })
    }
    const fourth = ctx.service.status({ code: '123456', secret: SECRET })
    assert.equal(fourth.state, 'pending', 'attempts reset only on a correct secret? no: the counter is cumulative')
    const fifth = ctx.service.status({ code: '123456', secret: 'wrong-secret-1111' })
    assert.equal(fifth.reason, 'bad-secret')
    const nowDenied = ctx.service.status({ code: '123456', secret: SECRET })
    assert.deepEqual({ ok: nowDenied.ok, state: nowDenied.state }, { ok: true, state: 'denied' })
  } finally {
    ctx.cleanup()
  }
})

test('a pending code expires after the TTL', () => {
  const ctx = makeService()
  try {
    ctx.service.offer({ code: '123456', secret: SECRET }, { ip: '10.0.0.2' })
    ctx.advance(PAIR_CODE_TTL_MS + 1)
    const status = ctx.service.status({ code: '123456', secret: SECRET })
    assert.deepEqual({ ok: status.ok, state: status.state }, { ok: true, state: 'expired' })
    // Approving an expired code is refused.
    const approval = ctx.service.approve({ code: '123456', allow: true })
    assert.deepEqual({ ok: approval.ok, reason: approval.reason, status: approval.status }, {
      ok: false, reason: 'pair-expired', status: 410,
    })
  } finally {
    ctx.cleanup()
  }
})

test('approval mints one device token, returned twice until the TTL, and revoke kills it', () => {
  const ctx = makeService()
  try {
    ctx.service.offer({ code: '123456', secret: SECRET, deviceName: '客厅 PC' }, { ip: '10.0.0.2' })

    const denied = ctx.service.approve({ code: '123456', allow: false })
    assert.deepEqual({ ok: denied.ok, denied: denied.denied }, { ok: true, denied: true })
    assert.deepEqual(ctx.service.status({ code: '123456', secret: SECRET }).state, 'denied')

    ctx.service.offer({ code: '654321', secret: SECRET, deviceName: '客厅 PC' }, { ip: '10.0.0.2' })
    const approval = ctx.service.approve({ code: '654321', allow: true })
    assert.equal(approval.ok, true)
    assert.equal(approval.device.name, '客厅 PC')
    assert.equal(typeof approval.device.deviceId, 'string')
    assert.equal('token' in approval.device, false, 'the panel response never carries the token')

    const first = ctx.service.status({ code: '654321', secret: SECRET })
    const second = ctx.service.status({ code: '654321', secret: SECRET })
    assert.equal(first.state, 'approved')
    assert.equal(typeof first.token, 'string')
    assert.equal(first.hostId, 'luo-test')
    assert.equal(second.token, first.token, 'the same token until the code TTL ends')

    assert.equal(ctx.service.tokens().includes(first.token), true)
    const verified = ctx.service.verifyToken(first.token)
    assert.equal(verified.deviceId, approval.device.deviceId)
    assert.equal(ctx.service.verifyToken('nope'), null)

    // The token is persisted (hash-free 0600 file) so a restart keeps the device.
    const stored = JSON.parse(readFileSync(path.join(ctx.dir, 'devices.json'), 'utf8'))
    assert.equal(stored.devices[0].token, first.token)
    const reopened = createDeviceService({ stateDir: ctx.dir })
    assert.equal(reopened.verifyToken(first.token).deviceId, approval.device.deviceId)
    assert.equal(reopened.tokens().includes(first.token), true)

    const revoked = ctx.service.revoke({ deviceId: approval.device.deviceId })
    assert.deepEqual({ ok: revoked.ok, revoked: revoked.revoked }, { ok: true, revoked: true })
    assert.equal(ctx.service.verifyToken(first.token), null)
    assert.equal(ctx.service.tokens().includes(first.token), false)
    assert.equal(ctx.service.revoke({ deviceId: 'nope' }).revoked, false)
  } finally {
    ctx.cleanup()
  }
})

test('an approved token expires with the code TTL and cannot be re-read', () => {
  const ctx = makeService()
  try {
    ctx.service.offer({ code: '123456', secret: SECRET }, { ip: '10.0.0.2' })
    ctx.service.approve({ code: '123456', allow: true })
    const token = ctx.service.status({ code: '123456', secret: SECRET }).token
    assert.equal(typeof token, 'string')
    ctx.advance(PAIR_CODE_TTL_MS + 1)
    const after = ctx.service.status({ code: '123456', secret: SECRET })
    assert.deepEqual({ ok: after.ok, state: after.state, token: after.token }, { ok: true, state: 'expired', token: undefined })
    // The already-minted device credential stays valid (status just stops echoing it).
    assert.equal(ctx.service.verifyToken(token).deviceId.startsWith('dev-'), true)
  } finally {
    ctx.cleanup()
  }
})
