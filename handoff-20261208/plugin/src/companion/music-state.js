/**
 * R2-P2 · WP-B · Host-side "what is playing" state (CONTRACT §10).
 *
 * The desktop page polls Windows SMTC every 5 s and POSTs the result to
 * `/desktop/live2d/companion/music`; the host keeps the last reading here so
 * every screen/browser observation can read the same snapshot without another
 * IPC hop. This module is deliberately tiny and pure: it stores, normalizes,
 * and answers. It never touches the network and never persists anything.
 *
 * Contract (frozen):
 *   createMusicState({ now = Date.now }) ->
 *     { set(music), get(), clear(), snapshot() }
 *
 *   music = { title, artist, album, status, position, duration, at }
 *
 * An empty/whitespace title means "nothing is playing" and stores null: SMTC
 * reports the previous track for a moment after playback stops, and treating
 * that stale row as music would leak into observations.
 */

const STATUSES = new Set(['playing', 'paused', 'stopped', 'unknown'])

function text(value, max = 200) {
  if (typeof value !== 'string') return ''
  return value.replace(/\s+/g, ' ').trim().slice(0, max)
}

function nonNegative(value) {
  const n = Number(value)
  return Number.isFinite(n) && n >= 0 ? n : null
}

function normalizeStatus(value) {
  const raw = typeof value === 'string' ? value.trim().toLowerCase() : ''
  return STATUSES.has(raw) ? raw : 'unknown'
}

function normalizeMusic(raw, now) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const title = text(raw.title)
  if (!title) return null
  return {
    title,
    artist: text(raw.artist, 120) || null,
    album: text(raw.album, 120) || null,
    status: normalizeStatus(raw.status),
    position: nonNegative(raw.position),
    duration: nonNegative(raw.duration),
    at: Number.isFinite(raw.at) ? raw.at : now(),
  }
}

function cloneMusic(music) {
  return music ? { ...music } : null
}

/**
 * @param {object} [options]
 * @param {() => number} [options.now] injected clock (tests use a fixed one)
 */
export function createMusicState({ now = Date.now } = {}) {
  let current = null
  let updatedAt = null
  let sets = 0
  let clears = 0
  let lastTitle = null

  /** Store one SMTC reading. An empty title clears the state. */
  function set(music) {
    sets += 1
    const next = normalizeMusic(music, now)
    if (!next) {
      current = null
      updatedAt = now()
      lastTitle = null
      return null
    }
    current = next
    updatedAt = next.at
    lastTitle = next.title
    return cloneMusic(current)
  }

  /** Current normalized reading, or null. */
  function get() {
    return cloneMusic(current)
  }

  function clear() {
    clears += 1
    current = null
    updatedAt = now()
    lastTitle = null
  }

  /** Diagnostics/state-route payload: the reading plus store counters. */
  function snapshot() {
    return {
      music: cloneMusic(current),
      updatedAt,
      sets,
      clears,
      lastTitle,
    }
  }

  return { set, get, clear, snapshot }
}
