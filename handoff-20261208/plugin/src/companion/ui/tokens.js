/**
 * 陪伴 UI 的设计令牌与动效时长（冻结值，组件只读）。
 *
 * 接通特效的两段时长（glitch / reveal）与舞台 CSS 由 `src/call-fx.js` 单源定义：
 * 这里只转出，不再留第二份副本。下面 12 个 `MUTED/BTN/PILL/...` 是设置页与面板
 * 共用的小控件样式原子（内部导出，不从 `companion-ui.js` 门面转出）。
 */
import { FONT_STACK } from '../../../shared/typography.js'
import { CALL_FX_MS, CALL_GLITCH_MS, CALL_REVEAL_MS } from '../../call-fx.js'

export { CALL_GLITCH_MS, CALL_REVEAL_MS }

export const TOKENS = Object.freeze({
  abyss: '#071019',
  deep: '#0B1726',
  surface: '#101F31',
  line: 'rgba(255,255,255,.09)',
  text: '#E9F2FF',
  muted: '#8FA9C6',
  signal: '#57D7F2',
  live: '#FF5C7A',
  ok: '#3DDC84',
})

/** 动效时长（ms）：hover / panel / iris（= 接通特效全长）/ ring loop。 */
export const MOTION = Object.freeze({ hover: 120, panel: 220, iris: CALL_FX_MS, ring: 1200 })

/** Kept as the panel's name for the shared stack (`shared/typography.js`). */
export const FONT = FONT_STACK

/** 通话页状态机常量（导出给测试与桌面侧复用）。 */
export const CALL_FLOOR_MS = 1500
export const CALL_FLOOR_REDUCED_MS = 300
export const CALL_IRIS_MS = CALL_FX_MS
export const CALL_TIMEOUT_MS = 12_000
/** 挂断后点「再打一次」时，宿主可能还停在 ended 一小会儿。 */
export const CALL_RESTART_GRACE_MS = 2_000

export const MUTED = { color: TOKENS.muted }

/* 桌面面板 / 旧面板沿用的小控件（设置页用下面的大胶囊）。 */
export const BTN = {
  padding: '3px 9px',
  borderRadius: 8,
  border: `1px solid ${TOKENS.line}`,
  background: 'rgba(255,255,255,.05)',
  color: TOKENS.text,
  font: `12px/1.4 ${FONT}`,
  cursor: 'pointer',
}
export const BTN_DISABLED = { ...BTN, opacity: 0.45, cursor: 'not-allowed' }

/* 设置页 / 通话条上的新控件。 */
export const PILL = {
  display: 'inline-flex',
  alignItems: 'center',
  justifyContent: 'center',
  gap: 6,
  flex: '0 0 auto',
  whiteSpace: 'nowrap',
  minHeight: 28,
  padding: '4px 13px',
  borderRadius: 999,
  border: `1px solid ${TOKENS.line}`,
  background: 'transparent',
  color: TOKENS.text,
  font: `12px/1.3 ${FONT}`,
  cursor: 'pointer',
  transition: `background ${MOTION.hover}ms ease, border-color ${MOTION.hover}ms ease, color ${MOTION.hover}ms ease, opacity ${MOTION.hover}ms ease`,
}
export const PILL_PRIMARY = { ...PILL, background: TOKENS.signal, borderColor: 'transparent', color: TOKENS.abyss, fontWeight: 600 }
export const PILL_LIVE = { ...PILL, background: TOKENS.live, borderColor: 'transparent', color: '#1A0710', fontWeight: 600 }
export const PILL_DISABLED = { opacity: 0.42, cursor: 'not-allowed' }
/** 「说话间隔」当前档的胶囊（由 `PILL` 派生，说话分区专用）。 */
export const GAP_ACTIVE = { ...PILL, borderColor: 'rgba(87,215,242,.55)', color: TOKENS.signal, background: 'rgba(87,215,242,.10)' }

export const CHIP = {
  display: 'inline-flex',
  alignItems: 'center',
  gap: 4,
  padding: '3px 9px',
  borderRadius: 999,
  border: `1px solid ${TOKENS.line}`,
  background: 'rgba(255,255,255,.04)',
  color: TOKENS.muted,
  font: `11px/1.4 ${FONT}`,
  whiteSpace: 'nowrap',
}
export const CARD = {
  display: 'grid',
  gap: 10,
  padding: '14px 16px 15px',
  borderRadius: 14,
  background: TOKENS.surface,
  border: `1px solid ${TOKENS.line}`,
}
export const ROW = { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, minHeight: 26 }
export const NUMS = { fontVariantNumeric: 'tabular-nums', fontFeatureSettings: '"tnum" 1' }
