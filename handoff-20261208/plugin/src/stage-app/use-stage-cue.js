/**
 * Stage · cue layer (W7 split of src/client.js).
 *
 * Owns what she plays: the derived view-model (layout / perf / debug switches),
 * the cue + notice state, the event appliers (interaction / behavior / bridge),
 * the tapped/stroked line table, the projection cue effect, the session-switch
 * reset and the optional Host LLM director.
 */
const REACT_STUB = { createElement: () => null, Component: class Component {}, Fragment: 'Fragment' }
const React = (typeof require === 'function' ? require('react') : null) || REACT_STUB

import { interactionCallsFor, interactionLineFor, pickNamedContent, stageLayout } from '../stage.js'
import { createExpressionStore } from '../motion/v3/index.js'
import { createInteraction } from '../motion/v3/interaction.js'
import { createContent } from '../motion/v3/content.js'
import { createEventBridge, createTurnEndGate, noticeLineFor } from '../motion/v3/events.js'
import { createSpeakingDirector } from '../motion/v3/speaking-director.js'
import { readVoiceMode } from '../voice-mode.js'
import { bubbleText } from './use-stage-live.js'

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
export const DRAG_LINES = {
  drag: '呜哇——别晃啦，头都晕了…',
  stroke: '……嗯。',
}

/**
 * Cue state + event appliers (Stage lines 720-990, moved verbatim).
 */
export function useStageCue(liveApi, { fill = false, desktop = false } = {}) {
  const { rendererRef, setAutoCue, setAutoCueCount, setManualCue } = liveApi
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

  return {
    plannerRef, manualCueRef, manualUntilRef, idleTarget, controlsTimerRef, stageElRef,
    noticeTimerRef, behaviorRef, noticeRef, toolRef, lastSampleRef, hudRef, fpsRef,
    debugHud, perfMode, ignoreHidden, smallMode, layout,
    panel, setPanel, notice, setNotice, tapCount, setTapCount, lastTapRegion, setLastTapRegion,
    idleEnabled, setIdleEnabled, idleCount, setIdleCount, voiceMode, setVoiceMode,
    voicePlayerRef, voiceDemo, setVoiceDemo, moodStoreRef, performanceHandlerRef,
    interactionRef, contentRef, bridgeRef, turnEndGateRef, speakingDirectorRef,
    strokeRef, strokeBlushTimerRef, loadingTimerRef, emojiBubble, setEmojiBubble, emojiTimerRef,
    showEmoji, showNotice, showInteractionLine,
    applyInteractionEvents, applyBehaviorEvents, applyBridgeEvents, drainEventBridge,
  }
}

/**
 * Projection cue -> renderer, session-switch reset, Host LLM director (Stage
 * lines 1652-1756, moved verbatim).
 */
export function useStageDirect(liveApi, cueApi) {
  const {
    projection, playerRef, rendererRef, setManualCue, neutralTimerRef, neutralDeadlineRef,
    neutralCountRef, setNeutralCount, setPlanSource, setSpeech, bubbleVisibleRef,
    bubbleShownAtRef, setBubbleVisible, setAutoCue, setAutoCueCount, setCompanionLive,
    hideTimerRef, sessionId, live, status,
  } = liveApi
  const {
    plannerRef, manualCueRef, manualUntilRef, bridgeRef, turnEndGateRef, speakingDirectorRef,
    voicePlayerRef, setNotice, noticeTimerRef,
  } = cueApi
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

  return { acceptedCueKey }
}
