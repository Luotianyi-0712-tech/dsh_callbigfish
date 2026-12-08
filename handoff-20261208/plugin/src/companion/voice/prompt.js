/**
 * Build the two messages one utterance needs.
 *
 * Order matters (see REUSE-RESEARCH §B.1): role card in the system prompt,
 * then "what you two were just saying", then "this moment", and the per-turn
 * direction last — the later a block sits, the more it steers the model.
 *
 * The prompt is deliberately *small* and *concrete*: a fact packet plus a
 * digest plus an act. It never contains a rule matrix; the card carries the
 * voice, the director carries the intention.
 */

import { SCENE_LABELS, normalizeScene } from '../scene-policy.js'
import { buildVoiceSystemPrompt } from './registers.js'
import { actInstruction } from './director.js'

const SOURCE_LABELS = Object.freeze({ screen: '屏幕', browser: '浏览器', manual: '手动' })

function pad2(value) {
  return String(value).padStart(2, '0')
}

export function clockText(at) {
  const date = new Date(Number.isFinite(at) ? at : Date.now())
  return `${pad2(date.getHours())}:${pad2(date.getMinutes())}:${pad2(date.getSeconds())}`
}

function spanText(seconds) {
  const total = Math.max(0, Math.floor(Number(seconds) || 0))
  const hours = Math.floor(total / 3600)
  const minutes = Math.floor((total % 3600) / 60)
  const rest = total % 60
  return hours > 0 ? `${hours}:${pad2(minutes)}:${pad2(rest)}` : `${pad2(minutes)}:${pad2(rest)}`
}

function intensityOf(value) {
  const number = Number(value)
  if (!Number.isFinite(number)) return 5
  return Math.max(0, Math.min(10, number))
}

/**
 * Render one observation as plain, human-readable facts (never JSON).
 * Only fields that are actually present are shown.
 */
export function describeObservation(observation = {}, { now = Date.now } = {}) {
  const obs = observation && typeof observation === 'object' ? observation : {}
  const at = Number.isFinite(obs.at) ? obs.at : (typeof now === 'function' ? now() : Date.now())
  const source = SOURCE_LABELS[obs.source] || SOURCE_LABELS.screen
  const scene = normalizeScene(obs.scene)
  const confidence = Number.isFinite(Number(obs.sceneConfidence)) ? Number(obs.sceneConfidence) : null
  const head = `[此刻] ${clockText(at)} · ${source} · ${SCENE_LABELS[scene] || scene}${confidence != null ? `（${confidence.toFixed(2)}）` : ''} · 强度 ${intensityOf(obs.intensity)}/10`
  const lines = [head]
  const comment = typeof obs.comment === 'string' ? obs.comment.trim() : ''
  const subtitle = typeof obs.subtitle === 'string' ? obs.subtitle.trim() : ''
  if (comment) lines.push(`画面：${comment.slice(0, 120)}`)
  else if (subtitle) lines.push(`画面：${subtitle.slice(0, 120)}`)
  if (subtitle && subtitle !== comment) lines.push(`字幕：${subtitle.slice(0, 120)}`)
  if (obs.title || obs.url) {
    const title = typeof obs.title === 'string' ? obs.title.trim() : ''
    const url = typeof obs.url === 'string' ? obs.url.trim() : ''
    lines.push(`页面：${title}${title && url ? ' — ' : ''}${url}`.slice(0, 160))
  }
  if (obs.foreground && (obs.foreground.process || obs.foreground.title)) {
    lines.push(`前台：${[obs.foreground.process, obs.foreground.title].filter(Boolean).join(' — ')}`)
  }
  if (obs.music && obs.music.title) {
    const artist = obs.music.artist ? ` — ${obs.music.artist}` : ''
    const status = obs.music.status ? `（${obs.music.status}）` : ''
    lines.push(`音乐：${obs.music.title}${artist}${status}`)
  }
  if (obs.position && Number.isFinite(Number(obs.position.t))) {
    const paused = obs.position.paused ? '（暂停）' : ''
    lines.push(`进度：${spanText(obs.position.t)}/${spanText(obs.position.d)}${paused}`)
  }
  return lines.join('\n')
}

/** 热情程度（陪伴设置）在她这一轮里的一句话状态。 */
const PASSION_LINES = Object.freeze({
  quiet: '[状态] 你今天话少：只有他叫你的时候才开口。',
  warm: '[状态] 你今天兴致很高：更主动、更热络，话可以多一点。',
})

/**
 * 节拍：用户设了「每 N 秒说一句」，这一轮到点了。必须开口，且说的是此刻
 * 具体看到的东西（不是重复上一句）。
 */
const CADENCE_LINE = '[节拍] 你设的说话间隔到了，这一轮必须开口：说你此刻看到的、听到的某个具体东西；不要沉默，不要空，也不要把上一句原样再说一遍。'

/**
 * @param {object} input
 * @param {'watch'|'call'|'banter'} [input.mode]
 * @param {string} [input.act]
 * @param {string|null} [input.threadHint]
 * @param {object} [input.observation]
 * @param {string} [input.digest]
 * @param {boolean} [input.ownerReplied]
 * @param {{active?:boolean, since?:number}|null} [input.call]
 * @param {'quiet'|'normal'|'warm'} [input.passion]
 * @param {boolean} [input.cadence] 到点必说的一拍（说话间隔 > 0）
 * @param {() => number} [input.now]
 * @returns {{system:string, messages:Array}}
 */
export function buildVoicePrompt({
  mode = 'watch',
  act = 'react',
  threadHint = null,
  observation = null,
  digest = '',
  ownerReplied = false,
  call = null,
  passion = 'normal',
  cadence = false,
  now = Date.now,
} = {}) {
  const clock = typeof now === 'function' ? now : () => now
  const at = clock()
  const system = buildVoiceSystemPrompt({ mode, ownerReplied })
  const sections = []

  if (mode === 'call' && call?.active) {
    const minutes = Number.isFinite(call.since) ? Math.max(0, Math.round((at - call.since) / 60_000)) : 0
    sections.push(`[通话] 已经聊了 ${minutes > 0 ? `${minutes} 分钟` : '一会儿'}；你们在视频里，不是打字。`)
  }

  if (digest) sections.push(digest)
  if (observation) sections.push(describeObservation(observation, { now: clock }))
  if (PASSION_LINES[passion]) sections.push(PASSION_LINES[passion])
  if (cadence) sections.push(CADENCE_LINE)
  sections.push(`[这一轮]\n${actInstruction(act, threadHint)}`)

  return {
    system,
    messages: [{ role: 'user', content: [{ type: 'text', text: sections.join('\n\n') }] }],
  }
}
