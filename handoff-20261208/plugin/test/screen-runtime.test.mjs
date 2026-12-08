/**
 * N5 client runtime: caption→cue matching and the initial-position bootstrap.
 * Pure logic only; no DOM / no capture.
 */
import assert from 'node:assert/strict'
import { pickCueForCaption, captionSimilarity } from '../src/screen-runtime.js'

const LINES = ['海面很安静', '她把白米饭端上桌', '窗外的雨一直下', '主人快看那条大鱼', '我们还有很长的路', '我会一直陪着你']
const cues = Array.from({ length: 301 }, (_, i) => ({
  startMs: i * 4000,
  endMs: i * 4000 + 2600,
  text: `第${i}句：${LINES[i % LINES.length]}`,
}))

// First match with an unknown position must search the whole list.
const late = pickCueForCaption(cues, '第122句 窗外的雨一直下', null)
assert.equal(late.cue?.startMs, 122 * 4000)
assert.ok(late.score > 0.9)

// Once the position is known, the 2 s lead gate applies.
const gated = pickCueForCaption(cues, '第122句 窗外的雨一直下', 121 * 4000)
assert.equal(gated.cue, null)
const current = pickCueForCaption(cues, '第122句 窗外的雨一直下', 122 * 4000)
assert.equal(current.cue?.startMs, 122 * 4000)

// Unrelated text matches nothing.
assert.equal(pickCueForCaption(cues, '完全不相干的字幕', 122 * 4000).cue, null)

// Similarity sanity.
assert.ok(captionSimilarity('海面很安静', '海面很安静') > 0.99)
assert.ok(captionSimilarity('海面很安静', '海面很吵') < 0.9)

console.log('screen-runtime tests passed (6 checks)')
