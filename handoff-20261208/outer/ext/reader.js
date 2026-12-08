/**
 * 大肥鱼陪看桥 · 页面读取器（content script，document_idle）。
 *
 * 只读，且只做四件事：
 *   1. 找到页面里第一个可见的 <video>（不查 shadow DOM）；
 *   2. 读 currentTime / duration / paused / muted / playbackRate 和
 *      document.fullscreenElement（是否在真全屏）；
 *   3. 用 chrome.runtime.sendMessage 把事实交给 background（由它节流/上报）；
 *   4. 若本页 origin 就是当前「接口地址」的 origin（也就是 DSH 页面），同源
 *      GET /api/live2d-fatfish?op=ext-token 取一次扩展 token 交给 background。
 *      只是一个带 cookie 的 GET，不读页面内容、不改页面；同一页最多试两次
 *      （加载时一次 + 失败 30s 后一次），成功即停。
 *
 * 明确不做：注入 DOM、改样式、加事件监听/拦截、requestFullscreen、截图、
 * 点击、读取页面文字。页面没有 video 时这一拍直接返回，不产生任何副作用。
 */

(() => {
  'use strict'

  const TICK_MS = 1000
  /** 小于 2×2 的 video 视为不可见（隐藏播放器/预加载器）。 */
  const MIN_SIZE = 2
  /** 宿主发扩展 token 的同源接口（与 lib.js EXT_TOKEN_PATH 一致）。 */
  const EXT_TOKEN_PATH = '/api/live2d-fatfish?op=ext-token'
  const TOKEN_MIN_CHARS = 16
  const TOKEN_MAX_CHARS = 512
  /** 失败后最多再试一次。 */
  const TOKEN_RETRY_MS = 30000
  const MAX_TOKEN_ATTEMPTS = 2
  const TOKEN_CHARS = /^[A-Za-z0-9._~+/=-]+$/

  let timer = 0
  let tokenTimer = 0
  let tokenAttempts = 0
  let tokenDone = false

  function extensionAlive() {
    try {
      return Boolean(chrome.runtime && chrome.runtime.id)
    } catch {
      return false
    }
  }

  /** sendMessage 在扩展重载/卸载时会 reject：静默，不往页面控制台留东西。 */
  function safeSend(message) {
    try {
      const sent = chrome.runtime.sendMessage(message)
      if (sent && typeof sent.catch === 'function') sent.catch(() => {})
      return sent
    } catch {
      return null
    }
  }

  /** 任意 URL → 规范化 origin；非 http(s) 一律空串。 */
  function originOf(raw) {
    if (typeof raw !== 'string' || !raw) return ''
    try {
      const url = new URL(raw)
      if (url.protocol !== 'http:' && url.protocol !== 'https:') return ''
      return url.origin === 'null' ? '' : url.origin
    } catch {
      return ''
    }
  }

  /** 宿主响应 → token；形状不对/长度不对/含空白一律不要。 */
  function tokenFromBody(body) {
    if (!body || typeof body !== 'object' || body.ok !== true) return ''
    const token = typeof body.token === 'string' ? body.token.trim() : ''
    if (token.length < TOKEN_MIN_CHARS || token.length > TOKEN_MAX_CHARS) return ''
    if (!TOKEN_CHARS.test(token)) return ''
    return token
  }

  /**
   * 只在本页与 endpoint 同源时试一次；成功返回 true。
   * 失败（没开 DSH 登录 / 宿主未启用 / origin 不匹配）返回 false，
   * 由外层决定要不要 30s 后再试一次。
   */
  async function readExtToken() {
    if (tokenDone || !extensionAlive()) return false
    const pageOrigin = originOf(location.href)
    if (!pageOrigin) return false

    let endpoint = ''
    try {
      const reply = await chrome.runtime.sendMessage({ type: 'fatfish:endpoint' })
      endpoint = reply && typeof reply.endpoint === 'string' ? reply.endpoint : ''
    } catch {
      return false
    }
    if (!endpoint || originOf(endpoint) !== pageOrigin) return false

    try {
      const response = await fetch(EXT_TOKEN_PATH, { credentials: 'include', cache: 'no-store' })
      if (!response || response.ok !== true) return false
      const token = tokenFromBody(await response.json())
      if (!token) return false
      tokenDone = true
      safeSend({ type: 'fatfish:ext-token', kind: 'ext-token', token, origin: pageOrigin })
      return true
    } catch {
      return false
    }
  }

  function scheduleTokenRetry() {
    if (tokenTimer || tokenDone) return
    try {
      tokenTimer = setTimeout(() => {
        tokenTimer = 0
        attemptToken()
      }, TOKEN_RETRY_MS)
    } catch {
      tokenTimer = 0
    }
  }

  /** 同一页面最多两次：加载时一次，失败后 30s 再试一次。 */
  function attemptToken() {
    if (tokenDone || tokenAttempts >= MAX_TOKEN_ATTEMPTS || !extensionAlive()) return
    tokenAttempts += 1
    readExtToken()
      .then((ok) => {
        if (!ok && tokenAttempts < MAX_TOKEN_ATTEMPTS && extensionAlive()) scheduleTokenRetry()
      })
      .catch(() => {})
  }

  /** 只读判断：已挂载、占位可见、未被 display/visibility/opacity 藏起来。 */
  function isVisible(video) {
    if (!video || !video.isConnected) return false
    const rect = video.getBoundingClientRect()
    if (rect.width < MIN_SIZE || rect.height < MIN_SIZE) return false
    const style = getComputedStyle(video)
    if (!style) return false
    if (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse') return false
    if (Number(style.opacity) === 0) return false
    return true
  }

  function firstVisibleVideo() {
    const videos = document.querySelectorAll('video')
    for (const video of videos) {
      if (isVisible(video)) return video
    }
    return null
  }

  function readVideo(video) {
    return {
      currentTime: video.currentTime,
      duration: video.duration,
      paused: video.paused,
      muted: video.muted,
      playbackRate: video.playbackRate,
    }
  }

  function tick() {
    if (!extensionAlive()) {
      clearInterval(timer)
      timer = 0
      return
    }
    try {
      const video = firstVisibleVideo()
      if (!video) return // 无视频：静默
      safeSend({
        type: 'fatfish:report',
        url: location.href,
        title: document.title,
        video: readVideo(video),
        fullscreen: document.fullscreenElement !== null,
      })
    } catch {
      // 页面里任何意外都不应影响播放：这一拍跳过
    }
  }

  timer = setInterval(tick, TICK_MS)
  tick()
  // 只有 DSH 页面会命中同源判断；普通页面只多一条本地 sendMessage，不发网络请求。
  attemptToken()
})()
