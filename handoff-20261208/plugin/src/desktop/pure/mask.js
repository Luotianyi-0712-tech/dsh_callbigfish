/**
 * W6 · renderer mask → `update_mask` payload helpers.
 *
 * Moved verbatim out of `desktop-stage.js` (W6 Step 5).
 */
import { B64 } from './constants.js'

/** Base64 without `btoa` (works in the bundle and in Node tests). */
export function bytesToBase64(input) {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input || [])
  let out = ''
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i]
    const b1 = i + 1 < bytes.length ? bytes[i + 1] : 0
    const b2 = i + 2 < bytes.length ? bytes[i + 2] : 0
    out += B64[b0 >> 2]
    out += B64[((b0 & 3) << 4) | (b1 >> 4)]
    out += i + 1 < bytes.length ? B64[((b1 & 15) << 2) | (b2 >> 6)] : '='
    out += i + 2 < bytes.length ? B64[b2 & 63] : '='
  }
  return out
}

/**
 * Renderer mask → `update_mask` payload (WBS §2.2 command shape):
 * `{ width, height, alpha, bounds:{x,y,w,h}, scaleFactor }`.
 * `bounds` is the screen rect the mask maps to (CSS px).
 */
export function maskPayloadFrom(mask, scaleFactor = 1) {
  if (!mask || !Number.isFinite(Number(mask.width)) || !Number.isFinite(Number(mask.height))) return null
  const width = Math.max(1, Math.round(Number(mask.width)))
  const height = Math.max(1, Math.round(Number(mask.height)))
  if (!mask.alpha || Number(mask.alpha.length) !== width * height) return null
  const bounds = mask.bounds || {}
  const x = Number(bounds.x)
  const y = Number(bounds.y)
  const w = Number(bounds.width ?? bounds.w)
  const h = Number(bounds.height ?? bounds.h)
  const factor = Number(scaleFactor)
  return {
    width,
    height,
    alpha: bytesToBase64(mask.alpha),
    bounds: {
      x: Number.isFinite(x) ? x : 0,
      y: Number.isFinite(y) ? y : 0,
      w: Number.isFinite(w) ? w : 0,
      h: Number.isFinite(h) ? h : 0,
    },
    scaleFactor: Number.isFinite(factor) && factor > 0 ? factor : 1,
  }
}
