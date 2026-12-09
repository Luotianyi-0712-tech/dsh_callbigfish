/**
 * B1 — desktop Stage props + interaction-hook regressions (pure half).
 *
 * These helpers live in `src/stage.js` and are what the hooks/`client.js`
 * execute, so they can be tested without React or a DOM:
 *
 *   - `stageLayout()`: Web keeps the pre-B1 480x720 bottom-right host; the
 *     desktop page gets `fill` (100%x100%) and no toolbar/panels/grip.
 *   - `tapGestureFor()`: the double-click rule the `useTapInteraction` fix
 *     restores (the bug was the effect deps clearing `lastTapRef`).
 *   - `createDragGate()`: a 4–6 px desktop window drag must not also be a tap,
 *     and a stale entry expires instead of eating a later click.
 *   - `createFrameGate()`: `fpsCap` skip-frames while banking `dtMs`, plus the
 *     `document.hidden` pause/resume path.
 *   - Source guards: the two hooks' effect deps contain no callback props (the
 *     actual regression), the Stage contract props exist, and the debug surface
 *     still exposes the mask/region contract the desktop page depends on.
 *
 * Run:  cd plugin && node test/stage-hooks.test.mjs
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  STAGE_STORAGE_KEY,
  TAP_DOUBLE_RADIUS,
  TAP_MOVE_THRESHOLD,
  WINDOW_DRAG_THRESHOLD,
  createDragGate,
  createFrameGate,
  stageLayout,
  tapGestureFor,
} from '../src/stage.js'

import { readSourceTree } from './_source-tree.mjs'

// hookSource() slices one function body out of a single file, so the hook
// fixture stays src/stage.js (Step 5/6 do not split it). client.js becomes a
// facade around src/stage-app, so the Stage contract is asserted on the tree.
const STAGE_SRC = readSourceTree(['src/stage.js']).text
const CLIENT_SRC = readSourceTree(['src/client.js', 'src/stage-app']).text
const RENDERER_SRC = readSourceTree(['src/renderer.js']).text

/* ------------------------------------------------------------------ */
/* stageLayout: Web default is unchanged, desktop is fill + no chrome  */
/* ------------------------------------------------------------------ */

test('stageLayout: Web default keeps the pre-B1 480x720 bottom-right host', () => {
  const layout = stageLayout()
  assert.deepEqual(layout.hostStyle, {
    position: 'absolute',
    right: 24,
    bottom: 120,
    width: 480,
    height: 720,
  })
  assert.equal(layout.showToolbar, true)
  assert.equal(layout.showPanels, true)
  assert.equal(layout.showGrip, true)
})

test('stageLayout: perf/small compact box is unchanged (300x450, 12/84)', () => {
  assert.deepEqual(stageLayout({ compact: true }).hostStyle, {
    position: 'absolute',
    right: 12,
    bottom: 84,
    width: 300,
    height: 450,
  })
})

test('stageLayout: fill makes the host the whole window', () => {
  assert.deepEqual(stageLayout({ fill: true }).hostStyle, {
    position: 'fixed',
    inset: 0,
    width: '100%',
    height: '100%',
  })
  // fill wins over compact (desktop does not use the small Web box).
  assert.deepEqual(stageLayout({ fill: true, compact: true }).hostStyle, stageLayout({ fill: true }).hostStyle)
})

test('stageLayout: desktop implies fill and hides toolbar / panels / grip', () => {
  const layout = stageLayout({ desktop: true })
  assert.equal(layout.showToolbar, false)
  assert.equal(layout.showPanels, false)
  assert.equal(layout.showGrip, false)
  assert.deepEqual(layout.hostStyle, stageLayout({ fill: true }).hostStyle,
    'desktop alone still fills the window (B2 may omit `fill`)')
})

/* ------------------------------------------------------------------ */
/* double tap (the bug: effect deps cleared lastTapRef)                */
/* ------------------------------------------------------------------ */

const tap = (x, y, region) => ({ x, y, region })

test('tapGestureFor: same region within the window/radius is a double', () => {
  const first = tapGestureFor(null, tap(100, 100, 'head'), 1000)
  assert.equal(first.kind, 'single')
  assert.deepEqual(first.next, { at: 1000, x: 100, y: 100, region: 'head' })

  const second = tapGestureFor(first.next, tap(110, 104, 'head'), 1300)
  assert.equal(second.kind, 'double')
  assert.equal(second.next, null, 'a third click starts a new pair')

  // Exactly on the 320 ms / 24 px boundary still matches (<=).
  assert.equal(tapGestureFor(first.next, tap(100 + TAP_DOUBLE_RADIUS, 100, 'head'), 1320).kind, 'double')
})

test('tapGestureFor: different region / too slow / too far / no prev are singles', () => {
  const first = tapGestureFor(null, tap(100, 100, 'head'), 1000)
  assert.equal(tapGestureFor(null, tap(100, 100, 'head'), 1000).kind, 'single')
  assert.equal(tapGestureFor(first.next, tap(100, 100, 'faceLeft'), 1100).kind, 'single')
  assert.equal(tapGestureFor(first.next, tap(100, 100, 'head'), 1400).kind, 'single', '> 320 ms')
  assert.equal(tapGestureFor(first.next, tap(100 + TAP_DOUBLE_RADIUS + 1, 100, 'head'), 1100).kind, 'single')
  assert.equal(tapGestureFor(first.next, null, 1100).kind, 'none')
  // A missing first timestamp degrades to a single instead of NaN-matching.
  assert.equal(tapGestureFor({ at: NaN, x: 1, y: 1, region: 'head' }, tap(1, 1, 'head'), 1200).kind, 'single')
})

test('tapGestureFor: doubleTapMs is injectable (desktop page could tune it)', () => {
  const first = tapGestureFor(null, tap(10, 10, 'handLeft'), 0, { doubleTapMs: 500 })
  assert.equal(tapGestureFor(first.next, tap(10, 10, 'handLeft'), 480, { doubleTapMs: 500 }).kind, 'double')
  assert.equal(tapGestureFor(first.next, tap(10, 10, 'handLeft'), 520, { doubleTapMs: 500 }).kind, 'single')
})

/* ------------------------------------------------------------------ */
/* desktop window drag: 4 px + no tap (drag gate)                      */
/* ------------------------------------------------------------------ */

test('drag gate: suppress / check / release one pointer', () => {
  const gate = createDragGate({ now: () => 0 })
  assert.equal(gate.isSuppressed(1), false)
  gate.suppress(1)
  assert.equal(gate.isSuppressed(1), true)
  assert.equal(gate.isSuppressed(2), false, 'other pointers are unaffected')
  gate.release(1)
  assert.equal(gate.isSuppressed(1), false)
  assert.equal(gate.size(), 0)
})

test('drag gate: a missing pointerup expires (never eats a later click)', () => {
  let clock = 1000
  const gate = createDragGate({ now: () => clock, ttlMs: 1500 })
  gate.suppress(7)
  assert.equal(gate.isSuppressed(7), true)
  clock = 2400
  assert.equal(gate.isSuppressed(7), true, 'within ttl')
  clock = 2501
  assert.equal(gate.isSuppressed(7), false, 'ttl expired')
  assert.equal(gate.size(), 0)
  gate.suppress(8)
  gate.clear()
  assert.equal(gate.isSuppressed(8), false)
})

test('drag threshold is below the tap threshold (a 4–6 px drag is never a tap)', () => {
  assert.equal(WINDOW_DRAG_THRESHOLD, 4)
  assert.equal(TAP_MOVE_THRESHOLD, 6)
  assert.ok(WINDOW_DRAG_THRESHOLD < TAP_MOVE_THRESHOLD)
})

/* ------------------------------------------------------------------ */
/* fpsCap frame gate                                                   */
/* ------------------------------------------------------------------ */

const HZ60 = 1000 / 60

test('frame gate: cap 0 renders every frame (current Web behaviour)', () => {
  const gate = createFrameGate()
  gate.reset(0)
  const frames = []
  for (let i = 1; i <= 10; i += 1) frames.push(gate.step(i * HZ60))
  assert.equal(frames.filter((f) => f.render).length, 10)
  assert.ok(frames.every((f) => Math.abs(f.dtMs - HZ60) < 1e-9))
  assert.equal(gate.fpsCap, 0)
})

test('frame gate: cap 30 on a 60 Hz display renders every other frame, wall-clock dt', () => {
  const gate = createFrameGate({ fpsCap: 30 })
  gate.reset(0)
  let rendered = 0
  let banked = 0
  for (let i = 1; i <= 60; i += 1) {
    const frame = gate.step(i * HZ60)
    if (frame.render) {
      rendered += 1
      banked += frame.dtMs
      assert.ok(Math.abs(frame.dtMs - 2 * HZ60) < 1e-6, `dtMs ${frame.dtMs}`)
    }
  }
  assert.equal(rendered, 30)
  assert.ok(Math.abs(banked - 1000) < 0.01, `engine time must stay wall-clock: ${banked}`)
})

test('frame gate: cap 10 renders ~10/s and never exceeds the cap', () => {
  const gate = createFrameGate()
  gate.setFpsCap(10)
  gate.reset(0)
  let rendered = 0
  for (let i = 1; i <= 60; i += 1) if (gate.step(i * HZ60).render) rendered += 1
  assert.ok(rendered >= 9 && rendered <= 10, `rendered ${rendered}`)
})

test('frame gate: invalid caps degrade to uncapped', () => {
  for (const value of [NaN, -1, 0, 'fast', null, undefined]) {
    const gate = createFrameGate({ fpsCap: value })
    assert.equal(gate.fpsCap, 0, String(value))
    gate.reset(0)
    assert.equal(gate.step(HZ60).render, true)
  }
})

test('frame gate: pause parks render + time, resume paints immediately and rebanks', () => {
  const gate = createFrameGate({ fpsCap: 30 })
  gate.reset(0)
  assert.equal(gate.step(HZ60).render, false)
  gate.pause()
  assert.equal(gate.isPaused(), true)
  for (let i = 2; i <= 10; i += 1) assert.equal(gate.step(i * HZ60).render, false)
  gate.resume(10 * HZ60)
  assert.equal(gate.isPaused(), false)
  const first = gate.step(10 * HZ60)
  assert.equal(first.render, true, 'visible again: paint without waiting a full interval')
  assert.equal(first.dtMs, 0, 'paused time is never banked')
  let renderedAfter = 0
  for (let i = 1; i <= 60; i += 1) {
    if (gate.step(10 * HZ60 + i * HZ60).render) renderedAfter += 1
  }
  assert.ok(renderedAfter > 20 && renderedAfter < 40, `capped again after resume: ${renderedAfter}`)
})

test('frame gate: first frame after reset has dt 0 (no stale time)', () => {
  const gate = createFrameGate({ fpsCap: 0 })
  gate.reset(5000)
  const first = gate.step(5000)
  assert.deepEqual(first, { render: true, dtMs: 0 })
})

/* ------------------------------------------------------------------ */
/* source guards: the actual regression was in the effect dep arrays   */
/* ------------------------------------------------------------------ */

function hookSource(name) {
  const start = STAGE_SRC.indexOf(`export function ${name}`)
  assert.ok(start >= 0, `${name} is exported`)
  const rest = STAGE_SRC.slice(start + 1)
  const end = rest.indexOf('\nexport function ')
  return end < 0 ? rest : rest.slice(0, end)
}

function effectDepArrays(source) {
  return [...source.matchAll(/\n  }, \[([^\]]*)\]\)/g)].map((match) => match[1].split(',').map((s) => s.trim()))
}

test('useTapInteraction: callbacks are not effect deps (double tap survives re-render)', () => {
  const deps = effectDepArrays(hookSource('useTapInteraction'))
  assert.equal(deps.length, 1, 'one effect')
  assert.deepEqual(deps[0], ['enabled', 'rendererRef'])
  for (const dep of deps.flat()) {
    assert.ok(!['onTap', 'onDoubleTap', 'doubleTapMs'].includes(dep), `unstable dep ${dep}`)
  }
})

test('useHeadStroke: callbacks are not effect deps (stroke survives re-render)', () => {
  const deps = effectDepArrays(hookSource('useHeadStroke'))
  assert.equal(deps.length, 1, 'one effect')
  assert.deepEqual(deps[0], ['enabled', 'rendererRef'])
  for (const dep of deps.flat()) {
    assert.ok(!['onStrokeStart', 'onStrokeMove', 'onStrokeEnd'].includes(dep), `unstable dep ${dep}`)
  }
})

test('hooks read the callbacks through refs', () => {
  for (const name of ['useTapInteraction', 'useHeadStroke']) {
    assert.match(hookSource(name), /cbRef\.current = \{/, `${name} keeps callbacks in a ref`)
  }
  assert.match(hookSource('useHeadStroke'), /cbRef\.current\.onStrokeEnd\?\.\(/)
})

test('desktop pointerdown/hit use the cached mask (no ~370 ms forced re-read)', () => {
  const source = hookSource('useStageTransform')
  // B1-fix (task-11): a forced getAlphaMask(true) costs ~370 ms on software
  // WebGL, which pushed a real double click past TAP_DOUBLE_MS. The desktop
  // branch must never force; the cached mask (<= MASK_POLL_MS old) is enough
  // because the shell's hit thread consumes the page's 4 Hz mask upload.
  assert.equal((source.match(/getMask\?\.\(true\)/g) || []).length, 0,
    'no unconditional forced mask read in the transform hook')
  assert.ok((source.match(/getMask\?\.\(desktop \? false : true\)/g) || []).length >= 2,
    'onPointerDown and hit() both pass `desktop ? false : true`')
  // The steady-state poll is cache-only; the single `refresh(true)` runs at
  // mount, before the renderer exists, so it cannot stall a click.
  assert.match(source, /window\.setInterval\(\(\) => refresh\(false\), MASK_POLL_MS\)/)
})

/* ------------------------------------------------------------------ */
/* Stage contract + debug surface                                      */
/* ------------------------------------------------------------------ */

test('Stage signature: fill/desktop/fpsCap/onWindowDrag with Web defaults', () => {
  const match = CLIENT_SRC.match(/function Stage\(\{([\s\S]*?)\}\) \{/)
  assert.ok(match, 'Stage component exists')
  const signature = match[1].replace(/\s+/g, ' ')
  for (const fragment of ['fill = false', 'desktop = false', 'fpsCap = 0', 'onWindowDrag = null']) {
    assert.ok(signature.includes(fragment), `missing ${fragment}: ${signature}`)
  }
})

test('debug surface keeps renderer() and adds the mask/region desktop contract', () => {
  assert.match(CLIENT_SRC, /renderer: \(\) => rendererRef\.current\?\.snapshot\?\.\(\) \|\| null/)
  assert.match(CLIENT_SRC, /mask: \(force = false\) => rendererRef\.current\?\.getAlphaMask\?\.\(force\) \|\| null/)
  assert.match(CLIENT_SRC, /region: \(x, y\) => rendererRef\.current\?\.getRegionAt\?\.\(x, y\) \|\| null/)
  // The desktop page derives its mask from `__FATFISH_DEBUG__.mask(...)`.
  assert.ok(CLIENT_SRC.includes('window.__FATFISH_DEBUG__ = {'))
})

test('Web persistence key/limits are untouched by the desktop branch', () => {
  assert.equal(STAGE_STORAGE_KEY, 'live2d-fatfish.stage.v1')
  const source = hookSource('useStageTransform')
  assert.ok(source.includes('desktop ? IDENTITY_STAGE : loadStored()'), 'desktop skips localStorage reads')
  assert.ok(source.includes('if (desktop) return\n    window.clearTimeout(saveTimer.current)'), 'desktop skips persistence')
  assert.ok(source.includes('if (!desktop) window.addEventListener(\'wheel\''), 'desktop owns the wheel')
})

test('P1: one clock — model is bound to app.ticker and fpsCap goes through setFPS', () => {
  // The model's autoUpdate defaults to PIXI.Ticker.shared; binding it to
  // `app.ticker` is what makes `maxFPS` throttle update + render together.
  assert.match(RENDERER_SRC, /ticker:\s*app\.ticker/)
  assert.match(RENDERER_SRC, /app\.ticker\.maxFPS\s*=/)
  assert.match(RENDERER_SRC, /app\.ticker\.add\(tickHandler/)
  assert.match(RENDERER_SRC, /setFPS\(fps\)/)

  // The client no longer owns a second renderer clock.
  assert.match(CLIENT_SRC, /rendererRef\.current\?\.setFPS\?\.\(cap\)/)
  assert.equal(/createFrameGate\(\)/.test(CLIENT_SRC), false)
  assert.equal(/renderer\.tickMotion/.test(CLIENT_SRC), false)
  assert.equal(/gate\.step\(now\)/.test(CLIENT_SRC), false)
  assert.equal(/\.ticker\.maxFPS\s*=\s*15/.test(CLIENT_SRC), false)
})
