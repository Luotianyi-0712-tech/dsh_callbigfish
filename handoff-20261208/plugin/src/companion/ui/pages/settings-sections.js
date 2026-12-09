/**
 * 设置页的三个次级分区：她的会话（固定家 + 正在读 + 换一条）、模型（自选 + 思考强度）、
 * 最近通话。都只吃 props（`poll` / `status` / `settings` / `pins`），不自己轮询。
 */
import { React, el } from '../react.js'
import { TOKENS, FONT, MUTED, PILL, PILL_DISABLED, CHIP, NUMS } from '../tokens.js'
import { Section, LabelRow } from '../controls.js'
import { recordLine } from '../view-model.js'

export function SessionSection({ poll, status, pins }) {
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
export function ModelSection({ settings }) {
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

export function RecordsSection({ poll, status }) {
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
