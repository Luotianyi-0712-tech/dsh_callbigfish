/**
 * N4 · DSH Web client half — transparent Live2D companion stage.
 *
 * The stage is intentionally thin: renderer, stage gestures, live text, speech
 * timing, and the bubble each live in their own module. This file only wires
 * DSH session state into those pieces and owns the DOM shell.
 *
 * P2 (`src/client.js` is the Web overlay): the overlay also polls the host's
 * `op=companion-state` endpoint once a second and shows a companion speech when
 * the main conversation is idle (main live text always wins). The retired
 * screen runtime is no longer instantiated here.
 *
 * React resolves lazily (same pattern as `bubble.js`): the Node test imports
 * the pure companion helpers below without a DOM. The desktop-stage IIFE banner
 * still provides the real `require('react')`, and the free `exports.*` block at
 * the bottom is what the desktop page reads from the bundle.
 */
const REACT_STUB = { createElement: () => null, Component: class Component {}, Fragment: 'Fragment' }
const React = (typeof require === 'function' ? require('react') : null) || REACT_STUB

import { createRenderer, regionAt } from './renderer.js'
import {
  useStageTransform, useGaze, useBubbleAnchor, useTapInteraction,
  useHeadStroke, useHoverZone, interactionCallsFor, interactionLineFor, pickNamedContent,
  strokeTierFor, stageLayout, createDragGate,
} from './stage.js'
import { perfFromConfig } from './perf.js'
import { useSessionLiveText, toolEventsOf } from './live-text.js'
import { SpeechPlayer, planFromRules } from './speech.js'
import { SpeechBubble } from './bubble.js'
import { MemoryPanel, CompanionPanel } from './panels.js'
import { VoicePanel } from './voice-panel.js'
import { readVoiceMode, writeVoiceMode } from './voice-mode.js'
import { createDesktopPresencePoll, shouldHideWebSurface } from './desktop-presence.js'
import { createSessionAutoBind, createSessionStatusPoll } from './session-status.js'
import { DesktopCallPanel, registerCompanionSlots } from './companion-ui.js'
import { createVoicePlayer } from '../voice/player.js'
import { createExpressionStore } from './motion/v3/index.js'
import { createBehavior } from './motion/v3/behavior.js'
import { createInteraction } from './motion/v3/interaction.js'
import { createContent } from './motion/v3/content.js'
// S6b: the tool-event bridge and the speaking director. Both are pure modules;
// these two refs are the only schedulers for tool reactions and speech rhythm
// (the old v2 director is gone — there is no second idle/说话 clock).
import { createEventBridge, createTurnEndGate, noticeLineFor } from './motion/v3/events.js'
import { createSpeakingDirector } from './motion/v3/speaking-director.js'
// S8: motion tempo + the caller-owned reduced-motion switch (`fatfish.reducedMotion`).
import { readReducedMotion } from './motion/v3/tempo.js'

const inject = ['slots', 'sessions']

/**
 * Short lines for the S5 zones. The interaction state machine sends its own
 * touch.txt line when one exists; these cover zones that have no recipe mood
 * (hand/shoe/legs) and act as the fallback when the content file is empty.
 */
const TAP_LINES = {
  head: '摸头？！哼…就、就这一次哦。',
  faceLeft: '呀！别戳脸啦，会红的。',
  faceRight: '呀！别戳脸啦，会红的。',
  handLeft: '击掌！啪——今天也要一起加油鸭。',
  handRight: '击掌！啪——今天也要一起加油鸭。',
  body: '嘿嘿，抱到了，软乎乎吧？',
  skirt: '裙、裙子不行！…哼。',
  legLeft: '腿…腿不能随便碰啦。',
  legRight: '腿…腿不能随便碰啦。',
  shoe: '鞋、鞋子要掉啦——',
  tail: '尾巴才不是随便摸的…咕噜。',
}

/** Bubble lines for the S5b strokes/gestures that carry no content row. */
const DRAG_LINES = {
  drag: '呜哇——别晃啦，头都晕了…',
  stroke: '……嗯。',
}

/* ------------------------------------------------------------------ */
/* session + live-text stores                                          */
/* ------------------------------------------------------------------ */

function createStore(initial) {
  const store = {
    value: initial,
    listeners: new Set(),
    set(next) {
      store.value = next
      for (const fn of store.listeners) fn()
    },
    subscribe(fn) {
      store.listeners.add(fn)
      return () => store.listeners.delete(fn)
    },
    get() {
      return store.value
    },
  }
  return store
}

const activeSession = createStore(null)
const liveText = createStore({ sessionId: null, text: '', done: false, seq: 0, supported: false })
// R10 P2: one 1 Hz session/call poll shared by every badge/HUD/panel surface.
const sessionStatus = createSessionStatusPoll()
// §companion2.0: the plugin context, captured so the companion can pin the
// bound session through `uiWorkspace.pinSession` (best-effort, never blocking).
let companionClientCtx = null
// B3: the pin target is HER Session (`op=companion-state.sessionId`), not the
// bound chat. The old "pin the bound chat on bind" behaviour is opt-in now.
let pinBoundSessionEnabled = false
let pinCompanionSessionEnabled = true
function pinCompanionSession(sessionId) {
  try {
    const workspace = typeof companionClientCtx?.get === 'function'
      ? companionClientCtx.get('uiWorkspace')
      : null
    const result = workspace?.pinSession?.(sessionId)
    if (result && typeof result.catch === 'function') result.catch(() => {})
    return true
  } catch {
    /* 置顶是锦上添花：失败静默，不阻塞 UI */
    return false
  }
}

/**
 * Which Session id the Web client should pin once per page load.
 * `op=companion-state` is the source of truth: its top-level `sessionId` is her
 * home Session (`live2d-companion-…`), while `op=session-status.session` is the
 * chat she is currently reading. Returns null until the host reports ready.
 */
export function shouldPinCompanionSession(state) {
  if (!state || typeof state !== 'object') return null
  if (state.status !== 'ready' && state.status !== 'ok') return null
  return typeof state.sessionId === 'string' && state.sessionId.trim() ? state.sessionId.trim() : null
}
// §companion2.0: bind the *current* chat only while the host reports
// `bound !== true`; a pinned companion session never follows a session switch.
const sessionAutoBind = createSessionAutoBind({
  bind: async (sessionId, title, selection) => {
    // 有模型选择时一并带上（下一轮生效）；没有就保持两参数的调用形状。
    const result = selection && typeof selection === 'object'
      ? await sessionStatus.bindSession(sessionId, title, selection)
      : await sessionStatus.bindSession(sessionId, title)
    // B3: default off — pinning the owner's chat is the pre-0.6.9 behaviour.
    if (result?.ok && pinBoundSessionEnabled) pinCompanionSession(sessionId)
    return result
  },
})
const toolActivity = createStore({ sessionId: null, seq: 0, type: null, name: '', at: 0 })

/* ------------------------------------------------------------------ */
/* P2 companion overlay (§12/AC9)                                      */
/* ------------------------------------------------------------------ */

export const COMPANION_POLL_INTERVAL_MS = 1000
/** A companion line is only shown when it is this fresh (§AC9). */
export const COMPANION_SPEECH_WINDOW_MS = 20_000
export const COMPANION_STATE_URL = '/api/live2d-fatfish?op=companion-state'

/**
 * May the Web overlay show this companion speech right now?
 *
 * Priority (AC9): the main conversation's live text wins. When it is idle (no
 * streaming text) a companion line is shown only if it arrived within the
 * freshness window — a page opened later never blurts out an old line.
 */
export function companionSpeechDecision({
  live = null,
  speech = null,
  now = Date.now(),
  windowMs = COMPANION_SPEECH_WINDOW_MS,
} = {}) {
  if (!speech || typeof speech.text !== 'string' || speech.text.trim().length === 0) {
    return { ok: false, reason: 'no-speech' }
  }
  if (!Number.isFinite(speech.at)) return { ok: false, reason: 'no-at' }
  if (now - speech.at > windowMs) return { ok: false, reason: 'stale' }
  // The main turn owns the stage from `turn/start` (thinking, empty text) to
  // `turn/end`; the settled text it leaves behind does not count as busy.
  if (live && live.done === false) return { ok: false, reason: 'main-busy' }
  return { ok: true, reason: 'ok' }
}

/** The synthetic live-text record a companion speech is played through. */
export function companionLiveOf(speech) {
  const id = typeof speech?.id === 'string' ? speech.id : ''
  return {
    sessionId: 'live2d-companion',
    text: typeof speech?.text === 'string' ? speech.text : '',
    done: true,
    seq: Number.isFinite(speech?.seq) ? speech.seq : 0,
    lastType: 'turn/end',
    companion: true,
    source: typeof speech?.source === 'string' ? speech.source : 'companion',
    id,
    at: Number.isFinite(speech?.at) ? speech.at : Date.now(),
  }
}

/* ------------------------------------------------------------------ */
/* R10 M1 §6 · bubble hold + companion speaking posture (H8)            */
/* ------------------------------------------------------------------ */

/** A spoken bubble must stay on screen at least this long (§6). */
export const BUBBLE_MIN_VISIBLE_MS = 4000

/**
 * Is this live-text record a companion/test line?
 *
 * The desktop host sets `companion` from the SSE frame, and `source` carries
 * `'test'` for the owner's `companion-say` probe; the Web overlay flags
 * `companion` on its synthetic record. A settled companion line must keep the
 * speaking posture even though `done` is already true (H8).
 */
export function isCompanionLine(live) {
  if (!live || typeof live !== 'object') return false
  if (live.companion === true) return true
  return live.source === 'test' || live.source === 'companion'
}

/**
 * How long the bubble still has to remain visible to satisfy the 4 s floor.
 * `0` means it may hide now.
 */
export function bubbleHoldRemaining({
  shownAt = 0,
  now = 0,
  minMs = BUBBLE_MIN_VISIBLE_MS,
} = {}) {
  if (!Number.isFinite(shownAt) || shownAt <= 0) return 0
  if (!Number.isFinite(now) || now <= 0) return 0
  const floor = Number.isFinite(minMs) && minMs > 0 ? minMs : BUBBLE_MIN_VISIBLE_MS
  return Math.max(0, floor - Math.max(0, now - shownAt))
}

/**
 * 1 s poll of `op=companion-state&since=<seq>`.
 *
 * A tiny external store for `useSyncExternalStore`. The server hands each
 * companion speech out exactly once per `seq`; the client keeps its own
 * `seen` set as a second guard against a replayed frame. `check()` is public so
 * tests drive the clock instead of sleeping.
 */
export function createCompanionPoll({
  url = COMPANION_STATE_URL,
  intervalMs = COMPANION_POLL_INTERVAL_MS,
  fetchImpl = null,
  now = () => Date.now(),
} = {}) {
  const fetcher = fetchImpl || (typeof fetch === 'function' ? fetch.bind(globalThis) : null)
  const listeners = new Set()
  const seen = new Set()
  let state = {
    seq: 0, speech: null, cue: null, status: 'unknown',
    // B3: her own Session id/title from `op=companion-state` (NOT the bound
    // chat); the pin effect and the settings page point at this Session.
    sessionId: null, title: '',
    lastError: null, at: 0,
  }
  let timer = 0
  let inflight = false
  let stopped = false
  let polls = 0

  function notify() {
    for (const fn of [...listeners]) {
      try { fn() } catch { /* a listener must never break the poller */ }
    }
  }

  function publish(next) {
    state = next
    notify()
  }

  function remember(key) {
    if (!key) return
    seen.add(key)
    if (seen.size > 64) seen.delete(seen.values().next().value)
  }

  async function check() {
    if (!fetcher || stopped || inflight) return false
    inflight = true
    polls += 1
    try {
      const response = await fetcher(`${url}&since=${state.seq}`, {
        cache: 'no-store',
        credentials: 'same-origin',
      })
      if (!response || !response.ok) {
        if (state.lastError !== `HTTP ${response?.status ?? '?'}`) {
          publish({ ...state, lastError: `HTTP ${response?.status ?? '?'}`, at: now() })
        }
        return false
      }
      const body = await response.json()
      const seq = Number.isFinite(body?.seq) ? body.seq : state.seq
      const incoming = body?.speech
      const key = incoming && (incoming.id || `${seq}`)
      let speech = state.speech
      if (incoming && typeof incoming.text === 'string' && incoming.text.trim().length > 0 && !seen.has(key)) {
        remember(key)
        speech = { ...incoming, seq: Number.isFinite(incoming.seq) ? incoming.seq : seq, receivedAt: now() }
      } else if (seq > state.seq) {
        // A newer companion event with no speech (usually a cue): the old line
        // is done; a stale speech must not be replayed later.
        speech = state.speech
      }
      const cue = body?.cue && typeof body.cue === 'object' ? body.cue : state.cue
      const status = typeof body?.status === 'string' ? body.status : state.status
      const sessionId = typeof body?.sessionId === 'string' && body.sessionId ? body.sessionId : state.sessionId
      const title = typeof body?.title === 'string' ? body.title : state.title
      // Nothing new (same seq, same line, same cue/status/session): no re-render.
      if (
        seq === state.seq && speech === state.speech && cue === state.cue
        && status === state.status && sessionId === state.sessionId && title === state.title
      ) {
        return false
      }
      publish({ seq, speech, cue, status, sessionId, title, lastError: null, at: now() })
      return true
    } catch (error) {
      const message = String(error?.message || error)
      if (state.lastError !== message) publish({ ...state, lastError: message, at: now() })
      return false
    } finally {
      inflight = false
    }
  }

  function start() {
    if (timer) return false
    // An explicit start re-arms a poll that `stop()` paused (React can remount
    // the overlay); `check()` alone never revives a stopped poll.
    stopped = false
    void check()
    timer = setInterval(() => { void check() }, intervalMs)
    return true
  }

  function stop() {
    stopped = true
    if (timer) clearInterval(timer)
    timer = 0
  }

  return {
    url,
    intervalMs,
    get current() { return state },
    get running() { return Boolean(timer) },
    get polls() { return polls },
    get lastError() { return state.lastError },
    subscribe(fn) {
      if (typeof fn !== 'function') return () => {}
      listeners.add(fn)
      return () => listeners.delete(fn)
    },
    getSnapshot() { return state },
    check,
    start,
    stop,
    snapshot() {
      return { ...state, running: Boolean(timer), polls }
    },
  }
}

/**
 * Handover decision for the Web overlay (AC9): a connected desktop pet owns the
 * stage, and until the first desktop probe resolves the overlay stays hidden so
 * two fish never flash on screen.
 */
export function shouldRenderWebOverlay({ desktopConnected = false, desktopKnown = true } = {}) {
  return !desktopConnected && desktopKnown
}

function SessionBridge({ sessionId, sessions }) {
  const live = useSessionLiveText(sessions, sessionId)
  // R10 P2: read the session-list snapshot (title + modelSelection projection)
  // so auto-bind can carry them to the host even when discovery is off.
  const listApi = React.useMemo(() => {
    const store = sessions && sessions.list
      && typeof sessions.list.subscribe === 'function'
      && typeof sessions.list.getSnapshot === 'function'
      ? sessions.list
      : null
    return store
      ? { subscribe: callback => store.subscribe(callback), getSnapshot: () => store.getSnapshot() }
      : { subscribe: () => () => {}, getSnapshot: () => null }
  }, [sessions])
  const listSnapshot = React.useSyncExternalStore(listApi.subscribe, listApi.getSnapshot, listApi.getSnapshot)
  const bridge = (() => {
    const empty = { title: '', selection: null }
    try {
      if (!sessionId || !listSnapshot) return empty
      const row = listSnapshot.byId ? listSnapshot.byId[sessionId] : null
      const title = row && typeof row.title === 'string' ? row.title : ''
      const values = listSnapshot.projectionsBySession?.[sessionId]?.values
        || row?.projectionValues
        || {}
      const projected = values.modelSelection
      const chosen = projected?.next || projected?.lastUsed || null
      const selection = chosen && typeof chosen.provider === 'string' && typeof chosen.model === 'string'
        ? {
          provider: chosen.provider,
          model: chosen.model,
          ...(typeof chosen.reasoningEffort === 'string' ? { reasoningEffort: chosen.reasoningEffort } : {}),
        }
        : null
      return { title, selection }
    } catch {
      return empty
    }
  })()
  const bridgeSelectionKey = bridge.selection
    ? `${bridge.selection.provider}:${bridge.selection.model}:${bridge.selection.reasoningEffort || ''}`
    : ''
  // §companion2.0: 只在宿主确认「还没绑定」时才跟随当前会话；已固定的陪伴会话
  // 不再跟着切会话换人。宿主没答（unknown/error）时什么都不做。
  const companionBound = React.useSyncExternalStore(
    sessionStatus.subscribe,
    () => sessionStatus.getSnapshot().bound,
    () => null,
  )
  const companionKnown = React.useSyncExternalStore(
    sessionStatus.subscribe,
    () => sessionStatus.getSnapshot().status,
    () => 'unknown',
  )
  // R10 P2 (§lead): auto-bind the chat the owner is looking at. Debounced so a
  // quick session switch only binds once; the host persists bind.json.
  React.useEffect(() => {
    if (!sessionId) return undefined
    if (companionKnown !== 'ok' || companionBound === true) return undefined
    sessionAutoBind.schedule(sessionId, bridge.title, bridge.selection)
    return undefined
  }, [sessions, sessionId, bridge.title, bridgeSelectionKey, companionKnown, companionBound])
  // Tool call/result → a tiny store Stage can read without needing `sessions`.
  React.useEffect(() => {
    let source = null
    try { source = sessions?.binding?.(sessionId)?.eventSource } catch {}
    if (!source?.getSnapshot || !source?.subscribe) return undefined
    let primed = false
    const seen = new Set()
    const scan = () => {
      let entries = []
      try { entries = source.getSnapshot()?.entries || [] } catch { return }
      const events = toolEventsOf(entries)
      if (!primed) { for (const ev of events) seen.add(`${ev.type}:${ev.time}:${ev.name}`); primed = true; return }
      for (const ev of events) {
        const key = `${ev.type}:${ev.time}:${ev.name}`
        if (seen.has(key)) continue
        seen.add(key)
        toolActivity.set({ sessionId, seq: toolActivity.value.seq + 1, type: ev.type, name: ev.name, at: ev.time })
      }
    }
    scan()
    const off = source.subscribe(scan)
    return () => { try { off() } catch {} }
  }, [sessions, sessionId])

  React.useEffect(() => {
    activeSession.set(sessionId || null)
    return () => activeSession.set(null)
  }, [sessionId])

  React.useEffect(() => {
    liveText.set({
      sessionId: sessionId || null,
      text: live.text || '',
      done: !!live.done,
      seq: live.seq || 0,
      supported: live.supported !== false,
    })
  }, [sessionId, live.text, live.done, live.seq, live.supported])

  React.useEffect(() => () => liveText.set({ sessionId: null, text: '', done: false, seq: 0, supported: false }), [])
  return null
}


class StageBoundary extends React.Component {
  constructor(props) {
    super(props)
    this.state = { error: null }
  }
  static getDerivedStateFromError(error) {
    return { error }
  }
  componentDidCatch(error, info) {
    // Surface the real stack in the browser console instead of the slot's opaque
    // "entry crashed" message.
    console.error('[live2d-fatfish] stage crashed:', error?.stack || error, info?.componentStack || '')
  }
  render() {
    if (this.state.error) {
      return React.createElement('div', {
        role: 'alert',
        style: { position: 'fixed', right: 16, bottom: 16, zIndex: 70, maxWidth: 420, padding: '8px 10px', borderRadius: 10, background: '#2a0f12ee', color: '#ffb4ad', font: '11px/1.4 monospace', whiteSpace: 'pre-wrap' },
      }, 'N4 stage error: ' + String(this.state.error?.message || this.state.error))
    }
    return this.props.children
  }
}

/* ------------------------------------------------------------------ */
/* text helpers                                                        */
/* ------------------------------------------------------------------ */

function bubbleText(raw) {
  return String(raw || '')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/[*_~#>]+/g, '')
    .replace(/\s+\n/g, '\n')
    .trim()
}

/* ------------------------------------------------------------------ */
/* stage                                                               */
/* ------------------------------------------------------------------ */

// `stageLayout()` in stage.js owns the host box constants (480x720 Web box,
// `fill` desktop box) so they are unit-tested without React.

function Toolbar({ stage, hidden, setHidden, controls, panel, setPanel, idleEnabled, onToggleIdle, onVoiceDemo, onEnter, onLeave }) {
  const button = (label, title, onClick) => React.createElement('button', {
    key: label,
    type: 'button',
    title,
    'aria-label': title,
    onClick,
    style: {
      width: 28, height: 28, borderRadius: 9, border: '1px solid #ffffff33',
      background: '#101a2bcc', color: '#dcecff', cursor: 'pointer', fontSize: 14,
      lineHeight: '26px', padding: 0,
    },
  }, label)

  if (hidden) {
    return React.createElement('button', {
      type: 'button',
      'data-testid': 'live2d-restore',
      title: '显示大肥鱼',
      onClick: () => setHidden(false),
      style: {
        position: 'fixed', right: 16, bottom: 16, zIndex: 3, width: 40, height: 40,
        borderRadius: 99, border: '1px solid #ffffff33', background: '#101a2bcc',
        color: '#dcecff', cursor: 'pointer', fontSize: 20, pointerEvents: 'auto',
      },
    }, '🐋')
  }

  return React.createElement('div', {
    'data-testid': 'live2d-toolbar',
    onPointerEnter: onEnter,
    onPointerLeave: onLeave,
    style: {
      position: 'fixed', right: 18, bottom: 84, zIndex: 3, display: 'flex',
      flexDirection: 'column', gap: 5, padding: 5, borderRadius: 12,
      background: '#0b1626b8', border: '1px solid #ffffff22', opacity: controls ? 1 : 0,
      pointerEvents: controls ? 'auto' : 'none', transition: 'opacity 140ms ease',
      backdropFilter: 'blur(6px)',
    },
  },
    button('＋', '放大', stage.zoomIn),
    button('－', '缩小', stage.zoomOut),
    button('⟲', '复位', stage.reset),
    button('调', '调整模式', () => stage.setAdjusting(!stage.adjusting)),
    button('🧠', '记忆与心情', () => setPanel(panel === 'memory' ? null : 'memory')),
    button('🎬', '陪伴面板', () => setPanel(panel === 'companion' ? null : 'companion')),
    button('🔊', '声音设置', () => setPanel(panel === 'voice' ? null : 'voice')),
    button('🎧', '真实语音口型演示（音频时钟 + RMS）', onVoiceDemo),
    button(idleEnabled ? '💤' : '🔇', idleEnabled ? '关闭主动冒话' : '开启主动冒话', onToggleIdle),
    button('隐', '隐藏', () => setHidden(true)),
  )
}

/**
 * The stage. Web (DSH overlay) uses every default; the desktop page (B2) passes
 * `fill desktop fpsCap={n} onWindowDrag`.
 *
 *   fill          host becomes `position:fixed; inset:0; 100%x100%` (window = canvas)
 *   desktop       no toolbar/panels/grip, no internal pan/zoom/persistence; the
 *                 shell moves the window and the desktop page owns `fit_window`
 *   fpsCap        >0 caps the renderer half of the rAF loop (speech clock stays)
 *   onWindowDrag  left-button drag from the character -> OS window drag
 */
function Stage({
  useSessions,
  source = null,
  fill = false,
  desktop = false,
  fpsCap = 0,
  onWindowDrag = null,
  panelOpen = false,
  onPanelClose = null,
  // R10 M6: the offline stage passes bundled asset URLs (else the host routes).
  modelUrl = null,
  coreUrl = null,
  offline = false,
}) {
  const activeId = React.useSyncExternalStore(activeSession.subscribe, activeSession.get, () => null)
  const dshLive = React.useSyncExternalStore(liveText.subscribe, liveText.get, () => liveText.value)
  // W2 (`source` contract in TASK-IMPL.md): a non-DSH host may hand the stage
  // its own projection/live-text readers instead of the DSH session stores.
  // Without `source` — the whole DSH Web path — both reads are unchanged.
  const baseLive = source && typeof source.live === 'function' ? source.live() : dshLive
  // P2: the Web overlay polls the host companion state (desktop uses its SSE
  // `source` and never polls). A companion line is played through the same
  // live-text → player pipeline, but only while the main conversation is idle.
  const companionPollRef = React.useRef(null)
  if (!companionPollRef.current) {
    companionPollRef.current = createCompanionPoll({
      fetchImpl: typeof fetch === 'function' ? fetch.bind(globalThis) : null,
    })
  }
  const companionPoll = companionPollRef.current
  const companionState = React.useSyncExternalStore(
    companionPoll.subscribe,
    companionPoll.getSnapshot,
    companionPoll.getSnapshot,
  )
  const [companionLive, setCompanionLive] = React.useState(null)
  const companionLiveRef = React.useRef(null)
  companionLiveRef.current = companionLive
  // Idle behaviour must unblock when the companion line has had time to play;
  // keeping the text for display must not count as "busy" forever.
  const companionBusyUntilRef = React.useRef(0)
  // Main busy = an open turn (`done === false`), even before any text arrives
  // (thinking). After settle `done` is true even though `text` is retained, so
  // the retained reply never blocks or clears a companion line.
  const mainBusy = Boolean(baseLive && baseLive.done === false)
  const live = companionLive && !mainBusy ? companionLive : baseLive
  // §6 (H8): a companion/test line is already settled when it arrives; the
  // speaking posture is decided by the bubble, not by `done`.
  const companionLine = isCompanionLine(live)
  // The rAF tick reads this ref to hold the after-reply neutral while a
  // companion/test bubble is still on screen (the tick is created once).
  const companionLineRef = React.useRef(false)
  companionLineRef.current = companionLine
  const tool = React.useSyncExternalStore(toolActivity.subscribe, toolActivity.get, () => toolActivity.value)
  // Never guess the first listed session: without an active Session binding the
  // stage stays neutral instead of showing another session's cue.
  const dshProjection = useSessions(state => {
    const id = activeId
    return id ? state.projectionsBySession?.[id]?.values?.['live2d.performance'] : null
  })
  const projection = source && typeof source.projection === 'function'
    ? source.projection(activeId)
    : dshProjection
  const sessionId = activeId

  const hostRef = React.useRef(null)
  const rendererRef = React.useRef(null)
  const playerRef = React.useRef(null)
  const rafRef = React.useRef(0)
  const lastFrameRef = React.useRef(0)
  const engineErrorRef = React.useRef(false)
  const hideTimerRef = React.useRef(0)
  const neutralTimerRef = React.useRef(0)
  // §6: the display clock for the 4 s minimum (state alone cannot answer
  // "how long has this bubble been on screen" inside an effect).
  const bubbleShownAtRef = React.useRef(0)
  const bubbleVisibleRef = React.useRef(false)
  // B1: the desktop drag gate turns a 4–6 px window drag into "not a tap".
  // P1: the old `frameGate` is gone — the PIXI ticker is the only clock.
  const dragGateRef = React.useRef(null)
  if (!dragGateRef.current) dragGateRef.current = createDragGate()
  const pausedRef = React.useRef(false)

  const [status, setStatus] = React.useState('loading')
  const [shellPaused, setShellPaused] = React.useState(false)
  const [error, setError] = React.useState('')
  const [speech, setSpeech] = React.useState(null)
  const [bubbleVisible, setBubbleVisible] = React.useState(false)
  const [hidden, setHidden] = React.useState(false)
  const [controls, setControls] = React.useState(false)
  const [manualCue, setManualCue] = React.useState(null)
  const [autoCue, setAutoCue] = React.useState(null)
  const [autoCueCount, setAutoCueCount] = React.useState(0)
  const [neutralCount, setNeutralCount] = React.useState(0)
  const [neutralDelay, setNeutralDelay] = React.useState(0)
  const [planSource, setPlanSource] = React.useState('rules')
  const neutralCountRef = React.useRef(0)
  const doneAtRef = React.useRef(0)
  const neutralDeadlineRef = React.useRef(0)

  /** §6: show the speech bubble and start its display clock. */
  const showBubble = React.useCallback(() => {
    if (!bubbleVisibleRef.current) {
      bubbleVisibleRef.current = true
      bubbleShownAtRef.current = performance.now()
    }
    window.clearTimeout(hideTimerRef.current)
    setBubbleVisible(true)
  }, [])

  /**
   * §6: hide the bubble after `delayMs`, but never before the 4 s floor — a
   * short companion/test line settles (`done:true`) almost immediately and must
   * still be readable.
   */
  const hideBubbleAfter = React.useCallback(delayMs => {
    const hold = bubbleHoldRemaining({ shownAt: bubbleShownAtRef.current, now: performance.now() })
    window.clearTimeout(hideTimerRef.current)
    hideTimerRef.current = window.setTimeout(() => {
      bubbleVisibleRef.current = false
      bubbleShownAtRef.current = 0
      setBubbleVisible(false)
    }, Math.max(Number.isFinite(delayMs) ? delayMs : 0, hold))
  }, [])
  const plannerRef = React.useRef({ key: '', controller: null })
  const manualCueRef = React.useRef('')
  const manualUntilRef = React.useRef(0)
  const idleTarget = React.useMemo(() => ({ nx: 0, ny: 0.25 }), [])
  const controlsTimerRef = React.useRef(0)
  const stageElRef = React.useRef(null)
  const noticeTimerRef = React.useRef(0)
  const behaviorRef = React.useRef(null)
  const noticeRef = React.useRef(null)
  const toolRef = React.useRef(null)
  const lastSampleRef = React.useRef(0)
  const hudRef = React.useRef(null)
  const fpsRef = React.useRef({ frames: 0, at: 0, value: 0 })
  const debugHud = React.useMemo(() => {
    if (typeof window === 'undefined') return false
    try {
      // DSH replaces the URL after auth, so the query flag is usually gone by
      // mount time. localStorage survives; both paths are accepted.
      if (window.localStorage?.getItem('live2d-fatfish.debug') === '1') return true
    } catch {}
    return /(?:^|[?&])fatfish-debug=1(?:&|$)/.test(window.location.search)
  }, [])
  const perfMode = React.useMemo(() => {
    if (!debugHud || typeof window === 'undefined') return false
    try { return window.localStorage?.getItem('live2d-fatfish.capfps') === '1' } catch { return false }
  }, [debugHud])
  // Small stage without an fps cap: lowers GPU cost (software/headless) so
  // audio-lipsync measurements see a realistic frame rate.
  const ignoreHidden = React.useMemo(() => {
    if (typeof window === 'undefined') return false
    try { return window.localStorage?.getItem('live2d-fatfish.ignore-hidden') === '1' } catch { return false }
  }, [])
  const smallMode = React.useMemo(() => {
    if (typeof window === 'undefined') return false
    try { return window.localStorage?.getItem('live2d-fatfish.small') === '1' } catch { return false }
  }, [])
  // B1: host box + chrome for this variant. Web default = the pre-B1 layout.
  const layout = React.useMemo(
    () => stageLayout({ fill, desktop, compact: perfMode || smallMode }),
    [fill, desktop, perfMode, smallMode],
  )

  const [panel, setPanel] = React.useState(null)
  const [notice, setNotice] = React.useState(null)
  const [tapCount, setTapCount] = React.useState(0)
  const [lastTapRegion, setLastTapRegion] = React.useState('')
  const [idleEnabled, setIdleEnabled] = React.useState(true)
  const [idleCount, setIdleCount] = React.useState(0)
  const [voiceMode, setVoiceMode] = React.useState(() => {
    try { return readVoiceMode(window.localStorage) } catch { return 'asset' }
  })
  const voicePlayerRef = React.useRef(null)
  const [voiceDemo, setVoiceDemo] = React.useState('idle')
  // v3 expression persistence + emoji bubble (R8)
  const moodStoreRef = React.useRef(null)
  if (!moodStoreRef.current && typeof window !== 'undefined') {
    try { moodStoreRef.current = createExpressionStore({ storage: window.localStorage }) } catch {}
  }
  const performanceHandlerRef = React.useRef(null)
  // S5b: interaction state machine + its content source. Both are pure
  // modules; the refs just keep one instance alive across renders.
  const interactionRef = React.useRef(null)
  if (!interactionRef.current) {
    interactionRef.current = createInteraction({ now: () => Date.now() })
  }
  const contentRef = React.useRef(null)
  if (!contentRef.current) {
    try { contentRef.current = createContent({ now: () => Date.now(), random: Math.random }) } catch {}
  }
  // S6b: tool events → 开工/思考/完成 (`events.js`) and speech rhythm
  // (`speaking-director.js`). Created once per mount; reset on session switch.
  const bridgeRef = React.useRef(null)
  if (!bridgeRef.current) bridgeRef.current = createEventBridge({ now: () => Date.now() })
  const turnEndGateRef = React.useRef(null)
  if (!turnEndGateRef.current) turnEndGateRef.current = createTurnEndGate()
  const speakingDirectorRef = React.useRef(null)
  if (!speakingDirectorRef.current) {
    speakingDirectorRef.current = createSpeakingDirector({ random: Math.random })
  }
  const strokeRef = React.useRef(null)
  const strokeBlushTimerRef = React.useRef(0)
  const loadingTimerRef = React.useRef(0)
  const [emojiBubble, setEmojiBubble] = React.useState(null)
  const emojiTimerRef = React.useRef(0)
  const showEmoji = React.useCallback((symbol, ms = 1600) => {
    if (!symbol) return
    setEmojiBubble({ symbol, at: Date.now() })
    window.clearTimeout(emojiTimerRef.current)
    emojiTimerRef.current = window.setTimeout(() => setEmojiBubble(null), ms)
  }, [])
  performanceHandlerRef.current = event => {
    const store = moodStoreRef.current
    if (!store || !event) return
    if (event.type === 'cue' && event.emotion) {
      store.setMood(event.emotion, event.intensity ?? 0.8)
      store.setOutfit(event.outfit || store.outfit)
      store.save()
      if (event.emotion === 'surprised') showEmoji('!')
      else if (event.motion === 'hand_raise') showEmoji('♪')
    }
    else if (event.type === 'context' && event.value === 'thinking') showEmoji('?')
    else if (event.type === 'tap') showEmoji('!')
    else if (event.type === 'gesture' && event.name === 'wave_hi') showEmoji('♪')
  }

  /** Show a short sticker line (tap / idle / screen) in the bubble. */
  const showNotice = React.useCallback(({ text, cue = null, source = 'notice', ms = 6000 }) => {
    if (!text) return
    if (cue) {
      rendererRef.current?.apply(cue)
      setAutoCue(cue)
      setAutoCueCount(value => value + 1)
      setManualCue(null)
    }
    setNotice({ text, cue, source, at: Date.now() })
    window.clearTimeout(noticeTimerRef.current)
    noticeTimerRef.current = window.setTimeout(() => setNotice(null), ms)
  }, [])

  /** Show one interaction/内容 line; 〔…〕 cues go to the Body DSL, not the bubble. */
  const showInteractionLine = React.useCallback((line, source = 'tap', ms = 0) => {
    const raw = String(line?.text || '')
    if (!raw) return false
    if (raw.includes('〔')) rendererRef.current?.performText?.(raw, { source })
    const text = raw.replace(/〔[^〕]*〕/g, '').trim() || raw
    const dwell = ms || Math.max(4200, Math.round(text.length * 140))
    showNotice({ text, source, ms: dwell })
    return true
  }, [showNotice])

  /**
   * Execute the S5 interaction state-machine events (S5b). The mapping itself
   * is pure and unit-tested (`interactionCallsFor`); this only dispatches the
   * calls it returns. `meta.zone` is used for the short fallback line when the
   * content files have nothing for the zone's mood (e.g. shoe taps).
   */
  const applyInteractionEvents = React.useCallback((events, meta = {}) => {
    let lineShown = false
    for (const event of events || []) {
      for (const call of interactionCallsFor(event)) {
        if (call.target === 'behavior') {
          behaviorRef.current?.handle?.(call.args[0])
          continue
        }
        if (call.target === 'renderer') {
          const renderer = rendererRef.current
          const method = renderer?.[call.method]
          if (typeof method === 'function') {
            try { method.apply(renderer, call.args) } catch {}
          }
          continue
        }
        if (call.target === 'content') {
          const line = interactionLineFor(contentRef.current, call.args[0]?.name)
          if (line) lineShown = showInteractionLine(line, meta.source || 'tap') || lineShown
          continue
        }
        if (call.target === 'client' && call.method === 'showNotice') {
          const info = call.args[0] || {}
          showNotice({ text: DRAG_LINES[info.source] || DRAG_LINES.drag, source: info.source || 'interaction', ms: 3000 })
        }
      }
    }
    if (!lineShown && meta.source === 'tap' && meta.zone) {
      const fallback = TAP_LINES[meta.zone]
      if (fallback) showNotice({ text: fallback, source: 'tap', ms: 4200 })
    }
  }, [showNotice, showInteractionLine])

  /**
   * Apply one batch of behavior events (S4 idle draws, S6b bridge moods, tool
   * props). Shared by the 1 Hz behavior clock and the event bridge so both go
   * through exactly one renderer mapping.
   */
  const applyBehaviorEvents = React.useCallback(events => {
    for (const event of events || []) {
      if (!event) continue
      if (event.type === 'mood' && event.name) {
        rendererRef.current?.performanceEvent?.({ type: 'mood', name: event.name, idle: event.idle })
        setIdleCount(value => value + 1)
        continue
      }
      // S8: idle expression flash (S4-AC6, 15–25 s from behavior.js). The
      // renderer's performanceEvent owns the flash layer and its release.
      if (event.type === 'flash' && event.name) {
        rendererRef.current?.performanceEvent?.({
          type: 'flash',
          name: event.name,
          durationMs: Number.isFinite(event.durationMs) ? event.durationMs : 1600,
        })
        continue
      }
      if (event.type === 'text') {
        const source = event.source || 'idle'
        const seconds = Number.isFinite(event.seconds) ? event.seconds : 4
        if (event.text) {
          showNotice({ text: event.text, source, ms: Math.max(2600, Math.round(seconds * 1000)) })
          setIdleCount(value => value + 1)
        }
        // The content column is a Body DSL cue, not a legacy cue object: wrap
        // it in 〔〕 so `performText` runs it before the sentence.
        const line = event.cue ? `〔${event.cue}〕${event.text || ''}` : event.text
        if (line) rendererRef.current?.performText?.(line, { source })
      }
      // S5b: props / glasses / loading are real renderer prop keys now
      // (`setProp` re-asserts them after the engine every frame).
      if (event.type === 'notice') {
        if (event.kind === 'prop' && event.prop) {
          rendererRef.current?.setProp?.(event.prop, event.on !== false)
        } else if (event.kind === 'glasses') {
          rendererRef.current?.setProp?.(event.prop || '黑框眼镜', event.on !== false)
        } else if (event.kind === 'loading') {
          window.clearTimeout(loadingTimerRef.current)
          rendererRef.current?.setProp?.(event.name || '加载', event.on !== false)
          if (event.on !== false) {
            const ms = Number.isFinite(event.seconds) ? event.seconds * 1000 : 3000
            loadingTimerRef.current = window.setTimeout(() => {
              rendererRef.current?.setProp?.(event.name || '加载', false)
            }, ms)
          }
        }
      }
    }
  }, [showNotice])

  /**
   * S6b: consume the event bridge output (docs/port/METHOD.md §5.7).
   *
   *   notice  → events.txt line (name-matched) + its Body DSL cue + bubble
   *   mood    → behavior hold + the DeepFish mood recipe
   *   nod     → engine nod (完成)
   *   gesture → engine hand gesture (speaking director)
   *
   * `approval` / `select` are not client events; G9 adds them as Host hooks.
   */
  const applyBridgeEvents = React.useCallback(events => {
    for (const event of events || []) {
      if (!event) continue
      if (event.type === 'notice') {
        const name = event.event
        // Same content instance the idle draws use (`behavior.content`), so the
        // recently-said memory is shared. `events.txt` has 开工/完成 rows but no
        // 思考 row — `noticeLineFor` falls back to its own short label.
        const content = behaviorRef.current?.content || contentRef.current
        const picked = name ? pickNamedContent(content, 'events', name) : null
        const line = noticeLineFor(event, picked)
        if (!line) continue
        if (line.cue) rendererRef.current?.performText?.(`〔${line.cue}〕${line.text}`, { source: 'event' })
        const ms = line.seconds ? Math.max(2600, Math.round(line.seconds * 1000)) : 4200
        showNotice({ text: line.text, source: 'event', ms })
        continue
      }
      if (event.type === 'mood' && event.name) {
        // The behavior layer holds the mood so its next idle draw does not paint
        // over the reaction. Only its notices are applied here; the mood recipe
        // itself is the next line (applying both would paint it twice).
        const behaviorEvents = behaviorRef.current?.handle?.({ type: 'mood', name: event.name }) || []
        applyBehaviorEvents(behaviorEvents.filter(item => item && item.type === 'notice'))
        rendererRef.current?.performanceEvent?.({ type: 'mood', name: event.name, idle: event.idle })
        continue
      }
      if (event.type === 'nod' || event.type === 'gesture') {
        rendererRef.current?.engineEvent?.(event)
      }
    }
  }, [applyBehaviorEvents, showNotice])

  /** Drain the bridge on the wall clock; rate-limited events are dropped. */
  const drainEventBridge = React.useCallback(() => {
    applyBridgeEvents(bridgeRef.current?.tick(Date.now()) || [])
  }, [applyBridgeEvents])

  // Start/stop the 1 s companion poll with the Web overlay itself (desktop mode
  // has no overlay and reads the SSE stream instead).
  React.useEffect(() => {
    if (source || desktop) return undefined
    companionPoll.start()
    return () => companionPoll.stop()
  }, [source, desktop, companionPoll])

  // B3: pin her own Session once per page load. `op=companion-state.sessionId`
  // is the home Session; pinning the bound chat was the old (wrong) target and
  // is now opt-in via `companion.pinBoundSession`.
  const companionPinRef = React.useRef(false)
  React.useEffect(() => {
    if (source || desktop || !pinCompanionSessionEnabled) return
    if (companionPinRef.current) return
    const target = shouldPinCompanionSession(companionState)
    if (!target) return
    companionPinRef.current = true
    pinCompanionSession(target)
  }, [source, desktop, companionState])

  // AC4: Web typing is a DND producer. The host expires it by TTL (15 s), so
  // this throttle only needs to refresh while the owner keeps typing.
  const companionTypingAtRef = React.useRef(0)
  React.useEffect(() => {
    if (source || desktop || typeof window === 'undefined') return undefined
    const send = () => {
      const at = Date.now()
      if (at - companionTypingAtRef.current < 8000) return
      companionTypingAtRef.current = at
      try {
        void fetch('/api/live2d-fatfish?op=companion-input', {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ typing: true }),
        }).catch(() => {})
      } catch {
        /* typing is advisory */
      }
    }
    const onKey = event => {
      if (!event || event.isComposing || event.key === 'Escape') return
      const target = event.target
      const editable = target && typeof target.closest === 'function'
        ? target.closest('textarea,input,[contenteditable="true"]')
        : null
      if (!editable) return
      send()
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [source, desktop])

  // A fresh companion speech becomes a synthetic live-text turn: the main
  // conversation keeps priority (AC9), and an old line is never replayed.
  React.useEffect(() => {
    const speech = companionState.speech
    if (!speech) return
    if (companionLiveRef.current && companionLiveRef.current.id === speech.id) return
    const decision = companionSpeechDecision({ live: baseLive, speech, now: Date.now() })
    if (!decision.ok) return
    const composite = companionLiveOf(speech)
    setCompanionLive(composite)
    const chars = typeof composite.text === 'string' ? composite.text.length : 0
    companionBusyUntilRef.current = Date.now() + Math.min(20000, 2000 + chars * 220)
    const cue = companionState.cue
    if (cue && typeof cue === 'object') {
      try {
        rendererRef.current?.apply?.(cue)
        setAutoCue(cue)
        setAutoCueCount(value => value + 1)
      } catch {
        /* a cue is decorative; never break the overlay over it */
      }
    }
  }, [companionState.seq, companionState.speech])

  // The main conversation took over: drop the companion line so it cannot
  // re-surface after the main reply settles.
  React.useEffect(() => {
    if (!companionLiveRef.current) return
    if (baseLive && baseLive.done === false) {
      companionBusyUntilRef.current = 0
      setCompanionLive(null)
    }
  }, [baseLive.text, baseLive.done])

  /**
   * M2-2 audio clock demo: play one prebuilt clip, drive the *real* speech
   * timeline from `audio.currentTime`, and feed the RMS level into the mouth.
   * The bubble therefore reveals in sync with the audio instead of the pseudo
   * text clock. Requires a user gesture (toolbar click).
   */
  const playVoiceDemo = React.useCallback(async (clipId = 'n42-02-long') => {
    try {
      setVoiceDemo('loading')
      const response = await fetch('/api/live2d-fatfish?op=voice-manifest', { cache: 'no-store' })
      const body = await response.json().catch(() => null)
      const clips = body?.clips || []
      const clip = clips.find(item => item.id === clipId) || clips[0]
      if (!clip) {
        setVoiceDemo('error')
        setError('voice: no clips served')
        return false
      }
      try { voicePlayerRef.current?.stop?.('replace') } catch {}
      voicePlayerRef.current = null
      const voice = createVoicePlayer({
        audioUrl: clip.audioUrl,
        text: clip.text,
        sentences: clip.sentences,
        onLevel: level => {
          const player = playerRef.current
          if (player && typeof player.setLevel === 'function') player.setLevel(level)
        },
        onError: error => {
          setVoiceDemo('error')
          setError(`voice: ${error?.code || error?.message || error}`)
        },
      })
      voicePlayerRef.current = voice
      playerRef.current?.cancel()
      const text = clip.text || ''
      const player = new SpeechPlayer({
        text,
        plan: planFromRules(text),
        cps: 12,
        onUpdate: snapshot => setSpeech(snapshot),
        onCue: cue => {
          rendererRef.current?.apply(cue)
          setAutoCue(cue)
          setAutoCueCount(value => value + 1)
          setManualCue(null)
        },
        onDone: () => {
          hideBubbleAfter(8000)
        },
      })
      player.setAudioClock({
        now: () => Math.round(voice.snapshot?.currentTimeMs || 0),
        durationMs: voice.durationMs || clip.durationMs,
      })
      playerRef.current = player
      showBubble()
      player.start()
      setSpeech(player.snapshot)
      const started = await voice.play()
      setVoiceDemo(started ? 'playing' : 'error')
      if (started) {
        window.setTimeout(() => {
          const snap = voice.snapshot
          if (snap && !snap.done && snap.currentTimeMs < 120) {
            setVoiceDemo('blocked')
            setError('voice: 浏览器自动播放被拦截（需要用户手势）；真实浏览器里点一次即可')
          }
        }, 2500)
      }
      return Boolean(started)
    } catch (error) {
      setVoiceDemo('error')
      setError(`voice: ${String(error?.message || error)}`)
      return false
    }
  }, [])

  const getMask = React.useCallback(force => rendererRef.current?.getAlphaMask?.(force), [])
  // Stage drags of >= 6 px belong to the S5 interaction layer: report start so
  // hover is abandoned, and on release hand the delta to `interaction.dragEnd`
  // (its `notice.sway` becomes the whole-stage wobble).
  // Desktop (`desktop`) keeps only `onWindowDrag`: the shell moves the window
  // and the desktop page owns the zoom, so no internal pan/scale/persistence.
  const stage = useStageTransform(hostRef, {
    getMask,
    enabled: !hidden,
    desktop,
    onWindowDrag,
    dragGate: dragGateRef.current,
    onDragStart: () => { interactionRef.current?.dragStart({}) },
    onDragEnd: info => {
      const events = interactionRef.current?.dragEnd({ dx: info?.dx, dy: info?.dy, ms: info?.ms }) || []
      applyInteractionEvents(events, { source: 'drag' })
    },
  })
  useGaze(rendererRef, hostRef, { enabled: !hidden, idleTarget })
  const anchor = useBubbleAnchor(hostRef, rendererRef, { desktop })

  // N4.1-7 → S5b: tap a body region; the zone goes through the interaction
  // state machine (single / multi-tap / outfit / basin priority). Drags never
  // count as taps, and a right-button stroke never starts a tap.
  useTapInteraction(rendererRef, {
    enabled: !hidden && status === 'ready',
    dragGate: dragGateRef.current,
    onTap: tap => {
      const zone = tap?.region
      if (!zone) return
      setTapCount(value => value + 1)
      setLastTapRegion(zone)
      const events = interactionRef.current?.tap(zone) || []
      applyInteractionEvents(events, { source: 'tap', zone })
    },
    onDoubleTap: () => {
      rendererRef.current?.blink?.(true)
      showNotice({ text: '（眨眨眼）', source: 'tap', ms: 2200 })
    },
  })

  // S5-AC8: right-button head stroke. `renderer.strokeHead` keeps the head
  // turned away from the hand and the eyes on it while held; on release the
  // hold time picks the 3 s / 8 s / 20 s reward tier.
  useHeadStroke(rendererRef, {
    enabled: !hidden && status === 'ready',
    onStrokeStart: info => {
      strokeRef.current = { at: info?.at ?? Date.now(), zone: info?.zone || 'head' }
      interactionRef.current?.hover(null)
      window.clearTimeout(strokeBlushTimerRef.current)
      strokeBlushTimerRef.current = window.setTimeout(() => {
        if (!strokeRef.current) return
        rendererRef.current?.performanceEvent?.({ type: 'flash', name: '脸红', ms: 1600 })
      }, 3000)
    },
    onStrokeEnd: info => {
      window.clearTimeout(strokeBlushTimerRef.current)
      const started = strokeRef.current?.at ?? (Date.now() - (info?.ms || 0))
      strokeRef.current = null
      const ms = Number.isFinite(info?.ms) ? info.ms : Date.now() - started
      if (ms < 250) return
      const tier = strokeTierFor(ms)
      behaviorRef.current?.handle?.({ type: 'mood', name: tier.mood })
      rendererRef.current?.performanceEvent?.({ type: 'mood', name: tier.mood })
      if (tier.flash) rendererRef.current?.performanceEvent?.({ type: 'flash', name: '脸红', ms: 1600 })
      const line = interactionLineFor(contentRef.current, tier.content)
      if (line) {
        showInteractionLine(line, 'stroke')
      } else {
        showNotice({ text: DRAG_LINES.stroke, source: 'stroke', ms: 3600 })
      }
    },
  })

  // S5-AC7: the 10 s hover timer is owned by `interaction.tick()`; this only
  // reports which zone the pointer rests on.
  const onHoverZone = React.useCallback(zone => {
    interactionRef.current?.hover(zone || null)
  }, [])
  useHoverZone(rendererRef, { enabled: !hidden && status === 'ready', onChange: onHoverZone })

  // S4: the behavior layer owns her idle rhythm (one tick per second). It
  // draws a small mood / a mutter / a skit 45–90 s apart (35/35/30), enforces
  // Quiet and the tool-time glasses, and stays silent while a reply streams,
  // the user is typing, the screen runtime is on, or the tab is hidden.
  noticeRef.current = notice
  toolRef.current = tool
  React.useEffect(() => {
    if (status !== 'ready') return undefined
    if (!behaviorRef.current) {
      behaviorRef.current = createBehavior({ now: () => Date.now(), random: Math.random })
    }
    const behavior = behaviorRef.current
    const id = window.setInterval(() => {
      const player = playerRef.current
      const speaking = Boolean(player && !player.snapshot.done)
      const currentNotice = noticeRef.current
      // Her own idle bubble must not block the next skit line; any other
      // notice (tap/screen/event) still keeps her quiet.
      const selfBubble = currentNotice?.source === 'idle'
      // A focused but EMPTY composer is the landing-page default, not "the
      // user is typing"; otherwise idle chatter never fires on the home screen.
      const active = document.activeElement
      const editable = active && typeof active.closest === 'function'
        ? active.closest('textarea,input,[contenteditable="true"]')
        : null
      const editing = Boolean(editable && ((active.value || '').trim() || (active.innerText || '').trim()))
      const companionBusy = Date.now() < companionBusyUntilRef.current
      const busy = speaking || Boolean(currentNotice && !selfBubble) || editing ||
        (document.hidden && !ignoreHidden) || companionBusy
      const activity = toolRef.current?.type === 'tool/call' ? 'tool' : null
      // S8: a running tool call is focus time (DeepFish `Quiet`) — only
      // 思考/发呆/歪头, no mutter/skit/flash. This used to be a hard-coded false.
      const toolRunning = Boolean(toolRef.current?.type === 'tool/call')
      applyBehaviorEvents(behavior.tick(Date.now(), {
        speaking: busy,
        quiet: toolRunning,
        activity,
        enabled: idleEnabled,
      }))
      // S5-AC7: the 10 s hover draw lives in the interaction state machine; the
      // same 1 Hz clock advances it so its effects share the idle path.
      applyInteractionEvents(interactionRef.current?.tick(Date.now()) || [], { source: 'hover' })
      // S6b safety drain: a bridge event fed while the page was still loading
      // must not sit in the queue forever.
      drainEventBridge()
    }, 1000)
    return () => window.clearInterval(id)
  }, [status, idleEnabled, ignoreHidden, applyBehaviorEvents, applyInteractionEvents, drainEventBridge])

  React.useEffect(() => () => {
    window.clearTimeout(noticeTimerRef.current)
    window.clearTimeout(strokeBlushTimerRef.current)
    window.clearTimeout(loadingTimerRef.current)
    try { companionPollRef.current?.stop() } catch {}
    try { voicePlayerRef.current?.stop?.('unmount') } catch {}
  }, [])

  // Read-only debug surface for native evidence scripts / the Verifier.
  React.useEffect(() => {
    if (typeof window === 'undefined') return undefined
    window.__FATFISH_DEBUG__ = {
      voice: () => voicePlayerRef.current?.snapshot || null,
      player: () => playerRef.current?.snapshot || null,
      renderer: () => rendererRef.current?.snapshot?.() || null,
      perf: () => rendererRef.current?.getPerf?.() || null,
      capture: () => rendererRef.current?.captureFrame?.() || null,
      screen: () => null,
      companion: () => companionPollRef.current?.snapshot?.() || null,
      idle: () => (behaviorRef.current ? behaviorRef.current.snapshot() : null),
      behavior: () => (behaviorRef.current ? behaviorRef.current.snapshot() : null),
      // S5b evidence: interaction counters/cooldowns, effective clothes and props.
      interaction: () => interactionRef.current?.snapshot?.() || null,
      outfit: () => rendererRef.current?.getOutfit?.() || null,
      props: () => rendererRef.current?.snapshot?.()?.props || [],
      content: () => contentRef.current?.stats?.() || null,
      tap: zone => (interactionRef.current ? interactionRef.current.tap(zone) : null),
      hover: zone => (interactionRef.current ? interactionRef.current.hover(zone) : null),
      strokeEnd: ms => {
        const tier = strokeTierFor(Number(ms) || 0)
        rendererRef.current?.performanceEvent?.({ type: 'mood', name: tier.mood })
        return tier
      },
      // Evidence-only: paint a cue directly on the real renderer (used when the
      // Host LLM refuses to call live2d_perform for an outfit demo).
      applyCue: cue => { rendererRef.current?.apply(cue); setAutoCue(cue); setAutoCueCount(value => value + 1); return true },
      performance: event => Boolean(rendererRef.current?.performanceEvent?.(event)),
      engine: event => Boolean(rendererRef.current?.engineEvent?.(event)),
      context: value => Boolean(rendererRef.current?.setPerformanceContext?.(value)),
      motionV3: () => Boolean(rendererRef.current?.snapshot?.()?.motionV3),
      // Desktop (B1 contract): the alpha mask + region lookup the desktop page
      // forwards to `update_mask`. `mask()` returns
      // `{width,height,alpha:Uint8Array,bounds:{x,y,width,height},at}` or null.
      mask: (force = false) => rendererRef.current?.getAlphaMask?.(force) || null,
      region: (x, y) => rendererRef.current?.getRegionAt?.(x, y) || null,
      bounds: () => rendererRef.current?.getBounds?.() || null,
      // One mask snapshot, then pure lookups: avoids hundreds of forced renders
      // on a software-GL box while still using the real alpha mask.
      findRegionPoints: () => {
        const renderer = rendererRef.current
        const mask = renderer?.getAlphaMask?.(true)
        if (!mask) return null
        const out = {}
        for (let gy = 0.04; gy <= 0.98; gy += 0.02) {
          for (let gx = 0.06; gx <= 0.96; gx += 0.02) {
            const x = mask.bounds.x + mask.bounds.width * gx
            const y = mask.bounds.y + mask.bounds.height * gy
            const region = regionAt(mask, x, y)
            if (region && !out[region]) out[region] = { x: Math.round(x), y: Math.round(y) }
          }
        }
        return out
      },
    }
    return () => { delete window.__FATFISH_DEBUG__ }
  }, [])

  // Renderer lifecycle.
  React.useEffect(() => {
    let alive = true
    const host = hostRef.current
    if (!host) return undefined
    setStatus('loading')
    createRenderer(host, {
      modelUrl: typeof modelUrl === 'string' && modelUrl ? modelUrl : undefined,
      coreUrl: typeof coreUrl === 'string' && coreUrl ? coreUrl : undefined,
      onPerformanceEvent: event => performanceHandlerRef.current?.(event),
      // S8: the caller reads the switch (tempo.js) and hands the boolean down;
      // the engine zeroes ambient drift and quarters the saccades, breath stays.
      reducedMotion: readReducedMotion(window.localStorage),
      onReady: renderer => {
        if (!alive) {
          renderer.destroy()
          return
        }
        rendererRef.current = renderer
        // Evidence runs on a software-GL box: a debug HUD also caps the pixi
        // ticker so timers/rAF stay honest instead of starving the main thread.
        setStatus('ready')
        try {
          const saved = moodStoreRef.current?.load()
          if (saved?.mood?.name && saved.mood.name !== 'neutral') {
            renderer.apply({
              emotion: saved.mood.name,
              intensity: saved.mood.intensity,
              motion: 'none',
              look: 'user',
              outfit: saved.outfit || 'keep',
            })
          }
        } catch {}
      },
      onError: reason => {
        if (!alive) return
        setError(String(reason?.message || reason))
        setStatus('error')
      },
    }).catch(reason => {
      if (!alive) return
      setError(String(reason?.message || reason))
      setStatus('error')
    })
    return () => {
      alive = false
      window.clearTimeout(hideTimerRef.current)
      window.clearTimeout(neutralTimerRef.current)
      window.clearInterval(controlsTimerRef.current)
      if (rafRef.current) window.cancelAnimationFrame(rafRef.current)
      rafRef.current = 0
      playerRef.current?.cancel()
      playerRef.current = null
      try { moodStoreRef.current?.save() } catch {}
      rendererRef.current?.destroy()
      rendererRef.current = null
    }
  }, [])

  // B1-fix2 (task-18): the pixi ticker must NOT be capped by `fpsCap` too. Two
  // independent 30 fps gates with different phases interleave and land on
  // ~15 fps. `frameGate` alone owns the cap (and banks `dtMs`, so the engine
  // clock does not slow down); the ticker keeps pixi's default (Web also keeps
  // the pre-existing `perfMode` cap above, which is unrelated to `fpsCap`).

  // P1: the PIXI ticker owns model updates/rendering. This rAF loop only keeps
  // the speech clock, behavior/neutral timers and the debug sampler honest.
  // `renderer.setFPS(fpsCap)` is the single fps knob.
  const lastDirectorRef = React.useRef(0)
  React.useEffect(() => {
    if (status !== 'ready' || shellPaused) return undefined
    lastFrameRef.current = performance.now()
    lastDirectorRef.current = performance.now()
    const tick = now => {
      const player = playerRef.current
      const dt = Math.max(0, Math.min(1000, now - lastFrameRef.current))
      lastFrameRef.current = now
      if (player) player.tick(dt)
      const deadline = neutralDeadlineRef.current
      if (deadline && now >= deadline) {
        neutralDeadlineRef.current = 0
        if (companionLineRef.current && bubbleVisibleRef.current) {
          // R10 M1 §6 (H8): the line settled long ago but its bubble is still
          // on screen — hold the speaking face and re-check shortly, so the
          // afterglow still happens once the bubble hides.
          neutralDeadlineRef.current = now + 500
        } else if (manualUntilRef.current <= now) {
          rendererRef.current?.neutral()
          setAutoCue(null)
          neutralCountRef.current += 1
          setNeutralCount(neutralCountRef.current)
          setNeutralDelay(Math.round(now - doneAtRef.current))
        }
      }
      const renderer = rendererRef.current
      if (renderer && !pausedRef.current) {
        let speaking = 0
        if (typeof renderer.setSpeaking === 'function') {
          speaking = renderer.setSpeaking(player ? player.snapshot.speakingLevel || 0 : 0)
        }
        // Speaking director runs at ~30 Hz; its events are applied to the
        // engine before the next ticker frame.
        if (now - lastDirectorRef.current >= 33) {
          const directorDt = now - lastDirectorRef.current
          lastDirectorRef.current = now
          const speakingDirector = speakingDirectorRef.current
          if (speakingDirector) {
            try {
              for (const event of speakingDirector.tick(directorDt, { speaking: Number(speaking) > 0.05 })) {
                renderer.engineEvent?.(event)
              }
            } catch (error) {
              if (!engineErrorRef.current) {
                engineErrorRef.current = true
                console.error('[live2d-fatfish] speaking director failed:', error)
              }
            }
          }
        }
        const fps = fpsRef.current
        fps.frames += 1
        if (!fps.at) fps.at = now
        if (now - fps.at >= 1000) {
          fps.frames = 0
          fps.at = now
          const actual = Number(renderer.getFPS?.()) || 0
          fps.value = Math.round(actual)
          if (stageElRef.current) stageElRef.current.dataset.fps = String(fps.value)
          try { window.__FATFISH_PERF__ = renderer.getPerf?.() || null } catch {}
        }
        if (now - lastSampleRef.current > 250) {
          lastSampleRef.current = now
          const el = stageElRef.current
          try {
            const snapshot = renderer.snapshot?.()
            if (el && snapshot) {
              el.dataset.mouth = Number(snapshot.mouth || 0).toFixed(3)
              el.dataset.eyesOpen = `${Number(snapshot.eyes?.left ?? 1).toFixed(2)}/${Number(snapshot.eyes?.right ?? 1).toFixed(2)}`
              el.dataset.blinks = String((snapshot.eyes?.autoBlinks || 0) + (snapshot.eyes?.manualBlinks || 0))
              el.dataset.gazeX = Number(snapshot.gaze?.param?.x || 0).toFixed(3)
              el.dataset.gazeY = Number(snapshot.gaze?.param?.y || 0).toFixed(3)
              el.dataset.emotion = snapshot.emotion || 'neutral'
              el.dataset.hand = snapshot.hand?.motion || 'none'
              el.dataset.speakLevel = Number(player ? player.snapshot.speakingLevel || 0 : 0).toFixed(3)
              if (hudRef.current) {
                hudRef.current.textContent = [
                  `mouth ${el.dataset.mouth}  eyes ${el.dataset.eyesOpen}  blinks ${el.dataset.blinks}`,
                  `gaze ${el.dataset.gazeX}/${el.dataset.gazeY}  emotion ${el.dataset.emotion}  hand ${el.dataset.hand}`,
                  `chars ${el.dataset.visibleChars}  done ${el.dataset.speechDone}  speak ${el.dataset.speakLevel}`,
                  `neutral ${el.dataset.neutralCount} @ ${el.dataset.neutralDelay}ms  tap ${el.dataset.tapCount} (${el.dataset.lastTapRegion || '-'})  idle ${el.dataset.idleCount}`,
                  `cue ${(el.dataset.autoCue || '').slice(0, 64)}`,
                  `fps ${el.dataset.fps || '—'}  voice ${el.dataset.voiceMode}/${el.dataset.voiceDemo}  companion ${el.dataset.companion}  panel ${el.dataset.panel}  notice ${el.dataset.notice}`,
                ].join('\n')
              }
            }
          } catch {
            // never let a debug sampler break the clock
          }
        }
      }
      rafRef.current = window.requestAnimationFrame(tick)
    }
    rafRef.current = window.requestAnimationFrame(tick)
    return () => {
      if (rafRef.current) window.cancelAnimationFrame(rafRef.current)
      rafRef.current = 0
    }
  }, [status, shellPaused])

  // Desktop fullscreen/lock: the shell hides the window but WebView2 does not
  // always flip `document.hidden`, so the desktop page sends an explicit pause
  // event after polling `window_state`. The renderer owns the ticker.
  React.useEffect(() => {
    if (status !== 'ready') return undefined
    const onPause = event => {
      const paused = Boolean(event?.detail?.paused)
      pausedRef.current = paused
      setShellPaused(paused)
      try { document.documentElement.dataset.fatfishPaused = String(paused) } catch {}
      try { rendererRef.current?.setPaused?.(paused) } catch {}
    }
    window.addEventListener('fatfish-stage-pause', onPause)
    return () => window.removeEventListener('fatfish-stage-pause', onPause)
  }, [status])

  // P1: one fps knob for the ticker. `perfMode` (debug evidence) keeps its
  // historical 15 fps override; otherwise the caller's tier (30/20/15/10).
  React.useEffect(() => {
    if (status !== 'ready') return
    const cap = perfMode ? 15 : (Number(fpsCap) > 0 ? Number(fpsCap) : 60)
    try { rendererRef.current?.setFPS?.(cap) } catch {}
  }, [status, fpsCap, perfMode])

  // Live text → plan → player. updateText keeps the already-revealed prefix.
  React.useEffect(() => {
    if (status !== 'ready') return
    const text = bubbleText(live.text)
    if (!text) return
    // A new reply (or a growing one) cancels a pending "after-reply neutral":
    // the face must never snap to neutral in the middle of the next sentence.
    window.clearTimeout(neutralTimerRef.current)
    neutralDeadlineRef.current = 0
    // AC7: the desktop host can attach its stage-director plan to the SSE text
    // (`source.live().plan`). Use it when present; the Web live state has no
    // plan, so the rules plan remains the Web default.
    const hostPlan = live.plan && typeof live.plan === 'object' ? live.plan : null
    const plan = hostPlan || planFromRules(text)
    if (hostPlan) setPlanSource(typeof live.planSource === 'string' ? live.planSource : 'host')
    showBubble()

    if (!playerRef.current) {
      const player = new SpeechPlayer({
        text,
        plan,
        cps: 12,
        onUpdate: snapshot => setSpeech(snapshot),
        onCue: cue => {
          rendererRef.current?.apply(cue)
          setAutoCue(cue)
          setAutoCueCount(value => value + 1)
          setManualCue(null)
        },
        onDone: () => {
          doneAtRef.current = performance.now()
          // §6: the post-done 8 s dwell is already generous; the floor keeps a
          // short line from ever flashing away (<4 s) on a slow frame.
          hideBubbleAfter(8000)
          // N4.1-3: after the reply settles, return to the P1 neutral face while
          // keeping the current outfit. 1.2 s leaves a short "afterglow" beat and
          // stays within the 2 s acceptance budget even under CI jitter.
          window.clearTimeout(neutralTimerRef.current)
          // rAF-deadline instead of setTimeout: background-tab timer throttling
          // was delaying the afterglow by ~900 ms in CI; a deadline checked on
          // the animation frame stays within one frame of the target.
          neutralDeadlineRef.current = performance.now() + 1200
        },
      })
      playerRef.current = player
      player.start()
      setSpeech(player.snapshot)
      return
    }

    const player = playerRef.current
    if (typeof player.updateText === 'function') player.updateText(text, plan)
    else player.setText(text, plan)
  }, [status, live.text, live.seq])

  // S6b: tool/call and tool/result feed the event bridge, which owns the
  // 开工/思考/完成 reactions and their rate limits (events.js). The store's `at`
  // is an event timestamp of unknown units, so the bridge stamps Date.now().
  React.useEffect(() => {
    if (!tool?.type) return
    const bridge = bridgeRef.current
    if (!bridge) return
    bridge.feed({ type: tool.type, name: tool.name || '' })
    drainEventBridge()
  }, [tool.seq, tool.type, tool.name, drainEventBridge])

  // S6b: a settled turn is one `turn/end` feed (`live.done` is the live-text
  // alias). `done` stays true for every later event of the same turn, so the
  // gate keeps it to one feed — no duplicate 完成 notice / nod.
  React.useEffect(() => {
    const gate = turnEndGateRef.current
    if (!gate) return
    if (live.companion) return
    if (!live.done) {
      gate.feed({ sessionId: live.sessionId, done: false })
      return
    }
    if (status !== 'ready') return
    if (!gate.feed({ sessionId: live.sessionId, done: true })) return
    bridgeRef.current?.feed({ type: 'turn/end' })
    drainEventBridge()
  }, [status, live.done, live.seq, live.sessionId, drainEventBridge])

  // v3 performance context: user turn -> thinking, streaming -> speaking,
  // settle -> idle. The engine uses it for the gaze look; face/body recipes come
  // from Behavior + the speaking director.
  React.useEffect(() => {
    if (status !== 'ready') return
    const r = rendererRef.current
    if (!r?.setPerformanceContext) return
    if (companionLine) {
      // R10 M1 §6 / H8: the companion/test line arrives already settled
      // (`done:true`); keep the speaking posture for as long as its bubble is
      // displayed instead of dropping straight back to idle.
      r.setPerformanceContext(bubbleVisible ? 'speaking' : 'idle')
      return
    }
    if (live.done) r.setPerformanceContext('idle')
    else if (live.text) r.setPerformanceContext('speaking')
    else if (live.lastType === 'user/message' || live.lastType === 'turn/start') r.setPerformanceContext('thinking')
  }, [status, live.lastType, live.text, live.done, companionLine, bubbleVisible])

  // Manual tool cue still works (debug/manual override), but normal chat is
  // driven by the speech player above.
  // DSH can hand back the same projection object mutated in place, which makes
  // an object-identity effect dependency miss the accepted cue. Depend on the
  // primitive cue identity instead.
  const acceptedCue = projection?.lastAccepted || null
  const acceptedCueKey = acceptedCue
    ? `${projection?.cueCount}:${acceptedCue.at}:${acceptedCue.emotion}:${acceptedCue.outfit}`
    : ''
  React.useEffect(() => {
    const cue = projection?.lastAccepted || projection?.lastCue || null
    if (!cue) return
    const key = `${projection.cueCount}:${cue.at}:${cue.emotion}:${cue.outfit}`
    const dbgEl = typeof document !== 'undefined' ? document.getElementById('live2d-fatfish-stage') : null
    if (dbgEl) dbgEl.dataset.manualDebug = 'run:' + key
    if (manualCueRef.current === key) return
    manualCueRef.current = key
    window.clearTimeout(neutralTimerRef.current)
    neutralDeadlineRef.current = 0
    manualUntilRef.current = performance.now() + 9000
    try { rendererRef.current?.apply(cue) } catch (error) {
      if (dbgEl) dbgEl.dataset.manualDebug = 'apply-error:' + String(error?.message || error)
    }
    setManualCue(cue)
    neutralTimerRef.current = window.setTimeout(() => {
      if (playerRef.current && !playerRef.current.snapshot.done) return
      rendererRef.current?.neutral()
      setManualCue(null)
      neutralCountRef.current += 1
      setNeutralCount(neutralCountRef.current)
    }, 9000)
  }, [acceptedCueKey])

  // Session switch: cancel old speech, clear bubble, neutral face.
  React.useEffect(() => {
    if (!sessionId) return
    plannerRef.current.controller?.abort()
    playerRef.current?.cancel()
    playerRef.current = null
    window.clearTimeout(hideTimerRef.current)
    window.clearTimeout(neutralTimerRef.current)
    window.clearTimeout(noticeTimerRef.current)
    neutralDeadlineRef.current = 0
    manualUntilRef.current = 0
    try { voicePlayerRef.current?.stop?.('session-switch') } catch {}
    voicePlayerRef.current = null
    setNotice(null)
    setSpeech(null)
    bubbleVisibleRef.current = false
    bubbleShownAtRef.current = 0
    setBubbleVisible(false)
    setAutoCue(null)
    setAutoCueCount(0)
    setPlanSource('rules')
    // S6b: a new session starts a fresh turn — forget the open turn, cooldowns,
    // the turn-end edge and the spoken-nod clocks.
    setCompanionLive(null)
    bridgeRef.current?.reset()
    turnEndGateRef.current?.reset()
    speakingDirectorRef.current?.reset()
    rendererRef.current?.neutral()
    return () => window.clearTimeout(hideTimerRef.current)
  }, [sessionId])

  // Optional Host LLM director: only after the reply settles, never on the
  // critical path. The rules player is already running; a valid plan replaces
  // the remaining beats; a failure leaves the rules plan untouched.
  React.useEffect(() => {
    if (live.companion) return
    if (!live.done || status !== 'ready' || !live.text.trim() || !sessionId) return
    const text = bubbleText(live.text)
    if (!text || text.length < 12) return
    // The desktop host already planned this line over SSE; fetching the Web
    // planner again would race a second plan onto the same player.
    if (live.plan && typeof live.plan === 'object') {
      setPlanSource(typeof live.planSource === 'string' ? live.planSource : 'host')
      return
    }
    const key = `${sessionId}:${live.seq}:${text.length}`
    if (plannerRef.current.key === key) return
    plannerRef.current.key = key
    plannerRef.current.controller?.abort()
    const controller = new AbortController()
    plannerRef.current.controller = controller
    fetch('/api/live2d-fatfish?op=plan', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text, sessionId }),
      signal: controller.signal,
    })
      .then(response => response.ok ? response.json() : null)
      .then(result => {
        if (!result || controller.signal.aborted) return
        const source = result.planSource === 'llm' ? 'llm' : 'rules'
        setPlanSource(source)
        const plan = result.plan || result.rules
        if (plan && playerRef.current) {
          const player = playerRef.current
          if (player.text === text) player.setPlan(plan)
          else player.updateText(text, plan)
        }
      })
      .catch(() => {})
    return () => controller.abort()
  }, [live.done, live.seq, live.text, status, sessionId])

  const onEnterControls = () => {
    window.clearTimeout(controlsTimerRef.current)
    setControls(true)
  }
  const onLeaveControls = () => {
    window.clearTimeout(controlsTimerRef.current)
    controlsTimerRef.current = window.setTimeout(() => setControls(false), 900)
  }

  const bubble = speech && bubbleVisible
    ? React.createElement(SpeechBubble, {
      text: speech.visibleText,
      visible: speech.visibleText,
      anchor,
      done: speech.done,
      theme: 'auto',
      onSkip: () => {
        playerRef.current?.skip()
        setSpeech(playerRef.current?.snapshot || speech)
      },
    })
    : notice
      ? React.createElement(SpeechBubble, {
        text: notice.text,
        visible: notice.text,
        anchor,
        done: true,
        theme: 'auto',
        onSkip: () => setNotice(null),
      })
      : null

  return React.createElement(
    React.Fragment,
    null,
    React.createElement('div', {
      id: 'live2d-fatfish-stage',
      ref: stageElRef,
      'data-testid': 'live2d-fatfish-stage',
      'data-status': status,
      'data-session': sessionId || '',
      'data-scale': String(stage.scale),
      'data-x': String(stage.x),
      'data-y': String(stage.y),
      'data-visible-chars': String(speech?.charIndex || 0),
      'data-speech-done': String(!!speech?.done),
      'data-cue': manualCue ? JSON.stringify(manualCue) : '',
      'data-auto-cue': autoCue ? JSON.stringify(autoCue) : '',
      'data-auto-cue-count': String(autoCueCount),
      'data-neutral-count': String(neutralCount),
      'data-neutral-delay': String(neutralDelay),
      'data-plan-source': planSource,
      'data-cue-count': String(projection?.cueCount || 0),
      'data-projection': projection ? JSON.stringify(projection) : '',
      'data-accepted-cue-key': acceptedCueKey,
      'data-live-supported': String(live.supported !== false),
      'data-panel': panel || '',
      'data-notice': notice ? notice.source : '',
      'data-tap-count': String(tapCount),
      'data-last-tap-region': lastTapRegion,
      'data-idle-count': String(idleCount),
      'data-idle-enabled': String(idleEnabled),
      'data-companion': companionLive ? 'speech' : (companionState.status || 'idle'),
      'data-voice-mode': voiceMode,
      'data-voice-demo': voiceDemo,
      'data-motion-v3': 'true',
      'data-fill': String(fill),
      'data-desktop': String(desktop),
      'data-fps-cap': String(fpsCap),
      style: {
        ...stage.style,
        zIndex: 1,
        opacity: hidden ? 0 : 1,
        transition: 'opacity 180ms ease',
      },
    },
      React.createElement('div', {
        ref: hostRef,
        'aria-label': '大肥鱼 Live2D 舞台',
        role: 'img',
        style: {
          ...layout.hostStyle,
          ...stage.innerStyle,
          outline: stage.adjusting ? '1px dashed #7fb6ff88' : 'none',
          outlineOffset: 6,
        },
      }),
      // B1: desktop hides the adjust grip; the shell moves the window and the
      // desktop page owns the zoom, so there is nothing to nudge by hand.
      layout.showGrip ? React.createElement('button', {
        type: 'button',
        'data-testid': 'live2d-grip',
        'aria-label': '拖动大肥鱼',
        title: '拖动大肥鱼',
        onPointerEnter: onEnterControls,
        onPointerLeave: onLeaveControls,
        onClick: () => setControls(value => !value),
        style: {
          position: 'absolute', right: 28, bottom: 28, width: 22, height: 22,
          borderRadius: 99, border: '1px solid #ffffff33', background: '#101a2b88',
          color: '#dcecff', cursor: 'grab', pointerEvents: 'auto', zIndex: 2,
          opacity: 0.45,
        },
      }, '⋮') : null,
    ),
    bubble,
    emojiBubble && anchor
      ? React.createElement('div', {
          'data-testid': 'live2d-emoji-bubble',
          'aria-hidden': 'true',
          style: {
            position: 'fixed',
            left: anchor.x,
            top: anchor.y,
            transform: 'translate(-50%, -110%)',
            padding: '4px 10px',
            borderRadius: 999,
            background: 'rgba(16, 26, 43, 0.82)',
            border: '1px solid rgba(180, 215, 255, 0.35)',
            color: '#eaf4ff',
            fontSize: 26,
            lineHeight: 1.2,
            fontWeight: 600,
            pointerEvents: 'none',
            zIndex: 4,
            textShadow: '0 1px 6px rgba(0,0,0,0.5)',
          },
        }, emojiBubble.symbol)
      : null,
    // B1 desktop: no toolbar / memory / screen / voice entries. The desktop
    // shell's tray owns those; keeping them would add dead UI to the bbox window.
    layout.showToolbar ? React.createElement(Toolbar, {
      stage, hidden, setHidden, controls, panel, setPanel,
      idleEnabled,
      onToggleIdle: () => setIdleEnabled(value => !value),
      onVoiceDemo: () => { setPanel(null); playVoiceDemo() },
      onEnter: onEnterControls, onLeave: onLeaveControls,
    }) : null,
    layout.showPanels ? React.createElement(MemoryPanel, {
      open: panel === 'memory',
      onClose: () => setPanel(null),
    }) : null,
    layout.showPanels ? React.createElement(CompanionPanel, {
      open: panel === 'companion',
      onClose: () => setPanel(null),
    }) : null,
    layout.showPanels && panel === 'voice' ? React.createElement('div', {
      'data-testid': 'live2d-voice-host',
      style: { position: 'fixed', right: 408, top: 18, width: 352, zIndex: 4, pointerEvents: 'auto' },
    },
      React.createElement('button', {
        type: 'button', 'aria-label': '关闭声音面板', onClick: () => setPanel(null),
        style: { position: 'absolute', right: 8, top: 6, zIndex: 2, padding: '1px 7px', borderRadius: 8, border: '1px solid #ffffff2e', background: '#15243a', color: '#dcecff', cursor: 'pointer' },
      }, '×'),
      React.createElement(VoicePanel, {
        endpoint: '/api/live2d-fatfish',
        mode: voiceMode,
        onModeChange: mode => {
          setVoiceMode(mode)
          try { writeVoiceMode(window.localStorage, mode) } catch {}
        },
      })) : null,
    // R10 P2-C: the desktop panel lives in this page (never a second window).
    // M6: the offline page has no host data to show, so the panel stays closed.
    panelOpen && desktop && !offline
      ? React.createElement(DesktopCallPanel, { poll: sessionStatus, onClose: onPanelClose })
      : null,
    debugHud ? React.createElement('pre', {
      ref: hudRef,
      'data-testid': 'live2d-debug-hud',
      style: {
        position: 'fixed', left: 12, bottom: 12, zIndex: 6, margin: 0, padding: '8px 10px',
        borderRadius: 10, background: '#06101ce6', border: '1px solid #ffffff22',
        color: '#9fe7ff', font: '11px/1.5 ui-monospace, SFMono-Regular, monospace',
        pointerEvents: 'none', whiteSpace: 'pre-wrap', maxWidth: 600,
      },
    }, 'debug hud loading…') : null,
    error ? React.createElement('div', {
      role: 'alert',
      style: {
        position: 'fixed', right: 18, bottom: 18, zIndex: 4,
        color: '#ffb4ad', background: '#2a0f12dd', border: '1px solid #ff8a8044',
        borderRadius: 10, padding: '7px 10px', font: '12px/1.4 monospace',
      },
    }, error) : null,
  )
}

function apply(ctx, config) {
  const perf = perfFromConfig(config || {})
  // §companion2.0: auto-bind pins the bound session through this context.
  companionClientCtx = ctx || null
  // B3: pin her Session by default; pinning the bound chat only on request.
  const companionConfig = config && config.companion && typeof config.companion === 'object' ? config.companion : {}
  pinBoundSessionEnabled = companionConfig.pinBoundSession === true
  pinCompanionSessionEnabled = companionConfig.pinCompanionSession !== false
  // W2 (`stage.surface`): `web` (the default, and the pre-W2 behaviour) mounts
  // the stage inside the DSH Web UI. Any other surface means the desktop shell
  // owns the fish, so the Web overlay is not registered at all.
  const surface = config && config.stage && typeof config.stage.surface === 'string'
    ? config.stage.surface
    : 'web'
  if (surface === 'web') {
    // AC6: when the desktop pet holds the host SSE stream, the in-page overlay
    // yields (returns null) so only the desktop fish is visible; it comes back
    // as soon as the desktop client goes away. `desktop.hideWebSurface: false`
    // disables the handover and never polls.
    const hideWebSurface = shouldHideWebSurface(config)
    const desktopPresence = createDesktopPresencePoll({ enabled: hideWebSurface })
    if (hideWebSurface) desktopPresence.start()
    if (hideWebSurface && typeof ctx.effect === 'function') {
      try {
        ctx.effect(() => () => desktopPresence.stop(), 'live2d web overlay handover poll')
      } catch {
        /* a bare client runtime may not expose effect */
      }
    }
    ctx.slots.inject('shell.overlay', () => ctx.slots.register(
      { name: 'shell.overlay', id: 'live2d-fatfish', order: 40 },
      function StageSafe(props) {
        const desktopConnected = React.useSyncExternalStore(
          desktopPresence.subscribe,
          () => desktopPresence.connected,
          () => false,
        )
        // While the first status probe is in flight (enabled handover only),
        // stay hidden instead of flashing a duplicate fish that disappears.
        const desktopKnown = React.useSyncExternalStore(
          desktopPresence.subscribe,
          () => desktopPresence.known,
          () => true,
        )
        if (!shouldRenderWebOverlay({ desktopConnected, desktopKnown })) return null
        const cap = Number(props && props.fpsCap)
        return React.createElement(StageBoundary, null, React.createElement(Stage, {
          ...props,
          fpsCap: Number.isFinite(cap) && cap > 0 ? cap : perf.activeFPS,
        }))
      },
    ))
  }
  ctx.slots.inject('conversation.session.header.actions', () => ctx.slots.register(
    {
      name: 'conversation.session.header.actions',
      id: 'live2d-fatfish-active',
      order: -100,
      inject: () => ({ sessions: ctx.sessions }),
    },
    SessionBridge,
  ))
  // R10 P2 (§P2-A): session-row badges, the call page and the compact HUD.
  registerCompanionSlots(ctx, { poll: sessionStatus, pinBoundSession: pinBoundSessionEnabled })
}

// The desktop-stage IIFE banner defines a free `exports` pointing at
// `window.__FATFISH_DESKTOP_EXPORTS__`; the DSH `__ModuleLoader__` wrapper uses
// the ESM exports below. Guarding keeps this module importable from a Node test.
if (typeof exports === 'object' && exports) {
  exports.apply = apply
  exports.inject = inject
  // W2: exported for the desktop page/tests; the DSH bundle still wires `apply`.
  exports.Stage = Stage
  exports.Stores = { activeSession, liveText, toolActivity }
}

export { apply, inject, Stage }
export const Stores = { activeSession, liveText, toolActivity }
