/**
 * 大肥鱼陪看桥 · 纯函数库（无 chrome / DOM 依赖，Node 可直接测）。
 *
 * 这里只放「算什么」：地址解析、上报体、1Hz 节流、指数退避、自动 token 校验、状态文案。
 * 副作用（fetch / storage / 计时器）留在 background.js；页面读取与同源取 token 留在 reader.js。
 *
 * 契约：CONTRACTS-P2P3.md §P3-A（冻结）
 *   POST <endpoint>/desktop/live2d/video
 *   header: Content-Type + X-FatFish-Ext: <token>
 *   body:   {url,title,currentTime,duration,paused,muted,playbackRate,fullscreen,at}
 *
 * token 有两条来路（0.1.1）：
 *   - 手动：popup 里粘贴，tokenSource='manual'，永远优先；
 *   - 自动：DSH 页面里的 reader.js 同源 GET /api/live2d-fatfish?op=ext-token，
 *     由 background 校验 origin 后写入，tokenSource='auto'。
 * DSH URL 里的 ?token= 是 **Web 登录 token**，不是扩展 token：这里只识别「有没有」，
 * 永远不把它当成扩展 token 返回或保存。
 */

/** 首次启动的默认后端；用户可在 popup 里改成任意 http(s) 主机，它不是白名单。 */
export const DEFAULT_ENDPOINT = 'http://127.0.0.1:8080'
/** 上报路径（冻结契约，勿改）。 */
export const POST_PATH = '/desktop/live2d/video'
/** 宿主自动发放扩展 token 的同源接口（只由 content script 调）。 */
export const EXT_TOKEN_PATH = '/api/live2d-fatfish?op=ext-token'
/** 同一标签页最多每 1000ms 上报一次。 */
export const REPORT_INTERVAL_MS = 1000
/** 失败退避：1s → 2s → 4s → … 封顶 30s。 */
export const BACKOFF_BASE_MS = 1000
export const BACKOFF_CAP_MS = 30000
/**
 * 本机回环地址里「常见端口」的免授权便利清单 —— 端口只写一份。
 *
 * 它**不是白名单**：manifest.host_permissions 的 `http://127.0.0.1/*` 与
 * `http://localhost/*` 按主机放行（端口不限），所以本机任意端口实际上都能直连。
 * 列在这里只是让 isEndpointAllowed() 直接返回 optional:false，省一次运行时
 * permissions.contains 检查；不在清单里的回环端口会走一次运行时确认，而 Chrome
 * 对已被 host_permissions 覆盖的 origin 会立即返回「已授权」，不会弹窗。
 *
 * 非回环地址（局域网 IP / 机器名 / Tailscale / 公网域名）一律走
 * optional_host_permissions + popup 保存时的运行时授权；发布版不硬编码任何人的
 * 机器名或域名。
 */
export const PROBE_PORTS = Object.freeze([8080, 3080, 3082, 3000, 5173])
export const DEFAULT_ORIGINS = Object.freeze(
  PROBE_PORTS.flatMap((port) => [`http://127.0.0.1:${port}`, `http://localhost:${port}`]),
)
/**
 * 「上一次上报成功过的 origin」在 chrome.storage.local 里的键。
 *
 * 便利清单只是**候选**：用户换端口（或换机器）后，清单里没有的端口只要成功过一次，
 * 下次 storage 里没有 endpoint 时就用它，不必再手填。
 */
export const LAST_GOOD_ORIGIN_KEY = 'lastGoodOrigin'
/** 可选 origin 未授权时的统一失败文案（popup 与 background 共用）。 */
export const UNAUTHORIZED_HINT = '未授权：请在扩展弹窗点「保存」完成一次授权'
/** Chrome 拒绝 IPv6 match pattern 时的兜底文案。 */
export const IPV6_PERMISSION_ERROR = 'IPv6 地址暂不支持授权，请用 127.0.0.1'
/** 宿主 ext-token 的最小/最大长度（宿主现状：32 字节 base64url = 43 字符）。 */
export const EXT_TOKEN_MIN_CHARS = 16
export const EXT_TOKEN_MAX_CHARS = 512
/** storage 缺省值。token 默认空串：绝不硬编码。tokenSource 只有 auto/manual 两种。 */
export const DEFAULT_SETTINGS = Object.freeze({
  endpoint: DEFAULT_ENDPOINT,
  token: '',
  tokenSource: 'auto',
  enabled: true,
})

const TITLE_MAX = 300
const URL_MAX = 2048
const CONTROL_CHARS = /[\u0000-\u001f\u007f]+/g
/** 宿主 token 是 base64url；放宽到常见 token 字符集，防止把 JSON/HTML 误当 token。 */
const TOKEN_CHARS = /^[A-Za-z0-9._~+/=-]+$/

/** 任意输入 → 有限数字；NaN / Infinity / 非数字回退。 */
export function toFiniteNumber(value, fallback = 0) {
  const number = typeof value === 'number' ? value : Number(value)
  return Number.isFinite(number) ? number : fallback
}

/** 去掉控制字符、首尾空白并截断；非字符串一律空串。 */
export function sanitizeText(value, max = 300) {
  if (typeof value !== 'string') return ''
  return value.replace(CONTROL_CHARS, ' ').trim().slice(0, max)
}

/** 秒数保留 3 位小数，负数归零（video.duration 可能是 NaN/Infinity）。 */
export function roundSeconds(value, fallback = 0) {
  const number = toFiniteNumber(value, fallback)
  if (number <= 0) return 0
  return Math.round(number * 1000) / 1000
}

/**
 * 构造冻结契约里的上报体。字段顺序即契约顺序，便于抓包对照。
 * `at` 由 background 在发送前打戳；缺省时取当前时间（测试可显式传入）。
 */
export function buildPayload({ url = '', title = '', video = null, fullscreen = false, at = Date.now() } = {}) {
  const source = video && typeof video === 'object' ? video : {}
  const rate = roundSeconds(source.playbackRate, 1)
  return {
    url: sanitizeText(url, URL_MAX),
    title: sanitizeText(title, TITLE_MAX),
    currentTime: roundSeconds(source.currentTime),
    duration: roundSeconds(source.duration),
    paused: source.paused === true,
    muted: source.muted === true,
    playbackRate: rate > 0 ? rate : 1,
    fullscreen: fullscreen === true,
    at: Math.round(toFiniteNumber(at, Date.now())),
  }
}

/** 1Hz 节流：没有上次记录、或距上次 ≥ intervalMs 才放行。 */
export function canReport(lastSentAt, now, intervalMs = REPORT_INTERVAL_MS) {
  const previous = toFiniteNumber(lastSentAt, 0)
  const clock = toFiniteNumber(now, 0)
  if (clock <= 0) return false
  if (previous <= 0) return true
  if (clock < previous) return false // 时钟回拨：保守丢弃，等追平
  return clock - previous >= intervalMs
}

/** 第 n 次连续失败后的等待：1s、2s、4s、…、封顶 30s；n<=0 归零。 */
export function backoffDelay(attempts) {
  const count = Math.floor(toFiniteNumber(attempts, 0))
  if (count <= 0) return 0
  const exponent = Math.min(count - 1, 30)
  return Math.min(BACKOFF_BASE_MS * 2 ** exponent, BACKOFF_CAP_MS)
}

/** 退避闸门：now 到达 nextAttemptAt 才允许再试。 */
export function shouldAttempt(now, nextAttemptAt) {
  const clock = toFiniteNumber(now, 0)
  const gate = toFiniteNumber(nextAttemptAt, 0)
  if (clock <= 0) return false
  return gate <= 0 || clock >= gate
}

function parseUrl(raw) {
  try {
    return new URL(raw)
  } catch {
    return null
  }
}

/**
 * 归一化**已存 / 内部使用**的接口地址：只保留 `protocol//host:port`，端口总是显式写出。
 * 严格模式（带路径/参数/凭据一律拒绝），保证 storage 里不会混进脏地址。
 * 用户输入请用 parseEndpointInput（会主动丢掉 path/?token=/#）。
 */
export function normalizeEndpoint(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return { ok: false, error: '接口地址不能为空' }
  let candidate = raw.trim()
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(candidate)) candidate = `http://${candidate}`
  const url = parseUrl(candidate)
  if (!url) return { ok: false, error: '接口地址格式无效' }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return { ok: false, error: '只支持 http:// 或 https://' }
  }
  if (url.username || url.password) return { ok: false, error: '接口地址不能带用户名/密码' }
  if (url.search || url.hash) return { ok: false, error: '接口地址不能带参数或锚点' }
  if (url.pathname !== '/' && url.pathname !== '') {
    return { ok: false, error: '接口地址只填主机和端口，不要带路径' }
  }
  const host = url.hostname
  if (!host) return { ok: false, error: '接口地址缺少主机' }
  const port = url.port || (url.protocol === 'http:' ? '80' : '443')
  return {
    ok: true,
    endpoint: `${url.protocol}//${host}:${port}`,
    protocol: url.protocol,
    host,
    port,
  }
}

/**
 * 用户粘贴的**任意地址串** → origin（scheme + host + port）。
 *
 * 0.1.1 起 popup 只有一个「接口地址」输入：用户会直接粘 DSH 页面整条链接，
 * 例如 `http://127.0.0.1:8080/?token=XXXX#/chat`。这里只保留 origin，
 * path / query / hash 全部丢掉；`?token=` 只标记为「链接带过 Web token」，
 * **不返回其值**，避免被误存成扩展 token。
 *
 * 返回 {ok:true, endpoint, protocol, host, port, hadPath, hadQuery, hadHash,
 *       hadToken, dropped} 或 {ok:false, error}。
 */
export function parseEndpointInput(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return { ok: false, error: '接口地址不能为空' }
  let candidate = raw.trim()
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(candidate)) candidate = `http://${candidate}`
  const url = parseUrl(candidate)
  if (!url) return { ok: false, error: '接口地址格式无效' }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return { ok: false, error: '只支持 http:// 或 https://' }
  }
  if (url.username || url.password) return { ok: false, error: '接口地址不能带用户名/密码' }
  const host = url.hostname
  if (!host) return { ok: false, error: '接口地址缺少主机' }
  const port = url.port || (url.protocol === 'http:' ? '80' : '443')
  const hadPath = url.pathname !== '/' && url.pathname !== ''
  const hadQuery = url.search !== ''
  const hadHash = url.hash !== ''
  const token = url.searchParams.get('token')
  return {
    ok: true,
    endpoint: `${url.protocol}//${host}:${port}`,
    protocol: url.protocol,
    host,
    port,
    hadPath,
    hadQuery,
    hadHash,
    // 只标记存在，不把 Web 登录 token 的明文带出去。
    hadToken: typeof token === 'string' && token.length > 0,
    dropped: hadPath || hadQuery || hadHash,
  }
}

/** 任意 URL 串 → 规范化 origin（http/https）；不是合法 http(s) URL 时返回空串。 */
export function originOfUrl(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return ''
  const url = parseUrl(raw.trim())
  if (!url) return ''
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return ''
  return url.origin === 'null' ? '' : url.origin
}

/** storage.endpoint → origin；坏地址返回空串。 */
export function endpointOrigin(endpoint) {
  return originOfUrl(endpoint)
}

/** 宿主 token 是否可信（长度 + 字符集）；任何非字符串/脏值都为 false。 */
export function isPlausibleExtToken(token) {
  if (typeof token !== 'string') return false
  const value = token.trim()
  if (value.length < EXT_TOKEN_MIN_CHARS || value.length > EXT_TOKEN_MAX_CHARS) return false
  return TOKEN_CHARS.test(value)
}

/**
 * 这个地址能不能发。
 *
 * 返回 {ok, optional, origin, reason?}：
 *   - ok:false      → 地址本身非法，popup 应拒绝保存；
 *   - optional:false → manifest.host_permissions 直接覆盖（本机回环常见地址），
 *     发请求前不需要再查运行时授权；
 *   - optional:true  → 依赖 optional_host_permissions 的运行时授权：popup 保存时
 *     用 chrome.permissions.request 申请，background 每次发送前用
 *     chrome.permissions.contains 确认。
 *
 * 这里只做静态判断（纯函数），不查 Chrome 当前授权状态。
 */
export function isEndpointAllowed(raw) {
  const normalized = normalizeEndpoint(raw)
  if (!normalized.ok) return { ok: false, reason: normalized.error }
  const origin = `${normalized.protocol}//${normalized.host}:${normalized.port}`
  if (DEFAULT_ORIGINS.includes(origin)) return { ok: true, optional: false, origin }
  // 非便利清单地址：由 popup 在保存时申请 optional origin 授权。
  return {
    ok: true,
    optional: true,
    origin,
    reason: `地址 ${origin} 需要授权（保存时会弹出授权提示）`,
  }
}

/**
 * 候选接口地址，按优先级排列（同一 origin 只出现一次）：
 *   1. 用户显式保存过的 endpoint（合法才收）；
 *   2. 上一次上报成功的 origin（[LAST_GOOD_ORIGIN_KEY]）；
 *   3. [DEFAULT_ORIGINS] 便利清单。
 *
 * background 在 storage 没有合法 endpoint 时取列表第一项，于是「换端口后成功过一次」
 * 会永久优先于清单里的默认端口，而清单仍然只是候选（不是白名单：任意 http(s)
 * 主机都能通过 runtime 授权使用）。
 */
export function endpointCandidates({ endpoint = '', lastGoodOrigin = '' } = {}) {
  const seen = new Set()
  const out = []
  for (const candidate of [endpoint, lastGoodOrigin, ...DEFAULT_ORIGINS]) {
    const normalized = normalizeEndpoint(candidate)
    if (!normalized.ok || seen.has(normalized.endpoint)) continue
    seen.add(normalized.endpoint)
    out.push(normalized.endpoint)
  }
  return out
}

/** 主机是 IPv6 字面量（URL.hostname 会保留方括号，例如 `[::1]`）。 */
export function isIpv6Host(host) {
  return typeof host === 'string' && host.startsWith('[') && host.endsWith(']')
}

/** origin / URL 是否指向 IPv6 字面量（`http://[::1]:3082` 等）。 */
export function isIpv6Origin(raw) {
  const origin = originOfUrl(raw)
  if (!origin) return false
  const url = parseUrl(origin)
  return Boolean(url && isIpv6Host(url.hostname))
}

/**
 * origin → chrome.permissions.{contains,request} 需要的 match pattern。
 * 非法 origin 返回空串（调用方据此跳过运行时检查/授权）。
 * 例：`http://127.0.0.1:8080` → `http://127.0.0.1:8080/*`；
 *     `http://[::1]:3082` → `http://[::1]:3082/*`。
 */
export function permissionPatternForOrigin(raw) {
  const origin = originOfUrl(raw)
  return origin ? `${origin}/*` : ''
}

/** endpoint 归一后是否 https；坏地址按否处理。 */
export function isHttpsEndpoint(endpoint) {
  const normalized = normalizeEndpoint(endpoint)
  return normalized.ok && normalized.protocol === 'https:'
}

/**
 * fetch 失败 → 用户看得懂的原因。
 *
 * Chrome 的网络层错误统一是 TypeError；对 https 端点，最常见的原因是证书不受信任
 * （自签 / 过期 / 主机名不匹配）。http 端点没有证书问题，更可能是对端没起或地址
 * 不通，所以继续报「网络不可达」。
 */
export function fetchFailureReason(endpoint, error) {
  if (error && error.name === 'AbortError') return '请求超时'
  if (error && error.name === 'TypeError' && isHttpsEndpoint(endpoint)) {
    return 'https 证书可能不受信任'
  }
  return '网络不可达'
}


/**
 * storage 读出来的原始对象 → 可信设置（坏地址回退默认值）。
 * tokenSource 缺省时按「有 token 就当手动」处理：0.1.0 升级上来的用户
 * 曾经手动粘过 token，自动获取不得把它悄悄覆盖掉。
 */
export function normalizeSettings(raw) {
  const source = raw && typeof raw === 'object' ? raw : {}
  const endpointInput = typeof source.endpoint === 'string' && source.endpoint.trim()
    ? source.endpoint
    : DEFAULT_ENDPOINT
  const normalized = normalizeEndpoint(endpointInput)
  const token = typeof source.token === 'string' ? source.token.trim() : ''
  const explicitSource = source.tokenSource === 'manual' || source.tokenSource === 'auto'
    ? source.tokenSource
    : ''
  return {
    endpoint: normalized.ok ? normalized.endpoint : DEFAULT_ENDPOINT,
    token,
    tokenSource: explicitSource || (token ? 'manual' : 'auto'),
    enabled: source.enabled !== false,
  }
}

/** 实际的 POST 地址。地址非法时退回默认值（调用前应先 isEndpointAllowed）。 */
export function postUrl(endpoint) {
  const normalized = normalizeEndpoint(endpoint)
  const base = normalized.ok ? normalized.endpoint : DEFAULT_ENDPOINT
  return `${base}${POST_PATH}`
}

/** 最近时间显示成 HH:MM:SS（本地时区）；0 显示破折号。 */
export function formatClock(at) {
  const stamp = toFiniteNumber(at, 0)
  if (stamp <= 0) return '—'
  const date = new Date(stamp)
  const pad = (value) => String(value).padStart(2, '0')
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
}

/**
 * popup 顶部的状态文案（顺序即优先级：配置错误 > 等 token > 已关闭 > 最近失败 > 已连接）。
 * 返回 {tone:'ok'|'bad'|'warn'|'idle', label, detail}。
 */
export function statusView({
  enabled = true,
  tokenSet = false,
  tokenSource = 'auto',
  endpointCheck = { ok: true },
  lastOkAt = 0,
  lastFailAt = 0,
  lastError = '',
} = {}) {
  if (endpointCheck && endpointCheck.ok === false) {
    return { tone: 'warn', label: '地址未授权', detail: endpointCheck.reason || '该地址还没有运行时授权（点保存重新申请）' }
  }
  if (!tokenSet) {
    return {
      tone: 'warn',
      label: '等待 token',
      detail: '等待从 DSH 页面自动获取（请打开 DSH 页面）',
    }
  }
  if (enabled === false) {
    return { tone: 'idle', label: '上报已关闭', detail: '打开上面的开关后开始上报' }
  }
  const okAt = toFiniteNumber(lastOkAt, 0)
  const failAt = toFiniteNumber(lastFailAt, 0)
  if (failAt > okAt) {
    return { tone: 'bad', label: '未连接', detail: lastError || '最近一次上报失败' }
  }
  if (okAt > 0) return { tone: 'ok', label: '已连接', detail: '最近一次上报成功' }
  return {
    tone: 'idle',
    label: '等待上报',
    detail: tokenSource === 'auto'
      ? '已自动获取 token；打开一个带 video 的页面'
      : '打开一个带 video 的页面',
  }
}

/**
 * 后台状态查询超时的兜底：1.5s 内没回复就明确说「未连接」，
 * 不让 popup 永远停在「读取中」。
 */
export function statusTimeoutView(detail = '') {
  return {
    tone: 'bad',
    label: '未连接',
    detail: detail || '扩展后台 1.5 秒未响应；稍后自动重试',
  }
}

/** token 输入框下面的提示：告诉用户现在是手动、自动、还是还没拿到。 */
export function tokenView({ tokenSet = false, tokenSource = 'auto' } = {}) {
  if (tokenSet && tokenSource === 'manual') {
    return { tone: 'ok', text: '手动 token 已保存（优先于自动获取）' }
  }
  if (tokenSet) return { tone: 'ok', text: '已自动获取 token' }
  return { tone: '', text: '留空：打开 DSH 页面后自动获取 token' }
}

/**
 * 保存地址后的提示。`hadWebToken` 表示用户粘的链接里带 `?token=`：
 * 那个是 Web 登录 token，只提示、不采用。
 */
export function saveHint({ tokenSet = false, tokenSource = 'auto', hadWebToken = false } = {}) {
  if (tokenSet && tokenSource === 'manual') return '已保存：手动 token 优先于自动获取'
  if (tokenSet) return '已自动获取 token'
  if (hadWebToken) {
    return '已识别地址；token 将自动获取（已忽略链接里的 ?token= Web 登录 token）'
  }
  return '已识别地址；token 将自动获取'
}
