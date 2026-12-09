#!/usr/bin/env node
/**
 * ② 装进独立 profile：把 build-plugin.mjs 产出的 tgz 装到 ffverify，
 *    并写一份只指向本机路径的 cordis.patch.yml（独立端口 / 独立 stateDir / memoryDir）。
 *
 * 为什么不用 `dsh plugin add`：那一步要 pnpm 联网解析依赖；验收环境要求离线可复现。
 * 这里复用已有 profile（默认 fftest）的 hoisted node_modules（提供 zod），
 * 只把 dsh-live2d-fatfish 目录换成刚打的 tgz —— 与 pnpm add file:<tgz> 的落盘结果等价。
 *
 * 用法：node tools/verify/install-profile.mjs [--tgz <path>] [--force]
 */
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import {
  ARTIFACTS_DIR, CLONE_DIR, CORE_PATH, MODEL_DIR, PORT, PROFILE, PROFILE_DIR, RUNTIME_DIR, ensureDir,
} from './lib/config.mjs'

const argv = process.argv.slice(2)
const tgzIndex = argv.indexOf('--tgz')
const force = argv.includes('--force')

function latestPack() {
  if (!fs.existsSync(ARTIFACTS_DIR)) return null
  const dirs = fs.readdirSync(ARTIFACTS_DIR)
    .filter(name => name.startsWith('pack-'))
    .map(name => path.join(ARTIFACTS_DIR, name))
    .sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs)
  for (const candidate of dirs) {
    const manifest = path.join(candidate, 'build-manifest.json')
    if (!fs.existsSync(manifest)) continue
    const parsed = JSON.parse(fs.readFileSync(manifest, 'utf8'))
    if (parsed.tgz && fs.existsSync(parsed.tgz)) return parsed
  }
  return null
}

const manifest = latestPack()
const tgz = path.resolve(tgzIndex >= 0 ? argv[tgzIndex + 1] : (manifest && manifest.tgz ? manifest.tgz : ''))
if (!fs.existsSync(tgz) || !fs.statSync(tgz).isFile()) {
  throw new Error('tgz not found: ' + JSON.stringify(tgz) + ' (run build-plugin.mjs first, or pass --tgz <file>)')
}

ensureDir(PROFILE_DIR)
const nodeModules = path.join(PROFILE_DIR, 'node_modules')
const pluginDest = path.join(nodeModules, 'dsh-live2d-fatfish')

// 1) 运行时依赖（zod）：从 donor profile 复制一次 hoisted node_modules。
if (!fs.existsSync(nodeModules) || force) {
  if (!fs.existsSync(CLONE_DIR)) {
    throw new Error('donor profile missing: ' + CLONE_DIR + ' — create it once with: dsh plugin --profile fftest add <tgz>')
  }
  process.stdout.write('[install] copy node_modules from ' + CLONE_DIR + '\n')
  fs.cpSync(path.join(CLONE_DIR, 'node_modules'), nodeModules, { recursive: true })
  // donor 里装的是旧版插件，改名留档，避免和新版混淆。
  if (fs.existsSync(pluginDest)) {
    const retired = path.join(nodeModules, 'dsh-live2d-fatfish.donor-' + Date.now())
    fs.renameSync(pluginDest, retired)
    process.stdout.write('[install] retired donor plugin -> ' + path.basename(retired) + '\n')
  }
}

// 2) 解包 tgz 并替换插件目录（旧版改名留档，不做递归删除）。
if (fs.existsSync(pluginDest)) {
  const retired = path.join(nodeModules, 'dsh-live2d-fatfish.pre-' + Date.now())
  fs.renameSync(pluginDest, retired)
  process.stdout.write('[install] retired previous plugin -> ' + path.basename(retired) + '\n')
}
const stage = path.join(PROFILE_DIR, '.extract-' + Date.now())
ensureDir(stage)
execFileSync('tar', ['-xzf', tgz, '-C', stage], { stdio: 'pipe' })
fs.renameSync(path.join(stage, 'package'), pluginDest)
const installed = JSON.parse(fs.readFileSync(path.join(pluginDest, 'package.json'), 'utf8'))

// 3) profile 元数据：包依赖指向本地 tgz（与 pnpm file: 依赖同形）。
const packageJson = {
  name: 'dsh-profile-' + PROFILE,
  private: true,
  dependencies: { 'dsh-live2d-fatfish': 'file:' + tgz.replace(/\\/g, '/') },
  dsh: {
    profile: {
      bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', 'dsh-live2d-fatfish'],
    },
  },
}
fs.writeFileSync(path.join(PROFILE_DIR, 'package.json'), JSON.stringify(packageJson, null, 2) + '\n')
fs.writeFileSync(path.join(PROFILE_DIR, 'cordis.yml'), '# dsh profile root — 空入口列表；树 = package.json 的 bundles + cordis.patch.yml\n[]\n')
fs.writeFileSync(path.join(PROFILE_DIR, 'pnpm-workspace.yaml'), 'packages:\n  - .\n\nnodeLinker: hoisted\nautoInstallPeers: false\n')

// 4) 独立配置：端口 3099、state/memory/presence 全在本 profile 下（不碰用户 web profile）。
const stateDir = path.join(RUNTIME_DIR, 'state')
const memoryDir = path.join(RUNTIME_DIR, 'memory')
// YAML 单引号字符串里反斜杠就是字面量，不需要转义 Windows 路径。
const patch = [
  '# 由 tools/verify/install-profile.mjs 生成 —— 独立真实界面验收 profile（' + PROFILE + '）。',
  '# 目标：不改用户 web profile、不碰 3082/8446；模型走真实资产；状态写在本目录下。',
  '',
  '# 独立回环端口，绝不与用户 web profile 的 8080/3082 冲突。',
  '- id: webserver',
  '  name: "@deepseek-ai/dsh-host-webserver"',
  '  config:',
  '    host: 127.0.0.1',
  '    port: ' + PORT,
  '    compression: gzip',
  '    compressionLevel: 6',
  '',
  '# 中文界面（截图证据要中文）',
  '- id: locale',
  '  name: "@deepseek-ai/dsh-client-locale"',
  '  config:',
  '    preference: zh',
  '',
  '# 关掉首次进入的欢迎提示，别挡住舞台截图',
  '- id: ui-settings-general',
  '  name: "@deepseek-ai/dsh-client-ui-settings-general"',
  '  config:',
  '    welcomeNoticeVersion: 2026-09-28.1',
  '',
  '- id: live2d-fatfish',
  '  config:',
  "    modelDir: '" + MODEL_DIR + "'",
  "    corePath: '" + CORE_PATH + "'",
  "    memoryDir: '" + memoryDir + "'",
  '    stage:',
  '      surface: web',
  '    desktop:',
  '      # Web 验收不需要桌面壳：关掉 presence 心跳，避免和用户正在跑的壳抢',
  '      # %LOCALAPPDATA%/dsh/fatfish-presence.json。',
  '      enabled: false',
  "      stateDir: '" + stateDir + "'",
  "      presenceFile: '" + path.join(RUNTIME_DIR, 'fatfish-presence.json') + "'",
  '    companion:',
  '      enabled: true',
  '      # 不创建/复用宿主会话：验收只看 UI，不花 token、不写用户会话目录。',
  '      session:',
  '        enabled: false',
  '      voice:',
  '        mode: classic',
  '      screen:',
  '        enabled: false',
  '      browser:',
  '        enabled: false',
  '      scene:',
  '        enabled: false',
  '',
].join('\n')
fs.writeFileSync(path.join(PROFILE_DIR, 'cordis.patch.yml'), patch)
ensureDir(stateDir)
ensureDir(memoryDir)

console.log(JSON.stringify({
  ok: true,
  profile: PROFILE,
  profileDir: PROFILE_DIR,
  installed: { name: installed.name, version: installed.version, dir: pluginDest },
  tgz,
  sha256: manifest ? manifest.sha256 : null,
  stateDir,
  memoryDir,
  modelDir: MODEL_DIR,
  corePath: CORE_PATH,
}, null, 2))
