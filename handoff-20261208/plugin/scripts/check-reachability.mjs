#!/usr/bin/env node
/**
 * W9 · production reachability guard.
 *
 * The dead-code cleanup (W1) removed every file that no runtime entry could
 * reach. This script freezes that property: any production `.js` that the
 * import graph cannot reach from one of the eight runtime entries fails the
 * check, so a future refactor cannot quietly leave a dead island behind.
 *
 * Entries (dead-code reaudit §A.3):
 *   1. index.js            DSH plugin apply()
 *   2. routes.js           host route facade (also imported by index.js)
 *   3. tool.js             model tool
 *   4. memory-tool.js      memory tool
 *   5. planner.js          LLM planner
 *   6. director.js         stage director
 *   7. src/client.js       Web client bundle (scripts/build-client.mjs)
 *   8. src/desktop-stage.js desktop page bundle (scripts/build-desktop-stage.mjs)
 *
 * What is scanned: every `.js` under the plugin, except generated bundles
 * (`lib/`), vendored third-party code (`vendor/`), dev tooling (`tools/`,
 * `scripts/`), tests (all `.mjs`) and `node_modules`. The graph also follows
 * `import`, `export … from`, side-effect `import 'x'`, dynamic
 * `import('x')` and `require('x')`, resolves extensionless specifiers through
 * `.js` → `.mjs` → `/index.js` → `/index.mjs`, and treats bare specifiers
 * (`node:*`, `zod`, `react`) as external.
 *
 * Exit 0 = every production file is reachable and every relative import
 * resolves. Exit 1 otherwise (the offending files are printed).
 *
 * Usage: node scripts/check-reachability.mjs [--json]
 */
import { readdirSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
export const PLUGIN_ROOT = path.resolve(HERE, '..')

export const ENTRIES = Object.freeze([
  'index.js',
  'routes.js',
  'tool.js',
  'memory-tool.js',
  'planner.js',
  'director.js',
  'src/client.js',
  'src/desktop-stage.js',
])

/** Directories that are generated, third-party, tests or developer tooling. */
const SKIP_DIRS = new Set(['.git', 'node_modules', 'lib', 'vendor', 'tools', 'scripts', 'test', 'content', 'docs'])

const IMPORT_STATEMENT = /\bimport\s+([\s\S]*?)\s+from\s*['"]([^'"]+)['"]/g
const IMPORT_SIDE_EFFECT = /\bimport\s*['"]([^'"]+)['"]/g
const EXPORT_FROM = /\bexport\s+([\s\S]*?)\s+from\s*['"]([^'"]+)['"]/g
const DYNAMIC_IMPORT = /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g
const REQUIRE_CALL = /\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)/g

/**
 * Remove comments without touching string/template contents.
 *
 * A naive `/\/\*[\s\S]*?\*\//` pass corrupts code that contains comment
 * markers inside strings (the first dead-code rehearsal did exactly that and
 * reported live files as unreachable), so this walks the source with a small
 * state machine and replaces comment characters with spaces, preserving line
 * numbers for diagnostics.
 */
export function stripComments(source) {
  let out = ''
  let state = 'code'
  for (let index = 0; index < source.length; index += 1) {
    const char = source[index]
    const next = source[index + 1]
    if (state === 'line') {
      if (char === '\n') {
        state = 'code'
        out += char
      } else {
        out += ' '
      }
      continue
    }
    if (state === 'block') {
      if (char === '*' && next === '/') {
        state = 'code'
        out += '  '
        index += 1
      } else {
        out += char === '\n' ? '\n' : ' '
      }
      continue
    }
    if (state === 'single' || state === 'double' || state === 'template') {
      out += char
      if (char === '\\') {
        out += next ?? ''
        index += 1
        continue
      }
      if (state === 'single' && char === "'") state = 'code'
      else if (state === 'double' && char === '"') state = 'code'
      else if (state === 'template' && char === '`') state = 'code'
      continue
    }
    if (char === '/' && next === '/') {
      state = 'line'
      out += '  '
      index += 1
      continue
    }
    if (char === '/' && next === '*') {
      state = 'block'
      out += '  '
      index += 1
      continue
    }
    if (char === "'") state = 'single'
    else if (char === '"') state = 'double'
    else if (char === '`') state = 'template'
    out += char
  }
  return out
}

/** Every module specifier a file mentions, deduplicated. */
export function specifiersOf(source) {
  const code = stripComments(source)
  const found = new Set()
  const collect = (regex, group = 2) => {
    for (const match of code.matchAll(regex)) {
      const specifier = match[group]
      if (specifier) found.add(specifier)
    }
  }
  collect(IMPORT_STATEMENT)
  collect(IMPORT_SIDE_EFFECT, 1)
  collect(EXPORT_FROM)
  collect(DYNAMIC_IMPORT, 1)
  collect(REQUIRE_CALL, 1)
  return [...found]
}

function isFile(abs) {
  try {
    return statSync(abs).isFile()
  } catch {
    return false
  }
}

/** Resolve a relative specifier to a real file (`.js → .mjs → /index.js`). */
export function resolveSpecifier(fromFile, specifier) {
  if (!specifier.startsWith('.')) return { external: true, specifier }
  const base = path.resolve(path.dirname(fromFile), specifier)
  const candidates = [base, `${base}.js`, `${base}.mjs`, path.join(base, 'index.js'), path.join(base, 'index.mjs')]
  for (const candidate of candidates) {
    if (isFile(candidate)) return { file: candidate }
  }
  return { unresolved: specifier, from: fromFile }
}

/** All production `.js` files under the plugin (see SKIP_DIRS). */
export function productionFiles(root = PLUGIN_ROOT) {
  const out = []
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name.startsWith('.')) continue
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name)) continue
        walk(full)
        continue
      }
      if (entry.isFile() && entry.name.endsWith('.js')) out.push(full)
    }
  }
  walk(root)
  return out.sort()
}

/**
 * Build the import graph and return reachability facts.
 *
 * `entries` defaults to the eight runtime entries; tests/tools may pass a
 * narrower set (e.g. only `src/client.js` to ask what the Web bundle contains).
 *
 * @returns {{ reachable: Set<string>, unreachable: string[], unresolved: {from: string, specifier: string}[], edges: Map<string, string[]> }}
 */
export function analyze(root = PLUGIN_ROOT, entries = ENTRIES) {
  const all = productionFiles(root)
  const allSet = new Set(all)
  const edges = new Map()
  const unresolved = []
  const queue = []
  const reachable = new Set()

  for (const entry of entries) {
    const abs = path.join(root, entry)
    if (!isFile(abs)) {
      unresolved.push({ from: '(entry)', specifier: entry })
      continue
    }
    if (!reachable.has(abs)) {
      reachable.add(abs)
      queue.push(abs)
    }
  }

  while (queue.length > 0) {
    const file = queue.shift()
    const targets = []
    for (const specifier of specifiersOf(readFileSync(file, 'utf8'))) {
      const resolved = resolveSpecifier(file, specifier)
      if (resolved.external) continue
      if (resolved.unresolved) {
        unresolved.push({ from: file, specifier: resolved.unresolved })
        continue
      }
      targets.push(resolved.file)
      if (!reachable.has(resolved.file)) {
        reachable.add(resolved.file)
        queue.push(resolved.file)
      }
    }
    edges.set(file, targets)
  }

  const unreachable = all.filter((file) => !reachable.has(file))
  return { reachable, unreachable, unresolved, edges, all: allSet }
}

function relative(file) {
  return path.relative(PLUGIN_ROOT, file).split(path.sep).join('/')
}

function main() {
  const { reachable, unreachable, unresolved } = analyze()
  const json = process.argv.includes('--json')
  const fail = unreachable.length > 0 || unresolved.length > 0
  if (json) {
    console.log(JSON.stringify({
      entries: ENTRIES,
      reachable: reachable.size,
      unreachable: unreachable.map(relative),
      unresolved: unresolved.map(({ from, specifier }) => ({ from: relative(from), specifier })),
      ok: !fail,
    }, null, 2))
  } else {
    if (unresolved.length > 0) {
      console.error(`unresolved relative imports (${unresolved.length}):`)
      for (const { from, specifier } of unresolved) console.error(`  ${relative(from)} -> ${specifier}`)
    }
    if (unreachable.length > 0) {
      console.error(`unreachable production files (${unreachable.length}):`)
      for (const file of unreachable) console.error(`  ${relative(file)}`)
    }
    if (fail) {
      console.error('\nFAIL reachability guard: every production .js must be reachable from the 8 runtime entries.')
    } else {
      console.log(`PASS reachability: ${reachable.size} production files reachable from ${ENTRIES.length} entries, 0 unresolved imports`)
    }
  }
  process.exit(fail ? 1 : 0)
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main()