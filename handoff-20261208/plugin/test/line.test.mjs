/**
 * S3 — Line timeline.
 *
 * The owner's split clocks (METHOD §G6/§5.3):
 *   action 9 chars/s  → `spoken`, the number a movement is paced against
 *   display 12 chars/s → `Shown`, the bubble's visible prefix
 *
 * Punctuation is a fixed duration (`，。！？` .12 s, each `…` .25 s), a cue sits
 * at a character position and adds its `wait` to the shared timeline, and tone
 * is read from the span after the cue (`！` / `…` / empty).
 *
 * Run:  cd plugin && node test/line.test.mjs
 * Pure Node: no DOM, no timers.
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import {
  createLine,
  splitLine,
  charSeconds,
  toneOf,
  ACTION_CPS,
  DISPLAY_CPS,
  PUNCT_PAUSE_SECONDS,
  ELLIPSIS_PAUSE_SECONDS,
} from '../src/motion/v3/line.js'

const close = (actual, expected, epsilon = 1e-9) =>
  assert.ok(Math.abs(actual - expected) < epsilon, `${actual} !== ${expected}`)

test('constants: 9 chars/s action, 12 chars/s display, punctuation durations', () => {
  assert.equal(ACTION_CPS, 9)
  assert.equal(DISPLAY_CPS, 12)
  assert.equal(PUNCT_PAUSE_SECONDS, 0.12)
  assert.equal(ELLIPSIS_PAUSE_SECONDS, 0.25)
  close(charSeconds('啊', ACTION_CPS), 1 / 9)
  close(charSeconds('啊', DISPLAY_CPS), 1 / 12)
  assert.equal(charSeconds('，'), 0.12)
  assert.equal(charSeconds('。'), 0.12)
  assert.equal(charSeconds('！'), 0.12)
  assert.equal(charSeconds('？'), 0.12)
  assert.equal(charSeconds('…'), 0.25)
  assert.equal(charSeconds('⋯'), 0.25)
  assert.equal(charSeconds(' '), 0)
})

test('split: 〔〕 becomes a cue step at the character position, Plain drops it', () => {
  const { plain, steps, cues } = splitLine('〔歪头〕你好〔微笑〕世界')
  assert.equal(plain, '你好世界')
  assert.equal(cues, 2)
  assert.deepEqual(steps.filter(step => step.kind === 'cue').map(step => step.end), [0, 2])
  assert.equal(steps.at(-1).end, 4)

  // Unmatched brackets are text, never swallowed.
  assert.equal(splitLine('你好〔歪头').plain, '你好〔歪头')
})

test('clocks: Spoken uses 9 cps while Shown advances at 12 cps', () => {
  const text = '甲乙丙丁戊己庚辛壬癸子丑寅卯辰巳午未申酉' // 20 chars
  const line = createLine(text)
  close(line.Spoken, 20 / 9)
  assert.equal(line.Plain, text)
  line.advance(0.99)
  assert.equal(line.Shown, 12, `shown at 0.99 s: ${line.Shown}`)
  assert.equal(line.Talking, true)
  line.advance(1.01)
  assert.equal(line.Shown, 13)
  line.advance(20 / DISPLAY_CPS + 0.1)
  assert.equal(line.Shown, 20)
  assert.equal(line.Done, true)
})

test('punctuation: ，。！？ add .12 s, each … adds .25 s (…… = .5 s)', () => {
  close(createLine('啊，啊').Spoken, 1 / 9 + 0.12 + 1 / 9)
  close(createLine('啊。').Spoken, 1 / 9 + 0.12)
  close(createLine('啊！').Spoken, 1 / 9 + 0.12)
  close(createLine('啊？').Spoken, 1 / 9 + 0.12)
  close(createLine('啊…').Spoken, 1 / 9 + 0.25)
  close(createLine('啊……').Spoken, 1 / 9 + 0.5)
  close(createLine('……').Spoken, 0.5)

  // Display time follows the same pause table: a character enters the visible
  // prefix when its window starts (DeepFish `Shown = step.End`).
  const line = createLine('啊。')
  line.advance(1 / DISPLAY_CPS - 1e-6)
  assert.equal(line.Shown, 1)
  line.advance(1 / DISPLAY_CPS + 1e-6)
  assert.equal(line.Shown, 2)
})

test('cues: position + spoken window + tone from the span after the cue', () => {
  const calls = []
  const line = createLine('〔歪头〕你好〔微笑〕世界', (cue, info) => {
    calls.push({ cue, ...info })
    return 0
  })
  line.advance(0)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].cue, '歪头')
  assert.equal(calls[0].index, 0)
  close(calls[0].spoken, 2 / 9)
  assert.equal(calls[0].tone, '')

  line.advance(2 / DISPLAY_CPS)
  assert.equal(calls.length, 2, 'second cue fires at its character position')
  assert.equal(calls[1].cue, '微笑')
  assert.equal(calls[1].index, 2)
  close(calls[1].spoken, 2 / 9)

  const excited = []
  createLine('〔歪头〕你好！', (cue, info) => { excited.push(info); return 0 }).advance(0)
  assert.equal(excited[0].tone, '！')
  close(excited[0].spoken, 2 / 9 + 0.12)

  const trailing = []
  createLine('〔嘟嘴〕好……', (cue, info) => { trailing.push(info); return 0 }).advance(0)
  assert.equal(trailing[0].tone, '…')
  close(trailing[0].spoken, 1 / 9 + 0.5)

  // Per-cue tone: the exclamation belongs to the first span only.
  const per = []
  createLine('〔歪头〕你好！〔微笑〕世界', (cue, info) => { per.push({ cue, tone: info.tone }); return 0 }).advance(5)
  assert.deepEqual(per, [{ cue: '歪头', tone: '！' }, { cue: '微笑', tone: '' }])
})

test('toneOf: ！ wins, otherwise only a trailing ellipsis counts', () => {
  assert.equal(toneOf('你好！'), '！')
  assert.equal(toneOf('好的!'), '！')
  assert.equal(toneOf('好……'), '…')
  assert.equal(toneOf('好… '), '…')
  assert.equal(toneOf('……好'), '')
  assert.equal(toneOf('好'), '')
})

test('wait: a cue delays the following text, and Done waits for the last cue', () => {
  const calls = []
  const line = createLine('〔歪头〕你〔微笑〕好', (cue) => {
    calls.push(cue)
    return cue === '歪头' ? 0.5 : 0.2
  })
  line.advance(0.1)
  assert.equal(calls.length, 1)
  assert.equal(line.Shown, 0, 'the first character waits for the .5 s action')

  line.advance(0.51)
  assert.equal(line.Shown, 1)
  assert.equal(line.Talking, true)

  line.advance(2)
  assert.deepEqual(calls, ['歪头', '微笑'])
  assert.equal(line.Shown, 2)
  // The trailing cue's .2 s has to run out even though every char is visible.
  assert.equal(line.Done, true)
  assert.equal(line.Waits, 0.7)
})

test('done: with a trailing cue wait, Done stays false until the wait elapses', () => {
  const line = createLine('你〔歪头〕', () => 0.5)
  line.advance(0.1)
  assert.equal(line.Shown, 1)
  assert.equal(line.Done, false, 'trailing wait owns the end of the line')
  assert.ok(Math.abs(line.Until - (1 / DISPLAY_CPS + 0.5)) < 1e-9)
  line.advance(0.6)
  assert.equal(line.Done, true)
  assert.equal(line.Talking, false)
})

test('empty text and cue-only text are valid and deterministic', () => {
  const empty = createLine('')
  assert.equal(empty.Plain, '')
  assert.equal(empty.Spoken, 0)
  assert.equal(empty.Done, true)
  empty.advance(1)
  assert.equal(empty.Shown, 0)

  const onlyCue = createLine('〔歪头〕', () => 0.3)
  assert.equal(onlyCue.Plain, '')
  onlyCue.advance(0)
  assert.equal(onlyCue.Cue, '歪头')
  assert.equal(onlyCue.Done, false)
  onlyCue.advance(0.4)
  assert.equal(onlyCue.Done, true)
})

test('a throwing act does not break the clock; it is recorded', () => {
  const line = createLine('〔歪头〕你好', () => { throw new Error('boom') })
  assert.doesNotThrow(() => line.advance(0))
  assert.equal(line.Cue, '歪头')
  assert.equal(line.Done, false)
  line.advance(1)
  assert.equal(line.Shown, 2)
  assert.equal(line.Done, true)
  assert.equal(line.snapshot().errors.length, 1)
  assert.match(line.snapshot().errors[0].message, /boom/)
})

test('options: actionCps / displayCps override both clocks independently', () => {
  const line = createLine('甲'.repeat(18), null, { actionCps: 6, displayCps: 18 })
  close(line.Spoken, 3)
  line.advance(0.5)
  assert.equal(line.Shown, 9)
  assert.equal(line.snapshot().actionCps, 6)
  line.advance(100)
  assert.equal(line.Done, true)
})

test('advance is monotonic and never replays a cue', () => {
  let fired = 0
  const line = createLine('〔歪头〕你', () => { fired += 1; return 0 })
  line.advance(1)
  assert.equal(fired, 1)
  line.advance(0.5) // an older timestamp must not rewind
  assert.equal(fired, 1)
  assert.equal(line.Shown, 1)
  assert.equal(line.Done, true)
})

test('snapshot mirrors Plain/Spoken/Shown/Done/Until/Talking', () => {
  const line = createLine('你好〔歪头〕世界', () => 0)
  line.advance(0.05)
  const snap = line.snapshot()
  assert.equal(snap.plain, '你好世界')
  assert.equal(snap.shown, line.Shown)
  close(snap.spoken, 4 / 9)
  assert.equal(snap.done, line.Done)
  assert.equal(snap.until, line.Until)
  assert.equal(snap.talking, line.Talking)
  assert.equal(line.Cues, 1)
})
