/**
 * N5 · Browser-side OCR client.
 *
 * The browser never runs tesseract: it posts one keyframe to the Host route
 * mounted by the Lead. Failure is data, never an exception, so the pipeline
 * can keep watching even when the Host has no OCR engine.
 *
 *   POST /api/live2d-fatfish?op=screen-ocr
 *   body  { image: <data URL>, mime, lang? }
 *   200   { ok: true, text, confidence, ms } | { ok: false, reason }
 */

export const DEFAULT_OCR_ENDPOINT = '/api/live2d-fatfish?op=screen-ocr'

function wait(ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

/**
 * @param {object} [options]
 * @param {string} [options.endpoint]
 * @param {Function} [options.fetchImpl]
 * @param {string} [options.lang='chi_sim+eng']
 * @param {number} [options.timeoutMs=20000]
 * @param {number} [options.retries=0]
 * @param {number} [options.retryDelayMs=400]
 */
export function createRemoteOcr(options = {}) {
  const endpoint = options.endpoint || DEFAULT_OCR_ENDPOINT
  const fetchImpl = options.fetchImpl
  const lang = options.lang || 'chi_sim+eng'
  const timeoutMs = Number.isFinite(options.timeoutMs) ? Math.max(1, options.timeoutMs) : 20000
  const retries = Number.isFinite(options.retries) ? Math.max(0, Math.floor(options.retries)) : 0
  const retryDelayMs = Number.isFinite(options.retryDelayMs) ? Math.max(0, options.retryDelayMs) : 400
  const doFetch = fetchImpl || (typeof fetch === 'function' ? fetch : null)

  async function once(payload) {
    if (!doFetch) return { ok: false, reason: 'fetch-unavailable' }
    const controller = typeof AbortController === 'function' ? new AbortController() : null
    let timer = null
    if (controller) timer = setTimeout(() => controller.abort(), timeoutMs)
    try {
      const response = await doFetch(endpoint, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
        ...(controller ? { signal: controller.signal } : {}),
      })
      const json = await response.json().catch(() => null)
      if (!response.ok) {
        return {
          ok: false,
          reason: json && typeof json.reason === 'string' ? json.reason : `http-${response.status}`,
          status: response.status,
        }
      }
      if (!json || typeof json !== 'object') return { ok: false, reason: 'bad-response' }
      if (json.ok !== true) return { ok: false, reason: json.reason || 'ocr-failed' }
      return {
        ok: true,
        text: typeof json.text === 'string' ? json.text : '',
        confidence: Number.isFinite(json.confidence) ? json.confidence : null,
        ms: Number.isFinite(json.ms) ? json.ms : null,
      }
    } catch (error) {
      const aborted = error && (error.name === 'AbortError' || error.code === 'ABORT_ERR')
      return { ok: false, reason: aborted ? 'timeout' : 'network', error: String(error?.message || error) }
    } finally {
      if (timer) clearTimeout(timer)
    }
  }

  async function recognize(input) {
    if (!input || typeof input.image !== 'string' || !input.image.startsWith('data:')) {
      return { ok: false, reason: 'bad-image' }
    }
    const payload = { image: input.image, mime: input.mime || 'image/jpeg', lang: input.lang || lang }
    let result = await once(payload)
    for (let attempt = 0; attempt < retries; attempt += 1) {
      if (result.ok || result.reason === 'bad-image') break
      await wait(retryDelayMs)
      result = await once(payload)
    }
    return result
  }

  return { recognize, endpoint, lang }
}
