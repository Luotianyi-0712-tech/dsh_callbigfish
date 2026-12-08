/**
 * Settings panel for the character's voice mode (M2-3).
 *
 * Plain React.createElement — no JSX, no CSS file — so the Lead can drop it
 * into the existing settings area. It owns three things:
 *
 *  - the mode radios (asset / browser-tts / off), persisted through
 *    `voice-mode.js` under `live2d-fatfish.voice.v1`;
 *  - the clip list, loaded from the Host route `?op=voice-manifest`;
 *  - a real play test: the button's click is the user gesture that lets the
 *    audio element start, and the returned level is the same 0..1 mouth signal
 *    the stage consumes.
 *
 * Failure paths are visible, not silent: a missing route, a 401/404, an
 * autoplay block or a decode error all land in `data-error` with a code the
 * Lead can map to a toast. `asset` without any clips degrades to `off`.
 *
 * React is pulled lazily, matching bubble.js, so this module stays importable
 * from a Node test (the pure helpers below are the ones under test).
 */

import { createVoicePlayer } from '../voice/player.js'
import {
  DEFAULT_VOICE_MODE,
  VOICE_MODES,
  describeModes,
  isVoiceMode,
  normalizeMode,
  readVoiceMode,
  writeVoiceMode,
} from './voice-mode.js'

export const VOICE_PANEL_TESTID = 'live2d-voice-panel'
export const DEFAULT_VOICE_ENDPOINT = '/api/live2d-fatfish'

/** ~20 updates/s is plenty for a meter and keeps React out of the 40 ms path. */
const LEVEL_RENDER_MS = 50

const COLOR = {
  bg: 'rgba(16, 23, 38, 0.82)',
  bgSoft: 'rgba(12, 18, 31, 0.72)',
  border: 'rgba(122, 152, 200, 0.22)',
  borderStrong: 'rgba(122, 152, 200, 0.38)',
  text: '#e8eefc',
  muted: '#93a6c4',
  faint: '#7d8fae',
  accent: '#4f8cff',
  accentSoft: 'rgba(79, 140, 255, 0.18)',
  warm: '#ffb347',
  teal: '#5eead4',
  danger: '#ff9a9a',
}

const styles = {
  root: {
    boxSizing: 'border-box',
    width: '100%',
    maxWidth: '100%',
    padding: 16,
    borderRadius: 14,
    border: `1px solid ${COLOR.border}`,
    background: COLOR.bg,
    backdropFilter: 'blur(14px)',
    WebkitBackdropFilter: 'blur(14px)',
    color: COLOR.text,
    font: '13px/1.5 system-ui, -apple-system, "Noto Sans CJK SC", "PingFang SC", sans-serif',
  },
  header: { display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', gap: 12 },
  title: { margin: 0, fontSize: 16, fontWeight: 600, letterSpacing: '0.01em' },
  subtitle: { color: COLOR.muted, fontSize: 12 },
  section: { marginTop: 14 },
  sectionLabel: { color: COLOR.muted, fontSize: 11, letterSpacing: '0.08em', textTransform: 'uppercase' },
  modes: { display: 'grid', gridTemplateColumns: 'repeat(3, 1fr)', gap: 8, marginTop: 8 },
  modeButton: {
    border: `1px solid ${COLOR.border}`,
    borderRadius: 10,
    background: COLOR.bgSoft,
    color: COLOR.text,
    padding: '8px 9px',
    textAlign: 'left',
    cursor: 'pointer',
    font: 'inherit',
    transition: 'background 120ms ease, border-color 120ms ease',
  },
  modeButtonActive: {
    border: `1px solid ${COLOR.accent}`,
    background: COLOR.accentSoft,
  },
  modeButtonDisabled: { opacity: 0.42, cursor: 'not-allowed' },
  modeLabel: { fontSize: 13, fontWeight: 600, display: 'block' },
  modeDesc: { fontSize: 11, color: COLOR.muted, display: 'block', marginTop: 3, lineHeight: 1.35 },
  clipList: {
    marginTop: 8,
    border: `1px solid ${COLOR.border}`,
    borderRadius: 10,
    overflow: 'auto',
    maxHeight: 236,
    background: COLOR.bgSoft,
  },
  clipRow: {
    display: 'flex',
    alignItems: 'baseline',
    gap: 8,
    width: '100%',
    border: 'none',
    borderBottom: `1px solid rgba(122, 152, 200, 0.12)`,
    background: 'transparent',
    color: COLOR.text,
    padding: '8px 10px',
    textAlign: 'left',
    cursor: 'pointer',
    font: 'inherit',
  },
  clipRowActive: { background: COLOR.accentSoft, boxShadow: `inset 3px 0 0 ${COLOR.accent}` },
  clipText: { flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
  clipMeta: { color: COLOR.faint, fontSize: 11, fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap' },
  actions: { display: 'flex', gap: 8, marginTop: 12, alignItems: 'center' },
  primary: {
    border: `1px solid ${COLOR.accent}`,
    background: 'linear-gradient(90deg, rgba(79,140,255,0.92), rgba(255,179,71,0.9))',
    color: '#0b1220',
    fontWeight: 650,
    borderRadius: 9,
    padding: '8px 14px',
    cursor: 'pointer',
    font: 'inherit',
  },
  secondary: {
    border: `1px solid ${COLOR.border}`,
    background: 'transparent',
    color: COLOR.text,
    borderRadius: 9,
    padding: '8px 12px',
    cursor: 'pointer',
    font: 'inherit',
  },
  disabled: { opacity: 0.42, cursor: 'not-allowed' },
  meter: { position: 'relative', marginTop: 12, height: 8, borderRadius: 999, background: '#1b2437' },
  meterFill: { height: '100%', width: '0%', background: 'linear-gradient(90deg, #4f8cff, #ffb347)', transition: 'width 60ms linear' },
  peakMark: { position: 'absolute', top: -1, bottom: -1, width: 2, background: '#ffd9a0', borderRadius: 1 },
  status: { marginTop: 8, color: COLOR.muted, fontSize: 12, display: 'flex', gap: 10, flexWrap: 'wrap', fontVariantNumeric: 'tabular-nums' },
  error: { marginTop: 8, color: COLOR.danger, fontSize: 12 },
  hint: { marginTop: 10, color: COLOR.faint, fontSize: 11, lineHeight: 1.45 },
}

function getReact() {
  if (typeof require !== 'function') return null
  try {
    return require('react')
  } catch {
    return null
  }
}

/* ------------------------------------------------------------------ */
/* pure helpers (no React)                                             */
/* ------------------------------------------------------------------ */

/** Clips array out of a `?op=voice-manifest` response. Never throws. */
export function clipsFromManifest(data) {
  const list = data && Array.isArray(data.clips) ? data.clips : []
  return list
    .filter(clip => clip && typeof clip.id === 'string' && clip.id)
    .map(clip => ({
      id: clip.id,
      emotion: typeof clip.emotion === 'string' ? clip.emotion : '',
      text: typeof clip.text === 'string' ? clip.text : '',
      durationMs: Number.isFinite(clip.durationMs) ? clip.durationMs : 0,
      atSec: Number.isFinite(clip.atSec) ? clip.atSec : 0,
      sentences: Array.isArray(clip.sentences) ? clip.sentences : [],
      voice: typeof clip.voice === 'string' ? clip.voice : '',
      // The Host route already builds the audio URL; prefer it over re-deriving
      // one, so a future route change does not break the panel.
      audioUrl: typeof clip.audioUrl === 'string' && clip.audioUrl ? clip.audioUrl : '',
    }))
}

/** Audio URL the Host route serves for one clip id. */
export function audioUrlFor(endpoint, id) {
  const base = typeof endpoint === 'string' && endpoint ? endpoint : DEFAULT_VOICE_ENDPOINT
  return `${base}?op=voice&id=${encodeURIComponent(String(id || ''))}`
}

export function formatDuration(ms) {
  const seconds = Math.max(0, Number(ms) || 0) / 1000
  return `${seconds.toFixed(2)}s`
}

/**
 * Map a thrown error / HTTP status into the small code vocabulary the panel
 * shows. Mirrors plugin/voice/player.js codes where they overlap.
 */
export function voiceErrorCode(error) {
  if (!error) return 'unknown'
  if (typeof error.code === 'string' && error.code) return error.code
  const status = Number(error.status)
  if (Number.isFinite(status) && status >= 400) return `http_${status}`
  const name = error.name
  if (name === 'NotAllowedError') return 'blocked'
  if (name === 'NotSupportedError') return 'unsupported'
  return 'network'
}

/* ------------------------------------------------------------------ */
/* component                                                           */
/* ------------------------------------------------------------------ */

export function VoicePanel(props = {}) {
  const React = getReact()
  if (!React) return null

  const {
    endpoint = DEFAULT_VOICE_ENDPOINT,
    storage = typeof window !== 'undefined' ? window.localStorage : null,
    mode: controlledMode = null,
    onModeChange = null,
    title = '声音',
    clips: presetClips = null,
    defaultClipId = null,
  } = props

  const initialMode = isVoiceMode(controlledMode) ? controlledMode : readVoiceMode(storage)
  const [mode, setMode] = React.useState(initialMode)
  const [clips, setClips] = React.useState(() => (presetClips ? clipsFromManifest({ clips: presetClips }) : null))
  const [selectedId, setSelectedId] = React.useState(() => defaultClipId || (presetClips && presetClips[0] && presetClips[0].id) || null)
  const [status, setStatus] = React.useState(() => {
    if (presetClips) return initialMode === 'off' ? 'off' : 'ready'
    return initialMode === 'off' ? 'loading' : 'loading'
  })
  const [level, setLevel] = React.useState(0)
  const [peak, setPeak] = React.useState(0)
  const [error, setError] = React.useState(null)
  const [source, setSource] = React.useState('')
  const playerRef = React.useRef(null)
  const mountedRef = React.useRef(true)
  const lastLevelAtRef = React.useRef(0)
  const modeRef = React.useRef(initialMode)
  modeRef.current = mode

  const resetPeak = React.useCallback(() => { setPeak(0) }, [])

  const stopPlayback = React.useCallback((reason = 'switch') => {
    const player = playerRef.current
    playerRef.current = null
    if (player) {
      try { player.stop(reason) } catch { /* ignore */ }
      try { player.dispose?.() } catch { /* ignore */ }
    }
    try {
      if (typeof window !== 'undefined' && window.speechSynthesis) window.speechSynthesis.cancel()
    } catch { /* ignore */ }
    setLevel(0)
    setPeak(0)
  }, [])

  // External "next mode" switches win without fighting the local state.
  React.useEffect(() => {
    if (isVoiceMode(controlledMode) && controlledMode !== mode) setMode(controlledMode)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [controlledMode])

  // Load the clip list once per endpoint.
  React.useEffect(() => {
    if (presetClips) return undefined
    let cancelled = false
    setStatus('loading')
    if (typeof fetch !== 'function') {
      setError({ code: 'unsupported', message: 'fetch unavailable' })
      setClips([])
      setStatus('error')
      return () => { cancelled = true }
    }
    fetch(`${endpoint}?op=voice-manifest`, { headers: { accept: 'application/json' }, cache: 'no-store' })
      .then(response => {
        if (!response || response.ok === false) {
          throw Object.assign(new Error(`voice manifest HTTP ${response && response.status}`), { status: response && response.status })
        }
        return response.json()
      })
      .then(data => {
        if (cancelled) return
        const list = clipsFromManifest(data)
        setClips(list)
        setSelectedId(current => current || (list[0] && list[0].id) || null)
        if (list.length === 0) {
          // asset with no clips is not a working mode
          setMode(current => {
            if (current !== 'asset') return current
            writeVoiceMode(storage, 'off')
            try { onModeChange?.('off') } catch { /* ignore */ }
            return 'off'
          })
          setError({ code: 'manifest_empty', message: '语音清单为空，已回退为关闭' })
          setStatus('error')
          return
        }
        setStatus(current => (current === 'error' ? current : (modeRef.current === 'off' ? 'off' : 'ready')))
      })
      .catch(cause => {
        if (cancelled) return
        const code = voiceErrorCode(cause)
        setError({ code, message: String((cause && cause.message) || cause) })
        setClips([])
        setMode(current => {
          if (current !== 'asset') return current
          writeVoiceMode(storage, 'off')
          try { onModeChange?.('off') } catch { /* ignore */ }
          return 'off'
        })
        setStatus('error')
      })
    return () => { cancelled = true }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [endpoint, presetClips])

  React.useEffect(() => () => {
    mountedRef.current = false
    stopPlayback('unmount')
  }, [stopPlayback])

  const changeMode = React.useCallback(next => {
    const normalized = normalizeMode(next)
    if (normalized === 'asset' && Array.isArray(clips) && clips.length === 0) {
      setError({ code: 'manifest_empty', message: '没有可用语音，无法切到内置语音' })
      return
    }
    stopPlayback('mode')
    setMode(normalized)
    writeVoiceMode(storage, normalized)
    try { onModeChange?.(normalized) } catch { /* ignore */ }
    setError(null)
    setStatus(normalized === 'off' ? 'off' : 'ready')
  }, [clips, storage, onModeChange, stopPlayback])

  const playTest = React.useCallback(async () => {
    const list = clips || []
    const clip = list.find(item => item.id === selectedId) || list[0]
    if (mode === 'off') return false
    if (!clip) {
      setError({ code: 'not_found', message: '没有可播放的语音' })
      setStatus('error')
      return false
    }
    stopPlayback('restart')
    setError(null)

    if (mode === 'browser-tts') {
      const synth = typeof window !== 'undefined' ? window.speechSynthesis : null
      const Utterance = typeof window !== 'undefined' ? window.SpeechSynthesisUtterance : null
      if (!synth || typeof Utterance !== 'function') {
        setError({ code: 'unsupported', message: '此浏览器不支持语音合成' })
        setStatus('error')
        return false
      }
      const utterance = new Utterance(clip.text)
      utterance.lang = 'zh-CN'
      utterance.rate = 1
      utterance.onend = () => { if (mountedRef.current) { setStatus('ready'); setSource('') } }
      utterance.onerror = event => {
        if (!mountedRef.current) return
        setError({ code: `tts_${(event && event.error) || 'error'}`, message: '浏览器语音合成失败' })
        setStatus('error')
      }
      try {
        synth.cancel()
        synth.speak(utterance)
      } catch (cause) {
        setError({ code: voiceErrorCode(cause), message: String((cause && cause.message) || cause) })
        setStatus('error')
        return false
      }
      setSource('browser-tts')
      setStatus('tts-speaking')
      return true
    }

    const player = createVoicePlayer({
      audioUrl: clip.audioUrl || audioUrlFor(endpoint, clip.id),
      text: clip.text,
      sentences: clip.sentences,
      onLevel: value => {
        if (!mountedRef.current) return
        const now = Date.now()
        if (value > 0 && now - lastLevelAtRef.current < LEVEL_RENDER_MS) return
        lastLevelAtRef.current = now
        setLevel(value)
        setPeak(current => (value > current ? value : current))
      },
      onDone: () => {
        if (!mountedRef.current) return
        setLevel(0)
        setStatus('ready')
      },
      onError: cause => {
        if (!mountedRef.current) return
        setError({ code: cause.code, message: cause.message })
        setLevel(0)
        setStatus('error')
      },
    })
    playerRef.current = player
    setSource('asset')
    resetPeak()
    setStatus('playing')
    const started = await player.play()
    if (!started) {
      if (playerRef.current === player) playerRef.current = null
      try { player.dispose?.() } catch { /* ignore */ }
      if (mountedRef.current) setStatus('error')
    }
    return started
  }, [clips, selectedId, mode, endpoint, stopPlayback, resetPeak])

  const modeList = describeModes()
  const assetsBlocked = Array.isArray(clips) && clips.length === 0
  const clip = (clips || []).find(item => item.id === selectedId) || (clips || [])[0] || null
  const canPlay = mode !== 'off' && Boolean(clip)
  const playLabel = mode === 'browser-tts' ? '朗读测试' : '播放测试'
  const busy = status === 'playing' || status === 'tts-speaking'

  const modeButtons = modeList.map(meta => {
    const active = mode === meta.id
    const disabled = meta.id === 'asset' && assetsBlocked
    return React.createElement('button', {
      key: meta.id,
      type: 'button',
      role: 'radio',
      'aria-checked': active,
      'data-mode-option': meta.id,
      'data-active': active ? 'true' : 'false',
      disabled,
      onClick: () => changeMode(meta.id),
      style: {
        ...styles.modeButton,
        ...(active ? styles.modeButtonActive : null),
        ...(disabled ? styles.modeButtonDisabled : null),
      },
    },
    React.createElement('span', { style: styles.modeLabel }, meta.label),
    React.createElement('span', { style: styles.modeDesc }, meta.short))
  })

  const clipRows = (clips || []).map(item => {
    const active = clip && item.id === clip.id
    return React.createElement('button', {
      key: item.id,
      type: 'button',
      'data-clip-id': item.id,
      'data-active': active ? 'true' : 'false',
      onClick: () => {
        stopPlayback('select')
        setSelectedId(item.id)
        if (status === 'error') setStatus('ready')
      },
      style: { ...styles.clipRow, ...(active ? styles.clipRowActive : null) },
    },
    React.createElement('span', { style: styles.clipText }, item.text || item.id),
    React.createElement('span', { style: styles.clipMeta }, formatDuration(item.durationMs)))
  })

  const statusText = (() => {
    if (status === 'loading') return '正在读取语音清单…'
    if (status === 'error') return `状态：${error ? error.code : 'error'}`
    if (status === 'off') return '状态：已关闭'
    if (status === 'playing') return `状态：播放中 · level ${level.toFixed(2)} · peak ${peak.toFixed(2)} · ${formatDuration(clip ? clip.durationMs : 0)}`
    if (status === 'tts-speaking') return '状态：浏览器朗读中'
    return `状态：就绪 · ${(clips || []).length} 条语音`
  })()

  return React.createElement('section', {
    'data-testid': VOICE_PANEL_TESTID,
    'data-mode': mode,
    'data-status': status,
    'data-clip': clip ? clip.id : '',
    'data-level': level.toFixed(3),
    'data-peak': peak.toFixed(3),
    'data-error': error ? error.code : '',
    'data-source': source,
    className: 'live2d-voice-panel',
    style: styles.root,
    role: 'group',
    'aria-label': '声音设置',
  },
  React.createElement('div', { style: styles.header },
    React.createElement('h2', { style: styles.title }, title),
    React.createElement('span', { style: styles.subtitle }, 'Live2D 语音模式'),
  ),
  React.createElement('div', { style: styles.section },
    React.createElement('div', { style: styles.sectionLabel, id: 'live2d-voice-mode-label' }, '发声方式'),
    React.createElement('div', {
      style: styles.modes,
      role: 'radiogroup',
      'aria-labelledby': 'live2d-voice-mode-label',
    }, modeButtons),
  ),
  React.createElement('div', { style: styles.section },
    React.createElement('div', { style: styles.sectionLabel }, '语音清单'),
    clips === null
      ? React.createElement('div', { style: styles.hint }, '加载中…')
      : clips.length === 0
        ? React.createElement('div', { style: styles.hint }, '没有可用语音（Host 路由未配置或清单缺失）')
        : React.createElement('div', { style: styles.clipList, role: 'listbox', 'aria-label': '语音清单' }, clipRows),
  ),
  React.createElement('div', { style: styles.actions },
    React.createElement('button', {
      type: 'button',
      'data-testid': 'live2d-voice-play-test',
      disabled: !canPlay,
      onClick: () => { playTest() },
      style: { ...styles.primary, ...(canPlay ? null : styles.disabled) },
    }, playLabel),
    React.createElement('button', {
      type: 'button',
      'data-testid': 'live2d-voice-stop-test',
      disabled: !busy,
      onClick: () => { stopPlayback('user'); setStatus(mode === 'off' ? 'off' : 'ready'); setSource('') },
      style: { ...styles.secondary, ...(busy ? null : styles.disabled) },
    }, '停止'),
  ),
  React.createElement('div', { style: styles.meter },
    React.createElement('div', { style: { ...styles.meterFill, width: `${Math.round(level * 100)}%` } }),
    React.createElement('div', {
      'data-testid': 'live2d-voice-peak',
      style: { ...styles.peakMark, left: `${Math.round(peak * 100)}%` },
    }),
  ),
  React.createElement('div', { 'data-testid': 'live2d-voice-status', style: styles.status }, statusText),
  error
    ? React.createElement('div', {
      'data-testid': 'live2d-voice-error',
      'data-code': error.code,
      style: styles.error,
    }, `错误：${error.code}${error.message ? ` · ${error.message}` : ''}`)
    : null,
  React.createElement('div', { style: styles.hint },
    '提示：浏览器要求首次播放由用户手势触发；若返回 blocked，请再点一次播放测试。'),
  )
}

export default VoicePanel
