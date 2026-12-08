/**
 * Voice mode — the three states the settings panel can put the character's
 * voice in, and the persistence around them.
 *
 * Pure by design: no React, no DOM. The panel passes `localStorage` in, the
 * tests pass a fake, and `resolveMode` is a plain function over a saved value.
 *
 * Modes:
 *  - `asset`       real recordings from the voice manifest (default)
 *  - `browser-tts` the browser's own speech synthesis, no audio files
 *  - `off`         silent, text bubble only
 *
 * `asset` without a manifest is not a working mode: `resolveMode` degrades it
 * to `off` when the caller says the asset list is unavailable, so a missing
 * Host route cannot leave the character silently "playing" nothing.
 */

export const VOICE_MODES = ['asset', 'browser-tts', 'off']
export const DEFAULT_VOICE_MODE = 'asset'
export const VOICE_STORAGE_KEY = 'live2d-fatfish.voice.v1'
export const VOICE_MODE_VERSION = 1

export const MODE_META = {
  asset: {
    id: 'asset',
    label: '内置语音',
    short: '音频',
    description: '播放真实录音（WAV），句级时间轴驱动口型',
  },
  'browser-tts': {
    id: 'browser-tts',
    label: '浏览器朗读',
    short: '浏览器 TTS',
    description: '用浏览器自带的语音合成朗读，不加载音频文件',
  },
  off: {
    id: 'off',
    label: '关闭',
    short: '静音',
    description: '不发声，只显示气泡文字',
  },
}

export function isVoiceMode(value) {
  return typeof value === 'string' && VOICE_MODES.includes(value)
}

/** Coerce anything to a known mode; unknown input falls back, never throws. */
export function normalizeMode(value, fallback = DEFAULT_VOICE_MODE) {
  if (isVoiceMode(value)) return value
  return isVoiceMode(fallback) ? fallback : DEFAULT_VOICE_MODE
}

/** Human-facing metadata for one mode (always valid). */
export function describeMode(mode) {
  return MODE_META[normalizeMode(mode)]
}

/** All three, in cycle order, for a settings panel to map over. */
export function describeModes() {
  return VOICE_MODES.map(id => MODE_META[id])
}

/**
 * Parse whatever localStorage held. Accepts the current JSON envelope, a plain
 * mode string from an older build, or a parsed object.
 */
function modeFromSaved(saved) {
  if (saved == null) return null
  if (typeof saved === 'string') {
    const trimmed = saved.trim()
    if (!trimmed) return null
    if (trimmed.startsWith('{')) {
      try {
        return modeFromSaved(JSON.parse(trimmed))
      } catch {
        return null
      }
    }
    return trimmed
  }
  if (typeof saved === 'object') {
    if (isVoiceMode(saved.mode)) return saved.mode
    if (isVoiceMode(saved.value)) return saved.value
  }
  return null
}

/**
 * Saved value -> effective mode.
 *
 * @param {unknown} saved raw localStorage string or parsed object
 * @param {{assetAvailable?: boolean}} [options]
 */
export function resolveMode(saved, { assetAvailable = true } = {}) {
  const mode = normalizeMode(modeFromSaved(saved), DEFAULT_VOICE_MODE)
  if (mode === 'asset' && assetAvailable === false) return 'off'
  return mode
}

/** Envelope written to localStorage. */
export function serializeVoiceMode(mode = DEFAULT_VOICE_MODE) {
  return JSON.stringify({ version: VOICE_MODE_VERSION, mode: normalizeMode(mode) })
}

/** Cycle asset -> browser-tts -> off -> asset. */
export function nextMode(mode = DEFAULT_VOICE_MODE) {
  const index = VOICE_MODES.indexOf(normalizeMode(mode))
  return VOICE_MODES[(index + 1) % VOICE_MODES.length]
}

/**
 * Read from a localStorage-like object. Never throws: private-mode browsers
 * throw on access, and a settings panel must still render.
 */
export function readVoiceMode(storage, options) {
  if (!storage || typeof storage.getItem !== 'function') return resolveMode(null, options)
  try {
    return resolveMode(storage.getItem(VOICE_STORAGE_KEY), options)
  } catch {
    return resolveMode(null, options)
  }
}

/** Persist a mode; returns the normalised mode even when storage rejects. */
export function writeVoiceMode(storage, mode) {
  const normalized = normalizeMode(mode)
  if (storage && typeof storage.setItem === 'function') {
    try {
      storage.setItem(VOICE_STORAGE_KEY, serializeVoiceMode(normalized))
    } catch {
      // quota / private mode: keep the in-memory mode, just do not persist
    }
  }
  return normalized
}
