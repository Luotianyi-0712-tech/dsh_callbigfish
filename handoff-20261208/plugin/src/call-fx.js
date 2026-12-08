/**
 * 接通特效（网页与桌面壳共用）—— 鱼本体先「信号条纹乱码」，再在原来的桌宠位置成体。
 *
 * 时间线（`prefers-reduced-motion` 全跳过）：
 *   connecting  舞台整层隐藏（只有通话对话框在转圈）
 *   glitch      620ms：鱼从横条里一截一截闪出来，带扫描线 + 红青色散 + 左右抖动
 *   reveal      480ms：横条合拢、亮度回落，停在原来的位置
 *
 * 全部是 CSS：只给 `#live2d-fatfish-stage` 挂一个 class，不动布局、不碰 canvas、
 * 不改模型参数。`html[data-fatfish-call="connecting"]` 负责接通前隐藏。
 */

export const CALL_GLITCH_MS = 620
export const CALL_REVEAL_MS = 480
export const CALL_FX_MS = CALL_GLITCH_MS + CALL_REVEAL_MS
export const CALL_FX_CLASS = 'fatfish-call-fx'
export const CALL_FX_STYLE_ID = 'fatfish-call-fx-style'

/** 舞台在接通前后的 CSS（由两端各自注入一次）。 */
export const CALL_STAGE_CSS = [
  '#live2d-fatfish-stage{will-change:opacity,filter,clip-path,transform}',
  // 接通前：鱼整个藏起来（1–2 秒的「正在接通」由通话对话框承担）。
  'html[data-fatfish-call="connecting"] #live2d-fatfish-stage{opacity:0!important;transition:opacity 160ms ease!important}',
  // 接通瞬间：信号条纹乱码 → 成体。keyframes 里同时控 opacity / filter / clip-path / transform。
  `#live2d-fatfish-stage.${CALL_FX_CLASS}{animation:fatfish-call-glitch ${CALL_FX_MS}ms linear both}`,
  // 扫描线层：盖在鱼身上（screen 混合），乱码段最亮，成体时淡出。
  `#live2d-fatfish-stage.${CALL_FX_CLASS}::after{content:"";position:absolute;inset:0;z-index:6;pointer-events:none;`
    + 'background:repeating-linear-gradient(0deg,rgba(87,215,242,.34) 0 2px,rgba(255,92,122,.10) 2px 3px,transparent 3px 6px);'
    + `mix-blend-mode:screen;animation:fatfish-call-scan ${CALL_FX_MS}ms linear both}`,
  '@keyframes fatfish-call-glitch{'
    + '0%{opacity:0;transform:translateX(-14px) scale(1.03);clip-path:inset(47% 0 47% 0);'
    + 'filter:brightness(2.4) contrast(1.7) saturate(0) hue-rotate(80deg) drop-shadow(4px 0 0 rgba(255,92,122,.7)) drop-shadow(-4px 0 0 rgba(87,215,242,.7))}'
    + '9%{opacity:.95;transform:translateX(12px) scale(1.03);clip-path:inset(18% 0 62% 0);'
    + 'filter:brightness(2) contrast(1.6) saturate(.1) hue-rotate(-60deg) drop-shadow(5px 0 0 rgba(255,92,122,.7)) drop-shadow(-5px 0 0 rgba(87,215,242,.7))}'
    + '18%{opacity:.3;transform:translateX(-9px) scale(1.02);clip-path:inset(58% 0 14% 0);'
    + 'filter:brightness(1.6) contrast(1.4) saturate(0) drop-shadow(3px 0 0 rgba(255,92,122,.6)) drop-shadow(-3px 0 0 rgba(87,215,242,.6))}'
    + '27%{opacity:1;transform:translateX(7px) scale(1.02);clip-path:inset(6% 0 44% 0);'
    + 'filter:brightness(1.9) contrast(1.5) saturate(.2) hue-rotate(40deg) drop-shadow(4px 0 0 rgba(255,92,122,.6)) drop-shadow(-4px 0 0 rgba(87,215,242,.6))}'
    + '36%{opacity:.55;transform:translateX(-5px) scale(1.01);clip-path:inset(32% 0 30% 0);'
    + 'filter:brightness(1.5) contrast(1.3) saturate(.3) drop-shadow(3px 0 0 rgba(255,92,122,.5)) drop-shadow(-3px 0 0 rgba(87,215,242,.5))}'
    + '45%{opacity:1;transform:translateX(3px) scale(1.01);clip-path:inset(12% 0 12% 0);'
    + 'filter:brightness(1.45) contrast(1.25) saturate(.45) drop-shadow(2px 0 0 rgba(255,92,122,.45)) drop-shadow(-2px 0 0 rgba(87,215,242,.45))}'
    + `${Math.round((CALL_GLITCH_MS / CALL_FX_MS) * 100)}%{opacity:1;transform:none;clip-path:inset(0 0 0 0);`
    + 'filter:brightness(1.3) contrast(1.12) saturate(.7) drop-shadow(1px 0 0 rgba(255,92,122,.3)) drop-shadow(-1px 0 0 rgba(87,215,242,.3))}'
    + '100%{opacity:1;transform:none;clip-path:inset(0 0 0 0);filter:none}}',
  '@keyframes fatfish-call-scan{'
    + `0%{opacity:1;transform:translateY(-10px)}`
    + `${Math.round((CALL_GLITCH_MS / CALL_FX_MS) * 100)}%{opacity:.9;transform:translateY(8px)}`
    + '100%{opacity:0;transform:none}}',
  '@media (prefers-reduced-motion: reduce){'
    + `html[data-fatfish-call="connecting"] #live2d-fatfish-stage{transition:none!important}`
    + `#live2d-fatfish-stage.${CALL_FX_CLASS}{animation:none!important;clip-path:none!important;filter:none!important;transform:none!important}`
    + `#live2d-fatfish-stage.${CALL_FX_CLASS}::after{display:none!important}`
    + '}',
].join('\n')

/** 该次 call 帧是否要播特效：只有「连接中 → 已接通」那一次转场。 */
export function shouldPlayCallFx(previousState, nextState, { reducedMotion = false } = {}) {
  if (reducedMotion) return false
  const prev = typeof previousState === 'string' ? previousState.trim().toLowerCase() : ''
  const next = typeof nextState === 'string' ? nextState.trim().toLowerCase() : ''
  if (next !== 'active') return false
  return prev === '' || prev === 'idle' || prev === 'ringing' || prev === 'dialing'
    || prev === 'connecting' || prev === 'starting' || prev === 'pending' || prev === 'incoming'
}

/**
 * 给舞台播一次接通特效；到点自己摘 class。注入的 `doc` / `win` 方便 Node 测试。
 *
 * @returns {boolean} 是否真的播了（reduced motion / 舞台不在 / DOM 不完整 → false）
 */
export function playCallFx({ doc = null, win = null, reducedMotion = false } = {}) {
  const document = doc || (typeof globalThis !== 'undefined' ? globalThis.document : null)
  const window = win || (typeof globalThis !== 'undefined' ? globalThis.window : null)
  if (!document || typeof document.getElementById !== 'function') return false
  if (reducedMotion) return false
  const node = document.getElementById('live2d-fatfish-stage')
  if (!node || !node.classList || typeof node.classList.add !== 'function') return false
  if (document.head && typeof document.createElement === 'function' && !document.getElementById(CALL_FX_STYLE_ID)) {
    const style = document.createElement('style')
    style.id = CALL_FX_STYLE_ID
    style.textContent = CALL_STAGE_CSS
    document.head.appendChild(style)
  }
  try {
    node.classList.remove(CALL_FX_CLASS)
    // 强制重排，保证连续两次转场也会重播。
    void node.offsetWidth
    node.classList.add(CALL_FX_CLASS)
  } catch {
    return false
  }
  const clear = () => {
    try { node.classList.remove(CALL_FX_CLASS) } catch { /* 舞台被卸载了 */ }
  }
  if (window && typeof window.setTimeout === 'function') window.setTimeout(clear, CALL_FX_MS)
  return true
}
