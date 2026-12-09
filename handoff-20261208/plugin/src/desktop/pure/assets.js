/**
 * W6 · desktop asset rewrite + Cubism Core loader.
 *
 * Moved verbatim out of `desktop-stage.js` (W6 Step 5; originally migrated
 * from the deleted `stage-page.js`).
 */
import {
  API_PREFIX,
  CORE_TIMEOUT_MS,
  CORE_URL,
  DESKTOP_MODEL_PREFIX,
  MODEL_FILE,
  MODEL_URL,
} from './constants.js'

/* ------------------------------------------------------------------ */
/* pure helpers (exported for Node tests)                              */
/* ------------------------------------------------------------------ */

/**
 * Rewrite the renderer's hardcoded DSH `/api/live2d-fatfish` asset URLs onto
 * the desktop asset prefix. Migrated from `stage-page.js:44-57` unchanged
 * (including the `op=file` sub-path encoding).
 */
export function rewriteAssetUrl(raw, assetBase = null) {
  if (typeof raw !== 'string' || !raw.startsWith(API_PREFIX)) return raw
  const queryAt = raw.indexOf('?')
  const params = new URLSearchParams(queryAt >= 0 ? raw.slice(queryAt + 1) : '')
  const op = params.get('op') || 'model3'
  // R10 M6: the offline page maps every host asset route onto its bundled base.
  const base = typeof assetBase === 'string' && assetBase ? assetBase.replace(/\/+$/, '') : null
  if (base) {
    if (op === 'model3') return `${base}/model/${encodeURIComponent(MODEL_FILE)}`
    if (op === 'core') return `${base}/core/live2dcubismcore.min.js`
    if (op === 'file') {
      const name = params.get('name')
      if (name) return `${base}/model/${String(name).split('/').map(encodeURIComponent).join('/')}`
    }
    return raw
  }
  if (op === 'model3') return MODEL_URL
  if (op === 'core') return CORE_URL
  if (op === 'file') {
    const name = params.get('name')
    if (name) return `${DESKTOP_MODEL_PREFIX}/${String(name).split('/').map(encodeURIComponent).join('/')}`
  }
  return raw
}

/**
 * Install the URL rewrite on both transports the stage can use.
 * Migrated from `stage-page.js:59-81` (fetch wrapper + XHR.prototype.open).
 * Idempotent: a second call never wraps twice.
 */
export function patchAssetNetwork(win, { assetBase = null } = {}) {
  if (!win) return
  const base = typeof assetBase === 'string' && assetBase ? assetBase : null
  const previousFetch = win.fetch
  if (typeof previousFetch === 'function' && !win.__FATFISH_FETCH_PATCHED__) {
    win.__FATFISH_FETCH_PATCHED__ = true
    win.fetch = function fetchPatched(input, init) {
      if (typeof input === 'string') return previousFetch.call(this, rewriteAssetUrl(input, base), init)
      if (input && typeof input.url === 'string' && input.url.startsWith(API_PREFIX)) {
        return previousFetch.call(this, rewriteAssetUrl(input.url, base), init)
      }
      return previousFetch.call(this, input, init)
    }
  }
  const xhr = win.XMLHttpRequest
  if (xhr && xhr.prototype && !xhr.prototype.__fatfishPatched) {
    const open = xhr.prototype.open
    xhr.prototype.open = function openPatched(method, url, ...rest) {
      return open.call(this, method, rewriteAssetUrl(String(url), base), ...rest)
    }
    xhr.prototype.__fatfishPatched = true
  }
}

/**
 * Load the licensed Cubism Core from the host route **after** the bind
 * handshake (AC14): the route requires the desktop cookie, so a plain
 * `<script src>` in the built HTML would both leak the asset before auth and
 * fail with 401. Resolves `true` once the global is present, `false` on 401 /
 * network / timeout (the caller shows "Cubism Core 加载失败").
 */
export function loadCubismCore({ win = null, doc = null, timeoutMs = CORE_TIMEOUT_MS, url = CORE_URL } = {}) {
  if (!win || !doc) return Promise.resolve(false)
  if (win.Live2DCubismCore) return Promise.resolve(true)
  return new Promise(resolve => {
    let settled = false
    let timer = 0
    const finish = ok => {
      if (settled) return
      settled = true
      win.clearTimeout(timer)
      resolve(ok)
    }
    const script = doc.createElement('script')
    script.src = url || CORE_URL
    script.async = true
    script.dataset.fatfishCore = '1'
    // A 401/404 script fires `onerror`; a botched 200 (wrong body) fires
    // `onload` without the global — treat both as failures.
    script.onload = () => finish(Boolean(win.Live2DCubismCore))
    script.onerror = () => finish(false)
    timer = win.setTimeout(() => finish(false), Math.max(1000, Number(timeoutMs) || CORE_TIMEOUT_MS))
    doc.head.appendChild(script)
  })
}
