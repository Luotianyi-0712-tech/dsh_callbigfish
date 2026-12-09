/*
 * Desktop stage page + its built bundle. A missing build is a host setup
 * error, not a blank 200.
 */
import { readFile } from 'node:fs/promises'
import { sendBytes, sendText } from '../http.js'
import { TYPES } from '../model-assets.js'
import { MISSING_STAGE_PAGE } from '../desktop-settings.js'

export function createStageHandlers(ctx) {
  const { stageHtmlPath, stageBundlePath } = ctx


  async function handleStage(req, res) {
    if (req.method !== 'GET' && req.method !== 'HEAD') return sendText(req, res, 405, 'method not allowed')
    let html = null
    try {
      html = await readFile(stageHtmlPath, 'utf8')
    } catch {
      html = null
    }
    if (!html) {
      // A missing build is a host setup error, not a blank 200: the shell (and
      // a curl check) must see 503 with a human-readable hint.
      return sendText(req, res, 503, MISSING_STAGE_PAGE, {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'no-store',
        'x-frame-options': 'SAMEORIGIN',
        'referrer-policy': 'no-referrer',
      })
    }
    return sendText(req, res, 200, html, {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
      // The page is meant for a WebView/shell; never let a proxy rewrite it.
      'x-frame-options': 'SAMEORIGIN',
      'referrer-policy': 'no-referrer',
    })
  }

  async function handleApp(req, res) {
    if (req.method !== 'GET' && req.method !== 'HEAD') return sendText(req, res, 405, 'method not allowed')
    try {
      const bundle = await readFile(stageBundlePath)
      return sendBytes(req, res, 200, bundle, { 'content-type': TYPES['.js'], 'cache-control': 'no-store' })
    } catch {
      return sendText(req, res, 503, 'desktop stage bundle missing: run `node scripts/build-desktop-stage.mjs` on the host')
    }
  }

  return { handleStage, handleApp }
}
