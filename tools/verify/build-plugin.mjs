#!/usr/bin/env node
/**
 * ① 构建 + 打包：把工作树里的插件源码打成可安装的 tgz。
 *
 * 做三件事：
 *  1. 跑 build-content / build-client / build-desktop-stage（产物 lib/* 是 gitignored，
 *     不会污染源码；build-content 幂等，内容没变时不改 src/content-data.js）。
 *  2. build-vts 缺作者 .vtube.json 源时**跳过**（生成物已提交，只打日志不失败）。
 *  3. npm pack 到 tools/verify/.artifacts/pack-<时间戳>/，校验 tar 里没有模型资产，
 *     并输出 sha256（验收文档要记录它）。
 *
 * 用法：node tools/verify/build-plugin.mjs [--out <dir>]
 */
import { execFileSync } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { ARTIFACTS_DIR, PLUGIN_DIR, ensureDir } from './lib/config.mjs'

const argv = process.argv.slice(2)
const outIndex = argv.indexOf('--out')

function run(command, args, options = {}) {
  return execFileSync(command, args, {
    cwd: PLUGIN_DIR,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    stdio: 'pipe',
    ...options,
  })
}

function step(label, fn) {
  const startedAt = Date.now()
  process.stdout.write(`[build] ${label} ... `)
  try {
    const detail = fn()
    process.stdout.write(`ok (${Date.now() - startedAt} ms)${detail ? ' ' + detail : ''}\n`)
    return { label, ok: true, detail: detail || '' }
  } catch (error) {
    process.stdout.write(`FAILED\n${String(error?.stderr || error?.message || error)}\n`)
    return { label, ok: false, detail: String(error?.stderr || error?.message || error).slice(0, 2000) }
  }
}

const results = []
// build-vts：需要作者的 大肥鱼.vtube.json（未随仓库分发）。缺源=跳过，不算失败。
const vtubeSource = path.join(PLUGIN_DIR, '..', 'DeepSeek免费公皮', 'DeepSeek', '大肥鱼.vtube.json')
if (fs.existsSync(vtubeSource)) {
  results.push(step('build-vts', () => run(process.execPath, ['scripts/build-vts.mjs'])))
} else {
  results.push({ label: 'build-vts', ok: true, skipped: true, detail: `缺源（${vtubeSource}）→ 跳过；src/motion/v3/vts-data.js 已提交` })
  process.stdout.write('[build] build-vts ... skipped (no .vtube.json source; generated module is committed)\n')
}
results.push(step('build-content', () => run(process.execPath, ['scripts/build-content.mjs']).trim()))
results.push(step('build-client', () => run(process.execPath, ['scripts/build-client.mjs']).trim()))
results.push(step('build-desktop-stage', () => {
  // 壳页面要 React 的 production 单文件：本机路径由 FATFISH_REACT_DIR 指定。
  const reactDir = process.env.FATFISH_REACT_DIR || 'E:\\root\\projects\\live2d-fatfish\\.tools\\react\\vendor'
  return run(process.execPath, ['scripts/build-desktop-stage.mjs'], { env: { ...process.env, FATFISH_REACT_DIR: reactDir } }).trim()
}))

const failed = results.filter(result => !result.ok)
if (failed.length) {
  console.error(JSON.stringify({ ok: false, failed }, null, 2))
  process.exit(1)
}

// 打包
const packDir = path.resolve(outIndex >= 0 ? argv[outIndex + 1] : path.join(ARTIFACTS_DIR, `pack-${new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)}`))
ensureDir(packDir)
// Windows 上 npm 是 .cmd 批处理：Node 22 的 spawn 需要 shell 才能执行它。
const npmBin = process.platform === 'win32' ? 'npm.cmd' : 'npm'
const packText = run(npmBin, ['pack', '--json', '--pack-destination', packDir], process.platform === 'win32' ? { shell: true } : {})
const packJson = JSON.parse(packText.trim() || '[]')
const info = Array.isArray(packJson) ? packJson.at(-1) : packJson
const tgz = path.join(packDir, info.filename)
const bytes = fs.readFileSync(tgz)
const sha256 = crypto.createHash('sha256').update(bytes).digest('hex')
// tar 在 Windows 上按 CRLF 输出，直接 split('\n') 会带 \r，导致 required 命中失败。
const listing = run('tar', ['-tzf', tgz]).split(/\r?\n/).map(line => line.trim()).filter(Boolean)

const required = [
  'package/index.js', 'package/routes.js', 'package/lib/client.js',
  'package/lib/desktop-stage.html', 'package/lib/desktop-stage.js',
  'package/cordis.patch.yml', 'package/src/client.js', 'package/src/desktop-stage.js',
  'package/src/companion/runtime.js', 'package/bridge/call-service.js', 'package/memory/store.js',
]
const missing = required.filter(entry => !listing.includes(entry))
// 模型/音频/密钥绝不能进包（pack-bundle.mjs 同一套红线）。
const forbidden = listing.filter(entry => /\.(moc3|model3\.json|wav|mp3|ogg|pem|key|p12)$/i.test(entry) || /(^|\/)(textures?|evidence|lab)\//i.test(entry) || /(^|\/)node_modules\//.test(entry))
const summary = {
  ok: missing.length === 0 && forbidden.length === 0,
  tgz,
  sha256,
  bytes: bytes.length,
  entries: listing.length,
  name: info.name,
  version: info.version,
  packDir,
  builds: results,
  missing,
  forbidden,
}
fs.writeFileSync(path.join(packDir, 'build-manifest.json'), JSON.stringify(summary, null, 2))
console.log(JSON.stringify(summary, null, 2))
if (!summary.ok) process.exit(1)
