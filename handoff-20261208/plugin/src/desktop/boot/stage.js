/**
 * W6 · boot subsystem: stores, live text and the Stage module.
 *
 * Moved verbatim out of `desktop-stage.js:1615-1745 + 2238-2256` (W6 Step 5).
 * The store is the page's only bridge from the SSE bus into React; `renderStage`
 * re-renders the real `Stage` with the current desktop props.
 */
import { nextDesktopLiveState } from '../pure.js'

export function createStage(ctx, api) {
  const { win, doc, now, handle, offlineConfig, offlineMode, state } = ctx

  /* ---------------- stage module + stores ---------------- */

  const sessionStore = {
    value: { projectionsBySession: {} },
    listeners: new Set(),
    subscribe(fn) {
      if (typeof fn !== 'function') return () => {}
      sessionStore.listeners.add(fn)
      return () => sessionStore.listeners.delete(fn)
    },
    snapshot() {
      return sessionStore.value
    },
    setProjection(id, projection) {
      if (!id) return
      const previous = sessionStore.value.projectionsBySession?.[id]?.values?.['live2d.performance']
      if (previous === projection) return
      const next = { ...sessionStore.value.projectionsBySession }
      next[id] = { values: { 'live2d.performance': projection } }
      sessionStore.value = { projectionsBySession: next }
      for (const fn of [...sessionStore.listeners]) {
        try { fn() } catch (error) { win.console?.warn?.(`[fatfish-desktop] session listener failed: ${String(error?.message || error)}`) }
      }
    },
  }

  function useSessions(selector) {
    state.React.useSyncExternalStore(
      sessionStore.subscribe,
      () => selector(sessionStore.value),
      () => selector(EMPTY_SESSIONS),
    )
  }
  const EMPTY_SESSIONS = { projectionsBySession: {} }

  const source = {
    live() { return state.liveState },
    projection(id) {
      if (!id) return null
      return sessionStore.value.projectionsBySession?.[id]?.values?.['live2d.performance'] ?? null
    },
  }

  function setLive(patch = {}) {
    state.liveState = nextDesktopLiveState(state.liveState, {
      sessionId: state.sessionId || state.liveState.sessionId || null,
      ...patch,
    })
    // AC5: Stage subscribes to this store unconditionally, even when it reads
    // `source.live()` — setting it is what makes the bubble re-render with the
    // accumulated text.
    try { state.Stores?.liveText?.set({ ...state.liveState }) } catch {}
  }

  /**
   * R10 M1 §6: expose the most recent line on `document.documentElement` so an
   * acceptance driver (CDP / shell) can read it without poking React state:
   * `data-fatfish-last-text` and `data-fatfish-last-text-at` (epoch ms).
   */
  function exposeLastText(value, at) {
    handle.lastText = typeof value === 'string' ? value : ''
    handle.lastTextAt = Number.isFinite(at) ? at : now()
    const root = doc?.documentElement
    if (!root || !root.dataset) return
    root.dataset.fatfishLastText = handle.lastText
    root.dataset.fatfishLastTextAt = String(handle.lastTextAt)
  }

  let cueCount = 0
  function applyCueToStore(cue) {
    if (!cue || !state.sessionId) return
    cueCount += 1
    const stamped = { ...cue, at: Number.isFinite(cue.at) ? cue.at : now() }
    sessionStore.setProjection(state.sessionId, { lastCue: stamped, lastAccepted: stamped, cueCount })
  }

  async function loadStageModule() {
    try {
      await import('../../client.js')
    } catch (error) {
      // The shipped page is one bundle whose banner publishes
      // `window.__FATFISH_DESKTOP_EXPORTS__`; there this dynamic import cannot
      // fail. It only can when a host booted the page with the stage exports
      // already injected (dev/plain-script, harnesses) — keep mounting then,
      // but never paper over a real bundle failure (no exports global).
      if (!win.__FATFISH_DESKTOP_EXPORTS__) {
        api.showError({
          key: 'bundle',
          title: '舞台模块加载失败',
          message: `client.js 加载失败：${String(error?.message || error)}`,
          hint: '运行 node scripts/build-desktop-stage.mjs 重新构建 lib/desktop-stage.js。',
        })
        return false
      }
      win.console?.warn?.(
        `[fatfish-desktop] client.js import failed; using the injected stage exports (${String(error?.message || error)})`,
      )
    }
    state.React = win.React
    state.ReactDOM = win.ReactDOM
    const exported = win.__FATFISH_DESKTOP_EXPORTS__ || {}
    state.Stage = exported.Stage
    state.Stores = exported.Stores
    if (!state.React?.createElement || typeof state.ReactDOM?.createRoot !== 'function') {
      api.showError({
        key: 'react',
        title: 'React 运行时缺失',
        message: 'window.React / window.ReactDOM（React 18 createRoot）未注入；desktop-stage.html 应内联 React UMD。',
      })
      return false
    }
    if (typeof state.Stage !== 'function' || !state.Stores?.activeSession) {
      api.showError({
        key: 'stage-export',
        title: '舞台导出缺失',
        message: 'client.js 没有导出 Stage/Stores；检查构建 banner 是否提供了 module/exports/require。',
      })
      return false
    }
    return true
  }

  function renderStage() {
    if (!state.root) return
    state.root.render(state.React.createElement(state.Stage, {
      useSessions,
      source,
      fill: true,
      desktop: true,
      fpsCap: handle.fpsCap,
      onWindowDrag: api.onWindowDrag,
      panelOpen: handle.panelOpen,
      onPanelClose: () => api.setPanel(false),
      // R10 M6: bundled assets when no DSH host exists.
      modelUrl: offlineMode ? offlineConfig.modelUrl : null,
      coreUrl: offlineMode ? offlineConfig.coreUrl : null,
      offline: offlineMode,
      // H6: host-config canvas DPR cap (0 → the renderer's shared default).
      maxRenderDpr: Number(handle.info?.maxRenderDpr) || 0,
    }))
  }

  return { useSessions, source, setLive, exposeLastText, applyCueToStore, loadStageModule, renderStage }
}
