/**
 * Reply router — the only writer of companion `speech`/`cue` frames.
 *
 * A finished companion turn becomes exactly one `cue` (the expression the fish
 * should wear) followed by one `speech.settle`. Frames are published on the
 * shared cue-bus, so the desktop SSE and the Web overlay see the same event
 * once; ids are idempotent (`sp-c-<sessionId>:<turn>`) and the same text is
 * never repeated inside 10 minutes.
 *
 * Emotion per scene comes from the frozen matrix: comedy lifts to happy/smug,
 * sad drops to sad, horror freezes to surprised, and calm scenes stay neutral.
 */

import { EMOTIONS } from '../../contract.js'

const CUE_BY_SCENE = {
  comedy: { emotions: ['happy', 'smug'], intensity: 0.6 },
  sad: { emotions: ['sad'], intensity: 0.4 },
  thriller: { emotions: ['surprised'], intensity: 0.5 },
  action: { emotions: ['excited'], intensity: 0.7 },
  romance: { emotions: ['love'], intensity: 0.5 },
  game: { emotions: ['excited'], intensity: 0.65 },
  study: { emotions: ['neutral'], intensity: 0.3 },
  coding: { emotions: ['neutral'], intensity: 0.35 },
  music: { emotions: ['love', 'neutral'], intensity: 0.45 },
  unknown: { emotions: ['neutral'], intensity: 0.3 },
}

const MAX_PUBLISHED_IDS = 256
const DUPLICATE_TEXT_MS = 10 * 60_000

export function createReplyRouter({ bus, sessionId, sceneState, policy, now = Date.now, logger = null } = {}) {
  const clock = typeof now === 'function' ? now : Date.now
  const published = new Map()
  /** @type {{text:string, at:number}[]} */
  let recentTexts = []
  let lastSpeech = null
  let lastCue = null
  let publishedCount = 0
  let duplicateIds = 0
  let duplicateTexts = 0
  let publishFailures = 0

  function sceneId() {
    try {
      return sceneState?.get?.().scene ?? 'unknown'
    } catch {
      return 'unknown'
    }
  }

  /**
   * A cue is the face she wears while the line is spoken. Classic mode takes
   * it from the scene matrix (old behaviour). A voice utterance passes the
   * emotion that belongs to the words; the face then matches the sentence,
   * and `look` turns to the owner because the line is addressed to them.
   */
  function buildCue(scene, turn, at, override = null) {
    const rule = CUE_BY_SCENE[scene] ?? CUE_BY_SCENE.unknown
    const index = Number.isInteger(turn) ? Math.abs(turn) % rule.emotions.length : 0
    const custom = override && typeof override === 'object' ? override : null
    const emotion = custom && EMOTIONS.includes(custom.emotion) ? custom.emotion : rule.emotions[index]
    const intensity = custom && Number.isFinite(Number(custom.intensity))
      ? Math.max(0, Math.min(1, Number(custom.intensity)))
      : rule.intensity
    return {
      emotion,
      intensity,
      motion: 'none',
      look: custom ? 'user' : 'screen',
      outfit: 'keep',
      source: 'companion',
      at,
    }
  }

  function rememberId(id) {
    published.set(id, true)
    while (published.size > MAX_PUBLISHED_IDS) published.delete(published.keys().next().value)
  }

  function pruneTexts(at) {
    recentTexts = recentTexts.filter(entry => at - entry.at < DUPLICATE_TEXT_MS)
  }

  function handleTurn({
    turn = null,
    text = '',
    at,
    source = 'companion',
    observation = null,
    emotion = null,
    intensity = null,
    beats = null,
    plan = null,
  } = {}) {
    const stamp = Number.isFinite(at) ? at : clock()
    const trimmed = typeof text === 'string' ? text.trim() : ''
    void source
    void observation

    if (trimmed.length === 0) return { published: false, reason: 'empty-text' }

    const id = `sp-c-${sessionId}:${turn}`
    if (published.has(id)) {
      duplicateIds += 1
      return { published: false, reason: 'duplicate-id' }
    }

    pruneTexts(stamp)
    const normalized = trimmed.replace(/\s+/g, '')
    if (recentTexts.some(entry => entry.text.replace(/\s+/g, '') === normalized)) {
      duplicateTexts += 1
      return { published: false, reason: 'duplicate-text' }
    }

    const scene = sceneId()
    const cue = buildCue(scene, turn, stamp, emotion ? { emotion, intensity } : null)

    if (typeof bus?.publish !== 'function') {
      publishFailures += 1
      logger?.warn?.('live2d companion: cue-bus is unavailable; speech dropped')
      return { published: false, reason: 'no-bus' }
    }

    // Cue first: the surface should already wear the expression when the
    // bubble settles.
    try {
      bus.publish({ type: 'cue', data: { ...cue } })
    } catch (error) {
      publishFailures += 1
      logger?.warn?.(`live2d companion: cue publish failed (${String(error?.message || error)})`)
    }

    const speech = { id, text: trimmed, at: stamp }
    try {
      bus.publish({
        type: 'speech',
        data: {
          phase: 'settle',
          id,
          turn: null,
          text: trimmed,
          done: true,
          at: stamp,
          source: 'companion',
          companion: true,
          scene,
          ...(Array.isArray(beats) && beats.length > 0 ? { beats } : {}),
          // A voice utterance carries its own plan so the desktop can never
          // inherit the previous main reply's cue windows (old A8 bug).
          ...(plan && typeof plan === 'object' ? { plan, planSource: 'rules' } : {}),
        },
      })
    } catch (error) {
      publishFailures += 1
      logger?.warn?.(`live2d companion: speech publish failed (${String(error?.message || error)})`)
      return { published: false, reason: 'publish-failed' }
    }

    rememberId(id)
    recentTexts.push({ text: trimmed, at: stamp })
    lastSpeech = speech
    lastCue = { ...cue }
    publishedCount += 1
    return { published: true, reason: 'ok', speech, cue: { ...cue } }
  }

  /** Publish a cue outside a turn (e.g. a manual expression nudge). */
  function publishCue(cue, at) {
    const stamp = Number.isFinite(at) ? at : clock()
    if (!cue || typeof cue !== 'object') return { published: false, reason: 'invalid-cue' }
    if (typeof bus?.publish !== 'function') return { published: false, reason: 'no-bus' }
    const data = { ...cue, source: 'companion', at: stamp }
    try {
      const frame = bus.publish({ type: 'cue', data })
      lastCue = { ...data }
      return { published: true, reason: 'ok', frame }
    } catch (error) {
      publishFailures += 1
      logger?.warn?.(`live2d companion: cue publish failed (${String(error?.message || error)})`)
      return { published: false, reason: 'publish-failed' }
    }
  }

  function snapshot() {
    return {
      published: publishedCount,
      duplicateIds,
      duplicateTexts,
      publishFailures,
      lastSpeech: lastSpeech ? { ...lastSpeech } : null,
      lastCue: lastCue ? { ...lastCue } : null,
      recentTexts: recentTexts.length,
    }
  }

  return { handleTurn, publishCue, snapshot }
}
