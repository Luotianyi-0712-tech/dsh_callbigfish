/**
 * N4 · DSH Web client half — facade over src/stage-app/ (W7).
 *
 * The Stage itself lives in src/stage-app/ (use-stage-live / use-stage-cue /
 * use-stage-loop / use-stage-bridge / Stage). What stays here is the DSH plugin
 * wiring: the session bridge, the Web overlay registration (apply), the desktop
 * handover decision, and the companion-overlay pure helpers that the tests and
 * the desktop page import from this module (re-exported from the split, so the
 * public export list is unchanged).
 *
 * React resolves lazily (same pattern as bubble.js): the Node test imports the
 * pure helpers without a DOM. The desktop-stage IIFE banner still provides the
 * real require('react'), and the free exports block at the bottom is what the
 * desktop page reads from the bundle.
 */
const REACT_STUB = { createElement: () => null, Component: class Component {}, Fragment: 'Fragment' }
const React = (typeof require === 'function' ? require('react') : null) || REACT_STUB

import { useSessionLiveText, toolEventsOf } from './live-text.js'
import { perfFromConfig } from './perf.js'
import { createDesktopPresencePoll, shouldHideWebSurface } from './desktop-presence.js'
import { createSessionAutoBind, createSessionStatusPoll } from './session-status.js'
import { registerCompanionSlots } from './companion-ui.js'
import { Stage } from './stage-app/Stage.js'
import {
  activeSession, liveText, toolActivity, pinCompanionSession, configureCompanionPin,
} from './stage-app/use-stage-live.js'

// The 10 named companion helpers keep their old import path: this module.
export {
  COMPANION_SPEECH_WINDOW_MS, BUBBLE_MIN_VISIBLE_MS, companionSpeechDecision, companionLiveOf,
  isCompanionLine, bubbleHoldRemaining, shouldPinCompanionSession,
} from './stage-app/use-stage-live.js'
export {
  COMPANION_POLL_INTERVAL_MS, COMPANION_STATE_URL, createCompanionPoll,
} from './stage-app/use-stage-bridge.js'

const inject = ['slots', 'sessions']

/* ------------------------------------------------------------------ */
/* session + live-text stores (written here, read by the Stage)         */
/* ------------------------------------------------------------------ */

// R10 P2: one 1 Hz session/call poll shared by every badge/HUD/panel surface.
const sessionStatus = createSessionStatusPoll()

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

/* ------------------------------------------------------------------ */
/* Web overlay handover (AC9)                                          */
/* ------------------------------------------------------------------ */

/**
 * Handover decision for the Web overlay (AC9): a connected desktop pet owns the
 * stage, and until the first desktop probe resolves the overlay stays hidden so
 * two fish never flash on screen.
 */
export function shouldRenderWebOverlay({ desktopConnected = false, desktopKnown = true } = {}) {
  return !desktopConnected && desktopKnown
}

/* ------------------------------------------------------------------ */
/* DSH slot wiring                                                     */
/* ------------------------------------------------------------------ */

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

function apply(ctx, config) {
  const perf = perfFromConfig(config || {})
  // §companion2.0: auto-bind pins the bound session through this context.
  // B3: pin her Session by default; pinning the bound chat only on request.
  const companionConfig = config && config.companion && typeof config.companion === 'object' ? config.companion : {}
  pinBoundSessionEnabled = companionConfig.pinBoundSession === true
  configureCompanionPin({ ctx: ctx || null, pinCompanionSession: companionConfig.pinCompanionSession !== false })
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
