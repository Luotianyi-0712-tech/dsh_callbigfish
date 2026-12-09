/**
 * W2 · host presence file (AC2).
 *
 * Covers `plugin/bridge/presence.js`: directory creation, 0600 file mode,
 * secret-free payload, heartbeat rewrites, and removal on stop — plus the R10
 * M1 contract (§1): platform default paths, a 2 s heartbeat, `grantFile`,
 * failure logging/retry, and "stop never deletes another instance's file".
 *
 * Run: node --test test/desktop-presence.test.mjs
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, rmSync, writeFileSync,
} from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { assertPrivate, assertPrivateDir } from './_private.mjs'
import {
  PRESENCE_DEFER_ORIGIN_MS,
  PRESENCE_HEARTBEAT_MS,
  createPresence,
  defaultPresenceFile,
  readPresenceFile,
  resolvePresenceFile,
} from '../bridge/presence.js'

function tempDir() {
  return mkdtempSync(path.join(os.tmpdir(), 'fatfish-presence-'))
}

function wait(ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

test('presence heartbeats a 0600 file and removes it on stop', async () => {
  const dir = tempDir()
  const file = path.join(dir, 'nested', 'deeper', 'presence.json')
  const presence = createPresence({
    file,
    info: { hostId: 'luo-linux', label: '姐姐·DSH', protocol: 1, port: 3080 },
    heartbeatMs: 100,
  })
  try {
    assert.equal(presence.path, path.resolve(file))
    assert.equal(presence.start(), true)
    assert.equal(presence.running, true)
    assert.equal(existsSync(file), true)

    // Directory was created for us and is private: POSIX 0700, and on Windows
    // the ACL grants no interactive user (Node synthesises no POSIX modes).
    assertPrivateDir(path.dirname(file))
    assertPrivate(file)

    const first = JSON.parse(readFileSync(file, 'utf8'))
    assert.equal(first.hostId, 'luo-linux')
    assert.equal(first.label, '姐姐·DSH')
    assert.equal(first.heartbeatMs, 100)
    assert.equal(first.v, 1)
    assert.equal(typeof first.pid, 'number')
    assert.equal(typeof first.updatedAt, 'number')
    assert.equal(typeof first.startedAt, 'number')

    // Heartbeat rewrites the file (updatedAt advances).
    await wait(260)
    const second = JSON.parse(readFileSync(file, 'utf8'))
    assert.ok(second.updatedAt >= first.updatedAt)
    assert.ok(presence.writes >= 2)
    // The atomic write must not leave its temp snapshot behind, even when a
    // previous beat failed mid-flight.
    assert.deepEqual(readdirSync(path.dirname(file)), ['presence.json'])

    // Windows: a reader holding the target makes replace-by-rename fail with
    // EPERM (POSIX allows it). The write must degrade to an in-place update
    // instead of turning every beat of the race into a failure.
    if (process.platform === 'win32') {
      const beforeFallback = presence.writes
      const reader = openSync(file, 'r')
      try {
        presence.setInfo({ note: 'reader-race' })
      } finally {
        closeSync(reader)
      }
      assert.ok(presence.writes > beforeFallback, 'in-place fallback keeps the heartbeat alive')
      assert.equal(JSON.parse(readFileSync(file, 'utf8')).note, 'reader-race')
      assert.equal(presence.diagnostics().lastError, null)
      assert.deepEqual(readdirSync(path.dirname(file)), ['presence.json'])
    }
  } finally {
    assert.equal(presence.stop(), true)
    assert.equal(existsSync(file), false)
    assert.equal(presence.running, false)
    // Idempotent stop.
    assert.equal(presence.stop(), true)
    rmSync(dir, { recursive: true, force: true })
  }
})

test('presence never writes token-shaped fields', () => {
  const dir = tempDir()
  const file = path.join(dir, 'presence.json')
  const presence = createPresence({
    file,
    info: {
      hostId: 'luo-linux',
      bindToken: 'super-secret-token',
      nested: { cookie: 'x', token: 'y', safe: 'kept' },
      publicUrl: 'https://example.invalid/',
      port: 3080,
    },
  })
  try {
    assert.equal(presence.start(), true)
    const text = readFileSync(file, 'utf8')
    assert.equal(text.includes('super-secret-token'), false)
    assert.equal(/bindToken/i.test(text), false)
    const parsed = JSON.parse(text)
    assert.equal(parsed.hostId, 'luo-linux')
    assert.equal(parsed.publicUrl, 'https://example.invalid/')
    assert.deepEqual(parsed.nested, { safe: 'kept' })
  } finally {
    presence.stop()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('presence without a path is inert', () => {
  const presence = createPresence({ file: '', info: { hostId: 'x' } })
  assert.equal(presence.path, null)
  assert.equal(presence.start(), false)
  assert.equal(presence.stop(), false)
  assert.equal(presence.running, false)
})

/* ------------------------------------------------------------------ */
/* R10 M1 §1 · default paths, 2 s heartbeat, grantFile                */
/* ------------------------------------------------------------------ */

test('presence default paths follow the frozen contract (§1)', () => {
  assert.equal(
    defaultPresenceFile({
      platform: 'win32',
      env: { LOCALAPPDATA: 'C:\\Users\\luo\\AppData\\Local' },
      homedir: 'C:\\Users\\luo',
    }),
    'C:\\Users\\luo\\AppData\\Local\\dsh\\fatfish-presence.json',
  )
  // No LOCALAPPDATA: fall back to <home>\AppData\Local, never to the CWD.
  assert.equal(
    defaultPresenceFile({ platform: 'win32', env: {}, homedir: 'C:\\Users\\example' }),
    'C:\\Users\\example\\AppData\\Local\\dsh\\fatfish-presence.json',
  )
  assert.equal(
    defaultPresenceFile({ platform: 'linux', env: { XDG_STATE_HOME: '/var/state/example' }, homedir: '/home/example' }),
    '/var/state/example/dsh/fatfish-presence.json',
  )
  assert.equal(
    defaultPresenceFile({ platform: 'linux', env: {}, homedir: '/home/example' }),
    '/home/example/.local/state/dsh/fatfish-presence.json',
  )
  // H21: macOS follows the same XDG rule as the shell (`paths.rs`), so the
  // plugin's heartbeat and the shell's `discover()` read one file.
  assert.equal(
    defaultPresenceFile({ platform: 'darwin', env: {}, homedir: '/Users/example' }),
    '/Users/example/.local/state/dsh/fatfish-presence.json',
  )
  assert.equal(
    defaultPresenceFile({ platform: 'darwin', env: { XDG_STATE_HOME: '/srv/state' }, homedir: '/Users/example' }),
    '/srv/state/dsh/fatfish-presence.json',
  )
  // A relative XDG_STATE_HOME is invalid per the XDG spec: use the default.
  assert.equal(
    defaultPresenceFile({ platform: 'linux', env: { XDG_STATE_HOME: 'relative/state' }, homedir: '/home/example' }),
    '/home/example/.local/state/dsh/fatfish-presence.json',
  )
})

test('a configured presence path expands %VAR%/~/ and otherwise keeps the default', () => {
  const options = { platform: 'linux', env: { PRESENCE_ROOT: '/srv/presence' }, homedir: '/home/example' }
  assert.equal(resolvePresenceFile('', options), '/home/example/.local/state/dsh/fatfish-presence.json')
  assert.equal(resolvePresenceFile(null, options), '/home/example/.local/state/dsh/fatfish-presence.json')
  assert.equal(resolvePresenceFile('~/run/presence.json', options), '/home/example/run/presence.json')
  assert.equal(resolvePresenceFile('%PRESENCE_ROOT%/p.json', options), '/srv/presence/p.json')
  assert.equal(resolvePresenceFile('/abs/presence.json', options), '/abs/presence.json')
  // A Windows target path stays verbatim too (checked from either host).
  assert.equal(
    resolvePresenceFile('C:\\custom\\presence.json', { platform: 'win32', env: {}, homedir: 'C:\\Users\\luo' }),
    'C:\\custom\\presence.json',
  )
  // `~\\` (Windows-style home) expands by string substitution, not path.join.
  assert.equal(
    resolvePresenceFile('~\\run\\p.json', { platform: 'win32', env: {}, homedir: 'C:\\Users\\luo' }),
    'C:\\Users\\luo\\run\\p.json',
  )
  // An unknown %VAR% stays verbatim instead of silently becoming a relative path.
  assert.equal(resolvePresenceFile('%NOPE%/p.json', options), path.resolve('%NOPE%/p.json'))
})

test('the heartbeat is 2 s by default and the payload advertises grantFile, never a token', () => {
  const dir = tempDir()
  const file = path.join(dir, 'presence.json')
  const grantFile = path.join(dir, 'desktop-token')
  const presence = createPresence({
    file,
    info: {
      hostId: 'win-local',
      label: '妹妹 · 本机',
      identity: '妹妹',
      baseUrl: 'http://127.0.0.1:8080',
      port: 8080,
      protocol: 1,
      stageVersion: 2,
      grantFile,
      // A caller that passes the token itself must not leak it.
      tokenFile: grantFile,
      bindToken: 'super-secret-token',
    },
  })
  try {
    assert.equal(PRESENCE_HEARTBEAT_MS, 2000)
    assert.equal(presence.start(), true)
    const text = readFileSync(file, 'utf8')
    const value = JSON.parse(text)
    assert.equal(value.heartbeatMs, 2000)
    assert.equal(value.grantFile, grantFile)
    assert.equal(value.v, 1)
    assert.equal(value.kind, 'dsh-live2d-fatfish-presence')
    assert.equal(value.port, 8080)
    assert.equal(value.stageVersion, 2)
    // Secret-shaped keys are dropped by name, not merely emptied.
    assert.equal(Object.hasOwn(value, 'tokenFile'), false)
    assert.equal(Object.hasOwn(value, 'bindToken'), false)
    assert.equal(/super-secret-token/.test(text), false)

    const diagnostics = presence.diagnostics()
    assert.equal(diagnostics.running, true)
    assert.equal(diagnostics.writes, 1)
    assert.equal(typeof diagnostics.lastWriteAt, 'number')
    assert.equal(diagnostics.lastError, null)
  } finally {
    presence.stop()
    rmSync(dir, { recursive: true, force: true })
  }
})

/* ------------------------------------------------------------------ */
/* R10 follow-up · deferred first write (no half-host in the file)     */
/* ------------------------------------------------------------------ */

test('the first write waits for the listener origin instead of writing baseUrl:null', async () => {
  const dir = tempDir()
  const file = path.join(dir, 'presence.json')
  assert.equal(PRESENCE_DEFER_ORIGIN_MS, 10_000)
  const presence = createPresence({
    file,
    info: { hostId: 'deferred' },
    heartbeatMs: 120,
    deferOriginMs: 600,
  })
  try {
    assert.equal(presence.start(), true)
    assert.equal(presence.running, true, 'the heartbeat is installed immediately')
    // Heartbeats fire but must not publish a portless file while waiting.
    await wait(360)
    assert.equal(existsSync(file), false)
    assert.equal(presence.writes, 0)
    const pending = presence.diagnostics()
    assert.equal(pending.deferred, true)
    assert.equal(pending.originReady, false)

    // The host learns its listener origin: the first write happens now.
    presence.setInfo({ baseUrl: 'http://127.0.0.1:3080', port: 3080 })
    assert.equal(existsSync(file), true)
    const value = JSON.parse(readFileSync(file, 'utf8'))
    assert.equal(value.hostId, 'deferred')
    assert.equal(value.baseUrl, 'http://127.0.0.1:3080')
    assert.equal(value.port, 3080)
    assert.equal(presence.diagnostics().deferred, false)
    assert.equal(presence.diagnostics().originReady, true)
  } finally {
    presence.stop()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('after the defer budget the portless fallback is written (never stuck)', async () => {
  const dir = tempDir()
  const file = path.join(dir, 'presence.json')
  const presence = createPresence({
    file,
    info: { hostId: 'fallback' },
    heartbeatMs: 120,
    deferOriginMs: 120,
  })
  try {
    assert.equal(presence.start(), true)
    assert.equal(existsSync(file), false)
    await wait(320)
    assert.equal(existsSync(file), true, 'the 10 s-style fallback must unblock discovery')
    const value = JSON.parse(readFileSync(file, 'utf8'))
    assert.equal(value.hostId, 'fallback')
    assert.equal(value.port ?? null, null)
    assert.equal(presence.diagnostics().deferred, false)
    assert.equal(presence.diagnostics().originReady, false)
  } finally {
    presence.stop()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('an origin supplied before start() writes immediately', () => {
  const dir = tempDir()
  const file = path.join(dir, 'presence.json')
  const presence = createPresence({ file, info: { hostId: 'ready', baseUrl: 'http://127.0.0.1:9', port: 9 } })
  try {
    assert.equal(presence.start(), true)
    assert.equal(presence.writes, 1)
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).port, 9)
  } finally {
    presence.stop()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('setInfo folds in the listener origin and rewrites immediately', () => {
  const dir = tempDir()
  const file = path.join(dir, 'presence.json')
  // `deferOriginMs: 0` = a host with no origin watcher: write immediately, then
  // `setInfo` rewrites as soon as the listener origin appears.
  const presence = createPresence({ file, info: { hostId: 'win-local' }, deferOriginMs: 0 })
  try {
    assert.equal(presence.start(), true)
    const before = JSON.parse(readFileSync(file, 'utf8'))
    assert.equal(before.port ?? null, null)
    presence.setInfo({ baseUrl: 'http://127.0.0.1:3080', port: 3080 })
    const after = JSON.parse(readFileSync(file, 'utf8'))
    assert.equal(after.baseUrl, 'http://127.0.0.1:3080')
    assert.equal(after.port, 3080)
    // A later explicit null clears the key instead of keeping a stale value.
    presence.setInfo({ port: null })
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).port ?? null, null)
  } finally {
    presence.stop()
    rmSync(dir, { recursive: true, force: true })
  }
})

/* ------------------------------------------------------------------ */
/* R10 M1 §1 · failure visibility + retry                             */
/* ------------------------------------------------------------------ */

test('a failed write is logged with path/code and the heartbeat keeps retrying', () => {
  const dir = tempDir()
  const blocker = path.join(dir, 'blocker')
  writeFileSync(blocker, 'a regular file where a directory is expected')
  const file = path.join(blocker, 'presence.json')
  const errorLog = path.join(dir, 'state', 'presence-error.log')
  const presence = createPresence({
    file,
    info: { hostId: 'broken', port: 8080 },
    heartbeatMs: 100,
    retryMs: 120,
    maxRetries: 1,
    errorLog,
  })
  try {
    // The heartbeat is running even though the first write failed: the old bug
    // was `running:false` with a perfectly good configured path.
    assert.equal(presence.start(), true)
    assert.equal(presence.running, true)
    assert.equal(existsSync(file), false)
    const diagnostics = presence.diagnostics()
    assert.equal(diagnostics.writes, 0)
    assert.ok(diagnostics.failures >= 1)
    assert.equal(diagnostics.lastError.stage, 'write-failed')
    assert.ok(diagnostics.lastError.code)
    assert.ok(diagnostics.lastError.message.length > 0)
    // §1: the failure is on disk, with the path and the code but no token.
    assert.equal(existsSync(errorLog), true)
    const log = readFileSync(errorLog, 'utf8')
    assert.match(log, /stage=write-failed/)
    // The start() outcome itself is recorded too (time/path/code), not just the
    // write: the old failure mode was invisible behind logger.debug.
    assert.match(log, /stage=start-failed/)
    assert.match(log, /retry \d+\/\d+ in \d+ms/)
    assert.match(log, /code=/)
    assert.ok(log.includes(file))
    assertPrivate(errorLog)
    // Diagnostics never throw and always answer the same shape.
    assert.equal(readPresenceFile(file).exists, false)
  } finally {
    presence.stop()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a transient write failure recovers on a later heartbeat', async () => {
  const dir = tempDir()
  const blocker = path.join(dir, 'blocker')
  writeFileSync(blocker, 'x')
  const file = path.join(blocker, 'presence.json')
  const errorLog = path.join(dir, 'presence-error.log')
  const presence = createPresence({
    file, info: { hostId: 'recover', port: 8080 }, heartbeatMs: 120, errorLog,
  })
  try {
    assert.equal(presence.start(), true)
    assert.equal(presence.diagnostics().writes, 0)
    const failedCode = presence.diagnostics().lastError?.code || null
    assert.ok(failedCode, 'the transient failure is recorded with a code')
    // The path becomes writable again: the next heartbeat must pick it up.
    rmSync(blocker, { force: true })
    mkdirSync(blocker)
    await wait(420)
    const diagnostics = presence.diagnostics()
    assert.ok(diagnostics.writes >= 1)
    assert.equal(diagnostics.lastError, null)
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).hostId, 'recover')
    // The recovery line says "recovered" and must not repeat the old error code
    // (that used to read like a second failure).
    const log = readFileSync(errorLog, 'utf8')
    assert.match(log, /stage=recovered/)
    assert.equal(
      new RegExp(`stage=recovered code=${failedCode}`).test(log),
      false,
      `recovered line must not carry the old code ${failedCode}`,
    )
  } finally {
    presence.stop()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('stop never deletes a presence file another instance wrote', () => {
  const dir = tempDir()
  const file = path.join(dir, 'presence.json')
  try {
    // A different process: pid differs.
    const ours = createPresence({ file, info: { hostId: 'ours', port: 3080 } })
    ours.start()
    writeFileSync(file, JSON.stringify({
      v: 1, kind: 'dsh-live2d-fatfish-presence', hostId: 'other', pid: 999_999, startedAt: 1, updatedAt: Date.now(),
    }))
    assert.equal(ours.stop(), true)
    assert.equal(existsSync(file), true)
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).hostId, 'other')

    // Same process, older instance (duplicate plugin load): startedAt differs,
    // so the older disposer must leave the newer heartbeat alone.
    rmSync(file, { force: true })
    const tick = { value: 1000 }
    const older = createPresence({ file, info: { hostId: 'older', port: 3080 }, now: () => (tick.value += 1) })
    const newer = createPresence({ file, info: { hostId: 'newer', port: 3080 }, now: () => (tick.value += 100) })
    older.start()
    newer.start()
    assert.equal(older.stop(), true)
    assert.equal(existsSync(file), true)
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).hostId, 'newer')
    // The owner of the file can still remove it.
    assert.equal(newer.stop(), true)
    assert.equal(existsSync(file), false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
