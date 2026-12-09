/**
 * W6 · boot subsystem: offline ("standby but alive") boot.
 *
 * Moved verbatim out of `desktop-stage.js:2724-3029` (W6 Step 5). Zero host
 * requests: bundled model/core, local Tauri commands only, a visible offline
 * pill with a local `retry_conn`, and every local interaction still alive.
 */
import { DEFAULT_PERF } from '../../perf.js'
import { FONT_STACK } from '../../../shared/typography.js'
import { DESKTOP_PROTOCOL, OFFLINE_INFO, clampDesktopScale, loadCubismCore } from '../pure.js'

export function createOffline(ctx, api) {
  const { win, doc, now, offlineConfig, handle, state } = ctx

  /* ---------------- R10 M6 · offline ("standby but alive") ---------------- */

  /** 「离线 · 等待 DSH 恢复」pill with a local `retry_conn` button. */
  function ensureOfflinePill() {
    if (!doc || !doc.body) return null
    let pill = doc.getElementById('fatfish-offline-pill')
    if (pill) {
      pill.dataset.visible = 'true'
      return pill
    }
    pill = doc.createElement('div')
    pill.id = 'fatfish-offline-pill'
    pill.setAttribute('role', 'status')
    pill.dataset.visible = 'true'
    pill.style.cssText = [
      'position:fixed', 'left:50%', 'bottom:10px', 'transform:translateX(-50%)',
      'display:flex', 'align-items:center', 'gap:8px', 'z-index:30',
      'padding:4px 10px', 'border-radius:999px',
      'background:rgba(11,22,38,.92)', 'border:1px solid rgba(255,255,255,.22)',
      'color:#dcecff', `font:12px/1.5 ${FONT_STACK}`,
      'pointer-events:auto', 'white-space:nowrap',
    ].join(';')
    const label = doc.createElement('span')
    label.textContent = `离线 · 等待 DSH 恢复`
    const retry = doc.createElement('button')
    retry.type = 'button'
    retry.id = 'fatfish-offline-retry'
    retry.textContent = '重试'
    retry.style.cssText = [
      'padding:1px 8px', 'border-radius:999px',
      'border:1px solid rgba(255,255,255,.28)', 'background:transparent',
      'color:#dcecff', 'font:12px/1.4 inherit', 'cursor:pointer',
    ].join(';')
    retry.addEventListener('click', () => {
      // Local Tauri command: asks the shell to probe the host again.
      void api.safeInvoke('retry_conn')
    })
    pill.appendChild(label)
    pill.appendChild(retry)
    doc.body.appendChild(pill)
    return pill
  }

  /** A missing bundled asset is a real local error, not a network one. */
  function showOfflineModelMissing(message) {
    handle.state = 'error'
    doc.documentElement.dataset.fatfishDesktop = 'offline'
    doc.documentElement.dataset.fatfishOffline = '1'
    api.showError({
      key: 'offline-model',
      title: '离线模型缺失',
      message,
      hint: `安装包需要 ${offlineConfig.assetBase}/model 与 ${offlineConfig.assetBase}/core（构建脚本负责复制）。`,
      retry: false,
    })
  }

  /**
   * Offline boot: no /auth, /info, /stream, companion, screen or voice request.
   * The page still reports ready, fits its window and runs every local
   * interaction (tap/stroke/hover/outfit/drag) through the normal Stage.
   */
  async function bootOffline() {
    handle.offline = true
    handle.info = {
      ...OFFLINE_INFO,
      label: offlineConfig.label || OFFLINE_INFO.label,
      perf: handle.perf || DEFAULT_PERF,
      offline: true,
      assetBase: offlineConfig.assetBase,
    }
    handle.protocol = DESKTOP_PROTOCOL
    handle.state = 'offline'
    doc.documentElement.dataset.fatfishDesktop = 'offline'
    doc.documentElement.dataset.fatfishOffline = '1'
    doc.documentElement.dataset.fatfishOfflineBase = offlineConfig.assetBase
    doc.documentElement.dataset.fatfishSession = 'offline-local'
    // §B.6: balanced tier — 30 active, 15 once idle (no host to ask).
    api.applyFpsPayload({ mode: 'tier', tier: 'balanced', fps: 30 })

    // Local invoke only (no host HTTP): keep the persisted stage scale/state.
    const persisted = await api.safeInvoke('get_stage_state')
    handle.lastStageState = persisted
    api.syncMaxScale(persisted)
    const persistedScale = Number(persisted?.scale)
    if (Number.isFinite(persistedScale)) {
      // H2: a scale persisted on a taller screen is folded to this screen's cap.
      handle.scale = clampDesktopScale(persistedScale, handle.maxScale)
      handle.initialScale = handle.scale
    }
    win.addEventListener('wheel', api.onWheel, { capture: true, passive: false })
    win.addEventListener('pointerup', () => {
      if (!state.dragStartedAt) return
      state.dragStartedAt = 0
      win.setTimeout(async () => {
        const after = await api.safeInvoke('get_stage_state')
        handle.lastStageState = after
        api.requestForceMask(0)
      }, 600)
    }, true)
    if (handle.bridge.available) void api.startCursorBridge()

    const coreReady = await loadCubismCore({ win, doc, url: offlineConfig.coreUrl })
    if (!coreReady) {
      showOfflineModelMissing('离线包里的 Cubism Core 未能加载。')
      ensureOfflinePill()
      void api.safeInvoke('report_ready')
      return false
    }
    api.syncMaxScale(handle.lastStageState)
    const stageModule = await api.loadStageModule()
    if (!stageModule) {
      ensureOfflinePill()
      return false
    }
    state.sessionId = 'offline-local'
    handle.sessionId = state.sessionId
    state.liveState.sessionId = state.sessionId
    try { state.Stores?.activeSession?.set?.(state.sessionId) } catch {}
    try { state.Stores?.liveText?.set?.({ ...state.liveState }) } catch {}

    // Local-only listeners (fps tier/panel/compact are Tauri events, not HTTP).
    await api.startFpsOverride()
    await api.startPanelBridge()
    await api.startCompactBridge()
    const mounted = await api.mount()
    if (!mounted) {
      if (!handle.lastError) showOfflineModelMissing(`没能在 ${offlineConfig.assetBase}/model 找到「大肥鱼」模型。`)
      ensureOfflinePill()
      return false
    }
    api.startFpsLoop()
    api.startWindowPauseLoop()
    handle.state = 'offline'
    doc.documentElement.dataset.fatfishDesktop = 'offline'
    doc.documentElement.dataset.fatfishOffline = '1'
    ensureOfflinePill()
    return true
  }

  return { ensureOfflinePill, showOfflineModelMissing, bootOffline }
}
