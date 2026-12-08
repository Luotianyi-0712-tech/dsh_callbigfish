/**
 * 陪伴 2.0 · DSH 侧「陪伴通话」与「陪伴设置」客户端 UI。
 *
 * 两个面（一个 `sidebar.panellist` 入口对应一个 `main` 页面）：
 *   - 陪伴通话（`live2d-call`）   —— 点开就是打电话：connecting(1500ms) →
 *                                   iris（信号闪现 460ms + 横条揭示 600ms）→ live，
 *                                   页面上零设置。
 *   - 陪伴设置（`live2d-call-settings`）—— 会话 / 模型 / 说话 / 看屏幕 / 配对 / 扩展 token / 最近通话。
 *
 * 其它 seat：
 *   - `sidebar.session.row.leading`        已绑定会话的 16px 陪伴徽标
 *   - `sidebar.workspaces.session.menu.item` 「⋯」里的设为陪伴会话 / 开始 / 挂断
 *   - `sidebar.session.row.hover`          陪伴状态一行
 *   - `shell.overlay`                      极小的通话 HUD
 *
 * 设计令牌冻结在 {@link TOKENS}；动效 120 / 220 / 700 / 1060 / 1200ms，全部尊重
 * `prefers-reduced-motion`。镜头 / 设置图标是内联 SVG（24 网格、stroke 1.7、round
 * cap/join、currentColor）；大肥鱼本体用系统 emoji 🐳（不手画、不引图片）。
 *
 * React 惰性解析（与 `bubble.js` / `panels.js` 同一模式），纯函数可在 Node 测试里
 * 直接 import。宿主是通话状态的唯一时钟：计时文案读 `since` / `durationMs`，客户端
 * 从不自己累加秒数。
 */
import { callClockText } from '../bridge/companion-status.js'

const React = typeof require === 'function' ? require('react') : null

/** React.createElement 的小别名：组件内部少写一点样板。 */
function el(type, props, ...children) {
  return React.createElement(type, props, ...children)
}

/* ------------------------------------------------------------------ */
/* 设计令牌（冻结）                                                     */
/* ------------------------------------------------------------------ */

export const TOKENS = Object.freeze({
  abyss: '#071019',
  deep: '#0B1726',
  surface: '#101F31',
  line: 'rgba(255,255,255,.09)',
  text: '#E9F2FF',
  muted: '#8FA9C6',
  signal: '#57D7F2',
  live: '#FF5C7A',
  ok: '#3DDC84',
})

/** 接通瞬间两段：信号条纹闪现 → 横条揭示（都算在 `iris` 相位里）。 */
export const CALL_GLITCH_MS = 460
export const CALL_REVEAL_MS = 600

/** 动效时长（ms）：hover / panel / iris（闪现 + 揭示）/ ring loop。 */
export const MOTION = Object.freeze({ hover: 120, panel: 220, iris: CALL_GLITCH_MS + CALL_REVEAL_MS, ring: 1200 })

export const FONT = '"PingFang SC", "Microsoft YaHei", -apple-system, sans-serif'

/** 通话页状态机常量（导出给测试与桌面侧复用）。 */
export const CALL_FLOOR_MS = 1500
export const CALL_FLOOR_REDUCED_MS = 300
export const CALL_IRIS_MS = MOTION.iris
export const CALL_TIMEOUT_MS = 12_000
/** 挂断后点「再打一次」时，宿主可能还停在 ended 一小会儿。 */
export const CALL_RESTART_GRACE_MS = 2_000

const MUTED = { color: TOKENS.muted }

/* 桌面面板 / 旧面板沿用的小控件（设置页用下面的大胶囊）。 */
const BTN = {
  padding: '3px 9px',
  borderRadius: 8,
  border: `1px solid ${TOKENS.line}`,
  background: 'rgba(255,255,255,.05)',
  color: TOKENS.text,
  font: `12px/1.4 ${FONT}`,
  cursor: 'pointer',
}
const BTN_DISABLED = { ...BTN, opacity: 0.45, cursor: 'not-allowed' }
const PANEL = {
  width: 360,
  maxHeight: 'calc(100vh - 196px)',
  overflow: 'auto',
  padding: '12px 13px',
  borderRadius: 14,
  background: 'rgba(11,23,38,.95)',
  border: `1px solid ${TOKENS.line}`,
  boxShadow: '0 14px 40px #00000066',
  color: TOKENS.text,
  font: `12px/1.5 ${FONT}`,
  pointerEvents: 'auto',
}

/* 设置页 / 通话条上的新控件。 */
const PILL = {
  display: 'inline-flex',
  alignItems: 'center',
  justifyContent: 'center',
  gap: 6,
  flex: '0 0 auto',
  whiteSpace: 'nowrap',
  minHeight: 28,
  padding: '4px 13px',
  borderRadius: 999,
  border: `1px solid ${TOKENS.line}`,
  background: 'transparent',
  color: TOKENS.text,
  font: `12px/1.3 ${FONT}`,
  cursor: 'pointer',
  transition: `background ${MOTION.hover}ms ease, border-color ${MOTION.hover}ms ease, color ${MOTION.hover}ms ease, opacity ${MOTION.hover}ms ease`,
}
const PILL_PRIMARY = { ...PILL, background: TOKENS.signal, borderColor: 'transparent', color: TOKENS.abyss, fontWeight: 600 }
const PILL_LIVE = { ...PILL, background: TOKENS.live, borderColor: 'transparent', color: '#1A0710', fontWeight: 600 }
const PILL_DISABLED = { opacity: 0.42, cursor: 'not-allowed' }
const CHIP = {
  display: 'inline-flex',
  alignItems: 'center',
  gap: 4,
  padding: '3px 9px',
  borderRadius: 999,
  border: `1px solid ${TOKENS.line}`,
  background: 'rgba(255,255,255,.04)',
  color: TOKENS.muted,
  font: `11px/1.4 ${FONT}`,
  whiteSpace: 'nowrap',
}
const CHIP_ACTIVE = {
  ...CHIP,
  borderColor: 'rgba(87,215,242,.55)',
  background: 'rgba(87,215,242,.12)',
  color: TOKENS.signal,
}
const CARD = {
  display: 'grid',
  gap: 10,
  padding: '14px 16px 15px',
  borderRadius: 14,
  background: TOKENS.surface,
  border: `1px solid ${TOKENS.line}`,
}
const ROW = { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, minHeight: 26 }
const NUMS = { fontVariantNumeric: 'tabular-nums', fontFeatureSettings: '"tnum" 1' }

/* ------------------------------------------------------------------ */
/* 图标：内联 SVG，24 网格 / stroke 1.7 / round cap+join / currentColor */
/* ------------------------------------------------------------------ */

/**
 * 图标描述（纯数据，Node 测试可直接断言，不需要 React）。
 * `parts` 里每个元素渲染成 `<tag attrs>`，默认继承外层的 stroke 设置。
 */
export const ICONS = Object.freeze({
  /** 微信视频通话式镜头：圆角机身 + 右侧三角镜头。 */
  videoCall: Object.freeze({
    viewBox: '0 0 24 24',
    strokeWidth: 1.7,
    fill: 'none',
    parts: Object.freeze([
      Object.freeze({ tag: 'rect', attrs: Object.freeze({ x: 2.5, y: 5.5, width: 12, height: 13, rx: 3.5 }) }),
      Object.freeze({ tag: 'path', attrs: Object.freeze({ d: 'M14.5 10.4 21.2 6.6v10.8l-6.7-3.8z' }) }),
    ]),
  }),
  /** 陪伴设置：两条滑杆 + 两个圆钮。 */
  sliders: Object.freeze({
    viewBox: '0 0 24 24',
    strokeWidth: 1.7,
    fill: 'none',
    parts: Object.freeze([
      Object.freeze({ tag: 'path', attrs: Object.freeze({ d: 'M4 8h16' }) }),
      Object.freeze({ tag: 'circle', attrs: Object.freeze({ cx: 9.2, cy: 8, r: 2.6 }) }),
      Object.freeze({ tag: 'path', attrs: Object.freeze({ d: 'M4 16h16' }) }),
      Object.freeze({ tag: 'circle', attrs: Object.freeze({ cx: 15, cy: 16, r: 2.6 }) }),
    ]),
  }),
})

function renderIcon(name, { size = 18, color = 'currentColor', title = '', extra = null } = {}) {
  const icon = ICONS[name]
  if (!React || !icon) return null
  const children = icon.parts.map((part, index) => el(part.tag, { key: `p${index}`, ...part.attrs }))
  if (extra) children.push(extra)
  return el('svg', {
    viewBox: icon.viewBox,
    width: size,
    height: size,
    fill: icon.fill,
    stroke: icon.strokeWidth ? color : 'none',
    strokeWidth: icon.strokeWidth || undefined,
    strokeLinecap: icon.strokeWidth ? 'round' : undefined,
    strokeLinejoin: icon.strokeWidth ? 'round' : undefined,
    color,
    'aria-hidden': title ? undefined : 'true',
    role: title ? 'img' : undefined,
    focusable: 'false',
    style: { display: 'block', flex: '0 0 auto', color },
  }, ...children)
}

/** 视频通话镜头图标（默认 18px，颜色继承 currentColor）。 */
export function VideoCallIcon({ size = 18, color = 'currentColor', title = '' } = {}) {
  if (!React) return null
  return renderIcon('videoCall', { size, color, title })
}

/** 陪伴设置（滑杆）图标。 */
export function SettingsIcon({ size = 18, color = 'currentColor', title = '' } = {}) {
  if (!React) return null
  return renderIcon('sliders', { size, color, title })
}

/** 大肥鱼本体：直接用系统鲸鱼 emoji（不再手画剪影，也不引图片）。 */
export const WHALE_GLYPH = '🐳'
/** 系统 emoji 字体栈：`color` 不再影响 emoji，参数保留以兼容调用方。 */
export const WHALE_EMOJI_FONT = '"Apple Color Emoji","Segoe UI Emoji","Noto Color Emoji",sans-serif'

/** 空态 / 徽标 / 设置页会话卡共用的大肥鱼标记。 */
export function WhaleMark({ size = 96, color = TOKENS.signal, title = '' } = {}) {
  if (!React) return null
  // `color` is accepted for API compatibility; system emoji carry their own palette.
  void color
  return el('span', {
    'data-fatfish-whale': 'emoji',
    role: title ? 'img' : undefined,
    'aria-label': title || undefined,
    'aria-hidden': title ? undefined : 'true',
    title: title || undefined,
    style: {
      display: 'inline-flex',
      alignItems: 'center',
      justifyContent: 'center',
      fontSize: size,
      lineHeight: 1,
      fontFamily: WHALE_EMOJI_FONT,
      userSelect: 'none',
    },
  }, WHALE_GLYPH)
}

/* ------------------------------------------------------------------ */
/* 纯函数：状态 → 文案 / 徽标 / 相位（Node 可测）                        */
/* ------------------------------------------------------------------ */

/** Which badge a session row shows: `'companion'`, `'call'`, or null. */
export function badgeFor(status, sessionId) {
  if (!status || status.bound !== true) return null
  const boundId = status.session?.sessionId || status.call?.sessionId || null
  if (!boundId || boundId !== sessionId) return null
  const state = status.call?.state || 'idle'
  return state === 'active' || state === 'ringing' ? 'call' : 'companion'
}

/**
 * Session "⋯" menu entry: the frozen companion session is the only one that can
 * be called; every other session offers "let her read this chat" instead of a
 * second call button.
 */
export function menuActionFor(status, sessionId) {
  const boundId = status?.session?.sessionId || null
  const callState = status?.call?.state || 'idle'
  const inCall = callState === 'active' || callState === 'ringing'
  if (inCall && status?.call?.sessionId === sessionId) return { kind: 'end', text: '挂断通话' }
  if (inCall) return { kind: 'none', text: '另一个会话正在通话' }
  if (boundId !== sessionId) return { kind: 'bind', text: '让她读这条聊天' }
  return { kind: 'start', text: '开始陪伴通话' }
}

/**
 * B4: which Session the UI's "打开会话" opens. Her home Session is the fixed
 * one (`companion.home.sessionId`); the bound chat is only a fallback for an
 * older host that does not report `home`.
 */
export function conversationTargetOf(status) {
  const home = status?.companion?.home?.sessionId
  if (typeof home === 'string' && home.trim()) return home.trim()
  return typeof status?.session?.sessionId === 'string' && status.session.sessionId
    ? status.session.sessionId
    : null
}

/** Human line for the hover card / HUD (`now` is the local clock). */
export function callStatusText(status, { now = Date.now() } = {}) {
  const call = status?.call || {}
  switch (call.state) {
    case 'ringing':
      return '她打来了…'
    case 'active':
      return `通话中 ${callClockText({ state: 'active', since: call.since, durationMs: call.durationMs }, { now })}`
    case 'ended':
      return `刚结束 · ${callClockText({ state: 'ended', durationMs: call.durationMs })} · 已记录`
    default:
      return status?.bound ? '陪伴中 · 空闲' : '未绑定会话'
  }
}

/** `8 分钟前` style label for the missed-call line. */
export function relativeTime(at, { now = Date.now() } = {}) {
  if (!Number.isFinite(at) || at <= 0) return ''
  const delta = Math.max(0, now - at)
  const minute = 60_000
  if (delta < minute) return '刚刚'
  if (delta < 60 * minute) return `${Math.floor(delta / minute)} 分钟前`
  if (delta < 24 * 60 * minute) return `${Math.floor(delta / (60 * minute))} 小时前`
  return `${Math.floor(delta / (24 * 60 * minute))} 天前`
}

/** One line for the records list. */
export function recordLine(record, { now = Date.now() } = {}) {
  if (!record || typeof record !== 'object') return ''
  const when = relativeTime(record.endedAt, { now })
  const length = callClockText({ state: 'ended', durationMs: record.durationMs })
  const missed = record.missed === true ? ' · 未接' : ''
  return `${when} · ${length}${missed} · ${record.sessionId || '—'}`
}

/** The call button label/content for a desktop-panel status snapshot. */
export function callButtonFor(status) {
  const state = status?.call?.state || 'idle'
  if (state === 'active' || state === 'ringing') return { kind: 'end', text: '挂断通话' }
  return { kind: 'start', text: '开始陪伴通话' }
}

/** `prefers-reduced-motion` 开关（可注入 window 方便测试）。 */
export function prefersReducedMotion(win = typeof window !== 'undefined' ? window : null) {
  try {
    if (!win || typeof win.matchMedia !== 'function') return false
    const media = win.matchMedia('(prefers-reduced-motion: reduce)')
    return media?.matches === true
  } catch {
    return false
  }
}

/** connecting 至少停留多久：普通 1100ms，reduced 300ms。 */
export function connectingFloorMs(reducedMotion = false) {
  return reducedMotion ? CALL_FLOOR_REDUCED_MS : CALL_FLOOR_MS
}

/**
 * 通话页相位（纯函数，宿主是唯一时钟）。
 *
 *   empty      → 没绑定会话
 *   connecting → 正在接通（本地至少停 floorMs）
 *   iris       → 接通瞬间：信号闪现（glitchMs）+ 横条揭示（irisMs - glitchMs）
 *   live       → 通话条
 *   ended      → 已挂断
 *   timeout    → 没能接通
 *
 * @param {object} input
 * @param {boolean} [input.bound]       host 报告的绑定状态
 * @param {string}  [input.hostState]   host call state (`idle|ringing|active|ended|missed`)
 * @param {boolean} [input.joinedInCall] 打开页面时会话已在通话中 → 直接 live
 * @param {number}  [input.startedAt]   本地发起呼叫的时刻
 * @param {number}  [input.restartedAt] 「再打一次」的时刻（覆盖 startedAt）
 * @param {number}  [input.now]         本地时钟
 */
export function callPhaseFor({
  bound = false,
  hostState = 'idle',
  joinedInCall = false,
  startedAt = 0,
  restartedAt = 0,
  now = 0,
  floorMs = CALL_FLOOR_MS,
  irisMs = CALL_IRIS_MS,
  timeoutMs = CALL_TIMEOUT_MS,
} = {}) {
  if (!bound) return hostState === 'active' ? 'live' : 'empty'
  const dialAt = restartedAt > 0 ? restartedAt : startedAt
  if (hostState === 'active' && (joinedInCall || dialAt <= 0)) return 'live'
  if (hostState === 'ended' || hostState === 'missed') {
    // 刚点了「再打一次」：宿主还有一帧 ended，别闪回挂断条。
    if (!(dialAt > 0 && now - dialAt < CALL_RESTART_GRACE_MS)) {
      return hostState === 'missed' ? 'ended' : 'ended'
    }
  }
  if (hostState === 'ringing') return 'connecting'
  if (dialAt <= 0) return 'connecting'
  if (hostState === 'active') {
    const settleAt = dialAt + floorMs
    if (now < settleAt) return 'connecting'
    return now - settleAt >= irisMs ? 'live' : 'iris'
  }
  return now - dialAt >= timeoutMs ? 'timeout' : 'connecting'
}

/**
 * `iris` 内部的第二层时间线：先信号闪现（glitch），再横条揭示（reveal）。
 * 纯函数；`irisStartedAt` 是首次进入 iris 的本地时刻（0 = 还没记到）。
 */
export function callRevealSeg({ phase = '', irisStartedAt = 0, now = 0, glitchMs = CALL_GLITCH_MS } = {}) {
  if (phase !== 'iris') return null
  const elapsed = Number.isFinite(irisStartedAt) && irisStartedAt > 0 && Number.isFinite(now)
    ? Math.max(0, now - irisStartedAt)
    : 0
  return elapsed < glitchMs ? 'glitch' : 'reveal'
}

/**
 * 宿主已经 `active` 时，本地把 `iris` 撑满 glitch+reveal 再落到 `live`，
 * 避免慢一拍的状态帧把揭示动画截断。reduced motion 直接瞬切。
 */
export function holdIrisPhase(phase, { irisStartedAt = 0, now = 0, reducedMotion = false, irisMs = CALL_IRIS_MS } = {}) {
  if (phase !== 'live') return phase
  if (reducedMotion) return 'live'
  if (!(Number.isFinite(irisStartedAt) && irisStartedAt > 0) || !Number.isFinite(now)) return 'live'
  return now - irisStartedAt < irisMs ? 'iris' : 'live'
}

/** 该相位是否让舞台让位（connecting 藏 / reveal 段才放出来）。 */
export function callPhaseDataset(phase, { reveal = false } = {}) {
  if (reveal) return 'active'
  if (phase === 'connecting' || phase === 'iris') return 'connecting'
  if (phase === 'live') return 'active'
  return ''
}

/** 通话条计时：只读宿主 `since` / `durationMs`，客户端不累加。 */
export function callBarTimerText(call, { now = Date.now() } = {}) {
  const state = call?.state || 'idle'
  if (state === 'active') {
    return callClockText({ state: 'active', since: call.since, durationMs: call.durationMs }, { now })
  }
  if (state === 'ended' || state === 'missed') {
    return callClockText({ state: 'ended', durationMs: call.durationMs })
  }
  return '00:00'
}

/** 通话条左边的状态词。 */
export function callBarLabel(call) {
  const state = call?.state || 'idle'
  if (state === 'active') return '通话中'
  if (state === 'ended') return '已挂断'
  if (state === 'missed') return '未接来电'
  if (state === 'ringing') return '来电'
  return '等待接通'
}

/* ------------------------------------------------------------------ */
/* 纯函数：说话 / 静音 / 场景 / 热情（陪伴设置「说话」分区）             */
/* ------------------------------------------------------------------ */

const BUDGET_WINDOWS = Object.freeze({
  tenMin: { id: 'tenMin', label: '10 分钟', used: ['tenMin', 'last10Min', 'speakLast10Min'], limit: ['speakPer10Min'] },
  hour: { id: 'hour', label: '1 小时', used: ['hour', 'lastHour', 'speakLastHour', 'textLastHour'], limit: ['speakPerHour', 'textPerHour'] },
  day: { id: 'day', label: '今天', used: ['day', 'lastDay', 'speakLastDay'], limit: ['speakPerDay'] },
})

function firstNumber(source, keys) {
  if (!source || typeof source !== 'object') return null
  for (const key of keys) {
    if (Number.isFinite(source[key])) return source[key]
  }
  return null
}

/**
 * 「说话量」三行读数：10 分钟 / 1 小时 / 今天 的上限与已用。
 *
 * 数据来自 `GET op=companion-state` 的 `policy`（= 宿主 `policy.snapshot()`：
 * `windows` 是已用条数，`limits` 是配置上限；老 payload 里上限也可能平铺）。
 * 读不到就返回空数组，由调用方显示安静的空态。
 */
export function speechBudgetRows(source) {
  const policy = source?.policy && typeof source.policy === 'object'
    ? source.policy
    : (source?.budget && typeof source.budget === 'object' ? source.budget : source || {})
  const windows = policy.windows && typeof policy.windows === 'object' ? policy.windows : {}
  const limits = policy.limits && typeof policy.limits === 'object' ? policy.limits : {}
  const rows = []
  for (const spec of Object.values(BUDGET_WINDOWS)) {
    const used = firstNumber(windows, spec.used) ?? firstNumber(policy, spec.used)
    const limit = firstNumber(limits, spec.limit) ?? firstNumber(policy, spec.limit)
    if (used == null && limit == null) continue
    rows.push({ id: spec.id, label: spec.label, used, limit })
  }
  return rows
}

/** 预算条的填充百分比（没有上限时 0）。 */
export function budgetMeterPercent(row) {
  if (!row || !Number.isFinite(row.used) || !Number.isFinite(row.limit) || row.limit <= 0) return 0
  return Math.max(0, Math.min(100, Math.round((row.used / row.limit) * 100)))
}

/** `3 / 6` 或 `3 条`。 */
export function budgetLine(row) {
  if (!row) return '—'
  const used = Number.isFinite(row.used) ? String(row.used) : '—'
  return Number.isFinite(row.limit) ? `${used} / ${row.limit}` : `${used} 条`
}

/** 静音剩余文案（`未静音` / `静音中 · 还需 12 分`）。 */
export function muteRemainingText(mutedUntil, { now = Date.now() } = {}) {
  if (!Number.isFinite(mutedUntil) || mutedUntil <= 0) return '未静音'
  const left = mutedUntil - now
  if (left <= 0) return '未静音'
  const minutes = Math.ceil(left / 60_000)
  if (minutes < 60) return `静音中 · 还需 ${minutes} 分`
  const hours = Math.floor(minutes / 60)
  const rest = minutes % 60
  return rest ? `静音中 · 还需 ${hours} 小时 ${rest} 分` : `静音中 · 还需 ${hours} 小时`
}

/** 当前是否静音（宿主 `muted` 或 `mutedUntil` 在未来）。 */
export function muteIsActive(source, { now = Date.now() } = {}) {
  const policy = source?.policy && typeof source.policy === 'object' ? source.policy : source || {}
  if (policy.muted === true) return true
  return Number.isFinite(policy.mutedUntil) && policy.mutedUntil > now
}

/**
 * 安静时段（静默 / quiet hours）只读行。
 *
 * 宿主 `companion-state` 顶层的 `quietHours` 是权威来源（routes.js 从
 * `policy.config.quietHours` 透出）；同时认 `policy.quietHours` /
 * `policy.config.quietHours` / `quiet.hours`，老宿主读不到时返回空数组，
 * 由调用方显示降级文案。
 */
export function quietHoursLines(source) {
  const policy = source?.policy && typeof source.policy === 'object' ? source.policy : source || {}
  const candidates = [
    source && source.quietHours,
    policy.quietHours,
    policy.config && policy.config.quietHours,
    policy.quiet && policy.quiet.hours,
    Array.isArray(source) ? source : null,
  ]
  const raw = candidates.find(Array.isArray) || []
  return raw
    .filter(item => typeof item === 'string' && item.trim())
    .map(item => {
      const [from, to] = item.split('-').map(part => part.trim())
      return to ? `${from} – ${to}` : from
    })
}

/**
 * 热情档位：安静 / 正常 / 热情（本轮只读，后端还没有旋钮）。
 *
 * TODO(companion-2.0)：下一轮接入时把档位映射到 policy 的 speakPer10Min /
 * speakPerHour / speakPerDay（安静 ≈ 1/3 预算，热情 ≈ 1.5 倍）并在这里加写入
 * 接口；本轮只读，别在前端伪造 POST。
 */
export const PASSION_TIERS = Object.freeze([
  Object.freeze({ id: 'quiet', label: '安静', hint: '只在被叫到时才开口' }),
  Object.freeze({ id: 'normal', label: '正常', hint: '按预算和场景自然插话' }),
  Object.freeze({ id: 'warm', label: '热情', hint: '更主动地陪聊（下一轮接入）' }),
])

/** 「下一轮接入」说明——后端旋钮还没有，别伪造写接口。 */
export const PASSION_LOCK_NOTE = '下一轮接入：会映射到 10 分钟 / 1 小时 / 今天的说话预算'

/**
 * 说话间隔预设（Companion 2.0）：两次主动开口之间的最小间隔，运行时生效。
 * 0 = 关闭（默认高亮）；重启回到宿主配置的 `minGapSec`（默认 0）。
 */
export const SPEECH_GAP_PRESETS = Object.freeze([
  Object.freeze({ seconds: 0, label: '关闭' }),
  Object.freeze({ seconds: 15, label: '15 秒' }),
  Object.freeze({ seconds: 30, label: '30 秒' }),
  Object.freeze({ seconds: 60, label: '1 分钟' }),
  Object.freeze({ seconds: 180, label: '3 分钟' }),
])

/** 当前生效的说话间隔（秒）：宿主没给 / 非法值都回落到 0（关闭）。 */
export function speechGapSeconds(policy) {
  const raw = policy && typeof policy === 'object' ? policy.minGapSec : null
  const value = Number(raw)
  return Number.isFinite(value) && value > 0 ? value : 0
}

const GAP_ACTIVE = { ...PILL, borderColor: 'rgba(87,215,242,.55)', color: TOKENS.signal, background: 'rgba(87,215,242,.10)' }

/**
 * 当前热情档：静音 / 安静时段 → `quiet`，其余 → `normal`（`warm` 尚无写入通道）。
 * `locked: true` 表示只读展示。
 */
export function passionTierFor(source, { now = Date.now() } = {}) {
  const policy = source?.policy && typeof source.policy === 'object' ? source.policy : source || {}
  const quiet = policy.quiet === true
    || (Number.isFinite(policy.quietUntil) && policy.quietUntil > now)
    || muteIsActive(policy, { now })
  return { current: quiet ? 'quiet' : 'normal', locked: true, writable: false }
}

/* ------------------------------------------------------------------ */
/* 样式注入（动效 + 通话期舞台让位）                                     */
/* ------------------------------------------------------------------ */

const STYLE_ID = 'fatfish-companion-ui-style'

/**
 * 通话期舞台：connecting 藏起来（blur + 微缩），iris 的 reveal 段由
 * `data-fatfish-call-reveal="1"` 触发横条揭示（clip-path + filter），
 * 结束后回到 active 常态。位置/transform 全程不动，只做视觉聚合。
 */
export const CALL_STAGE_CSS = [
  '#live2d-fatfish-stage{will-change:opacity,filter,clip-path}',
  `html[data-fatfish-call="connecting"] #live2d-fatfish-stage{opacity:0!important;filter:blur(6px)!important;transform:scale(.98)!important;clip-path:inset(0);transition:opacity ${MOTION.panel}ms ease,filter ${MOTION.panel}ms ease,transform ${MOTION.panel}ms ease!important}`,
  'html[data-fatfish-call="active"] #live2d-fatfish-stage{opacity:1;transform:none;transition:none!important}',
  `html[data-fatfish-call="active"][data-fatfish-call-reveal="1"] #live2d-fatfish-stage{animation:fatfish-call-reveal ${CALL_REVEAL_MS}ms cubic-bezier(.2,.72,.24,1) both!important}`,
  '@keyframes fatfish-call-reveal{0%{clip-path:inset(48% 0 48% 0);filter:blur(8px) brightness(1.6) saturate(0)}55%{clip-path:inset(18% 0 18% 0);filter:blur(3px) brightness(1.2) saturate(.65)}100%{clip-path:inset(0 0 0 0);filter:blur(0) brightness(1) saturate(1)}}',
].join('\n')

function styleSheet() {
  return [
    '@keyframes fatfish-breathe{0%,100%{box-shadow:0 0 0 0 rgba(61,220,132,.33)}50%{box-shadow:0 0 0 5px rgba(61,220,132,0)}}',
    '.fatfish-pulse{animation:fatfish-breathe 1.8s ease-in-out infinite}',
    '@keyframes fatfish-ring{0%{transform:scale(.7);opacity:.55}70%{opacity:.14}100%{transform:scale(2.1);opacity:0}}',
    '@keyframes fatfish-dot{0%,80%,100%{opacity:.25;transform:translateY(0)}40%{opacity:1;transform:translateY(-2px)}}',
    '@keyframes fatfish-bar-in{from{opacity:0;transform:translateY(-6px)}to{opacity:1;transform:translateY(0)}}',
    '@keyframes fatfish-live{0%,100%{opacity:1}50%{opacity:.35}}',
    // 连接期：图标上缓慢扫过的横向扫描线。
    '@keyframes fatfish-scan{0%{transform:translateY(-26px);opacity:0}18%{opacity:.75}82%{opacity:.75}100%{transform:translateY(26px);opacity:0}}',
    // 信号闪现：整层快速衰减 + 3–4 条高亮带上下位移 + 文案 RGB 错位闪两下。
    '@keyframes fatfish-glitch-out{0%{opacity:.92}14%{opacity:.32}32%{opacity:.86}52%{opacity:.22}72%{opacity:.55}100%{opacity:0}}',
    '@keyframes fatfish-glitch-band{0%{transform:translateY(-12px)}50%{transform:translateY(14px)}100%{transform:translateY(-12px)}}',
    '@keyframes fatfish-glitch-rgb{0%,100%{text-shadow:2px 0 rgba(255,92,122,.5),-2px 0 rgba(87,215,242,.5)}50%{text-shadow:-2px 0 rgba(255,92,122,.45),2px 0 rgba(87,215,242,.45)}}',
    `.fatfish-call-ring{position:absolute;inset:0;border-radius:999px;border:1px solid ${TOKENS.signal};opacity:0;animation:fatfish-ring ${MOTION.ring}ms ease-out infinite}`,
    '.fatfish-call-ring--2{animation-delay:400ms}',
    '.fatfish-call-ring--3{animation-delay:800ms}',
    '.fatfish-call-scan{position:absolute;left:12px;right:12px;top:50%;height:1px;background:linear-gradient(90deg,transparent,rgba(87,215,242,.7),transparent);animation:fatfish-scan 2600ms ease-in-out infinite;pointer-events:none}',
    '.fatfish-call-glitch{position:absolute;inset:0;z-index:3;pointer-events:none;mix-blend-mode:screen;animation:fatfish-glitch-out 480ms ease-out forwards}',
    '.fatfish-call-glitch::before{content:"";position:absolute;inset:0;background:repeating-linear-gradient(0deg,rgba(87,215,242,.16) 0 1px,transparent 1px 3px)}',
    '.fatfish-call-glitch-band{position:absolute;left:0;right:0;height:6px;background:rgba(87,215,242,.2);box-shadow:0 0 14px rgba(87,215,242,.3);animation:fatfish-glitch-band 520ms ease-in-out infinite}',
    '.fatfish-call-glitch-band--1{animation-delay:50ms}',
    '.fatfish-call-glitch-band--2{animation-delay:150ms}',
    '.fatfish-call-glitch-band--3{animation-delay:240ms}',
    '.fatfish-call-glitch-band--4{animation-delay:330ms}',
    '.fatfish-call-rgb{animation:fatfish-glitch-rgb 200ms steps(2,end) 2}',
    '.fatfish-call-dots span{display:inline-block;width:4px;height:4px;border-radius:999px;background:#57D7F2;margin-inline-start:3px;animation:fatfish-dot 1200ms ease-in-out infinite}',
    '.fatfish-call-dots span:nth-child(2){animation-delay:160ms}',
    '.fatfish-call-dots span:nth-child(3){animation-delay:320ms}',
    `.fatfish-call-bar{animation:fatfish-bar-in ${MOTION.panel}ms ease-out both}`,
    '.fatfish-call-dot{animation:fatfish-live 2000ms ease-in-out infinite}',
    `.fatfish-btn{white-space:nowrap;transition:background ${MOTION.hover}ms ease,border-color ${MOTION.hover}ms ease,color ${MOTION.hover}ms ease,opacity ${MOTION.hover}ms ease}`,
    '.fatfish-btn:hover:not(:disabled){background:rgba(255,255,255,.08)}',
    '.fatfish-btn-solid:hover:not(:disabled){filter:brightness(1.08)}',
    '.fatfish-scroll{scrollbar-width:thin;scrollbar-color:rgba(255,255,255,.18) transparent}',
    CALL_STAGE_CSS,
    '@media (prefers-reduced-motion: reduce){',
    '.fatfish-pulse,.fatfish-call-ring,.fatfish-call-scan,.fatfish-call-glitch,.fatfish-call-glitch-band,.fatfish-call-rgb,.fatfish-call-dots span,.fatfish-call-bar,.fatfish-call-dot{animation:none!important}',
    '.fatfish-call-glitch{display:none!important}',
    'html[data-fatfish-call="connecting"] #live2d-fatfish-stage{filter:none!important;transform:none!important;transition:none!important;clip-path:none!important}',
    'html[data-fatfish-call="active"] #live2d-fatfish-stage{transition:none!important;filter:none!important}',
    'html[data-fatfish-call="active"][data-fatfish-call-reveal="1"] #live2d-fatfish-stage{animation:none!important;clip-path:none!important;filter:none!important}',
    '}',
  ].join('\n')
}

/**
 * 全量样式文本：运行时注入一次，也导出给静态预演 / 测试直接复用。
 * 所有动画都在这里，组件只负责挂 class 与 dataset。
 */
export const COMPANION_CSS = styleSheet()

function ensureStyles(doc) {
  if (!doc || !doc.createElement || !doc.head || doc.getElementById(STYLE_ID)) return false
  const style = doc.createElement('style')
  style.id = STYLE_ID
  style.textContent = COMPANION_CSS
  doc.head.appendChild(style)
  return true
}

/* ------------------------------------------------------------------ */
/* React hook + 小组件                                                 */
/* ------------------------------------------------------------------ */

function useCompanionStatus(poll, enabled = true) {
  if (!React) return null
  const value = React.useSyncExternalStore(poll.subscribe, poll.getSnapshot, poll.getSnapshot)
  React.useEffect(() => {
    if (!enabled) return undefined
    return poll.retain()
  }, [enabled, poll])
  return value
}

/** 样式只注入一次；徽标 / HUD 也要用这里的 keyframes。 */
function useCompanionStyles() {
  React.useEffect(() => {
    if (typeof document !== 'undefined') ensureStyles(document)
  }, [])
}

function useReducedMotion() {
  const [reduced, setReduced] = React.useState(() => prefersReducedMotion())
  React.useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return undefined
    let media = null
    try { media = window.matchMedia('(prefers-reduced-motion: reduce)') } catch { return undefined }
    if (!media) return undefined
    const onChange = () => setReduced(prefersReducedMotion())
    if (typeof media.addEventListener === 'function') {
      media.addEventListener('change', onChange)
      return () => media.removeEventListener('change', onChange)
    }
    if (typeof media.addListener === 'function') {
      media.addListener(onChange)
      return () => media.removeListener(onChange)
    }
    return undefined
  }, [])
  return reduced
}

/** 250ms 时钟：只在 connecting / iris 期间跑，live 之后交给共享 1Hz store。 */
function useCallClock(active) {
  const [now, setNow] = React.useState(() => Date.now())
  React.useEffect(() => {
    if (!active) return undefined
    setNow(Date.now())
    const timer = setInterval(() => setNow(Date.now()), 250)
    if (typeof timer.unref === 'function') timer.unref()
    return () => clearInterval(timer)
  }, [active])
  return now
}

/* ------------------------------------------------------------------ */
/* 通话页小组件                                                        */
/* ------------------------------------------------------------------ */

function StageBackdrop({ children }) {
  return el('div', {
    'aria-hidden': 'true',
    style: {
      position: 'absolute',
      inset: 0,
      background: `radial-gradient(120% 78% at 50% 30%, ${TOKENS.deep} 0%, ${TOKENS.abyss} 62%, ${TOKENS.abyss} 100%)`,
      pointerEvents: 'none',
    },
  }, children)
}

/** 信号闪现期的 4 条高亮带：固定位置/高度，避免 250ms 重渲染时随机乱跳。 */
const GLITCH_BANDS = Object.freeze([
  Object.freeze({ top: 13, height: 7 }),
  Object.freeze({ top: 36, height: 12 }),
  Object.freeze({ top: 58, height: 6 }),
  Object.freeze({ top: 79, height: 10 }),
])

function ConnectingStage({ phase, hostState, onAnswer, onDecline, onCancel }) {
  const iris = phase === 'iris'
  const ringing = hostState === 'ringing' && !iris
  return el('div', {
    'data-testid': 'live2d-call-connecting',
    'data-fatfish-call-phase': phase,
    style: {
      position: 'relative',
      flex: '1 1 auto',
      display: 'flex',
      flexDirection: 'column',
      alignItems: 'center',
      justifyContent: 'center',
      gap: 34,
      minHeight: 0,
      padding: '24px 20px 40px',
    },
  },
  el('div', {
    'aria-hidden': 'true',
    style: { position: 'relative', width: 96, height: 96, display: 'grid', placeItems: 'center' },
  },
  el('span', { className: 'fatfish-call-ring' }),
  el('span', { className: 'fatfish-call-ring fatfish-call-ring--2' }),
  el('span', { className: 'fatfish-call-ring fatfish-call-ring--3' }),
  el('span', {
    className: iris ? 'fatfish-call-rgb' : undefined,
    style: {
      position: 'relative',
      display: 'grid',
      placeItems: 'center',
      width: 64,
      height: 64,
      borderRadius: 999,
      overflow: 'hidden',
      background: 'rgba(87,215,242,.10)',
      border: '1px solid rgba(87,215,242,.34)',
      boxShadow: '0 0 38px rgba(87,215,242,.18)',
    },
  },
  iris ? null : el('span', { className: 'fatfish-call-scan', 'aria-hidden': 'true' }),
  el(VideoCallIcon, { size: 28, color: iris ? TOKENS.ok : TOKENS.signal }))),
  el('div', {
    style: { display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 10, textAlign: 'center' },
  },
  el('div', {
    'data-testid': 'live2d-call-caption',
    'aria-live': 'polite',
    className: iris ? 'fatfish-call-rgb' : undefined,
    style: { display: 'flex', alignItems: 'center', gap: 2, font: `500 14px/1.5 ${FONT}`, color: TOKENS.text, letterSpacing: 0.2 },
  },
  el('span', null, iris ? '已接通' : (ringing ? '她打来了…' : '正在接通 大肥鱼…')),
  iris || ringing
    ? null
    : el('span', { className: 'fatfish-call-dots', 'aria-hidden': 'true' }, el('span'), el('span'), el('span'))),
  el('div', {
    style: { font: `12px/1.6 ${FONT}`, color: TOKENS.muted },
  }, iris ? '信号不稳，正在把她接过来' : (ringing ? '接起来就能听到她' : '她马上就来'))),
  el('div', { style: { display: 'flex', gap: 10, alignItems: 'center', marginTop: 6 } },
    ringing
      ? el('button', {
        type: 'button',
        'data-testid': 'live2d-call-answer',
        onClick: onAnswer,
        className: 'fatfish-btn fatfish-btn-solid',
        style: { ...PILL_PRIMARY, minWidth: 96 },
      }, '接听')
      : null,
    ringing
      ? el('button', {
        type: 'button',
        'data-testid': 'live2d-call-decline',
        onClick: onDecline,
        className: 'fatfish-btn',
        style: { ...PILL },
      }, '拒接')
      : el('button', {
        type: 'button',
        'data-testid': 'live2d-call-cancel',
        onClick: onCancel,
        className: 'fatfish-btn',
        style: { ...PILL, color: TOKENS.muted },
      }, '取消')),
  // 信号条纹层：只在 iris 挂载，480ms 后自己淡完（纯 CSS，无 canvas）。
  iris
    ? el('div', { className: 'fatfish-call-glitch', 'aria-hidden': 'true' },
      ...GLITCH_BANDS.map((band, index) => el('span', {
        key: `band-${index}`,
        className: `fatfish-call-glitch-band fatfish-call-glitch-band--${index + 1}`,
        style: { top: `${band.top}%`, height: band.height },
      })))
    : null)
}

function CallBar({ status, phase, busy, onHangup, onOpenConversation, onRedial }) {
  const call = status?.call || {}
  const live = phase === 'live'
  const timer = callBarTimerText(call)
  const sessionTitle = status?.session?.title || ''
  const dot = live ? TOKENS.live : (phase === 'ended' ? TOKENS.muted : TOKENS.signal)
  return el('div', {
    'data-testid': 'live2d-call-bar',
    'data-fatfish-call-state': call.state || 'idle',
    className: 'fatfish-call-bar',
    style: {
      display: 'flex',
      alignItems: 'center',
      gap: 12,
      width: '100%',
      maxWidth: 760,
      margin: '10px auto 0',
      padding: '7px 10px 7px 14px',
      borderRadius: 14,
      background: 'rgba(16,31,49,.92)',
      border: `1px solid ${TOKENS.line}`,
      boxShadow: '0 8px 24px rgba(0,0,0,.28)',
      backdropFilter: 'blur(10px)',
      boxSizing: 'border-box',
    },
  },
  el('span', {
    'aria-hidden': 'true',
    className: live ? 'fatfish-call-dot' : undefined,
    style: { width: 8, height: 8, borderRadius: 999, background: dot, flex: '0 0 auto' },
  }),
  el('span', {
    'data-testid': 'live2d-call-timer',
    style: { ...NUMS, font: `600 13px/1.4 ${FONT}`, color: live ? TOKENS.text : TOKENS.muted, minWidth: 52 },
  }, timer),
  el('span', { style: { width: 1, height: 14, background: TOKENS.line, flex: '0 0 auto' } }),
  el('span', {
    style: {
      flex: '1 1 auto',
      minWidth: 0,
      overflow: 'hidden',
      textOverflow: 'ellipsis',
      whiteSpace: 'nowrap',
      font: `12px/1.5 ${FONT}`,
      color: TOKENS.muted,
    },
  }, `${phase === 'timeout' ? '没能接通' : callBarLabel(call)} · 大肥鱼${sessionTitle ? ` · ${sessionTitle}` : ''}`),
  el('span', { style: { display: 'flex', alignItems: 'center', gap: 8, flex: '0 0 auto' } },
    live || phase === 'iris'
      ? el('button', {
        type: 'button',
        'data-testid': 'live2d-call-hangup',
        disabled: busy,
        onClick: onHangup,
        className: 'fatfish-btn fatfish-btn-solid',
        style: busy ? { ...PILL_LIVE, ...PILL_DISABLED } : PILL_LIVE,
      }, '挂断')
      : el('button', {
        type: 'button',
        'data-testid': 'live2d-call-redial',
        disabled: busy,
        onClick: onRedial,
        className: 'fatfish-btn fatfish-btn-solid',
        style: busy ? { ...PILL_PRIMARY, ...PILL_DISABLED } : { ...PILL_PRIMARY, minWidth: 88 },
      }, phase === 'timeout' ? '再试一次' : '再打一次'),
    // 「打开会话」只在接通后出现；connecting 态不引导离开通话。
    live
      ? el('button', {
        type: 'button',
        'data-testid': 'live2d-call-open',
        onClick: onOpenConversation,
        className: 'fatfish-btn',
        style: PILL,
      }, '打开会话')
      : null))
}

function EmptyCallState({ onOpenSettings }) {
  return el('div', {
    'data-testid': 'live2d-call-empty',
    style: {
      flex: '1 1 auto',
      display: 'flex',
      flexDirection: 'column',
      alignItems: 'center',
      justifyContent: 'center',
      gap: 18,
      padding: '24px 20px 56px',
      textAlign: 'center',
    },
  },
  el('div', { style: { opacity: 0.5, color: TOKENS.signal } }, el(WhaleMark, { size: 96 })),
  el('div', { style: { display: 'grid', gap: 6 } },
    el('div', { style: { font: `500 15px/1.5 ${FONT}`, color: TOKENS.text } }, '还没有可读的聊天'),
    el('div', { style: { font: `12px/1.6 ${FONT}`, color: TOKENS.muted } }, '挑一条聊天让她读；她的对话固定写在「大肥鱼·陪伴」。')),
  el('button', {
    type: 'button',
    'data-testid': 'live2d-call-pick',
    onClick: onOpenSettings,
    className: 'fatfish-btn',
    style: PILL,
  }, '去挑一条会话'))
}

/* ------------------------------------------------------------------ */
/* 陪伴通话页（immersive call screen）                                  */
/* ------------------------------------------------------------------ */

/**
 * `main` key `live2d-call`：点开就是打电话。
 *
 * 进页自动开呼（host 已绑定、且不在 active/ringing）；本地 connecting 至少
 * 1500ms（reduced 300ms），host active 后 iris：信号闪现 460ms → 舞台横条揭示
 * 600ms → live 通话条。页面上没有任何设置；未绑定给安静空态。
 */
export function CallPanelPage({ poll, onOpenSettings, onOpenConversation }) {
  const status = useCompanionStatus(poll)
  const reduced = useReducedMotion()
  const [startedAt, setStartedAt] = React.useState(0)
  const [restartedAt, setRestartedAt] = React.useState(0)
  const [busy, setBusy] = React.useState('')
  const [openError, setOpenError] = React.useState('')
  const [settled, setSettled] = React.useState(false)
  const [cancelled, setCancelled] = React.useState(false)
  const dialedRef = React.useRef(false)
  // 首次进入 iris 的本地时刻：glitch / reveal 两段都以它为 0 点。
  const irisAtRef = React.useRef(0)

  const hostState = status?.call?.state || 'idle'
  const bound = status?.bound === true
  const known = status?.status === 'ok'
  const floorMs = connectingFloorMs(reduced)
  // 250ms 时钟只跑到相位落地为止（live/ended 之后交给共享 1Hz store）。
  const now = useCallClock(!settled)

  // 进页自动开呼：host 已绑定且不在通话中（ended 也算“不在通话中”→ 重新打）。
  React.useEffect(() => {
    if (!poll || !status || status.status !== 'ok' || status.bound !== true) return
    if (dialedRef.current) return
    if (hostState === 'active' || hostState === 'ringing') return
    dialedRef.current = true
    setStartedAt(Date.now())
    void poll.startCall()
  }, [poll, status, hostState])

  const irisStartedAt = irisAtRef.current
  const basePhase = cancelled
    ? 'ended'
    : !known
      ? 'boot'
      : callPhaseFor({
        bound,
        hostState,
        joinedInCall: hostState === 'active' && startedAt === 0 && restartedAt === 0,
        startedAt,
        restartedAt,
        now,
        floorMs,
        irisMs: reduced ? 0 : CALL_IRIS_MS,
      })
  const phase = holdIrisPhase(basePhase, { irisStartedAt, now, reducedMotion: reduced })
  const revealSeg = callRevealSeg({ phase, irisStartedAt, now })

  React.useEffect(() => {
    if (phase !== 'iris') {
      irisAtRef.current = 0
      return
    }
    if (!irisAtRef.current) irisAtRef.current = Date.now()
  }, [phase])

  // 相位一旦落地就停表；「再打一次」会重新打开。
  React.useEffect(() => {
    if (phase === 'live' || phase === 'empty' || phase === 'ended' || phase === 'timeout') setSettled(true)
    else if (phase === 'connecting' || phase === 'iris') setSettled(false)
  }, [phase])

  // 舞台：connecting 藏起来；iris 的 reveal 段用 data-fatfish-call-reveal
  // 触发横条揭示；live 停在 active 常态。位置不动，只做视觉聚合。
  React.useEffect(() => {
    if (typeof document === 'undefined') return
    const root = document.documentElement
    const reveal = revealSeg === 'reveal'
    const key = reveal ? 'active' : callPhaseDataset(phase)
    if (key) root.dataset.fatfishCall = key
    else delete root.dataset.fatfishCall
    if (reveal) root.dataset.fatfishCallReveal = '1'
    else delete root.dataset.fatfishCallReveal
  }, [phase, revealSeg])

  React.useEffect(() => () => {
    if (typeof document === 'undefined') return
    delete document.documentElement.dataset.fatfishCall
    delete document.documentElement.dataset.fatfishCallReveal
  }, [])

  useCompanionStyles()

  React.useEffect(() => {
    if (!openError) return undefined
    const timer = setTimeout(() => setOpenError(''), 3000)
    return () => clearTimeout(timer)
  }, [openError])

  if (!React || !poll) return null

  const run = async (kind, action) => {
    setBusy(kind)
    try { await action() } finally { setBusy('') }
  }
  const hangup = () => run('end', () => poll.endCall())
  const redial = () => {
    const at = Date.now()
    setRestartedAt(at)
    setStartedAt(at)
    setSettled(false)
    setCancelled(false)
    void run('start', () => poll.startCall())
  }
  const answer = () => run('answer', () => poll.answerCall())
  const decline = () => run('decline', () => poll.declineCall())
  // 取消：宿主要是还没真的开呼，end 会答 no-call；本地也直接落到「已挂断」条。
  const cancel = () => {
    setCancelled(true)
    void run('cancel', () => poll.endCall())
  }
  const openConversation = () => {
    let ok = false
    try { ok = onOpenConversation?.() !== false } catch { ok = false }
    setOpenError(ok ? '' : '打开会话失败')
  }

  const body = (() => {
    if (phase === 'boot') {
      return el('div', {
        'data-testid': 'live2d-call-boot',
        style: { flex: '1 1 auto', display: 'grid', placeItems: 'center', color: TOKENS.muted, font: `12px/1.6 ${FONT}` },
      }, '正在准备通话…')
    }
    if (phase === 'empty') return el(EmptyCallState, { onOpenSettings })
    if (phase === 'connecting' || phase === 'iris') {
      return el(ConnectingStage, {
        phase,
        hostState,
        onAnswer: answer,
        onDecline: decline,
        onCancel: cancel,
      })
    }
    return el('div', {
      style: { flex: '1 1 auto', display: 'flex', flexDirection: 'column', alignItems: 'center', minHeight: 0, width: '100%' },
    },
    el(CallBar, {
      status,
      phase,
      busy: busy !== '',
      onHangup: hangup,
      onRedial: redial,
      onOpenConversation: openConversation,
    }),
    openError
      ? el('div', {
        role: 'alert',
        'data-testid': 'live2d-call-open-error',
        style: {
          alignSelf: 'center',
          marginTop: 8,
          padding: '4px 12px',
          borderRadius: 999,
          background: 'rgba(255,92,122,.14)',
          border: '1px solid rgba(255,92,122,.35)',
          color: '#FFB4AD',
          font: `11px/1.5 ${FONT}`,
        },
      }, openError)
      : null,
    el('div', { style: { flex: '1 1 auto' } }))
  })()

  return el('div', {
    'data-testid': 'live2d-call-page',
    'data-fatfish-call-phase': phase,
    'data-fatfish-call-state': hostState,
    role: 'region',
    'aria-label': '陪伴通话',
    style: {
      position: 'relative',
      flex: '1 1 auto',
      width: '100%',
      height: '100%',
      minHeight: 0,
      display: 'flex',
      flexDirection: 'column',
      boxSizing: 'border-box',
      overflow: 'hidden',
      color: TOKENS.text,
      font: `13px/1.6 ${FONT}`,
    },
  },
  phase === 'connecting' || phase === 'iris' || phase === 'boot' || phase === 'empty'
    ? el(StageBackdrop, null)
    : null,
  body)
}

/* ------------------------------------------------------------------ */
/* 陪伴设置页                                                          */
/* ------------------------------------------------------------------ */

/** 设置页分区（顺序即渲染顺序；「说话」在看屏幕之前）。 */
export const SETTINGS_SECTION_IDS = Object.freeze([
  'session',
  'model',
  'speech',
  'screen',
  'pairing',
  'token',
  'records',
])

function Section({ id, title, hint, children }) {
  return el('section', {
    'data-section': id,
    'data-testid': `live2d-settings-${id}`,
    style: CARD,
  },
  el('div', { style: { display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', gap: 10 } },
    el('h3', { style: { margin: 0, font: `600 13px/1.4 ${FONT}`, color: TOKENS.text, letterSpacing: 0.3 } }, title),
    hint ? el('span', { style: { font: `11px/1.4 ${FONT}`, color: TOKENS.muted } }, hint) : null),
  children)
}

function LabelRow({ label, hint, children }) {
  return el('div', { style: { ...ROW, gap: 12, alignItems: 'center' } },
    el('span', { style: { display: 'grid', gap: 2, minWidth: 0 } },
      el('span', { style: { font: `12px/1.4 ${FONT}`, color: TOKENS.text } }, label),
      hint ? el('span', { style: { font: `11px/1.4 ${FONT}`, color: TOKENS.muted } }, hint) : null),
    el('span', { style: { display: 'flex', alignItems: 'center', gap: 8, flex: '0 0 auto' } }, children))
}

function Switch({ checked, label, onChange, disabled = false }) {
  return el('button', {
    type: 'button',
    role: 'switch',
    'aria-checked': checked ? 'true' : 'false',
    'aria-label': label,
    disabled,
    onClick: () => onChange(!checked),
    className: 'fatfish-btn',
    style: {
      position: 'relative',
      width: 36,
      height: 20,
      padding: 0,
      borderRadius: 999,
      border: `1px solid ${checked ? 'rgba(87,215,242,.5)' : TOKENS.line}`,
      background: checked ? 'rgba(87,215,242,.28)' : 'rgba(255,255,255,.06)',
      cursor: disabled ? 'not-allowed' : 'pointer',
      opacity: disabled ? 0.5 : 1,
      transition: `background ${MOTION.hover}ms ease, border-color ${MOTION.hover}ms ease`,
    },
  }, el('span', {
    'aria-hidden': 'true',
    style: {
      position: 'absolute',
      top: 2,
      left: checked ? 18 : 2,
      width: 14,
      height: 14,
      borderRadius: 999,
      background: checked ? TOKENS.signal : '#9FB4CC',
      transition: `left ${MOTION.hover}ms ease, background ${MOTION.hover}ms ease`,
    },
  }))
}

function useCompanionSnapshot(enabled) {
  const [view, setView] = React.useState({ snapshot: null, error: '', at: 0 })
  const load = React.useCallback(async () => {
    if (typeof fetch !== 'function') {
      setView({ snapshot: null, error: 'offline', at: Date.now() })
      return
    }
    try {
      const response = await fetch('/api/live2d-fatfish?op=companion-state', { credentials: 'same-origin', cache: 'no-store' })
      const body = await response.json().catch(() => null)
      if (!response.ok || !body || body.ok === false) {
        setView({ snapshot: null, error: body?.reason || `http-${response.status}`, at: Date.now() })
        return
      }
      setView({ snapshot: body, error: '', at: Date.now() })
    } catch (error) {
      setView({ snapshot: null, error: String(error?.message || error), at: Date.now() })
    }
  }, [])
  React.useEffect(() => {
    if (!enabled) return undefined
    void load()
    const timer = setInterval(() => { void load() }, 2000)
    if (typeof timer.unref === 'function') timer.unref()
    return () => clearInterval(timer)
  }, [enabled, load])
  return { ...view, reload: load }
}

async function postCompanion(op, body) {
  if (typeof fetch !== 'function') return { ok: false, reason: 'offline' }
  try {
    const response = await fetch(`/api/live2d-fatfish?op=${encodeURIComponent(op)}`, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body || {}),
    })
    const json = await response.json().catch(() => null)
    if (!response.ok || !json || json.ok === false) {
      return { ok: false, reason: json?.reason || `http-${response.status}` }
    }
    return { ok: true, value: json }
  } catch (error) {
    return { ok: false, reason: String(error?.message || error) }
  }
}

function SpeechSection({ poll }) {
  const { snapshot, error: snapshotError, reload } = useCompanionSnapshot(true)
  const [busy, setBusy] = React.useState('')
  const [notice, setNotice] = React.useState('')
  const [error, setError] = React.useState('')
  const status = useCompanionStatus(poll)
  const policy = snapshot?.policy && typeof snapshot.policy === 'object' ? snapshot.policy : {}
  const gapSeconds = speechGapSeconds(policy)
  const budgetRows = speechBudgetRows(snapshot)
  const tier = passionTierFor(policy)
  const quietHours = quietHoursLines(snapshot)
  const screen = snapshot?.screen || {}
  const browser = snapshot?.browser || {}
  const muted = muteIsActive(policy)

  const act = async (kind, op, body) => {
    setBusy(kind)
    setError('')
    setNotice('')
    const result = await postCompanion(op, body)
    setBusy('')
    if (!result.ok) setError(result.reason || '操作失败')
    else setNotice('已同步')
    void reload()
  }

  return el(Section, { id: 'speech', title: '说话', hint: '她什么时候开口' },
    budgetRows.length
      ? el('div', { 'data-testid': 'live2d-speech-budget', style: { display: 'grid', gap: 8 } },
        el('div', { style: { font: `11px/1.4 ${FONT}`, color: TOKENS.muted } }, '说话量（宿主预算）'),
        ...budgetRows.map(row => el('div', {
          key: row.id,
          'data-budget': row.id,
          style: { display: 'grid', gap: 5 },
        },
        el('div', { style: { display: 'flex', justifyContent: 'space-between', gap: 10, font: `12px/1.4 ${FONT}` } },
          el('span', { style: { color: TOKENS.muted } }, row.label),
          el('span', { style: { ...NUMS, color: TOKENS.text } }, budgetLine(row))),
        el('div', {
          'aria-hidden': 'true',
          style: { height: 4, borderRadius: 999, background: 'rgba(255,255,255,.08)', overflow: 'hidden' },
        }, el('div', {
          style: {
            width: `${budgetMeterPercent(row)}%`,
            height: '100%',
            borderRadius: 999,
            background: budgetMeterPercent(row) >= 90 ? TOKENS.live : TOKENS.signal,
            transition: `width ${MOTION.panel}ms ease`,
          },
        })))))
      : el('div', { style: { font: `11px/1.5 ${FONT}`, color: TOKENS.muted } },
        '宿主还没给出说话预算读数（她的运行时可能没起来）。'),

    el(LabelRow, { label: '说话间隔', hint: '两次开口之间至少隔多久（运行时生效）' },
      ...SPEECH_GAP_PRESETS.map(item => {
        const active = gapSeconds === item.seconds
        return el('button', {
          key: item.seconds,
          type: 'button',
          'data-testid': `live2d-speech-gap-${item.seconds}`,
          'data-active': active ? 'true' : 'false',
          disabled: busy !== '',
          onClick: () => act('gap', 'companion-gap', { seconds: item.seconds }),
          className: 'fatfish-btn',
          style: active ? GAP_ACTIVE : (busy ? { ...PILL, ...PILL_DISABLED } : PILL),
        }, item.label)
      })),

    el(LabelRow, { label: '静音', hint: muteRemainingText(policy.mutedUntil, { now: Date.now() }) },
      el('button', {
        type: 'button',
        'data-testid': 'live2d-speech-mute-15',
        disabled: busy !== '',
        onClick: () => act('mute-15', 'companion-mute', { minutes: 15 }),
        className: 'fatfish-btn',
        style: busy ? { ...PILL, ...PILL_DISABLED } : PILL,
      }, '15 分钟'),
      el('button', {
        type: 'button',
        'data-testid': 'live2d-speech-mute-60',
        disabled: busy !== '',
        onClick: () => act('mute-60', 'companion-mute', { minutes: 60 }),
        className: 'fatfish-btn',
        style: busy ? { ...PILL, ...PILL_DISABLED } : PILL,
      }, '1 小时'),
      el('button', {
        type: 'button',
        'data-testid': 'live2d-speech-unmute',
        disabled: busy !== '' || !muted,
        onClick: () => act('unmute', 'companion-mute', { minutes: 0 }),
        className: 'fatfish-btn',
        style: busy || !muted ? { ...PILL, ...PILL_DISABLED } : PILL,
      }, '取消静音')),

    el('div', { style: { display: 'grid', gap: 7 } },
      el('div', { style: { display: 'flex', justifyContent: 'space-between', gap: 10 } },
        el('span', { style: { font: `11px/1.4 ${FONT}`, color: TOKENS.muted } }, '安静时段'),
        el('span', { style: { font: `11px/1.4 ${FONT}`, color: TOKENS.muted } }, quietHours.length ? '只读' : ''),
      ),
      quietHours.length
        ? el('div', { 'data-testid': 'live2d-speech-quiet-hours', style: { display: 'flex', flexWrap: 'wrap', gap: 6 } },
          ...quietHours.map(line => el('span', { key: line, style: { ...CHIP, ...NUMS } }, line)))
        : el('div', {
          'data-testid': 'live2d-speech-quiet-hours',
          style: { font: `11px/1.5 ${FONT}`, color: TOKENS.muted },
        }, quietHoursHint(snapshotError)),
      el(WakeCompanionRow, { poll })),

    el('div', { style: { display: 'grid', gap: 8 } },
      el(LabelRow, { label: '屏幕层', hint: screen.status || (screen.enabled === false ? '已关闭' : '') },
        el(Switch, {
          checked: screen.enabled !== false,
          label: '屏幕层',
          disabled: busy !== '',
          onChange: next => act('screen', 'companion-toggle', { screen: next }),
        })),
      el(LabelRow, { label: '浏览器层', hint: browser.status || (browser.enabled === false ? '已关闭' : '') },
        el(Switch, {
          checked: browser.enabled !== false,
          label: '浏览器层',
          disabled: busy !== '',
          onChange: next => act('browser', 'companion-toggle', { browser: next }),
        }))),

    el('div', { 'data-testid': 'live2d-speech-passion', style: { display: 'grid', gap: 7 } },
      el('div', { style: { display: 'flex', justifyContent: 'space-between', gap: 10 } },
        el('span', { style: { font: `11px/1.4 ${FONT}`, color: TOKENS.muted } }, '热情程度'),
        el('span', { style: { font: `11px/1.4 ${FONT}`, color: TOKENS.muted } }, '只读')),
      el('div', {
        role: 'group',
        'aria-label': '热情程度（只读）',
        style: {
          display: 'grid',
          gridTemplateColumns: 'repeat(3, 1fr)',
          gap: 4,
          padding: 3,
          borderRadius: 10,
          border: `1px solid ${TOKENS.line}`,
          background: 'rgba(255,255,255,.03)',
        },
      },
      ...PASSION_TIERS.map(item => {
        const active = item.id === tier.current
        return el('button', {
          key: item.id,
          type: 'button',
          'data-tier': item.id,
          'data-active': active ? 'true' : 'false',
          'aria-disabled': item.id === tier.current ? 'false' : 'true',
          disabled: !active,
          title: item.hint,
          style: {
            padding: '5px 8px',
            borderRadius: 8,
            border: 'none',
            background: active ? 'rgba(87,215,242,.16)' : 'transparent',
            color: active ? TOKENS.signal : TOKENS.muted,
            font: `${active ? 600 : 400} 12px/1.3 ${FONT}`,
            cursor: active ? 'default' : 'not-allowed',
            opacity: active ? 1 : 0.55,
          },
        }, item.label)
      })),
      el('div', { style: { font: `11px/1.5 ${FONT}`, color: 'rgba(143,169,198,.75)' } }, PASSION_LOCK_NOTE)),

    error ? el('div', { role: 'alert', style: { font: `11px/1.5 ${FONT}`, color: '#FFB4AD' } }, error) : null,
    notice ? el('div', { 'data-testid': 'live2d-speech-notice', style: { font: `11px/1.5 ${FONT}`, color: TOKENS.ok } }, notice) : null,
    status?.companion?.status === null && snapshotError === 'companion-unavailable'
      ? el('div', { style: { font: `11px/1.5 ${FONT}`, color: TOKENS.muted } }, '陪伴运行时未挂载，说话设置暂时不可用。')
      : null)
}

/** 安静时段读不到时的兜底说明（宿主 payload 目前不带 quietHours）。 */
function quietHoursHint(error) {
  if (error === 'companion-unavailable' || error === 'offline') return '安静时段由宿主配置决定（运行时未挂载）'
  return '安静时段由宿主配置决定（本轮只读）'
}

function SessionSection({ poll, status, pins }) {
  const [candidates, setCandidates] = React.useState([])
  const [show, setShow] = React.useState(false)
  const [busy, setBusy] = React.useState('')
  const [error, setError] = React.useState('')
  const session = status?.session || null
  // B4: two different Sessions. `home` is her fixed home (where every line is
  // written); `session` is the chat she is currently reading (bind.json).
  const home = status?.companion?.home || null
  const homeLabel = home ? (home.title || home.sessionId || '大肥鱼·陪伴') : ''
  const homeDetail = home
    ? `${home.status === 'ready' ? '已就绪' : (home.status || '状态未知')} · ${home.turns > 0 ? `已记下 ${home.turns} 条对话` : '还没有对话'}${
      home.transcript && home.transcript.failures > 0 ? ` · 转录失败 ${home.transcript.failures} 次` : ''
    }`
    : '宿主还没报告她的会话；她暂时只把台词写进台账。'
  const readingLabel = session ? (session.title || session.sessionId) : '还没绑定聊天'

  const openList = async () => {
    setBusy('list')
    setError('')
    const rows = await poll.fetchCandidates(10)
    setCandidates(rows)
    setShow(true)
    setBusy('')
  }
  const choose = async sessionId => {
    setBusy(sessionId)
    setError('')
    const result = await poll.bindSession(sessionId)
    setBusy('')
    if (!result.ok) {
      setError(result.reason || '绑定失败')
      return
    }
    setShow(false)
    try { pins?.pinSession?.(sessionId) } catch {}
  }

  return el(Section, { id: 'session', title: '她的会话', hint: home ? '固定' : '未就绪' },
    el('div', { 'data-testid': 'live2d-settings-home', style: { display: 'grid', gap: 4 } },
      el('div', { style: { font: `13px/1.5 ${FONT}`, color: TOKENS.text } },
        `她的家（固定）：${homeLabel || '「大肥鱼·陪伴」'}`),
      el('div', { style: { font: `11px/1.5 ${FONT}`, color: TOKENS.muted } }, homeDetail),
      el('div', { 'data-testid': 'live2d-settings-reading', style: { font: `11px/1.5 ${FONT}`, color: TOKENS.muted } },
        `正在读：${readingLabel}`)),
    el('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap' } },
      el('button', {
        type: 'button',
        'data-testid': 'live2d-settings-change-session',
        disabled: busy !== '',
        onClick: () => { void openList() },
        className: 'fatfish-btn',
        style: busy ? { ...PILL, ...PILL_DISABLED } : PILL,
      }, '让她读另一条'),
      home?.sessionId
        ? el('span', { style: { ...CHIP, color: TOKENS.muted } }, '她的对话固定写在「大肥鱼·陪伴」')
        : null),
    show
      ? el('div', { 'data-testid': 'live2d-settings-candidates', style: { display: 'grid', gap: 4 } },
        candidates.length === 0
          ? el('div', { style: { font: `11px/1.5 ${FONT}`, color: TOKENS.muted } }, 'DSH 里还没有其他会话')
          : candidates.map(item => el('button', {
            key: item.sessionId,
            type: 'button',
            'data-candidate': item.sessionId,
            disabled: busy !== '' || item.sessionId === session?.sessionId,
            onClick: () => { void choose(item.sessionId) },
            className: 'fatfish-btn',
            style: {
              display: 'flex',
              justifyContent: 'space-between',
              alignItems: 'center',
              gap: 10,
              width: '100%',
              padding: '7px 10px',
              borderRadius: 10,
              border: `1px solid ${TOKENS.line}`,
              background: item.sessionId === session?.sessionId ? 'rgba(87,215,242,.08)' : 'transparent',
              color: TOKENS.text,
              font: `12px/1.4 ${FONT}`,
              cursor: item.sessionId === session?.sessionId ? 'default' : 'pointer',
              textAlign: 'left',
            },
          },
          el('span', { style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, item.title || item.sessionId),
          el('span', { style: { ...MUTED, fontSize: 11, flex: '0 0 auto' } },
            item.sessionId === session?.sessionId ? '当前' : (item.status === 'running' ? '忙' : '空闲')))))
      : null,
    error ? el('div', { role: 'alert', style: { font: `11px/1.5 ${FONT}`, color: '#FFB4AD' } }, error) : null)
}

function ModelSection({ status }) {
  const session = status?.session || null
  const model = session?.model || null
  return el(Section, { id: 'model', title: '模型', hint: '只读' },
    el('div', { style: { display: 'grid', gap: 6 } },
      el(LabelRow, { label: '模型', hint: '' },
        el('span', { style: { font: `12px/1.4 ${FONT}`, color: TOKENS.text } },
          model ? `${model.provider || '—'} · ${model.model || '—'}` : '跟随会话')),
      el(LabelRow, { label: '思考强度', hint: '' },
        el('span', { style: { font: `12px/1.4 ${FONT}`, color: TOKENS.text } }, session?.reasoningEffort || '默认'))),
    el('div', { style: { font: `11px/1.5 ${FONT}`, color: TOKENS.muted } },
      status?.catalogUnavailable
        ? '模型目录读不到（可先在 DSH 里改）。在会话里切换，下一轮生效。'
        : '在会话里切换模型，下一轮生效。这里只展示她当前跟随的模型。'))
}

function RecordsSection({ poll, status }) {
  const [records, setRecords] = React.useState([])
  const [at, setAt] = React.useState(0)
  const refresh = React.useCallback(async () => {
    const result = await poll.loadRecords(20)
    if (result.ok) setRecords(result.records)
  }, [poll])
  React.useEffect(() => {
    if (status?.at && status.at !== at) {
      setAt(status.at)
      void refresh()
    }
  }, [status?.at, at, refresh])
  return el(Section, { id: 'records', title: '最近通话', hint: records.length ? `${records.length} 条` : '' },
    records.length === 0
      ? el('div', { style: { font: `11px/1.5 ${FONT}`, color: TOKENS.muted } }, '还没有通话记录')
      : el('div', { 'data-testid': 'live2d-settings-records', style: { display: 'grid', gap: 2 } },
        ...records.slice(0, 8).map(record => el('div', {
          key: record.callId,
          'data-testid': 'live2d-record',
          style: { padding: '5px 0', borderBottom: `1px solid ${TOKENS.line}` },
        },
        el('div', { style: { ...NUMS, font: `12px/1.5 ${FONT}`, color: TOKENS.text } }, recordLine(record)),
        record.summary?.text
          ? el('div', { style: { font: `11px/1.5 ${FONT}`, color: TOKENS.muted } }, String(record.summary.text).split('\n')[0])
          : null))))
}

/**
 * `main` key `live2d-call-settings`：把原来塞在通话页里的设置整体搬过来。
 *
 * 分区顺序 = {@link SETTINGS_SECTION_IDS}：会话 / 模型 / 说话 / 看屏幕 / 配对设备 /
 * 扩展 token / 最近通话。
 */
export function CompanionSettingsPage({ poll, pins, onOpenCall }) {
  const status = useCompanionStatus(poll)
  if (!React || !poll) return null

  // 打开设置就算“看到”了未接来电：稍等一下再清红点。
  React.useEffect(() => {
    if (!status?.missed) return undefined
    const timer = setTimeout(() => { void poll.acknowledgeMissed() }, 3000)
    return () => clearTimeout(timer)
  }, [status?.missed, poll])

  return el('div', {
    'data-testid': 'live2d-call-settings',
    role: 'region',
    'aria-label': '陪伴设置',
    className: 'fatfish-scroll',
    style: {
      flex: '1 1 auto',
      width: '100%',
      height: '100%',
      minHeight: 0,
      overflowY: 'auto',
      boxSizing: 'border-box',
      background: TOKENS.deep,
      color: TOKENS.text,
      font: `13px/1.6 ${FONT}`,
    },
  },
  el('div', {
    style: { width: '100%', maxWidth: 720, margin: '0 auto', padding: '24px 24px 48px', display: 'grid', gap: 14 },
  },
  el('header', { style: { display: 'grid', gap: 5, marginBottom: 2 } },
    el('h2', { style: { margin: 0, font: `600 18px/1.4 ${FONT}`, letterSpacing: 0.4 } }, '陪伴设置'),
    el('div', { style: { font: `12px/1.6 ${FONT}`, color: TOKENS.muted } },
      '这里的改动会立刻同步到网页与桌面上的她。通话页只负责通话。')),
  status?.degraded
    ? el('div', { 'data-testid': 'live2d-degraded', style: { font: `12px/1.5 ${FONT}`, color: '#FFD479' } }, '宿主会话接口超时，稍后自动重试')
    : null,
  status?.missed > 0
    ? el('div', { 'data-testid': 'live2d-missed', style: { font: `12px/1.5 ${FONT}`, color: '#FFB4AD' } }, `${status.missed} 个未接来电`)
    : null,
  el(SessionSection, { poll, status, pins }),
  el(ModelSection, { status }),
  el(SpeechSection, { poll }),
  el('section', { 'data-section': 'screen', 'data-testid': 'live2d-settings-screen', style: CARD },
    el(ScreenToggleRow, { poll })),
  el('section', { 'data-section': 'pairing', 'data-testid': 'live2d-settings-pairing', style: CARD },
    el(PairingPanel, null)),
  el('section', { 'data-section': 'token', 'data-testid': 'live2d-settings-token', style: CARD },
    el(ExtensionTokenRow, null)),
  el(RecordsSection, { poll, status }),
  el('div', { style: { display: 'flex', justifyContent: 'center', paddingTop: 6 } },
    el('button', {
      type: 'button',
      'data-testid': 'live2d-settings-to-call',
      onClick: () => { try { onOpenCall?.() } catch {} },
      className: 'fatfish-btn',
      style: { ...PILL, color: TOKENS.muted },
    }, '回到通话'))))
}

/* ------------------------------------------------------------------ */
/* 徽标 / 菜单 / hover                                                  */
/* ------------------------------------------------------------------ */

function badgeGlyph(badge) {
  return badge === 'call'
    ? el(VideoCallIcon, { size: 10, color: TOKENS.ok })
    : el(WhaleMark, { size: 11, color: TOKENS.signal })
}

/** Idle-only leading seat: a 16 px companion avatar (never overlaps the dot). */
export function CompanionBadge({ sessionId, poll }) {
  const status = useCompanionStatus(poll)
  useCompanionStyles()
  const badge = badgeFor(status, sessionId)
  if (!badge) return null
  const inCall = badge === 'call'
  return el('span', {
    'data-fatfish-badge': badge,
    title: inCall ? '大肥鱼正在这条会话里通话' : '大肥鱼正在读这条聊天',
    style: {
      display: 'inline-flex',
      alignItems: 'center',
      justifyContent: 'center',
      width: 16,
      height: 16,
      borderRadius: 999,
      background: inCall ? 'rgba(61,220,132,.16)' : 'rgba(87,215,242,.12)',
      border: `1px solid ${inCall ? 'rgba(61,220,132,.7)' : 'rgba(87,215,242,.45)'}`,
      flex: '0 0 auto',
    },
    className: inCall ? 'fatfish-pulse' : undefined,
  }, badgeGlyph(badge))
}

/** Session "⋯" menu entry: bind / start / hang up. */
export function CompanionMenuCall({ sessionId, displayTitle, poll, pins }) {
  const status = useCompanionStatus(poll)
  const action = menuActionFor(status, sessionId)
  if (!action || action.kind === 'none') return null
  const onClick = async event => {
    event.stopPropagation()
    event.preventDefault()
    if (action.kind === 'end') {
      void poll.endCall()
      return
    }
    if (action.kind === 'bind') {
      const result = await poll.bindSession(sessionId)
      if (result.ok) {
        try { pins?.pinSession?.(sessionId) } catch {}
      }
      return
    }
    void poll.startCall(sessionId)
  }
  return el('button', {
    type: 'button',
    role: 'menuitem',
    'data-fatfish-menu-action': action.kind,
    title: displayTitle || '',
    onClick,
    className: 'fatfish-btn',
    style: { ...BTN, display: 'block', width: '100%', textAlign: 'left', background: 'transparent', border: 'none' },
  }, action.text)
}

/** Hover-card line: bound/通话 state + host timer. */
export function CompanionHover({ sessionId, poll }) {
  const status = useCompanionStatus(poll)
  if (!status?.bound) return null
  const boundId = status.session?.sessionId || status.call?.sessionId
  if (boundId && boundId !== sessionId) return null
  const inCall = status.call.state === 'active' || status.call.state === 'ringing'
  return el('div', {
    'data-fatfish-hover': status.call.state,
    style: { padding: '4px 0', ...MUTED },
  }, `🐟 ${callStatusText(status)}${inCall ? '' : ` · 正在读：${status.session?.title || '一条会话'}`}`)
}

/** 侧边栏「陪伴通话」图标：视频镜头 + 通话绿点 / 未接红点。 */
export function CallPanelIcon({ poll, size = 18, active = false }) {
  const status = useCompanionStatus(poll)
  useCompanionStyles()
  if (!status) return el(VideoCallIcon, { size })
  const state = status.call?.state || 'idle'
  const inCall = state === 'active' || state === 'ringing'
  const missed = status.missed > 0 && !inCall
  const color = inCall || active ? TOKENS.signal : 'currentColor'
  return el('span', {
    'data-fatfish-panel-icon': state,
    title: inCall
      ? callStatusText(status)
      : (missed ? `${status.missed} 个未接来电` : '陪伴通话'),
    style: { position: 'relative', display: 'inline-flex', width: size, height: size, alignItems: 'center', justifyContent: 'center' },
  },
  el(VideoCallIcon, { size, color }),
  inCall
    ? el('span', {
      'data-fatfish-dot': 'call',
      className: 'fatfish-call-dot',
      style: {
        position: 'absolute',
        top: -1,
        right: -2,
        width: 6,
        height: 6,
        borderRadius: 999,
        background: TOKENS.ok,
        boxShadow: `0 0 6px ${TOKENS.ok}`,
      },
    })
    : (missed
      ? el('span', {
        'data-fatfish-dot': 'missed',
        style: {
          position: 'absolute',
          top: -1,
          right: -2,
          width: 6,
          height: 6,
          borderRadius: 999,
          background: TOKENS.live,
          boxShadow: `0 0 6px ${TOKENS.live}`,
        },
      })
      : null))
}

/** 侧边栏「陪伴设置」图标。 */
export function CompanionSettingsIcon({ size = 18, active = false }) {
  if (!React) return null
  return el('span', {
    'data-fatfish-panel-icon': 'settings',
    title: '陪伴设置',
    style: { display: 'inline-flex', width: size, height: size, alignItems: 'center', justifyContent: 'center' },
  }, el(SettingsIcon, { size, color: active ? TOKENS.signal : 'currentColor' }))
}

/** Compact DSH-side HUD (§3.4: never a big overlay, only while in a call). */
export function CallHud({ poll }) {
  const status = useCompanionStatus(poll)
  useCompanionStyles()
  if (!React || !status) return null
  const state = status.call.state
  if (state !== 'active' && state !== 'ringing') return null
  const ringing = state === 'ringing'
  return el('div', {
    'data-testid': 'live2d-call-hud',
    'data-fatfish-call-state': state,
    style: {
      position: 'fixed',
      top: 10,
      left: '50%',
      transform: 'translateX(-50%)',
      display: 'flex',
      alignItems: 'center',
      gap: 8,
      padding: '4px 11px',
      borderRadius: 999,
      background: 'rgba(16,31,49,.92)',
      border: `1px solid ${ringing ? 'rgba(87,215,242,.45)' : 'rgba(255,92,122,.45)'}`,
      color: TOKENS.text,
      font: `12px/1.4 ${FONT}`,
      pointerEvents: 'none',
      zIndex: 60,
      boxShadow: '0 6px 20px rgba(0,0,0,.33)',
      backdropFilter: 'blur(8px)',
    },
  },
  el('span', {
    'aria-hidden': 'true',
    className: ringing ? 'fatfish-call-dot' : undefined,
    style: {
      width: 7,
      height: 7,
      borderRadius: 999,
      background: ringing ? TOKENS.signal : TOKENS.live,
      flex: '0 0 auto',
    },
  }),
  el('span', { style: { color: ringing ? TOKENS.signal : TOKENS.text } }, ringing ? '她打来了' : '通话中'),
  el('span', { style: { ...NUMS, font: `600 12px/1.4 ${FONT}` } },
    ringing ? '…' : callClockText({ state: 'active', since: status.call.since, durationMs: status.call.durationMs })),
  status.session?.title ? el('span', { style: MUTED }, status.session.title) : null)
}

/* ------------------------------------------------------------------ */
/* 桌面页里的伴随面板（§P2-C，客户端别处不改）                           */
/* ------------------------------------------------------------------ */

/**
 * Desktop panel (§P2-C): the whole P2 surface inside the stage page. The middle
 * band stays transparent so the fish remains visible behind the panel.
 */
export function DesktopCallPanel({ poll, onClose }) {
  const status = useCompanionStatus(poll, true)
  if (!React || !status) return null
  const session = status.session
  const callButton = callButtonFor(status)
  const catalog = status.catalog
  const models = []
  for (const group of catalog?.groups || []) {
    for (const model of group.models || []) models.push({ group: group.name || group.id, ...model })
  }
  const currentModel = session?.model?.model || ''
  const modelInfo = models.find(item => item.id === currentModel) || null
  const efforts = modelInfo?.reasoning?.efforts || []
  if (currentModel && !models.some(item => item.id === currentModel)) {
    models.push({ id: currentModel, name: currentModel, group: session?.model?.provider || '当前' })
  }
  const effortOptions = efforts.length
    ? efforts
    : (session?.reasoningEffort ? [{ id: session.reasoningEffort, name: session.reasoningEffort }] : [])

  return el('div', {
    'data-testid': 'live2d-desktop-panel',
    'data-fatfish-panel-state': status.call.state,
    style: {
      position: 'fixed',
      inset: 0,
      zIndex: 40,
      display: 'flex',
      flexDirection: 'column',
      gap: 8,
      padding: '0 10px',
      // The stage canvas stays visible through the middle band (P2-C), so the
      // panel paints no full-screen backdrop and forwards clicks there.
      background: 'transparent',
      color: TOKENS.text,
      font: `12px/1.6 ${FONT}`,
      boxSizing: 'border-box',
      pointerEvents: 'none',
    },
  },
  el('div', {
    style: {
      display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8,
      marginTop: 8, padding: '8px 10px', borderRadius: 12,
      background: 'rgba(11,23,38,.95)', border: `1px solid ${TOKENS.line}`, pointerEvents: 'auto',
    },
  },
  el('strong', { style: { font: `600 14px/1.4 ${FONT}` } }, `大肥鱼 · ${callStatusText(status)}`),
  el('button', {
    type: 'button',
    'aria-label': '关闭面板',
    onClick: () => onClose?.(),
    style: { ...BTN, padding: '0 8px', background: 'transparent' },
  }, '×')),
  status.degraded || status.catalogUnavailable
    ? el('div', {
      'data-testid': 'live2d-panel-degraded',
      style: { padding: '4px 10px', borderRadius: 10, background: 'rgba(42,36,16,.93)', color: '#FFD479', pointerEvents: 'auto', fontSize: 11 },
    }, status.degraded ? '宿主会话接口超时，稍后自动重试' : '模型目录读不到（可先在 DSH 里改）')
    : null,
  el('div', {
    style: {
      display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap',
      padding: '6px 10px', borderRadius: 12,
      background: 'rgba(11,23,38,.95)', border: `1px solid ${TOKENS.line}`, pointerEvents: 'auto',
    },
  },
  el('span', { style: MUTED }, session ? session.title || session.sessionId : '还没绑定会话'),
  el('span', { style: MUTED }, session?.hostId || ''),
  session
    ? el('select', {
      'data-testid': 'live2d-panel-model',
      value: currentModel,
      onChange: event => { void poll.selectModel(session.sessionId, null, event.target.value, session.reasoningEffort || undefined) },
      style: { ...BTN, padding: '1px 6px' },
    }, models.map(model => el('option', { key: model.id, value: model.id }, `${model.group} · ${model.name || model.id}`)))
    : null,
  session
    ? el('select', {
      'data-testid': 'live2d-panel-effort',
      value: session.reasoningEffort || '',
      onChange: event => { void poll.selectModel(session.sessionId, session.model?.provider || null, currentModel, event.target.value || undefined) },
      style: { ...BTN, padding: '1px 6px' },
    },
    el('option', { value: '' }, '默认思考'),
    effortOptions.map(effort => el('option', { key: effort.id, value: effort.id }, effort.name || effort.id)))
    : null),
  // Middle band: the transparent area the fish stays visible through.
  el('div', { style: { flex: 1, minHeight: 120, pointerEvents: 'none' } }),
  el('div', {
    style: {
      padding: '6px 10px', borderRadius: 12, pointerEvents: 'auto',
      background: 'rgba(11,23,38,.95)', border: `1px solid ${TOKENS.line}`,
    },
  }, el(ExtensionTokenRow, null)),
  el('div', {
    style: {
      padding: '6px 10px', borderRadius: 12, pointerEvents: 'auto', maxHeight: 180, overflow: 'auto',
      background: 'rgba(11,23,38,.95)', border: `1px solid ${TOKENS.line}`,
    },
  }, el(PairingPanel, null)),
  el('div', {
    style: {
      padding: '6px 10px', borderRadius: 12, pointerEvents: 'auto',
      background: 'rgba(11,23,38,.95)', border: `1px solid ${TOKENS.line}`,
    },
  }, el(ScreenToggleRow, { poll })),
  el('div', {
    style: {
      padding: '6px 10px', borderRadius: 12, pointerEvents: 'auto',
      background: 'rgba(11,23,38,.95)', border: `1px solid ${TOKENS.line}`,
    },
  }, el(WakeCompanionRow, { poll })),
  el('div', {
    style: {
      display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap',
      padding: '8px 10px', marginBottom: 8, borderRadius: 12,
      background: 'rgba(11,23,38,.95)', border: `1px solid ${TOKENS.line}`, pointerEvents: 'auto',
    },
  },
  el('span', { 'data-testid': 'live2d-panel-clock', style: { ...NUMS, minWidth: 96 } }, callButton.kind === 'end'
    ? callClockText({ state: 'active', since: status.call.since, durationMs: status.call.durationMs })
    : '空闲'),
  el('button', {
    type: 'button',
    'data-fatfish-panel-call': callButton.kind,
    disabled: !status.bound && callButton.kind === 'start',
    style: (!status.bound && callButton.kind === 'start') ? BTN_DISABLED : BTN,
    onClick: () => { void (callButton.kind === 'end' ? poll.endCall() : poll.startCall()) },
  }, callButton.text),
  status.missed > 0
    ? el('span', { 'data-testid': 'live2d-panel-missed', style: { color: '#FFB4AD' } }, `${status.missed} 个未接`)
    : null,
  el('span', { style: { ...MUTED, marginLeft: 'auto' } }, '通话记录在 DSH 侧栏面板')))
}

/* ------------------------------------------------------------------ */
/* P3-A · extension token row (settings copy + port hint)             */
/* ------------------------------------------------------------------ */

/** Ports the browser extension may need (host DSH, alternate, Tailscale). */
export function extensionPortsHint() {
  return '扩展访问端口：3080（本机 DSH）/ 8080 / 8444（Tailscale）'
}

/** Copy the extension token without ever painting it into the DOM. */
export function ExtensionTokenRow() {
  const [notice, setNotice] = React.useState('')
  const copy = React.useCallback(async () => {
    setNotice('')
    try {
      const response = await fetch('/api/live2d-fatfish?op=ext-token', { credentials: 'same-origin', cache: 'no-store' })
      const body = await response.json()
      if (!body || body.ok !== true || typeof body.token !== 'string') {
        setNotice('读取失败（宿主未启用扩展接口）')
        return
      }
      const token = body.token
      const clipboard = typeof navigator !== 'undefined' ? navigator.clipboard : null
      if (!clipboard || typeof clipboard.writeText !== 'function') {
        setNotice('浏览器拒绝剪贴板，请到宿主 stateDir 取 ext-token')
        return
      }
      await clipboard.writeText(token)
      setNotice(`已复制（${token.length} 字符，不显示）${body.extIdHint ? ` · 扩展 ID ${body.extIdHint}` : ''}`)
    } catch (error) {
      setNotice(`读取失败：${String(error?.message || error)}`)
    }
  }, [])
  return el('div', {
    'data-testid': 'live2d-ext-token',
    style: { display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center', ...MUTED },
  },
  el('button', { type: 'button', style: BTN, onClick: () => { void copy() } }, '扩展 token：复制'),
  el('span', { style: { fontSize: 11 } }, '首次打开本设置即生成（扩展首次上报前 /video 会 401，属预期）'),
  el('span', { style: { fontSize: 11 } }, extensionPortsHint()),
  notice ? el('span', { 'data-testid': 'live2d-ext-notice', style: { fontSize: 11, color: '#9FE7FF' } }, notice) : null)
}

/* ------------------------------------------------------------------ */
/* R10 · "让 DSH 看屏幕" toggle                                        */
/* ------------------------------------------------------------------ */

/** `开`/`关` label for the observation switch (pure, unit-tested). */
export function screenToggleLabel(enabled) {
  return enabled === false ? '关' : '开'
}

/** One-line explanation shown under the switch. */
export function screenToggleHint(enabled) {
  return enabled === false
    ? '已关闭：不截屏、不观察；通话与语音不受影响'
    : '每 12 秒左右抽一次画面做观察；关闭后不截屏、不观察，通话与语音不受影响'
}

/**
 * "让 DSH 看屏幕" — only the observation layer, never the companion/call/voice
 * switch. Reads the shared 1 Hz store; a toggle writes `op=screen-toggle` and
 * the store refreshes immediately.
 */
export function ScreenToggleRow({ poll }) {
  const status = useCompanionStatus(poll)
  const [busy, setBusy] = React.useState(false)
  if (!React) return null
  const enabled = status?.screen?.enabled !== false
  const toggle = async () => {
    setBusy(true)
    try { await poll.setScreenEnabled(!enabled) } finally { setBusy(false) }
  }
  return el('div', {
    'data-testid': 'live2d-screen-toggle',
    'data-enabled': enabled ? 'on' : 'off',
    style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' },
  },
  el('strong', { style: { font: `600 13px/1.4 ${FONT}` } }, '让 DSH 看屏幕'),
  el('button', {
    type: 'button',
    'data-testid': 'live2d-screen-toggle-button',
    disabled: busy,
    style: busy ? BTN_DISABLED : { ...BTN, minWidth: 44 },
    onClick: () => { void toggle() },
  }, screenToggleLabel(enabled)),
  el('span', { style: { ...MUTED, fontSize: 11, flex: 1 } }, screenToggleHint(enabled)))
}

/* ------------------------------------------------------------------ */
/* R10 · 「叫醒她」 / quiet state                                       */
/* ------------------------------------------------------------------ */

/** `0` when she can speak; otherwise the whole minutes still to wait (>=1). */
export function ignoredMinutesLeft(remainingMs) {
  const ms = Number(remainingMs)
  if (!Number.isFinite(ms) || ms <= 0) return 0
  return Math.max(1, Math.ceil(ms / 60000))
}

/** Human line for the panel ("她暂时安静：还需 X 分"). */
export function quietLine(companion) {
  const remaining = ignoredMinutesLeft(companion && companion.ignoredRemainingMs)
  if (remaining > 0) return `她暂时安静：还需 ${remaining} 分`
  return '她现在可以说话'
}

/**
 * Stale durable turn fact for the panel: shown but explicitly marked as
 * non-blocking (a missed turn/end used to mute her forever).
 */
export function dndStaleLabel(companion) {
  const dnd = companion && companion.dnd && typeof companion.dnd === 'object' ? companion.dnd : {}
  const ages = companion && companion.dndAgeMs && typeof companion.dndAgeMs === 'object' ? companion.dndAgeMs : {}
  const minutes = key => Math.floor(Math.max(0, Number(ages[key]) || 0) / 60_000)
  if (dnd.mainBusy === true && (Number(ages.mainBusy) || 0) >= 60_000) {
    return `主会话忙（已 ${minutes('mainBusy')} 分，非阻断）`
  }
  if (dnd.subagentRunning === true && (Number(ages.subagentRunning) || 0) >= 60_000) {
    return `后台任务（已 ${minutes('subagentRunning')} 分，非阻断）`
  }
  return ''
}

/**
 * Quiet state + 「叫醒她」. Resets the ignored streak and stale background DND
 * facts; the shared 1 Hz store then reflects the new state immediately.
 */
export function WakeCompanionRow({ poll }) {
  const status = useCompanionStatus(poll)
  const [busy, setBusy] = React.useState(false)
  if (!React) return null
  const companion = status?.companion || null
  const remaining = ignoredMinutesLeft(companion && companion.ignoredRemainingMs)
  const lastSilent = companion && companion.lastSilent && typeof companion.lastSilent.reason === 'string'
    ? companion.lastSilent.reason
    : ''
  const stale = dndStaleLabel(companion)
  const wake = async () => {
    setBusy(true)
    try { await poll.wakeCompanion() } finally { setBusy(false) }
  }
  return el('div', {
    'data-testid': 'live2d-wake',
    'data-quiet': remaining > 0 ? 'yes' : 'no',
    style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', borderTop: `1px solid ${TOKENS.line}`, paddingTop: 8 },
  },
  el('strong', { style: { font: `600 13px/1.4 ${FONT}` } }, '陪伴状态'),
  el('span', { 'data-testid': 'live2d-quiet-line', style: { ...MUTED, fontSize: 12, flex: 1 } },
    quietLine(companion)),
  stale
    ? el('span', { 'data-testid': 'live2d-dnd-stale', style: { ...MUTED, fontSize: 11 } }, stale)
    : null,
  lastSilent && remaining > 0
    ? el('span', { style: { ...MUTED, fontSize: 11 } }, `（上次：${lastSilent}）`)
    : null,
  el('button', {
    type: 'button',
    'data-testid': 'live2d-wake-button',
    disabled: busy,
    style: busy ? BTN_DISABLED : BTN,
    onClick: () => { void wake() },
  }, '叫醒她'))
}

/* ------------------------------------------------------------------ */
/* R10 M5 · paired devices panel                                      */
/* ------------------------------------------------------------------ */

export const PAIRING_POLL_INTERVAL_MS = 1000

/** `mm:ss` until a pairing code expires (`00:00` once it is gone). */
export function pairingCountdown(expiresAt, now = Date.now()) {
  const left = Math.max(0, Math.floor((Number(expiresAt || 0) - now) / 1000))
  const minutes = Math.floor(left / 60)
  const seconds = left % 60
  return `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`
}

/** Display rows for the waiting codes (`state` reflects the local expiry too). */
export function pendingPairRows(view, { now = Date.now() } = {}) {
  const pending = Array.isArray(view?.pending) ? view.pending : []
  return pending.filter(item => item && typeof item === 'object').map(item => {
    const expiresAt = Number(item?.expiresAt) || 0
    const expired = expiresAt > 0 && now > expiresAt
    return {
      code: typeof item?.code === 'string' ? item.code : '',
      codeMasked: typeof item?.codeMasked === 'string' ? item.codeMasked : '••••••',
      deviceName: typeof item?.deviceName === 'string' && item.deviceName ? item.deviceName : '桌面设备',
      state: expired ? 'expired' : (item?.state || 'pending'),
      expiresAt,
      countdown: pairingCountdown(expiresAt, now),
    }
  })
}

/** Display rows for already-paired devices. */
export function pairedDeviceRows(view) {
  const devices = Array.isArray(view?.devices) ? view.devices : []
  return devices.filter(item => item && typeof item === 'object').map(item => ({
    deviceId: typeof item?.deviceId === 'string' ? item.deviceId : '',
    name: typeof item?.name === 'string' && item.name ? item.name : '桌面设备',
    createdAt: Number(item?.createdAt) || 0,
    lastSeenAt: Number.isFinite(item?.lastSeenAt) ? item.lastSeenAt : null,
  }))
}

function pairRequest(op, body) {
  return fetch(`/api/live2d-fatfish?op=${encodeURIComponent(op)}`, {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body || {}),
  }).then(response => response.json()).catch(() => null)
}

/**
 * "配对的设备" block (§M5): pending codes with a live countdown + allow/deny,
 * and paired devices with revoke. Polls once a second **only while mounted**
 * (the call page / desktop panel is open). No token is ever rendered.
 */
export function PairingPanel() {
  const [view, setView] = React.useState(null)
  const [busy, setBusy] = React.useState('')
  const [error, setError] = React.useState('')
  const [tick, setTick] = React.useState(0)

  const load = React.useCallback(async () => {
    try {
      const response = await fetch('/api/live2d-fatfish?op=pair-pending', { credentials: 'same-origin', cache: 'no-store' })
      const body = await response.json().catch(() => null)
      if (!response.ok || !body || body.ok !== true) {
        setError(body?.reason === 'pairing-unavailable' ? '配对未启用（宿主未挂载 M5）' : '读取配对状态失败')
        return
      }
      setError('')
      setView(body)
    } catch {
      setError('读取配对状态失败')
    }
  }, [])

  React.useEffect(() => {
    let alive = true
    void load()
    const timer = setInterval(() => {
      if (!alive) return
      setTick(value => value + 1)
      void load()
    }, PAIRING_POLL_INTERVAL_MS)
    if (typeof timer.unref === 'function') timer.unref()
    return () => {
      alive = false
      clearInterval(timer)
    }
  }, [load])

  const decide = async (code, allow) => {
    setBusy(code)
    setError('')
    const result = await pairRequest('pair-approve', { code, allow })
    setBusy('')
    if (!result || result.ok !== true) setError(result?.reason || '操作失败')
    void load()
  }
  const revoke = async deviceId => {
    setBusy(deviceId)
    setError('')
    const result = await pairRequest('device-revoke', { deviceId })
    setBusy('')
    if (!result || result.ok !== true) setError(result?.reason || '撤销失败')
    void load()
  }

  const pending = pendingPairRows(view, { now: Date.now() })
  const devices = pairedDeviceRows(view)
  // `tick` only exists to re-render the countdown between polls.
  void tick

  return el('div', {
    'data-testid': 'live2d-pairing',
    style: { display: 'grid', gap: 6 },
  },
  el('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 } },
    el('strong', { style: { font: `600 13px/1.4 ${FONT}` } }, '配对的设备'),
    el('span', { style: { ...MUTED, fontSize: 11 } }, '桌面输入地址后会显示 6 位码')),
  error ? el('div', { role: 'alert', 'data-testid': 'live2d-pairing-error', style: { color: '#FFB4AD' } }, error) : null,
  pending.length === 0
    ? el('div', { style: { ...MUTED, fontSize: 11 } }, '没有等待中的配对请求')
    : pending.map(item => el('div', {
      key: item.code || item.deviceName,
      'data-testid': 'live2d-pair-pending',
      'data-pair-state': item.state,
      style: {
        display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap',
        padding: '6px 8px', borderRadius: 10, background: 'rgba(255,255,255,.04)',
        opacity: item.state === 'expired' ? 0.55 : 1,
      },
    },
    el('span', { style: { font: `600 14px/1.2 ui-monospace, monospace`, letterSpacing: 1 } }, item.code || item.codeMasked),
    el('span', null, item.deviceName),
    el('span', { style: { ...MUTED, ...NUMS, fontSize: 11 } }, item.state === 'expired' ? '已过期' : `剩余 ${item.countdown}`),
    item.state === 'pending'
      ? el('span', { style: { display: 'flex', gap: 6, marginLeft: 'auto' } },
        el('button', {
          type: 'button',
          'data-testid': 'live2d-pair-allow',
          disabled: busy === item.code,
          style: busy === item.code ? BTN_DISABLED : BTN,
          onClick: () => { void decide(item.code, true) },
        }, '允许'),
        el('button', {
          type: 'button',
          'data-testid': 'live2d-pair-deny',
          disabled: busy === item.code,
          style: busy === item.code ? BTN_DISABLED : { ...BTN, background: 'transparent' },
          onClick: () => { void decide(item.code, false) },
        }, '拒绝'))
      : null)),
  devices.length === 0
    ? el('div', { style: { ...MUTED, fontSize: 11 } }, '还没有配对的设备')
    : devices.map(device => el('div', {
      key: device.deviceId,
      'data-testid': 'live2d-device',
      style: {
        display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap',
        padding: '4px 8px', borderRadius: 10, background: 'rgba(255,255,255,.035)',
      },
    },
    el('span', null, device.name),
    el('span', { style: { ...MUTED, fontSize: 11 } },
      device.lastSeenAt ? `最近 ${relativeTime(device.lastSeenAt)}` : '尚未连接'),
    el('button', {
      type: 'button',
      'data-testid': 'live2d-device-revoke',
      disabled: busy === device.deviceId,
      style: { ...BTN, marginLeft: 'auto', background: 'transparent' },
      onClick: () => { void revoke(device.deviceId) },
    }, '撤销'))))
}

/* ------------------------------------------------------------------ */
/* slot registration                                                  */
/* ------------------------------------------------------------------ */

/**
 * Register every companion seat. `poll` is the shared `session-status` store
 * from `client.js`; a host without the P2 routes simply answers 503 and the
 * components stay hidden/empty.
 *
 * @param {object} ctx DSH client plugin context (`slots`)
 * @param {{poll: object}} options
 */
export function registerCompanionSlots(ctx, { poll, pinBoundSession = false } = {}) {
  if (!ctx || !ctx.slots || !poll) return

  // 面板跳转：layout 服务在 shell 里注册；插件加载顺序不保证，所以每次调用时取值。
  const service = name => {
    try { return typeof ctx.get === 'function' ? ctx.get(name) || null : null } catch { return null }
  }
  const selectPanel = id => {
    try { service('layout')?.selectPanel?.(id) } catch {}
  }
  const pinSession = sessionId => {
    try {
      const result = service('uiWorkspace')?.pinSession?.(sessionId)
      if (result && typeof result.catch === 'function') result.catch(() => {})
    } catch {}
  }
  const openWorkspaceSession = sessionId => {
    let opened = false
    try {
      const workspace = service('uiWorkspace')
      const layout = service('layout')
      if (layout && typeof layout.selectPanel === 'function') {
        layout.selectPanel(null)
        opened = true
      }
      if (sessionId && typeof workspace?.openSession === 'function') {
        // 已知会话传 { sessionId } 最稳（SessionTarget），字符串形态各版本不一。
        workspace.openSession({ sessionId })
        opened = true
      }
    } catch {
      opened = false
    }
    return opened
  }

  const inject = () => ({
    poll,
    // B5: pinning the bound chat is opt-in (`companion.pinBoundSession`); the
    // companion Session itself is pinned by client.js from `op=companion-state`.
    pins: pinBoundSession ? { pinSession } : null,
    onOpenSettings: () => selectPanel('live2d-call-settings'),
    onOpenCall: () => selectPanel('live2d-call'),
    // B4: open her home Session, not the bound chat she is reading.
    onOpenConversation: () => openWorkspaceSession(conversationTargetOf(poll.getSnapshot())),
  })

  const register = (name, definition, component) => {
    ctx.slots.inject(name, () => ctx.slots.register({ name, ...definition }, component))
  }

  register('sidebar.session.row.leading', { id: 'live2d-companion-mark', order: 20, inject }, CompanionBadge)
  // §companion2.0: 普通会话不再有电话按钮——只保留「⋯」里的设为陪伴会话 / 通话。
  register('sidebar.workspaces.session.menu.item', { id: 'live2d-companion-menu', order: 30, inject }, CompanionMenuCall)
  register('sidebar.session.row.hover', { id: 'live2d-companion-hover', order: 30, inject }, CompanionHover)
  register('sidebar.panellist', {
    id: 'live2d-call',
    order: 20,
    label: () => '陪伴通话',
    inject,
  }, CallPanelIcon)
  register('main', { key: 'live2d-call', inject }, CallPanelPage)
  register('sidebar.panellist', {
    id: 'live2d-call-settings',
    order: 21,
    label: () => '陪伴设置',
    inject,
  }, CompanionSettingsIcon)
  register('main', { key: 'live2d-call-settings', inject }, CompanionSettingsPage)
  register('shell.overlay', { id: 'live2d-call-hud', order: 45, inject }, CallHud)
}
