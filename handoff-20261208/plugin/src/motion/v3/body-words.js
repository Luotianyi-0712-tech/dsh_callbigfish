/**
 * DeepFish body words — the 69 words she puts in 〔〕 plus the 13 combos.
 *
 * Ported line by line from `tmp/deepfish/main/src/FishPet/Body.cs:52-138`
 * (words) and `Body.cs:220-237` (combos). The fields keep the C# names:
 *
 *   word = {
 *     channel  : string | null        // held channel; a later word on the same channel wins
 *     hold     : { [input]: number } | null
 *     overlay  : string | null        // exp3 expression name, e.g. '脸红'
 *     hand     : 'chest' | 'point' | 'grass' | null
 *     handDown : boolean
 *     move     : [{ id, keys }] | null // one-shot tracks, C# keyframe strings
 *     clear    : string[] | null      // channels this word releases
 *     reset    : boolean              // 恢复: release everything
 *   }
 *
 * `hold` keys stay in DeepFish's parameter space (`FaceAngleX/Y/Z`, `LeanInput`,
 * `ParamBrow*`, `ParamMouth*`, `EyeOpen`, `ParamEyeBall*`, `ParamBodyAngle*`…).
 * The VTS layer (`vts-map.js`) converts the head inputs to the rig; gaze/face
 * keys are the same model parameters DeepFish writes directly in Body.cs.
 *
 * Directions are as the viewer sees the screen: positive `FaceAngleX/Z` turn
 * to the screen's left. `where` ('左'/'右'/'上'/'下') flips X/Z and diagonal
 * gaze; `size` scales values; `count` repeats nods/shakes/blinks.
 *
 * `move` strings are built with the same helpers as Body.cs: `Scale`, `Pace`,
 * `Repeat`, plus `Dance`/`Groove` for 摇摆一/二、剧场摇摆、慢摇. Numbers are
 * formatted like C#'s `0.###` (max three decimals, trailing zeros trimmed).
 */

const LONGEST_WAIT = 2.4

/** C# `Number(value.ToString("0.###"))`: at most three decimals, no -0. */
export function formatNumber(value) {
  if (!Number.isFinite(value)) throw new TypeError(`body-words: non-finite keyframe value ${value}`)
  const rounded = Math.round((value + Number.EPSILON) * 1000) / 1000
  if (Object.is(rounded, -0)) return '0'
  return String(rounded)
}

/** C# `Side(where)`: 右 is the viewer's right, i.e. negative. */
function side(where) {
  return where === '右' ? -1 : 1
}

/** C# `Rework`: run every `time:value` key through a transform. */
function rework(keys, change) {
  return keys
    .split(' ')
    .map(key => {
      const [time, value] = key.split(':')
      const [nextTime, nextValue] = change(Number(time), Number(value))
      return `${formatNumber(nextTime)}:${formatNumber(nextValue)}`
    })
    .join(' ')
}

/** C# `Scale`: multiply values, keep times (shared with the body DSL). */
export function scale(keys, by) {
  return rework(keys, (time, value) => [time, value * by])
}

/** C# `Pace`: multiply times, keep values (shared with the body DSL). */
export function pace(keys, by) {
  return rework(keys, (time, value) => [time * by, value])
}

/** C# `End`: the last keyframe's time (shared with the body DSL). */
export function end(keys) {
  return Number(keys.slice(keys.lastIndexOf(' ') + 1).split(':')[0])
}

/** C# `Repeat`: down/back each time, then still (shared with the body DSL). */
export function repeat(times, each, down, back, downValue, backValue, rest) {
  const keys = ['0:0']
  let at = 0
  for (let i = 0; i < times; i += 1) {
    keys.push(`${formatNumber(at + down)}:${formatNumber(downValue)}`)
    keys.push(`${formatNumber(at + back)}:${formatNumber(backValue)}`)
    at += each
  }
  keys.push(`${formatNumber(at + rest)}:0`)
  return keys.join(' ')
}

/** Three-decimal clean-up, the precision the renderer receives. */
function clean(value) {
  return Math.round((value + Number.EPSILON) * 1000) / 1000
}

/** Build one word with the full eight-field shape. */
function word({ channel = null, hold = null, overlay = null, hand = null, handDown = false, move = null, clear = null, reset = false } = {}) {
  const held = hold ? Object.fromEntries(Object.entries(hold).map(([id, value]) => [id, clean(value)])) : null
  return {
    channel,
    hold: held,
    overlay,
    hand,
    handDown,
    move: move ? move.map(([id, keys]) => ({ id, keys })) : null,
    clear,
    reset,
  }
}

/** Normalise the `(opts = {})` envelope. */
function args(opts = {}) {
  return {
    where: opts.where ?? null,
    size: opts.size ?? 1,
    count: opts.count ?? null,
  }
}

/** C# `Look(where, s)` — eyes lead, head follows a little. */
function look(where, s) {
  if (where === '上') return word({ channel: 'gaze', hold: { ParamEyeBallY: 0.6 * s, FaceAngleY: 4 * s } })
  if (where === '下') return word({ channel: 'gaze', hold: { ParamEyeBallY: -0.6 * s, FaceAngleY: -5 * s } })
  const turn = side(where)
  return word({ channel: 'gaze', hold: { ParamEyeBallX: 0.75 * s * turn, FaceAngleX: 7 * s * turn } })
}

/**
 * A dance: each beat turns her body one way, her head the other, arrives 0.14 s
 * later and traces a small arch (Body.cs `Dance`). `gaps` are the beat lengths;
 * `dip` makes two same-side beats bounce halfway between them.
 */
function dance(size, beats, hits, dip, stretch = 1) {
  const gaps = beats.map(beat => (beat / 0.7) * stretch)
  const headLag = 0.14
  const times = [gaps[0] / 2]
  for (let i = 1; i < hits.length; i += 1) times[i] = times[i - 1] + (gaps[i - 1] + gaps[i]) / 2
  const total = gaps.reduce((sum, gap) => sum + gap, 0)

  const track = (amount, extra, at, lag = 0) => {
    const keys = [[0, 0]]
    for (let i = 0; i < hits.length; i += 1) {
      keys.push([times[i] + lag, at(i) * amount])
      if (i + 1 < hits.length && dip && Math.sign(hits[i]) === Math.sign(hits[i + 1])) {
        keys.push([(times[i] + times[i + 1]) / 2 + lag, at(i) * amount * extra])
      }
    }
    keys.push([total + lag, 0])
    return keys.map(([time, value]) => `${formatNumber(time)}:${formatNumber(value * size)}`).join(' ')
  }

  const arch = (high, low, lag = 0) => {
    const keys = [[0, 0]]
    for (let i = 0; i < hits.length; i += 1) {
      keys.push([times[i] + lag, low])
      if (i + 1 < hits.length) {
        keys.push([(times[i] + times[i + 1]) / 2 + lag, Math.sign(hits[i]) === Math.sign(hits[i + 1]) ? high * 0.25 : high])
      }
    }
    keys.push([total + lag, 0])
    return keys.map(([time, value]) => `${formatNumber(time)}:${formatNumber(value * size)}`).join(' ')
  }

  return [
    ['ParamBodyAngleX', track(13, 0.55, i => hits[i])],
    ['ParamBodyAngleZ', track(6.5, 0.55, i => hits[i])],
    ['ViewRoll', track(2.5, 0.55, i => hits[i])],
    ['ViewX', track(0.02, 0.55, i => hits[i])],
    ['FaceAngleX', track(-19, 0.55, i => hits[i], headLag)],
    ['FaceAngleZ', track(-8, 0.55, i => hits[i], headLag)],
    ['FaceAngleY', arch(9.5, -4.5, headLag)],
  ]
}

/**
 * The second dance (Body.cs `Groove`): each beat tilts her head, follows with
 * her face, shrugs the same-side shoulder and bounces the whole figure.
 */
function groove(size, beats, hits, stretch = 1) {
  const gaps = beats.map(beat => (beat / 0.7) * stretch)
  const times = [gaps[0] / 2]
  for (let i = 1; i < hits.length; i += 1) times[i] = times[i - 1] + (gaps[i - 1] + gaps[i]) / 2
  const total = gaps.reduce((sum, gap) => sum + gap, 0)
  const again = i => i > 0 && Math.sign(hits[i]) === Math.sign(hits[i - 1])

  const line = (amount, lag = 0, back = 0.45) => {
    const keys = [[0, 0]]
    for (let i = 0; i < hits.length; i += 1) {
      keys.push([times[i] + lag, hits[i] * amount * (again(i) ? 1.15 : 1)])
      if (i + 1 < hits.length && Math.sign(hits[i]) === Math.sign(hits[i + 1])) {
        keys.push([(times[i] + times[i + 1]) / 2 + lag, hits[i] * amount * back])
      }
    }
    keys.push([total + lag, 0])
    return keys.map(([time, value]) => `${formatNumber(time)}:${formatNumber(value * size)}`).join(' ')
  }

  const bounce = (down, up, lag = 0) => {
    const keys = [[0, 0]]
    for (let i = 0; i < hits.length; i += 1) {
      keys.push([times[i] + lag, down * Math.abs(hits[i])])
      if (i + 1 < hits.length) {
        keys.push([(times[i] + times[i + 1]) / 2 + lag, (up * (Math.abs(hits[i]) + Math.abs(hits[i + 1]))) / 2])
      }
    }
    keys.push([total + lag, 0])
    return keys.map(([time, value]) => `${formatNumber(time)}:${formatNumber(value * size)}`).join(' ')
  }

  return [
    ['FaceAngleZ', line(21, 0.06)],
    ['FaceAngleX', line(9, 0.1)],
    ['FaceAngleY', bounce(-4, 3, 0.05)],
    ['ShoulderYy', line(14)],
    ['ShoulderX', line(10)],
    ['ParamBodyAngleZ', line(5)],
    ['ParamBodyAngleX', line(4)],
    ['ViewRoll', line(1.2)],
    ['ViewY', bounce(-0.008, 0.004)],
  ]
}

const ALTERNATE_12 = [1, -1, 1, -1, 1, -1, 1, -1, 1, -1, 1, -1]
const ALTERNATE_6 = [1, -1, 1, -1, 1, -1]
const danceBeats = count => Array.from({ length: count }, () => 0.45)
const grooveBeats = count => Array.from({ length: count }, () => (0.4 * 8) / 6)

/**
 * Body.cs:52-138. Exactly 69 keys (including both `＞＜` and the ASCII `><`).
 * The functions take `{ where, size, count }`; size defaults to 1.
 */
export const WORDS = Object.freeze({
  '歪头': (opts) => {
    const { where, size } = args(opts)
    return word({ channel: 'tilt', hold: { FaceAngleZ: 16 * size * side(where) } })
  },
  '转头': (opts) => {
    const { where, size } = args(opts)
    return word({ channel: 'turn', hold: { FaceAngleX: 20 * size * side(where) } })
  },
  '低头': (opts) => {
    const { size } = args(opts)
    return word({ channel: 'pitch', hold: { FaceAngleY: -14 * size } })
  },
  '抬头': (opts) => {
    const { size } = args(opts)
    return word({ channel: 'pitch', hold: { FaceAngleY: 12 * size } })
  },
  '正视': () => word({ clear: ['tilt', 'turn', 'pitch', 'gaze'] }),
  '前倾': (opts) => {
    const { size } = args(opts)
    return word({ channel: 'lean', hold: { LeanInput: -14 * size } })
  },
  '后仰': (opts) => {
    const { size } = args(opts)
    return word({ channel: 'lean', hold: { LeanInput: 9 * size } })
  },
  '站直': () => word({ clear: ['lean'] }),
  // Her eyes lead and her head follows a little, the way people look aside.
  '看过来': () => word({ clear: ['gaze'] }),
  '看你': () => word({ clear: ['gaze'] }),
  '看左边': (opts) => look('左', args(opts).size),
  '看右边': (opts) => look('右', args(opts).size),
  '看上面': (opts) => look('上', args(opts).size),
  '看下面': (opts) => look('下', args(opts).size),
  '睁大': (opts) => {
    const { size } = args(opts)
    return word({ channel: 'eyes', hold: { EyeOpen: 1 + 0.35 * size } })
  },
  '半睁': (opts) => {
    const { size } = args(opts)
    return word({ channel: 'eyes', hold: { EyeOpen: 1 - 0.55 * size } })
  },
  '闭眼': () => word({ channel: 'eyes', hold: { EyeOpen: 0 } }),
  // EyeSmile shows only on closing lids.
  '眯眼笑': () => word({ channel: 'eyes', hold: { EyeOpen: 0, EyeSmile: 1 } }),
  '笑眼': () => word({ channel: 'eyes', hold: { EyeOpen: 0.45, EyeSmile: 1 } }),
  '斜眼': (opts) => {
    const { size } = args(opts)
    return word({ channel: 'eyes', hold: { REyeSquint: 0.9 * size, LEyeSquint: 0.9 * size, EyeOpen: 0.7 } })
  },
  '眨单眼': () => word({ channel: 'eyes', hold: { ParamEyeLOpen: 0, EyeSmile: 1 } }),
  '单眨眼': () => word({ move: [['ParamEyeLOpen', '0:0 .2:-1 2.2:-1 2.35:0']] }),
  // 笑眼状态下的单眨眼：先摆笑眼，再让一只眼皮闭一下、同时向左歪一下头。
  '快眨单眼': () => word({
    channel: 'eyes',
    hold: { EyeOpen: 0.45, EyeSmile: 1 },
    move: [
      ['ParamEyeLOpen', '0:0 .14:-1 .6:-1 .8:0'],
      ['FaceAngleZ', '0:0 .14:12 .6:12 .8:0'],
    ],
  }),
  // 单眼眨一下、闭眼停 0.6 秒（欢迎收尾用）。
  '单左眨眼': () => word({ move: [['ParamEyeLOpen', '0:0 .12:-1 .72:-1 .85:0']] }),
  // 只把眼睛收回默认：睁开、笑眼关掉；嘴和身子都不动。
  '默认眼': () => word({ channel: 'eyes', hold: { EyeOpen: 1, EyeSmile: 0 } }),
  '挑眉': (opts) => {
    const { size } = args(opts)
    return word({ channel: 'brows', hold: { ParamBrowLY: 0.6 * size, ParamBrowRY: 0.6 * size, BrowInnerUp: 0.4 * size } })
  },
  '皱眉': (opts) => {
    const { size } = args(opts)
    return word({
      channel: 'brows',
      hold: { ParamBrowLY: -0.8 * size, ParamBrowRY: -0.8 * size, ParamBrowLAngle: -size, ParamBrowRAngle: -size },
    })
  },
  '八字眉': (opts) => {
    const { size } = args(opts)
    return word({ channel: 'brows', hold: { BrowInnerUp: size, ParamBrowLAngle: 0.6 * size, ParamBrowRAngle: 0.6 * size } })
  },
  '微笑': (opts) => word({ channel: 'mouth', hold: { ParamMouthForm: args(opts).size } }),
  '大笑': (opts) => {
    const { size } = args(opts)
    return word({ channel: 'mouth', hold: { ParamMouthForm: 1, ParamMouthOpenY: 0.6 * size, JawOpen: 0.3 * size } })
  },
  '坏笑': (opts) => {
    const { where, size } = args(opts)
    return word({ channel: 'mouth', hold: { ParamMouthForm: 1, MouthX: 0.6 * size * side(where) } })
  },
  '瘪嘴': (opts) => word({ channel: 'mouth', hold: { ParamMouthForm: -args(opts).size } }),
  '张嘴': (opts) => {
    const { size } = args(opts)
    return word({ channel: 'mouth', hold: { ParamMouthOpenY: 0.7 * size, JawOpen: 0.4 * size, MouthFunnel: 0.3 } })
  },
  '嘟嘴': () => word({ channel: 'mouth', hold: { MouthFunnel: 0.7, Mouthpucker: 1, ParamMouthForm: -0.4 } }),
  '鼓腮': () => word({ channel: 'mouth', hold: { CheeckPuff: 1 } }),
  '抿嘴': () => word({ channel: 'mouth', hold: { MouthPressLipOpen: -1, ParamMouthForm: -0.5 } }),
  '吐舌': () => word({ channel: 'mouth', hold: { TongueOut: 1, ParamMouthOpenY: 0.35 } }),
  '脸红': () => word({ overlay: '脸红' }),
  '黑脸': () => word({ overlay: '黑脸' }),
  '冷汗': () => word({ overlay: '流冷汗' }),
  '眼泪': () => word({ overlay: '流泪' }),
  '爱心眼': () => word({ overlay: '爱心眼' }),
  '圈圈眼': () => word({ overlay: '圈圈眼' }),
  // 加载：脸上转圈的“加载中”小图标（原版表情）。
  '加载': () => word({ overlay: '加载' }),
  '＞＜': () => word({ overlay: '＞＜' }),
  '><': () => word({ overlay: '＞＜' }),
  '屑屑眼': () => word({ overlay: '屑屑眼' }),
  '抚胸': () => word({ hand: 'chest' }),
  '竖手指': () => word({ hand: 'point' }),
  '狗尾草': () => word({ hand: 'grass' }),
  '放下手': () => word({ handDown: true }),
  // Small things that come and go: how many and how fast is most of what they say.
  '点头': (opts) => {
    const { size, count } = args(opts)
    return word({ move: [['FaceAngleY', scale(repeat(count ?? 2, 0.46, 0.17, 0.4, -10, 1, 0.14), size)]] })
  },
  '摇头': (opts) => {
    const { size, count } = args(opts)
    return word({ move: [['FaceAngleX', scale(repeat(count ?? 2, 0.56, 0.17, 0.45, -11, 11, 0.22), size)]] })
  },
  '眨眼': (opts) => {
    const { count } = args(opts)
    return word({ move: [['EyeOpen', repeat(count ?? 1, 0.22, 0.07, 0.16, -1, 0, 0)]] })
  },
  '瞟一眼': (opts) => {
    const { where, size } = args(opts)
    const upDown = where === '上' || where === '下'
    if (upDown) {
      return word({ move: [['ParamEyeBallY', scale('0:0 .12:.7 .55:.7 .8:0', size * (where === '上' ? 1 : -1))]] })
    }
    return word({ move: [['ParamEyeBallX', scale('0:0 .12:.85 .55:.85 .8:0', size * side(where))]] })
  },
  '挑一下眉': (opts) => {
    const { size } = args(opts)
    return word({
      move: [
        ['ParamBrowLY', scale('0:0 .1:.7 .45:.7 .7:0', size)],
        ['ParamBrowRY', scale('0:0 .1:.7 .45:.7 .7:0', size)],
        ['BrowInnerUp', scale('0:0 .1:.5 .45:.5 .7:0', size)],
      ],
    })
  },
  '歪一下头': (opts) => {
    const { where, size } = args(opts)
    return word({ move: [['FaceAngleZ', scale('0:0 .2:12 .6:12 .9:0', size * side(where))]] })
  },
  '晃头': (opts) => {
    const { size } = args(opts)
    return word({ move: [['FaceAngleZ', scale('0:0 .3:-10 .7:10 1.1:-8 1.5:6 2:0', size)]] })
  },
  // 慢慢地左右歪头：左→右→左→回正，最后慢慢停下（摸头彩蛋第 1 句用）。
  '慢歪头': (opts) => {
    const { size } = args(opts)
    return word({ move: [['FaceAngleZ', scale('0:0 1:8 2.2:-8 3.4:6 4.6:0', size)]] })
  },
  '缩一下': (opts) => {
    const { size } = args(opts)
    return word({
      move: [
        ['ViewSquash', scale('0:0 .08:.05 .3:.01 .6:0', size)],
        ['FaceAngleY', scale('0:0 .08:-8 .6:0', size)],
      ],
    })
  },
  '叹气': () => word({
    move: [
      ['LeanInput', '0:0 .8:5 1.8:-7 2.8:-6 3.5:0'],
      ['FaceAngleY', '0:0 .8:7 1.8:-9 2.8:-8 3.5:0'],
      ['ViewSquash', '0:0 .8:-.02 1.2:-.02 1.9:.03 2.8:.025 3.5:0'],
      ['EyeOpen', '0:0 .8:-.2 1.8:-.6 2.8:-.55 3.5:0'],
      ['MouthFunnel', '0:0 1.1:0 1.4:.9 2.2:.6 2.6:0'],
      ['ParamMouthOpenY', '0:0 1.1:0 1.4:.3 2.2:.12 2.6:0'],
    ],
  }),
  // A jump is for being startled only: the same one as when her tail is touched.
  '吓一跳': (opts) => {
    const { size } = args(opts)
    return word({
      move: [
        ['ViewY', scale('0:0 .06:0 .2:.06 .4:0', size)],
        ['ViewSquash', scale('0:0 .06:.06 .18:-.05 .4:.05 .6:0', size)],
        ['EyeOpen', scale('0:0 .08:.35 .8:.3 1.2:0', size)],
        ['BrowInnerUp', scale('0:0 .08:.9 1:.6 1.4:0', size)],
      ],
    })
  },
  '恢复': () => word({ reset: true }),
  // 跳舞：身体左右转，头往相反方向转，头走小拱形。只在 skits.txt 的「跳舞」里用。
  '摇摆一': (opts) => {
    const { size } = args(opts)
    return word({ move: dance(size, danceBeats(12), ALTERNATE_12, false) })
  },
  '摇摆二': (opts) => {
    const { size } = args(opts)
    return word({ move: groove(size, grooveBeats(6), ALTERNATE_6) })
  },
  // 小剧场「跳舞」专用：幅度 -30%、速度放慢 30%，每拍拉长到 1/0.7 倍。
  '剧场摇摆一': (opts) => {
    const { size } = args(opts)
    return word({ move: dance(size * 0.7, danceBeats(12), ALTERNATE_12, false, 1 / 0.7) })
  },
  '剧场摇摆二': (opts) => {
    const { size } = args(opts)
    return word({ move: groove(size * 0.7, grooveBeats(6), ALTERNATE_6, 1 / 0.7) })
  },
  // 慢摇：不改拍子和总长，越摇越慢越小，渐渐停下。
  '慢摇': (opts) => {
    const { size } = args(opts)
    return word({ move: groove(size, [0.7, 0.9, 1.1], [1, -0.7, 0.4]) })
  },
  '左右张望': (opts) => {
    const { size } = args(opts)
    return word({
      move: [
        ['ParamEyeBallX', scale('0:0 .15:.8 .75:.8 1:-.8 1.6:-.8 1.9:0', size)],
        ['FaceAngleX', scale('0:0 .15:8 .75:8 1:-8 1.6:-8 1.9:0', size)],
      ],
    })
  },
})

/**
 * Body.cs:220-237. A combo expands to base tokens exactly as C# stores them;
 * modifiers (`微/大/快/慢`), directions (`:左/:右`), repeats (`×2`) and the
 * leading `-` (release) are part of the token and are handled by the body DSL.
 */
export const COMBOS = Object.freeze({
  '高兴': ['张嘴', '眯眼笑', '晃头'],
  '偷笑': ['坏笑', '瞟一眼:左', '眯眼笑'],
  '傻眼': ['睁大', '张嘴', '冷汗', '快眨眼×2'],
  '无语': ['斜眼', '抿嘴', '微摇头'],
  '得瑟': ['屑屑眼', '晃头', '后仰'],
  '抓狂': ['皱眉', '＞＜', '张嘴', '快摇头×3'],
  '犯困': ['半睁', '低头', '张嘴', '慢眨眼×2'],
  '感动': ['八字眉', '眼泪', '抚胸', '微笑'],
  '害怕': ['缩一下', '冷汗', '八字眉', '后仰'],
  '鬼点子': ['挑眉', '坏笑', '竖手指'],
  '撒娇': ['嘟嘴', '歪头', '八字眉', '慢眨眼'],
  '得救': ['睁大', '抬头', '微笑', '叹气'],
  '警觉': ['正视', '站直', '皱眉', '看左边'],
})

export const WORD_COUNT = 69
export const COMBO_COUNT = 13

/** Longest a cue may make her words wait (Body.cs `LongestWait`). */
export const LONGEST_WAIT_SECONDS = LONGEST_WAIT

/** Words whose moves keep their own speed whatever the sentence does. */
export const REFLEX_WORDS = Object.freeze(['吓一跳', '眨眼', '缩一下', '快眨单眼'])

/** Everything `Words` knows, in declaration order (useful for lexer tests). */
export const WORD_NAMES = Object.freeze(Object.keys(WORDS))
