/**
 * Cross-platform "this file is private" assertions.
 *
 * The plugin writes tokens and bind state with POSIX mode 0600 / dirs 0700.
 * Windows has no POSIX mode bits: Node synthesises 0o666 (writable) or 0o444
 * (read-only), so `mode & 0o777 === 0o600` can never be true there — every
 * such assertion was red on Windows no matter how correct the product was.
 *
 * On POSIX we keep the exact mode assertion. On Windows we assert the two
 * things that *are* observable and matter:
 *   1. the file stays writable (a stray read-only bit would break the writer),
 *   2. the ACL grants no interactive-user group: Everyone /
 *      BUILTIN\Users / Authenticated Users (owner, SYSTEM and Administrators
 *      are allowed — that is the Windows equivalent of "this user only").
 *
 * `icacls` prints account names (localised) and raw SIDs for unresolved
 * principals, so both forms are matched. The real product gap (state dirs
 * inherit the profile ACL and are readable by other local users) is recorded in
 * docs/2026-12-09-reaudit-device.md §2.1 and is out of scope for W0.
 */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { statSync } from 'node:fs'

const WIDE_ACCESS = [
  [/(?:^|\s)Everyone:/i, 'Everyone'],
  [/(?:^|\s)BUILTIN\\Users:/i, 'BUILTIN\\Users'],
  [/(?:^|\s)Authenticated Users:/i, 'Authenticated Users'],
  [/(?:^|\s)S-1-1-0:/, 'Everyone (S-1-1-0)'],
  [/(?:^|\s)S-1-5-11:/, 'Authenticated Users (S-1-5-11)'],
  [/(?:^|\s)S-1-5-32-545:/, 'BUILTIN\\Users (S-1-5-32-545)'],
]

function aclOf(file) {
  // latin1 keeps the ACL text byte-for-byte; non-ASCII account names are
  // irrelevant to the groups we look for.
  return String(execFileSync('icacls', [file], { encoding: 'latin1', windowsHide: true }))
}

function assertNoWideAces(file) {
  const acl = aclOf(file)
  for (const [pattern, label] of WIDE_ACCESS) {
    assert.equal(pattern.test(acl), false, `${file} grants ${label}: ${acl}`)
  }
}

function assertMode(file, expected, kind) {
  const mode = statSync(file).mode & 0o777
  if (process.platform === 'win32') {
    assert.equal(mode & 0o200, 0o200, `Windows ${kind} must stay writable: ${file}`)
    return
  }
  assert.equal(mode, expected, `POSIX ${kind} mode for ${file}`)
}

/** `assertPrivate(t, file)` (also accepts just the file path). */
export function assertPrivate(t, file) {
  const target = typeof t === 'string' ? t : file
  assert.equal(typeof target, 'string', 'assertPrivate() needs a file path')
  const stat = statSync(target)
  assert.equal(stat.isFile(), true, `${target} is a regular file`)
  assertMode(target, 0o600, 'file')
  if (process.platform === 'win32') assertNoWideAces(target)
  return target
}

/** `assertPrivateDir(t, dir)` (also accepts just the dir path). */
export function assertPrivateDir(t, dir) {
  const target = typeof t === 'string' ? t : dir
  assert.equal(typeof target, 'string', 'assertPrivateDir() needs a directory path')
  const stat = statSync(target)
  assert.equal(stat.isDirectory(), true, `${target} is a directory`)
  assertMode(target, 0o700, 'directory')
  if (process.platform === 'win32') assertNoWideAces(target)
  return target
}
