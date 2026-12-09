/**
 * 陪伴 UI 的纯函数（30 个）：状态 → 文案 / 徽标 / 相位 / 读数。
 *
 * 零 DOM、零 React、零 fetch：Node 测试可以直接 import 断言（见
 * `test/companion-ui.test.mjs`）。宿主是通话状态的唯一时钟，这里的计时文案
 * 只读 `since` / `durationMs`，客户端从不自己累加秒数。
 */
import { callClockText } from '../../../bridge/companion-status.js'
import {
  CALL_FLOOR_MS,
  CALL_FLOOR_REDUCED_MS,
  CALL_IRIS_MS,
  CALL_RESTART_GRACE_MS,
  CALL_TIMEOUT_MS,
} from './tokens.js'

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

/** 当前热情档（宿主 `policy.passion`；读不到按「正常」）。 */
export function passionTierFor(source) {
  const policy = source?.policy && typeof source.policy === 'object' ? source.policy : source || {}
  const id = typeof policy.passion === 'string' ? policy.passion : 'normal'
  return { current: PASSION_TIERS.some(tier => tier.id === id) ? id : 'normal' }
}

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

/** Ports the browser extension may need (host DSH, alternate, Tailscale). */
export function extensionPortsHint() {
  return '扩展访问端口：3080（本机 DSH）/ 8080 / 8444（Tailscale）'
}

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
