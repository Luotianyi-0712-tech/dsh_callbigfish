/**
 * 接通特效（`src/call-fx.js`）：网页通话页与桌面壳共用。
 *
 * 钉住三件事：
 *   1. 接通前舞台整层隐藏，接通瞬间播「信号条纹乱码 → 成体」，位置不动；
 *   2. 只在「连接中 → 已接通」那一次转场播放，mid-call 重连不重播；
 *   3. `prefers-reduced-motion` 直接跳过，DOM 不完整时安静返回 false。
 *
 * Run: node --test test/call-fx.test.mjs
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import {
  CALL_FX_CLASS,
  CALL_FX_MS,
  CALL_FX_STYLE_ID,
  CALL_GLITCH_MS,
  CALL_REVEAL_MS,
  CALL_STAGE_CSS,
  playCallFx,
  shouldPlayCallFx,
} from '../src/call-fx.js'

/** 最小 DOM：舞台节点 + head（记录注入的 <style>）。 */
function fakeDom({ withStage = true } = {}) {
  const classes = new Set()
  const styles = []
  const stage = withStage
    ? {
      classList: {
        add: name => classes.add(name),
        remove: name => classes.delete(name),
      },
      offsetWidth: 0,
    }
    : null
  return {
    classes,
    styles,
    doc: {
      head: { appendChild: node => styles.push(node) },
      createElement: () => ({ id: '', textContent: '' }),
      getElementById: id => (id === 'live2d-fatfish-stage' ? stage : styles.find(style => style.id === id) || null),
    },
  }
}

test('时长：乱码 620ms + 成体 480ms = 1100ms', () => {
  assert.equal(CALL_GLITCH_MS, 620)
  assert.equal(CALL_REVEAL_MS, 480)
  assert.equal(CALL_FX_MS, 1100)
})

test('CSS：接通前隐藏 + 鱼本体乱码（横条 / 扫描线 / 色散 / 抖动）+ 原位成体', () => {
  assert.match(CALL_STAGE_CSS, /html\[data-fatfish-call="connecting"\] #live2d-fatfish-stage\{opacity:0!important/)
  assert.match(CALL_STAGE_CSS, new RegExp(`#live2d-fatfish-stage\\.${CALL_FX_CLASS}\\{animation:fatfish-call-glitch 1100ms`))
  assert.match(CALL_STAGE_CSS, /clip-path:inset\(47% 0 47% 0\)/)
  assert.match(CALL_STAGE_CSS, /drop-shadow\(4px 0 0 rgba\(255,92,122,\.7\)\)/)
  assert.match(CALL_STAGE_CSS, /repeating-linear-gradient\(0deg,rgba\(87,215,242,\.34\)/)
  assert.match(CALL_STAGE_CSS, /mix-blend-mode:screen/)
  // 结束帧必须回到「不动、不裁、不滤」：鱼停在原来的桌宠位置。
  assert.match(CALL_STAGE_CSS, /100%\{opacity:1;transform:none;clip-path:inset\(0 0 0 0\);filter:none\}/)
  assert.match(CALL_STAGE_CSS, /@media \(prefers-reduced-motion: reduce\)/)
})

test('shouldPlayCallFx：只有连接中 → active 播一次', () => {
  assert.equal(shouldPlayCallFx('ringing', 'active'), true)
  assert.equal(shouldPlayCallFx('idle', 'active'), true)
  assert.equal(shouldPlayCallFx('', 'active'), true)
  assert.equal(shouldPlayCallFx('active', 'active'), false, 'mid-call 重连不重播')
  assert.equal(shouldPlayCallFx('ended', 'active'), false)
  assert.equal(shouldPlayCallFx('ringing', 'ringing'), false)
  assert.equal(shouldPlayCallFx('ringing', 'active', { reducedMotion: true }), false)
})

test('playCallFx：挂 class、注入样式、到点自己摘', () => {
  const { doc, classes, styles } = fakeDom()
  const timers = []
  const win = { setTimeout: (fn, ms) => { timers.push({ fn, ms }); return timers.length } }
  assert.equal(playCallFx({ doc, win }), true)
  assert.ok(classes.has(CALL_FX_CLASS))
  assert.equal(styles.length, 1)
  assert.equal(styles[0].id, CALL_FX_STYLE_ID)
  assert.equal(styles[0].textContent, CALL_STAGE_CSS)
  assert.equal(timers.length, 1)
  assert.equal(timers[0].ms, CALL_FX_MS)
  timers[0].fn()
  assert.ok(!classes.has(CALL_FX_CLASS))
})

test('playCallFx：reduced motion / 舞台不在 / 没有 DOM 都安静返回 false', () => {
  assert.equal(playCallFx({ doc: fakeDom().doc, win: { setTimeout: () => 1 }, reducedMotion: true }), false)
  assert.equal(playCallFx({ doc: fakeDom({ withStage: false }).doc, win: { setTimeout: () => 1 } }), false)
  assert.equal(playCallFx({ doc: null, win: null }), false)
})
