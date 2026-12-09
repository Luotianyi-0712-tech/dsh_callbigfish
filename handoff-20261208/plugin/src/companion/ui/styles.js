/**
 * 样式注入：全量 CSS 一次注入 `<head>`，组件只挂 class / dataset。
 *
 * 所有动画（呼吸点、涟漪、扫描线、通话条入场）都在这里；接通特效那段
 * （鱼本体乱码 → 成体）由 `src/call-fx.js` 单源提供，`COMPANION_CSS` 直接拼进去。
 * `COMPANION_CSS` 也导出给静态预演与测试直接用。
 */
import { React } from './react.js'
import { TOKENS, MOTION } from './tokens.js'
import { CALL_STAGE_CSS } from '../../call-fx.js'

const STYLE_ID = 'fatfish-companion-ui-style'

export function styleSheet() {
  return [
    '@keyframes fatfish-breathe{0%,100%{box-shadow:0 0 0 0 rgba(61,220,132,.33)}50%{box-shadow:0 0 0 5px rgba(61,220,132,0)}}',
    '.fatfish-pulse{animation:fatfish-breathe 1.8s ease-in-out infinite}',
    '@keyframes fatfish-ring{0%{transform:scale(.7);opacity:.55}70%{opacity:.14}100%{transform:scale(2.1);opacity:0}}',
    '@keyframes fatfish-dot{0%,80%,100%{opacity:.25;transform:translateY(0)}40%{opacity:1;transform:translateY(-2px)}}',
    '@keyframes fatfish-bar-in{from{opacity:0;transform:translateY(-6px)}to{opacity:1;transform:translateY(0)}}',
    '@keyframes fatfish-live{0%,100%{opacity:1}50%{opacity:.35}}',
    // 连接期：图标上缓慢扫过的横向扫描线。
    '@keyframes fatfish-scan{0%{transform:translateY(-26px);opacity:0}18%{opacity:.75}82%{opacity:.75}100%{transform:translateY(26px);opacity:0}}',
    `.fatfish-call-ring{position:absolute;inset:0;border-radius:999px;border:1px solid ${TOKENS.signal};opacity:0;animation:fatfish-ring ${MOTION.ring}ms ease-out infinite}`,
    '.fatfish-call-ring--2{animation-delay:400ms}',
    '.fatfish-call-ring--3{animation-delay:800ms}',
    '.fatfish-call-scan{position:absolute;left:12px;right:12px;top:50%;height:1px;background:linear-gradient(90deg,transparent,rgba(87,215,242,.7),transparent);animation:fatfish-scan 2600ms ease-in-out infinite;pointer-events:none}',
    '.fatfish-call-dots span{display:inline-block;width:4px;height:4px;border-radius:999px;background:#57D7F2;margin-inline-start:3px;animation:fatfish-dot 1200ms ease-in-out infinite}',
    '.fatfish-call-dots span:nth-child(2){animation-delay:160ms}',
    '.fatfish-call-dots span:nth-child(3){animation-delay:320ms}',
    `.fatfish-call-bar{animation:fatfish-bar-in ${MOTION.panel}ms ease-out both}`,
    '.fatfish-call-dot{animation:fatfish-live 2000ms ease-in-out infinite}',
    `.fatfish-btn{white-space:nowrap;transition:background ${MOTION.hover}ms ease,border-color ${MOTION.hover}ms ease,color ${MOTION.hover}ms ease,opacity ${MOTION.hover}ms ease}`,
    '.fatfish-btn:hover:not(:disabled){background:rgba(255,255,255,.08)}',
    '.fatfish-btn-solid:hover:not(:disabled){filter:brightness(1.08)}',
    '.fatfish-scroll{scrollbar-width:thin;scrollbar-color:rgba(255,255,255,.18) transparent}',
    // 鱼本体的接通特效（乱码 → 成体）与接通前隐藏，网页 / 桌面壳共用一份。
    CALL_STAGE_CSS,
    '@media (prefers-reduced-motion: reduce){',
    '.fatfish-pulse,.fatfish-call-ring,.fatfish-call-scan,.fatfish-call-dots span,.fatfish-call-bar,.fatfish-call-dot{animation:none!important}',
    '}',
  ].join('\n')
}

/**
 * 全量样式文本：运行时注入一次，也导出给静态预演 / 测试直接复用。
 * 所有动画都在这里，组件只负责挂 class 与 dataset。
 */
export const COMPANION_CSS = styleSheet()

export function ensureStyles(doc) {
  if (!doc || !doc.createElement || !doc.head || doc.getElementById(STYLE_ID)) return false
  const style = doc.createElement('style')
  style.id = STYLE_ID
  style.textContent = COMPANION_CSS
  doc.head.appendChild(style)
  return true
}

/** 样式只注入一次；徽标 / HUD 也要用这里的 keyframes。 */
export function useCompanionStyles() {
  React.useEffect(() => {
    if (typeof document !== 'undefined') ensureStyles(document)
  }, [])
}
