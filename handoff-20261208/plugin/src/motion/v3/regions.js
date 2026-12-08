/**
 * Interaction regions (S5) — screen point → body part.
 *
 * Ported from DeepFish `Behavior.cs:182-204` (`Zone`) plus the owner's S5
 * additions: left/right face, both hands, both legs, shoes, skirt and tail.
 * Coordinates are normalized inside the model's screen rect, so the same
 * numbers work at every stage scale. The optional alpha mask only rejects
 * transparent pixels (a miss); it never changes which region a hit belongs to.
 *
 * Pure module: no DOM, no renderer import, no globals. The wiring worker
 * passes `bounds` from the renderer's model rect and the downscaled
 * `{width,height,alpha}` mask; tests pass fixed numbers.
 *
 * Bands (`v` = 0 at the top of the model rect, 1 at the bottom):
 *
 *   0.00 – 0.20  head
 *   0.20 – 0.36  face      split at u = 0.5 → faceLeft | faceRight
 *   0.36 – 0.57  hand      split at u = 0.5 → handLeft | handRight
 *   0.57 – 0.67  body
 *   0.67 – 0.80  skirt
 *   0.80 – 0.94  leg       split at u = 0.5 → legLeft | legRight
 *   0.94 – 1.00  shoe      (one region: the owner asked for "点鞋" only)
 *
 * Tail: the lower flanks (`v` 0.56–0.96, `u` < 0.22 or `u` ≥ 0.78) win over
 * the band they overlap — that is where the whale tail peeks out from behind
 * the body/skirt in the 480×720 P1 silhouette. It is an approximation; the
 * later wiring worker can tune `TAIL_ZONE` against the real alpha mask.
 *
 * Outfit effects (CONTENT #15/#16, METHOD §5.5):
 *   - long skirt (`Clothes1 = 0`) covers body and legs → those points report
 *     `skirt`;
 *   - tucked tail (`Clothes5 = 0`) → tail points report `skirt`.
 * `opts.tailOff` / `opts.longSkirt` win over `opts.outfit` / `opts.clothes`.
 */

/** Every region name `regionAt()` can return. */
export const REGION_NAMES = Object.freeze([
  'head',
  'faceLeft',
  'faceRight',
  'handLeft',
  'handRight',
  'body',
  'skirt',
  'legLeft',
  'legRight',
  'shoe',
  'tail',
])

/**
 * Vertical bands, top to bottom. `split` bands use u < 0.5 for the Left
 * variant; `shoe` stays a single region on purpose.
 */
export const REGION_BANDS = Object.freeze([
  Object.freeze({ region: 'head', from: 0, to: 0.2 }),
  Object.freeze({ region: 'face', from: 0.2, to: 0.36, split: true }),
  Object.freeze({ region: 'hand', from: 0.36, to: 0.57, split: true }),
  Object.freeze({ region: 'body', from: 0.57, to: 0.67 }),
  Object.freeze({ region: 'skirt', from: 0.67, to: 0.8 }),
  Object.freeze({ region: 'leg', from: 0.8, to: 0.94, split: true }),
  Object.freeze({ region: 'shoe', from: 0.94, to: 1.0001 }),
])

/** Lateral tail zone that overrides body/skirt/leg bands. */
export const TAIL_ZONE = Object.freeze({
  from: 0.56,
  to: 0.96,
  leftEdge: 0.22,
  rightEdge: 0.78,
})

/**
 * Outfit id → region flags. Derived from the renderer presets:
 *   Clothes1 = 0 → long skirt (P2/P3/P5/P6)
 *   Clothes5 = 0 → tail hidden   (P3/P6)
 */
export const OUTFIT_REGION_FLAGS = Object.freeze({
  P1: Object.freeze({ longSkirt: false, tailOff: false }),
  P2: Object.freeze({ longSkirt: true, tailOff: false }),
  P3: Object.freeze({ longSkirt: true, tailOff: true }),
  P4: Object.freeze({ longSkirt: false, tailOff: false }),
  P5: Object.freeze({ longSkirt: true, tailOff: false }),
  P6: Object.freeze({ longSkirt: true, tailOff: true }),
})

/** Same alpha threshold as `stage.js` so a tap margin does not shift. */
export const MASK_ALPHA_THRESHOLD = 16

function isNum(value) {
  return typeof value === 'number' && Number.isFinite(value)
}

function readBounds(bounds) {
  if (!bounds || typeof bounds !== 'object') return null
  const x = isNum(bounds.x) ? bounds.x : isNum(bounds.left) ? bounds.left : NaN
  const y = isNum(bounds.y) ? bounds.y : isNum(bounds.top) ? bounds.top : NaN
  const width = Number(bounds.width)
  const height = Number(bounds.height)
  if (!isNum(x) || !isNum(y) || !isNum(width) || !isNum(height)) return null
  if (width <= 0 || height <= 0) return null
  return { x, y, width, height }
}

function readPoint(point) {
  if (!point || typeof point !== 'object') return null
  const x = Number(point.x)
  const y = Number(point.y)
  return isNum(x) && isNum(y) ? { x, y } : null
}

/**
 * Alpha hit test for a mask shaped like the renderer's
 * `{width, height, alpha: Uint8ClampedArray, bounds?}`. Samples a 3×3
 * neighborhood so antialiased edges still hit. `box` is the model rect the
 * point was resolved against (`opts.bounds` fallback when the mask has none).
 */
export function pointInMask(mask, point, box, threshold = MASK_ALPHA_THRESHOLD) {
  const p = readPoint(point)
  const b = readBounds(mask && mask.bounds ? mask.bounds : box)
  if (!p || !b || !mask || !mask.alpha) return false
  const width = Math.max(1, Math.floor(Number(mask.width) || 0))
  const height = Math.max(1, Math.floor(Number(mask.height) || 0))
  if (width <= 0 || height <= 0) return false
  if (p.x < b.x || p.x > b.x + b.width || p.y < b.y || p.y > b.y + b.height) return false
  const u = (p.x - b.x) / b.width
  const v = (p.y - b.y) / b.height
  const px = Math.min(width - 1, Math.max(0, Math.floor(u * width)))
  const py = Math.min(height - 1, Math.max(0, Math.floor(v * height)))
  const limit = isNum(threshold) ? threshold : MASK_ALPHA_THRESHOLD
  let best = 0
  for (let dy = -1; dy <= 1; dy += 1) {
    const yy = py + dy
    if (yy < 0 || yy >= height) continue
    const row = yy * width
    for (let dx = -1; dx <= 1; dx += 1) {
      const xx = px + dx
      if (xx < 0 || xx >= width) continue
      const alpha = mask.alpha[row + xx]
      if (alpha > best) best = alpha
      if (best >= limit) return true
    }
  }
  return best >= limit
}

/** Clothes parameters → flags; returns only the flags it actually knows. */
export function flagsFromClothes(clothes = {}) {
  const flags = {}
  const read = (...keys) => {
    for (const key of keys) {
      const value = Number(clothes[key])
      if (Number.isFinite(value)) return value
    }
    return null
  }
  const clothes1 = read('Clothes1', 'clothes1')
  const clothes5 = read('Clothes5', 'clothes5')
  if (clothes1 !== null) flags.longSkirt = clothes1 < 0.5
  if (clothes5 !== null) flags.tailOff = clothes5 < 0.5
  return flags
}

/** Outfit id → flags; unknown ids return an empty object. */
export function flagsForOutfit(outfit) {
  const flags = OUTFIT_REGION_FLAGS[outfit]
  return flags ? { ...flags } : {}
}

function resolveFlags(opts = {}) {
  let longSkirt = false
  let tailOff = false
  const fromOutfit = flagsForOutfit(opts.outfit)
  if (typeof fromOutfit.longSkirt === 'boolean') longSkirt = fromOutfit.longSkirt
  if (typeof fromOutfit.tailOff === 'boolean') tailOff = fromOutfit.tailOff
  if (opts.clothes) {
    const fromClothes = flagsFromClothes(opts.clothes)
    if (typeof fromClothes.longSkirt === 'boolean') longSkirt = fromClothes.longSkirt
    if (typeof fromClothes.tailOff === 'boolean') tailOff = fromClothes.tailOff
  }
  if (typeof opts.longSkirt === 'boolean') longSkirt = opts.longSkirt
  if (typeof opts.tailOff === 'boolean') tailOff = opts.tailOff
  return { longSkirt, tailOff }
}

function inTail(u, v) {
  return (
    v >= TAIL_ZONE.from &&
    v < TAIL_ZONE.to &&
    (u < TAIL_ZONE.leftEdge || u >= TAIL_ZONE.rightEdge)
  )
}

function bandAt(u, v) {
  for (const band of REGION_BANDS) {
    if (v >= band.from && v < band.to) {
      if (!band.split) return band.region
      return u < 0.5 ? `${band.region}Left` : `${band.region}Right`
    }
  }
  return 'shoe'
}

/**
 * Resolve a screen point to a region.
 *
 * @param {{x:number,y:number}} point screen coordinates.
 * @param {{x:number,y:number,width:number,height:number}} bounds model rect.
 * @param {object} [opts]
 * @param {{width:number,height:number,alpha:ArrayLike<number>,bounds?:object}} [opts.mask]
 * @param {number} [opts.alphaThreshold]
 * @param {string} [opts.outfit]  P1–P6
 * @param {{Clothes1?:number,Clothes5?:number}} [opts.clothes]
 * @param {boolean} [opts.longSkirt] / [opts.tailOff] explicit overrides
 * @returns {string|null} one of `REGION_NAMES`, or null when outside/masked out.
 */
export function regionAt(point, bounds, opts = {}) {
  const box = readBounds(bounds)
  const p = readPoint(point)
  if (!box || !p) return null
  if (p.x < box.x || p.x > box.x + box.width || p.y < box.y || p.y > box.y + box.height) {
    return null
  }
  if (opts.mask && !pointInMask(opts.mask, p, box, opts.alphaThreshold)) return null

  const u = (p.x - box.x) / box.width
  const v = (p.y - box.y) / box.height
  const flags = resolveFlags(opts)
  let region = inTail(u, v) ? 'tail' : bandAt(u, v)
  if (region === 'tail' && flags.tailOff) {
    region = 'skirt'
  } else if (
    flags.longSkirt &&
    (region === 'body' || region === 'legLeft' || region === 'legRight')
  ) {
    region = 'skirt'
  }
  return region
}
