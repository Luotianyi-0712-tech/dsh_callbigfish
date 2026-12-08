/**
 * 陪伴 2.0 · DSH 侧「陪伴通话」与「陪伴设置」客户端 UI。
 *
 * 两个面（一个 `sidebar.panellist` 入口对应一个 `main` 页面）：
 *   - 陪伴通话（`live2d-call`）   —— 点开就是打电话：connecting(1500ms) →
 *                                   iris（鱼本体信号条纹乱码 → 在桌宠位置成体）→ live，
 *                                   页面上零设置。通话的一切 UI 都只在这个对话框里。
 *   - 陪伴设置（`live2d-call-settings`）—— 会话 / 模型 / 说话 / 看屏幕 / 配对 / 扩展 token / 最近通话。
 *
 * 其它 seat：
 *   - `sidebar.session.row.leading`        已绑定会话的 16px 陪伴徽标
 *   - `sidebar.workspaces.session.menu.item` 「⋯」里的设为陪伴会话 / 开始 / 挂断
 *
 * 设计令牌冻结在 {@link TOKENS}；动效 120 / 220 / 1100ms，全部尊重
 * `prefers-reduced-motion`。镜头 / 设置图标是内联 SVG（24 网格、stroke 1.7、round
 * cap/join、currentColor）；大肥鱼本体用系统 emoji 🐳（不手画、不引图片）。
 *
 * React 惰性解析（与 `bubble.js` / `panels.js` 同一模式），纯函数可在 Node 测试里
 * 直接 import。宿主是通话状态的唯一时钟：计时文案读 `since` / `durationMs`，客户端
 * 从不自己累加秒数。
 */
import { callClockText } from '../bridge/companion-status.js'
import { CALL_FX_MS, CALL_STAGE_CSS, playCallFx } from './call-fx.js'

// 舞台接通特效的 CSS 由 `call-fx.js` 定义，这里只做转出（旧测试与桌面侧引用）。
export { CALL_STAGE_CSS }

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

/** 接通瞬间两段（鱼本体的信号条纹乱码 → 成体）由 `call-fx.js` 定义。 */
export const CALL_GLITCH_MS = 620
export const CALL_REVEAL_MS = 480

/** 动效时长（ms）：hover / panel / iris（= 接通特效全长）/ ring loop。 */
export const MOTION = Object.freeze({ hover: 120, panel: 220, iris: CALL_FX_MS, ring: 1200 })

export const FONT = '"PingFang SC", "Microsoft YaHei", -apple-system, sans-serif'

/** 通话页状态机常量（导出给测试与桌面侧复用）。 */
export const CALL_FLOOR_MS = 1500
export const CALL_FLOOR_REDUCED_MS = 300
export const CALL_IRIS_MS = CALL_FX_MS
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

/** 会话行前的徽标：只表示「她在读这条聊天」。通话状态只在通话对话框里显示。 */
export function badgeFor(status, sessionId) {
  if (!status || status.bound !== true) return null
  const boundId = status.session?.sessionId || status.call?.sessionId || null
  if (!boundId || boundId !== sessionId) return null
  return 'companion'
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
 * 宿主已经 `active` 时，本地把 `iris` 撑满整段接通特效再落到 `live`，
 * 避免慢一拍的状态帧把乱码 / 成体动画截断。reduced motion 直接瞬切。
 */
export function holdIrisPhase(phase, { irisStartedAt = 0, now = 0, reducedMotion = false, irisMs = CALL_IRIS_MS } = {}) {
  if (phase !== 'live') return phase
  if (reducedMotion) return 'live'
  if (!(Number.isFinite(irisStartedAt) && irisStartedAt > 0) || !Number.isFinite(now)) return 'live'
  return now - irisStartedAt < irisMs ? 'iris' : 'live'
}

/** 该相位下舞台的 dataset：connecting 藏起来，iris / live 交给接通特效与常态。 */
export function callPhaseDataset(phase) {
  if (phase === 'connecting') return 'connecting'
  if (phase === 'iris' || phase === 'live') return 'active'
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
/* 纯函数：说话 / 静音 / 热情（陪伴设置「说话」分区）                     */
/* ------------------------------------------------------------------ */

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
 * 热情档位：安静 / 正常 / 热情。写 `op=companion-settings`，宿主持久化并立刻生效：
 *  - 安静：只在被叫到时才开口；
 *  - 正常：按画面强度自然插话；
 *  - 热情：主动开口的门槛更低，语气也更热络。
 * 三档都受「说话间隔」约束，热情档不会绕过它。
 */
export const PASSION_TIERS = Object.freeze([
  Object.freeze({ id: 'quiet', label: '安静', hint: '只在被叫到时才开口' }),
  Object.freeze({ id: 'normal', label: '正常', hint: '按画面强度自然插话' }),
  Object.freeze({ id: 'warm', label: '热情', hint: '更主动，话也更多' }),
])

/**
 * 说话间隔预设：两次开口之间至少隔多久。宿主闸门强制执行（模型调用前后各查一次），
 * 写进 `companion-settings.json`，重启不丢。
 */
export const SPEECH_GAP_PRESETS = Object.freeze([
  Object.freeze({ seconds: 0, label: '关闭' }),
  Object.freeze({ seconds: 15, label: '15 秒' }),
  Object.freeze({ seconds: 30, label: '30 秒' }),
  Object.freeze({ seconds: 60, label: '1 分钟' }),
  Object.freeze({ seconds: 180, label: '3 分钟' }),
  Object.freeze({ seconds: 300, label: '5 分钟' }),
])

/** 当前生效的说话间隔（秒）：宿主没给 / 非法值都回落到 0（关闭）。 */
export function speechGapSeconds(policy) {
  const raw = policy && typeof policy === 'object' ? policy.minGapSec : null
  const value = Number(raw)
  return Number.isFinite(value) && value > 0 ? value : 0
}

/** 距离下次最早能开口还剩几秒（0 = 现在就能说）。 */
export function gapRemainingSeconds(gate, { now = Date.now() } = {}) {
  const next = Number(gate?.nextSpeakAt)
  if (!Number.isFinite(next) || next <= 0) return 0
  return Math.max(0, Math.ceil((next - now) / 1000))
}

const GAP_ACTIVE = { ...PILL, borderColor: 'rgba(87,215,242,.55)', color: TOKENS.signal, background: 'rgba(87,215,242,.10)' }

/** 当前热情档（宿主 `policy.passion`；读不到按「正常」）。 */
export function passionTierFor(source) {
  const policy = source?.policy && typeof source.policy === 'object' ? source.policy : source || {}
  const id = typeof policy.passion === 'string' ? policy.passion : 'normal'
  return { current: PASSION_TIERS.some(tier => tier.id === id) ? id : 'normal' }
}

/* ------------------------------------------------------------------ */
/* 样式注入（动效 + 通话期舞台让位）                                     */
/* ------------------------------------------------------------------ */

const STYLE_ID = 'fatfish-companion-ui-style'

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
    `.fatfish-call-ring{position:absolute;inset:0;border-radius:999px;border:1px solid ${TOKENS.signal};opacity:0;animation:fatfish-ring ${MOTION.ring}ms ease-out infinite}`,
    '.fatfish-call-ring--2{animation-delay:400ms}',
    '.fatfish-call-ring--3{animation-delay:800ms}',
    '.fatfish-call-scan{position:absolute;left:12px;right:12px;top:50%;height:1px;background:linear-gradient(90deg,transparent,rgba(87,215,242,.7),transparent);animation:fatfish-scan 2600ms ease-in-out infinite;pointer-events:none}',
    '.fatfish-call-dots span{display:inline-block;width:4px;height:4px;border-radius:999px;background:#57D7F2;margin-inline-start:3px;animation:fatfish-dot 1200ms ease-in-out infinite}',
    '.fatfish-call-dots span:nth-child(2){animation-delay:160ms}',
    '.fatfish-call-dots span:nth-child(3){animation-delay:320ms}',
    `.fatfish-call-bar{animation:fatfish-bar-in ${MOTION.panel}ms ease-out both}`,
    '.fatfish-call-dot{animation:fatfish-live 2000ms ease-in-out infinite}',
    `.fatfish-btn{white-space:nowrap;transition:background ${MOTION.hover}ms ease,border-color ${MOTION.hover}ms ease,color ${MOTION.hover}ms ease,opacity ${MOTION.hover}ms ease}`,
    '.fatfish-btn:hover:not(:disabled){background:rgba(255,255,255,.08)}',
    '.fatfish-btn-solid:hover:not(:disabled){filter:brightness(1.08)}',
    '.fatfish-scroll{scrollbar-width:thin;scrollbar-color:rgba(255,255,255,.18) transparent}',
    // 鱼本体的接通特效（乱码 → 成体）与接通前隐藏，网页 / 桌面壳共用一份。
    CALL_STAGE_CSS,
    '@media (prefers-reduced-motion: reduce){',
    '.fatfish-pulse,.fatfish-call-ring,.fatfish-call-scan,.fatfish-call-dots span,.fatfish-call-bar,.fatfish-call-dot{animation:none!important}',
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

/** 通话对话框：一块居中的卡片，鱼在它后面的桌宠位置，不进卡片。 */
const CALL_CARD = {
  position: 'relative',
  width: '100%',
  maxWidth: 380,
  display: 'flex',
  flexDirection: 'column',
  alignItems: 'center',
  gap: 18,
  padding: '26px 24px 24px',
  borderRadius: 20,
  background: 'rgba(16,31,49,.92)',
  border: `1px solid ${TOKENS.line}`,
  boxShadow: '0 18px 48px rgba(0,0,0,.42)',
  backdropFilter: 'blur(10px)',
  boxSizing: 'border-box',
  textAlign: 'center',
}

function ConnectingStage({ phase, hostState, onAnswer, onDecline, onCancel }) {
  const iris = phase === 'iris'
  const ringing = hostState === 'ringing' && !iris
  return el('div', {
    'data-testid': 'live2d-call-connecting',
    'data-fatfish-call-phase': phase,
    style: CALL_CARD,
  },
  el('div', {
    'aria-hidden': 'true',
    style: { position: 'relative', width: 96, height: 96, display: 'grid', placeItems: 'center' },
  },
  el('span', { className: 'fatfish-call-ring' }),
  el('span', { className: 'fatfish-call-ring fatfish-call-ring--2' }),
  el('span', { className: 'fatfish-call-ring fatfish-call-ring--3' }),
  el('span', {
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
    style: { display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 8 },
  },
  el('div', {
    'data-testid': 'live2d-call-caption',
    'aria-live': 'polite',
    style: { display: 'flex', alignItems: 'center', gap: 2, font: `600 15px/1.5 ${FONT}`, color: TOKENS.text, letterSpacing: 0.2 },
  },
  el('span', null, iris ? '已接通' : (ringing ? '她打来了…' : '正在接通 大肥鱼…')),
  iris || ringing
    ? null
    : el('span', { className: 'fatfish-call-dots', 'aria-hidden': 'true' }, el('span'), el('span'), el('span'))),
  el('div', {
    style: { font: `12px/1.6 ${FONT}`, color: TOKENS.muted },
  }, iris ? '信号接入中，她正在显形' : (ringing ? '接起来就能听到她' : '她马上就来'))),
  el('div', { style: { display: 'flex', gap: 10, alignItems: 'center' } },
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
      }, '取消')))
}

/** 通话中 / 已挂断 / 没接通：一块卡片，状态 + 计时 + 她刚说的那句 + 按钮。 */
function CallBar({ status, phase, busy, line, onHangup, onOpenConversation, onRedial }) {
  const call = status?.call || {}
  const live = phase === 'live'
  const timer = callBarTimerText(call)
  const sessionTitle = status?.session?.title || ''
  const dot = live ? TOKENS.live : (phase === 'ended' ? TOKENS.muted : TOKENS.signal)
  return el('div', {
    'data-testid': 'live2d-call-bar',
    'data-fatfish-call-state': call.state || 'idle',
    className: 'fatfish-call-bar',
    style: { ...CALL_CARD, gap: 14, alignItems: 'stretch', textAlign: 'left' },
  },
  el('div', { style: { display: 'flex', alignItems: 'center', gap: 10 } },
    el('span', {
      'aria-hidden': 'true',
      className: live ? 'fatfish-call-dot' : undefined,
      style: { width: 8, height: 8, borderRadius: 999, background: dot, flex: '0 0 auto' },
    }),
    el('span', {
      style: { font: `600 14px/1.4 ${FONT}`, color: live ? TOKENS.text : TOKENS.muted },
    }, phase === 'timeout' ? '没能接通' : callBarLabel(call)),
    el('span', {
      'data-testid': 'live2d-call-timer',
      style: { ...NUMS, marginLeft: 'auto', font: `600 14px/1.4 ${FONT}`, color: live ? TOKENS.text : TOKENS.muted },
    }, timer)),
  el('div', {
    style: {
      font: `12px/1.5 ${FONT}`,
      color: TOKENS.muted,
      overflow: 'hidden',
      textOverflow: 'ellipsis',
      whiteSpace: 'nowrap',
    },
  }, sessionTitle ? `大肥鱼 · ${sessionTitle}` : '大肥鱼'),
  el('div', {
    'data-testid': 'live2d-call-line',
    'aria-live': 'polite',
    style: {
      minHeight: 44,
      padding: '10px 12px',
      borderRadius: 12,
      background: 'rgba(255,255,255,.04)',
      border: `1px solid ${TOKENS.line}`,
      font: `13px/1.6 ${FONT}`,
      color: line ? TOKENS.text : TOKENS.muted,
      wordBreak: 'break-word',
    },
  }, line || (live ? '她在听。你说话，她会接。' : '—')),
  el('div', { style: { display: 'flex', gap: 8, alignItems: 'center', justifyContent: 'flex-end' } },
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
    style: CALL_CARD,
  },
  el('div', { style: { opacity: 0.5, color: TOKENS.signal } }, el(WhaleMark, { size: 72 })),
  el('div', { style: { display: 'grid', gap: 6 } },
    el('div', { style: { font: `600 15px/1.5 ${FONT}`, color: TOKENS.text } }, '还没有可读的聊天'),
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
 * 1500ms（reduced 300ms），host active 后进入 iris：鱼本体播一段信号条纹乱码
 * （620ms）再在桌宠位置成体（480ms），随后落到 live 卡片。页面上没有任何设置；
 * 未绑定给安静空态。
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
  // 首次进入 iris 的本地时刻：接通特效以它为 0 点。
  const irisAtRef = React.useRef(0)
  // 她在通话里说的最近一句（`op=companion-state` 的 `lastSpeech`）。
  const { snapshot } = useCompanionSnapshot(true)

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

  // 舞台：connecting 藏起来；进入 iris 的那一刻给鱼本体播「信号条纹乱码 → 成体」，
  // 之后停在 active 常态。位置不动，只做视觉聚合。
  React.useEffect(() => {
    if (typeof document === 'undefined') return
    const root = document.documentElement
    const key = callPhaseDataset(phase)
    if (key) root.dataset.fatfishCall = key
    else delete root.dataset.fatfishCall
  }, [phase])

  React.useEffect(() => {
    if (phase !== 'iris') return
    playCallFx({ reducedMotion: reduced })
  }, [phase, reduced])

  React.useEffect(() => () => {
    if (typeof document === 'undefined') return
    delete document.documentElement.dataset.fatfishCall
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

  const line = typeof snapshot?.lastSpeech?.text === 'string' ? snapshot.lastSpeech.text.trim() : ''

  const body = (() => {
    if (phase === 'boot') {
      return el('div', {
        'data-testid': 'live2d-call-boot',
        style: { ...CALL_CARD, color: TOKENS.muted, font: `12px/1.6 ${FONT}` },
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
    return el('div', { style: { display: 'grid', gap: 10, width: '100%', maxWidth: 380 } },
      el(CallBar, {
        status,
        phase,
        busy: busy !== '',
        line,
        onHangup: hangup,
        onRedial: redial,
        onOpenConversation: openConversation,
      }),
      openError
        ? el('div', {
          role: 'alert',
          'data-testid': 'live2d-call-open-error',
          style: {
            justifySelf: 'center',
            padding: '4px 12px',
            borderRadius: 999,
            background: 'rgba(255,92,122,.14)',
            border: '1px solid rgba(255,92,122,.35)',
            color: '#FFB4AD',
            font: `11px/1.5 ${FONT}`,
          },
        }, openError)
        : null)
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
      alignItems: 'center',
      justifyContent: 'center',
      padding: '24px 20px',
      boxSizing: 'border-box',
      overflow: 'hidden',
      color: TOKENS.text,
      font: `13px/1.6 ${FONT}`,
    },
  },
  // 整页都有底色：接通后不再露出宿主面板的白底。
  el(StageBackdrop, null),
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

/**
 * 陪伴设置（`op=companion-settings`）：写进磁盘的三项 + 当前真正生效的值 +
 * 说话间隔闸门读数 + 可选模型目录。整页共用一个 2 秒轮询。
 */
function useCompanionSettings(enabled = true) {
  const [view, setView] = React.useState({ data: null, error: '', at: 0 })
  const [busy, setBusy] = React.useState('')
  const load = React.useCallback(async () => {
    if (typeof fetch !== 'function') {
      setView({ data: null, error: 'offline', at: Date.now() })
      return
    }
    try {
      const response = await fetch('/api/live2d-fatfish?op=companion-settings', { credentials: 'same-origin', cache: 'no-store' })
      const body = await response.json().catch(() => null)
      if (!response.ok || !body || body.ok === false) {
        setView({ data: null, error: body?.reason || `http-${response.status}`, at: Date.now() })
        return
      }
      setView({ data: body, error: '', at: Date.now() })
    } catch (error) {
      setView({ data: null, error: String(error?.message || error), at: Date.now() })
    }
  }, [])
  React.useEffect(() => {
    if (!enabled) return undefined
    void load()
    const timer = setInterval(() => { void load() }, 2000)
    if (typeof timer.unref === 'function') timer.unref()
    return () => clearInterval(timer)
  }, [enabled, load])
  const patch = React.useCallback(async (body) => {
    setBusy(Object.keys(body || {})[0] || 'patch')
    const result = await postCompanion('companion-settings', body)
    setBusy('')
    await load()
    return result
  }, [load])
  return { ...view, busy, reload: load, patch }
}

/** 「上一拍为什么没说」的人话（宿主 `gate.lastSilent.reason`）。 */
export function silentReasonText(reason) {
  const value = typeof reason === 'string' ? reason.trim() : ''
  if (!value) return ''
  const map = {
    'cadence-no-observation': '上一拍没观察到可说的',
    'muted': '静音中',
    'quiet-hours': '安静时段',
    'passion-quiet': '安静档：只在他说话时开口',
    'min-gap': '间隔没到',
    'voice-busy': '上一句还在生成',
    'ignored-streak': '上一句被忽略，先安静一会儿',
    'user-turn': '他在说话',
    'empty': '这轮没生成出内容',
  }
  if (map[value]) return map[value]
  if (value.startsWith('dnd:')) return `被 ${value.slice(4)} 挡住`
  if (value.startsWith('budget:')) return '说话预算用完了'
  return value
}

function SpeechSection({ poll, settings }) {
  const { snapshot, error: snapshotError, reload } = useCompanionSnapshot(true)
  const [busy, setBusy] = React.useState('')
  const [notice, setNotice] = React.useState('')
  const [error, setError] = React.useState('')
  const [now, setNow] = React.useState(() => Date.now())
  const status = useCompanionStatus(poll)
  const policy = snapshot?.policy && typeof snapshot.policy === 'object' ? snapshot.policy : {}
  const gapSeconds = speechGapSeconds(settings.data?.effective || policy)
  const gapLeft = gapRemainingSeconds(settings.data?.gate, { now })
  const tier = passionTierFor(settings.data?.effective || policy)
  const gate = settings.data?.gate && typeof settings.data.gate === 'object' ? settings.data.gate : {}
  const cadence = gate.cadence && typeof gate.cadence === 'object' ? gate.cadence : null
  const lastSilent = gate.lastSilent && typeof gate.lastSilent.reason === 'string' ? gate.lastSilent.reason : ''
  const quietHours = quietHoursLines(snapshot)
  const screen = snapshot?.screen || {}
  const browser = snapshot?.browser || {}
  const muted = muteIsActive(policy)

  // 倒计时每秒走一格（间隔是硬规则，用户要能看见它真的在走）。
  React.useEffect(() => {
    if (gapLeft <= 0) return undefined
    const timer = setInterval(() => setNow(Date.now()), 1000)
    if (typeof timer.unref === 'function') timer.unref()
    return () => clearInterval(timer)
  }, [gapLeft > 0])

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
  const save = async (kind, body, okText) => {
    setError('')
    setNotice('')
    const result = await settings.patch(body)
    if (!result.ok) setError(result.reason || '保存失败')
    else setNotice(okText)
    void reload()
    return result
  }

  return el(Section, { id: 'speech', title: '说话', hint: '她什么时候开口' },
    el(LabelRow, {
      label: '说话间隔',
      hint: gapSeconds > 0
        ? (gapLeft > 0 ? `下次 ${gapLeft} 秒后开口` : '到点了，有观察就开口')
        : '关闭：她按自己的判断插话',
    },
    ...SPEECH_GAP_PRESETS.map(item => {
      const active = gapSeconds === item.seconds
      return el('button', {
        key: item.seconds,
        type: 'button',
        'data-testid': `live2d-speech-gap-${item.seconds}`,
        'data-active': active ? 'true' : 'false',
        disabled: settings.busy !== '',
        onClick: () => { void save('gap', { minGapSec: item.seconds }, `说话间隔已设为 ${item.label}`) },
        className: 'fatfish-btn',
        style: active ? GAP_ACTIVE : (settings.busy ? { ...PILL, ...PILL_DISABLED } : PILL),
      }, item.label)
    })),

    // 节拍状态：设了间隔就是「每隔 N 秒必须开口」，这里要看得出到没到点、上一拍为什么没说。
    gapSeconds > 0
      ? el('div', {
        'data-testid': 'live2d-speech-cadence',
        'data-due': cadence?.due === true ? 'true' : 'false',
        style: { display: 'flex', alignItems: 'center', gap: 8, font: `11px/1.5 ${FONT}`, color: TOKENS.muted },
      },
      el('span', {
        'aria-hidden': 'true',
        style: {
          width: 7,
          height: 7,
          borderRadius: 999,
          flex: '0 0 auto',
          background: cadence?.due === true ? TOKENS.ok : TOKENS.muted,
        },
      }),
      el('span', null, cadence?.due === true
        ? `每 ${gapSeconds} 秒一拍，到点了：只要这会儿观察到东西就会开口`
        : `每 ${gapSeconds} 秒一拍，${gapLeft > 0 ? `${gapLeft} 秒后到点` : '等下一拍'}`),
      lastSilent ? el('span', { style: { marginLeft: 'auto' } }, silentReasonText(lastSilent)) : null)
      : null,

    el('div', { 'data-testid': 'live2d-speech-passion', style: { display: 'grid', gap: 7 } },
      el('div', { style: { display: 'flex', justifyContent: 'space-between', gap: 10 } },
        el('span', { style: { font: `12px/1.4 ${FONT}`, color: TOKENS.text } }, '热情程度'),
        el('span', { style: { font: `11px/1.4 ${FONT}`, color: TOKENS.muted } },
          PASSION_TIERS.find(item => item.id === tier.current)?.hint || '')),
      el('div', {
        role: 'group',
        'aria-label': '热情程度',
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
          'aria-pressed': active ? 'true' : 'false',
          disabled: settings.busy !== '',
          title: item.hint,
          onClick: () => { void save('passion', { passion: item.id }, `热情程度已设为「${item.label}」`) },
          className: 'fatfish-btn',
          style: {
            padding: '6px 8px',
            borderRadius: 8,
            border: 'none',
            background: active ? 'rgba(87,215,242,.16)' : 'transparent',
            color: active ? TOKENS.signal : TOKENS.muted,
            font: `${active ? 600 : 400} 12px/1.3 ${FONT}`,
            cursor: settings.busy ? 'not-allowed' : 'pointer',
            opacity: settings.busy && !active ? 0.55 : 1,
          },
        }, item.label)
      })),
      el('div', { style: { font: `11px/1.5 ${FONT}`, color: 'rgba(143,169,198,.75)' } },
        '三档都受说话间隔约束：热情只会让她更想开口，不会让她插队。')),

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

/** 模型：自选她说话用的模型（写 `op=companion-settings`，下一句就生效）。 */
function ModelSection({ settings }) {
  const [notice, setNotice] = React.useState('')
  const [error, setError] = React.useState('')
  const data = settings.data
  const catalog = data?.catalog || null
  const current = data?.effective?.model || null
  const options = []
  for (const group of Array.isArray(catalog?.groups) ? catalog.groups : []) {
    for (const model of Array.isArray(group.models) ? group.models : []) {
      options.push({
        provider: group.id,
        id: model.id,
        name: model.name || model.id,
        group: group.name || group.id,
        efforts: Array.isArray(model.reasoning?.efforts) ? model.reasoning.efforts : [],
      })
    }
  }
  const keyOf = (provider, model) => `${provider}::${model}`
  const currentKey = current ? keyOf(current.provider, current.model) : ''
  const selected = options.find(option => keyOf(option.provider, option.id) === currentKey) || null
  const efforts = selected?.efforts || []

  const save = async (model) => {
    setError('')
    setNotice('')
    const result = await settings.patch({ model })
    if (!result.ok) setError(result.reason || '保存失败')
    else setNotice(model ? `她现在用 ${model.model}` : '已改回跟随宿主配置')
  }

  const SELECT = {
    minHeight: 28,
    maxWidth: 260,
    padding: '4px 8px',
    borderRadius: 8,
    border: `1px solid ${TOKENS.line}`,
    // 原生下拉列表由系统绘制：只改 color 不改 color-scheme，弹层会是白底浅字。
    // colorScheme 让 Chrome 用深色渲染弹层和滚动条。
    colorScheme: 'dark',
    backgroundColor: TOKENS.abyss,
    color: TOKENS.text,
    font: `12px/1.3 ${FONT}`,
    cursor: settings.busy ? 'not-allowed' : 'pointer',
  }
  // 弹层里的每一行也要显式给底色，避免继承成透明 / 白底浅字。
  const OPTION = {
    backgroundColor: TOKENS.deep,
    color: TOKENS.text,
    font: `12px/1.4 ${FONT}`,
  }

  return el(Section, { id: 'model', title: '模型', hint: current ? '自选' : '跟随宿主配置' },
    el(LabelRow, { label: '她用的模型', hint: '说话、接话都走这个模型' },
      el('select', {
        'data-testid': 'live2d-settings-model',
        value: currentKey,
        disabled: settings.busy !== '' || options.length === 0,
        onChange: event => {
          const value = event.target.value
          if (!value) { void save(null); return }
          const [provider, model] = value.split('::')
          const option = options.find(item => keyOf(item.provider, item.id) === value)
          void save({
            provider,
            model,
            reasoningEffort: option?.efforts.find(effort => effort.id === current?.reasoningEffort)?.id
              || option?.efforts[0]?.id
              || null,
          })
        },
        style: SELECT,
      },
      el('option', { value: '', style: OPTION }, '跟随宿主配置'),
      options.map(option => el('option', {
        key: keyOf(option.provider, option.id),
        value: keyOf(option.provider, option.id),
        style: OPTION,
      }, `${option.group} · ${option.name}`)))),
    efforts.length
      ? el(LabelRow, { label: '思考强度', hint: '' },
        el('select', {
          'data-testid': 'live2d-settings-effort',
          value: current?.reasoningEffort || '',
          disabled: settings.busy !== '',
          onChange: event => {
            void save({
              provider: selected.provider,
              model: selected.id,
              reasoningEffort: event.target.value || null,
            })
          },
          style: SELECT,
        },
        el('option', { value: '', style: OPTION }, '默认'),
        efforts.map(effort => el('option', { key: effort.id, value: effort.id, style: OPTION }, effort.name || effort.id))))
      : null,
    el('div', { style: { font: `11px/1.5 ${FONT}`, color: TOKENS.muted } },
      options.length === 0
        ? '模型目录暂时读不到（宿主没给目录），先跟随宿主配置。'
        : '改完下一句就生效；她的会话里也会同步换成这个模型。'),
    error ? el('div', { role: 'alert', style: { font: `11px/1.5 ${FONT}`, color: '#FFB4AD' } }, error) : null,
    notice ? el('div', { 'data-testid': 'live2d-settings-model-notice', style: { font: `11px/1.5 ${FONT}`, color: TOKENS.ok } }, notice) : null)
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
  const settings = useCompanionSettings(true)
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
      '这里的改动立刻生效，并写进磁盘（重启不丢）。通话页只负责通话。')),
  status?.degraded
    ? el('div', { 'data-testid': 'live2d-degraded', style: { font: `12px/1.5 ${FONT}`, color: '#FFD479' } }, '宿主会话接口超时，稍后自动重试')
    : null,
  status?.missed > 0
    ? el('div', { 'data-testid': 'live2d-missed', style: { font: `12px/1.5 ${FONT}`, color: '#FFB4AD' } }, `${status.missed} 个未接来电`)
    : null,
  settings.error
    ? el('div', { role: 'alert', 'data-testid': 'live2d-settings-error', style: { font: `12px/1.5 ${FONT}`, color: '#FFB4AD' } },
      `设置读不到：${settings.error}`)
    : null,
  el(SessionSection, { poll, status, pins }),
  el(ModelSection, { settings }),
  el(SpeechSection, { poll, settings }),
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

function badgeGlyph() {
  return el(WhaleMark, { size: 11, color: TOKENS.signal })
}

/** Idle-only leading seat: a 16 px companion avatar (never overlaps the dot). */
export function CompanionBadge({ sessionId, poll }) {
  const status = useCompanionStatus(poll)
  useCompanionStyles()
  if (badgeFor(status, sessionId) !== 'companion') return null
  return el('span', {
    'data-fatfish-badge': 'companion',
    title: '大肥鱼正在读这条聊天',
    style: {
      display: 'inline-flex',
      alignItems: 'center',
      justifyContent: 'center',
      width: 16,
      height: 16,
      borderRadius: 999,
      background: 'rgba(87,215,242,.12)',
      border: '1px solid rgba(87,215,242,.45)',
      flex: '0 0 auto',
    },
  }, badgeGlyph())
}

/** Session "⋯" menu entry: bind / start / hang up. */
export function CompanionMenuCall({ sessionId, displayTitle, poll, pins, onOpenCall }) {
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
    // 通话只在「陪伴通话」对话框里发生：开呼后直接把对话框打开。
    await poll.startCall(sessionId)
    try { onOpenCall?.() } catch {}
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
  // 通话本身的一切 UI 只在「陪伴通话」对话框里（没有全局 HUD、没有悬浮卡）。
  register('sidebar.workspaces.session.menu.item', { id: 'live2d-companion-menu', order: 30, inject }, CompanionMenuCall)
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
}
