/**
 * 验收环境的单一配置源。
 *
 * 所有路径都可以用环境变量覆盖；默认值就是本机（Windows 验收机）实测可用的那一套。
 * 换机器只需要改环境变量，不用改脚本。
 */
import path from 'node:path'
import fs from 'node:fs'
import { fileURLToPath } from 'node:url'

// 本文件在 tools/verify/lib/，所以：lib -> tools/verify -> 工作树根。
const here = path.dirname(fileURLToPath(import.meta.url))
const toolDir = path.resolve(here, '..')

/** 工作树根（tools/verify/lib 的上三级）。 */
export const WORKTREE = path.resolve(toolDir, '..', '..')
export const PLUGIN_DIR = process.env.FF_PLUGIN_DIR || path.join(WORKTREE, 'handoff-20261208', 'plugin')
/** 构建产物与运行状态都写在 tools/verify/ 下（.gitignore 已忽略）。 */
export const ARTIFACTS_DIR = process.env.FF_ARTIFACTS_DIR || path.join(toolDir, '.artifacts')
export const RUNTIME_DIR = process.env.FF_RUNTIME_DIR || path.join(toolDir, '.runtime')

/** DSH 安装位置（launcher 的 bin.js）。 */
export const DSH_BIN = process.env.FF_DSH_BIN
  || path.join(process.env.APPDATA || 'C:\\Users\\luo\\AppData\\Roaming', 'npm', 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js')
export const NODE_BIN = process.env.FF_NODE_BIN || process.execPath
export const DSH_HOME = process.env.DSH_HOME || path.join(process.env.USERPROFILE || 'C:\\Users\\luo', '.dsh')

/** 独立 profile（绝不使用用户的 web profile）。 */
export const PROFILE = process.env.FF_PROFILE || 'ffverify'
export const PROFILE_DIR = path.join(DSH_HOME, 'profiles', PROFILE)
/** 首次建 profile 时复用哪个已有 profile 的 node_modules（提供 zod 等运行时依赖）。 */
export const CLONE_FROM = process.env.FF_CLONE_PROFILE || 'fftest'
export const CLONE_DIR = path.join(DSH_HOME, 'profiles', CLONE_FROM)

/** 独立端口：3099 起，绝不与 3082(用户本机) / 8446(tailnet) 重合。 */
export const PORT = Number(process.env.FF_PORT || 3099)
export const CDP_PORT = Number(process.env.FF_CDP_PORT || 9411)
export const CHROME = process.env.FF_CHROME || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'

/** 模型资产（作者机器上的真实资产，已迁到 C:\\dsh\\workspace\\lab）。 */
export const MODEL_DIR = process.env.FF_MODEL_DIR || 'C:\\dsh\\workspace\\lab\\public\\model'
export const CORE_PATH = process.env.FF_CORE_PATH || 'C:\\dsh\\workspace\\lab\\public\\core\\live2dcubismcore.min.js'

export const EVIDENCE_ROOT = process.env.FF_EVIDENCE_ROOT || 'E:\\root\\evidence\\live2d-fatfish'
export const TOPIC = process.env.FF_TOPIC || 'cleanup-baseline'

export const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

/** 允许被杀的端口白名单校验：用户正在用的服务不在其中。 */
export const FORBIDDEN_PORTS = Object.freeze([3082, 8446, 3080, 8080])

export function assertSafePort(port, what = 'port') {
  if (!Number.isInteger(port) || port <= 0 || port > 65535) throw new Error(`${what} invalid: ${port}`)
  if (FORBIDDEN_PORTS.includes(port)) throw new Error(`${what} ${port} is a user-facing DSH port; refuse to touch it`)
}

/** 一次运行的证据目录：E:\\root\\evidence\\live2d-fatfish\\<YYYYMMDD>-<HHMM>-<topic> */
export function evidenceStamp(date = new Date()) {
  const pad = value => String(value).padStart(2, '0')
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}`
}

export function evidenceDir(date = new Date(), existIncrement = false) {
  const base = path.join(EVIDENCE_ROOT, `${evidenceStamp(date)}-${TOPIC}`)
  if (!existIncrement || !fs.existsSync(base)) return base
  let index = 2
  while (fs.existsSync(`${base}-${index}`)) index += 1
  return `${base}-${index}`
}

export function ensureDir(target) {
  fs.mkdirSync(target, { recursive: true })
  return target
}

/** 读 .runtime/server-<port>.json（start-web 写、verify/stop 读）。 */
export function readServer(port = PORT) {
  const file = path.join(RUNTIME_DIR, `server-${port}.json`)
  if (!fs.existsSync(file)) return null
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) } catch { return null }
}

export function writeServer(port, value) {
  ensureDir(RUNTIME_DIR)
  const file = path.join(RUNTIME_DIR, `server-${port}.json`)
  fs.writeFileSync(file, JSON.stringify({ ...value, writtenAt: new Date().toISOString() }, null, 2))
  return file
}
