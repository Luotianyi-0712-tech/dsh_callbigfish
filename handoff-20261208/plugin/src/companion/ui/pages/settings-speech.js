/**
 * 设置页「说话」分区：说话间隔（含节拍状态）、热情程度三档、静音、安静时段、
 * 屏幕层 / 浏览器层开关，以及「叫醒她」。
 *
 * 从 `pages/settings.js` 单独拆出来，是因为它占了设置页一半的体积（约 200 行）。
 */
import { React, el } from '../react.js'
import { TOKENS, FONT, PILL, PILL_DISABLED, GAP_ACTIVE, CHIP, NUMS } from '../tokens.js'
import { Section, LabelRow, Switch } from '../controls.js'
import { useCompanionStatus, useCompanionSnapshot, postCompanion } from '../hooks.js'
import {
  PASSION_TIERS,
  SPEECH_GAP_PRESETS,
  gapRemainingSeconds,
  muteIsActive,
  muteRemainingText,
  passionTierFor,
  quietHoursLines,
  silentReasonText,
  speechGapSeconds,
} from '../view-model.js'
import { WakeCompanionRow } from '../panels/wake.js'

export function SpeechSection({ poll, settings }) {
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
export function quietHoursHint(error) {
  if (error === 'companion-unavailable' || error === 'offline') return '安静时段由宿主配置决定（运行时未挂载）'
  return '安静时段由宿主配置决定（本轮只读）'
}
