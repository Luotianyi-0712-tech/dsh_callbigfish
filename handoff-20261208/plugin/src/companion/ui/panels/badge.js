/**
 * 侧边栏的三个图标面 + 会话行徽标 + 「⋯」菜单项。
 *
 * `CompanionSettingsIcon` 必须留在本文件、且排在 `CallPanelIcon` 之后：
 * `test/companion-ui.test.mjs` 用 `sourceRegion()` 按这两个函数名切片，
 * 断言「图标组件本体只有 SVG + 状态点，没有 emoji」。
 */
import { React, el } from '../react.js'
import { TOKENS, BTN } from '../tokens.js'
import { useCompanionStatus } from '../hooks.js'
import { useCompanionStyles } from '../styles.js'
import { badgeFor, menuActionFor, callStatusText } from '../view-model.js'
import { VideoCallIcon, SettingsIcon, WhaleMark } from '../icons.js'

export function badgeGlyph() {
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
