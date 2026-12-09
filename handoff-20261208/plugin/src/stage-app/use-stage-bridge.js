/**
 * Stage · bridge layer (W7 split of src/client.js).
 *
 * Everything that adapts an external event source into stage actions: the P2
 * companion-state poll (host HTTP), the voice-clip demo, the pointer gestures
 * from stage.js and the tool/turn/performance-context feeds. Moved verbatim.
 */
const REACT_STUB = { createElement: () => null, Component: class Component {}, Fragment: 'Fragment' }
const React = (typeof require === 'function' ? require('react') : null) || REACT_STUB

import {
  useStageTransform, useGaze, useBubbleAnchor, useTapInteraction,
  useHeadStroke, useHoverZone, strokeTierFor, interactionLineFor,
} from '../stage.js'
import { SpeechPlayer, planFromRules } from '../speech.js'
import { createVoicePlayer } from '../../voice/player.js'
import { DRAG_LINES } from './use-stage-cue.js'
import { COMPANION_STATE_URL } from './constants.js'

/* ------------------------------------------------------------------ */
/* P2 companion-state poll (§12)                                        */
/* ------------------------------------------------------------------ */

/** 1 s poll cadence for op=companion-state (frozen §12). */
export const COMPANION_POLL_INTERVAL_MS = 1000
/** Poll URL is single-sourced in `constants.js` (W10); re-exported for client/tests. */
export { COMPANION_STATE_URL }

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
 * Voice-clip demo + mask reader (Stage lines 1080-1158, moved verbatim).
 */
export function useStageVoiceDemo(liveApi, cueApi) {
  const { rendererRef, playerRef, setSpeech, setError, setAutoCue, setAutoCueCount, setManualCue, showBubble, hideBubbleAfter } = liveApi
  const { voicePlayerRef, setVoiceDemo } = cueApi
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

  return { playVoiceDemo, getMask }
}

/**
 * Pointer gestures from stage.js (Stage lines 1159-1237, moved verbatim).
 */
export function useStageGestures(liveApi, cueApi, voiceApi, { desktop = false, onWindowDrag = null } = {}) {
  const { hostRef, rendererRef, dragGateRef, hidden, status } = liveApi
  const {
    idleTarget, interactionRef, contentRef, behaviorRef, strokeRef, strokeBlushTimerRef,
    applyInteractionEvents, showNotice, showInteractionLine, setTapCount, setLastTapRegion,
  } = cueApi
  const { getMask } = voiceApi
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

  return { stage, anchor, onHoverZone }
}

/**
 * Tool / turn-end / performance-context feeds (Stage lines 1605-1650, moved
 * verbatim).
 */
export function useStageBridge(liveApi, cueApi) {
  const { tool, live, status, rendererRef, companionLine, bubbleVisible } = liveApi
  const { bridgeRef, turnEndGateRef, drainEventBridge } = cueApi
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
}
