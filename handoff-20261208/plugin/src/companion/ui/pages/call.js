/**
 * `main` key `live2d-call`：点开就是打电话（immersive call screen）。
 *
 * 这个文件只有「页」+ 它的背景层：`StageBackdrop` 铺底色，`CallPanelPage` 管相位、
 * 轮询、舞台 dataset 与接通特效。卡片部件（连接中 / 通话条 / 空态）在
 * `pages/call-cards.js`，因为它们是自足的展示组件，且 `CallBar → EmptyCallState`
 * 的声明顺序被测试夹具锁定（`test/companion-ui.test.mjs` 的 `renderPrivateComponent`）。
 */
import { React, el } from '../react.js'
import { TOKENS, FONT, CALL_IRIS_MS } from '../tokens.js'
import { useCompanionStatus, useReducedMotion, useCallClock, useCompanionSnapshot } from '../hooks.js'
import { useCompanionStyles } from '../styles.js'
import { connectingFloorMs, callPhaseFor, holdIrisPhase, callPhaseDataset } from '../view-model.js'
import { playCallFx } from '../../../call-fx.js'
import { CALL_CARD, ConnectingStage, CallBar, EmptyCallState } from './call-cards.js'

export function StageBackdrop({ children }) {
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
