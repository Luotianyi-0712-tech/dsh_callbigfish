/*
 * Licensed runtime/model assets: Cubism Core and the model directory. Both are
 * gated behind the bind handshake (cookie or bearer).
 */
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { sendBytes, sendJson, sendText } from '../http.js'
import {
  TYPES, desktopModelUrl, isModelEntryName, readModel3, resolveModelFile, safeRelativePath,
} from '../model-assets.js'

export function createAssetHandlers(ctx) {
  const { auth, settings, modelRoot, corePath, paths: DESKTOP_PATHS } = ctx


  async function handleCore(req, res) {
    if (req.method !== 'GET' && req.method !== 'HEAD') return sendText(req, res, 405, 'method not allowed')
    // AC14: Cubism Core is licensed runtime data, not page code. It is only
    // served to a client that already bound the bind token into its cookie.
    // cookie 或者 bind bearer 都算已绑定：壳的 cookie 流程在换端口/重启后可能没跟上，
    // 但手里一定有 bind token，不该因此整页起不来（Cubism framework startup failed）。
    if (!auth.checkCookie(req) && !auth.checkBearer(req)) {
      return sendJson(req, res, 401, { error: 'unauthorized', reason: 'cookie-or-bearer-required', path: DESKTOP_PATHS.auth })
    }
    if (!corePath) return sendText(req, res, 404, 'cubism core not configured')
    try {
      const bytes = await readFile(corePath)
      return sendBytes(req, res, 200, bytes, { 'content-type': TYPES['.js'] })
    } catch {
      return sendText(req, res, 404, 'cubism core missing (set modelDir or corePath)')
    }
  }

  async function handleModel(req, res, pathname) {
    if (req.method !== 'GET' && req.method !== 'HEAD') return sendText(req, res, 405, 'method not allowed')
    // AC14: model files are licensed assets (the red line in TASK-V2 §3) and
    // must never be readable before the bind handshake.
    if (!auth.checkCookie(req) && !auth.checkBearer(req)) {
      return sendJson(req, res, 401, { error: 'unauthorized', reason: 'cookie-or-bearer-required', path: DESKTOP_PATHS.auth })
    }
    if (!modelRoot) return sendJson(req, res, 503, { error: 'modelDir not configured' })
    const raw = pathname.slice(`${DESKTOP_PATHS.model}/`.length)
    let name
    try {
      name = decodeURIComponent(raw)
    } catch {
      return sendJson(req, res, 400, { error: 'bad path encoding' })
    }
    const safe = safeRelativePath(name)
    if (!safe) return sendJson(req, res, 400, { error: 'bad file name' })
    const file = path.resolve(modelRoot, safe)
    if (file !== modelRoot && !file.startsWith(modelRoot + path.sep)) {
      return sendJson(req, res, 400, { error: 'bad file name' })
    }
    try {
      // H30: the page asks for the stable ASCII name (`fatfish.model3.json`);
      // the host resolves it against the files that actually exist, so an
      // install that still ships `大肥鱼.model3.json` keeps working — and a
      // filesystem that mangled the CJK name can be fixed by renaming the file
      // without touching the page or the URL.
      if (safe === settings.modelFile || isModelEntryName(safe)) {
        const resolved = await resolveModelFile(modelRoot, safe)
        const json = await readModel3(modelRoot, resolved, desktopModelUrl)
        return sendJson(req, res, 200, json)
      }
      const bytes = await readFile(file)
      const type = TYPES[path.extname(safe).toLowerCase()] || 'application/octet-stream'
      return sendBytes(req, res, 200, bytes, { 'content-type': type })
    } catch (error) {
      if (error && (error.code === 'ENOENT' || error.code === 'EISDIR')) {
        return sendJson(req, res, 404, { error: 'model file not found', name: safe })
      }
      return sendJson(req, res, 500, { error: String(error?.message || error) })
    }
  }

  return { handleCore, handleModel }
}
