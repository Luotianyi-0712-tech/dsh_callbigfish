/**
 * Stage · live layer (W7 split of src/client.js).
 *
 * Owns "what is on stage right now": the Session / live-text / tool stores the
 * Stage subscribes to, the companion pin wiring, the AC9 companion-speech
 * decision helpers, the 4 s bubble floor, the bubble lifecycle and the
 * live-text → plan → player pipeline.
 *
 * Every block below is a verbatim move out of client.js (hook order and effect
 * dependency arrays unchanged). React resolves lazily, exactly like the old
 * file did, so the Node tests still import the pure helpers without a DOM.
 */
const REACT_STUB = { createElement: () => null, Component: class Component {}, Fragment: 'Fragment' }
const React = (typeof require === 'function' ? require('react') : null) || REACT_STUB

import { createDragGate } from '../stage.js'
import { createCompanionPoll } from './use-stage-bridge.js'
import { SpeechPlayer, planFromRules } from '../speech.js'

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

export const activeSession = createStore(null)
export const liveText = createStore({ sessionId: null, text: '', done: false, seq: 0, supported: false })

// §companion2.0: the plugin context, captured so the companion can pin the
// bound session through `uiWorkspace.pinSession` (best-effort, never blocking).
let companionClientCtx = null
// B3: the pin target is HER Session (`op=companion-state.sessionId`), not the
// bound chat. The old "pin the bound chat on bind" behaviour is opt-in now.
let pinCompanionSessionEnabled = true

/** apply() hands the plugin context + the companion.pinCompanionSession switch down. */
export function configureCompanionPin({ ctx = null, pinCompanionSession = true } = {}) {
  companionClientCtx = ctx || null
  pinCompanionSessionEnabled = pinCompanionSession !== false
}
export function pinCompanionSession(sessionId) {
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

export const toolActivity = createStore({ sessionId: null, seq: 0, type: null, name: '', at: 0 })

/* ------------------------------------------------------------------ */
/* P2 companion overlay (§12/AC9)                                      */
/* ------------------------------------------------------------------ */

/** A companion line is only shown when it is this fresh (§AC9). */
export const COMPANION_SPEECH_WINDOW_MS = 20_000
/** Poll URL is single-sourced in `constants.js` (W10). */
export { COMPANION_STATE_URL } from './constants.js'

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

/* ------------------------------------------------------------------ */
/* text helpers                                                        */
/* ------------------------------------------------------------------ */

export function bubbleText(raw) {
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
/* hooks                                                               */
/* ------------------------------------------------------------------ */

/**
 * Store subscription + Stage refs/state + the bubble lifecycle (Stage lines
 * 610-719, moved verbatim).
 */
export function useStageLive({ useSessions, source = null }) {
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

  return {
    activeId, baseLive, live, sessionId, projection, tool,
    companionPoll, companionPollRef, companionState, companionLive, setCompanionLive,
    companionLiveRef, companionBusyUntilRef, companionLine, companionLineRef,
    hostRef, rendererRef, playerRef, rafRef, lastFrameRef, engineErrorRef,
    hideTimerRef, neutralTimerRef, bubbleShownAtRef, bubbleVisibleRef, dragGateRef, pausedRef,
    status, setStatus, shellPaused, setShellPaused, error, setError,
    speech, setSpeech, bubbleVisible, setBubbleVisible, hidden, setHidden,
    controls, setControls, manualCue, setManualCue, autoCue, setAutoCue,
    autoCueCount, setAutoCueCount, neutralCount, setNeutralCount,
    neutralDelay, setNeutralDelay, planSource, setPlanSource,
    neutralCountRef, doneAtRef, neutralDeadlineRef,
    showBubble, hideBubbleAfter,
  }
}

/**
 * The five companion-overlay effects (Stage lines 992-1078): poll start/stop,
 * her Session pin, the typing DND producer, the accepted speech and the
 * main-turn takeover.
 */
export function useStageCompanion({
  source = null,
  desktop = false,
  baseLive,
  companionPoll,
  companionState,
  companionLiveRef,
  companionBusyUntilRef,
  rendererRef,
  setCompanionLive,
  setAutoCue,
  setAutoCueCount,
}) {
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
}

/**
 * Live text → plan → player (Stage lines 1550-1603). updateText keeps the
 * already-revealed prefix.
 */
export function useStageSpeech({
  status,
  live,
  showBubble,
  hideBubbleAfter,
  playerRef,
  setSpeech,
  rendererRef,
  setAutoCue,
  setAutoCueCount,
  setManualCue,
  doneAtRef,
  neutralTimerRef,
  neutralDeadlineRef,
  setPlanSource,
}) {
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
}
