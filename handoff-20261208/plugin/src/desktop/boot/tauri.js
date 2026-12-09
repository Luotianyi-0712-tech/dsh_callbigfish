/**
 * W6 · boot subsystem: desktop bridge (Tauri) + auth/reconnect.
 *
 * Moved verbatim out of `desktop-stage.js:1197-1541` (W6 Step 5). It owns the
 * invoke/listen detection, the rate-limited invoke warnings, the in-memory bind
 * token (P2-6: never localStorage, never a URL) and the one-shot cookie renew.
 */
import { AUTH_URL, INFO_URL } from '../pure/constants.js'

export function createTauri(ctx, api) {
  const { win, now, handle, state } = ctx

  /* ---------------- desktop bridge (Tauri global API) ---------------- */

  const runtime = ctx.runtime

  function detectBridge() {
    const tauriApi = win.__TAURI__ || null
    const core = tauriApi && tauriApi.core ? tauriApi.core : null
    const internals = win.__TAURI_INTERNALS__ || null
    // Tauri 2's global API exposes `invoke` on `__TAURI__.core` (the top-level
    // `__TAURI__.invoke` of v1 is gone) and the low-level bridge keeps it on
    // `__TAURI_INTERNALS__`. Accept all three so a build/config drift cannot
    // silently disable the desktop bridge (found on the Windows v2 test).
    const invoke = typeof tauriApi?.invoke === 'function'
      ? tauriApi.invoke.bind(tauriApi)
      : typeof core?.invoke === 'function'
        ? core.invoke.bind(core)
        : typeof internals?.invoke === 'function'
          ? internals.invoke.bind(internals)
          : null
    const listen = tauriApi?.event && typeof tauriApi.event.listen === 'function' ? tauriApi.event.listen.bind(tauriApi.event) : null
    runtime.invoke = invoke
    runtime.listen = listen
    handle.bridge = { available: Boolean(invoke && listen), hasInvoke: Boolean(invoke), hasListen: Boolean(listen) }
    return handle.bridge
  }

  const invokeWarnAt = new Map()
  function warnInvoke(command, error) {
    const at = now()
    const next = invokeWarnAt.get(command) || 0
    if (at < next) return
    invokeWarnAt.set(command, at + 60000)
    const text = String(error?.message || error || 'unknown error')
    win.console?.warn?.(`[fatfish-desktop] invoke('${command}') failed: ${text}`)
    if (handle.invokeErrors <= 3) api.setStatus(`桌面桥调用失败：${command}`, 'warn', 4000)
  }

  async function safeInvoke(command, args) {
    if (!runtime.invoke) {
      warnInvoke(command, new Error('desktop bridge unavailable'))
      return null
    }
    try {
      return await runtime.invoke(command, args)
    } catch (error) {
      handle.invokeErrors += 1
      handle.lastInvokeError = `${command}: ${String(error?.message || error)}`
      warnInvoke(command, error)
      return null
    }
  }

  function retryBridge() {
    detectBridge()
    if (handle.bridge.available) {
      api.clearError('bridge')
      void api.startCursorBridge()
      api.startHoverSync()
      api.requestForceMask(0)
      return
    }
    const missing = []
    if (!handle.bridge.hasInvoke) missing.push('window.__TAURI__.core.invoke')
    if (!handle.bridge.hasListen) missing.push('window.__TAURI__.event.listen')
    api.showError({
      key: 'bridge',
      title: '桌面桥仍不可用',
      message: `重新检测失败：${missing.join('、') || 'window.__TAURI__'} 仍未注入。舞台仍会渲染，但窗口适配、蒙版与拖动不会生效。`,
      hint: '需要 tauri.conf 的 app.withGlobalTauri=true，且壳的 capabilities/remote.json 对远程页面授权 core:default / core:event:default。',
      retry: true,
      soft: retryBridge,
    })
  }

  detectBridge()
  if (!handle.bridge.available) {
    const missing = []
    if (!handle.bridge.hasInvoke) missing.push('window.__TAURI__.core.invoke')
    if (!handle.bridge.hasListen) missing.push('window.__TAURI__.event.listen')
    api.showError({
      key: 'bridge',
      title: '桌面桥不可用',
      message: `桌面桥不可用：壳的远程 IPC capability 未生效（缺少 ${missing.join('、') || 'window.__TAURI__'}）。舞台仍会渲染，但窗口适配、蒙版与拖动不会生效。`,
      hint: '需要 tauri.conf 的 app.withGlobalTauri=true，且壳的 capabilities/remote.json 对远程页面授权 core:default / core:event:default。',
      retry: true,
      soft: retryBridge,
    })
  }

  /* ---------------- auth + info handshake ---------------- */

  // P2-6: the bind token lives in page memory only (never localStorage, never
  // logged, never re-appended to the URL). A 12h desktop cookie that expires
  // while the shell is open can therefore be renewed by POST /auth once more.

  /** POST /auth with the in-memory token (never echoes it anywhere). */
  function postAuth() {
    return win.fetch(AUTH_URL, {
      method: 'POST',
      headers: { authorization: `Bearer ${state.bindToken}` },
      credentials: 'same-origin',
      cache: 'no-store',
    })
  }

  function stopEventStream() {
    try { state.bus?.close?.() } catch {}
  }

  /** Permanent 401: stop reconnecting and ask the user to restart the shell. */
  function requireRebind(detail) {
    if (state.reauthDead) return
    state.reauthDead = true
    handle.reauthDead = true
    stopEventStream()
    api.showError({
      key: 'rebind',
      title: '需要重新绑定（重启壳）',
      message: `桌面绑定已过期或失效：${detail}。页面已停止重连，避免无限 401 循环。`,
      hint: 'bind token 只保留在页面内存中；重启桌面壳会用 #t= 重新注入 token。',
      retry: false,
    })
  }

  /**
   * Renew the desktop cookie once with the in-memory token. Returns false when
   * there is no token, the host rejects it (→ rebind layer, no more retries), or
   * the network is down (→ caller keeps the ordinary reconnect behaviour).
   */
  async function reauthenticate(detail) {
    if (state.reauthDead) return false
    if (!state.bindToken) {
      requireRebind(`${detail}（页面内存中没有 bind token）`)
      return false
    }
    if (state.reauthPromise) return state.reauthPromise
    state.reauthPromise = (async () => {
      try {
        const response = await postAuth()
        if (!response.ok) {
          requireRebind(`${detail}（重新 POST /auth 返回 HTTP ${response.status}）`)
          return false
        }
        api.clearError('auth')
        api.clearError('rebind')
        api.setStatus('桌面绑定已续期', 'info', 2500)
        return true
      } catch (error) {
        // A network failure is not proof of an expired cookie: let the normal
        // SSE/backoff path keep trying.
        win.console?.warn?.(`[fatfish-desktop] re-auth failed (network): ${String(error?.message || error)}`)
        return false
      } finally {
        state.reauthPromise = null
      }
    })()
    return state.reauthPromise
  }

  /** /info is the cheapest authenticated probe; EventSource hides its 401. */
  async function probeInfoStatus() {
    try {
      const response = await win.fetch(INFO_URL, { cache: 'no-store', credentials: 'same-origin' })
      return response.status
    } catch {
      return null
    }
  }

  async function authenticateFromHash() {
    let token = null
    try {
      const hash = String(win.location && win.location.hash || '')
      const match = /(?:^#|&)t=([^&]+)/.exec(hash)
      if (match) token = decodeURIComponent(match[1])
    } catch {
      token = null
    }
    if (!token) return true // no fragment: an existing bind cookie may still work
    let response
    try {
      response = await win.fetch(AUTH_URL, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}` },
        credentials: 'same-origin',
        cache: 'no-store',
      })
    } catch (error) {
      api.showError({
        key: 'auth',
        title: '桌面绑定失败',
        message: `无法连接宿主绑定接口：${String(error?.message || error)}`,
        hint: '确认 host 正在运行并监听本机端口。点击重试会重新执行绑定。',
      })
      return false
    }
    if (!response.ok) {
      api.showError({
        key: 'auth',
        title: '桌面绑定失败',
        message: response.status === 401
          ? '宿主拒绝了 bind token（HTTP 401）。壳注入的 #t= 可能过期或与 host 配置不一致。'
          : `宿主拒绝绑定（HTTP ${response.status}）。`,
        hint: '检查 host 的 desktop.bindToken / desktop-token 文件与壳注入的 token 是否一致。',
      })
      return false
    }
    state.bindToken = token
    try {
      win.history.replaceState(null, '', win.location.pathname + win.location.search)
    } catch {}
    api.clearError('auth')
    return true
  }

  return {
    detectBridge,
    warnInvoke,
    safeInvoke,
    retryBridge,
    postAuth,
    stopEventStream,
    requireRebind,
    reauthenticate,
    probeInfoStatus,
    authenticateFromHash,
  }
}
