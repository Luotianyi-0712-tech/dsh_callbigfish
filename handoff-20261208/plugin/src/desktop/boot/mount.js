/**
 * W6 · boot subsystem: companion bridge + mount/ready.
 *
 * Moved verbatim out of `desktop-stage.js:2618-2723 + 2778-2889` (W6 Step 5).
 * `mount()` owns the fixed 640×800×scale fit after the first real paint and
 * the 30 s ready timeout; the companion bridge is the screen-capture / SMTC /
 * DND glue that only exists when Tauri is present.
 */
import { createCompanionBridge } from '../pure.js'
import { FORCE_MASK_DELAY_MS, READY_TIMEOUT_MS, SMTC_POLL_MS } from '../pure/constants.js'

export function createMount(ctx, api) {
  const { win, doc, now, handle, state } = ctx

  /* ---------------- companion bridge (WP-D) ---------------- */

  /**
   * Screen-capture requests + SMTC music reporting. Both are best-effort:
   * without the Tauri bridge (plain-browser smoke) the bridge is simply not
   * started, and every invoke/fetch failure only logs a warning.
   */
  function startCompanionBridge() {
    if (state.companionBridge) return state.companionBridge
    if (!state.bus || !ctx.runtime.invoke) return null
    const active = () => !doc.hidden && handle.windowShown !== false
    state.companionBridge = createCompanionBridge({
      bus: state.bus,
      invoke: (command, args) => api.safeInvoke(command, args),
      fetchImpl: (url, init) => win.fetch(url, init),
      logger: win.console,
      intervalMs: SMTC_POLL_MS,
      setIntervalFn: (fn, ms) => win.setInterval(fn, ms),
      clearIntervalFn: id => win.clearInterval(id),
      isActive: active,
    })
    const sync = () => { state.companionBridge?.setActive(active()) }
    doc.addEventListener('visibilitychange', sync)
    win.addEventListener('fatfish-stage-pause', sync)
    state.companionBridge.start()
    sync()
    handle.companion = state.companionBridge
    return state.companionBridge
  }

  /* ---------------- mount + ready ---------------- */

  function waitForStageReady(timeoutMs = READY_TIMEOUT_MS) {
    return new Promise(resolve => {
      const started = now()
      const step = () => {
        const node = doc.getElementById('live2d-fatfish-stage')
        const status = node?.dataset?.status || ''
        if (status === 'ready') return resolve({ ok: true, node })
        if (status === 'error') return resolve({ ok: false, reason: 'error', node })
        if (now() - started >= timeoutMs) return resolve({ ok: false, reason: 'timeout', node })
        win.setTimeout(step, 200)
      }
      step()
    })
  }

  async function mount() {
    const compact = state.compact
    if (!ctx.domReady) {
      api.showError({ key: 'dom', title: '页面结构缺失', message: 'desktop-stage.html 缺少 #root 挂载点。' })
      return false
    }
    try {
      state.root = state.ReactDOM.createRoot(ctx.domReady)
    } catch (error) {
      api.showError({
        key: 'mount',
        title: '舞台挂载失败',
        message: String(error?.message || error),
        hint: 'React 18 的 createRoot 缺失或重复初始化。',
      })
      return false
    }
    api.renderStage()
    // The shell starts with `visible:false`; a hidden WebView2 may throttle
    // rAF/render, so waiting for `data-status=ready` before showing the window
    // can deadlock until the shell's 10 s fallback. Show it as soon as the page
    // is mounted (canvas needs the visible window to finish loading); this is
    // idempotent, so a later retry is harmless.
    handle.state = 'mounting'
    doc.documentElement.dataset.fatfishDesktop = 'mounting'
    // §4 belt & braces: the handshake returns the tier the shell persisted, so a
    // missed `fatfish://fps` emit cannot leave the page on the wrong cap.
    void api.safeInvoke('report_ready').then(result => {
      if (result && typeof result === 'object' && typeof result.fpsTier === 'string') {
        api.applyFpsPayload({ mode: 'tier', tier: result.fpsTier })
      }
    })
    const ready = await waitForStageReady()
    if (!ready.ok) {
      api.showError({
        key: 'stage',
        title: ready.reason === 'timeout' ? '模型加载超时' : '模型加载失败',
        message: ready.reason === 'timeout'
          ? '30 秒内没有等到 data-status=ready。多半是模型资产路由不可用（/desktop/live2d/model/*）或 WebGL 初始化失败。'
          : 'Stage 报告 data-status=error；展开壳的诊断页查看 renderer 错误。',
        hint: '检查 host 的 modelDir/corePath 与网络；点击重试会重新加载页面。',
      })
      handle.state = 'error'
      doc.documentElement.dataset.fatfishDesktop = 'error'
      return false
    }
    state.stageNode = ready.node
    api.watchStageDom(state.stageNode)
    // Fit only after the real character is up: the fixed 640×900 × scale base
    // is the contract (never `getBounds()`, which would feed back into resize).
    await api.applyFit('ready')
    // Outfit/mask may need a forced refresh right after the first paint.
    api.requestForceMask(FORCE_MASK_DELAY_MS)
    api.startMaskLoop()
    api.startHoverSync()
    api.startFitObservers()
    // Companion 2.0: 接通前隐藏 + 接通特效的 CSS 先注入，1Hz 兜底轮询照旧。
    api.ensureCallFxStyle()
    api.ensureCallPoll()
    handle.state = 'ready'
    doc.documentElement.dataset.fatfishDesktop = 'ready'
    doc.documentElement.dataset.fatfishFps = String(handle.fpsCap)
    doc.documentElement.dataset.fatfishPanel = handle.panelOpen ? 'open' : 'closed'
    doc.documentElement.dataset.fatfishCompact = compact.compact ? 'on' : 'off'
    return true
  }

  return { startCompanionBridge, waitForStageReady, mount }
}
