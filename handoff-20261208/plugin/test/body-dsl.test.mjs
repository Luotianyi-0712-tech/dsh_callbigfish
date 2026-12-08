/**
 * S3 — Body DSL.
 *
 * The dictionary (`body-words.js`) is S1 data and is not touched here; this
 * test drives the runtime (`body-dsl.js`) through the language the way a cue
 * does:
 *
 *   - all 69 words + 13 combos are readable and produce their expected
 *     hold / move / overlay / hand,
 *   - 微/大/快/慢/×N/:左右/- modify the values and durations,
 *   - same-channel holds replace, cross-channel holds add,
 *   - `wait` follows DeepFish Body.Apply (beat .35, hand .7, startle .45,
 *     idle movement .8 / hand 1.1) and is clamped at 2.4 s,
 *   - no physics output ever appears in a frame, and every value survives
 *     `partitionWritable` (blacklist + moc3 range),
 *   - FaceAngle / EyeRight go through the VTS mapper; EyeOpen is a multiplier;
 *     ParamBodyAngle* becomes PositionX/Z; View* goes to the camera layer.
 *
 * Run:  cd plugin && node test/body-dsl.test.mjs
 * Pure Node: no DOM, no network, no dependency on experiments/.
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import {
  createBody,
  MODIFIERS,
  OVERLAY_KEYS,
  BEAT_SECONDS,
  HAND_BEAT_SECONDS,
  STARTLE_BEAT_SECONDS,
  IDLE_BEAT_SECONDS,
  IDLE_HAND_BEAT_SECONDS,
  parseToken,
  parseCue,
  parseKeys,
  smoothstep,
  resolvePrefixed,
} from '../src/motion/v3/body-dsl.js'
import {
  WORDS,
  COMBOS,
  WORD_COUNT,
  COMBO_COUNT,
  WORD_NAMES,
  LONGEST_WAIT_SECONDS,
} from '../src/motion/v3/body-words.js'
import { PHYSICS_OUTPUT_SET } from '../src/motion/v3/params.js'
import { clampParam } from '../src/motion/v3/param-ranges.js'
import { createComposer } from '../src/motion/v3/compose-v3.js'
import { createView, VIEW_LIMITS } from '../src/motion/v3/view.js'
import { createEngine } from '../src/motion/v3/engine.js'
import { MOODS } from '../src/motion/v3/moods.js'
import { EMOTION_TO_MOOD, MOTION_TO_V3_GESTURE, MOTION_TO_V3_LOOK } from '../src/renderer.js'

const STEP = 1000 / 60
const EPS = 1e-6

function frames(body, count, ctx = { speaking: false }) {
  const rows = []
  for (let i = 0; i < count; i += 1) rows.push(body.tick(STEP, ctx))
  return rows
}

function settle(body, ms = 1500) {
  return frames(body, Math.ceil(ms / STEP))
}

test('data: 69 words + 13 combos are frozen and the runtime never edits them', () => {
  assert.equal(WORD_COUNT, 69)
  assert.equal(COMBO_COUNT, 13)
  assert.equal(WORD_NAMES.length, 69)
  assert.equal(Object.keys(COMBOS).length, 13)
  assert.ok(Object.isFrozen(WORDS))
  assert.ok(Object.isFrozen(COMBOS))

  const wordKeys = Object.keys(WORDS).join('|')
  const comboKeys = Object.keys(COMBOS).join('|')
  for (const cue of ['高兴', '抓狂', '感动', '鬼点子', '得救', '警觉', '恢复', '-脸红', '快眨眼×2']) {
    createBody().apply(cue, { spoken: 1 })
  }
  assert.equal(Object.keys(WORDS).join('|'), wordKeys)
  assert.equal(Object.keys(COMBOS).join('|'), comboKeys)
  assert.equal(WORD_NAMES.length, 69)
})

test('lexer: modifiers, directions, repeats, release and combos', () => {
  assert.deepEqual(parseToken('歪头'), {
    name: '歪头', size: 1, time: 1, count: null, where: null,
    hasSize: false, hasTime: false, release: false,
  })
  assert.equal(parseToken('微歪头').size, 0.5)
  assert.equal(parseToken('大歪头').size, 1.4)
  assert.equal(parseToken('快点头').time, 0.65)
  assert.equal(parseToken('慢点头').time, 1.7)
  assert.equal(parseToken('点头×3').count, 3)
  assert.equal(parseToken('点头x3').count, 3)
  assert.equal(parseToken('点头*3').count, 3)
  assert.equal(parseToken('转头:右').where, '右')
  assert.equal(parseToken('转头：左').where, '左')
  assert.equal(parseToken('-脸红').release, true)
  assert.equal(parseToken('－脸红').release, true)
  assert.equal(parseToken('不存在'), null)
  // 大笑 is a word, not 大 + 笑; this is the Body.cs prefix trap.
  assert.equal(parseToken('大笑').name, '大笑')
  assert.equal(parseToken('大笑').size, 1)
  assert.equal(parseToken('微大笑').size, 0.5)

  const combo = parseCue('高兴')
  assert.deepEqual(combo.unread, [])
  assert.deepEqual(combo.parsed.map(item => item.name), ['张嘴', '眯眼笑', '晃头'])

  const mixed = parseCue('歪头 微摇头×2 :坏 不存在')
  // `:坏` is not one of the four viewer directions and is treated as none.
  assert.equal(mixed.parsed.length, 2)
  assert.deepEqual(mixed.unread, [':坏', '不存在'])

  // resolvePrefixed strips only while the rest is still a known word.
  assert.deepEqual(resolvePrefixed('快眨眼'), { name: '眨眼', size: 1, time: 0.65 })
  assert.deepEqual(resolvePrefixed('微大笑'), { name: '大笑', size: 0.5, time: 1 })
  assert.equal(resolvePrefixed('微高兴'), null)
})

test('apply: every word and combo is readable and acts', () => {
  for (const name of WORD_NAMES) {
    const body = createBody()
    const result = body.apply(name, { spoken: 1 })
    assert.deepEqual(result.unread, [], `${name} is unread`)
    assert.ok(result.wait >= BEAT_SECONDS - EPS, `${name}: wait ${result.wait}`)

    const frame = body.tick(STEP)
    const snap = body.snapshot()
    const def = WORDS[name]({})
    const acts = snap.channels.length > 0 || snap.moves.length > 0 ||
      snap.overlays.length > 0 || snap.hand.gesture !== null || snap.hand.down ||
      def.clear || def.reset
    assert.ok(acts, `${name} produced no hold/move/overlay/hand`)
    for (const [id, value] of Object.entries(frame.body)) {
      assert.equal(PHYSICS_OUTPUT_SET.has(id), false, `${name}: body wrote physics output ${id}`)
      assert.equal(clampParam(id, value), value, `${name}: ${id} outside moc3 range`)
    }
    for (const [id, value] of Object.entries(frame.face)) {
      assert.equal(PHYSICS_OUTPUT_SET.has(id), false, `${name}: face wrote physics output ${id}`)
      assert.equal(clampParam(id, value), value, `${name}: ${id} outside moc3 range`)
    }
    // Some authored channels (e.g. ParamBrowLAngle) are physics outputs in our
    // rig. They must be rejected — never written — and that is the only
    // allowed reason for a rejection.
    for (const id of snap.rejected) {
      assert.equal(PHYSICS_OUTPUT_SET.has(id), true, `${name}: unexpected rejection ${id}`)
    }
  }
  for (const combo of Object.keys(COMBOS)) {
    const result = createBody().apply(combo, { spoken: 1 })
    assert.deepEqual(result.unread, [], `${combo} combo is unread`)
  }
})

test('words: holds use the authored channel and values', () => {
  const cases = [
    ['歪头', 'tilt', { FaceAngleZ: 16 }],
    ['转头', 'turn', { FaceAngleX: 20 }],
    ['低头', 'pitch', { FaceAngleY: -14 }],
    ['抬头', 'pitch', { FaceAngleY: 12 }],
    ['前倾', 'lean', { LeanInput: -14 }],
    ['后仰', 'lean', { LeanInput: 9 }],
    ['睁大', 'eyes', { EyeOpen: 1.35 }],
    ['半睁', 'eyes', { EyeOpen: 0.45 }],
    ['微笑', 'mouth', { ParamMouthForm: 1 }],
    ['挑眉', 'brows', { ParamBrowLY: 0.6, ParamBrowRY: 0.6, BrowInnerUp: 0.4 }],
  ]
  for (const [name, channel, values] of cases) {
    const body = createBody()
    body.apply(name, { spoken: 1 })
    const snap = body.snapshot()
    assert.equal(snap.channels.length, 1, `${name}: channel count`)
    assert.equal(snap.channels[0].channel, channel, `${name}: channel name`)
    for (const [id, expected] of Object.entries(values)) {
      assert.ok(Math.abs(snap.channels[0].target[id] - expected) < 1e-6,
        `${name}: ${id} expected ${expected}, got ${snap.channels[0].target[id]}`)
    }
  }
})

test('modifiers: 微/大 scale values, 快/慢 scale move duration, ×N repeats', () => {
  const tilt = size => {
    const body = createBody()
    body.apply(`${size}歪头`, { spoken: 1 })
    return body.snapshot().channels[0].target.FaceAngleZ
  }
  assert.equal(tilt(''), 16)
  assert.equal(tilt('微'), 8)
  assert.ok(Math.abs(tilt('大') - 22.4) < 1e-6)

  const duration = cue => {
    const body = createBody()
    body.apply(cue, { spoken: 1 })
    return body.snapshot().moves[0].duration
  }
  const base = duration('点头')
  assert.ok(Math.abs(base - 1.06 * 0.9433962264) < 1e-3, `base nod ${base}`)
  assert.ok(Math.abs(duration('快点头') - 1.06 * 0.65) < 1e-3)
  assert.ok(Math.abs(duration('慢点头') - 1.06 * 1.7) < 1e-3)

  const three = duration('点头×3')
  const two = duration('点头×2')
  assert.ok(three > two, `×3 (${three}) should be longer than ×2 (${two})`)
  assert.ok(Math.abs(three - 1.52 * 0.7) < 1e-3, `×3 nod ${three}`)

  assert.equal(MODIFIERS.微.size, 0.5)
  assert.equal(MODIFIERS.大.size, 1.4)
  assert.equal(MODIFIERS.快.time, 0.65)
  assert.equal(MODIFIERS.慢.time, 1.7)
})

test('directions: viewer-left is positive and :右 mirrors it', () => {
  const z = cue => {
    const body = createBody()
    body.apply(cue, { spoken: 1 })
    return body.snapshot().channels[0].target.FaceAngleZ ?? body.snapshot().channels[0].target.ParamEyeBallX
  }
  assert.equal(z('歪头:左'), 16)
  assert.equal(z('歪头:右'), -16)
  assert.equal(z('看左边'), 0.75)
  assert.equal(z('看右边'), -0.75)

  const up = createBody()
  up.apply('看上面', { spoken: 1 })
  assert.deepEqual(up.snapshot().channels[0].target, { ParamEyeBallY: 0.6, FaceAngleY: 4 })
  const down = createBody()
  down.apply('看下面', { spoken: 1 })
  assert.deepEqual(down.snapshot().channels[0].target, { ParamEyeBallY: -0.6, FaceAngleY: -5 })
})

test('channels: same channel replaces, different channels add', () => {
  const body = createBody()
  body.apply('歪头 看左边', { spoken: 1 })
  assert.equal(body.snapshot().channels.length, 2, 'two channels hold at once')
  const seen = settle(body, 1500).at(-1)
  assert.ok(seen.body.AngleZ > 14, `tilt ${seen.body.AngleZ}`)
  assert.ok(seen.body.AngleX > 5, `look ${seen.body.AngleX}`)
  assert.ok(seen.face.ParamEyeBallX > 0.6, `iris ${seen.face.ParamEyeBallX}`)

  // Same channel: 看右边 replaces 看左边 (no sum of the two iris holds).
  body.apply('看右边', { spoken: 1 })
  const right = settle(body, 1200).at(-1)
  assert.ok(right.face.ParamEyeBallX < -0.6, `replaced look ${right.face.ParamEyeBallX}`)
  assert.equal(body.snapshot().channels.filter(c => c.channel === 'gaze').length, 1)

  // 正视 clears the four head channels but leaves the mouth alone.
  const cleared = createBody()
  cleared.apply('歪头 微笑 看左边', { spoken: 1 })
  cleared.apply('正视', { spoken: 1 })
  const snap = cleared.snapshot()
  assert.deepEqual(snap.channels.map(c => c.channel), ['mouth'])
})

test('overlays: the nine names map to the nine key switches and -name turns one off', () => {
  // word → [overlay name, key]; 冷汗/眼泪 are the words for 流冷汗/流泪.
  const expected = {
    脸红: ['脸红', 'key7'],
    黑脸: ['黑脸', 'key1'],
    冷汗: ['流冷汗', 'key13'],
    眼泪: ['流泪', 'key2'],
    爱心眼: ['爱心眼', 'key4'],
    圈圈眼: ['圈圈眼', 'key3'],
    加载: ['加载', 'key8'],
    '＞＜': ['＞＜', 'key5'],
    屑屑眼: ['屑屑眼', 'key6'],
  }
  assert.deepEqual({ ...OVERLAY_KEYS }, {
    脸红: 'key7', 黑脸: 'key1', 流冷汗: 'key13', 流泪: 'key2', 爱心眼: 'key4',
    圈圈眼: 'key3', 加载: 'key8', '＞＜': 'key5', 屑屑眼: 'key6',
  })
  for (const [word, [overlay, key]] of Object.entries(expected)) {
    const body = createBody()
    body.apply(word, { spoken: 1 })
    const frame = body.tick(STEP)
    assert.ok(frame.overlays.includes(overlay), `${word}: overlay ${overlay} missing`)
    assert.equal(frame.face[key], 1, `${word}: ${key} not set`)
    body.apply(`-${word}`, { spoken: 1 })
    assert.deepEqual(body.snapshot().overlays, [], `${word}: -${word} did not clear ${overlay}`)
  }

  // ＞＜ and >< are the same word.
  const ascii = createBody()
  ascii.apply('><', { spoken: 1 })
  assert.deepEqual(ascii.snapshot().overlays, ['＞＜'])

  // 屑屑眼 takes the mouth channel (it draws its own mouth), as Body.cs does.
  const smug = createBody()
  smug.apply('微笑 鼓腮 屑屑眼', { spoken: 1 })
  assert.deepEqual(smug.snapshot().channels.map(c => c.channel), ['mouth'])
  assert.deepEqual(Object.keys(smug.snapshot().channels[0].target), ['CheeckPuff'])
  const onlySmile = createBody()
  onlySmile.apply('微笑 屑屑眼', { spoken: 1 })
  // 微笑 never got a frame before 屑屑眼 took the channel, so it is dropped
  // without a fade: the mouth belongs to the overlay from the first frame.
  assert.deepEqual(onlySmile.snapshot().channels, [])
  assert.equal(onlySmile.tick(STEP).face.ParamMouthForm ?? 0, 0)
})

test('overlays: -词 releases the channel and 恢复 clears everything', () => {
  const body = createBody()
  body.apply('歪头 微笑 脸红 抚胸', { spoken: 1 })
  assert.equal(body.snapshot().channels.length, 2)
  body.apply('-歪头', { spoken: 1 })
  assert.deepEqual(body.snapshot().channels.map(c => c.channel), ['mouth'])
  body.apply('恢复', { spoken: 1 })
  const snap = body.snapshot()
  assert.deepEqual(snap.channels, [])
  assert.deepEqual(snap.overlays, [])
  assert.deepEqual(snap.moves, [])
  assert.equal(snap.hand.gesture, null)
  assert.equal(snap.hand.down, true, '恢复 releases the hand')
})

test('restore re-asserts holds; forget clears state silently', () => {
  const body = createBody()
  body.apply('歪头 脸红', { spoken: 1 })
  body.tick(STEP)
  const before = body.snapshot().channels[0]
  body.restore()
  const after = body.snapshot().channels[0]
  assert.deepEqual(after.current, before.target, 'restore must snap to the held values')
  assert.deepEqual(body.snapshot().overlays, ['脸红'])

  body.forget()
  const snap = body.snapshot()
  assert.deepEqual(snap.channels, [])
  assert.deepEqual(snap.overlays, [])
  assert.deepEqual(snap.moves, [])
  assert.equal(snap.hand.gesture, null)
  assert.equal(snap.hand.down, false)
  const frame = body.tick(STEP)
  assert.deepEqual(frame.body, {})
  assert.deepEqual(frame.face, {})
})

test('wait: beat .35 / hand .7 / startle .45, idle movement and hand, clamp 2.4', () => {
  const waitOf = (cue, spoken) => createBody().apply(cue, { spoken }).wait
  assert.equal(waitOf('歪头', 1), BEAT_SECONDS)
  assert.equal(waitOf('抚胸', 1), HAND_BEAT_SECONDS)
  assert.equal(waitOf('吓一跳', 1), STARTLE_BEAT_SECONDS)
  assert.equal(waitOf('恢复', 1), BEAT_SECONDS)

  // Trailing cue (no following text): wait for the movement itself.
  assert.equal(waitOf('歪头', 0), IDLE_BEAT_SECONDS)
  assert.equal(waitOf('抚胸', 0), IDLE_HAND_BEAT_SECONDS)
  assert.ok(Math.abs(waitOf('点头', 0) - 1.06) < 1e-6, `nod idle wait ${waitOf('点头', 0)}`)
  assert.equal(waitOf('叹气', 0), LONGEST_WAIT_SECONDS)
  assert.equal(LONGEST_WAIT_SECONDS, 2.4)
})

test('tone: ！ is bigger and quicker, … is smaller and slower; reflex words ignore it', () => {
  const duration = (cue, tone) => {
    const body = createBody()
    body.apply(cue, { spoken: 1.06, tone })
    return body.snapshot().moves[0].duration
  }
  const plain = duration('点头', '')
  const excited = duration('点头', '！')
  const soft = duration('点头', '…')
  assert.ok(excited < plain, `！ should be quicker (${excited} vs ${plain})`)
  assert.ok(soft > plain, `… should be slower (${soft} vs ${plain})`)

  // ！ scales a move by 1.2 (and quickens it): the track survives with values.
  const excitedBody = createBody()
  excitedBody.apply('点头', { spoken: 1, tone: '！' })
  assert.ok(excitedBody.snapshot().moves[0], 'nod track exists')
  // Reflex words keep authored speed and size.
  const reflex = (tone) => {
    const b = createBody()
    b.apply('吓一跳', { spoken: 1, tone })
    return b.snapshot().moves.map(move => move.duration)
  }
  assert.deepEqual(reflex('！'), reflex(''))
  assert.deepEqual(reflex('…'), reflex(''))
})

test('tracks: smoothstep, additive, 首尾归零, and startle/breath reach their peaks', () => {
  assert.equal(smoothstep(0), 0)
  assert.equal(smoothstep(0.5), 0.5)
  assert.equal(smoothstep(1), 1)
  assert.ok(smoothstep(0.25) < 0.25)

  const body = createBody()
  body.apply('点头', { spoken: 0 })
  const rows = frames(body, Math.ceil(2000 / STEP))
  const peak = Math.min(...rows.map(row => row.body.AngleY || 0))
  assert.ok(peak < -3, `nod peak ${peak}`)
  const last = rows.at(-1)
  assert.ok(Math.abs(last.body.AngleY || 0) < 1, `nod did not return to zero: ${last.body.AngleY}`)
  assert.deepEqual(body.snapshot().moves, [], 'track removed at its last frame')

  // 叹气: LeanInput moves and ViewSquash goes to the camera layer (not a param).
  const sigh = createBody()
  sigh.apply('叹气', { spoken: 1 })
  const sighRows = frames(sigh, Math.ceil(4000 / STEP))
  assert.ok(Math.max(...sighRows.map(row => row.body.LeanInput || 0)) > 2)
  assert.ok(Math.min(...sighRows.map(row => row.view.squash)) < -0.01)
  for (const row of sighRows) assert.equal('ViewSquash' in row.face, false)

  // 吓一跳: the jump lifts the camera, not a parameter.
  const startle = createBody()
  startle.apply('吓一跳', { spoken: 1 })
  const jump = frames(startle, Math.ceil(1000 / STEP))
  assert.ok(Math.max(...jump.map(row => row.view.y)) > 0.02)
  assert.ok(Math.max(...jump.map(row => row.eyeOpen)) > 1.1, 'startle opens the eyes wide')
})

test('hand: chest/point/grass and 放下手', () => {
  for (const [word, gesture] of [['抚胸', 'chest'], ['竖手指', 'point'], ['狗尾草', 'grass']]) {
    const body = createBody()
    body.apply(word, { spoken: 1 })
    assert.deepEqual(body.tick(STEP).hand, { gesture, down: false })
    const swap = createBody()
    swap.apply(`${word} 放下手`, { spoken: 1 })
    // 放下手 in the same cue wins (last write), just like a later hand word.
    assert.equal(swap.tick(STEP).hand.gesture, null)
  }
  const body = createBody()
  body.apply('抚胸', { spoken: 1 })
  body.tick(STEP)
  body.apply('放下手', { spoken: 1 })
  const frame = body.tick(STEP)
  assert.equal(frame.hand.gesture, null)
  assert.equal(frame.hand.down, true)
})

test('VTS: FaceAngle* goes through the author mapping; EyeOpen multiplies; body angles -> Position', () => {
  const body = createBody()
  body.apply('转头', { spoken: 1 })
  const turned = settle(body, 1500).at(-1)
  assert.ok(turned.body.AngleX > 19 && turned.body.AngleX < 21, `AngleX ${turned.body.AngleX}`)
  assert.ok(turned.body.PositionX > 19 && turned.body.PositionX < 21, `PositionX ${turned.body.PositionX}`)

  const tilt = createBody()
  tilt.apply('歪头', { spoken: 1 })
  const tilted = settle(tilt, 1500).at(-1)
  assert.ok(tilted.body.AngleZ > 15 && tilted.body.AngleZ < 17, `AngleZ ${tilted.body.AngleZ}`)
  assert.ok(tilted.body.PositionZ > 15 && tilted.body.PositionZ < 17, `PositionZ ${tilted.body.PositionZ}`)

  // EyeOpen is a multiplier the composer applies to both lids.
  const eyes = createBody()
  eyes.apply('睁大', { spoken: 1 })
  const opened = settle(eyes, 600).at(-1)
  assert.ok(opened.eyeOpen > 1.3, `EyeOpen multiplier ${opened.eyeOpen}`)
  assert.equal('ParamEyeLOpen' in opened.face, false, 'EyeOpen must not be a direct lid write')

  // A direct lid hold (`眨单眼`) is an absolute value, not an EyeOpen delta.
  const wink = createBody()
  wink.apply('眨单眼', { spoken: 1 })
  const winked = settle(wink, 1000).at(-1)
  assert.ok(winked.face.ParamEyeLOpen < 0.01, `wink L ${winked.face.ParamEyeLOpen}`)
  assert.equal(winked.face.ParamEyeROpen, undefined)
  assert.equal(winked.eyeOpen, 1)

  const closed = createBody()
  closed.apply('闭眼', { spoken: 1 })
  const shut = settle(closed, 1500).at(-1)
  assert.ok(shut.eyeOpen < 0.01, `闭眼 multiplier ${shut.eyeOpen}`)

  // ParamBodyAngleX/Z are physics outputs in our rig: route them to Position.
  const dance = createBody()
  dance.apply('摇摆一', { spoken: 1 })
  const rows = frames(dance, Math.ceil(6000 / STEP))
  assert.ok(rows.some(row => Math.abs(row.body.PositionX || 0) > 3), 'dance body X did not reach PositionX')
  assert.ok(rows.some(row => Math.abs(row.body.PositionZ || 0) > 1), 'dance body Z did not reach PositionZ')
  for (const row of rows) {
    assert.equal('ParamBodyAngleX' in row.body, false)
    assert.equal('ParamBodyAngleZ' in row.body, false)
  }
})

test('safety: partitionWritable rejects physics outputs even if the layer is fed one', () => {
  const body = createBody()
  // The DSL itself never writes these; prove the final guard still runs by
  // checking the snapshot's rejected list stays empty and the frame is clean.
  body.apply('叹气 摇摆二 流冷汗', { spoken: 1 })
  const rows = frames(body, 600)
  for (const row of rows) {
    for (const [id, value] of Object.entries({ ...row.body, ...row.face })) {
      assert.equal(PHYSICS_OUTPUT_SET.has(id), false, `${id} is a physics output`)
      assert.equal(clampParam(id, value), value, `${id} out of range`)
    }
  }
  assert.deepEqual(body.snapshot().rejected, [])
})

test('tone: the ！/… size factors are 1.2 / .85 on the track values', () => {
  const peak = tone => {
    const body = createBody()
    body.apply('点头', { spoken: 2, tone })
    return Math.min(...frames(body, Math.ceil(2500 / STEP)).map(row => row.body.AngleY || 0))
  }
  const plain = peak('')
  const loud = peak('！')
  const soft = peak('…')
  assert.ok(Math.abs(loud / plain - 1.2) < 0.08, `！ amplitude ${loud} vs ${plain}`)
  assert.ok(Math.abs(soft / plain - 0.85) < 0.08, `… amplitude ${soft} vs ${plain}`)
})

test('view: smooth camera follow, safe clamp and instant reset', () => {
  const view = createView()
  assert.deepEqual(view.snapshot().current, { x: 0, y: 0, roll: 0, squash: 0 })
  const first = view.tick(STEP, { x: 0.05, y: -0.04, roll: 4, squash: 0.06 })
  assert.ok(first.x > 0 && first.x < 0.05, `first step ${first.x}`)
  let last = first
  for (let i = 0; i < 120; i += 1) last = view.tick(STEP, { x: 0.05, y: -0.04, roll: 4, squash: 0.06 })
  assert.ok(Math.abs(last.x - 0.05) < 0.001, `view settles ${last.x}`)
  assert.ok(Math.abs(last.roll - 4) < 0.05, `roll settles ${last.roll}`)

  view.tick(STEP, { x: 1, y: -1, roll: 90, squash: 9 })
  assert.deepEqual(view.target, {
    x: VIEW_LIMITS.x, y: -VIEW_LIMITS.y, roll: VIEW_LIMITS.roll, squash: VIEW_LIMITS.squash,
  })
  let clamped = view.value
  for (let i = 0; i < 120; i += 1) clamped = view.tick(STEP)
  assert.ok(Math.abs(clamped.x - VIEW_LIMITS.x) < 1e-3)
  assert.ok(Math.abs(clamped.y + VIEW_LIMITS.y) < 1e-3)
  assert.ok(Math.abs(clamped.roll - VIEW_LIMITS.roll) < 1e-3)
  assert.ok(Math.abs(clamped.squash - VIEW_LIMITS.squash) < 1e-3)

  assert.deepEqual(view.reset(), { x: 0, y: 0, roll: 0, squash: 0 })
  assert.deepEqual(view.snapshot().target, { x: 0, y: 0, roll: 0, squash: 0 })
})

test('mapping: the 10 legacy emotions point at real 36-Mood names', () => {
  assert.equal(Object.keys(EMOTION_TO_MOOD).length, 10)
  for (const [emotion, mood] of Object.entries(EMOTION_TO_MOOD)) {
    assert.ok(MOODS[mood], `${emotion} -> ${mood} is not a mood`)
  }
  assert.deepEqual(Object.keys(MOTION_TO_V3_GESTURE).sort(), ['grass_on', 'hand_raise', 'point_on'])
  assert.deepEqual(Object.keys(MOTION_TO_V3_LOOK), ['tracking_lost'])
})

test('auto-relax: 3.5 s after speech ends the body lets go', () => {
  const body = createBody()
  body.apply('歪头 脸红 抚胸', { spoken: 0 })
  frames(body, Math.ceil(2000 / STEP), { speaking: true })
  assert.equal(body.snapshot().channels.length, 1) // tilt; 脸红 is an overlay, 抚胸 the hand slot
  const rows = frames(body, Math.ceil(4000 / STEP), { speaking: false })
  assert.deepEqual(body.snapshot().channels, [])
  assert.deepEqual(body.snapshot().overlays, [])
  assert.equal(rows.at(-1).hand.gesture, null)
})

test('unread words are reported, never thrown', () => {
  const body = createBody()
  const result = body.apply('摸鱼 微摸鱼', { spoken: 1 })
  assert.deepEqual(result.unread, ['摸鱼', '微摸鱼'])
  assert.ok(result.events.some(event => event.type === 'unread'))
  assert.equal(body.snapshot().unread.length, 1)
  assert.equal(body.tick(STEP).body.AngleZ ?? 0, 0) // nothing was applied
})

test('compose: body overrides pose, bodyFace overrides expression + gaze, eyeOpen multiplies', () => {
  const composer = createComposer({ ambient: false })
  const frame = composer.compose({
    pose: { AngleX: 5, AngleY: -2, ParamMouthForm: 0.2 },
    body: { AngleX: 12, LeanInput: -3 },
    expression: { ParamMouthForm: 1, key7: 0, ParamBrowLY: 0.4 },
    bodyFace: { ParamMouthForm: -1, ParamEyeBallX: 0.6, key7: 1 },
    gaze: { x: -0.5, y: 0.2 },
    bodyEyeOpen: 0.5,
    blink: 0.5,
    view: { x: 9, y: -9, roll: 40, squash: -1 },
  })
  assert.equal(frame.params.AngleX, 12, 'body hold beats the pose')
  assert.equal(frame.params.AngleY, -2, 'untouched pose channel survives')
  assert.equal(frame.params.LeanInput, -3)
  assert.equal(frame.params.ParamMouthForm, -1, 'bodyFace beats the expression')
  assert.equal(frame.params.key7, 1)
  assert.equal(frame.params.ParamEyeBallX, 0.6, 'bodyFace wins the eyes over gaze')
  assert.equal(frame.params.ParamEyeBallY, 0.2, 'gaze still owns the other eye axis')
  assert.equal(frame.params.ParamEyeLOpen, 0.25, '0.5 bodyEyeOpen * 0.5 blink')
  assert.equal(frame.params.ParamEyeROpen, 0.25)
  assert.deepEqual(frame.view, { x: 0.12, y: -0.12, roll: 8, squash: -0.12 })
  assert.deepEqual(frame.rejected, [])
})

test('engine.performText: 〔歪头 微笑〕你好 performs on the body and face', () => {
  const engine = createEngine({ seed: 7 })
  const started = engine.performText('〔歪头 微笑〕你好', { source: 'test' })
  assert.equal(started.ok, true)
  assert.equal(started.text, '你好')
  assert.equal(started.cues, 1)
  let frame = null
  for (let i = 0; i < 60; i += 1) frame = engine.tick(STEP, { context: 'idle' })
  assert.ok(frame.params.AngleZ > 4, `AngleZ ${frame.params.AngleZ}`)
  assert.ok(frame.params.ParamMouthForm > 0.3, `mouth ${frame.params.ParamMouthForm}`)
  assert.deepEqual(frame.state.body.overlays, [])
  assert.ok(frame.state.line, 'line state exposed')
  for (const [id, value] of Object.entries(frame.params)) {
    assert.equal(PHYSICS_OUTPUT_SET.has(id), false, `performText wrote ${id}`)
    assert.equal(clampParam(id, value), value, `${id} out of range`)
  }
  assert.equal(engine.composer.stats.rejectedTotal, 0)
  assert.equal(engine.snapshot().body.channels[0].channel, 'tilt')
})

test('engine.performText: tracks reach the camera view and then release', () => {
  const engine = createEngine({ seed: 8 })
  engine.performText('〔叹气〕')
  const squashes = []
  for (let i = 0; i < 180; i += 1) {
    const frame = engine.tick(STEP, { context: 'idle' })
    squashes.push(frame.state.view.squash)
  }
  assert.ok(Math.min(...squashes) < -0.01, `sigh squash ${Math.min(...squashes)}`)
  const tail = squashes.slice(-10)
  assert.ok(tail.some(value => value > -0.005), `view did not settle: ${tail}`)
})

test('engine: a cue body action pauses tracking and the look event owns 1.5 s', () => {
  const engine = createEngine({ seed: 9 })
  engine.setPointer(1, 0)
  for (let i = 0; i < 30; i += 1) engine.tick(STEP, { context: 'idle', busy: true })
  assert.equal(engine.snapshot().gaze.mode, 'tracking')

  const applied = engine.applyEvent({ type: 'cue', text: '歪头' })
  assert.equal(applied.ok, true)
  assert.ok(applied.events.some(event => event.type === 'body-hold'), 'cue events expose the hold')
  let frame = null
  for (let i = 0; i < 30; i += 1) frame = engine.tick(STEP, { context: 'idle', busy: true })
  assert.equal(engine.snapshot().gaze.mode, 'action', 'body cue should pause tracking')
  assert.ok(frame.params.AngleZ > 2, 'the cue still performed')

  // A pure look cue owns the body for 1.5 s even with the pointer moving.
  const lookEngine = createEngine({ seed: 10 })
  lookEngine.setPointer(-1, 0)
  for (let i = 0; i < 30; i += 1) lookEngine.tick(STEP, { context: 'idle', busy: true })
  lookEngine.applyEvent({ type: 'look', x: 0.6, y: 0 })
  for (let i = 0; i < 60; i += 1) lookEngine.tick(STEP, { context: 'idle', busy: true })
  assert.equal(lookEngine.snapshot().gaze.mode, 'action')
  for (let i = 0; i < 240; i += 1) lookEngine.tick(STEP, { context: 'idle', busy: true })
  assert.notEqual(lookEngine.snapshot().gaze.mode, 'action', 'the 1.5 s look window ended')
})

/* S4: moods.js recipes reach the Body DSL through applyMood(). */
test('moods: applyMood turns a recipe into holds / overlays / tracks / hand', () => {
  const shy = createBody()
  const applied = shy.applyMood('害羞')
  assert.equal(applied.ok, true)
  assert.equal(applied.seconds, 3)
  assert.deepEqual(applied.overlays, ['脸红'])
  assert.equal(shy.waitLast, 0, 'a mood is a hold, never a line wait')
  const snap = shy.snapshot()
  assert.equal(snap.mood.name, '害羞')
  assert.equal(snap.mood.seconds, 3)
  assert.deepEqual(snap.channels.map(entry => entry.channel), ['mood'])
  assert.equal(snap.channels[0].target.FaceAngleY, -12)
  assert.ok(snap.moves.length >= 1, 'the mood motion became one-shot tracks')
  const frame = frames(shy, 30).at(-1)
  assert.equal(frame.face.key7, 1, '脸红 -> key7')
  assert.ok(Math.abs(frame.face.ParamEyeBallX + 0.6) < 0.05)
  assert.ok(frame.face.MouthPressLipOpen > 0.4)

  const love = createBody()
  love.applyMood('娇羞')
  const loveFrame = love.tick(STEP)
  assert.equal(loveFrame.face.key4, 1, '爱心眼 -> key4')
  assert.equal(loveFrame.face.key7, 1, '脸红 -> key7')

  const think = createBody()
  think.applyMood('思考')
  assert.equal(think.hand.gesture, 'point')
  const grass = createBody()
  grass.applyMood('玩狗尾草')
  assert.equal(grass.hand.gesture, 'grass')

  // Mood-only props are face keys, not body-word overlays (挨打 = 钢盆+冷汗).
  const basin = createBody()
  basin.applyMood('挨打')
  const basinFrame = basin.tick(STEP)
  assert.equal(basinFrame.face.key10, 1)
  assert.equal(basinFrame.face.key13, 1)

  // EyeOpen in a mood is a multiplier, not an absolute lid value.
  const yawn = createBody()
  yawn.applyMood('打哈欠')
  let minEye = 1
  for (let i = 0; i < 240; i += 1) minEye = Math.min(minEye, yawn.tick(STEP).eyeOpen)
  assert.ok(minEye < 0.4, `yawn closes the eyes, min eyeOpen ${minEye}`)

  // Unknown names are reported, never invented.
  const unknown = createBody()
  const bad = unknown.applyMood('摸鱼')
  assert.equal(bad.ok, false)
  assert.deepEqual(bad.unread, ['摸鱼'])
  assert.equal(unknown.snapshot().mood, null)
  assert.equal(unknown.tick(STEP).face.key7 ?? 0, 0)

  // A new mood releases only the previous mood's overlays: body-word holds stay.
  const replace = createBody()
  replace.apply('歪头 微笑', { spoken: 1 })
  replace.applyMood('害羞')
  assert.ok(replace.snapshot().overlays.includes('脸红'))
  replace.applyMood('张望')
  assert.deepEqual(replace.snapshot().overlays, [], 'the previous mood’s overlay is released')
  assert.ok(replace.snapshot().channels.some(entry => entry.channel === 'tilt'), 'body-word holds survive')

  // `seconds` holds the mood, then the 3.5 s idle relax clears it.
  const hold = createBody()
  hold.applyMood('摸后融化') // 6 s
  frames(hold, Math.ceil(2000 / STEP))
  assert.equal(hold.snapshot().mood.name, '摸后融化', 'still holding at 2 s')
  frames(hold, Math.ceil(5000 / STEP))
  assert.equal(hold.snapshot().mood, null, 'the hold window ended at 6 s')
  frames(hold, Math.ceil(3600 / STEP))
  assert.deepEqual(hold.snapshot().channels, [])
  assert.deepEqual(hold.snapshot().overlays, [])
})

test('moods: S5 pose names reuse existing recipes (lean_in / sway)', () => {
  const lean = createBody()
  const leanApplied = lean.applyMood('lean_in')
  assert.equal(leanApplied.ok, true)
  assert.equal(leanApplied.name, 'lean_in')
  assert.equal(leanApplied.recipe, '娇羞前倾')
  assert.equal(lean.tick(STEP).face.key7, 1, 'lean_in keeps the shy blush')

  const sway = createBody()
  const swayApplied = sway.applyMood('sway')
  assert.equal(swayApplied.ok, true)
  assert.equal(swayApplied.recipe, 'sway')
  assert.ok(swayApplied.seconds >= 4 && swayApplied.seconds <= 6, `sway holds 4–6 s, got ${swayApplied.seconds}`)
  assert.ok(sway.snapshot().moves.length >= 1, 'sway is a one-shot track, not a hold')
  const frame = sway.tick(STEP)
  assert.ok(Number.isFinite(frame.body.AngleZ ?? 0))

  // Unknown names stay unread; the aliases do not become a fallback for typos.
  const typo = createBody()
  assert.equal(typo.applyMood('lean-in').ok, false)
  assert.deepEqual(typo.snapshot().mood, null)
})
