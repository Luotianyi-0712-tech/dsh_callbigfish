/**
 * W9 · op / route inventory lock.
 *
 * The host exposes two frozen surfaces:
 *
 *   Web      GET/POST /api/live2d-fatfish      18 POST ops, 21 GET ops,
 *                                              union 35 (4 ops answer both)
 *   Desktop  /desktop/live2d/*                 30 routes (29 exact + 1 prefix)
 *
 * This test derives both inventories from the source tables instead of keeping
 * a second hand-written list: the numbers and the bidirectional coverage are
 * the contract, so adding/removing an op or a route turns red here without
 * anybody having to remember to update a golden file.
 *
 * Run: node --test test/op-inventory.test.mjs
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { DESKTOP_PATHS, DESKTOP_PREFIX } from '../src/host/desktop-paths.js'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const HOST_SRC = path.resolve(HERE, '..', 'src', 'host')

const read = (...parts) => readFileSync(path.join(...parts), 'utf8')

/** Parse one `const NAME = Object.freeze({ 'op': handlers.x, ... })` table. */
function webTable(source, name) {
  const table = new RegExp(`const ${name} = Object\\.freeze\\(\\{([\\s\\S]*?)\\n\\s*\\}\\)`).exec(source)
  assert.ok(table, `${name} table not found in model-route.js`)
  const entries = []
  for (const match of table[1].matchAll(/^\s*'([a-z][a-z0-9-]*)'\s*:\s*handlers\.([A-Za-z0-9_]+),?\s*$/gm)) {
    entries.push({ op: match[1], handler: match[2] })
  }
  return entries
}

/** Parse the ordered `routes` array of desktop-route.js. */
function desktopTable(source) {
  const table = /const routes = \[([\s\S]*?)\n\s*\]/.exec(source)
  assert.ok(table, 'routes array not found in desktop-route.js')
  const entries = []
  for (const match of table[1].matchAll(/\{\s*kind:\s*'(exact|prefix)',\s*path:\s*DESKTOP_PATHS\.([A-Za-z0-9_]+),\s*handler:/g)) {
    const key = match[2]
    entries.push({ kind: match[1], key, path: DESKTOP_PATHS[key] })
  }
  return entries
}

const modelRoute = read(HOST_SRC, 'model-route.js')
const desktopRoute = read(HOST_SRC, 'desktop-route.js')

const POST_OPS = webTable(modelRoute, 'POST_OPS')
const GET_OPS = webTable(modelRoute, 'GET_OPS')

test('Web surface keeps 18 POST / 21 GET / 35 distinct ops', () => {
  assert.equal(POST_OPS.length, 18, 'POST op table size changed')
  assert.equal(GET_OPS.length, 21, 'GET op table size changed')
  const post = POST_OPS.map((entry) => entry.op)
  const get = GET_OPS.map((entry) => entry.op)
  assert.equal(new Set(post).size, post.length, 'duplicate POST op (an object key silently overwrote another)')
  assert.equal(new Set(get).size, get.length, 'duplicate GET op (an object key silently overwrote another)')
  const union = new Set([...post, ...get])
  assert.equal(union.size, 35, `op union is ${union.size}, expected 35`)
  const shared = post.filter((op) => get.includes(op))
  assert.equal(shared.length, post.length + get.length - union.size, 'shared-op arithmetic drifted')
  assert.equal(shared.length, 4, 'exactly four ops answer both GET and POST')
})

test('every Web op is wired to a named handler', () => {
  for (const entry of [...POST_OPS, ...GET_OPS]) {
    assert.match(entry.handler, /^[A-Za-z0-9_]+$/, `op ${entry.op} has no handler`)
  }
})

test('desktop surface keeps 30 routes (29 exact + 1 prefix), one per DESKTOP_PATHS key', () => {
  const routes = desktopTable(desktopRoute)
  assert.equal(routes.length, 30, 'desktop route table size changed')
  const exact = routes.filter((route) => route.kind === 'exact')
  const prefix = routes.filter((route) => route.kind === 'prefix')
  assert.equal(exact.length, 29, 'exact-route count changed')
  assert.equal(prefix.length, 1, 'there must be exactly one prefix route (the model asset root)')
  assert.equal(prefix[0].key, 'model', 'the prefix route must stay the model asset root')

  const declared = Object.keys(DESKTOP_PATHS)
  assert.equal(declared.length, 30, 'DESKTOP_PATHS key count changed')
  const used = routes.map((route) => route.key)
  assert.equal(new Set(used).size, used.length, 'a DESKTOP_PATHS key is mounted twice')
  const unused = declared.filter((key) => !used.includes(key))
  const unknown = used.filter((key) => !declared.includes(key))
  assert.deepEqual(unused, [], `DESKTOP_PATHS keys defined but not mounted: ${unused.join(', ')}`)
  assert.deepEqual(unknown, [], `routes mounted with an unknown DESKTOP_PATHS key: ${unknown.join(', ')}`)
})

test('desktop route order stays match-safe and groups do not interleave', () => {
  const routes = desktopTable(desktopRoute)

  // Longest-prefix style matching: an exact path may never shadow another route.
  const exactPaths = routes.filter((route) => route.kind === 'exact').map((route) => route.path)
  for (const route of routes.filter((entry) => entry.kind === 'prefix')) {
    for (const exact of exactPaths) {
      if (exact !== route.path && exact.startsWith(route.path + '/')) {
        assert.fail(`prefix route ${route.path} is mounted after exact ${exact}, so it can never match`)
      }
    }
  }

  // Routes that share the first path segment are one surface group (companion/*,
  // session/*, call/* ...). They must stay contiguous: an inserted route in the
  // middle of a group silently changes which handler wins for that group.
  const groupOf = (route) => {
    const rest = route.path.slice(DESKTOP_PREFIX.length + 1)
    const head = rest.split('/')[0]
    // `/session-status` and `/session` are the same surface group; the first
    // hyphen only separates a suffix (status/records/frame) from its parent.
    const segment = head.includes('-') ? head.split('-')[0] : head
    return route.kind === 'prefix' ? `prefix:${segment}` : segment
  }
  const firstSeen = new Map()
  const closed = new Set()
  routes.forEach((route, index) => {
    const group = groupOf(route)
    if (closed.has(group)) assert.fail(`route group '${group}' is not contiguous (route #${index} reopens it)`)
    if (firstSeen.has(group)) return
    firstSeen.set(group, index)
    const previous = routes[index - 1]
    if (previous) {
      const previousGroup = groupOf(previous)
      if (previousGroup !== group) closed.add(previousGroup)
    }
  })
})
