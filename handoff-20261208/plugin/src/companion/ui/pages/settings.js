/**
 * `main` key `live2d-call-settings`：陪伴设置整页（分区顺序 = `SETTINGS_SECTION_IDS`）。
 *
 * 这里只有分区顺序、页头与全局提示；每个分区的实现在 `settings-sections.js`
 * （会话 / 模型 / 通话记录）与 `settings-speech.js`（说话）以及 `panels/` 下。
 */
import { React, el } from '../react.js'
import { TOKENS, FONT, CARD, PILL } from '../tokens.js'
import { useCompanionStatus, useCompanionSettings } from '../hooks.js'
import { SessionSection, ModelSection, RecordsSection } from './settings-sections.js'
import { SpeechSection } from './settings-speech.js'
import { ScreenToggleRow } from '../panels/screen-toggle.js'
import { PairingPanel } from '../panels/pairing.js'
import { ExtensionTokenRow } from '../panels/extension-token.js'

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
