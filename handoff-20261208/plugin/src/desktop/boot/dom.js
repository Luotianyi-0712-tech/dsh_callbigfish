/**
 * W6 · boot subsystem: DOM observers, desktop panel and compact (PiP).
 *
 * Moved verbatim out of `desktop-stage.js:1936-2054 + 2229-2236` (W6 Step 5).
 * No second WebView: the panel and compact modes are page state + shell
 * commands, mirrored into `data-fatfish-panel` / `data-fatfish-compact`.
 */
import { createCompactApplier, parseCompactEvent } from '../pure.js'
import { FORCE_MASK_DELAY_MS } from '../pure/constants.js'

export function createDom(ctx, api) {
  const { win, doc, now, handle, state } = ctx

  function watchStageDom(node) {
    if (!node || typeof win.MutationObserver !== 'function') return
    let lastTapCount = -1
    let lastNotice = ''
    const read = () => {
      const tap = Number(node.dataset.tapCount || 0)
      if (lastTapCount >= 0 && tap > lastTapCount) {
        state.lastActivityAt = now()
        void api.postInteraction({ kind: 'tap', zone: node.dataset.lastTapRegion || null, x: state.lastCursor.x, y: state.lastCursor.y })
      }
      lastTapCount = tap
      const notice = node.dataset.notice || ''
      if (notice && notice !== lastNotice && ['hover', 'stroke', 'drag'].includes(notice)) {
        state.lastActivityAt = now()
        void api.postInteraction({ kind: notice, zone: node.dataset.lastTapRegion || null, x: state.lastCursor.x, y: state.lastCursor.y })
      }
      lastNotice = notice
    }
    read()
    const observer = new win.MutationObserver(mutations => {
      for (const mutation of mutations) if (mutation.type === 'attributes') read()
    })
    observer.observe(node, {
      attributes: true,
      attributeFilter: ['data-tap-count', 'data-last-tap-region', 'data-notice'],
    })
    handle.domObserver = true
  }

  /* ---------------- R10 P3-B · compact (picture-in-picture) ---------------- */

  /** Local-only panel state sync (used when the shell/CDP flips it, not the UI). */
  function syncPanelFromShell(open) {
    const next = open === true
    if (next === handle.panelOpen) return false
    handle.panelOpen = next
    doc.documentElement.dataset.fatfishPanel = next ? 'open' : 'closed'
    api.renderStage()
    return true
  }

  const compact = createCompactApplier({
    invoke: (command, args) => api.safeInvoke(command, args),
    getScale: () => handle.scale,
    getWorkHeightCss: () => handle.workHeightCss,
    setDataset: value => {
      handle.compact = value === 'on'
      doc.documentElement.dataset.fatfishCompact = value
      api.renderStage()
    },
    isPanelOpen: () => handle.panelOpen,
    closePanel: async () => {
      syncPanelFromShell(false)
      await api.safeInvoke('set_panel_mode', { open: false })
    },
    onApplied: () => {
      // A compact resize invalidates the mask rect; refresh it without a fit.
      api.requestForceMask(FORCE_MASK_DELAY_MS)
      api.renderStage()
    },
  })

  /** Shell → page: `fatfish://compact {on,reason}` (§P3-B fullscreen PiP). */
  async function startCompactBridge() {
    const listen = win.__TAURI__ && win.__TAURI__.event && win.__TAURI__.event.listen
    if (typeof listen !== 'function') return
    try {
      await listen('fatfish://compact', event => {
        const payload = event && event.payload && typeof event.payload === 'object'
          ? event.payload
          : (event && typeof event === 'object' ? event : {})
        const on = parseCompactEvent(payload)
        if (on === null) return
        void compact.apply(on)
      })
    } catch (error) {
      handle.lastInvokeError = `fatfish://compact listen: ${String(error?.message || error)}`
    }
  }

  /* ---------------- R10 P2-C · desktop panel (same page) ---------------- */

  /**
   * Open/close the desktop panel (§P2-C). The shell command grows the window to
   * 960×680 and suspends per-pixel pass-through; the page only flips its own
   * state and mirrors it in `dataset.fatfishPanel`. No second WebView2 window.
   */
  function setPanel(open) {
    const next = open === true
    // §P3-B: the panel and compact both own the window; leave compact first.
    if (next && compact.compact) void compact.apply(false)
    if (next === handle.panelOpen) {
      doc.documentElement.dataset.fatfishPanel = next ? 'open' : 'closed'
      return next
    }
    handle.panelOpen = next
    doc.documentElement.dataset.fatfishPanel = next ? 'open' : 'closed'
    void api.safeInvoke('set_panel_mode', { open: next })
    api.renderStage()
    return next
  }

  /** Shell → page: `fatfish://panel {open:boolean}` (tray "打开面板…"). */
  async function startPanelBridge() {
    const listen = win.__TAURI__ && win.__TAURI__.event && win.__TAURI__.event.listen
    if (typeof listen !== 'function') return
    try {
      await listen('fatfish://panel', event => {
        const payload = event && event.payload && typeof event.payload === 'object' ? event.payload : {}
        setPanel(payload.open === true)
      })
    } catch (error) {
      handle.lastInvokeError = `fatfish://panel listen: ${String(error?.message || error)}`
    }
  }

  state.compact = compact

  // §P2-C: Esc closes the panel.
  doc.addEventListener('keydown', event => {
    if (!handle.panelOpen) return
    if (event && event.key === 'Escape') {
      event.preventDefault?.()
      api.setPanel(false)
    }
  }, true)

  return { watchStageDom, syncPanelFromShell, compact, startCompactBridge, setPanel, startPanelBridge }
}
