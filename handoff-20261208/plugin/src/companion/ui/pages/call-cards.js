/**
 * 通话对话框里的四块卡片：连接中（含来电接听 / 拒接）、通话条（计时 + 她刚说的那句）、
 * 未绑定的鲸鱼空态，以及它们共用的 `CALL_CARD` 卡片壳。
 *
 * 纯展示：状态由 `pages/call.js` 的相位机算好传进来；这里不发请求、不读时钟。
 */
import { el } from '../react.js'
import { TOKENS, FONT, PILL, PILL_PRIMARY, PILL_LIVE, PILL_DISABLED, NUMS } from '../tokens.js'
import { VideoCallIcon, WhaleMark } from '../icons.js'
import { callBarTimerText, callBarLabel } from '../view-model.js'

/** 通话对话框：一块居中的卡片，鱼在它后面的桌宠位置，不进卡片。 */
export const CALL_CARD = {
  position: 'relative',
  width: '100%',
  maxWidth: 380,
  display: 'flex',
  flexDirection: 'column',
  alignItems: 'center',
  gap: 18,
  padding: '26px 24px 24px',
  borderRadius: 20,
  background: 'rgba(16,31,49,.92)',
  border: `1px solid ${TOKENS.line}`,
  boxShadow: '0 18px 48px rgba(0,0,0,.42)',
  backdropFilter: 'blur(10px)',
  boxSizing: 'border-box',
  textAlign: 'center',
}

export function ConnectingStage({ phase, hostState, onAnswer, onDecline, onCancel }) {
  const iris = phase === 'iris'
  const ringing = hostState === 'ringing' && !iris
  return el('div', {
    'data-testid': 'live2d-call-connecting',
    'data-fatfish-call-phase': phase,
    style: CALL_CARD,
  },
  el('div', {
    'aria-hidden': 'true',
    style: { position: 'relative', width: 96, height: 96, display: 'grid', placeItems: 'center' },
  },
  el('span', { className: 'fatfish-call-ring' }),
  el('span', { className: 'fatfish-call-ring fatfish-call-ring--2' }),
  el('span', { className: 'fatfish-call-ring fatfish-call-ring--3' }),
  el('span', {
    style: {
      position: 'relative',
      display: 'grid',
      placeItems: 'center',
      width: 64,
      height: 64,
      borderRadius: 999,
      overflow: 'hidden',
      background: 'rgba(87,215,242,.10)',
      border: '1px solid rgba(87,215,242,.34)',
      boxShadow: '0 0 38px rgba(87,215,242,.18)',
    },
  },
  iris ? null : el('span', { className: 'fatfish-call-scan', 'aria-hidden': 'true' }),
  el(VideoCallIcon, { size: 28, color: iris ? TOKENS.ok : TOKENS.signal }))),
  el('div', {
    style: { display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 8 },
  },
  el('div', {
    'data-testid': 'live2d-call-caption',
    'aria-live': 'polite',
    style: { display: 'flex', alignItems: 'center', gap: 2, font: `600 15px/1.5 ${FONT}`, color: TOKENS.text, letterSpacing: 0.2 },
  },
  el('span', null, iris ? '已接通' : (ringing ? '她打来了…' : '正在接通 大肥鱼…')),
  iris || ringing
    ? null
    : el('span', { className: 'fatfish-call-dots', 'aria-hidden': 'true' }, el('span'), el('span'), el('span'))),
  el('div', {
    style: { font: `12px/1.6 ${FONT}`, color: TOKENS.muted },
  }, iris ? '信号接入中，她正在显形' : (ringing ? '接起来就能听到她' : '她马上就来'))),
  el('div', { style: { display: 'flex', gap: 10, alignItems: 'center' } },
    ringing
      ? el('button', {
        type: 'button',
        'data-testid': 'live2d-call-answer',
        onClick: onAnswer,
        className: 'fatfish-btn fatfish-btn-solid',
        style: { ...PILL_PRIMARY, minWidth: 96 },
      }, '接听')
      : null,
    ringing
      ? el('button', {
        type: 'button',
        'data-testid': 'live2d-call-decline',
        onClick: onDecline,
        className: 'fatfish-btn',
        style: { ...PILL },
      }, '拒接')
      : el('button', {
        type: 'button',
        'data-testid': 'live2d-call-cancel',
        onClick: onCancel,
        className: 'fatfish-btn',
        style: { ...PILL, color: TOKENS.muted },
      }, '取消')))
}

/** 通话中 / 已挂断 / 没接通：一块卡片，状态 + 计时 + 她刚说的那句 + 按钮。 */
function CallBar({ status, phase, busy, line, onHangup, onOpenConversation, onRedial }) {
  const call = status?.call || {}
  const live = phase === 'live'
  const timer = callBarTimerText(call)
  const sessionTitle = status?.session?.title || ''
  const dot = live ? TOKENS.live : (phase === 'ended' ? TOKENS.muted : TOKENS.signal)
  return el('div', {
    'data-testid': 'live2d-call-bar',
    'data-fatfish-call-state': call.state || 'idle',
    className: 'fatfish-call-bar',
    style: { ...CALL_CARD, gap: 14, alignItems: 'stretch', textAlign: 'left' },
  },
  el('div', { style: { display: 'flex', alignItems: 'center', gap: 10 } },
    el('span', {
      'aria-hidden': 'true',
      className: live ? 'fatfish-call-dot' : undefined,
      style: { width: 8, height: 8, borderRadius: 999, background: dot, flex: '0 0 auto' },
    }),
    el('span', {
      style: { font: `600 14px/1.4 ${FONT}`, color: live ? TOKENS.text : TOKENS.muted },
    }, phase === 'timeout' ? '没能接通' : callBarLabel(call)),
    el('span', {
      'data-testid': 'live2d-call-timer',
      style: { ...NUMS, marginLeft: 'auto', font: `600 14px/1.4 ${FONT}`, color: live ? TOKENS.text : TOKENS.muted },
    }, timer)),
  el('div', {
    style: {
      font: `12px/1.5 ${FONT}`,
      color: TOKENS.muted,
      overflow: 'hidden',
      textOverflow: 'ellipsis',
      whiteSpace: 'nowrap',
    },
  }, sessionTitle ? `大肥鱼 · ${sessionTitle}` : '大肥鱼'),
  el('div', {
    'data-testid': 'live2d-call-line',
    'aria-live': 'polite',
    style: {
      minHeight: 44,
      padding: '10px 12px',
      borderRadius: 12,
      background: 'rgba(255,255,255,.04)',
      border: `1px solid ${TOKENS.line}`,
      font: `13px/1.6 ${FONT}`,
      color: line ? TOKENS.text : TOKENS.muted,
      wordBreak: 'break-word',
    },
  }, line || (live ? '她在听。你说话，她会接。' : '—')),
  el('div', { style: { display: 'flex', gap: 8, alignItems: 'center', justifyContent: 'flex-end' } },
    live || phase === 'iris'
      ? el('button', {
        type: 'button',
        'data-testid': 'live2d-call-hangup',
        disabled: busy,
        onClick: onHangup,
        className: 'fatfish-btn fatfish-btn-solid',
        style: busy ? { ...PILL_LIVE, ...PILL_DISABLED } : PILL_LIVE,
      }, '挂断')
      : el('button', {
        type: 'button',
        'data-testid': 'live2d-call-redial',
        disabled: busy,
        onClick: onRedial,
        className: 'fatfish-btn fatfish-btn-solid',
        style: busy ? { ...PILL_PRIMARY, ...PILL_DISABLED } : { ...PILL_PRIMARY, minWidth: 88 },
      }, phase === 'timeout' ? '再试一次' : '再打一次'),
    // 「打开会话」只在接通后出现；connecting 态不引导离开通话。
    live
      ? el('button', {
        type: 'button',
        'data-testid': 'live2d-call-open',
        onClick: onOpenConversation,
        className: 'fatfish-btn',
        style: PILL,
      }, '打开会话')
      : null))
}

function EmptyCallState({ onOpenSettings }) {
  return el('div', {
    'data-testid': 'live2d-call-empty',
    style: CALL_CARD,
  },
  el('div', { style: { opacity: 0.5, color: TOKENS.signal } }, el(WhaleMark, { size: 72 })),
  el('div', { style: { display: 'grid', gap: 6 } },
    el('div', { style: { font: `600 15px/1.5 ${FONT}`, color: TOKENS.text } }, '还没有可读的聊天'),
    el('div', { style: { font: `12px/1.6 ${FONT}`, color: TOKENS.muted } }, '挑一条聊天让她读；她的对话固定写在「大肥鱼·陪伴」。')),
  el('button', {
    type: 'button',
    'data-testid': 'live2d-call-pick',
    onClick: onOpenSettings,
    className: 'fatfish-btn',
    style: PILL,
  }, '去挑一条会话'))
}

// 这两个组件由 `pages/call.js` 使用，但**声明保持裸 `function`**、导出集中放在文件末尾：
// `test/companion-ui.test.mjs` 的 `renderPrivateComponent()` 会把
// `function CallBar( … function EmptyCallState` 之间那段源码当函数体执行，若第二个
// 声明写成 `export function`，切片尾部会留下半个 `export ` 导致语法错误。
export { CallBar, EmptyCallState }
