/*
 * Model asset helpers shared by the Web model ops (op=model3|file) and the
 * desktop asset route (/desktop/live2d/model/*). The model stays outside the
 * plugin package: the owner supplies a directory and we only read it.
 */
import { readFile, stat } from 'node:fs/promises'
import path from 'node:path'
import { DESKTOP_PATHS } from './desktop-paths.js'
import {
  MODEL_FILE_CANDIDATES, MODEL_FILE_LEGACY, MODEL_FILE_NAME, isModelEntryName, resolveModelFileName,
} from '../../shared/model-file.js'

const ROUTE = '/api/live2d-fatfish'
// H30: the ASCII canonical name. `desktop-settings` uses it as the default and
// `resolveModelFile` falls back to the shipped CJK name on existing installs.
const MODEL_FILE = MODEL_FILE_NAME

const TYPES = {
  '.json': 'application/json; charset=utf-8',
  '.moc3': 'application/octet-stream',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.wav': 'audio/wav',
  '.mp3': 'audio/mpeg',
  '.js': 'text/javascript; charset=utf-8',
}

function safeName(name) {
  if (typeof name !== 'string' || name.length === 0 || name.length > 300) return null
  if (name.includes('\\') || name.includes('\0') || name.startsWith('/')) return null
  if (name.split('/').some(part => part === '..' || part === '.')) return null
  if (!Object.hasOwn(TYPES, path.extname(name).toLowerCase())) return null
  return name
}

async function readModel3(root, modelFile, toUrl = name => `${ROUTE}?op=file&name=${encodeURIComponent(name)}`) {
  const file = path.resolve(root, modelFile)
  if (!file.startsWith(path.resolve(root) + path.sep)) throw new Error('model file escapes modelDir')
  const json = JSON.parse(await readFile(file, 'utf8'))
  const fileUrl = toUrl
  const refs = json.FileReferences || {}
  if (refs.Moc) refs.Moc = fileUrl(refs.Moc)
  if (Array.isArray(refs.Textures)) refs.Textures = refs.Textures.map(fileUrl)
  for (const key of ['Physics', 'DisplayInfo', 'Pose', 'UserData']) {
    if (typeof refs[key] === 'string') refs[key] = fileUrl(refs[key])
  }
  for (const group of Object.values(refs.Motions || {})) {
    for (const motion of group) if (motion && typeof motion.File === 'string') motion.File = fileUrl(motion.File)
  }
  for (const expression of refs.Expressions || []) {
    if (expression && typeof expression.File === 'string') expression.File = fileUrl(expression.File)
  }
  return json
}

/** A model reference under the desktop prefix (`sub/dir/name.ext` kept). */
function desktopModelUrl(name) {
  return `${DESKTOP_PATHS.model}/${String(name).split('/').map(encodeURIComponent).join('/')}`
}

/** Relative path that cannot escape its root; null when unsafe. */
function safeRelativePath(name) {
  if (typeof name !== 'string' || !name || name.length > 400) return null
  if (name.includes('\\') || name.includes('\0') || name.startsWith('/')) return null
  const parts = name.split('/')
  if (parts.some(part => part === '' || part === '.' || part === '..')) return null
  return parts.join('/')
}

/** `a/b/c.png` -> `a/b/c.png` with each segment percent-encoded. */
function encodeModelPath(name) {
  return String(name).split('/').map(encodeURIComponent).join('/')
}

/**
 * Resolve the entry file that actually exists under `root` (H30).
 *
 * `requested` is the name the client asked for (the desktop page always asks
 * for the ASCII one); an owner-configured `modelFile` is honoured first. When
 * nothing matches, the request is returned unchanged so the caller's 404
 * message names the file the user expected.
 */
async function resolveModelFile(root, requested) {
  const exists = async name => {
    try {
      return (await stat(path.resolve(root, name))).isFile()
    } catch {
      return false
    }
  }
  // Serial probe: two candidates at most, and the order is the contract.
  const found = []
  for (const candidate of [requested, ...MODEL_FILE_CANDIDATES]) {
    if (typeof candidate !== 'string' || !candidate) continue
    if (await exists(candidate)) return candidate
    found.push(candidate)
  }
  return requested
}

export {
  ROUTE, MODEL_FILE, MODEL_FILE_LEGACY, MODEL_FILE_CANDIDATES, TYPES, safeName, readModel3,
  desktopModelUrl, safeRelativePath, encodeModelPath, resolveModelFile, isModelEntryName,
  resolveModelFileName,
}
