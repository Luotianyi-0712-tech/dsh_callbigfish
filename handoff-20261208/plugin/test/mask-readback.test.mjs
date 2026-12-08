/**
 * Regression guard for the 2026-12-01 "fish can't be clicked" incident.
 *
 * `getAlphaMask()` reads the WebGL canvas back with `drawImage`/`getImageData`.
 * A WebGL drawing buffer is not preserved after compositing, so the readback
 * MUST be preceded by an unconditional `app.render()` in the same task. A
 * conditional render (the P0 `lastRenderAt` optimization) read a cleared
 * buffer, produced an all-transparent mask, and the shell made the whole
 * window click-through.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const src = readFileSync(new URL('../src/renderer.js', import.meta.url), 'utf8')
const start = src.indexOf('getAlphaMask(force = false)')
const end = src.indexOf('getRegionAt(', start)
const body = src.slice(start, end)

test('getAlphaMask always renders before reading the canvas', () => {
  assert.ok(start >= 0 && end > start, 'getAlphaMask body not found')
  assert.ok(body.includes('app.render()'), 'mask readback must call app.render()')
  assert.ok(!/lastRenderAt/.test(body), 'must not skip render based on lastRenderAt')
  assert.ok(!/if\s*\([^)]*\)\s*app\.render\(\)/.test(body), 'app.render() must be unconditional')
})

test('mask readback renders before drawImage', () => {
  const renderAt = body.indexOf('app.render()')
  const drawAt = body.indexOf('drawImage(')
  assert.ok(renderAt >= 0 && drawAt > renderAt, 'render must precede drawImage')
})
