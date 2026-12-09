/**
 * S1 data-foundation acceptance: DeepFish words, moods, VTS mappings and the
 * nine content files must be complete, internally consistent and buildable
 * without touching any runtime module.
 *
 * Run: cd plugin && node test/port-data.test.mjs
 *
 * Covers S1-AC1..AC4:
 *   - 69 words / 13 combos / 39 moods (36 ported + 摇曳 + curious/focus) / 40 VTS
 *     settings (39 mapped) / 9 content files, no duplicates or empty actions.
 *   - spot-check of ten words against Body.cs numbers.
 *   - build-content twice → byte-identical output.
 *   - no 老大 left in content, token/白饭/服务器 still there.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const pluginRoot = path.resolve(here, '..')
const contentDir = path.join(pluginRoot, 'content')
const contentDataPath = path.join(pluginRoot, 'src', 'content-data.js')
const vtsDataPath = path.join(pluginRoot, 'src', 'motion', 'v3', 'vts-data.js')
const modelJsonPath = path.resolve(pluginRoot, '..', 'DeepSeek免费公皮', 'DeepSeek', '大肥鱼.vtube.json')

const CONTENT_FILES = Object.freeze(['mutter', 'skits', 'touch', 'events', 'alarms', 'stroke', 'hover', 'dizzy', 'welcome'])
const EXPECTED_COUNTS = Object.freeze({
  mutter: 146,
  skits: 111,
  touch: 55,
  events: 126,
  alarms: 22,
  stroke: 22,
  hover: 20,
  dizzy: 10,
  welcome: 1,
})
const EXPECTED_TOTAL = 513
const WORD_FIELDS = Object.freeze(['channel', 'clear', 'hand', 'handDown', 'hold', 'move', 'overlay', 'reset'])
const POSE_CHANNELS = Object.freeze(['AngleX', 'AngleY', 'AngleZ', 'LeanInput'])
const GESTURES = Object.freeze(['chest', 'point', 'grass'])
const EXPRESSIONS = Object.freeze(['脸红', '黑脸', '流冷汗', '流泪', '爱心眼', '圈圈眼', '加载', '＞＜', '屑屑眼', '钢盆', '黑框眼镜', '单片眼镜', '兔牙'])

function runScript(name) {
  return execFileSync(process.execPath, [path.join(pluginRoot, 'scripts', name)], {
    cwd: pluginRoot,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  })
}

function load(relative) {
  return import(pathToFileURL(path.join(pluginRoot, relative)).href)
}

function sha(buffer) {
  return createHash('sha256').update(buffer).digest('hex')
}

function keyframes(keys, label) {
  assert.equal(typeof keys, 'string', `${label}: keys must be a string`)
  assert.ok(keys.length > 0, `${label}: empty keyframe string`)
  return keys.split(' ').map(key => {
    const parts = key.split(':')
    assert.equal(parts.length, 2, `${label}: malformed key "${key}"`)
    const time = Number(parts[0])
    const value = Number(parts[1])
    assert.ok(Number.isFinite(time) && Number.isFinite(value), `${label}: non-finite key "${key}"`)
    return [time, value]
  })
}

function assertTrack(keys, label) {
  const frames = keyframes(keys, label)
  assert.deepEqual(frames[0], [0, 0], `${label}: must start at 0:0`)
  assert.equal(frames.at(-1)[1], 0, `${label}: must end at 0`)
  for (let i = 1; i < frames.length; i += 1) {
    assert.ok(frames[i][0] >= frames[i - 1][0], `${label}: times go backwards at key ${i}`)
  }
  return frames
}

/** Resolve a combo token (modifiers/direction/repeat) to a base word name. */
function resolveWordToken(token) {
  let name = token
    .replace(/^[-－]/, '')
    .replace(/[×xX*]\d$/, '')
    .replace(/[:：].+$/, '')
  if (Object.hasOwn(bodyWords.WORDS, name)) return name
  while (name.length > 1 && '微大快慢'.includes(name[0])) {
    name = name.slice(1)
    if (Object.hasOwn(bodyWords.WORDS, name)) return name
  }
  return null
}

// Generate the committed data first so a stale file can never pass the test.
runScript('build-content.mjs')

const bodyWords = await load('src/motion/v3/body-words.js')
const moods = await load('src/motion/v3/moods.js')
const vts = await load('src/motion/v3/vts-map.js')
const vtsData = await load('src/motion/v3/vts-data.js')
const content = await load('src/content-data.js')

test('words: 69 keys, 13 combos, every value is a well-formed word', () => {
  const { WORDS, COMBOS, WORD_COUNT, COMBO_COUNT, WORD_NAMES } = bodyWords
  assert.equal(WORD_COUNT, 69)
  assert.equal(COMBO_COUNT, 13)
  assert.equal(Object.keys(WORDS).length, 69)
  assert.equal(Object.keys(COMBOS).length, 13)
  assert.deepEqual([...WORD_NAMES], Object.keys(WORDS))
  assert.ok(Object.isFrozen(WORDS))
  assert.ok(Object.isFrozen(COMBOS))

  for (const [name, make] of Object.entries(WORDS)) {
    assert.equal(typeof make, 'function', `${name}: not a function`)
    for (const opts of [{}, { where: '左' }, { where: '右', size: 1.4, count: 3 }]) {
      const word = make(opts)
      assert.deepEqual(Object.keys(word).sort(), [...WORD_FIELDS].sort(), `${name}: wrong word shape`)
      const hasEffect = Boolean(
        word.hold || word.move || word.overlay || word.hand || word.handDown
        || (word.clear && word.clear.length) || word.reset,
      )
      assert.ok(hasEffect, `${name}: word does nothing`)
      if (word.channel !== null) assert.ok(typeof word.channel === 'string' && word.channel.length > 0, `${name}: empty channel`)
      if (word.channel !== null) assert.ok(word.hold && Object.keys(word.hold).length > 0, `${name}: held channel without hold values`)
      if (word.hold) {
        for (const [id, value] of Object.entries(word.hold)) {
          assert.ok(typeof id === 'string' && id.length > 0, `${name}: empty hold id`)
          assert.ok(Number.isFinite(value), `${name}.${id}: non-finite hold value`)
        }
      }
      if (word.overlay !== null) assert.ok(typeof word.overlay === 'string' && word.overlay.length > 0, `${name}: empty overlay`)
      if (word.hand !== null) assert.ok(GESTURES.includes(word.hand), `${name}: unknown hand ${word.hand}`)
      if (word.clear !== null) assert.ok(Array.isArray(word.clear) && word.clear.length > 0, `${name}: empty clear list`)
      if (word.move) {
        assert.ok(word.move.length > 0, `${name}: empty move`)
        const ids = word.move.map(track => track.id)
        assert.equal(new Set(ids).size, ids.length, `${name}: duplicate move ids`)
        for (const track of word.move) assertTrack(track.keys, `${name}.${track.id}`)
      }
    }
  }

  // Fresh objects: a caller may adjust one without poisoning the lexicon.
  const a = WORDS['歪头']({})
  const b = WORDS['歪头']({})
  a.hold.FaceAngleZ = 999
  assert.equal(b.hold.FaceAngleZ, 16)
})

test('combos: 13 expansions, every token resolves to a word or another combo', () => {
  const { COMBOS, WORDS } = bodyWords
  for (const [name, parts] of Object.entries(COMBOS)) {
    assert.ok(Array.isArray(parts) && parts.length > 0, `${name}: empty combo`)
    for (const token of parts) {
      const resolved = resolveWordToken(token)
      assert.ok(resolved, `${name}: cannot resolve "${token}"`)
      assert.ok(WORDS[resolved] || COMBOS[resolved], `${name}: "${token}" resolves to unknown ${resolved}`)
    }
  }
  assert.deepEqual(COMBOS['高兴'], ['张嘴', '眯眼笑', '晃头'])
  assert.deepEqual(COMBOS['警觉'], ['正视', '站直', '皱眉', '看左边'])
})

test('words: ten spot checks match Body.cs values, direction and size', () => {
  const { WORDS } = bodyWords

  assert.deepEqual(WORDS['歪头']({}).hold, { FaceAngleZ: 16 })
  assert.deepEqual(WORDS['歪头']({ where: '右' }).hold, { FaceAngleZ: -16 })
  assert.deepEqual(WORDS['歪头']({ size: 0.5 }).hold, { FaceAngleZ: 8 })
  assert.deepEqual(WORDS['转头']({ where: '左' }).hold, { FaceAngleX: 20 })
  assert.deepEqual(WORDS['低头']({}).hold, { FaceAngleY: -14 })
  assert.deepEqual(WORDS['抬头']({}).hold, { FaceAngleY: 12 })
  assert.deepEqual(WORDS['前倾']({}).hold, { LeanInput: -14 })
  assert.deepEqual(WORDS['后仰']({}).hold, { LeanInput: 9 })

  assert.deepEqual(WORDS['看左边']({}).hold, { ParamEyeBallX: 0.75, FaceAngleX: 7 })
  assert.deepEqual(WORDS['看右边']({}).hold, { ParamEyeBallX: -0.75, FaceAngleX: -7 })
  assert.deepEqual(WORDS['看上面']({}).hold, { ParamEyeBallY: 0.6, FaceAngleY: 4 })

  assert.deepEqual(WORDS['睁大']({}).hold, { EyeOpen: 1.35 })
  assert.deepEqual(WORDS['半睁']({}).hold, { EyeOpen: 0.45 })
  assert.deepEqual(WORDS['眯眼笑']({}).hold, { EyeOpen: 0, EyeSmile: 1 })
  assert.deepEqual(WORDS['挑眉']({ size: 0.5 }).hold, { ParamBrowLY: 0.3, ParamBrowRY: 0.3, BrowInnerUp: 0.2 })
  assert.deepEqual(WORDS['皱眉']({ size: 0.5 }).hold, { ParamBrowLY: -0.4, ParamBrowRY: -0.4, ParamBrowLAngle: -0.5, ParamBrowRAngle: -0.5 })
  assert.deepEqual(WORDS['坏笑']({ where: '右' }).hold, { ParamMouthForm: 1, MouthX: -0.6 })

  assert.deepEqual(WORDS['点头']({}).move[0], { id: 'FaceAngleY', keys: '0:0 0.17:-10 0.4:1 0.63:-10 0.86:1 1.06:0' })
  assert.deepEqual(WORDS['摇头']({ count: 3 }).move[0], { id: 'FaceAngleX', keys: '0:0 0.17:-11 0.45:11 0.73:-11 1.01:11 1.29:-11 1.57:11 1.9:0' })
  assert.deepEqual(WORDS['眨眼']({}).move[0], { id: 'EyeOpen', keys: '0:0 0.07:-1 0.16:0 0.22:0' })
  assert.deepEqual(WORDS['单眨眼']({}).move[0], { id: 'ParamEyeLOpen', keys: '0:0 .2:-1 2.2:-1 2.35:0' })
  assert.equal(WORDS['叹气']({}).move.length, 6)
  assert.deepEqual(WORDS['叹气']({}).move[0], { id: 'LeanInput', keys: '0:0 .8:5 1.8:-7 2.8:-6 3.5:0' })

  assert.deepEqual(WORDS['正视']({}).clear, ['tilt', 'turn', 'pitch', 'gaze'])
  assert.deepEqual(WORDS['站直']({}).clear, ['lean'])
  assert.equal(WORDS['恢复']({}).reset, true)
  assert.equal(WORDS['抚胸']({}).hand, 'chest')
  assert.equal(WORDS['竖手指']({}).hand, 'point')
  assert.equal(WORDS['狗尾草']({}).hand, 'grass')
  assert.equal(WORDS['放下手']({}).handDown, true)
  assert.equal(WORDS['冷汗']({}).overlay, '流冷汗')
  assert.equal(WORDS['><']({}).overlay, '＞＜')

  // The dance words are real tracks, not stubs, and size scales them.
  const dance = WORDS['摇摆一']({})
  assert.equal(dance.move.length, 7)
  assert.equal(dance.move[0].id, 'ParamBodyAngleX')
  assert.ok(dance.move[0].keys.includes('13'))
  const half = WORDS['摇摆一']({ size: 0.5 })
  assert.notEqual(half.move[0].keys, dance.move[0].keys)
})

test('moods: 39 recipes (36 ported + 摇曳 + curious/focus), idle and sleepy lists', () => {
  const { MOODS, IDLE_MOODS, SLEEPY } = moods
  // 36 recipes come from DeepFish; 摇曳 + curious/focus were added on top.
  const added = ['摇曳', 'curious', 'focus']
  assert.equal(Object.keys(MOODS).length, 39)
  assert.equal(Object.keys(MOODS).filter(name => !added.includes(name)).length, 36)
  assert.deepEqual(Object.keys(MOODS).slice(-2), ['curious', 'focus'])
  assert.equal(IDLE_MOODS.length, 12)
  assert.equal(new Set(IDLE_MOODS).size, 12)
  assert.equal(SLEEPY.length, 2)
  assert.deepEqual([...SLEEPY].sort(), ['打哈欠', '打瞌睡'])

  for (const [name, mood] of Object.entries(MOODS)) {
    assert.ok(Array.isArray(mood.expressions), `${name}: expressions must be an array`)
    for (const expression of mood.expressions) {
      assert.ok(EXPRESSIONS.includes(expression), `${name}: unknown expression ${expression}`)
    }
    assert.ok(mood.params && typeof mood.params === 'object' && !Array.isArray(mood.params), `${name}: params must be an object`)
    for (const [id, value] of Object.entries(mood.params)) {
      assert.ok(typeof id === 'string' && id.length > 0, `${name}: empty param id`)
      assert.ok(Number.isFinite(value), `${name}.${id}: non-finite param value`)
    }
    assert.ok(Number.isFinite(mood.seconds) && mood.seconds > 0, `${name}: bad seconds`)
    assert.ok(Array.isArray(mood.motion) && mood.motion.length > 0, `${name}: no motion`)
    const ids = mood.motion.map(track => track.id)
    assert.equal(new Set(ids).size, ids.length, `${name}: duplicate motion ids`)
    for (const track of mood.motion) assertTrack(track.keys, `${name}.${track.id}`)
    if (mood.gesture !== undefined) assert.ok(GESTURES.includes(mood.gesture), `${name}: unknown gesture ${mood.gesture}`)
    if (mood.pushed !== undefined) assert.equal(mood.pushed, true, `${name}: pushed should be omitted or true`)
  }

  for (const name of IDLE_MOODS) assert.ok(MOODS[name], `idle mood missing: ${name}`)
  for (const name of SLEEPY) assert.ok(IDLE_MOODS.includes(name), `sleepy mood not idle: ${name}`)

  assert.ok(MOODS.curious.seconds >= 6 && MOODS.curious.seconds <= 10)
  assert.ok(MOODS.focus.seconds >= 6 && MOODS.focus.seconds <= 10)
  assert.ok(MOODS.curious.params.FaceAngleZ > 0, 'curious should tilt its head')
  assert.ok(MOODS.curious.pushed === true)
  assert.ok(MOODS.focus.params.LeanInput < 0, 'focus should lean slightly in')
  assert.equal(MOODS.focus.gesture, undefined)
  assert.ok(Object.isFrozen(MOODS))
  assert.ok(Object.isFrozen(MOODS['歪头'].motion[0]))
})

test('moods: toPoses gives pose-player body channels, look and transition length', () => {
  const { MOODS, toPoses } = moods
  const poses = toPoses()
  assert.equal(poses.length, Object.keys(MOODS).length)
  assert.deepEqual(poses.map(pose => pose.name), Object.keys(MOODS))
  assert.notEqual(toPoses(), toPoses())

  for (const pose of poses) {
    assert.equal(typeof pose.name, 'string')
    for (const [id, value] of Object.entries(pose.channels)) {
      assert.ok(POSE_CHANNELS.includes(id), `${pose.name}: pose channel ${id} is not body-only`)
      assert.ok(Number.isFinite(value), `${pose.name}.${id}: non-finite channel value`)
    }
    assert.ok(Number.isFinite(pose.duration) && pose.duration >= 420 && pose.duration <= 600, `${pose.name}: transition out of range`)
    assert.ok(Number.isFinite(pose.look.x) && Number.isFinite(pose.look.y), `${pose.name}: bad look`)
  }

  const tilt = poses.find(pose => pose.name === '歪头')
  assert.deepEqual(tilt.channels, { AngleZ: 18, AngleX: 5 })
  assert.deepEqual(tilt.look, { x: 0, y: 0.2 })

  const shy = poses.find(pose => pose.name === '害羞')
  assert.deepEqual(shy.channels, { AngleY: -12, AngleX: 10, AngleZ: 9 })
  assert.deepEqual(shy.look, { x: -0.6, y: -0.5 })

  // Face-only params must not leak into the pose player.
  assert.deepEqual(poses.find(pose => pose.name === '摸头').channels, {})
  assert.deepEqual(poses.find(pose => pose.name === '摸后融化').channels, { AngleY: -4, AngleZ: 4, LeanInput: -17 })
})

test('VTS: 40 settings, 39 mappings, the eight core pairs are present', () => {
  assert.equal(vtsData.VTS_SETTINGS.length, 40)
  assert.equal(vts.VTS_MAPPINGS.length, 39)
  assert.equal(vtsData.VTS_SETTINGS.filter(setting => setting.input).length, 39, 'only the ParamBreath row is unmapped')

  const breathing = vtsData.VTS_SETTINGS.filter(setting => setting.input === '')
  assert.equal(breathing.length, 1)
  assert.equal(breathing[0].output, 'ParamBreath')
  assert.equal(breathing[0].useBreathing, true)

  const pairs = new Set(vts.VTS_MAPPINGS.map(mapping => `${mapping.input}->${mapping.output}`))
  const core = [
    'FaceAngleX->AngleX', 'FaceAngleX->PositionX',
    'FaceAngleY->AngleY', 'FaceAngleY->PositionY',
    'FaceAngleZ->AngleZ', 'FaceAngleZ->PositionZ',
    'EyeRightX->ParamEyeBallX', 'EyeRightY->ParamEyeBallY',
  ]
  for (const pair of core) assert.ok(pairs.has(pair), `missing VTS mapping ${pair}`)
  assert.ok(core.length >= 5)

  for (const mapping of vts.VTS_MAPPINGS) {
    assert.ok(mapping.input && mapping.output, 'mapping without input/output')
    for (const key of ['inputLow', 'inputHigh', 'outputLow', 'outputHigh', 'smoothing']) {
      assert.ok(Number.isFinite(mapping[key]), `${mapping.name}: ${key} not finite`)
    }
    assert.ok(mapping.smoothing >= 0)
  }
})

test('VTS mapper: range mapping, smoothing, missing inputs, clamp and reset', () => {
  const mapper = vts.createVtsMapper()
  const first = mapper.apply({
    FaceAngleX: 30,
    FaceAngleY: 10,
    FaceAngleZ: -15,
    EyeRightX: 0.6,
    EyeRightY: -0.7,
  }, 1 / 60)
  assert.equal(first.AngleX, 30)
  assert.equal(first.PositionX, 30)
  assert.equal(first.AngleY, 15) // FaceAngleY -20..20 → AngleY -30..30
  assert.equal(first.PositionY, 10) // PositionY uses -30..30
  assert.equal(first.AngleZ, -15)
  assert.equal(first.PositionZ, -15)
  assert.equal(first.ParamEyeBallX, -1) // Eye X is reversed by the author's file
  assert.equal(first.ParamEyeBallY, -1)
  assert.equal(mapper.startedCount, 8)

  // Smoothing is a first-order lag: one frame moves toward, not onto, target.
  const smooth = vts.createVtsMapper()
  smooth.apply({ FaceAngleZ: 0 }, 1 / 60)
  const oneFrame = smooth.apply({ FaceAngleZ: 30 }, 1 / 60)
  assert.ok(oneFrame.AngleZ > 0 && oneFrame.AngleZ < 30, `smoothing overshot: ${oneFrame.AngleZ}`)
  let settled
  for (let frame = 0; frame < 300; frame += 1) settled = smooth.apply({ FaceAngleZ: 30 }, 1 / 60)
  assert.ok(Math.abs(settled.AngleZ - 30) < 1e-3, `did not settle: ${settled.AngleZ}`)

  // Missing inputs leave the previous outputs untouched.
  const before = mapper.values
  assert.deepEqual(mapper.apply({}, 1 / 60), {})
  assert.deepEqual(mapper.values, before)

  // Clamp flags, tested with a synthetic mapping so the author's data stays read-only.
  const clamped = vts.createVtsMapper({
    mappings: [{
      name: 'clamp-test',
      input: 'x',
      inputLow: -10,
      inputHigh: 10,
      output: 'y',
      outputLow: 0,
      outputHigh: 1,
      clampInput: true,
      clampOutput: true,
      smoothing: 0,
    }],
  })
  assert.deepEqual(clamped.apply({ x: 20 }, 0.016), { y: 1 })
  assert.deepEqual(clamped.apply({ x: -20 }, 0.016), { y: 0 })
  assert.deepEqual(clamped.apply({ x: 0 }, 0.016), { y: 0.5 })

  mapper.reset()
  assert.equal(mapper.startedCount, 0)
  assert.deepEqual(mapper.values, {})
})

test('content: nine source files, generated counts, no empty lines or 老大', () => {
  const files = readdirSync(contentDir).filter(name => name.endsWith('.txt')).sort()
  assert.deepEqual(files, CONTENT_FILES.map(kind => `${kind}.txt`).sort())

  const counts = {}
  for (const entry of content.CONTENT) counts[entry.kind] = (counts[entry.kind] || 0) + 1
  assert.deepEqual(counts, { ...EXPECTED_COUNTS })
  assert.equal(content.CONTENT.length, EXPECTED_TOTAL)

  for (const entry of content.CONTENT) {
    assert.deepEqual(Object.keys(entry).sort(), ['condition', 'cue', 'kind', 'name', 'prop', 'seconds', 'text'].sort())
    assert.ok(EXPECTED_COUNTS[entry.kind] !== undefined, `unknown kind ${entry.kind}`)
    assert.ok(entry.name === null || (typeof entry.name === 'string' && entry.name.length > 0), 'bad name')
    assert.ok(typeof entry.text === 'string', 'text must be a string')
    assert.ok(entry.text.length > 0 || entry.cue !== null, 'entry has neither text nor action')
    assert.ok(entry.cue === null || (typeof entry.cue === 'string' && entry.cue.length > 0), 'empty cue')
    assert.ok(entry.prop === null || (typeof entry.prop === 'string' && entry.prop.length > 0), 'empty prop')
    assert.ok(entry.condition === null || (typeof entry.condition === 'string' && entry.condition.length > 0), 'empty condition')
    assert.ok(entry.seconds === null || (Number.isFinite(entry.seconds) && entry.seconds > 0), 'bad seconds')
  }

  for (const kind of CONTENT_FILES) {
    const raw = readFileSync(path.join(contentDir, `${kind}.txt`), 'utf8')
    assert.ok(!raw.includes('老大'), `${kind}.txt still says 老大`)
    assert.ok(!raw.includes('您'), `${kind}.txt still says 您 (should be 主人)`)
    assert.ok(raw.includes('//'), `${kind}.txt lost its comments`)
  }

  const allText = content.CONTENT.map(entry => entry.text).join('\n')
  for (const meme of ['token', '白饭', '服务器']) assert.ok(allText.includes(meme), `missing ${meme} meme`)

  const skits = content.CONTENT.filter(entry => entry.kind === 'skits')
  const skitNames = new Set(skits.map(entry => entry.name))
  assert.equal(skitNames.size, 32)
  assert.ok(skits.some(entry => entry.name === '生日快乐' && entry.condition === '生日'))
  assert.ok(skits.some(entry => entry.name === '跳舞' && entry.cue.includes('剧场摇摆一')))
  assert.deepEqual([...new Set(skits.map(entry => entry.prop).filter(Boolean))].sort(), ['兔牙', '单片眼镜', '钢盆', '黑框眼镜'].sort())

  const events = content.CONTENT.filter(entry => entry.kind === 'events')
  assert.equal(new Set(events.map(entry => entry.name)).size, 39)
  for (const event of ['开工', '完成', '出错', '测试通过']) assert.ok(events.some(entry => entry.name === event), `missing event ${event}`)

  const touches = content.CONTENT.filter(entry => entry.kind === 'touch')
  for (const reaction of ['摸头', '戳脸', '开心', '护裙', '震惊', '心虚', '挨打']) {
    assert.ok(touches.some(entry => entry.name === reaction), `missing touch reaction ${reaction}`)
  }

  const welcome = content.CONTENT.find(entry => entry.kind === 'welcome')
  assert.equal(welcome.name, '欢迎')
  assert.equal(welcome.seconds, 2)
  assert.ok(welcome.text.includes('主人'))
})

test('build-content: running it again is byte-identical', () => {
  const first = readFileSync(contentDataPath)
  runScript('build-content.mjs')
  const second = readFileSync(contentDataPath)
  assert.equal(sha(second), sha(first))
  runScript('build-content.mjs')
  assert.equal(sha(readFileSync(contentDataPath)), sha(second))
})

test('build-vts: running it again is byte-identical when the model file is present', t => {
  if (!existsSync(modelJsonPath)) {
    t.skip('model .vtube.json is not in this checkout')
    return
  }
  const first = readFileSync(vtsDataPath)
  runScript('build-vts.mjs')
  const second = readFileSync(vtsDataPath)
  assert.equal(sha(second), sha(first))
  runScript('build-vts.mjs')
  assert.equal(sha(readFileSync(vtsDataPath)), sha(second))
})
