/**
 * N5/N6/P2 client panels (Lead integration, browser only).
 *
 * Two floating panels live beside the Live2D stage:
 *  - MemoryPanel    — emotional memory: mood, three layers, cursor, settings.
 *  - CompanionPanel — P2 companion: scene, speaking budget, queue, mute,
 *    screen/browser toggles, currently playing music. It replaces the retired
 *    ScreenPanel (the OCR/SRT screen runtime is no longer instantiated).
 *
 * They read/write only the Host routes; no node imports, no model files.
 *
 * React is resolved lazily for the same reason as `bubble.js`: the pure helpers
 * below stay importable from a Node test without a DOM or a React copy.
 */
const React = typeof require === 'function' ? require('react') : null

const PANEL_STYLE = {
  position: 'fixed',
  right: 408,
  top: 18,
  width: 352,
  maxHeight: 'calc(100vh - 132px)',
  overflow: 'auto',
  zIndex: 4,
  padding: '12px 13px',
  borderRadius: 14,
  background: '#0b1626ee',
  border: '1px solid #ffffff26',
  boxShadow: '0 14px 40px #00000066',
  color: '#dcecff',
  font: '12px/1.5 -apple-system, "PingFang SC", "Microsoft YaHei", sans-serif',
  backdropFilter: 'blur(10px)',
  pointerEvents: 'auto',
}

const H = { margin: '0 0 8px', font: '600 13px/1.4 -apple-system, "PingFang SC", sans-serif' }
const MUTED = { color: '#8fa9c6' }
const ROW = { display: 'flex', justifyContent: 'space-between', gap: 8, padding: '3px 0', borderBottom: '1px solid #ffffff12' }
const BTN = {
  padding: '4px 9px', borderRadius: 8, border: '1px solid #ffffff2e', background: '#15243a',
  color: '#dcecff', cursor: 'pointer', font: '11px/1.4 -apple-system, sans-serif',
}
const BTN_ON = { ...BTN, background: '#2b5f8a', borderColor: '#7fb6ff88' }
const INPUT = {
  width: '100%', boxSizing: 'border-box', padding: '5px 7px', borderRadius: 8,
  border: '1px solid #ffffff2e', background: '#0d1a2b', color: '#dcecff', font: '11px/1.4 monospace',
}
const CHIP = {
  display: 'inline-block', padding: '1px 6px', marginRight: 4, borderRadius: 99,
  background: '#1d3350', color: '#a9c8ee', font: '10px/1.5 monospace',
}

function apiUrl(op) {
  return `/api/live2d-fatfish?op=${op}`
}

async function getJson(url) {
  const response = await fetch(url, { cache: 'no-store' })
  if (!response.ok) throw new Error(`HTTP ${response.status}`)
  return response.json()
}

async function postJson(url, body) {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
  const json = await response.json().catch(() => null)
  if (!response.ok) throw new Error(json?.reason || `HTTP ${response.status}`)
  return json
}

function CloseButton({ onClose }) {
  return React.createElement('button', {
    type: 'button', 'aria-label': '关闭面板', onClick: onClose,
    style: { ...BTN, position: 'absolute', right: 10, top: 8, padding: '1px 7px' },
  }, '×')
}

function fmtMs(ms) {
  if (!Number.isFinite(ms)) return '—'
  const total = Math.floor(ms / 1000)
  const m = Math.floor(total / 60)
  const s = total % 60
  return `${m}:${String(s).padStart(2, '0')}`
}

/* ------------------------------------------------------------------ */
/* memory panel                                                        */
/* ------------------------------------------------------------------ */

export function MemoryPanel({ open, onClose }) {
  const [snapshot, setSnapshot] = React.useState(null)
  const [error, setError] = React.useState('')
  const [tab, setTab] = React.useState('longTerm')
  const [busy, setBusy] = React.useState(false)

  const reload = React.useCallback(async () => {
    try {
      const body = await getJson(apiUrl('memory'))
      if (body?.ok) {
        setSnapshot(body.snapshot)
        setError('')
      } else {
        setError(body?.reason || 'memory-unavailable')
      }
    } catch (reason) {
      setError(String(reason?.message || reason))
    }
  }, [])

  React.useEffect(() => {
    if (!open) return undefined
    reload()
    const id = globalThis.setInterval(reload, 4000)
    return () => globalThis.clearInterval(id)
  }, [open, reload])

  const act = React.useCallback(async (body) => {
    setBusy(true)
    try {
      await postJson(apiUrl('memory'), body)
      await reload()
    } catch (reason) {
      setError(String(reason?.message || reason))
    } finally {
      setBusy(false)
    }
  }, [reload])

  if (!open) return null
  const mood = snapshot?.mood || {}
  const counts = snapshot?.counts || { session: 0, shortTerm: 0, longTerm: 0 }
  const settings = snapshot?.settings || { enabled: true, retentionDays: 7 }
  const entries = snapshot?.entries?.[tab] || []
  const cursors = Object.values(snapshot?.cursors || {})

  const tabButton = (id, label) => React.createElement('button', {
    type: 'button',
    onClick: () => setTab(id),
    style: { ...(tab === id ? BTN_ON : BTN), marginRight: 4 },
  }, `${label} ${id === 'cursor' ? cursors.length : (snapshot?.entries?.[id] || []).length}`)

  return React.createElement('section', {
    'data-testid': 'live2d-memory-panel',
    'data-enabled': String(settings.enabled),
    'data-counts': JSON.stringify(counts),
    'data-mood': mood.label || 'neutral',
    style: PANEL_STYLE,
  },
  React.createElement(CloseButton, { onClose }),
  React.createElement('h3', { style: H }, '🧠 大肥鱼的记忆'),
  React.createElement('div', { style: ROW },
    React.createElement('span', { style: MUTED }, '心情'),
    React.createElement('span', null, `${mood.label || 'neutral'} · v ${Number(mood.valence || 0).toFixed(2)} / a ${Number(mood.arousal || 0).toFixed(2)}`)),
  React.createElement('div', { style: ROW },
    React.createElement('span', { style: MUTED }, '三层'),
    React.createElement('span', null, `会话 ${counts.session} · 短期 ${counts.shortTerm} · 长期 ${counts.longTerm}`)),
  React.createElement('div', { style: ROW },
    React.createElement('span', { style: MUTED }, '记忆开关'),
    React.createElement('span', null,
      React.createElement('button', {
        type: 'button', disabled: busy,
        onClick: () => act({ action: 'settings', settings: { enabled: !settings.enabled } }),
        style: settings.enabled ? BTN_ON : BTN,
      }, settings.enabled ? '已开启' : '已关闭'),
      ' ',
      React.createElement('span', { style: { ...CHIP, marginLeft: 4 } }, `保留 ${settings.retentionDays} 天`))),
  React.createElement('div', { style: { display: 'flex', gap: 6, margin: '8px 0' } },
    tabButton('longTerm', '长期'),
    tabButton('shortTerm', '短期'),
    tabButton('session', '会话'),
    React.createElement('button', { type: 'button', onClick: () => setTab('cursor'), style: { ...(tab === 'cursor' ? BTN_ON : BTN) } }, `进度 ${cursors.length}`)),
  tab === 'cursor'
    ? React.createElement('div', null,
      cursors.length === 0
        ? React.createElement('div', { style: MUTED }, '还没有看到哪的记录')
        : cursors.slice(-8).reverse().map(cursor => React.createElement('div', { key: cursor.key, style: ROW },
          React.createElement('span', null, `${cursor.label || cursor.media || cursor.key}`),
          React.createElement('span', { style: MUTED }, fmtMs(cursor.positionMs)))))
    : entries.length === 0
      ? React.createElement('div', { style: MUTED }, '这一层还是空的')
      : entries.slice(-12).reverse().map(entry => React.createElement('div', {
        key: entry.id,
        'data-kind': entry.kind,
        style: { padding: '5px 0', borderBottom: '1px solid #ffffff12' },
      },
      React.createElement('div', { style: { display: 'flex', gap: 6, alignItems: 'center' } },
        React.createElement('span', { style: CHIP }, entry.kind),
        React.createElement('span', { style: { ...MUTED, fontSize: 10 } }, `信心 ${Number(entry.confidence || 0).toFixed(2)}`),
        entry.valence != null ? React.createElement('span', { style: { ...MUTED, fontSize: 10 } }, `情绪 ${Number(entry.valence).toFixed(2)}`) : null),
      React.createElement('div', { style: { marginTop: 2, wordBreak: 'break-word' } }, entry.text))),
  error ? React.createElement('div', { role: 'alert', style: { color: '#ffb4ad', marginTop: 8 } }, error) : null,
  React.createElement('div', { style: { display: 'flex', gap: 6, marginTop: 10, flexWrap: 'wrap' } },
    React.createElement('button', { type: 'button', onClick: reload, style: BTN }, '刷新'),
    React.createElement('button', {
      type: 'button', disabled: busy, style: BTN,
      onClick: () => act({ action: 'clear', layer: tab === 'cursor' ? 'cursor' : tab }),
    }, '清空这一层'),
    React.createElement('button', {
      type: 'button', disabled: busy, style: BTN,
      onClick: () => act({ action: 'clear', layer: 'all' }),
    }, '全部清空')),
  React.createElement('div', { style: { ...MUTED, marginTop: 8, fontSize: 10 } },
    '记忆只保存你说过或有证据的事；没有证据的内容会被直接拒绝。'))
}

/* ------------------------------------------------------------------ */
/* companion panel (P2)                                                */
/* ------------------------------------------------------------------ */

const COMPANION_STATUS_LABEL = {
  ready: '陪伴中',
  running: '陪伴中',
  starting: '启动中',
  stopped: '已停止',
  failed: '启动失败',
  disabled: '未启用',
}

function fmtClock(ms) {
  if (!Number.isFinite(ms)) return '—'
  try {
    return new Date(ms).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })
  } catch {
    return '—'
  }
}

function countOf(source, keys) {
  for (const key of keys) {
    if (Number.isFinite(source?.[key])) return source[key]
  }
  return null
}

/**
 * Speaking budget for the panel: the policy snapshot is the source of truth,
 * but a partially ready runtime may expose the windows in a couple of shapes,
 * so the panel reads what exists instead of inventing numbers.
 */
export function companionBudgetRows(snapshot) {
  const budget = snapshot?.budget || snapshot?.policy || {}
  const windows = budget.windows || {}
  const rows = []
  const tenMin = countOf(windows, ['tenMin', 'last10Min', 'speak10Min']) ?? countOf(budget, ['speakLast10Min', 'last10Min'])
  const hour = countOf(windows, ['hour', 'lastHour']) ?? countOf(budget, ['speakLastHour', 'lastHour', 'textLastHour'])
  const day = countOf(windows, ['day', 'lastDay']) ?? countOf(budget, ['speakLastDay', 'lastDay'])
  if (tenMin != null) rows.push(['10 分钟', tenMin])
  if (hour != null) rows.push(['1 小时', hour])
  if (day != null) rows.push(['今天', day])
  if (rows.length === 0) {
    const limits = [
      Number.isFinite(budget.speakPer10Min) ? `10 分钟 ≤ ${budget.speakPer10Min}` : null,
      Number.isFinite(budget.speakPerHour) ? `1 小时 ≤ ${budget.speakPerHour}` : null,
      Number.isFinite(budget.speakPerDay) ? `今天 ≤ ${budget.speakPerDay}` : null,
    ].filter(Boolean)
    if (limits.length) rows.push(['预算', limits.join(' · ')])
  }
  return rows
}

export function CompanionPanel({ open, onClose }) {
  const [snapshot, setSnapshot] = React.useState(null)
  const [error, setError] = React.useState('')
  const [busy, setBusy] = React.useState(false)

  const reload = React.useCallback(async () => {
    try {
      const body = await getJson(apiUrl('companion-state'))
      if (body?.ok) {
        setSnapshot(body)
        setError('')
      } else {
        setError(body?.reason || 'companion-unavailable')
      }
    } catch (reason) {
      setError(String(reason?.message || reason))
    }
  }, [])

  React.useEffect(() => {
    if (!open) return undefined
    reload()
    const id = globalThis.setInterval(reload, 2000)
    return () => globalThis.clearInterval(id)
  }, [open, reload])

  const act = React.useCallback(async (op, body) => {
    setBusy(true)
    setError('')
    try {
      await postJson(apiUrl(op), body)
      await reload()
    } catch (reason) {
      setError(String(reason?.message || reason))
    } finally {
      setBusy(false)
    }
  }, [reload])

  if (!open) return null
  const snap = snapshot || {}
  const policy = snap.policy || snap.budget || {}
  const queue = snap.queue || {}
  const screen = snap.screen || {}
  const browser = snap.browser || {}
  const music = snap.music || null
  const lastSpeech = snap.lastSpeech || null
  const muted = Number.isFinite(policy.mutedUntil) && policy.mutedUntil > Date.now()
  const budgetRows = companionBudgetRows(snap)
  const status = COMPANION_STATUS_LABEL[snap.status] || snap.status || '未知'

  return React.createElement('section', {
    'data-testid': 'live2d-companion-panel',
    'data-enabled': String(snap.enabled !== false),
    'data-status': snap.status || 'unknown',
    'data-queue': String(queue.length || 0),
    'data-muted': String(muted),
    style: PANEL_STYLE,
  },
  React.createElement(CloseButton, { onClose }),
  React.createElement('h3', { style: H }, '🎬 陪你看屏幕'),
  React.createElement('div', { style: ROW },
    React.createElement('span', { style: MUTED }, '状态'),
    React.createElement('span', null, `${status}${muted ? ' · 静音中' : ''}`)),
  budgetRows.length
    ? React.createElement('div', { style: ROW },
      React.createElement('span', { style: MUTED }, '说话预算'),
      React.createElement('span', null, budgetRows.map(([label, value]) => `${label} ${value}`).join(' · ')))
    : null,
  React.createElement('div', { style: ROW },
    React.createElement('span', { style: MUTED }, '队列'),
    React.createElement('span', null, `${queue.length || 0}/${queue.max || 0}${Number.isFinite(queue.ttlMs) ? ` · TTL ${Math.round(queue.ttlMs / 1000)}s` : ''}`)),
  React.createElement('div', { style: ROW },
    React.createElement('span', { style: MUTED }, '屏幕层'),
    React.createElement('span', null,
      `${screen.status || (screen.enabled === false ? '关闭' : '—')} `,
      React.createElement('button', {
        type: 'button', disabled: busy,
        onClick: () => act('companion-toggle', { screen: screen.enabled === false }),
        style: screen.enabled === false ? BTN : BTN_ON,
      }, screen.enabled === false ? '打开' : '关闭'))),
  React.createElement('div', { style: ROW },
    React.createElement('span', { style: MUTED }, '浏览器层'),
    React.createElement('span', null,
      `${browser.status || (browser.enabled === false ? '关闭' : '—')} `,
      React.createElement('button', {
        type: 'button', disabled: busy,
        onClick: () => act('companion-toggle', { browser: browser.enabled === false }),
        style: browser.enabled === false ? BTN : BTN_ON,
      }, browser.enabled === false ? '打开' : '关闭'))),
  music && music.title
    ? React.createElement('div', { style: ROW },
      React.createElement('span', { style: MUTED }, '音乐'),
      React.createElement('span', { style: { textAlign: 'right', maxWidth: 210, wordBreak: 'break-word' } },
        `${music.title}${music.artist ? ` — ${music.artist}` : ''}${music.status ? `（${music.status}）` : ''}`))
    : null,
  lastSpeech && lastSpeech.text
    ? React.createElement('div', { style: { marginTop: 6, padding: '6px 8px', borderRadius: 8, background: '#16283f' } },
      React.createElement('div', { style: { ...MUTED, fontSize: 10 } }, `刚刚（${fmtClock(lastSpeech.at)}）`),
      React.createElement('div', null, lastSpeech.text))
    : null,
  React.createElement('div', { style: { display: 'flex', gap: 6, marginTop: 8, flexWrap: 'wrap' } },
    React.createElement('button', { type: 'button', disabled: busy, onClick: () => act('companion-mute', { minutes: 15 }), style: BTN }, '静音 15 分钟'),
    React.createElement('button', { type: 'button', disabled: busy, onClick: () => act('companion-mute', { minutes: 60 }), style: BTN }, '静音 1 小时'),
    React.createElement('button', { type: 'button', disabled: busy, onClick: () => act('companion-mute', { minutes: 0 }), style: BTN }, '取消静音'),
    React.createElement('button', { type: 'button', onClick: reload, style: BTN }, '刷新')),
  error ? React.createElement('div', { role: 'alert', style: { color: '#ffb4ad', marginTop: 8 } }, error) : null,
  React.createElement('div', { style: { ...MUTED, marginTop: 8, fontSize: 10 } },
    '隐私：画面只在本机内存里分析，不落盘；随时可以静音或关掉屏幕/浏览器层。'))
}

/* ------------------------------------------------------------------ */
/* screen panel (retired; kept for the old screen-runtime tests)       */
/* ------------------------------------------------------------------ */

const STATUS_LABEL = {
  idle: '未开始', requesting: '请求授权', starting: '启动中', live: '正在看',
  paused: '已暂停', ended: '共享结束', stopped: '已停止', error: '出错',
}

export function ScreenPanel({ open, onClose, runtime }) {
  const [snapshot, setSnapshot] = React.useState(() => runtime?.snapshot?.() || null)
  const [srtText, setSrtText] = React.useState('')
  const [error, setError] = React.useState('')
  const [busy, setBusy] = React.useState(false)

  React.useEffect(() => {
    if (!open || !runtime) return undefined
    setSnapshot(runtime.snapshot())
    return runtime.subscribe(setSnapshot)
  }, [open, runtime])

  if (!open) return null
  const snap = snapshot || {}
  const capture = snap.capture || {}
  const director = snap.director || {}
  const mode = snap.mode || capture.status || 'idle'
  const ocr = snap.ocr || {}
  const subtitle = snap.subtitle || null
  const matched = snap.matched || null
  const lastAction = snap.actions?.at(-1) || null

  const run = async (fn) => {
    setBusy(true)
    setError('')
    try { await fn() } catch (reason) { setError(String(reason?.message || reason)) } finally { setBusy(false) }
  }

  return React.createElement('section', {
    'data-testid': 'live2d-screen-panel',
    'data-mode': mode,
    'data-spoiler-blocked': String(snap.spoilerBlocked || 0),
    'data-ocr-attempts': String(ocr.attempts || 0),
    style: PANEL_STYLE,
  },
  React.createElement(CloseButton, { onClose }),
  React.createElement('h3', { style: H }, '🎬 陪你看屏幕'),
  React.createElement('div', { style: ROW },
    React.createElement('span', { style: MUTED }, '状态'),
    React.createElement('span', null, STATUS_LABEL[mode] || mode)),
  React.createElement('div', { style: ROW },
    React.createElement('span', { style: MUTED }, '采集'),
    React.createElement('span', null, `帧 ${capture.frames || 0} · 变化 ${Number(capture.avgChange || 0).toFixed(2)}`)),
  React.createElement('div', { style: ROW },
    React.createElement('span', { style: MUTED }, 'OCR'),
    React.createElement('span', null, `尝试 ${ocr.attempts || 0} · 失败 ${ocr.failures || 0}`)),
  React.createElement('div', { style: ROW },
    React.createElement('span', { style: MUTED }, '字幕'),
    React.createElement('span', { style: { textAlign: 'right', maxWidth: 210, wordBreak: 'break-word' } }, subtitle?.text || '—')),
  React.createElement('div', { style: ROW },
    React.createElement('span', { style: MUTED }, '对齐'),
    React.createElement('span', null, matched ? `${fmtMs(snap.movieNowMs)} (${matched.score})` : '—')),
  React.createElement('div', { style: ROW },
    React.createElement('span', { style: MUTED }, '剧透闸门'),
    React.createElement('span', null, `已拦截 ${snap.spoilerBlocked || 0} 次 · 未来台词不可见`)),
  React.createElement('div', { style: ROW },
    React.createElement('span', { style: MUTED }, '陪伴节奏'),
    React.createElement('span', null, `${director.state || '—'} · ${Number(director.linesPerMinute || 0).toFixed(2)} 条/分 · 本小时 ${director.linesThisHour || 0} 条`)),
  director.muteReason ? React.createElement('div', { style: { ...ROW, color: '#ffd27f' } },
    React.createElement('span', null, '禁言中'),
    React.createElement('span', null, director.muteReason)) : null,
  lastAction ? React.createElement('div', { style: { marginTop: 6, padding: '6px 8px', borderRadius: 8, background: '#16283f' } },
    React.createElement('div', { style: { ...MUTED, fontSize: 10 } }, `刚刚（${lastAction.state || lastAction.kind}）`),
    React.createElement('div', null, lastAction.text || '')) : null,
  React.createElement('div', { style: { marginTop: 10 } },
    React.createElement('textarea', {
      value: srtText,
      onChange: event => setSrtText(event.target.value),
      placeholder: '可选：粘贴 SRT 字幕，按字幕指纹对齐播放进度（防剧透）',
      rows: 4,
      style: { ...INPUT, resize: 'vertical' },
    })),
  React.createElement('div', { style: { display: 'flex', gap: 6, marginTop: 8, flexWrap: 'wrap' } },
    React.createElement('button', {
      type: 'button', disabled: busy || mode === 'live',
      onClick: () => run(async () => {
        runtime.setSrt(srtText)
        await runtime.start({ srtText })
      }),
      style: BTN_ON,
    }, '开始看屏幕'),
    React.createElement('button', {
      type: 'button', disabled: busy || mode !== 'live',
      onClick: () => run(() => runtime.pause()), style: BTN,
    }, '暂停'),
    React.createElement('button', {
      type: 'button', disabled: busy || mode !== 'paused',
      onClick: () => run(() => runtime.resume()), style: BTN,
    }, '继续'),
    React.createElement('button', {
      type: 'button', disabled: busy || mode === 'idle' || mode === 'stopped',
      onClick: () => run(() => runtime.stop()), style: BTN,
    }, '停止')),
  error ? React.createElement('div', { role: 'alert', style: { color: '#ffb4ad', marginTop: 8 } }, error) : null,
  React.createElement('div', { style: { ...MUTED, marginTop: 8, fontSize: 10 } },
    '隐私：画面只在内存里做帧差与单帧 OCR，不落盘；随时一键暂停/停止。'))
}

export default { MemoryPanel, CompanionPanel, ScreenPanel }
