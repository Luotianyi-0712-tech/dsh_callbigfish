/**
 * Observation — the one normalized fact packet the screen/browser layers emit.
 *
 * An observation carries only facts and tags: what was seen (`gist`, `comment`),
 * where it was seen (`source`, `url`, `foreground`, `position`), how hard it hit
 * (`intensity`) and a stable `hash` used for de-duplication. It never carries
 * rules — those live in the scoped scene section. Screenshot bytes are not part
 * of an observation.
 *
 * `observationText()` is the text of the user-role message handed to the
 * companion session; the `recent` gists are the bridge's short memory so the
 * session can pick up "上一轮" without replaying the whole history.
 */

import { createHash } from 'node:crypto'
import { SCENE_LABELS, normalizeScene } from './scene-policy.js'

const SOURCE_LABELS = {
  screen: '屏幕',
  browser: '浏览器',
  manual: '手动',
}

const MAX_GIST = 60
const MAX_COMMENT = 120

let sequence = 0

function nextSequence() {
  sequence += 1
  return sequence
}

function textOrNull(value, limit) {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (trimmed.length === 0) return null
  return limit ? trimmed.slice(0, limit) : trimmed
}

function clampIntensity(value) {
  const number = Number(value)
  if (!Number.isFinite(number)) return 5
  return Math.min(10, Math.max(0, number))
}

function numberOr(value, fallback = 0) {
  const number = Number(value)
  return Number.isFinite(number) ? number : fallback
}

function normalizeForeground(value) {
  if (!value || typeof value !== 'object') return null
  const title = textOrNull(value.title)
  const process = textOrNull(value.process)
  if (!title && !process) return null
  return { title, process }
}

function normalizeMusic(value) {
  if (!value || typeof value !== 'object') return null
  const title = textOrNull(value.title)
  if (!title) return null
  return {
    title,
    artist: textOrNull(value.artist),
    status: textOrNull(value.status),
  }
}

function normalizePosition(value) {
  if (!value || typeof value !== 'object') return null
  const t = Number(value.t)
  const d = Number(value.d)
  if (!Number.isFinite(t) || !Number.isFinite(d)) return null
  return {
    t: Math.max(0, t),
    d: Math.max(0, d),
    paused: Boolean(value.paused),
    rate: Number.isFinite(Number(value.rate)) ? Number(value.rate) : 1,
  }
}

function normalizeSource(value) {
  return value === 'browser' || value === 'manual' ? value : 'screen'
}

/**
 * 「有可用的观察」——节拍模式（cadence）的判定基准。
 *
 * 一条观察只有在带着可以据以说话的**材料**时才算可用：画面描述（`gist` /
 * `comment` / `subtitle`）、页面标题、前台窗口、或正在放的音乐。只有场景标签
 * （`scene`）或强度数字不算：那是推测，不是观察到的东西。
 */
export function hasObservationMaterial(obs = {}) {
  if (!obs || typeof obs !== 'object') return false
  for (const key of ['gist', 'comment', 'subtitle', 'title', 'url']) {
    const value = obs[key]
    if (typeof value === 'string' && value.trim().length > 0) return true
  }
  if (obs.foreground && typeof obs.foreground === 'object') {
    for (const key of ['title', 'process']) {
      const value = obs.foreground[key]
      if (typeof value === 'string' && value.trim().length > 0) return true
    }
  }
  if (obs.music && typeof obs.music === 'object') {
    const title = obs.music.title
    if (typeof title === 'string' && title.trim().length > 0) return true
  }
  return false
}

/** sha1 over the stable fields only; volatile metadata (ids, at) is excluded. */
export function observationHash(obs = {}) {
  const position = obs?.position && Number.isFinite(Number(obs.position.t))
    ? String(Math.floor(Number(obs.position.t)))
    : ''
  const parts = [
    normalizeSource(obs?.source),
    normalizeScene(obs?.scene),
    obs?.gist ?? '',
    obs?.comment ?? '',
    obs?.url ?? '',
    position,
  ].map(part => String(part == null ? '' : part))
  return createHash('sha1').update(parts.join('|'), 'utf8').digest('hex')
}

/** Build a normalized observation from raw screen/browser/vision input. */
export function createObservation(raw = {}) {
  const source = normalizeSource(raw?.source)
  const at = Number.isFinite(raw?.at) ? raw.at : Date.now()
  const scene = normalizeScene(raw?.scene)
  const gist = textOrNull(raw?.gist, MAX_GIST) ?? ''
  const comment = textOrNull(raw?.comment, MAX_COMMENT)
  const obs = {
    id: `obs-${source}-${Date.now().toString(36)}-${nextSequence()}`,
    source,
    at,
    scene,
    sceneConfidence: clampConfidence(raw?.sceneConfidence ?? raw?.confidence),
    gist,
    comment,
    intensity: clampIntensity(raw?.intensity),
    foreground: normalizeForeground(raw?.foreground),
    music: normalizeMusic(raw?.music),
    url: textOrNull(raw?.url),
    title: textOrNull(raw?.title),
    position: normalizePosition(raw?.position),
    subtitle: textOrNull(raw?.subtitle),
    hash: '',
  }
  obs.hash = observationHash(obs)
  return obs
}

function clampConfidence(value) {
  const number = Number(value)
  if (!Number.isFinite(number)) return 0.5
  return Math.min(1, Math.max(0, number))
}

const musicStatusLabel = status => ({
  playing: '播放中',
  paused: '暂停',
  stopped: '已停止',
  idle: '空闲',
}[status] ?? (status || '播放中'))

function clockText(at) {
  const date = new Date(Number.isFinite(at) ? at : Date.now())
  const pad = value => String(value).padStart(2, '0')
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
}

function spanText(seconds) {
  const total = Math.max(0, Math.floor(seconds))
  const hours = Math.floor(total / 3600)
  const minutes = Math.floor((total % 3600) / 60)
  const rest = total % 60
  const pad = value => String(value).padStart(2, '0')
  return hours > 0 ? `${hours}:${pad(minutes)}:${pad(rest)}` : `${pad(minutes)}:${pad(rest)}`
}

/**
 * Render one observation as the user-role message of the companion session.
 * Facts only — never a rule, never a "you should".
 *
 * `recent` is the bridge ring (oldest → newest); the newest few gists are shown
 * as `最近：上一轮 / 再上一轮`.
 */
export function observationText(obs = {}, { recent = [], now = Date.now } = {}) {
  const at = Number.isFinite(obs?.at) ? obs.at : (typeof now === 'function' ? now() : Date.now())
  const source = SOURCE_LABELS[obs?.source] ?? SOURCE_LABELS.screen
  const scene = normalizeScene(obs?.scene)
  const confidence = clampConfidence(obs?.sceneConfidence)
  const lines = [
    `[观察] 来源=${source} | at=${clockText(at)} | 场景=${SCENE_LABELS[scene]}（${confidence.toFixed(2)}）| 强度=${clampIntensity(obs?.intensity)}/10`,
  ]

  if (obs?.comment) lines.push(`画面：${obs.comment}`)
  else if (obs?.subtitle) lines.push(`画面：${obs.subtitle}`)

  if (obs?.title || obs?.url) {
    const title = obs.title ?? ''
    const url = obs.url ?? ''
    lines.push(`页面：${title}${title && url ? ' — ' : ''}${url}`)
  }
  if (obs?.subtitle && obs.subtitle !== obs.comment) lines.push(`字幕：${obs.subtitle}`)

  if (obs?.foreground) {
    const foreground = obs.foreground
    const label = [foreground.process, foreground.title].filter(Boolean).join(' — ')
    if (label) lines.push(`前台：${label}`)
  }

  if (obs?.music) {
    const music = obs.music
    const artist = music.artist ? ` — ${music.artist}` : ''
    lines.push(`音乐：${music.title}${artist}（${musicStatusLabel(music.status)}）`)
  }

  if (obs?.position) {
    const position = obs.position
    const paused = position.paused ? '（暂停）' : ''
    lines.push(`位置：${spanText(position.t)}/${spanText(position.d)}${paused}`)
  }

  const gists = (Array.isArray(recent) ? recent : [])
    .map(item => (typeof item === 'string' ? item : item?.gist))
    .filter(value => typeof value === 'string' && value.trim().length > 0)
    .slice(-5)
    .reverse()
  if (gists.length > 0) lines.push(`最近：${gists.join(' / ')}`)

  return lines.join('\n')
}
