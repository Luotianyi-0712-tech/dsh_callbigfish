/**
 * Cross-platform tests: read a *source tree* instead of one file.
 *
 * The modularisation work splits the four giant files (routes.js, client.js,
 * companion-ui.js, desktop-stage.js) into directories. A test that pinned
 * "this string appears exactly once in companion-ui.js" would turn red on a
 * pure move even though the behaviour did not change. The helpers below read a
 * set of files / directories recursively in a stable order, so the same
 * assertion keeps working before and after a split:
 *
 *   const { text, files } = readSourceTree(['src/companion-ui.js', 'src/companion/ui'])
 *   assert.match(text, /data-testid': 'live2d-call-bar'/)
 *
 * The order is deterministic (POSIX-relative path sort), which matters for the
 * derived slices: `sourceRegion()` keeps a slice inside ONE file, so
 * "function A ... then function B" still has a meaningful order.
 *
 * Nothing here reads generated output: every path is production source or a
 * test directory the caller names explicitly.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

/** Plugin root (the directory that contains `src/`, `test/`, `routes.js`). */
export const PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

/** Join the per-file contents without adding section banners (keeps counts exact). */
const JOIN = '\n'

function listSources(abs, out) {
  let stat
  try {
    stat = statSync(abs)
  } catch (error) {
    if (error && error.code === 'ENOENT') return
    throw error
  }
  if (stat.isDirectory()) {
    // Recurse through every entry, including *nested* directories: the split puts
    // modules under src/companion/ui/{pages,panels}/, src/host/{ops,desktop}/ and
    // friends. Filtering on ".js" here used to skip those entirely, so a tree
    // fixture silently covered one level only. Non-.js files are still skipped by
    // the isFile() branch below.
    for (const name of readdirSync(abs).sort()) listSources(path.join(abs, name), out)
    return
  }
  if (stat.isFile() && abs.endsWith('.js')) out.add(path.normalize(abs))
}

/**
 * Read `paths` (files and/or directories, recursive `.js` only) in stable
 * order. Returns the concatenated `text` and the absolute `files` it came from.
 * Missing paths are ignored so a fixture can name a directory that a later
 * refactor creates (`src/companion/ui`) without going red today.
 */
export function readSourceTree(paths, { root = PLUGIN_ROOT } = {}) {
  const roots = Array.isArray(paths) ? paths : [paths]
  const found = new Set()
  for (const entry of roots) {
    if (typeof entry !== 'string' || !entry.trim()) {
      throw new TypeError('readSourceTree() expects file or directory paths')
    }
    const abs = path.isAbsolute(entry) ? path.normalize(entry) : path.resolve(root, entry)
    listSources(abs, found)
  }
  const files = [...found].sort((a, b) => {
    const relA = path.relative(PLUGIN_ROOT, a).split(path.sep).join('/')
    const relB = path.relative(PLUGIN_ROOT, b).split(path.sep).join('/')
    return relA.localeCompare(relB)
  })
  const text = files.map(file => readFileSync(file, 'utf8')).join(JOIN)
  return { text, files }
}

/** The first file in `tree` that contains `marker` (`{ file, text }`) or null. */
export function sourceFile(tree, marker) {
  for (const file of tree.files) {
    const text = readFileSync(file, 'utf8')
    if (text.includes(marker)) return { file, text }
  }
  return null
}

/**
 * Slice one *file's* text from `startMarker` to `endMarker`.
 *
 * - `endMarker` may be a string (searched after the start) or a function
 *   `(text, start) => number` (e.g. "the next comment block").
 * - When the marker is absent from that file (the split moved the second half
 *   into another module) the slice stops at the next top-level `export`, or at
 *   the end of the file. It never crosses a file boundary, so string-order
 *   assertions inside the region stay meaningful.
 */
export function sourceRegion(tree, startMarker, endMarker = null) {
  const found = sourceFile(tree, startMarker)
  if (!found) throw new Error(`source marker not found in tree: ${startMarker}`)
  const { text } = found
  const start = text.indexOf(startMarker)
  let end = -1
  if (typeof endMarker === 'function') end = endMarker(text, start)
  else if (typeof endMarker === 'string' && endMarker) end = text.indexOf(endMarker, start + startMarker.length)
  if (!(end > start)) {
    const next = text.indexOf('\nexport ', start + startMarker.length)
    end = next < 0 ? text.length : next
  }
  return text.slice(start, end)
}

/** POSIX-relative label for failure messages. */
export function relativeToPlugin(file) {
  return path.relative(PLUGIN_ROOT, file).split(path.sep).join('/')
}
