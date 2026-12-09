/**
 * W2 · single-source seams (docs/2026-12-09-w2-report.md).
 *
 * The dedupe moved four values/helpers behind one definition each. These tests
 * pin the *contracts*, not the old copies:
 *
 *   bridge/state-dir.js        `~` / `%VAR%` / blank expansion for the three OS
 *                              home conventions (HOME, USERPROFILE, os.homedir()),
 *                              and the loud failure when none of them exists —
 *                              a silent relative path used to write into the CWD;
 *   src/shared/util/num.js     `clamp` boundaries (incl. NaN and the bounds);
 *   src/shared/util/async.js   both timeout contracts: sentinel-vs-propagation
 *                              (browser-adapter / vision) and null-on-anything
 *                              (screen-loop);
 *   contract.js CALL_STATES    the frozen call-state list every surface reads.
 *
 * Run: node --test test/util.test.mjs
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'

import { resolveStateDir } from '../bridge/state-dir.js'
import { clamp } from '../shared/util/num.js'
import { raceTimeout, raceTimeoutToNull } from '../src/shared/util/async.js'
import { CALL_STATES } from '../contract.js'

/**
 * Run `fn` with only the named env keys changed, then restore them.
 * A value of `undefined` removes the key (a real "unset", not "empty").
 */
function withEnv(patch, fn) {
  const before = {}
  for (const key of Object.keys(patch)) before[key] = process.env[key]
  const apply = values => {
    for (const [key, value] of Object.entries(values)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
  apply(patch)
  try {
    return fn()
  } finally {
    apply(before)
  }
}

/** How the old copies expanded `~/x`: join the home, then resolve. */
function under(home, rel) {
  return path.resolve(path.join(home, rel))
}

const POSIX_HOME = path.resolve('/home/tester')
const MAC_HOME = path.resolve('/Users/tester')
const WIN_HOME = 'C:\\Users\\tester'

/* ---------------- state dir: "not configured" ---------------- */

test('state dir: blank, whitespace and non-strings mean "not configured"', () => {
  for (const value of ['', '   ', undefined, null, 0, 42, {}, [], true]) {
    assert.equal(resolveStateDir(value), null, `${JSON.stringify(value)} should be null`)
  }
});

/* ---------------- state dir: the three home conventions ---------------- */

test('state dir: POSIX uses HOME', () => {
  withEnv({ HOME: POSIX_HOME, USERPROFILE: undefined }, () => {
    assert.equal(resolveStateDir('~/fatfish/state'), under(POSIX_HOME, 'fatfish/state'))
    assert.equal(resolveStateDir('~'), under(POSIX_HOME, ''))
    assert.equal(resolveStateDir('~/'), under(POSIX_HOME, ''))
  })
});

test('state dir: macOS uses HOME too', () => {
  withEnv({ HOME: MAC_HOME, USERPROFILE: undefined }, () => {
    assert.equal(resolveStateDir('~/Library/Application Support/dsh'), under(MAC_HOME, 'Library/Application Support/dsh'))
  })
});

test('state dir: Windows uses USERPROFILE when HOME is unset', () => {
  withEnv({ HOME: undefined, USERPROFILE: WIN_HOME }, () => {
    // Configs spell it `~/` on every platform (a `~\` is not a home marker; see below).
    assert.equal(resolveStateDir('~/fatfish'), under(WIN_HOME, 'fatfish'))
  })
});

test('state dir: HOME wins over USERPROFILE, and a blank HOME falls through', () => {
  withEnv({ HOME: POSIX_HOME, USERPROFILE: WIN_HOME }, () => {
    assert.equal(resolveStateDir('~/x'), under(POSIX_HOME, 'x'))
  })
  withEnv({ HOME: '   ', USERPROFILE: WIN_HOME }, () => {
    assert.equal(resolveStateDir('~/x'), under(WIN_HOME, 'x'))
  })
});

/* ---------------- state dir: %VAR% ---------------- */

test('state dir: %VAR% expands only when the variable is a non-empty string', () => {
  withEnv({ HOME: POSIX_HOME, USERPROFILE: undefined, W2_STATE: path.resolve('/srv/state') }, () => {
    assert.equal(resolveStateDir('%W2_STATE%/live2d'), path.resolve('/srv/state/live2d'))
    assert.equal(resolveStateDir('%W2_MISSING%/live2d'), path.resolve('%W2_MISSING%/live2d'))
  })
  withEnv({ HOME: POSIX_HOME, USERPROFILE: undefined, W2_STATE: '' }, () => {
    assert.equal(resolveStateDir('%W2_STATE%'), path.resolve('%W2_STATE%'))
  })
});

test('state dir: a plain path is resolved, not expanded', () => {
  withEnv({ HOME: POSIX_HOME, USERPROFILE: undefined }, () => {
    const plain = path.resolve('relative/state')
    assert.equal(resolveStateDir('relative/state'), plain)
    // A backslash `~` is not a home marker in the old copies either.
    assert.equal(resolveStateDir('~\\x'), path.resolve('~\\x'))
  })
});

/* ---------------- state dir: no home at all ---------------- */

test('state dir: os.homedir() is the last resort', () => {
  const real = os.homedir
  os.homedir = () => MAC_HOME
  try {
    withEnv({ HOME: undefined, USERPROFILE: undefined }, () => {
      assert.equal(resolveStateDir('~/fatfish'), under(MAC_HOME, 'fatfish'))
    })
  } finally {
    os.homedir = real
  }
});

test('state dir: no home anywhere throws instead of resolving against the CWD', () => {
  const real = os.homedir
  os.homedir = () => ''
  try {
    withEnv({ HOME: undefined, USERPROFILE: undefined }, () => {
      // A plain path still resolves (no home needed) …
      assert.equal(resolveStateDir('relative/state'), path.resolve('relative/state'))
      // … but `~` cannot, and must not silently become a relative path.
      assert.throws(() => resolveStateDir('~/fatfish'), error => {
        assert.equal(error.code, 'STATE_DIR_NO_HOME')
        assert.match(error.message, /HOME, USERPROFILE and os\.homedir\(\)/)
        return true
      })
    })
  } finally {
    os.homedir = real
  }
});

/* ---------------- clamp ---------------- */

test('clamp: boundaries, interior values, NaN and infinites', () => {
  assert.equal(clamp(5, 0, 1), 1)
  assert.equal(clamp(-5, 0, 1), 0)
  assert.equal(clamp(0.5, 0, 1), 0.5)
  assert.equal(clamp(0, 0, 1), 0)
  assert.equal(clamp(1, 0, 1), 1)
  assert.equal(clamp(-2, -1, 1), -1)
  assert.equal(clamp(2, -1, 1), 1)
  assert.equal(clamp(0.5, 0.5, 0.5), 0.5)
  assert.ok(Number.isNaN(clamp(NaN, 0, 1)), 'NaN must stay NaN')
  assert.equal(clamp(Infinity, 0, 1), 1)
  assert.equal(clamp(-Infinity, 0, 1), 0)
  // Degrees and seconds are the real callers; sign of zero is not observable here.
  assert.equal(clamp(361, -180, 180), 180)
  assert.equal(clamp(1.234, 0, 3600), 1.234)
});

/* ---------------- raceTimeout (sentinel + rejection propagation) ---------------- */

test('raceTimeout: the timer resolves with the caller sentinel', async () => {
  const SENTINEL = Symbol('w2-timeout')
  const slow = new Promise(resolve => setTimeout(() => resolve('late'), 50))
  assert.equal(await raceTimeout(slow, 5, SENTINEL), SENTINEL)
});

test('raceTimeout: the promise wins when it settles first', async () => {
  const SENTINEL = Symbol('w2-timeout')
  assert.equal(await raceTimeout(Promise.resolve('ok'), 50, SENTINEL), 'ok')
  assert.equal(await raceTimeout('not-a-promise', 50, SENTINEL), 'not-a-promise')
});

test('raceTimeout: a rejection propagates as a rejection (not the sentinel)', async () => {
  const SENTINEL = Symbol('w2-timeout')
  const boom = Promise.reject(new Error('boom'))
  await assert.rejects(() => raceTimeout(boom, 50, SENTINEL), /boom/)
});

test('raceTimeout: a late settle after the timeout neither wins nor throws', async () => {
  const SENTINEL = Symbol('w2-timeout')
  let rejectLate
  const late = new Promise((resolve, reject) => {
    rejectLate = reject
    setTimeout(() => reject(new Error('late failure')), 30)
  })
  assert.equal(await raceTimeout(late, 5, SENTINEL), SENTINEL)
  // The losing promise already has a rejection handler attached, so this is safe.
  rejectLate(new Error('late failure'))
  await new Promise(resolve => setTimeout(resolve, 20))
});

/* ---------------- raceTimeoutToNull (screen-loop contract) ---------------- */

test('raceTimeoutToNull: a timeout resolves null', async () => {
  const slow = new Promise(resolve => setTimeout(() => resolve('late'), 50))
  assert.equal(await raceTimeoutToNull(slow, 5), null)
});

test('raceTimeoutToNull: a rejection resolves null instead of throwing', async () => {
  assert.equal(await raceTimeoutToNull(Promise.reject(new Error('capture-failed')), 50), null)
});

test('raceTimeoutToNull: a value that wins is forwarded untouched', async () => {
  assert.equal(await raceTimeoutToNull(Promise.resolve('frame'), 50), 'frame')
  assert.equal(await raceTimeoutToNull(Promise.resolve(null), 50), null)
});

test('raceTimeoutToNull: ms <= 0 still yields one macrotask before the timeout', async () => {
  // `Math.max(1, ms)` is the old behaviour: no synchronous timeout.
  assert.equal(await raceTimeoutToNull(Promise.resolve('first'), 0), 'first')
  assert.equal(await raceTimeoutToNull(new Promise(() => {}), -100), null)
});

/* ---------------- CALL_STATES ---------------- */

test('CALL_STATES: one frozen, ordered, duplicate-free list', () => {
  assert.deepEqual([...CALL_STATES], ['idle', 'ringing', 'active', 'ended', 'missed'])
  assert.ok(Object.isFrozen(CALL_STATES), 'the contract list must be frozen')
  assert.equal(new Set(CALL_STATES).size, CALL_STATES.length, 'no duplicate states')
  for (const state of CALL_STATES) assert.equal(typeof state, 'string')
  assert.throws(() => CALL_STATES.push('ghost'), TypeError, 'frozen list rejects push')
});
