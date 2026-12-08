/**
 * Speech director — what *kind* of utterance this turn should be.
 *
 * The policy answers "may she speak at all?" (budgets, quiet hours, DND).
 * This module answers a different question: is this a reply to the owner, a
 * continuation of an open thread, a reaction to something on screen, a fresh
 * opener, or a turn where silence is the human move?
 *
 * It is deliberately deterministic; the probabilistic part stays in the
 * existing policy so the two concerns never double-gate each other.
 *
 * 节拍（cadence）：用户把「说话间隔」设成 N 秒后，这一轮是**到点必说的一拍**。
 * `cadence: true` 时强度门槛不再算数，只要有可用的观察就必须开口
 * （`reason: 'cadence'`）；一点材料都没有时仍然允许沉默，但原因是
 * `cadence-no-observation`，绝不凭空编。安静档优先于节拍。
 */

import { hasObservationMaterial } from '../observation.js'

const MINUTE = 60_000

export const ACTS = Object.freeze(['reply', 'continue', 'react', 'open', 'backchannel', 'silent'])

function compact(value) {
  return String(value || '')
    .replace(/[「」『』"'“”‘’，。！？!?、；;：:\s]/g, '')
    .toLowerCase()
}

function shingles(value, size = 2) {
  const text = compact(value)
  const out = new Set()
  if (text.length < size) return out
  for (let i = 0; i <= text.length - size; i += 1) out.add(text.slice(i, i + size))
  return out
}

function related(topic, material) {
  const left = shingles(topic)
  if (left.size === 0) return false
  const right = shingles(material)
  for (const gram of left) {
    if (right.has(gram)) return true
  }
  return false
}

function observationMaterial(observation) {
  if (!observation || typeof observation !== 'object') return ''
  return [observation.gist, observation.comment, observation.subtitle, observation.title]
    .filter(value => typeof value === 'string')
    .join(' ')
}

/**
 * @param {object} input
 * @param {object|null} [input.observation]
 * @param {object|null} [input.ledger] snapshot or digest source with `lastUser`, `lastSpoken`, `threads()`
 * @param {{active?:boolean}|null} [input.call]
 * @param {() => number} [input.now]
 * @param {number} [input.replyWindowMs]
 * @param {number} [input.idleOpenMs]
 * @param {'quiet'|'normal'|'warm'} [input.passion] 陪伴设置里的热情程度
 * @param {boolean} [input.cadence] 这一轮是「说话间隔」到点的一拍（必说）
 * @returns {{act:string, reason:string, threadHint:string|null}}
 */
export function planAct({
  observation = null,
  ledger = null,
  call = null,
  now = Date.now,
  replyWindowMs = 45_000,
  idleOpenMs = 8 * MINUTE,
  passion = 'normal',
  cadence = false,
} = {}) {
  const clock = typeof now === 'function' ? now : () => now
  const at = clock()
  const warm = passion === 'warm'
  const quiet = passion === 'quiet'
  const lastUser = ledger?.lastUser || null
  const lastSpoken = ledger?.lastSpoken || null
  const intensity = Number.isFinite(Number(observation?.intensity)) ? Number(observation.intensity) : 5
  const material = observationMaterial(observation)

  const userAge = lastUser && Number.isFinite(lastUser.at) ? at - lastUser.at : Infinity
  const spokenAge = lastSpoken && Number.isFinite(lastSpoken.at) ? at - lastSpoken.at : Infinity
  // He spoke after her last line ⇒ she still owes him an answer. The reverse
  // order means she already answered and is waiting on him.
  const userUnanswered = Boolean(lastUser && (!lastSpoken || lastUser.at > lastSpoken.at))
  const answeredSince = Boolean(lastUser && lastSpoken && lastSpoken.at >= lastUser.at)

  if (lastUser && userAge <= replyWindowMs && userUnanswered) {
    return { act: 'reply', reason: 'user-spoke', threadHint: null }
  }
  // In a call, a live user message is always addressed to her.
  if (call?.active === true && lastUser && userAge <= replyWindowMs) {
    return { act: 'reply', reason: 'call-reply', threadHint: null }
  }

  // 「安静」档：除了回他的话，这轮都不开口。安静档优先于节拍。
  if (quiet) return { act: 'silent', reason: 'passion-quiet', threadHint: null }

  // 节拍到点：强度和「有没有新线索」都不看了 —— 用户要的是每 N 秒一句。
  // 没有可用的观察时仍然沉默（不编），原因写清楚给设置页 / 状态看。
  if (cadence) {
    if (!hasObservationMaterial(observation)) {
      return { act: 'silent', reason: 'cadence-no-observation', threadHint: null }
    }
    return { act: 'react', reason: 'cadence', threadHint: null }
  }

  // A salient screen event is worth a reaction even without a thread.
  if (intensity >= (warm ? 3 : 5)) {
    return { act: 'react', reason: 'salient', threadHint: null }
  }

  // Otherwise prefer continuing something already open; never open a new
  // topic while an old one is being discussed on screen.
  let threads = []
  try {
    threads = typeof ledger?.threads === 'function' ? ledger.threads({ at }) : []
  } catch {
    threads = []
  }
  const matching = threads.find(thread => related(thread.topic, material))
  if (matching) {
    return { act: 'continue', reason: 'thread-match', threadHint: matching.topic }
  }

  // Nothing happening for a long while: a low-key opener is allowed.
  if (spokenAge >= (warm ? 3 * MINUTE : idleOpenMs) && intensity >= 2) {
    return { act: 'open', reason: 'idle', threadHint: null }
  }
  // Material changed after a quiet stretch: react even when it is not loud.
  if (spokenAge >= (warm ? 45_000 : 90_000) && intensity >= 3) {
    return { act: 'react', reason: 'changed', threadHint: null }
  }

  // Still early after her last line and nothing new: a half-second "嗯" is
  // better than a filler sentence, but only when the owner is around.
  if (lastUser && userAge <= replyWindowMs && answeredSince && intensity < 4) {
    return { act: 'backchannel', reason: 'low-intensity', threadHint: null }
  }

  return { act: 'silent', reason: 'nothing-to-say', threadHint: null }
}

/** The one-line instruction appended to the user message per act. */
export function actInstruction(act, threadHint = null) {
  switch (act) {
    case 'reply':
      return '他在接你的话。先接住他那句（可以同意、可以怼回去、可以承认），再说你的。'
    case 'continue':
      return `${threadHint ? `接着「${threadHint}」这条说，` : '接着刚才那条说，'}别开新话题。`
    case 'react':
      return '这一刻值得一个反应。先说你最直接的那个感觉，不用找角度。'
    case 'open':
      return '可以开一句新的。挑你最想说的那个点，不要面面俱到。'
    case 'backchannel':
      return '只给一个很短的回应（比如「嗯」「哦」「行吧」），或者不说。'
    case 'silent':
    default:
      return '如果没什么想说的，就别说。沉默比硬凑一句好。'
  }
}
