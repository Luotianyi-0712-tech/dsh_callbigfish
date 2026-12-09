/**
 * Stage · clock layer (W7 split of src/client.js).
 *
 * Owns every repeating clock: the 1 Hz behavior tick, the unmount cleanup, the
 * debug surface, the renderer lifecycle, the rAF speech/neutral clock and the
 * pause / fps knobs. Moved verbatim from client.js.
 */
const REACT_STUB = { createElement: () => null, Component: class Component {}, Fragment: 'Fragment' }
const React = (typeof require === 'function' ? require('react') : null) || REACT_STUB

import { createRenderer, regionAt } from '../renderer.js'
import { readReducedMotion } from '../motion/v3/tempo.js'
import { createBehavior } from '../motion/v3/behavior.js'
import { strokeTierFor } from '../stage.js'

/**
 * Behavior tick + unmount cleanup (Stage lines 1239-1294, moved verbatim).
 */
export function useStageRhythm(liveApi, cueApi) {
  const {
    status, tool, playerRef, companionPollRef, companionBusyUntilRef,
  } = liveApi
  const {
    notice, noticeRef, toolRef, behaviorRef, interactionRef, idleEnabled, ignoreHidden,
    applyBehaviorEvents, applyInteractionEvents, drainEventBridge,
    noticeTimerRef, strokeBlushTimerRef, loadingTimerRef, voicePlayerRef,
  } = cueApi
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
}

/**
 * Debug surface, renderer lifecycle, rAF clock, pause + fps (Stage lines
 * 1296-1548, moved verbatim).
 */
export function useStageRender(liveApi, cueApi, { modelUrl = null, coreUrl = null, maxRenderDpr = 0, fpsCap = 0 } = {}) {
  const {
    status, setStatus, setError, shellPaused, setShellPaused,
    hostRef, rendererRef, playerRef, rafRef, lastFrameRef, engineErrorRef,
    hideTimerRef, neutralTimerRef, neutralDeadlineRef, companionPollRef,
    companionLineRef, bubbleVisibleRef, neutralCountRef, setNeutralCount, setNeutralDelay,
    doneAtRef, pausedRef, setAutoCue, setAutoCueCount,
  } = liveApi
  const {
    perfMode, voicePlayerRef, moodStoreRef, performanceHandlerRef, behaviorRef,
    interactionRef, contentRef, controlsTimerRef, manualUntilRef, speakingDirectorRef,
    fpsRef, stageElRef, hudRef, lastSampleRef,
  } = cueApi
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
      maxRenderDpr: Number(maxRenderDpr) > 0 ? Number(maxRenderDpr) : undefined,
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
}
