#!/usr/bin/env node
/**
 * W9 · author-machine hardcode guard.
 *
 * The portability work (W5) removed every dependency on the previous owner's
 * machine: absolute home directories, the Tailscale host name and IP, an SSH
 * host alias and a Windows drive path. This script keeps it that way by
 * failing on any of those strings in shipped code.
 *
 * In scope (production only):
 *   plugin/**.{js,mjs,cjs,json,html,css,yml,yaml,toml}  minus test/tools/scripts/lib/vendor
 *   shell/**   (src-tauri source, core, config, dist page) minus target/gen/docs
 *   outer/ext/** (browser extension) minus test/tools
 *
 * Out of scope on purpose: tests and docs may mention the old machine while
 * explaining the port (that is evidence, not runtime behaviour), and generated
 * bundles (`lib/`, `dist/` under the plugin, `target/`, `gen/`) are rebuilt
 * from the sources this guard already scans.
 *
 * `大肥鱼.model3.json` is deliberately NOT banned: it is the shipped legacy
 * model name that `shared/model-file.js` accepts as a fallback next to the
 * ASCII canonical `fatfish.model3.json`. Banning it would break the compat
 * path W5b added.
 *
 * Exit 0 = no hit. Exit 1 = at least one hardcoded author-machine string.
 *
 * Usage: node scripts/check-hardcodes.mjs [--json]
 */
import { readdirSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
export const PLUGIN_ROOT = path.resolve(HERE, '..')
/** Worktree root: plugin lives at <root>/handoff-20261208/plugin. */
export const REPO_ROOT = path.resolve(PLUGIN_ROOT, '..', '..')
const HANDOFF = path.resolve(PLUGIN_ROOT, '..')

/**
 * Bad strings from the previous machine. Forward slashes only; Windows paths
 * are matched through a doubled-backslash alternative so a regression cannot
 * hide behind a different separator.
 */
export const PATTERNS = Object.freeze([
  { name: 'D:/deng', reason: 'SSH work directory on the author host', regex: /D:[\\/]deng/i },
  { name: 'gpu-win', reason: 'author SSH host alias', regex: /gpu-win/i },
  { name: 'tail4c9a02', reason: 'author Tailscale host', regex: /tail4c9a02/i },
  { name: '100.86.115.47', reason: 'author LAN/Tailscale IP', regex: /100\.86\.115\.47/ },
  { name: '/home/luo', reason: 'author POSIX home', regex: /\/home\/luo\b/ },
  { name: '/Users/luo', reason: 'author macOS home', regex: /\/Users\/luo\b/ },
  { name: 'C:\\dsh\\workspace', reason: 'author Windows path', regex: /C:[\\/]dsh[\\/]workspace/i },
])

const TEXT_EXTENSIONS = new Set([
  '.js', '.mjs', '.cjs', '.json', '.html', '.css', '.yml', '.yaml', '.toml', '.rs', '.ps1', '.py',
])

/** Build output / dependency trees that are never hand-written source. */
const SKIP_DIR_NAMES = new Set(['.git', 'node_modules', 'target', 'gen'])

/** Top-level directories to prune per scanned root (POSIX prefixes). */
const SKIP_TREES = {
  plugin: ['test', 'tools', 'scripts', 'lib', 'vendor', 'content', '.task'],
  shell: ['docs'],
  ext: ['test', 'tools'],
}

function walk(root, skipTop, out = []) {
  const stack = [root]
  while (stack.length > 0) {
    const dir = stack.pop()
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name.startsWith('.') || SKIP_DIR_NAMES.has(entry.name)) continue
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) {
        const relative = path.relative(root, full).split(path.sep).join('/')
        if (skipTop.some((prefix) => relative === prefix || relative.startsWith(prefix + '/'))) continue
        stack.push(full)
        continue
      }
      if (entry.isFile() && TEXT_EXTENSIONS.has(path.extname(entry.name).toLowerCase())) out.push(full)
    }
  }
  return out
}

function isFile(abs) {
  try {
    return statSync(abs).isFile()
  } catch {
    return false
  }
}

/** All files this guard reads, grouped by surface (useful for the report). */
export function scanTargets() {
  const plugin = walk(PLUGIN_ROOT, SKIP_TREES.plugin)
  const shellRoot = path.join(HANDOFF, 'shell')
  const shell = isFile(path.join(shellRoot, 'package.json')) ? walk(shellRoot, SKIP_TREES.shell) : []
  const extRoot = path.join(HANDOFF, 'outer', 'ext')
  const ext = isFile(path.join(extRoot, 'manifest.json')) ? walk(extRoot, SKIP_TREES.ext) : []
  return { plugin, shell, ext }
}

/** @returns {{ file: string, line: number, pattern: string, reason: string, text: string }[]} */
export function findHits(files) {
  const hits = []
  for (const file of files) {
    let text
    try {
      text = readFileSync(file, 'utf8')
    } catch {
      continue
    }
    for (const pattern of PATTERNS) {
      const lines = text.split(/\r?\n/)
      for (let index = 0; index < lines.length; index += 1) {
        if (!pattern.regex.test(lines[index])) continue
        hits.push({
          file: path.relative(REPO_ROOT, file).split(path.sep).join('/'),
          line: index + 1,
          pattern: pattern.name,
          reason: pattern.reason,
          text: lines[index].trim().slice(0, 180),
        })
      }
    }
  }
  return hits
}

/**
 * Repo hygiene prerequisites that keep the source tree portable:
 * LF on checkout for every platform and binary assets never converted.
 */
export function checkGitattributes() {
  const file = path.join(REPO_ROOT, '.gitattributes')
  if (!isFile(file)) throw new Error('.gitattributes is missing at the worktree root')
  const text = readFileSync(file, 'utf8')
  if (!/^\*\s+text=auto\s+eol=lf$/m.test(text)) {
    throw new Error('.gitattributes must keep "* text=auto eol=lf" so Windows checkouts stay LF')
  }
  for (const binary of ['*.png', '*.moc3', '*.woff2']) {
    if (!text.includes(`${binary} binary`)) throw new Error(`.gitattributes must mark ${binary} as binary`)
  }
  return 'LF + binary asset rules present'
}

function main() {
  const json = process.argv.includes('--json')
  const targets = scanTargets()
  const files = [...targets.plugin, ...targets.shell, ...targets.ext]
  let gitattributes
  try {
    gitattributes = checkGitattributes()
  } catch (error) {
    gitattributes = { error: String(error?.message || error) }
  }
  const hits = findHits(files)
  const fail = hits.length > 0 || typeof gitattributes === 'object'

  if (json) {
    console.log(JSON.stringify({
      scanned: { plugin: targets.plugin.length, shell: targets.shell.length, ext: targets.ext.length, total: files.length },
      patterns: PATTERNS.map((pattern) => pattern.name),
      hits,
      gitattributes,
      ok: !fail,
    }, null, 2))
  } else {
    console.log(`scanned ${files.length} production files (plugin ${targets.plugin.length}, shell ${targets.shell.length}, ext ${targets.ext.length})`)
    if (typeof gitattributes === 'object') console.error(`FAIL .gitattributes: ${gitattributes.error}`)
    else console.log(`PASS .gitattributes: ${gitattributes}`)
    for (const hit of hits) console.error(`FAIL ${hit.file}:${hit.line} [${hit.pattern}] ${hit.reason}\n     ${hit.text}`)
    if (hits.length > 0) console.error(`FAIL hardcode guard: ${hits.length} author-machine string(s) in production code`)
    else if (!fail) console.log(`PASS hardcodes: 0 hits for ${PATTERNS.length} author-machine patterns`)
  }
  process.exit(fail ? 1 : 0)
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main()