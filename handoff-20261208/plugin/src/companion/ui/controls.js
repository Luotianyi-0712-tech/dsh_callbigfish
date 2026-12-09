/**
 * 设置页的三个基础控件：分区卡片（`Section`）、左标签右控件的行（`LabelRow`）、
 * 开关（`Switch`）。只认 `el` + 令牌，不含业务逻辑。
 *
 * 三个都从本模块 export 给 pages/** 用，但**不从 `companion-ui.js` 门面转出**
 * （公开面必须保持拆分前的 63 个名字）。
 */
import { el } from './react.js'
import { CARD, ROW, TOKENS, MOTION, FONT } from './tokens.js'

export function Section({ id, title, hint, children }) {
  return el('section', {
    'data-section': id,
    'data-testid': `live2d-settings-${id}`,
    style: CARD,
  },
  el('div', { style: { display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', gap: 10 } },
    el('h3', { style: { margin: 0, font: `600 13px/1.4 ${FONT}`, color: TOKENS.text, letterSpacing: 0.3 } }, title),
    hint ? el('span', { style: { font: `11px/1.4 ${FONT}`, color: TOKENS.muted } }, hint) : null),
  children)
}

export function LabelRow({ label, hint, children }) {
  return el('div', { style: { ...ROW, gap: 12, alignItems: 'center' } },
    el('span', { style: { display: 'grid', gap: 2, minWidth: 0 } },
      el('span', { style: { font: `12px/1.4 ${FONT}`, color: TOKENS.text } }, label),
      hint ? el('span', { style: { font: `11px/1.4 ${FONT}`, color: TOKENS.muted } }, hint) : null),
    el('span', { style: { display: 'flex', alignItems: 'center', gap: 8, flex: '0 0 auto' } }, children))
}

export function Switch({ checked, label, onChange, disabled = false }) {
  return el('button', {
    type: 'button',
    role: 'switch',
    'aria-checked': checked ? 'true' : 'false',
    'aria-label': label,
    disabled,
    onClick: () => onChange(!checked),
    className: 'fatfish-btn',
    style: {
      position: 'relative',
      width: 36,
      height: 20,
      padding: 0,
      borderRadius: 999,
      border: `1px solid ${checked ? 'rgba(87,215,242,.5)' : TOKENS.line}`,
      background: checked ? 'rgba(87,215,242,.28)' : 'rgba(255,255,255,.06)',
      cursor: disabled ? 'not-allowed' : 'pointer',
      opacity: disabled ? 0.5 : 1,
      transition: `background ${MOTION.hover}ms ease, border-color ${MOTION.hover}ms ease`,
    },
  }, el('span', {
    'aria-hidden': 'true',
    style: {
      position: 'absolute',
      top: 2,
      left: checked ? 18 : 2,
      width: 14,
      height: 14,
      borderRadius: 999,
      background: checked ? TOKENS.signal : '#9FB4CC',
      transition: `left ${MOTION.hover}ms ease, background ${MOTION.hover}ms ease`,
    },
  }))
}
