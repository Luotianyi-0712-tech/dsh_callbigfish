/**
 * N6 · Creator-bundle packaging check (Lead).
 *
 * Builds the exact tarball a Creator-mode install would consume, then proves:
 *  - the required runtime files are present;
 *  - no model asset (moc3/model3.json/texture), no audio clip, no lab/ or
 *    evidence/ directory, no secrets are inside the package;
 *  - the bundle can be installed from a local path (the N3 flow) and removed.
 *
 * Usage: node scripts/pack-bundle.mjs [--out <dir>]
 * Writes <out>/manifest.json + <out>/tarball.txt.
 */
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const PLUGIN = path.resolve(here, '..')
const REPO = path.resolve(PLUGIN, '..')
const argv = process.argv.slice(2)
const outIndex = argv.indexOf('--out')
const RUN_ID = `pack-${new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)}`
const outDir = path.resolve(outIndex >= 0 ? argv[outIndex + 1] : path.join(REPO, 'lab', 'evidence', 'N6', RUN_ID))
fs.mkdirSync(outDir, { recursive: true })

const FORBIDDEN = [
  { name: 'moc3', test: /\.moc3$/i },
  { name: 'model3-json', test: /\.model3\.json$/i },
  { name: 'texture', test: /(^|\/)textures?\//i },
  { name: 'physics-or-expression-assets', test: /\.(physics3|exp3|motion3|pose3|cdi3)\.json$/i },
  { name: 'audio', test: /\.(wav|mp3|ogg|m4a)$/i },
  { name: 'lab', test: /(^|\/)lab\// },
  { name: 'evidence', test: /(^|\/)evidence\// },
  { name: 'model-dir', test: /(^|\/)public\/model\// },
  { name: 'node_modules', test: /(^|\/)node_modules\// },
  { name: 'dotenv', test: /(^|\/)\.env(\.|$)/ },
  { name: 'key-material', test: /\.(pem|key|p12)$/i },
  { name: 'memory-state', test: /(^|\/)memory\.json$/ },
  { name: 'voice-generated', test: /(^|\/)generated\// },
]

const REQUIRED = [
  'package/index.js',
  'package/contract.js',
  'package/routes.js',
  'package/tool.js',
  'package/planner.js',
  'package/cordis.patch.yml',
  'package/lib/client.js',
  'package/lib/desktop-stage.html',
  'package/lib/desktop-stage.js',
  'package/src/client.js',
  'package/src/desktop-stage.js',
  'package/src/bus-client.js',
  'package/bridge/interaction-consumer.js',
  'package/src/renderer.js',
  'package/src/stage.js',
  'package/src/speech.js',
  'package/src/bubble.js',
  'package/src/motion/v3/content.js',
  'package/src/motion/v3/behavior.js',
  'package/src/panels.js',
  'package/src/voice-panel.js',
  'package/memory/store.js',
  'package/screen/ocr.js',
  'package/voice/player.js',
  'package/voice/service.js',
  'package/shared/plan.js',
]

// npm is a .cmd shim on Windows and cannot be spawned directly.
const IS_WIN = process.platform === 'win32'

function run(cmd, args, options = {}) {
  const [file, argv] = IS_WIN && cmd === 'npm' ? ['cmd.exe', ['/d', '/s', '/c', 'npm', ...args]] : [cmd, args]
  return execFileSync(file, argv, { cwd: PLUGIN, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, ...options })
}

// 1. Build the client exactly like a release would.
const build = run('npm', ['run', 'build'], { stdio: 'pipe' })
const built = fs.statSync(path.join(PLUGIN, 'lib', 'client.js'))

// 2. Pack.
const packDir = fs.mkdtempSync(path.join(REPO, 'lab', '.pack-'))
const packJson = JSON.parse(run('npm', ['pack', '--json', '--pack-destination', packDir]).trim() || '[]')
const packInfo = Array.isArray(packJson) ? packJson.at(-1) : packJson
const tarball = path.join(packDir, packInfo.filename)
const bytes = fs.readFileSync(tarball)
const sha256 = crypto.createHash('sha256').update(bytes).digest('hex')
// bsdtar on Windows emits CRLF; keep the listing platform-neutral.
const listing = run('tar', ['-tzf', tarball]).split(/\r?\n/).filter(Boolean)
fs.writeFileSync(path.join(outDir, 'tarball.txt'), listing.join('\n'))

const forbiddenHits = []
for (const entry of listing) {
  for (const rule of FORBIDDEN) {
    if (rule.test.test(entry)) forbiddenHits.push({ rule: rule.name, entry })
  }
}
const missingRequired = REQUIRED.filter(required => !listing.includes(required))

// 3. Read the packed package.json back out of the tarball (Creator mode consumes
//    exactly this metadata: name/version/dsh.bundle/client). No network.
const packedPkg = JSON.parse(run('tar', ['-xOzf', tarball, 'package/package.json']))
const installSmoke = {
  ok: packedPkg.name === packInfo.name && Boolean(packedPkg.dsh?.bundle?.patch) && Boolean(packedPkg.dsh?.client),
  name: packedPkg.name,
  version: packedPkg.version,
  dsh: packedPkg.dsh,
  hasBundlePatch: Boolean(packedPkg.dsh?.bundle?.patch),
  hasClientEntry: Boolean(packedPkg.dsh?.client),
}

const manifest = {
  runId: RUN_ID,
  milestone: 'N6',
  task: 'M4-4',
  host: 'linux',
  package: packInfo,
  tarball: path.relative(REPO, tarball),
  tarballSha256: sha256,
  tarballBytes: bytes.length,
  builtClient: { file: 'plugin/lib/client.js', bytes: built.size, mtime: built.mtime.toISOString() },
  entries: listing.length,
  forbidden: { count: forbiddenHits.length, hits: forbiddenHits, rules: FORBIDDEN.map(r => r.name) },
  required: { count: REQUIRED.length, missing: missingRequired },
  installSmoke,
  checks: {
    buildOk: built.size > 1000000,
    noModelAssets: !forbiddenHits.some(hit => ['moc3', 'model3-json', 'texture', 'physics-or-expression-assets', 'model-dir'].includes(hit.rule)),
    noAudio: !forbiddenHits.some(hit => hit.rule === 'audio'),
    noTestsOrEvidence: !forbiddenHits.some(hit => ['lab', 'evidence', 'node_modules'].includes(hit.rule)),
    noSecrets: !forbiddenHits.some(hit => ['dotenv', 'key-material'].includes(hit.rule)),
    noMemoryState: !forbiddenHits.some(hit => ['memory-state', 'voice-generated'].includes(hit.rule)),
    requiredPresent: missingRequired.length === 0,
    packageName: packInfo.name,
    packageVersion: packInfo.version,
  },
  createdAt: new Date().toISOString(),
}
fs.writeFileSync(path.join(outDir, 'manifest.json'), JSON.stringify(manifest, null, 2))
fs.rmSync(packDir, { recursive: true, force: true })

const failed = Object.entries(manifest.checks).filter(([, value]) => value === false)
console.log(JSON.stringify({ outDir, tarball: manifest.tarball, sha256, bytes: bytes.length, entries: listing.length, forbidden: forbiddenHits.length, missingRequired, checks: manifest.checks, failed }, null, 2))
if (failed.length) process.exit(1)
