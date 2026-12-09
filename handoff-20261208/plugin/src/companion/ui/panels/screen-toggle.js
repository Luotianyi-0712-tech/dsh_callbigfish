/**
 * R10 ·「让 DSH 看屏幕」开关：只管观察层，从不碰陪伴 / 通话 / 语音。
 * 读共享 1 Hz store；一次切换写 `op=screen-toggle`，store 立刻自刷新。
 */
import { React, el } from '../react.js'
import { BTN, BTN_DISABLED, MUTED, FONT } from '../tokens.js'
import { useCompanionStatus } from '../hooks.js'
import { screenToggleLabel, screenToggleHint } from '../view-model.js'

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
