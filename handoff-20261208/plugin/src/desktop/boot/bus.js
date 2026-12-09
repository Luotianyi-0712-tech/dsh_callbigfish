/**
 * W6 · boot subsystem: host SSE bus.
 *
 * Moved verbatim out of `desktop-stage.js:2417-2617` (W6 Step 5). The bus is
 * the page's event source (hello/text/speech/cue/call/turn/plan/notices); it
 * also owns the reconnect/401 probe and the HUD's fallback-poll handoff.
 */
import { FORCE_MASK_DELAY_MS, STREAM_URL } from '../pure/constants.js'

export function createBus(ctx, api) {
  const { win, doc, now, handle, state } = ctx

  /* ---------------- host bus ---------------- */

  async function startBus() {
    let createBusClient = null
    try {
      ({ createBusClient } = await import('../../bus-client.js'))
    } catch (error) {
      api.showError({
        key: 'bus',
        title: '事件流模块加载失败',
        message: `bus-client.js 加载失败：${String(error?.message || error)}`,
      })
      return null
    }
    if (typeof createBusClient !== 'function') {
      api.showError({ key: 'bus', title: '事件流模块缺失', message: 'bus-client.js 没有导出 createBusClient。' })
      return null
    }
    const bus = createBusClient({ url: STREAM_URL, logger: win.console })
    state.bus = bus
    handle.bus = bus
    let openedOnce = false
    let sseErrors = 0

    bus.on('status', async ({ status, error }) => {
      handle.busStatus = status
      doc.documentElement.dataset.fatfishBus = status
      // Companion 2.0: without the SSE bus the HUD falls back to the 1 Hz
      // `GET /desktop/live2d/call` poll; an open bus owns the call clock again.
      api.ensureCallPoll()
      if (status === 'open') {
        openedOnce = true
        sseErrors = 0
        api.clearError('sse')
        api.setStatus('')
        void api.startCursorBridge()
      } else if (status === 'unsupported') {
        api.showError({
          key: 'sse',
          title: '事件流不可用',
          message: '当前 WebView 不支持 EventSource，无法接收宿主的对话/演出事件。',
          hint: '升级 WebView2 运行时；舞台本地互动仍可工作。',
        })
      } else if (status === 'error' || status === 'reconnecting') {
        if (!state.reauthDead) {
          // EventSource does not expose the HTTP status. Probe /info: only a
          // 401 means the bind cookie expired and a silent re-auth can help.
          const infoStatus = await api.probeInfoStatus()
          if (infoStatus === 401) {
            const renewed = await api.reauthenticate('SSE /stream 401')
            if (renewed) {
              api.setStatus('绑定已续期，重连事件流…', 'info', 3000)
              try {
                bus?.close?.()
                bus?.connect?.()
              } catch {}
            }
            return
          }
        }
        if (openedOnce) {
          api.setStatus('事件流重连中…', 'warn')
          return
        }
        sseErrors += 1
        if (sseErrors >= 2) {
          api.showError({
            key: 'sse',
            title: '事件流断开',
            message: `无法连接宿主事件流（SSE）：${error || status}。`,
            hint: '确认 host 在线且 cookie 未失效；点击重试会重新连接（恢复后也会自动重连）。',
            soft: () => {
              api.clearError('sse')
              try { bus?.connect?.() } catch {}
            },
          })
        } else {
          api.setStatus('连接事件流…', 'warn')
        }
      }
    })
    bus.on('hello', data => {
      const id = typeof data?.sessionId === 'string' && data.sessionId
        ? data.sessionId
        : typeof data?.hostId === 'string' ? data.hostId : null
      if (id) {
        state.sessionId = id
        handle.sessionId = id
        state.liveState.sessionId = id
        try { state.Stores?.activeSession?.set?.(id) } catch {}
        try { state.Stores?.liveText?.set?.({ ...state.liveState }) } catch {}
        doc.documentElement.dataset.fatfishSession = id
      }
      const snapshot = data?.state && typeof data.state === 'object' ? data.state : {}
      if (snapshot.lastCue && typeof snapshot.lastCue === 'object') api.applyCueToStore(snapshot.lastCue)
      // Companion 2.0: the hello snapshot carries the last call, so a page that
      // reconnects mid-call shows the running timer immediately instead of
      // waiting for the next (change-only) `call` frame.
      const helloCall = snapshot.call && typeof snapshot.call === 'object' ? snapshot.call : null
      if (helloCall) {
        handle.lastCall = helloCall
        handle.callSource = 'hello'
        handle.callAt = now()
        api.mirrorCallDataset(helloCall)
      }
      const speech = snapshot.speech && typeof snapshot.speech === 'object' ? snapshot.speech : null
      if (speech && typeof speech.text === 'string' && speech.text) {
        api.setLive({
          text: speech.text,
          done: speech.done !== false,
          lastType: 'hello',
          companion: speech.companion === true || speech.source === 'companion' || speech.source === 'test',
          source: typeof speech.source === 'string' ? speech.source : null,
        })
        api.exposeLastText(speech.text, now())
      }
      state.lastActivityAt = now()
      api.clearError('sse')
      api.setStatus('')
    })
    bus.on('plan', data => {
      // stage-director attaches the plan (and its source) just before the
      // settle text frame; remember the source for the next text update.
      if (typeof data?.planSource === 'string') handle.lastPlanSource = data.planSource
    })
    bus.on('text', ({ text, done, plan, companion, source }) => {
      const value = typeof text === 'string' ? text : ''
      const at = now()
      handle.textFrames += 1
      handle.lastTextAt = at
      handle.lastTextLen = value.length
      const hostPlan = plan && typeof plan === 'object' ? plan : null
      // §6: a companion/test line is flagged so the stage keeps the speaking
      // posture while the bubble is displayed (H8).
      const isCompanion = companion === true || source === 'companion' || source === 'test'
      api.setLive({
        text: value,
        done: done !== false,
        lastType: 'speech',
        plan: hostPlan,
        planSource: hostPlan ? (handle.lastPlanSource || 'host') : null,
        companion: isCompanion,
        source: typeof source === 'string' ? source : null,
      })
      if (value) api.exposeLastText(value, at)
      state.lastActivityAt = at
      api.syncFps()
    })
    bus.on('speech', data => {
      handle.lastSpeechPhase = typeof data?.phase === 'string' ? data.phase : ''
      state.lastActivityAt = now()
      if (data?.phase === 'start') {
        api.setLive({
          text: typeof data.text === 'string' ? data.text : '',
          done: false,
          lastType: 'speech',
          companion: data.companion === true || data.source === 'companion' || data.source === 'test',
          source: typeof data.source === 'string' ? data.source : null,
        })
      }
    })
    bus.on('cue', cue => {
      api.applyCueToStore(cue)
      state.lastActivityAt = now()
      if (cue?.outfit && cue.outfit !== 'keep') api.requestForceMask(FORCE_MASK_DELAY_MS)
      api.syncFps()
    })
    bus.on('call', call => {
      // P2-B: the host is the clock; just mirror the state for the panel/HUD.
      if (!call || typeof call !== 'object') return
      handle.lastCall = call
      api.autoShowForCall(call)
      handle.callSource = 'bus'
      handle.callAt = now()
      state.lastActivityAt = now()
      api.mirrorCallDataset(call)
      api.renderStage()
    })
    bus.on('screen.state', data => {
      // R10: mirror the owner's screen-observation toggle for diagnostics.
      handle.screenEnabled = data?.enabled !== false
      doc.documentElement.dataset.fatfishScreen = handle.screenEnabled ? 'on' : 'off'
      state.lastActivityAt = now()
    })
    bus.on('notice', () => { state.lastActivityAt = now() })
    bus.on('interaction', () => { state.lastActivityAt = now() })
    bus.on('turn', data => {
      state.lastActivityAt = now()
      if (data?.phase === 'start') {
        handle.lastPlanSource = null
        api.setLive({ text: '', done: false, lastType: 'turn/start', plan: null, planSource: null })
      }
    })
    bus.connect()
    return bus
  }

  return { startBus }
}
