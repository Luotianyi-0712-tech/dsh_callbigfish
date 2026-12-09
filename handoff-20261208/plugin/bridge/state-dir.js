/**
 * One `resolveStateDir()` for every bridge service (§H20).
 *
 * The five host services (call / device / extension / screen-state / session)
 * each persist one small JSON file next to a configurable `stateDir`, and each
 * carried a byte-identical private copy of this resolver. It lives here once so
 * `~` / `%VAR%` expansion cannot drift between them.
 *
 * Rules (unchanged from the copies):
 *   '' / blank / non-string   -> null (the service keeps its in-memory default)
 *   '~' or '~/<rel>'          -> <home>/<rel>
 *   '%NAME%'                  -> env.NAME when it is a non-empty string, else kept
 *   anything else             -> path.resolve(value)
 *
 * The home directory is `HOME`, then `USERPROFILE`, then `os.homedir()`. When
 * all three are empty (a service account, Session 0, a container started with
 * `HOME=`) the old copies produced `path.resolve('x')` — a path relative to the
 * *current working directory* — so the state file landed in something like
 * `C:\Windows\System32` and failed later with `EACCES`. Fail loudly instead.
 */
import os from 'node:os'
import path from 'node:path'

/** `resolveStateDir()` has no home directory to expand `~` against. */
function noHomeDirectory() {
  return Object.assign(
    new Error('resolveStateDir: HOME, USERPROFILE and os.homedir() are all empty; refusing to expand "~" against the current working directory'),
    { code: 'STATE_DIR_NO_HOME' },
  )
}

/** `HOME` -> `USERPROFILE` -> `os.homedir()` (the copies' order, plus the OS fallback). */
function homeDir() {
  const { HOME, USERPROFILE } = process.env
  if (typeof HOME === 'string' && HOME.trim()) return HOME.trim()
  if (typeof USERPROFILE === 'string' && USERPROFILE.trim()) return USERPROFILE.trim()
  let fromOs = ''
  try {
    fromOs = os.homedir()
  } catch {
    fromOs = ''
  }
  if (typeof fromOs === 'string' && fromOs.trim()) return fromOs.trim()
  throw noHomeDirectory()
}

/**
 * Expand one configurable state dir.
 * @param {unknown} stateDir raw config value
 * @returns {string|null} absolute path, or null for "not configured"
 */
export function resolveStateDir(stateDir) {
  const raw = typeof stateDir === 'string' && stateDir.trim() ? stateDir.trim() : ''
  if (!raw) return null
  let expanded = raw
  if (expanded === '~' || expanded.startsWith('~/')) {
    expanded = path.join(homeDir(), expanded.slice(1))
  }
  expanded = expanded.replace(/%([^%]+)%/g, (match, name) => {
    const value = process.env[name]
    return typeof value === 'string' && value ? value : match
  })
  return path.resolve(expanded)
}
