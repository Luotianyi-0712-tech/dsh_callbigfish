/**
 * R10 ·「叫醒她」：安静状态 + 非阻断的 DND 老化标签，一键清掉忽略计数与过期事实。
 * 共享 1 Hz store 随后立刻反映新状态。
 */
import { React, el } from '../react.js'
import { TOKENS, FONT, MUTED, BTN, BTN_DISABLED } from '../tokens.js'
import { useCompanionStatus } from '../hooks.js'
import { dndStaleLabel, ignoredMinutesLeft, quietLine } from '../view-model.js'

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
