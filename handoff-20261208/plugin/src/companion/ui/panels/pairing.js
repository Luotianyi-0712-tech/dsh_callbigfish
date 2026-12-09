/**
 * 「配对的设备」面板（§M5）：等待中的配对码（带倒计时 + 允许 / 拒绝）与已配对设备
 * （撤销）。只在挂载期间每秒轮询，**永不渲染 token**。
 */
import { React, el } from '../react.js'
import { FONT, MUTED, NUMS, BTN, BTN_DISABLED } from '../tokens.js'
import { pairedDeviceRows, pendingPairRows, relativeTime } from '../view-model.js'

export const PAIRING_POLL_INTERVAL_MS = 1000

export function pairRequest(op, body) {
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
