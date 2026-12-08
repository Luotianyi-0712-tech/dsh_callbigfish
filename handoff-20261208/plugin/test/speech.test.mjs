import assert from 'node:assert/strict'
import {
  PLAN_VERSION,
  MAX_BEATS,
  MAX_SEGMENT_CHARS,
  MIN_CUE_GAP_MS,
  DEFAULT_CPS,
  minCueChars,
  segmentText,
  detectEmotion,
  detectMotion,
  detectLook,
  detectOutfit,
  planFromRules,
  normalizePlan,
  planSummary,
} from '../shared/plan.js'
import { SpeechPlayer, buildTimeline, revealedAt, pauseForChar, speakingEnvelope, SPEAKING_MIN, SPEAKING_MAX } from '../src/speech.js'
import { reduceLiveText, foldLiveEntries, liveTextSource, emptyLiveText } from '../src/live-text.js'
import {
  isNearBottom,
  maxScrollTop,
  followAfterUserScroll,
  followAfterContent,
  followLocked,
  FOLLOW_TIMEOUT_MS,
  LINE_HEIGHT,
  MAX_LINES,
} from '../src/bubble.js'
import { EMOTIONS, MOTIONS, LOOKS, OUTFITS } from '../contract.js'

let checks = 0
const ok = (label) => { checks += 1; void label }

/* ---------------------------------------------------------------- */
/* 1. segmentation                                                   */
/* ---------------------------------------------------------------- */

const long = '大肥鱼今天很早就醒了，因为主人说今天要看电影。她趴在屏幕边上，尾巴一摇一摇的，等着主人按下播放键。可是主人一直没来，她只好先给自己盛了一碗白米饭，边吃边等。'
const chunks = segmentText(long)
assert.ok(chunks.length > 1, 'long text splits')
assert.equal(chunks[0].startChar, 0)
assert.equal(chunks[chunks.length - 1].endChar, long.length)
for (let i = 0; i < chunks.length; i++) {
  assert.ok(chunks[i].endChar - chunks[i].startChar <= MAX_SEGMENT_CHARS, 'chunk <= 40')
  assert.equal(chunks[i].text, long.slice(chunks[i].startChar, chunks[i].endChar), 'chunk text matches slice')
  if (i) assert.equal(chunks[i].startChar, chunks[i - 1].endChar, 'chunks are contiguous')
}
assert.deepEqual(segmentText(''), [])
ok('segmentation')

/* ---------------------------------------------------------------- */
/* 2. rule director: the acceptance sentence                         */
/* ---------------------------------------------------------------- */

const greeting = planFromRules('早安小鱼')
assert.equal(greeting.version, PLAN_VERSION)
assert.equal(greeting.segments.length, 1)
assert.equal(greeting.segments[0].startChar, 0)
assert.equal(greeting.segments[0].endChar, '早安小鱼'.length)
assert.equal(greeting.segments[0].emotion, 'happy', '早安 -> happy')
assert.equal(greeting.segments[0].motion, 'hand_raise', '早安 -> hand_raise')
assert.ok(greeting.segments[0].intensity > 0.5)
ok('greeting plan')

/* ---------------------------------------------------------------- */
/* 3. long reply: 3..6 beats, every invariant                         */
/* ---------------------------------------------------------------- */

const longText = Array.from({ length: 14 }, (_, i) =>
  `${'嗯'.repeat(3)}第${i + 1}段：主人你看这个画面，我觉得它有点不对劲，怎么会有人在雨里站着不动呢。`).join('')
assert.ok(longText.length >= 500, `fixture is ${longText.length} chars`)
const plan = planFromRules(longText)
assert.ok(plan, 'long text yields a plan')
const segs = plan.segments
assert.ok(segs.length >= 3 && segs.length <= MAX_BEATS, `beats 3..6, got ${segs.length}`)
assert.equal(segs[0].startChar, 0)
assert.equal(segs[segs.length - 1].endChar, longText.length)
const minGap = minCueChars(MIN_CUE_GAP_MS, DEFAULT_CPS)
assert.equal(minGap, 27, '1500ms at 18cps = 27 chars')
for (const segment of segs) {
  assert.ok(segment.endChar > segment.startChar)
  assert.ok(segment.endChar - segment.startChar <= MAX_SEGMENT_CHARS, 'beat window <= 40')
  assert.ok(EMOTIONS.includes(segment.emotion))
  assert.ok(MOTIONS.includes(segment.motion))
  assert.ok(LOOKS.includes(segment.look))
  assert.ok(OUTFITS.includes(segment.outfit))
  assert.ok(segment.intensity >= 0 && segment.intensity <= 1)
  assert.ok(segment.pauseAfterMs >= 0)
}
for (let i = 1; i < segs.length - 1; i++) {
  assert.ok(segs[i].startChar - segs[i - 1].startChar >= minGap, `beat ${i} gap >= ${minGap}`)
}
for (let i = 1; i < segs.length; i++) assert.ok(segs[i].startChar >= segs[i - 1].endChar, 'no overlap')
ok('long plan invariants')

/* ---------------------------------------------------------------- */
/* 4. rule coverage: 10 emotions / 5 motions / 4 looks / 7 outfits    */
/* ---------------------------------------------------------------- */

const emotionSamples = {
  neutral: '嗯，好。',
  happy: '今天很开心，谢谢你',
  excited: '太棒了，快看这个！',
  shy: '别夸我，才不是高兴呢',
  sad: '我好累，有点想哭',
  angry: '烦死了，太过分了',
  smug: '哼，本鱼早就说过了',
  confused: '为什么会这样，我不懂',
  surprised: '居然真的成了，不会吧',
  love: '最喜欢主人了，抱抱',
}
for (const [expected, sample] of Object.entries(emotionSamples)) {
  // "neutral" is the absence of a rule hit, by design.
  assert.equal(detectEmotion(sample) || 'neutral', expected, `emotion rule: ${expected}`)
}
assert.equal(new Set(Object.values(emotionSamples)).size, 10)
ok('emotion lexicon covers 10')

const motionSamples = {
  hand_raise: '早安主人',
  point_on: '你看那个屏幕上的字',
  grass_on: '躺一下，晒晒太阳',
  tracking_lost: '人呢，我找不到你了',
}
for (const [expected, sample] of Object.entries(motionSamples)) {
  assert.equal(detectMotion(sample)?.motion, expected, `motion rule: ${expected}`)
}
assert.equal(detectMotion('普通的一句话'), null, 'no motion rule hit -> null')
ok('motion lexicon covers 4 of 5')

const lookSamples = { screen: '你看这个画面', down: null, away: null, user: null }
assert.equal(detectLook(lookSamples.screen, 'neutral'), 'screen')
assert.equal(detectLook('我好难过', 'sad'), 'down')
assert.equal(detectLook('才不是呢', 'shy'), 'away')
assert.equal(detectLook('主人早', 'happy'), 'user')
ok('look rules cover 4')

const outfitSamples = { P1: '换回默认的', P2: '穿短裙出门', P3: '居家睡衣', P4: '变胖了，鲸脂', P5: '舞台演出', P6: '全副武装战斗' }
for (const [expected, sample] of Object.entries(outfitSamples)) {
  assert.equal(detectOutfit(sample), expected, `outfit rule: ${expected}`)
}
ok('outfit rules cover 6 + keep')

// The exporter list must be non-empty for every contract enum (no dead labels).
assert.equal(EMOTIONS.length, 10)
assert.equal(MOTIONS.length, 5)
assert.equal(LOOKS.length, 4)
assert.equal(OUTFITS.length, 7)
ok('contract enums')

/* ---------------------------------------------------------------- */
/* 5. anti-repeat: never three identical emotions in a row            */
/* ---------------------------------------------------------------- */

const monotone = planFromRules('太好了'.repeat(60))
assert.ok(monotone.segments.length >= 4, 'monotone text still gets several beats')
for (let i = 2; i < monotone.segments.length; i++) {
  const trio = [monotone.segments[i - 2], monotone.segments[i - 1], monotone.segments[i]]
  assert.ok(!(trio[0].emotion === trio[1].emotion && trio[1].emotion === trio[2].emotion), 'no 3 identical in a row')
}
ok('anti-repeat')

/* ---------------------------------------------------------------- */
/* 6. normalizePlan: rejects garbage, repairs what is repairable      */
/* ---------------------------------------------------------------- */

const text = '早安小鱼，今天也要开心。'
const good = planFromRules(text)
assert.ok(normalizePlan(good, text))
assert.ok(normalizePlan(JSON.stringify(good), text), 'accepts JSON string')
assert.ok(normalizePlan('```json\n' + JSON.stringify(good) + '\n```', text), 'accepts fenced JSON')
assert.equal(normalizePlan(null, text), null)
assert.equal(normalizePlan('not json', text), null)
assert.equal(normalizePlan({ ...good, version: 2 }, text), null, 'wrong version')
assert.equal(normalizePlan({ ...good, text: '别的文本' }, text), null, 'text mismatch')

const badEmotion = { version: 1, text, segments: [{ ...good.segments[0], emotion: 'hacker' }] }
assert.equal(normalizePlan(badEmotion, text), null, 'bad emotion')

const badMotion = { version: 1, text, segments: [{ ...good.segments[0], motion: 'dance' }] }
assert.equal(normalizePlan(badMotion, text), null, 'bad motion')

const tooLong = { version: 1, text, segments: [{ ...good.segments[0], startChar: 0, endChar: text.length + 1 }] }
assert.equal(normalizePlan(tooLong, text), null, 'out of bounds')

const fortyOne = '甲'.repeat(41)
const tooWide = { version: 1, text: fortyOne, segments: [{ ...good.segments[0], startChar: 0, endChar: 41 }] }
assert.equal(normalizePlan(tooWide, fortyOne), null, 'segment wider than 40')

const uncovered = { version: 1, text, segments: [{ ...good.segments[0], startChar: 1 }] }
assert.equal(normalizePlan(uncovered, text), null, 'must start at 0')

const shortTail = { version: 1, text, segments: [{ ...good.segments[0], startChar: 0, endChar: 5 }] }
assert.equal(normalizePlan(shortTail, text), null, 'must cover the end')

const overlap = {
  version: 1,
  text: '甲'.repeat(60),
  segments: [
    { startChar: 0, endChar: 30, emotion: 'happy', intensity: 0.7, motion: 'none', look: 'user', outfit: 'keep', pauseAfterMs: 100 },
    { startChar: 20, endChar: 60, emotion: 'happy', intensity: 0.7, motion: 'none', look: 'user', outfit: 'keep', pauseAfterMs: 0 },
  ],
}
assert.equal(normalizePlan(overlap, overlap.text), null, 'overlapping windows rejected')

const tooMany = {
  version: 1,
  text: '甲'.repeat(300),
  segments: Array.from({ length: 9 }, (_, i) => ({
    startChar: Math.min(260, i * 30), endChar: i === 8 ? 300 : Math.min(300, i * 30 + 40),
    emotion: 'happy', intensity: 0.7, motion: 'none', look: 'user', outfit: 'keep', pauseAfterMs: 0,
  })),
}
assert.doesNotThrow(() => normalizePlan(tooMany, '甲'.repeat(300)), 'never throws on an oversized plan')
const repaired = normalizePlan(tooMany, '甲'.repeat(300))
if (repaired) assert.ok(repaired.segments.length <= MAX_BEATS, 'repair trims to 6')
ok('normalizePlan')

/* ---------------------------------------------------------------- */
/* 7. SpeechPlayer: pseudo clock                                     */
/* ---------------------------------------------------------------- */

const plain = 'abcdefghijklmnopqrstuvwxyz' // 26 chars, no punctuation
const plainTimeline = buildTimeline(plain, 18)
assert.equal(revealedAt(plainTimeline.appearAt, 0), 0)
assert.equal(revealedAt(plainTimeline.appearAt, 1000), 18, '18cps -> 18 chars in 1s')
assert.equal(revealedAt(plainTimeline.appearAt, 500), 9)

const punctuation = buildTimeline('啊啊。啊啊啊啊啊啊啊啊啊啊啊啊', 18)
assert.ok(punctuation.totalMs > plainTimeline.totalMs * 0.3, 'punctuation adds time')
assert.equal(pauseForChar('。'), 240)
assert.equal(pauseForChar('啊'), 0)

const updates = []
const cues = []
let doneCount = 0
const player = new SpeechPlayer({
  text: plain,
  plan: planFromRules(plain),
  onUpdate: snapshot => updates.push(snapshot.charIndex),
  onCue: cue => cues.push(cue),
  onDone: () => { doneCount += 1 },
})
assert.equal(player.snapshot.charIndex, 0)
assert.equal(player.snapshot.done, false)
player.start()
player.tick(1000)
assert.equal(player.snapshot.charIndex, 12, 'player advances at 12cps (display clock)')
assert.ok(updates.length > 0, 'onUpdate fires')
assert.equal(player.snapshot.done, false)
player.tick(1200) // 26 chars at 12 cps = 2167 ms
assert.equal(player.snapshot.charIndex, 26)
assert.equal(player.snapshot.done, true, 'done at end of text')
assert.equal(doneCount, 1, 'onDone exactly once')
player.tick(500)
assert.equal(doneCount, 1, 'onDone not repeated')
ok('pseudo clock')

/* ---------------------------------------------------------------- */
/* 8. cue fires on startChar, and never closer than 1500ms            */
/* ---------------------------------------------------------------- */

const timing = []
const cuePlayer = new SpeechPlayer({
  text: plain,
  plan: planFromRules(plain),
  onCue: cue => timing.push({ startChar: cue.startChar, at: cuePlayer.elapsedMs }),
})
cuePlayer.start()
for (let i = 0; i < 200; i++) cuePlayer.tick(10)
assert.ok(timing.length >= 1, 'at least one cue fired')
assert.equal(timing[0].startChar, 0, 'first cue starts at 0')
for (let i = 1; i < timing.length; i++) {
  assert.ok(timing[i].at - timing[i - 1].at >= MIN_CUE_GAP_MS, `cue gap >= ${MIN_CUE_GAP_MS}ms (got ${timing[i].at - timing[i - 1].at})`)
}
ok('cue timing')

// Two windows 5 chars apart: normalize keeps the tail anchor, the player must
// defer the second cue instead of firing it 278ms after the first.
const tightText = 'abcdefghijklmnopqrstuvwxyz'
const tight = {
  version: 1,
  text: tightText,
  segments: [
    { startChar: 0, endChar: 5, emotion: 'happy', intensity: 0.7, motion: 'hand_raise', look: 'user', outfit: 'keep', pauseAfterMs: 100 },
    { startChar: 5, endChar: 26, emotion: 'smug', intensity: 0.7, motion: 'none', look: 'user', outfit: 'keep', pauseAfterMs: 0 },
  ],
}
const tightPlan = normalizePlan(tight, tightText)
assert.ok(tightPlan, 'tight plan survives normalization')
assert.equal(tightPlan.segments.length, 2)
const tightTimes = []
const tightPlayer = new SpeechPlayer({
  text: tightText,
  plan: tightPlan,
  onCue: cue => tightTimes.push({ startChar: cue.startChar, at: tightPlayer.elapsedMs }),
})
tightPlayer.start()
for (let i = 0; i < 200; i++) tightPlayer.tick(10)
assert.equal(tightTimes.length, 2, 'both cues eventually fire')
assert.ok(tightTimes[1].at - tightTimes[0].at >= MIN_CUE_GAP_MS, 'deferred, not dropped')
assert.ok(tightTimes[1].startChar >= 5)
ok('min cue gap defers')

/* ---------------------------------------------------------------- */
/* 9. skip / cancel / setPlan                                        */
/* ---------------------------------------------------------------- */

const skipCues = []
const skipped = []
const skipPlayer = new SpeechPlayer({
  text: longText,
  plan: planFromRules(longText),
  onCue: cue => skipCues.push(cue),
  onUpdate: snapshot => skipped.push(snapshot.charIndex),
})
skipPlayer.start()
skipPlayer.tick(100)
const before = skipPlayer.snapshot.charIndex
assert.ok(before > 0 && before < longText.length)
const skippedSnapshot = skipPlayer.skip()
assert.equal(skippedSnapshot.visibleText, longText, 'skip shows the whole reply at once')
assert.equal(skippedSnapshot.charIndex, longText.length)
skipPlayer.tick(0)
skipPlayer.tick(400)
assert.equal(skipPlayer.snapshot.done, true, 'skip finishes after flushing remaining cues')
assert.ok(skipCues.length >= 2, 'remaining cues still ran')
assert.equal(new Set(skipCues.map(c => c.startChar)).size, skipCues.length, 'skip never replays a beat')
ok('skip')

const cancelCues = []
let cancelDone = 0
const cancelPlayer = new SpeechPlayer({
  text: longText,
  plan: planFromRules(longText),
  onCue: cue => cancelCues.push(cue),
  onDone: () => { cancelDone += 1 },
})
cancelPlayer.start()
cancelPlayer.tick(200)
const cueCountAtCancel = cancelCues.length
cancelPlayer.cancel()
const afterCancel = cancelPlayer.snapshot.charIndex
assert.equal(cancelPlayer.snapshot.cancelled, true)
cancelPlayer.tick(5000)
assert.equal(cancelPlayer.snapshot.charIndex, afterCancel, 'cancel stops the clock')
assert.equal(cancelCues.length, cueCountAtCancel, 'cancel stops cues')
assert.equal(cancelDone, 0, 'cancel does not call onDone')
ok('cancel')

const swapCues = []
const swapPlayer = new SpeechPlayer({
  text: longText,
  plan: planFromRules(longText),
  onCue: cue => swapCues.push(cue),
})
swapPlayer.start()
swapPlayer.tick(1200)
const firedBefore = swapCues.length
const altPlan = {
  version: 1,
  text: longText,
  segments: [
    { startChar: 0, endChar: 20, emotion: 'sad', intensity: 0.6, motion: 'none', look: 'down', outfit: 'keep', pauseAfterMs: 100 },
    { startChar: longText.length - 30, endChar: longText.length, emotion: 'happy', intensity: 0.8, motion: 'none', look: 'user', outfit: 'keep', pauseAfterMs: 0 },
  ],
}
assert.equal(swapPlayer.setPlan(altPlan), true, 'valid plan accepted')
assert.equal(swapPlayer.setPlan({ nope: true }), false, 'invalid plan rejected')
assert.ok(swapPlayer.snapshot.segmentIndex >= 0, 'segment index tracks the swap')
swapPlayer.tick(60000) // 12 cps + punctuation needs longer than 18 cps
assert.ok(swapCues.length >= firedBefore + 1, 'new plan cues fire after the swap')
ok('setPlan')

/* ---------------------------------------------------------------- */
/* 10. updateText: live growth must not replay or rewind            */
/* ---------------------------------------------------------------- */

const growCues = []
const growPlayer = new SpeechPlayer({
  text: '早安',
  plan: planFromRules('早安'),
  onCue: cue => growCues.push(cue.startChar),
})
growPlayer.start()
growPlayer.tick(500)
const grownBefore = growPlayer.snapshot
assert.equal(grownBefore.charIndex, 2, 'two chars revealed')
assert.equal(grownBefore.done, true, 'short reply finished')

const cuesBeforeGrowth = growCues.length
const grown = growPlayer.updateText('早安，主人。', planFromRules('早安，主人。'))
assert.equal(grown.charIndex, grownBefore.charIndex, 'charIndex never rewinds on growth')
assert.equal(grown.visibleText, '早安', 'already-spoken text stays put')
assert.equal(grown.done, false, 'growth after done resumes revealing')
assert.equal(growCues.length, cuesBeforeGrowth, 'growth does not re-fire a cue')
assert.equal(grown.cue?.startChar ?? null, 0, 'last performed cue is preserved')

growPlayer.tick(2000)
assert.equal(growPlayer.snapshot.charIndex, '早安，主人。'.length)
assert.equal(growPlayer.snapshot.done, true)
assert.equal(new Set(growCues).size, growCues.length, 'no cue startChar fired twice')

// A long reply streamed in five chunks: the position only moves forward and
// every cue fires at most once, even though each growth rebuilds the plan.
const full = longText.slice(0, 240)
const streamCues = []
const streamPlayer = new SpeechPlayer({ text: '', plan: null, onCue: cue => streamCues.push(cue.startChar) })
streamPlayer.start()
const positions = []
for (let cut = 48; cut <= full.length; cut += 48) {
  streamPlayer.updateText(full.slice(0, cut))
  streamPlayer.tick(600)
  positions.push(streamPlayer.snapshot.charIndex)
}
for (let i = 1; i < positions.length; i++) assert.ok(positions[i] >= positions[i - 1], 'monotonic reveal across growth')
assert.equal(new Set(streamCues).size, streamCues.length, 'streamed cues are unique')

// A player created before any text arrives must not report "done" on the
// first empty tick; the stream is simply not started yet.
let idleDone = 0
const idlePlayer = new SpeechPlayer({ text: '', plan: null, onDone: () => { idleDone += 1 } })
idlePlayer.start()
idlePlayer.tick(16)
assert.equal(idlePlayer.snapshot.done, false, 'empty text is not a finished reply')
assert.equal(idleDone, 0)
idlePlayer.updateText('早安')
idlePlayer.tick(200)
assert.equal(idlePlayer.snapshot.visibleText, '早安')
assert.equal(idlePlayer.snapshot.done, true, 'finishes once the streamed text is complete')

// Non-prefix text (settle rewrite / new reply) is a full reset, not a merge.
const resetPlayer = new SpeechPlayer({ text: '早安，主人。', plan: planFromRules('早安，主人。') })
resetPlayer.start()
resetPlayer.tick(800)
const resetTo = resetPlayer.updateText('晚安。', planFromRules('晚安。'))
assert.equal(resetTo.charIndex, 0, 'non-prefix update resets the reveal')
assert.equal(resetTo.visibleText, '')
assert.ok(resetTo.done === false)
resetPlayer.tick(1000)
assert.equal(resetPlayer.snapshot.visibleText, '晚安。')

/* ---------------------------------------------------------------- */
/* 11. live-text reduction                                           */
/* ---------------------------------------------------------------- */

const delta = (text, turn = 't1') => ({ event: { type: 'assistant/live-chunk', data: { chunk: { type: 'text-delta', text }, turn, step: 's1' } } })
const reasoning = { event: { type: 'assistant/live-chunk', data: { chunk: { type: 'reasoning-delta', text: '想啊想' }, turn: 't1', step: 's1' } } }
const toolDelta = { event: { type: 'assistant/live-chunk', data: { chunk: { type: 'tool-input-delta', text: '{"x":1}' }, turn: 't1', step: 's1' } } }

let state = emptyLiveText()
state = reduceLiveText(state, { event: { type: 'turn/start', data: { turn: 't1' } } })
assert.equal(state.text, '')
assert.equal(state.turn, 't1')
state = reduceLiveText(state, delta('早安'))
state = reduceLiveText(state, delta('小鱼'))
assert.equal(state.text, '早安小鱼')
assert.equal(state.done, false)
const same = reduceLiveText(state, reasoning)
assert.equal(same, state, 'reasoning delta is a no-op (same reference)')
assert.equal(reduceLiveText(state, toolDelta), state, 'tool delta is a no-op')
const settled = reduceLiveText(state, {
  event: { type: 'assistant/message', data: { turn: 't1', message: { content: [{ type: 'text', text: '早安，小鱼。' }] } } },
})
assert.equal(settled.text, '早安，小鱼。', 'durable message replaces streamed text')
assert.equal(settled.done, true)
state = reduceLiveText(settled, { event: { type: 'turn/start', data: { turn: 't2' } } })
assert.equal(state.text, '', 'new turn resets')
assert.equal(state.done, false)
assert.ok(state.seq > settled.seq - 10, 'seq moves forward')

const folded = foldLiveEntries([
  { event: { type: 'turn/start', data: { turn: 't9' } } },
  delta('第一句。', 't9'),
  delta('第二句。', 't9'),
])
assert.equal(folded.text, '第一句。第二句。')
assert.equal(folded.turn, 't9')
assert.equal(foldLiveEntries([]).text, '')
assert.equal(foldLiveEntries(null).supported, true)

/* ---------------------------------------------------------------- */
/* 12. live-text feature detection must never throw                  */
/* ---------------------------------------------------------------- */

assert.equal(liveTextSource(undefined, 's1'), null)
assert.equal(liveTextSource({}, 's1'), null)
assert.equal(liveTextSource({ binding: () => ({}) }, 's1'), null, 'no eventSource -> null')
assert.equal(liveTextSource({ binding: () => { throw new Error('boom') } }, 's1'), null, 'throwing binding -> null')
const fake = {
  binding: () => ({
    eventSource: {
      getSnapshot: () => ({ entries: [{ event: { type: 'turn/start', data: { turn: 't1' } } }, delta('嗨')] }),
      subscribe: () => () => {},
    },
  }),
}
const handle = liveTextSource(fake, 's1')
assert.ok(handle, 'feature-detected source')
assert.equal(handle.read().text, '嗨')
assert.equal(typeof handle.subscribe(() => {}), 'function', 'unsubscribe is a function')
ok('live-text feature detection')

/* ---------------------------------------------------------------- */
/* 13. bubble scroll-follow state machine (pure)                     */
/* ---------------------------------------------------------------- */

const geometry = { scrollTop: 0, scrollHeight: 600, clientHeight: LINE_HEIGHT * MAX_LINES }
assert.equal(MAX_LINES, 6, 'the bubble shows six lines before scrolling')
assert.equal(maxScrollTop(geometry), 600 - 120)
assert.equal(isNearBottom({ ...geometry, scrollTop: 480 }), true, 'bottom counts as bottom')
assert.equal(isNearBottom({ ...geometry, scrollTop: 477 }), false, '3 px above is not bottom')
assert.equal(isNearBottom({ scrollTop: 0, scrollHeight: 60, clientHeight: 120 }), true, 'short text never scrolls')

// A manual wheel-up: follow off, 2 s lock armed.
const scrolledUp = followAfterUserScroll({ follow: true, manualUntil: 0 }, { ...geometry, scrollTop: 200 }, 1000)
assert.equal(scrolledUp.follow, false)
assert.equal(scrolledUp.manualUntil, 1000 + FOLLOW_TIMEOUT_MS)
assert.equal(followLocked(scrolledUp, 1500), true, 'locked right after the scroll')
assert.equal(followLocked(scrolledUp, 1000 + FOLLOW_TIMEOUT_MS + 1), false, 'lock expires after 2 s')

// New text within the lock (and after it) must not steal the reader's place.
const heldDuringLock = followAfterContent(scrolledUp, { ...geometry, scrollHeight: 700, scrollTop: 200 }, 1500)
assert.equal(heldDuringLock.follow, false)
assert.equal(heldDuringLock.top, 200, 'position kept while the reader is up')
const heldAfterLock = followAfterContent(scrolledUp, { ...geometry, scrollHeight: 800, scrollTop: 200 }, 4000)
assert.equal(heldAfterLock.follow, false, 'follow stays off until the reader comes back')
assert.equal(heldAfterLock.top, 200)

// Scrolling back to the bottom re-arms follow; the next content change tracks
// the newest line.
const backAtBottom = followAfterUserScroll(scrolledUp, { ...geometry, scrollTop: 480 }, 5000)
assert.equal(backAtBottom.follow, true)
assert.equal(followLocked(backAtBottom, 5000), false)
const tracked = followAfterContent(backAtBottom, { ...geometry, scrollHeight: 800, scrollTop: 480 }, 5100)
assert.equal(tracked.follow, true)
assert.equal(tracked.top, 680, 'follows the newest line')
assert.equal(tracked.atBottom, true)

// A new reply jumps to the top and re-arms follow, even if we were reading.
const newReply = followAfterContent(scrolledUp, { ...geometry, scrollTop: 200 }, 5200, { reset: true })
assert.equal(newReply.follow, true)
assert.equal(newReply.top, 0, 'new reply / session switch starts at the top')

// The reader's saved position is clamped when the text shrinks under it.
const clampPlayer = new SpeechPlayer({ text: 'abc' })
const shrunk = followAfterContent(scrolledUp, { scrollTop: 900, scrollHeight: 300, clientHeight: 120 }, 1500)
assert.equal(shrunk.top, 180, 'clamped to the new maximum scroll')
assert.equal(clampPlayer.snapshot.speakingLevel, 0)
ok('bubble scroll-follow')

/* ---------------------------------------------------------------- */
/* 14. speaking envelope (mouth)                                     */
/* ---------------------------------------------------------------- */

// A sentence with no terminal punctuation: while characters are being spoken
// the level must stay inside 0.2..0.9 and must actually oscillate.
const mouthText = '主人今天特别乖白米饭都吃完了尾巴给你摇三下'
const mouthPlayer = new SpeechPlayer({ text: mouthText, plan: planFromRules(mouthText) })
assert.equal(mouthPlayer.snapshot.speakingLevel, 0, 'silent before start')
mouthPlayer.start()
assert.equal(mouthPlayer.snapshot.speakingLevel, 0, 'still silent at char 0')
const mouthLevels = []
for (let i = 0; i < 60; i++) {
  mouthPlayer.tick(16)
  if (!mouthPlayer.snapshot.done && mouthPlayer.snapshot.charIndex > 0) mouthLevels.push(mouthPlayer.snapshot.speakingLevel)
}
assert.ok(mouthLevels.length >= 30, 'enough speaking frames')
for (const level of mouthLevels) {
  assert.ok(level >= SPEAKING_MIN - 1e-9 && level <= SPEAKING_MAX + 1e-9, `level ${level} inside 0.2..0.9`)
}
assert.ok(new Set(mouthLevels.map(level => level.toFixed(3))).size >= 5, 'the mouth oscillates')
assert.ok(Math.max(...mouthLevels) - Math.min(...mouthLevels) > 0.3, 'visible open/close range')
mouthPlayer.tick(20000)
assert.equal(mouthPlayer.snapshot.done, true)
assert.equal(mouthPlayer.snapshot.speakingLevel, 0, 'closed once the reply is done')

// Sentence end: the mouth closes to exactly 0 before the player is "done".
// The `。` must not be the very last character, or the turn would already be
// done at the instant it is revealed (done is always silent as well).
const closeText = '啊啊啊。主人你好'
const closePlayer = new SpeechPlayer({ text: closeText, plan: planFromRules(closeText) })
closePlayer.start()
closePlayer.tick(600) // 12 cps: `。` starts at 573 ms
assert.equal(closePlayer.snapshot.charIndex, 4, 'the `。` is the newest revealed char')
assert.equal(closePlayer.snapshot.done, false, 'more text is still coming')
assert.ok(closePlayer.snapshot.speakingLevel > 0, 'mouth is still finishing the syllable')
closePlayer.tick(20)
assert.equal(closePlayer.snapshot.charIndex, 4)
assert.equal(closePlayer.snapshot.speakingLevel, 0, 'sentence end closes the mouth')
const closeTimeline = buildTimeline(closeText)
assert.equal(speakingEnvelope({
  text: closeText, appearAt: closeTimeline.appearAt, charIndex: 4,
  elapsedMs: 620, started: true,
}), 0)
assert.ok(speakingEnvelope({
  text: closeText, appearAt: closeTimeline.appearAt, charIndex: 4,
  elapsedMs: 600, started: true,
}) > 0, 'the closure is a decay, not an instant cut')

// Audio RMS override: 0..1, clamped, released with null/undefined.
const overridePlayer = new SpeechPlayer({ text: mouthText, plan: planFromRules(mouthText) })
overridePlayer.start()
overridePlayer.tick(200)
assert.equal(overridePlayer.setLevel(0.75).speakingLevel, 0.75, 'setLevel wins over the envelope')
overridePlayer.tick(16)
assert.equal(overridePlayer.snapshot.speakingLevel, 0.75, 'override survives ticks')
assert.equal(overridePlayer.setLevel(2).speakingLevel, 1, 'clamped high')
assert.equal(overridePlayer.setLevel(-1).speakingLevel, 0, 'clamped low')
overridePlayer.setLevel('nope')
assert.equal(overridePlayer.snapshot.speakingLevel, 0, 'invalid level ignored')
overridePlayer.setLevel(null)
overridePlayer.tick(16)
assert.ok(overridePlayer.snapshot.speakingLevel >= SPEAKING_MIN - 1e-9, 'released back to the envelope')

// A stale RMS value must not freeze the mouth open: 300 ms without a refresh
// falls back to the computed envelope (and to 0 once the reply is done).
const stalePlayer = new SpeechPlayer({ text: mouthText, plan: planFromRules(mouthText) })
stalePlayer.start()
stalePlayer.tick(200)
stalePlayer.setLevel(0.8)
stalePlayer.tick(16)
assert.equal(stalePlayer.snapshot.speakingLevel, 0.8, 'fresh RMS wins')
stalePlayer.tick(400)
assert.notEqual(stalePlayer.snapshot.speakingLevel, 0.8, 'stale RMS released after the hold window')
assert.ok(stalePlayer.snapshot.speakingLevel >= SPEAKING_MIN - 1e-9)
stalePlayer.tick(30000)
assert.equal(stalePlayer.snapshot.done, true)
assert.equal(stalePlayer.snapshot.speakingLevel, 0, 'done closes the mouth even after an RMS override')
overridePlayer.cancel()
assert.equal(overridePlayer.snapshot.speakingLevel, 0, 'cancel closes the mouth')
ok('speaking envelope')

/* ---------------------------------------------------------------- */
/* 15. audio clock + barge-in interrupt                              */
/* ---------------------------------------------------------------- */

const audioText = 'abcdefghijklmnopqrstuvwxyz'
const audioPlayer = new SpeechPlayer({ text: audioText, plan: planFromRules(audioText) })
let playhead = 0
audioPlayer.setAudioClock({ now: () => playhead, durationMs: 2000 })
assert.equal(audioPlayer.snapshot.audioDurationMs, 2000)
audioPlayer.start()
audioPlayer.tick(16)
assert.equal(audioPlayer.snapshot.charIndex, 0, 'playhead 0 -> nothing revealed')

playhead = 500
audioPlayer.tick(16)
const quarter = audioPlayer.snapshot.charIndex / audioText.length
assert.ok(Math.abs(quarter - 0.25) <= 0.05, `500/2000ms reveals ~25% (got ${quarter})`)
assert.ok(Math.abs(audioPlayer.snapshot.elapsedMs - 0.25 * audioPlayer.timeline.totalMs) < 0.01, 'elapsed mapped to timeline')
assert.equal(audioPlayer.snapshot.audioMs, 500)

playhead = 1000
audioPlayer.tick(16)
const half = audioPlayer.snapshot.charIndex / audioText.length
assert.ok(Math.abs(half - 0.5) <= 0.05, `1000/2000ms reveals ~50% (got ${half})`)
const halfChars = audioPlayer.snapshot.charIndex
audioPlayer.tick(5000) // a huge frame delta must be ignored in audio mode
assert.equal(audioPlayer.snapshot.charIndex, halfChars, 'audio clock beats the frame delta')

playhead = 2000
audioPlayer.tick(16)
assert.equal(audioPlayer.snapshot.charIndex, audioText.length, 'audio end -> full text')
assert.equal(audioPlayer.snapshot.done, true, 'audio end finishes the reveal')

// No duration: the playhead is already timeline time.
const directPlayer = new SpeechPlayer({ text: audioText, plan: planFromRules(audioText) })
let directMs = 0
directPlayer.setAudioClock({ now: () => directMs })
directPlayer.start()
directMs = 1000
directPlayer.tick(16)
assert.equal(directPlayer.snapshot.charIndex, 12, 'direct playhead -> 12cps reveal')
assert.equal(directPlayer.snapshot.audioDurationMs, null)

// Broken clocks fall back to the pseudo clock and never throw.
const throwingPlayer = new SpeechPlayer({ text: audioText, plan: planFromRules(audioText) })
throwingPlayer.setAudioClock({ now: () => { throw new Error('audio gone') } })
throwingPlayer.start()
assert.doesNotThrow(() => throwingPlayer.tick(1000))
assert.equal(throwingPlayer.snapshot.audioError, 'clock-threw')
assert.equal(throwingPlayer.snapshot.charIndex, 12, 'pseudo clock took over')

const nanPlayer = new SpeechPlayer({ text: audioText, plan: planFromRules(audioText) })
nanPlayer.setAudioClock({ now: () => Number.NaN })
nanPlayer.start()
assert.doesNotThrow(() => nanPlayer.tick(1000))
assert.equal(nanPlayer.snapshot.audioError, 'clock-invalid')
assert.equal(nanPlayer.snapshot.charIndex, 12)

assert.doesNotThrow(() => nanPlayer.setAudioClock({ nope: true }))
assert.doesNotThrow(() => nanPlayer.setAudioClock(null))
nanPlayer.setAudioClock(null)
nanPlayer.tick(1200) // 26 chars at 12 cps = 2167 ms
assert.equal(nanPlayer.snapshot.charIndex, 26, 'pseudo clock resumed')

// Barge-in: silence and stop immediately (well inside the 200 ms budget).
let interrupted = 0
let interruptDone = 0
const bargePlayer = new SpeechPlayer({
  text: mouthText,
  plan: planFromRules(mouthText),
  onInterrupt: () => { interrupted += 1 },
  onDone: () => { interruptDone += 1 },
})
bargePlayer.start()
bargePlayer.tick(500)
const charsAtBarge = bargePlayer.snapshot.charIndex
assert.ok(charsAtBarge > 0)
assert.ok(bargePlayer.snapshot.speakingLevel > 0, 'mouth was open before the barge-in')
const bargeSnapshot = bargePlayer.interrupt('user-barge-in')
assert.equal(bargeSnapshot.interrupted, true)
assert.equal(bargeSnapshot.cancelled, true)
assert.equal(bargeSnapshot.speakingLevel, 0, 'silenced in the same call (0 ms)')
assert.equal(interrupted, 1)
bargePlayer.tick(1000)
assert.equal(bargePlayer.snapshot.charIndex, charsAtBarge, 'clock stopped')
assert.equal(bargePlayer.snapshot.speakingLevel, 0)
assert.equal(interruptDone, 0, 'an interrupted turn does not report done')
bargePlayer.setLevel(0.9)
assert.equal(bargePlayer.snapshot.speakingLevel, 0, 'stays mute after the barge-in')

// Interrupting a player that never started is harmless.
const idleBarge = new SpeechPlayer({ text: '' })
assert.doesNotThrow(() => idleBarge.interrupt())
assert.equal(idleBarge.interrupt().speakingLevel, 0)
ok('audio clock + interrupt')

/* ---------------------------------------------------------------- */

console.log(`speech tests passed (${checks} groups)`)
console.log('plan sample:', planSummary(plan))
console.log('long plan beats:', plan.segments.map(s => `${s.startChar}-${s.endChar}:${s.emotion}`).join(' '))
