#!/usr/bin/env node
/**
 * AC11 — static wiring guard for the P2 companion surface.
 *
 * Catches the "it compiles but nothing is connected" failures that unit tests
 * cannot see, without running a browser or a Windows shell:
 *
 *   1. `index.js` builds/owns a cue bus and registers the companion runtime,
 *      the Web `/api` route and the desktop routes with it;
 *   2. `client.js` no longer instantiates the retired screen runtime and uses
 *      the CompanionPanel + companion poll instead;
 *   3. the Tauri command manifest is consistent across `build.rs` (AppManifest),
 *      `main.rs` (`generate_handler!`) and `capabilities/*.json` (ACL), so a
 *      companion command can never be callable but unauthorised (or the other
 *      way around);
 *   4. no `TODO` + `(implement)` placeholder survives in the plugin sources;
 *   5. `lib/client.js` is newer than every `src/*.js` it bundles.
 *
 * Exit code 0 = every check passed. Run: node tools/check-companion-wiring.mjs
 */
import { readdirSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

// W7: client.js is a facade over src/stage-app/ — read the tree, not one file.
import { readSourceTree } from '../test/_source-tree.mjs'
// W9: the stale-bundle check follows the real client import graph.
import { analyze } from '../scripts/check-reachability.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const PLUGIN = path.resolve(HERE, '..')
const REPO = path.resolve(PLUGIN, '..')
const TAURI = path.join(REPO, 'shell', 'src-tauri')

// Keep the placeholder literal out of this file's own scan below.
const TODO_PLACEHOLDER = ['TODO', '(implement)'].join('')

const results = []
function check(name, fn) {
  try {
    const detail = fn()
    results.push({ name, ok: true, detail: detail || '' })
  } catch (error) {
    results.push({ name, ok: false, detail: String(error?.message || error) })
  }
}
function assert(condition, message) {
  if (!condition) throw new Error(message)
}
function read(...parts) {
  return readFileSync(path.join(...parts), 'utf8')
}

/* ------------------------------------------------------------------ */
/* 1. host wiring (index.js)                                          */
/* ------------------------------------------------------------------ */

check('index.js builds one cue bus for the companion runtime', () => {
  const source = read(PLUGIN, 'index.js')
  assert(/import\s*\{[^}]*createCueBus[^}]*\}\s*from\s*'\.\/bridge\/cue-bus\.js'/.test(source), 'createCueBus import missing')
  assert(/createCueBus\s*\(/.test(source), 'createCueBus() call missing')
  assert(/createCompanionFeed\s*\(/.test(source), 'companion feed is not created')
  assert(/ownedBus/.test(source), 'the bus ownership flag is missing (who closes it?)')
  return 'bus + feed'
})

check('index.js boots src/companion/runtime.js tolerantly', () => {
  const source = read(PLUGIN, 'index.js')
  assert(/import\(\s*'\.\/src\/companion\/runtime\.js'\s*\)/.test(source), 'runtime.js is not dynamically imported')
  assert(/createCompanionRuntime/.test(source), 'createCompanionRuntime is not used')
  assert(/companion runtime unavailable/.test(source), 'a missing runtime must degrade with a warning, not crash')
  assert(/companion\s*=\s*null/.test(source), 'the disabled fallback (companion = null) is missing')
  return 'dynamic import + disabled fallback'
})

check('index.js registers the routes with the companion', () => {
  const source = read(PLUGIN, 'index.js')
  assert(/registerModelRoute\s*\(\s*ctx\s*,\s*config\s*,\s*services\s*,\s*\{/.test(source), 'registerModelRoute does not receive options')
  assert(/companionFeed:\s*feed/.test(source), 'registerModelRoute misses companionFeed')
  assert(/registerDesktopRoutes\s*\(\s*ctx\s*,\s*config\s*,\s*state\.desktopBridge\s*,\s*\{/.test(source), 'registerDesktopRoutes does not receive options')
  assert(/companion:\s*state\.companion/.test(source), 'registerDesktopRoutes misses the companion')
  return 'api + desktop routes'
})

check('index.js starts the companion under ctx.inject([agents])', () => {
  const source = read(PLUGIN, 'index.js')
  assert(/ctx\.inject\(\s*\['agents'\]/.test(source), 'companion start is not gated on the agents service')
  assert(/state\.companion\?\.start\?\.\(\)/.test(source), 'companion.start() is not called')
  assert(/companionOptions/.test(source), 'companion config helper missing')
  return 'agents-scoped start'
})

check('index.js wires the main-session DND/activity observer', () => {
  const source = read(PLUGIN, 'index.js')
  assert(/attachCompanionObservers/.test(source), 'session observer missing')
  assert(/noteUserActivity/.test(source), 'user activity is never reported to the policy')
  assert(/mainBusy/.test(source), 'mainBusy DND is never toggled')
  assert(/isCompanionSessionId/.test(source), 'companion sessions are not filtered out of the observer')
  return 'user/message + turn/start|end'
})

/* ------------------------------------------------------------------ */
/* 2. routes + client + panel                                          */
/* ------------------------------------------------------------------ */

check('routes.js serves the §12 companion surface', () => {
  // W3/W9: routes.js is a facade; the op tables and the desktop route table
  // live under src/host/**. Read the tree so the guard survives the split.
  const source = readSourceTree(['routes.js', 'src/host']).text
  // Paths are composed from DESKTOP_PREFIX, so assert the path keys instead of
  // a full literal that would only match if the constant were inlined.
  const paths = [
    'screenFrame:',
    'companionState:',
    'companionMute:',
    'companionScene:',
    'companionToggle:',
    'companionMusic:',
  ]
  for (const need of paths) assert(source.includes(need), `missing route key ${need}`)
  assert(/safeSlug|path: DESKTOP_PATHS\.screenFrame/.test(source), 'screen-frame is not registered')
  // W3 table-ised the ops: the contract is the key in POST_OPS / GET_OPS.
  assert(/['"]companion-state['"]\s*:\s*handlers\./.test(source), 'Web op=companion-state missing')
  assert(/['"]companion-mute['"]\s*:\s*handlers\./.test(source), 'Web op=companion-mute missing')
  assert(/COMPANION_FRAME_MAX_BODY\s*=\s*4\s*\*\s*1024\s*\*\s*1024/.test(source), 'screen-frame body cap is not 4 MB')
  assert(/redactSecrets/.test(source), 'state payloads are not redacted')
  assert(/syncCaptureAvailability/.test(source), 'capture availability is not driven by SSE clients')
  return '6 desktop paths + 4 Web ops'
})

check('stage-director.js isolates companion + ignored sessions', () => {
  const source = read(PLUGIN, 'bridge/stage-director.js')
  assert(/COMPANION_SESSION_PREFIX/.test(source), 'companion prefix constant missing')
  assert(/startsWith\(COMPANION_SESSION_PREFIX\)/.test(source), 'companion ids are not matched by prefix')
  assert(/ignoredSessionIds/.test(source), 'ignoredSessionIds option missing')
  assert(/pinnedSessionId/.test(source), 'pinnedSessionId option missing')
  assert(/header\.origin === 'subagent'/.test(source), 'isSubagentSession does not read header.origin')
  assert(/header\.delegationDepth/.test(source), 'isSubagentSession does not read header.delegationDepth')
  assert(/setIgnoredSessionIds|setPinnedSessionId/.test(source), 'isolation setters missing')
  return 'prefix + header + pinned/ignored'
})

check('client.js drops the screen runtime and uses CompanionPanel', () => {
  const source = readSourceTree(['src/client.js', 'src/stage-app']).text
  assert(!/from\s*'\.\/screen-runtime\.js'/.test(source), 'client.js still imports screen-runtime.js')
  assert(!/createScreenRuntime\s*\(/.test(source), 'client.js still instantiated the screen runtime')
  assert(/createCompanionPoll\s*\(/.test(source), 'companion poll missing')
  assert(/COMPANION_STATE_URL\s*=\s*'\/api\/live2d-fatfish\?op=companion-state'/.test(source), 'companion poll URL missing')
  assert(/&since=\$\{state\.seq\}/.test(source), 'poll does not send &since=<seq>')
  assert(/1000/.test(source), 'poll cadence missing')
  assert(/companionSpeechDecision/.test(source), 'main-session priority rule missing')
  assert(/CompanionPanel/.test(source), 'CompanionPanel not mounted')
  assert(!/ScreenPanel/.test(source), 'ScreenPanel is still referenced')
  assert(/shouldRenderWebOverlay/.test(source), 'desktop handover helper not used')
  return 'poll + priority + panel'
})

check('panels.js exports the CompanionPanel', () => {
  const source = read(PLUGIN, 'src/panels.js')
  assert(/export function CompanionPanel/.test(source), 'CompanionPanel missing')
  assert(/live2d-companion-panel/.test(source), 'panel test id missing')
  assert(/companion-state/.test(source), 'panel does not read the companion state route')
  return 'CompanionPanel'
})

/* ------------------------------------------------------------------ */
/* 3. Tauri command manifest (build.rs / main.rs / capabilities)       */
/* ------------------------------------------------------------------ */

function rustCommands() {
  const buildRs = read(TAURI, 'build.rs')
  const manifest = /\.commands\(&\[([\s\S]*?)\]\)/.exec(buildRs)
  assert(manifest, 'build.rs: AppManifest::new().commands(&[...]) not found')
  const build = new Set([...manifest[1].matchAll(/"([a-z0-9_]+)"/g)].map(match => match[1]))

  const mainRs = read(TAURI, 'src', 'main.rs')
  const handler = /generate_handler!\s*\[([\s\S]*?)\]/.exec(mainRs)
  assert(handler, 'main.rs: generate_handler![...] not found')
  const main = new Set(
    handler[1]
      .split(',')
      .map(part => part.trim())
      .filter(part => /^[a-z0-9_]+$/.test(part)),
  )
  return { build, main }
}

function capabilityPermissions() {
  const dir = path.join(TAURI, 'capabilities')
  const files = readdirSync(dir).filter(name => name.endsWith('.json'))
  assert(files.length > 0, 'capabilities/*.json not found')
  const allow = new Set()
  const all = new Set()
  for (const file of files) {
    const parsed = JSON.parse(readFileSync(path.join(dir, file), 'utf8'))
    for (const permission of Array.isArray(parsed.permissions) ? parsed.permissions : []) {
      if (typeof permission !== 'string') continue
      all.add(permission)
      const match = /^allow-([a-z0-9-]+)$/.exec(permission)
      if (match) allow.add(match[1].replace(/-/g, '_'))
    }
  }
  return { allow, all, files }
}

function slugOf(command) {
  return command.replace(/_/g, '-')
}

check('Tauri commands agree across build.rs, main.rs and capabilities', () => {
  const { build, main } = rustCommands()
  const { allow, files } = capabilityPermissions()
  const missingInMain = [...build].filter(name => !main.has(name))
  const missingInBuild = [...main].filter(name => !build.has(name))
  assert(missingInMain.length === 0, `build.rs declares but main.rs does not register: ${missingInMain.join(', ')}`)
  assert(missingInBuild.length === 0, `main.rs registers but build.rs does not declare: ${missingInBuild.join(', ')}`)
  const missingAllow = [...build].filter(name => !allow.has(name))
  assert(missingAllow.length === 0, `no capability grants allow-<slug> for: ${missingAllow.map(slugOf).join(', ')}`)
  const orphan = [...allow].filter(name => !build.has(name))
  assert(orphan.length === 0, `capabilities grant unknown commands: ${orphan.map(slugOf).join(', ')}`)
  return `${build.size} commands × ${files.length} capability files`
})

check('companion shell commands are declared and granted (advisory)', () => {
  // WP-D owns the shell: capture_screen/read_smtc must exist in all three
  // places once its work package lands. The consistency check above is the hard
  // gate; this one reports the companion-specific gap without hiding it.
  const { build } = rustCommands()
  const { allow } = capabilityPermissions()
  const wanted = ['capture_screen', 'read_smtc']
  const missing = wanted.filter(name => !build.has(name) || !allow.has(name))
  if (missing.length > 0) return `WARN pending WP-D: ${missing.join(', ')}`
  return 'capture_screen + read_smtc'
})

/* ------------------------------------------------------------------ */
/* 4. no unfinished-implementation placeholders                       */
/* ------------------------------------------------------------------ */

function walk(dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === 'lib' || entry.name === '.git' || entry.name === 'gen') continue
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) walk(full, out)
    else if (/\.(js|mjs)$/.test(entry.name)) out.push(full)
  }
  return out
}

check('no unfinished-implementation placeholder in plugin sources', () => {
  const offenders = []
  for (const file of walk(PLUGIN)) {
    const text = readFileSync(file, 'utf8')
    if (text.includes(TODO_PLACEHOLDER)) offenders.push(path.relative(PLUGIN, file))
  }
  assert(offenders.length === 0, `placeholder left in: ${offenders.join(', ')}`)
  return `${walk(PLUGIN).length} files scanned`
})

/* ------------------------------------------------------------------ */
/* 5. the Web bundle is not stale                                     */
/* ------------------------------------------------------------------ */

check('lib/client.js is newer than every bundled src file', () => {
  const lib = path.join(PLUGIN, 'lib', 'client.js')
  const libAt = statSync(lib).mtimeMs
  // Only the files that esbuild actually pulls into lib/client.js matter.
  // Host-only entries (index.js, routes.js, src/desktop-stage.js) have their
  // own build/validation and must not make this guard red just by being edited.
  const { reachable } = analyze(PLUGIN, ['src/client.js'])
  const stale = [...reachable]
    .filter(file => statSync(file).mtimeMs > libAt)
    .map(file => path.relative(PLUGIN, file).split(path.sep).join('/'))
  assert(stale.length === 0, `rebuild lib/client.js (stale vs ${stale.join(', ')})`)
  return `fresh (${reachable.size} bundled files)`
})

/* ------------------------------------------------------------------ */
/* report                                                             */
/* ------------------------------------------------------------------ */

let failed = 0
for (const result of results) {
  if (!result.ok) failed += 1
  const mark = result.ok ? 'PASS' : 'FAIL'
  const detail = result.detail ? ` — ${result.detail}` : ''
  console.log(`${mark} ${result.name}${detail}`)
}
console.log(`\n${results.length - failed}/${results.length} checks passed`)
process.exit(failed ? 1 : 0)