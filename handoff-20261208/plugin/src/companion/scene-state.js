/**
 * Scene state — the small state machine behind the scoped scene section.
 *
 * The companion session is long-lived, so a scene change must not restart it:
 * the section text reads `text()` on every prompt assembly and a switch only
 * mutates the closure. A classifier that flips on a single frame would make the
 * fish's tone jump, so a new scene must be seen `debounce` times in a row before
 * it takes effect; interleaving a different scene resets the count. `force`
 * (owner says so, or the first frame) applies immediately.
 *
 * Pure in-memory state: no events, no persistence, `now` injectable.
 * `current`/`previous` are scene ids; `text()` renders the full section.
 */

import { SCENE_LABELS, normalizeScene, renderScene } from './scene-policy.js'

const MIN_CONFIDENCE = 0
const MAX_CONFIDENCE = 1

function clampConfidence(value) {
  const number = Number(value)
  if (!Number.isFinite(number)) return 0.5
  return Math.min(MAX_CONFIDENCE, Math.max(MIN_CONFIDENCE, number))
}

function descriptorOf(scene, { confidence, since, source }) {
  const id = normalizeScene(scene)
  return {
    scene: id,
    label: SCENE_LABELS[id],
    confidence: clampConfidence(confidence),
    since,
    source,
  }
}

export function createSceneState({
  scene = 'unknown',
  confidence = 0,
  source = 'initial',
  now = Date.now,
  debounce = 2,
} = {}) {
  const clock = typeof now === 'function' ? now : Date.now
  const threshold = Number.isFinite(debounce) && debounce > 0 ? Math.max(1, Math.floor(debounce)) : 2

  let current = descriptorOf(scene, { confidence, since: clock(), source })
  let previous = null
  let pending = null
  let transitions = 0

  function get() {
    return {
      scene: current.scene,
      label: current.label,
      confidence: current.confidence,
      since: current.since,
      source: current.source,
      previous: previous ? previous.scene : null,
    }
  }

  function text() {
    return renderScene(
      { scene: current.scene, confidence: current.confidence, at: current.since, source: current.source },
      previous ? { scene: previous.scene, confidence: previous.confidence, at: previous.since } : null,
      { now: clock },
    )
  }

  function apply(scene, { confidence: nextConfidence, at, source: nextSource }) {
    const id = normalizeScene(scene)
    if (id === current.scene) {
      pending = null
      return { changed: false, applied: false, previous: previous ? previous.scene : null, current: current.scene, pending }
    }
    previous = current
    current = descriptorOf(id, { confidence: nextConfidence, since: at, source: nextSource })
    pending = null
    transitions += 1
    return { changed: true, applied: true, previous: previous.scene, current: current.scene, pending }
  }

  /**
   * Feed one classifier reading.
   * - same as current: clears any pending switch, nothing changes;
   * - same as pending: count +1, switch once it reaches `debounce`;
   * - different from pending: restart the count at 1;
   * - `force`: apply now, no debounce.
   */
  function observe({ scene: rawScene, confidence: nextConfidence = 0.6, at, source: nextSource = 'classifier', force = false } = {}) {
    const id = normalizeScene(rawScene)
    const stamp = Number.isFinite(at) ? at : clock()
    const conf = clampConfidence(nextConfidence)

    if (id === current.scene) {
      pending = null
      return { changed: false, applied: false, previous: previous ? previous.scene : null, current: current.scene, pending }
    }

    if (force) return apply(id, { confidence: conf, at: stamp, source: nextSource })

    if (pending && pending.scene === id) pending = { scene: id, count: pending.count + 1 }
    else pending = { scene: id, count: 1 }

    if (pending.count >= threshold) return apply(id, { confidence: conf, at: stamp, source: nextSource })

    return { changed: false, applied: false, previous: previous ? previous.scene : null, current: current.scene, pending: { ...pending } }
  }

  /** Force a scene (owner command / manual override). */
  function set(scene, { confidence: nextConfidence = 1, at, source: nextSource = 'user', force = true } = {}) {
    const id = normalizeScene(scene)
    const stamp = Number.isFinite(at) ? at : clock()
    const conf = clampConfidence(nextConfidence)
    if (!force) return observe({ scene: id, confidence: conf, at: stamp, source: nextSource, force: false })
    return apply(id, { confidence: conf, at: stamp, source: nextSource })
  }

  function snapshot() {
    return {
      current: current.scene,
      previous: previous ? previous.scene : null,
      pending: pending ? { ...pending } : null,
      transitions,
    }
  }

  return { get, text, observe, set, snapshot }
}
