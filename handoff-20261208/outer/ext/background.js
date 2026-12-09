/**
 * 大肥鱼陪看桥 · background（MV3 module service worker）。
 *
 * 职责两条链路：
 *   1. reader.js --sendMessage--> 这里 --POST /desktop/live2d/video--> DSH 宿主
 *   2. DSH 页面里的 reader.js --同源 GET /api/live2d-fatfish?op=ext-token--> 这里校验后存 token
 *
 * 规则（CONTRACTS-P2P3 §P3-A 冻结）：
 *   - 同一 tab 每秒最多上报一次；
 *   - 失败静默，指数退避 1s→2s→4s…封顶 30s，成功即重置；
 *   - 无「DSH 控制中」提示、不建标签组、不用 debugger、不碰页面。
 *
 * 自动 token（0.1.1）：
 *   - reader 只在「页面 origin === storage.endpoint 的 origin」时取 token；
 *   - 这里再做一次服务端校验：消息里的 origin、sender.tab 的 origin、endpoint 的
 *     origin 三者必须一致，token 还要过长度/字符集检查，才允许落盘；
 *   - tokenSource='manual' 的手动 token 永远优先，自动值只在 auto 模式下写入；
 *   - 写入后立即更新内存设置并重置退避，popup 下一秒的状态查询就能看到「已自动获取 token」。
 *
 * 地址授权（0.2.0）：
 *   - endpoint 不限于本机；host_permissions 只静态覆盖回环地址，其他 origin 依赖
 *     optional_host_permissions 的运行时授权（popup 保存时申请）。
 *   - 发送前用 chrome.permissions.contains 确认可选 origin 已授权；未授权直接
 *     markFailure('未授权：…')，不发请求，避免把「还没授权」误报成「网络不可达」。
 *   - popup 授权成功后发 fatfish:permission-changed，这里清掉退避立即重试。
 *   - chrome.permissions 不可用时退化为直接 fetch（老版本/测试桩）。
 *
 * 设置与最近状态都在 chrome.storage.local：
 *   endpoint / token / tokenSource / enabled（popup 写；tokenSource 也可由这里写）
 *   status = { lastOkAt, lastFailAt, lastError, failures, nextAttemptAt, at }（这里写）
 * token 只从 storage 读，代码里没有任何默认值。
 */

import {
  DEFAULT_SETTINGS,
  LAST_GOOD_ORIGIN_KEY,
  REPORT_INTERVAL_MS,
  UNAUTHORIZED_HINT,
  backoffDelay,
  buildPayload,
  canReport,
  endpointCandidates,
  endpointOrigin,
  fetchFailureReason,
  isEndpointAllowed,
  isPlausibleExtToken,
  normalizeSettings,
  originOfUrl,
  permissionPatternForOrigin,
  postUrl,
  shouldAttempt,
  toFiniteNumber,
} from './lib.js'

const SETTING_KEYS = ['endpoint', 'token', 'tokenSource', 'enabled']
const STATUS_KEY = 'status'
const STATUS_WRITE_MS = 5000
const REQUEST_TIMEOUT_MS = 5000
const MAX_TAB_ENTRIES = 200

let settings = { ...DEFAULT_SETTINGS }
/** 上一次上报成功的 origin（[LAST_GOOD_ORIGIN_KEY]），避开重复写盘。 */
let lastGoodOrigin = ''
let lastOkAt = 0
let lastFailAt = 0
let lastError = ''
let failures = 0
let nextAttemptAt = 0
let inFlight = false
let lastStatusWriteAt = 0

/** tabId -> 上次尝试时间（尝试即计入，失败也不打乱 1Hz 节奏）。 */
const lastSentAt = new Map()

const ready = init()

/**
 * storage → 可信设置。
 *
 * 地址优先级：用户保存过的 endpoint > 上一次上报成功的 origin > 便利清单。
 * 便利清单只是候选：换了端口/机器后，只要成功过一次，下次 storage 里没有
 * endpoint 时就能零配置找回它（H16）。
 */
function settingsFromStorage(stored) {
  const raw = stored && typeof stored === 'object' ? stored : {}
  lastGoodOrigin = endpointOrigin(raw[LAST_GOOD_ORIGIN_KEY])
  const [candidate] = endpointCandidates({
    endpoint: typeof raw.endpoint === 'string' ? raw.endpoint : '',
    lastGoodOrigin,
  })
  return normalizeSettings({ ...raw, endpoint: candidate })
}

async function init() {
  try {
    const stored = await chrome.storage.local.get([...SETTING_KEYS, STATUS_KEY, LAST_GOOD_ORIGIN_KEY])
    settings = settingsFromStorage(stored)
    applyStatus(stored[STATUS_KEY])
  } catch {
    // 首次启动 storage 读失败：保留默认值，消息链路自己会静默重试
  }
}

function applyStatus(raw) {
  if (!raw || typeof raw !== 'object') return
  lastOkAt = Math.max(0, toFiniteNumber(raw.lastOkAt, 0))
  lastFailAt = Math.max(0, toFiniteNumber(raw.lastFailAt, 0))
  lastError = typeof raw.lastError === 'string' ? raw.lastError : ''
  failures = Math.max(0, Math.floor(toFiniteNumber(raw.failures, 0)))
}

function persistStatus(now, urgent) {
  if (!urgent && now - lastStatusWriteAt < STATUS_WRITE_MS) return
  lastStatusWriteAt = now
  const status = { lastOkAt, lastFailAt, lastError, failures, nextAttemptAt, at: now }
  try {
    Promise.resolve(chrome.storage.local.set({ [STATUS_KEY]: status })).catch(() => {})
  } catch {
    // storage 不可用不该影响上报
  }
}

/**
 * 记住最近一次上报成功的 origin，供「storage 里没有 endpoint」时优先采用。
 * 写盘失败不算上报失败：它只是一条便利信息。
 */
function rememberOrigin() {
  const origin = endpointOrigin(settings.endpoint)
  if (!origin || origin === lastGoodOrigin) return
  lastGoodOrigin = origin
  try {
    Promise.resolve(chrome.storage.local.set({ [LAST_GOOD_ORIGIN_KEY]: origin })).catch(() => {})
  } catch {
    // storage 不可用不影响上报
  }
}

function markSuccess(now) {
  const recovered = failures > 0
  lastOkAt = now
  failures = 0
  nextAttemptAt = 0
  lastError = ''
  persistStatus(now, recovered)
  rememberOrigin()
}

function markFailure(now, reason) {
  failures = Math.min(failures + 1, 31)
  lastFailAt = now
  lastError = reason
  nextAttemptAt = now + backoffDelay(failures)
  persistStatus(now, true)
}

/** 配置变了（含自动 token 落盘）：立刻允许重试，不吃旧的 30s 退避。 */
function resetBackoff() {
  failures = 0
  nextAttemptAt = 0
  lastSentAt.clear()
}

function isWebUrl(url) {
  return typeof url === 'string' && /^https?:\/\//i.test(url)
}

/**
 * 可选 origin 是否已获得运行时授权。
 *
 * Chrome 对未授权的跨域 fetch 只会抛一个笼统的 TypeError，直接报「网络不可达」
 * 会把「用户还没点授权」误导成「服务没起」。所以发送前先问 permissions.contains。
 * 老版本/测试桩没有 chrome.permissions 时退化为 true：不因为查不到权限而挡住上报，
 * 真失败仍由 fetch 的 catch 记录。
 */
async function originPermissionGranted(origin) {
  const pattern = permissionPatternForOrigin(origin)
  if (!pattern) return true
  const permissions = chrome.permissions
  if (!permissions || typeof permissions.contains !== 'function') return true
  try {
    return (await permissions.contains({ origins: [pattern] })) !== false
  } catch {
    // 查询本身失败（老浏览器/模式被拒）时不要伪造「未授权」，交给 fetch 说话。
    return true
  }
}

/** 只保留最近一分钟的 tab 记录，避免长期开着几百个标签页时无界增长。 */
function pruneTabs(now) {
  if (lastSentAt.size <= MAX_TAB_ENTRIES) return
  for (const [tabId, at] of lastSentAt) {
    if (now - at > 60_000) lastSentAt.delete(tabId)
  }
  while (lastSentAt.size > MAX_TAB_ENTRIES) {
    const oldest = lastSentAt.keys().next().value
    if (oldest === undefined) break
    lastSentAt.delete(oldest)
  }
}

async function handleReport(message, sender) {
  if (!message || typeof message !== 'object') return
  if (!sender || !sender.tab || typeof sender.tab.id !== 'number') return
  if (!message.video || typeof message.video !== 'object') return

  const tabId = sender.tab.id
  const url = isWebUrl(sender.tab.url) ? sender.tab.url : message.url
  if (!isWebUrl(url)) return
  const title = typeof message.title === 'string' && message.title ? message.title : sender.tab.title

  // 配置不完整时不打网络请求：popup 会直接显示「等待 token / 地址未授权」
  if (!settings.enabled || !settings.token) return
  const endpointCheck = isEndpointAllowed(settings.endpoint)
  if (!endpointCheck.ok) return

  const now = Date.now()
  if (!canReport(lastSentAt.get(tabId) ?? 0, now, REPORT_INTERVAL_MS)) return
  if (!shouldAttempt(now, nextAttemptAt)) return
  if (inFlight) return // 上一发还没回来：跳过这一拍，不排队堆积

  lastSentAt.set(tabId, now)
  pruneTabs(now)
  inFlight = true

  try {
    // 跨主机/端口必须先有该 origin 的运行时授权。未授权时 Chrome 会在 fetch 层
    // 抛 TypeError，看起来和「服务没起」一模一样；这里提前判掉并给出可操作文案。
    if (endpointCheck.optional) {
      const granted = await originPermissionGranted(endpointCheck.origin)
      if (!granted) {
        markFailure(now, UNAUTHORIZED_HINT)
        return
      }
    }

    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS)
    try {
      const body = JSON.stringify(buildPayload({
        url,
        title,
        video: message.video,
        fullscreen: message.fullscreen === true,
        at: now,
      }))
      const response = await fetch(postUrl(settings.endpoint), {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-FatFish-Ext': settings.token,
        },
        body,
        cache: 'no-store',
        signal: controller.signal,
      })
      if (response.ok) markSuccess(now)
      else markFailure(now, `HTTP ${response.status}`)
    } finally {
      clearTimeout(timer)
    }
  } catch (error) {
    markFailure(now, fetchFailureReason(settings.endpoint, error))
  } finally {
    inFlight = false
  }
}

/**
 * 页面同源取回 token 后的入库校验。任何一项不满足都只回 reason，不落盘。
 * 返回 {ok:true, saved:true|false, ignored?} 或 {ok:false, reason}。
 */
async function handleExtToken(message, sender) {
  if (!message || typeof message !== 'object') return { ok: false, reason: 'bad-message' }
  const token = typeof message.token === 'string' ? message.token.trim() : ''
  if (!isPlausibleExtToken(token)) return { ok: false, reason: 'token-invalid' }

  const claimedOrigin = originOfUrl(message.origin)
  if (!claimedOrigin) return { ok: false, reason: 'origin-invalid' }

  // 必须是页面的顶层 content script 发来的：sender.tab.url 的 origin 得和声明一致。
  const senderUrl = sender && sender.tab && typeof sender.tab.url === 'string' ? sender.tab.url : ''
  const pageOrigin = originOfUrl(senderUrl)
  if (!pageOrigin || pageOrigin !== claimedOrigin) return { ok: false, reason: 'origin-mismatch' }

  // 只接受当前 endpoint 那个 origin 取回来的 token，别的网站报什么都不存。
  if (endpointOrigin(settings.endpoint) !== claimedOrigin) {
    return { ok: false, reason: 'endpoint-mismatch' }
  }

  // 手动 token 永远优先：自动值只在 auto 模式（或手动值已被清空）时写入。
  if (settings.tokenSource === 'manual' && settings.token) {
    return { ok: true, saved: false, ignored: 'manual-token' }
  }
  if (settings.token === token && settings.tokenSource === 'auto') {
    return { ok: true, saved: false, ignored: 'unchanged' }
  }

  settings = { ...settings, token, tokenSource: 'auto' }
  resetBackoff()
  try {
    await chrome.storage.local.set({ token, tokenSource: 'auto' })
  } catch {
    // 存不下就下次页面刷新再取；内存里先用着
  }
  persistStatus(Date.now(), true)
  return { ok: true, saved: true }
}

function statusReply() {
  return {
    type: 'fatfish:status',
    at: Date.now(),
    settings: {
      endpoint: settings.endpoint,
      tokenSet: Boolean(settings.token),
      tokenSource: settings.tokenSource,
      enabled: settings.enabled,
    },
    endpointCheck: isEndpointAllowed(settings.endpoint),
    status: { lastOkAt, lastFailAt, lastError, failures, nextAttemptAt, inFlight },
  }
}

async function reloadSettings() {
  try {
    const stored = await chrome.storage.local.get([...SETTING_KEYS, LAST_GOOD_ORIGIN_KEY])
    settings = settingsFromStorage(stored)
    // 配置变了就立刻允许重试：改了 token/地址不该继续吃旧的 30s 退避
    resetBackoff()
  } catch {
    // 保持旧设置
  }
}

function replySafe(sendResponse, payload) {
  try {
    sendResponse(payload)
  } catch {
    // popup 在等待期间被关掉：忽略
  }
}

// 1) 读设置（SW 每次唤醒都要重新读）
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local') return
  if (SETTING_KEYS.some((key) => key in changes)) void reloadSettings()
})

// 1b) 用户在 chrome://extensions 等处直接补授 origin 时，也清掉旧退避。
// popup 里的正常流程还会额外发 fatfish:permission-changed。
if (chrome.permissions && chrome.permissions.onAdded && typeof chrome.permissions.onAdded.addListener === 'function') {
  chrome.permissions.onAdded.addListener(() => resetBackoff())
}

// 2) 接收 reader 的上报 / 取 token / 问 endpoint + popup 的状态查询
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || typeof message !== 'object') return false

  if (message.type === 'fatfish:report') {
    ready.then(() => handleReport(message, sender)).catch(() => {})
    return false
  }

  if (message.type === 'fatfish:status') {
    ready
      .then(() => replySafe(sendResponse, statusReply()))
      .catch(() => replySafe(sendResponse, statusReply()))
    return true
  }

  // reader 问「这一页是不是 endpoint origin」：只回 origin，不回任何 token。
  if (message.type === 'fatfish:endpoint') {
    ready
      .then(() => replySafe(sendResponse, {
        type: 'fatfish:endpoint',
        endpoint: settings.endpoint,
        origin: endpointOrigin(settings.endpoint),
      }))
      .catch(() => replySafe(sendResponse, { type: 'fatfish:endpoint', endpoint: '', origin: '' }))
    return true
  }

  // 自动 token（reader 发来的同源结果）。
  if (message.kind === 'ext-token' || message.type === 'fatfish:ext-token') {
    ready
      .then(() => handleExtToken(message, sender))
      .then((reply) => replySafe(sendResponse, { type: 'fatfish:ext-token', ...reply }))
      .catch(() => replySafe(sendResponse, { type: 'fatfish:ext-token', ok: false, reason: 'internal-error' }))
    return true
  }

  // popup 刚完成 origin 授权：清掉「未授权」留下的退避，下一拍立刻重试。
  if (message.type === 'fatfish:permission-changed') {
    ready.then(() => resetBackoff()).catch(() => {})
    return false
  }

  return false
})
