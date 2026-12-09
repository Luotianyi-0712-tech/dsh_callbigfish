/**
 * S7 static guard — "the v2 tree is gone and nothing dangles".
 *
 * Three assertions, all dependency-free:
 *   1. `src/motion/` contains only `v3/`, and the v3 spring/engine survive;
 *   2. `renderer.js` imports motion modules only from `motion/v3/` and no
 *      longer references the deleted v2 factories/helpers;
 *   3. every relative import in `src/`, the root facades (`routes.js`,
 *      `index.js`, `client.js`, the barrels) and `test/` resolves to a real
 *      file (no dangling imports after the S7 deletions or a split).
 *
 * The S7 acceptance grep is scoped to `src/` (production code); this test may
 * name the deleted modules because it asserts their absence.
 *
 * Run:  cd plugin && node test/no-v2.test.mjs
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { readSourceTree } from './_source-tree.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(HERE, '..')
const SRC = path.join(ROOT, 'src')
const TEST = path.join(ROOT, 'test')
const MOTION = path.join(SRC, 'motion')
const MOTION_V3 = path.join(MOTION, 'v3')
const RENDERER = path.join(SRC, 'renderer.js')

/** All .js files under `dir` (recursive, deterministic order). */
function jsFiles(dir) {
  const out = []
  for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) out.push(...jsFiles(full))
    else if (entry.name.endsWith('.js')) out.push(full)
  }
  return out
}

/** Module specifiers from static/dynamic imports and re-exports. */
function importSpecifiers(text) {
  const specs = []
  const re = /\bfrom\s*['"]([^'"]+)['"]|\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)|\bimport\s*['"]([^'"]+)['"]/g
  let match
  while ((match = re.exec(text))) specs.push(match[1] || match[2] || match[3])
  return specs
}

function moduleExists(at) {
  if (existsSync(at) && statSync(at).isFile()) return true
  if (existsSync(`${at}.js`) && statSync(`${at}.js`).isFile()) return true
  return existsSync(path.join(at, 'index.js'))
}

test('src/motion contains only the v3 tree', () => {
  assert.deepEqual(readdirSync(MOTION).sort(), ['v3'])
  const v3 = readdirSync(MOTION_V3).sort()
  assert.ok(v3.includes('engine.js'), 'v3 engine missing')
  assert.ok(v3.includes('spring.js'), 'v3 spring missing')
  const deleted = ['pose-library.js', 'bubble-layer.js', 'performance-bus.js']
  for (const name of deleted) assert.equal(v3.includes(name), false, `dead v3 module still present: ${name}`)
})

test('renderer.js imports motion modules from v3 only', () => {
  const text = readSourceTree([RENDERER]).text
  const motionSpecs = importSpecifiers(text).filter(spec => spec.startsWith('./motion/'))
  assert.ok(motionSpecs.length >= 3, `renderer motion imports: ${motionSpecs.length}`)
  for (const spec of motionSpecs) {
    assert.ok(spec.includes('/v3/'), `renderer still imports a v2 motion module: ${spec}`)
  }
  const removed = [
    'createBodyIdle', 'createSaccade', 'createDirector', 'createSpeechGesture',
    'createComposer', 'isHandBusy', 'shouldAutoReleaseHand', 'markHandAutoRelease',
    'buildPoseLibrary', 'createPerformanceBus', 'createBubbleLayer',
  ]
  for (const name of removed) {
    assert.equal(new RegExp(`\\b${name}\\b`).test(text), false, `renderer still references ${name}`)
  }
})

test('no dangling relative imports in src/, root facades or test/', () => {
  // The split turns routes.js / client.js / desktop-stage.js into facades and
  // moves code into directories; a wrong re-export in a root facade or a stale
  // import in a test file must fail here, not only at runtime.
  const rootFacades = readdirSync(ROOT)
    .filter(name => name.endsWith('.js'))
    .map(name => path.join(ROOT, name))
  const testModules = readdirSync(TEST)
    .filter(name => name.endsWith('.mjs'))
    .map(name => path.join(TEST, name))
  for (const file of [...jsFiles(SRC), ...jsFiles(TEST), ...rootFacades, ...testModules]) {
    const specs = importSpecifiers(readFileSync(file, 'utf8'))
    for (const spec of specs) {
      if (!spec.startsWith('.')) continue
      const at = path.resolve(path.dirname(file), spec)
      assert.ok(moduleExists(at), `${path.relative(ROOT, file)} imports missing module ${spec}`)
    }
  }
})

test('the v2-only test files are gone', () => {
  for (const name of ['motion-core.test.mjs', 'motion-hand.test.mjs']) {
    assert.equal(existsSync(path.join(TEST, name)), false, `stale v2 test still present: ${name}`)
  }
})
