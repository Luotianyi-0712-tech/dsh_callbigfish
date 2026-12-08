/**
 * 大肥鱼陪看桥 · popup（无远程资源；只读写本扩展的 storage 与 background 消息）。
 *
 * 0.1.1：
 *   - 只有一个「接口地址」输入：接受整条 DSH 链接，保存时只留 origin；
 *     链接里的 ?token= 是 Web 登录 token，绝不写进 storage.token。
 *   - token 可留空：DSH 页面里的 reader.js 会同源取回来，background 校验后落盘。
 *   - 手动 token 永远优先；「清除已保存 token」切回自动获取。
 *   - 状态查询 1.5s 超时 → 直接显示「未连接」，不停在「读取中」。
 * token 不回填到 DOM value（只存 JS 变量），避免弹窗截图泄露。
 */

import {
  DEFAULT_SETTINGS,
  IPV6_PERMISSION_ERROR,
  formatClock,
  isEndpointAllowed,
  isIpv6Origin,
  normalizeSettings,
  parseEndpointInput,
  permissionPatternForOrigin,
  saveHint,
  statusTimeoutView,
  statusView,
  toFiniteNumber,
  tokenView,
} from './lib.js'

/** 后台状态查询上限：超过就判「未连接」，不再等。 */
const STATUS_TIMEOUT_MS = 1500
/** 一次性提示（保存结果 / 粘贴预览）保留多久，避免被每秒刷新冲掉。 */
const HINT_STICKY_MS = 6000

const el = (id) => document.getElementById(id)
const ui = {
  badge: el('badge'),
  lastOk: el('lastOk'),
  lastFail: el('lastFail'),
  detail: el('detail'),
  enabled: el('enabled'),
  switchState: el('switchState'),
  endpoint: el('endpoint'),
  useActiveTab: el('useActiveTab'),
  token: el('token'),
  endpointHint: el('endpointHint'),
  tokenHint: el('tokenHint'),
  clearToken: el('clearToken'),
  saved: el('saved'),
}

/** 当前 token 只留在内存里：输入框空着就沿用已保存的值。 */
let currentToken = DEFAULT_SETTINGS.token
let currentTokenSet = false
let currentTokenSource = DEFAULT_SETTINGS.tokenSource
let lastTokenHint = ''
/** 用户正在改表单/开关时，别让每秒的状态刷新把输入或勾选状态覆盖掉。 */
let formDirty = false
let switchBusy = false
let rendered = false
let refreshing = false
let hintStickyUntil = 0

function withTimeout(promise, ms) {
  return Promise.race([
    promise,
    new Promise((resolve) => setTimeout(() => resolve(null), ms)),
  ])
}

function setBadge(tone, label) {
  ui.badge.className = `badge ${tone === 'ok' ? 'ok' : tone === 'bad' ? 'bad' : tone === 'warn' ? 'warn' : ''}`.trim()
  ui.badge.textContent = label
}

function setEndpointHint(text, tone = '', stickyMs = 0) {
  ui.endpointHint.textContent = text
  ui.endpointHint.className = tone ? `hint ${tone}` : 'hint'
  hintStickyUntil = stickyMs > 0 ? Date.now() + stickyMs : 0
}

function defaultEndpointHint() {
  return '粘贴整条 DSH 链接即可（或点上面的「用当前 DSH 页面」）：只保留协议 + 主机 + 端口，路径、?token=、# 会自动去掉。'
}

function renderEndpointHint(endpointCheck) {
  if (Date.now() < hintStickyUntil) return
  if (endpointCheck && endpointCheck.ok === false) {
    setEndpointHint(endpointCheck.reason, 'warn')
    return
  }
  setEndpointHint(defaultEndpointHint())
}

/** token 三态提示：未获取 / 已自动获取 / 手动优先。 */
function renderTokenHint() {
  const view = tokenView({ tokenSet: currentTokenSet, tokenSource: currentTokenSource })
  ui.tokenHint.textContent = view.text
  ui.tokenHint.className = view.tone ? `hint ${view.tone}` : 'hint'
  if (!lastTokenHint || currentTokenSet !== lastTokenHint.set || currentTokenSource !== lastTokenHint.source) {
    if (!currentTokenSet) ui.token.placeholder = '留空：打开 DSH 页面后自动获取'
    else if (currentTokenSource === 'auto') ui.token.placeholder = '已自动获取（留空不改动）'
    else ui.token.placeholder = '已保存手动 token（留空沿用）'
    lastTokenHint = { set: currentTokenSet, source: currentTokenSource }
  }
}

function detailText(view, status) {
  const parts = [view.detail].filter(Boolean)
  const failures = Math.max(0, Math.floor(toFiniteNumber(status.failures, 0)))
  const nextAt = toFiniteNumber(status.nextAttemptAt, 0)
  const now = Date.now()
  if (view.tone === 'bad' && failures > 0) parts.push(`连续 ${failures} 次`)
  if (view.tone === 'bad' && nextAt > now) {
    parts.push(`${Math.max(1, Math.ceil((nextAt - now) / 1000))} 秒后重试`)
  }
  return parts.join(' · ')
}

function render(reply) {
  const settings = reply.settings || {}
  const status = reply.status || {}
  const endpointCheck = reply.endpointCheck || isEndpointAllowed(settings.endpoint)
  // 刚保存 token 时 background 可能还没收到 storage.onChanged：先用本地事实，
  // 免得弹窗闪一下「等待 token」。
  const tokenSet = settings.tokenSet === true || currentTokenSet
  const tokenSource = settings.tokenSource || currentTokenSource
  const view = statusView({
    enabled: settings.enabled !== false,
    tokenSet,
    tokenSource,
    endpointCheck,
    lastOkAt: status.lastOkAt,
    lastFailAt: status.lastFailAt,
    lastError: status.lastError,
  })

  setBadge(view.tone, view.label)
  ui.detail.textContent = detailText(view, status)
  ui.detail.className = `detail ${view.tone === 'ok' ? 'ok' : view.tone === 'bad' ? 'bad' : view.tone === 'warn' ? 'warn' : ''}`.trim()
  ui.lastOk.textContent = formatClock(status.lastOkAt)
  ui.lastFail.textContent = formatClock(status.lastFailAt)
  if (!switchBusy) {
    ui.enabled.checked = settings.enabled !== false
    ui.switchState.textContent = ui.enabled.checked ? '已开启' : '已暂停'
  }
  if (!formDirty && settings.endpoint) ui.endpoint.value = settings.endpoint
  renderEndpointHint(endpointCheck)

  currentTokenSet = tokenSet
  currentTokenSource = tokenSource
  renderTokenHint()
  rendered = true
}

/** 后台没回话/没起来：明确「未连接」，但保留 storage 里的最近成功/失败时间。 */
function renderTimeout(reply) {
  const view = statusTimeoutView()
  const status = reply && reply.status && typeof reply.status === 'object' ? reply.status : {}
  rendered = true
  setBadge(view.tone, view.label)
  ui.detail.textContent = view.detail
  ui.detail.className = 'detail bad'
  ui.lastOk.textContent = formatClock(status.lastOkAt)
  ui.lastFail.textContent = formatClock(status.lastFailAt)
}

function storageReply(stored) {
  const settings = normalizeSettings(stored)
  return {
    settings: {
      endpoint: settings.endpoint,
      tokenSet: Boolean(settings.token),
      tokenSource: settings.tokenSource,
      enabled: settings.enabled,
    },
    endpointCheck: isEndpointAllowed(settings.endpoint),
    status: stored.status && typeof stored.status === 'object' ? stored.status : {},
  }
}

async function readStorageSnapshot() {
  const stored = await chrome.storage.local.get(['endpoint', 'token', 'tokenSource', 'enabled', 'status'])
  return storageReply(stored)
}

/**
 * 可选 origin 只有运行时授权后才发得出去。这里把「已授权」事实补进状态，
 * 免得 popup 显示「等待上报」而实际一直被 Chrome 拦。
 */
async function permissionAwareCheck(endpointCheck) {
  if (!endpointCheck || endpointCheck.ok === false || endpointCheck.optional !== true) return endpointCheck
  const pattern = permissionPatternForOrigin(endpointCheck.origin)
  if (!pattern) return endpointCheck
  try {
    const granted = await chrome.permissions.contains({ origins: [pattern] })
    if (granted) return endpointCheck
    return {
      ok: false,
      optional: true,
      origin: endpointCheck.origin,
      reason: `地址 ${endpointCheck.origin} 尚未授权（点保存会重新申请）`,
    }
  } catch {
    return endpointCheck
  }
}

/**
 * 申请 optional origin 授权。
 *
 * Chrome 的 match pattern 端口是支持的；IPv6 字面量在部分版本会被
 * chrome.permissions 拒掉（抛异常或直接 false）。这种情况下不要给用户看笼统的
 * 「地址格式无效 / 浏览器拒绝」，而是明确告诉他换 127.0.0.1。
 */
async function requestOriginPermission(origin) {
  const pattern = permissionPatternForOrigin(origin)
  if (!pattern) return { ok: false, reason: '接口地址格式无效' }
  const ipv6 = isIpv6Origin(origin)
  try {
    const granted = await chrome.permissions.request({ origins: [pattern] })
    if (granted === false) {
      return {
        ok: false,
        reason: ipv6 ? IPV6_PERMISSION_ERROR : `需要授权 ${origin} 才能上报（点保存重新申请）`,
      }
    }
    return { ok: true }
  } catch {
    return { ok: false, reason: ipv6 ? IPV6_PERMISSION_ERROR : '无法申请该地址权限（浏览器拒绝）' }
  }
}

/**
 * 读取当前活动标签页地址并填进「接口地址」。只填不保存：
 * 用户仍要点「保存」，才会落盘并申请跨 origin 授权。
 * activeTab 已足够读取当前标签页 URL（不需要新增 tabs 权限）；
 * 读不到时（chrome.tabs 不可用、受限页、旧版）给手动粘贴的提示。
 */
async function fillFromActiveTab() {
  if (!chrome.tabs || typeof chrome.tabs.query !== 'function') {
    setEndpointHint('无法读取当前标签页地址；请手动粘贴 DSH 链接', 'warn', HINT_STICKY_MS)
    return
  }
  let tabUrl = ''
  try {
    const tabs = await chrome.tabs.query({ active: true, currentWindow: true })
    const tab = Array.isArray(tabs) ? tabs[0] : null
    tabUrl = tab && typeof tab.url === 'string' ? tab.url : ''
  } catch {
    setEndpointHint('无法读取当前标签页地址；请手动粘贴 DSH 链接', 'warn', HINT_STICKY_MS)
    return
  }
  if (!tabUrl) {
    setEndpointHint('当前标签页地址不可读；请手动粘贴 DSH 链接', 'warn', HINT_STICKY_MS)
    return
  }
  const parsed = parseEndpointInput(tabUrl)
  if (!parsed.ok) {
    setEndpointHint(`当前标签页不是 http(s) 页面：${parsed.error}`, 'warn', HINT_STICKY_MS)
    return
  }
  ui.endpoint.value = parsed.endpoint
  formDirty = true
  setEndpointHint(`已填入当前页面 ${parsed.endpoint}；点「保存」生效（非本机地址会弹一次授权）`, 'ok', HINT_STICKY_MS)
}

/** 授权成功后告诉 background 清退避：否则它可能还在吃「未授权」留下的 30s 退避。 */
function notifyPermissionChanged() {
  try {
    const sent = chrome.runtime.sendMessage({ type: 'fatfish:permission-changed' })
    if (sent && typeof sent.catch === 'function') sent.catch(() => {})
  } catch {
    // background 没起来：下一次 storage 变化/重试仍会恢复
  }
}

async function refresh() {
  if (refreshing) return
  refreshing = true
  try {
    let snapshot = null
    try {
      snapshot = await readStorageSnapshot()
    } catch {
      snapshot = null
    }
    // storage 先画一帧：冷启动 SW 再慢，弹窗也不会停在「读取中」。
    if (snapshot && !rendered) {
      render({
        settings: snapshot.settings,
        endpointCheck: await permissionAwareCheck(snapshot.endpointCheck),
        status: snapshot.status,
      })
    }

    let live = null
    try {
      live = await withTimeout(chrome.runtime.sendMessage({ type: 'fatfish:status' }), STATUS_TIMEOUT_MS)
    } catch {
      live = null // SW 刚被杀/正在唤醒
    }
    if (!live || live.type !== 'fatfish:status' || !live.settings) {
      renderTimeout(snapshot)
      return
    }

    const liveSettings = live.settings
    const merged = {
      settings: {
        ...(snapshot ? snapshot.settings : {}),
        ...liveSettings,
        tokenSet: liveSettings.tokenSet === true || (snapshot ? snapshot.settings.tokenSet === true : false),
        tokenSource: liveSettings.tokenSource || (snapshot ? snapshot.settings.tokenSource : 'auto'),
      },
      endpointCheck: live.endpointCheck || (snapshot ? snapshot.endpointCheck : isEndpointAllowed(liveSettings.endpoint)),
      status: live.status && Object.keys(live.status).length > 0
        ? live.status
        : (snapshot ? snapshot.status : {}),
    }
    merged.endpointCheck = await permissionAwareCheck(merged.endpointCheck)
    render(merged)
  } catch {
    renderTimeout(null)
  } finally {
    refreshing = false
  }
}

async function load() {
  try {
    const stored = await chrome.storage.local.get(['endpoint', 'token', 'tokenSource', 'enabled'])
    const settings = normalizeSettings(stored)
    currentToken = settings.token
    currentTokenSet = Boolean(settings.token)
    currentTokenSource = settings.tokenSource
    lastTokenHint = ''
    ui.enabled.checked = settings.enabled
    ui.switchState.textContent = settings.enabled ? '已开启' : '已暂停'
    ui.token.value = ''
    ui.endpoint.value = settings.endpoint
    renderTokenHint()
    setEndpointHint(defaultEndpointHint())
  } catch {
    renderTimeout(null)
    return
  }
  await refresh()
}

function flashSaved(text) {
  ui.saved.textContent = text
  setTimeout(() => {
    if (ui.saved.textContent === text) ui.saved.textContent = ''
  }, 1800)
}

async function save(event) {
  event.preventDefault()
  const parsed = parseEndpointInput(ui.endpoint.value)
  if (!parsed.ok) {
    setEndpointHint(parsed.error, 'warn', HINT_STICKY_MS)
    flashSaved('未保存')
    return
  }
  const allowed = isEndpointAllowed(parsed.endpoint)
  if (allowed.ok === false) {
    setEndpointHint(allowed.reason, 'warn', HINT_STICKY_MS)
    flashSaved('未保存')
    return
  }

  // 输入框里填了就以手动为准；留空则沿用现有 token 与其来源。
  const typed = ui.token.value.trim()
  const nextToken = typed || currentToken
  const nextSource = typed ? 'manual' : currentTokenSource
  try {
    await chrome.storage.local.set({
      endpoint: parsed.endpoint,
      token: nextToken,
      tokenSource: nextSource,
      enabled: ui.enabled.checked,
    })
  } catch {
    flashSaved('保存失败')
    return
  }

  currentToken = nextToken
  currentTokenSet = Boolean(nextToken)
  currentTokenSource = nextSource
  ui.token.value = ''
  ui.endpoint.value = parsed.endpoint
  formDirty = false
  renderTokenHint()
  flashSaved('已保存')

  // 先落盘再申请授权：即使授权弹窗把 popup 关掉，地址也已经保存。
  if (allowed.optional) {
    const grant = await requestOriginPermission(allowed.origin)
    if (!grant.ok) {
      setEndpointHint(grant.reason, 'warn', HINT_STICKY_MS)
      flashSaved('已保存（未授权）')
      await refresh()
      return
    }
    notifyPermissionChanged()
  }

  setEndpointHint(
    saveHint({
      tokenSet: currentTokenSet,
      tokenSource: currentTokenSource,
      hadWebToken: parsed.hadToken,
    }),
    currentTokenSet ? 'ok' : '',
    HINT_STICKY_MS,
  )
  await refresh()
}

ui.enabled.addEventListener('change', async () => {
  switchBusy = true
  ui.switchState.textContent = ui.enabled.checked ? '已开启' : '已暂停'
  try {
    await chrome.storage.local.set({ enabled: ui.enabled.checked })
  } catch {
    flashSaved('保存失败')
    return
  } finally {
    switchBusy = false
  }
  await refresh()
})

ui.endpoint.addEventListener('input', () => {
  formDirty = true
  hintStickyUntil = 0
  const raw = ui.endpoint.value.trim()
  if (!raw) {
    setEndpointHint(defaultEndpointHint())
    return
  }
  const parsed = parseEndpointInput(raw)
  if (!parsed.ok) {
    setEndpointHint(parsed.error, 'warn')
    return
  }
  const parts = [`将保存为 ${parsed.endpoint}`]
  if (parsed.dropped) parts.push('路径/参数/锚点已忽略')
  if (parsed.hadToken) parts.push('?token= 是 Web 登录 token，不会当作扩展 token')
  if (isIpv6Origin(parsed.endpoint)) parts.push('IPv6 地址需授权；若浏览器拒绝授权请改用 127.0.0.1')
  setEndpointHint(parts.join('；'))
})

ui.useActiveTab.addEventListener('click', () => { void fillFromActiveTab() })

ui.clearToken.addEventListener('click', async () => {
  try {
    await chrome.storage.local.set({ token: '', tokenSource: 'auto' })
  } catch {
    flashSaved('清除失败')
    return
  }
  currentToken = ''
  currentTokenSet = false
  currentTokenSource = 'auto'
  ui.token.value = ''
  renderTokenHint()
  flashSaved('已清除，等待自动获取')
  await refresh()
})

el('form').addEventListener('submit', save)

void load()
setInterval(() => { void refresh() }, 1000)
