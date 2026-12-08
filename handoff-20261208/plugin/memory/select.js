/**
 * Memory -> Host-planner brief.
 *
 * The companion must never receive raw private material or model guesses, so
 * this module is the single choke point between store and prompt:
 *   - only evidence-backed entries (store already rejects evidence-less ones),
 *   - never inferred/guess entries,
 *   - hard caps on entry count and characters,
 *   - path/token/email/phone/URL redaction,
 *   - long-term explicit facts first, then short-term progress, then session.
 *
 * Frozen interface: buildMemoryBrief(store, {now}) -> {text, entries}
 */
import { normalizeEvidence } from './store.js'

export const MEMORY_BRIEF_MAX_ENTRIES = 8
export const MEMORY_BRIEF_MAX_CHARS = 700

const LAYER_LABEL = {
  longTerm: '长期',
  shortTerm: '短期',
  session: '会话',
}

const KIND_LABEL = {
  fact: '事实',
  preference: '偏好',
  relationship: '关系',
  work: '作品',
  event: '事件',
  observation: '观察',
  mood: '心情',
  game: '游戏',
  movie: '影视',
  progress: '进度',
  other: '其他',
}

const SOURCE_LABEL = {
  'user-said': '用户明说',
  'tool-event': '工具事件',
  'screen-observation': '屏幕观察',
}

const REDACTIONS = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, '<私钥>'],
  [/\b(?:sk|pk|ghp|gho|glpat|xox[abprs])[-_][A-Za-z0-9_-]{10,}\b/g, '<密钥>'],
  [/\bBearer\s+[A-Za-z0-9._~+/=-]{10,}\b/gi, 'Bearer <密钥>'],
  [/\b(?:api[_-]?key|token|password|passwd|secret)\s*[:=]\s*\S{6,}/gi, '<密钥>'],
  [/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, '<邮箱>'],
  [/(?:https?|wss?):\/\/[^\s，。；）)\]]+/g, '<链接>'],
  [/(?:file:\/\/)?(?:\/home|\/Users|\/root|\/tmp|\/var|\/etc)\/[^\s，。；）)\]]*/g, '<路径>'],
  [/\b[A-Za-z]:\\[^\s，。；）)\]]*/g, '<路径>'],
  [/(?<!\d)1[3-9]\d{9}(?!\d)/g, '<电话>'],
  [/(?<!\d)\d{17}[\dXx](?!\d)/g, '<证件号>'],
]

function normText(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/[\s\u3000]+/g, '')
    .replace(/[，。！？、,.!?;；:：'"“”‘’（）()【】\[\]…—\-_/\\]+/g, '')
}

function redactWithCount(text) {
  let out = String(text || '')
  let count = 0
  for (const [pattern, replacement] of REDACTIONS) {
    out = out.replace(pattern, () => {
      count++
      return replacement
    })
  }
  return { text: out.replace(/\s{2,}/g, ' ').trim(), count }
}

export function redactText(text) {
  return redactWithCount(text).text
}

function clampInt(value, min, max, fallback) {
  const n = Number(value)
  if (!Number.isFinite(n)) return fallback
  return Math.max(min, Math.min(max, Math.round(n)))
}

function fmtDate(ms) {
  if (!Number.isFinite(ms)) return ''
  const date = new Date(ms)
  const pad = n => String(n).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

export function formatPosition(ms) {
  const value = Number(ms)
  if (!Number.isFinite(value) || value < 0) return ''
  const total = Math.floor(value / 1000)
  const h = Math.floor(total / 3600)
  const m = Math.floor((total % 3600) / 60)
  const s = total % 60
  const pad = n => String(n).padStart(2, '0')
  return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}`
}

function sourceOf(entry) {
  const result = normalizeEvidence(entry.evidence)
  if (!result.ok) return null
  return result.evidence[0].source
}

function layerRank(entry) {
  if (entry.layer === 'longTerm') {
    return { preference: 0, relationship: 1, work: 2, fact: 3 }[entry.kind] ?? 4
  }
  if (entry.layer === 'shortTerm') return 5
  return 6
}

/**
 * selectEntries(store, opts) -> [{id, layer, kind, text, source, at, confidence}]
 * Pure selection + redaction; does not mutate the store.
 */
export function selectEntries(store, options = {}) {
  if (!store || typeof store.snapshot !== 'function') return []
  const now = Number.isFinite(options.now) ? options.now : Date.now()
  const snapshot = store.snapshot(now)
  if (snapshot.settings && snapshot.settings.enabled === false) return []
  const layers = new Set(options.layers || ['longTerm', 'shortTerm', 'session'])
  const includeSession = options.includeSession !== false
  const limit = clampInt(options.limit, 1, 12, MEMORY_BRIEF_MAX_ENTRIES)
  const minConfidence = Number.isFinite(options.minConfidence) ? options.minConfidence : 0
  const seen = new Set()
  const candidates = []
  for (const layer of ['longTerm', 'shortTerm', 'session']) {
    if (!layers.has(layer)) continue
    if (layer === 'session' && !includeSession) continue
    for (const entry of snapshot.entries[layer] || []) {
      if (!entry || entry.inferred === true) continue
      if (entry.kind === 'mood') continue
      if (Number(entry.confidence) < minConfidence) continue
      const source = sourceOf(entry)
      if (!source) continue
      const text = String(entry.text || '').trim()
      if (!text) continue
      const key = normText(text)
      if (!key || seen.has(key)) continue
      seen.add(key)
      candidates.push({
        id: entry.id,
        layer,
        kind: entry.kind,
        text,
        source,
        at: entry.updatedAt ?? entry.createdAt ?? now,
        confidence: Number(entry.confidence) || 0.6,
        _rank: layerRank(entry),
      })
    }
  }
  candidates.sort((a, b) => a._rank - b._rank || b.at - a.at || b.confidence - a.confidence)

  const entries = []
  let redactedCount = 0
  for (const item of candidates) {
    if (entries.length >= limit) break
    const redacted = redactWithCount(item.text)
    if (!redacted.text) continue
    redactedCount += redacted.count
    entries.push({
      id: item.id,
      layer: item.layer,
      kind: item.kind,
      text: redacted.text,
      source: item.source,
      at: item.at,
      confidence: item.confidence,
    })
  }
  return entries.map(entry => {
    // keep the redaction tally attached for the brief return
    Object.defineProperty(entry, '__redacted', { value: redactedCount, enumerable: false })
    return entry
  })
}

function describeEntry(entry) {
  const layer = LAYER_LABEL[entry.layer] || entry.layer
  const kind = KIND_LABEL[entry.kind] || entry.kind
  const source = SOURCE_LABEL[entry.source] || entry.source
  const date = fmtDate(entry.at)
  return `- [${layer}·${kind}] ${entry.text}（来源：${source}${date ? `，${date}` : ''}）`
}

/**
 * buildMemoryBrief(store, {now, limit?, maxChars?, includeSession?, layers?})
 * -> {text, entries, cursor, mood, redacted, truncated, disabled}
 */
export function buildMemoryBrief(store, options = {}) {
  const now = Number.isFinite(options.now) ? options.now : Date.now()
  const empty = {
    text: '',
    entries: [],
    cursor: null,
    mood: null,
    redacted: 0,
    truncated: false,
    disabled: false,
  }
  if (!store || typeof store.snapshot !== 'function') return empty
  const snapshot = store.snapshot(now)
  if (snapshot.settings && snapshot.settings.enabled === false) return { ...empty, disabled: true }
  const maxChars = clampInt(options.maxChars, 120, 2000, MEMORY_BRIEF_MAX_CHARS)
  const limit = clampInt(options.limit, 1, 12, MEMORY_BRIEF_MAX_ENTRIES)
  const entries = selectEntries(store, { ...options, now, limit })
  const redacted = entries.length ? entries[0].__redacted || 0 : 0

  // Newest screen/tool cursor becomes a short-term progress line.
  let cursor = null
  const cursors = Object.values(snapshot.cursors || {})
    .filter(value => value && Number.isFinite(Number(value.updatedAt)))
    .sort((a, b) => Number(b.updatedAt) - Number(a.updatedAt))
  if (cursors.length > 0) {
    const value = cursors[0]
    const title = redactText(value.label || value.media || value.key)
    const pos = formatPosition(value.positionMs)
    const text = `《${title}》${pos ? `看到 ${pos}` : '进度已记录'}`
    const entry = {
      id: `cursor:${value.key}`,
      layer: 'shortTerm',
      kind: 'progress',
      text,
      source: value.source || 'screen-observation',
      at: value.updatedAt,
      confidence: 0.9,
    }
    cursor = entry
    const keyText = normText(text)
    if (!entries.some(item => normText(item.text) === keyText)) {
      if (entries.length >= limit) entries.pop()
      entries.push(entry)
    }
  }

  const mood = snapshot.mood && (snapshot.mood.samples > 0 || snapshot.mood.source === 'explicit')
    ? {
        label: snapshot.mood.label,
        valence: Number(snapshot.mood.valence) || 0,
        arousal: Number(snapshot.mood.arousal) || 0,
        source: snapshot.mood.source,
      }
    : null

  const lines = []
  if (entries.length || mood) lines.push('【已确认的陪伴记忆】只含用户明说/工具事件/屏幕观察，不含推断。')
  if (mood) lines.push(`- 当前心情：${mood.label}（valence ${mood.valence.toFixed(2)} / arousal ${mood.arousal.toFixed(2)}）`)
  for (const entry of entries) {
    const line = describeEntry(entry)
    if (lines.join('\n').length + line.length + 1 > maxChars) continue
    lines.push(line)
  }
  const text = lines.join('\n')
  const truncated = text.length >= maxChars || entries.length >= limit
  return {
    text,
    entries: entries.map(({ __redacted, ...rest }) => rest),
    cursor,
    mood,
    redacted,
    truncated,
    disabled: false,
  }
}
