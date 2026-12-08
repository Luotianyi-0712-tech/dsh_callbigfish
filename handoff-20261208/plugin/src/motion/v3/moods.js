/**
 * DeepFish moods — the 36 face/body recipes she plays by herself or when
 * touched, plus the two idle moods the owner asked for (`curious`, `focus`).
 *
 * Ported from `tmp/deepfish/main/src/FishPet/Behavior.cs:25-77` (the `Moods`
 * dictionary) and `Behavior.cs:80-82` (the idle/sleepy lists). Values are kept
 * as authored: `expressions` are exp3 names, `params` are DeepFish parameter
 * names in the same order as C#, `seconds` is how long the mood holds, and
 * `motion` is the list of one-shot keyframe tracks.
 *
 * `gesture` is translated from the C# motion3 pairs to the hand lane's three
 * holds: `chest` (默认手切举手), `point` (竖手指切出来动画), `grass`
 * (狗尾草切换出来). `pushed` means the side-sensitive channels mirror when
 * she is touched from the other side (Behavior.cs `Sided`).
 *
 * `toPoses()` is the bridge to `pose-player.js`: it turns each mood into
 * `{ name, channels, duration, look }` where `channels` only contains the
 * body axes the pose player owns (`AngleX/Y/Z`, `LeanInput`). Face params stay
 * with the expression layer, and the `FaceAngle* → Position*` coupling stays
 * with the VTS layer; do not bake either into poses.
 */

/** Recursively freeze the authored data so runtime code cannot mutate it. */
function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value)
    for (const child of Object.values(value)) deepFreeze(child)
  }
  return value
}

/** Build one mood, omitting optional fields exactly like the C# record defaults. */
function mood(expressions, params, seconds, motion, gesture = null, pushed = false) {
  const item = {
    expressions,
    params,
    seconds,
    motion: (motion || []).map(([id, keys]) => ({ id, keys })),
  }
  if (gesture) item.gesture = gesture
  if (pushed) item.pushed = true
  return item
}

/** Hand-lane hold for the three motion3 pairs used by moods. */
const CHEST = 'chest'
const POINT = 'point'
const GRASS = 'grass'

export const MOODS = deepFreeze({
  '问候': mood([], { EyeSmile: 1, ParamMouthForm: 1 }, 4.4, [
    ['FaceAngleZ', '0:0 .5:7 1:5 1.5:0 3.4:0 3.8:7 4.4:0'],
    ['LeanInput', '0:0 1.1:0 1.7:-11 2.6:-11 3.3:0'],
    ['FaceAngleY', '0:0 1.1:0 1.7:-19 2.2:-17 2.6:-19 3.3:0'],
    ['ViewSquash', '0:0 1.1:0 1.7:.04 2.6:.04 3.3:0'],
    ['EyeOpen', '0:0 1.2:0 1.6:-1 2.7:-1 3.1:0 4.4:0'],
  ]),
  '告别': mood([], { EyeSmile: 1, ParamMouthForm: 1 }, 3, [
    ['FaceAngleZ', '0:0 .4:6 .8:0'],
    ['LeanInput', '0:0 .7:0 1.3:-12 2.6:-12 3:0'],
    ['FaceAngleY', '0:0 .7:0 1.3:-19 2.6:-19 3:0'],
    ['ViewSquash', '0:0 .7:0 1.3:.04 2.6:.04 3:0'],
    ['EyeOpen', '0:0 .8:0 1.2:-1 2.6:-1 3:0'],
  ], CHEST),
  '落地': mood(['圈圈眼'], { BrowInnerUp: 0.6, ParamMouthOpenY: 0.2 }, 1.25, [
    ['ViewSquash', '0:0 .1:.06 .3:-.02 .5:.015 .75:0'],
    ['FaceAngleY', '0:0 .1:-10 .75:0'],
    ['FaceAngleX', '0:0 .5:0 .65:-8 .8:8 .95:-6 1.1:4 1.3:0'],
    ['EyeOpen', '0:0 1.15:0 1.25:-1 1.4:0'],
  ]),
  '害羞': mood(['脸红'], { FaceAngleY: -12, FaceAngleX: 10, FaceAngleZ: 9, ParamEyeBallX: -0.6, ParamEyeBallY: -0.5, MouthPressLipOpen: 0.6 }, 3, [
    ['FaceAngleZ', '0:0 .5:2 1:-1 1.6:2 2.2:-1 3:0'],
    ['ViewSquash', '0:0 .4:.02 2.4:.02 3:0'],
  ]),
  '生气': mood(['黑脸'], { CheeckPuff: 1, ParamBrowLY: -0.8, ParamBrowRY: -0.8, ParamBrowLAngle: -1, ParamBrowRAngle: -1, FaceAngleX: -14, FaceAngleY: -6 }, 3, [
    ['FaceAngleX', '0:0 .15:-8 .3:6 .45:-5 .6:3 .8:0'],
    ['ViewSquash', '0:0 .08:.04 .25:0 1:0'],
    ['LeanInput', '0:0 .2:8 1.6:6 2.2:0'],
  ]),
  '得意': mood([], { REyeSquint: 0.8, LEyeSquint: 0.8, ParamMouthForm: 1, MouthX: 0.5, FaceAngleY: 10, FaceAngleZ: 12 }, 3, [
    ['FaceAngleX', '0:0 .5:3 1.2:-2 1.9:3 3:0'],
    ['LeanInput', '0:0 .35:6 2.4:5 3:0'],
  ]),
  '委屈': mood(['流泪'], { BrowInnerUp: 1, Mouthpucker: 1, FaceAngleY: -10, FaceAngleZ: -6 }, 3, [
    ['ViewSquash', '0:0 .4:.03 2.4:.025 3:0'],
    ['FaceAngleX', '0:0 .4:-3 .9:2 1.4:-3 1.9:2 3:0'],
  ]),
  '开心': mood([], { EyeSmile: 1, EyeOpen: 0, ParamMouthForm: 1, ParamMouthOpenY: 0.5, FaceAngleY: 6 }, 3, [
    ['FaceAngleZ', '0:0 .3:-10 .7:10 1.1:-8 1.5:6 2:0'],
    ['FaceAngleY', '0:0 .3:6 .7:2 1.1:6 1.5:2 2:0'],
  ], CHEST),
  '心虚': mood(['流冷汗'], { ParamEyeBallX: 0.8, ParamEyeBallY: 0.3, MouthX: 0.6, ParamMouthForm: -0.5, FaceAngleX: 14, FaceAngleY: -8 }, 3, [
    ['FaceAngleZ', '0:0 .3:-4 .6:2 .9:-3 1.2:2 1.5:-2 2:0'],
    ['ViewSquash', '0:0 .3:.03 2:.02 2.6:0'],
    ['LeanInput', '0:0 .3:6 2:5 2.6:0'],
  ], null, true),
  '震惊': mood(['圈圈眼'], { ParamMouthOpenY: 0.8, JawOpen: 0.5, FaceAngleX: -16, FaceAngleY: -8, ParamEyeBallX: -0.6, ParamEyeBallY: -0.5 }, 3, [
    ['ViewSquash', '0:0 .06:.06 .18:-.05 .4:.05 .6:0'],
    ['ViewY', '0:0 .06:0 .2:.06 .4:0'],
    ['FaceAngleY', '0:0 .2:16 .5:4 1.4:0'],
  ], null, true),
  '思考': mood([], { ParamEyeBallY: 0.7, ParamEyeBallX: 0.4, FaceAngleZ: 12, FaceAngleY: 6, BrowInnerUp: 0.6 }, 6, [
    ['FaceAngleX', '0:0 .6:4 1.4:2 2.2:5 3:0'],
  ], POINT),
  '摸头': mood(['脸红'], { EyeSmile: 0.9, ParamMouthForm: 1 }, 3, [
    ['FaceAngleY', '0:0 .25:-18 .7:-12 1.1:-19 1.5:-12 1.9:-16 2.4:0'],
    ['FaceAngleZ', '0:0 .5:14 1.1:-14 1.7:14 2.4:0'],
    ['ViewRoll', '0:0 .5:2 1.1:-2 1.7:2 2.4:0'],
    ['ViewSquash', '0:0 .25:.05 1.9:.04 2.4:0'],
  ]),
  '戳脸': mood(['＞＜'], { CheeckPuff: 0.8, FaceAngleX: 14, FaceAngleZ: 8 }, 3, [
    ['FaceAngleX', '0:0 .08:12 .3:6 1.2:0'],
    ['FaceAngleY', '0:0 .08:-6 .4:-2 1.2:0'],
    ['ViewSquash', '0:0 .06:.04 .25:0 1.2:0'],
  ], null, true),
  '挨打': mood(['钢盆', '流冷汗'], { ParamMouthForm: -0.6, FaceAngleY: -12 }, 4, [
    ['ViewSquash', '0:0 .09:.11 .3:.02 .5:.05 .75:.01 1.4:0'],
    ['FaceAngleZ', '0:0 .15:10 .4:-8 .65:6 .9:-4 1.2:2 1.6:0'],
    ['FaceAngleY', '0:0 .1:-12 .5:-4 1.6:0'],
  ]),
  '护裙': mood(['黑脸', '脸红'], { CheeckPuff: 0.8, ParamBrowLY: -0.6, ParamBrowRY: -0.6, FaceAngleX: -16, FaceAngleY: -8, ParamEyeBallX: 0.5 }, 3, [
    ['FaceAngleZ', '0:0 .2:-12 .5:-7 1.6:-8 2.8:0'],
    ['ViewSquash', '0:0 .12:.05 .35:.01 2.8:0'],
    ['LeanInput', '0:0 .3:5 2.2:4 2.8:0'],
  ], CHEST),
  // 亲密度满档时戳裙子：脸红、眼冒爱心，低着头扭扭捏捏地左右晃。
  '娇羞': mood(['脸红', '爱心眼'], { EyeSmile: 0.7, MouthPressLipOpen: 0.5, ParamMouthForm: 0.6, FaceAngleY: -10, ParamEyeBallX: -0.5, ParamEyeBallY: -0.4, BrowInnerUp: 0.7 }, 4.2, [
    ['FaceAngleZ', '0:0 .4:-9 .9:6 1.4:-8 1.9:5 2.4:-7 2.9:4 3.5:-3 4.2:0'],
    ['FaceAngleX', '0:0 .4:-6 .9:4 1.4:-6 1.9:4 2.4:-5 2.9:3 4.2:0'],
    ['LeanInput', '0:0 .3:-4 .9:3 1.4:-4 1.9:3 2.4:-3 3:2 4.2:0'],
    ['ViewSquash', '0:0 .3:.03 3.6:.025 4.2:0'],
  ]),
  '娇羞前倾': mood(['脸红'], { EyeSmile: 0.6, MouthPressLipOpen: 0.4, ParamMouthForm: 0.6, BrowInnerUp: 0.5, FaceAngleZ: 7 }, 4, [
    ['LeanInput', '0:0 .45:-14 3.4:-13 4:0'],
    ['FaceAngleY', '0:0 .45:-7 3.4:-6 4:0'],
    ['FaceAngleZ', '0:0 .8:3 1.6:-2 2.4:3 3.2:-1 4:0'],
    ['ViewSquash', '0:0 .45:.02 3.4:.02 4:0'],
  ]),
  '娇羞抚胸': mood(['脸红'], { EyeOpen: 0.45, EyeSmile: 1, ParamMouthForm: 0.8, BrowInnerUp: 0.6, FaceAngleZ: -6 }, 4.2, [
    ['LeanInput', '0:0 .5:-21 3.5:-20 4.2:0'],
    ['FaceAngleY', '0:0 .5:-10 3.5:-9 4.2:0'],
    ['ViewSquash', '0:0 .5:.03 3.5:.03 4.2:0'],
    ['FaceAngleZ', '0:0 1:-2 2:2 3:-2 4.2:0'],
  ], CHEST),
  '张望': mood([], {}, 3.4, [
    ['FaceAngleX', '0:0 .5:24 .8:22 1.1:25 1.3:24 1.9:-22 2.2:-20 2.5:-23 2.7:-22 3.3:0'],
    ['FaceAngleY', '0:0 .5:4 1.3:3 1.9:5 2.7:3 3.3:0'],
  ]),
  '哼歌': mood([], { EyeSmile: 1, EyeOpen: 0, ParamMouthForm: 1 }, 3.4, [
    ['FaceAngleZ', '0:0 .6:14 1.4:-14 2.2:14 3.2:0'],
    ['FaceAngleX', '0:0 .6:4 1.4:-4 2.2:4 3.2:0'],
    ['FaceAngleY', '0:0 .3:3 .6:0 1:3 1.4:0 1.8:3 2.2:0 3.2:0'],
  ]),
  '打哈欠': mood([], {}, 3.6, [
    ['EyeOpen', '0:0 .5:-.5 .9:-1 2.3:-1 2.7:-.45 3.1:-.4 3.6:0'],
    ['ParamMouthOpenY', '0:0 .5:.4 1:1 2.1:1 2.6:0'],
    ['JawOpen', '0:0 .5:.3 1:1 2.1:1 2.6:0'],
    ['BrowInnerUp', '0:0 .8:.9 2.1:.9 2.7:0'],
    ['FaceAngleY', '0:0 .9:12 2.1:14 2.8:-3 3.6:0'],
    ['FaceAngleZ', '0:0 .9:7 2.1:9 3.2:0'],
    ['LeanInput', '0:0 .9:7 2.1:8 3:0'],
    ['ViewSquash', '0:0 .9:-.025 2.1:-.03 2.6:.015 3.1:0'],
  ]),
  '打瞌睡': mood([], {}, 5.2, [
    ['EyeOpen', '0:0 .8:-.45 1.6:-.7 2.4:-.9 3:-1 3.15:0 3.9:0 4:-1 4.1:0 4.25:-1 4.35:0 5.2:0'],
    ['FaceAngleY', '0:0 1:-4 2:-9 2.8:-15 3:-17 3.2:5 3.6:0 5.2:0'],
    ['FaceAngleZ', '0:0 1.5:5 3:9 3.25:0 5.2:0'],
    ['ViewSquash', '0:0 1.5:.01 3:.025 3.15:-.02 3.4:.01 3.7:0'],
    ['ViewY', '0:0 3.05:0 3.2:.02 3.45:0'],
    ['BrowInnerUp', '0:0 3.05:0 3.25:.9 4.3:.6 5.2:0'],
    ['FaceAngleX', '0:0 3.4:0 3.8:12 4.4:-10 5:0'],
  ], null, true),
  '歪头': mood([], { FaceAngleZ: 18, FaceAngleX: 5, BrowInnerUp: 0.6, ParamBrowLY: 0.4, ParamBrowRY: 0.4, ParamEyeBallY: 0.2 }, 5.2, [
    ['FaceAngleZ', '0:0 .25:4 .5:0'],
    ['EyeOpen', '0:0 1.1:0 1.2:-1 1.32:0 1.48:-1 1.6:0 3.2:0'],
  ], null, true),
  '发呆': mood([], {}, 4.6, [
    ['EyeOpen', '0:0 .9:-.45 3.1:-.5 3.25:-1 3.4:0 4.6:0'],
    ['ParamEyeBallY', '0:0 .9:.45 3.1:.45 3.4:0'],
    ['ParamMouthOpenY', '0:0 1:.3 3.1:.3 3.3:0'],
    ['JawOpen', '0:0 1:.18 3.1:.18 3.3:0'],
    ['FaceAngleY', '0:0 1:-3 3.1:-4 3.35:3 3.8:0'],
    ['FaceAngleX', '0:0 3.2:0 3.35:-7 3.55:6 3.75:-3 4:0'],
    ['ViewSquash', '0:0 1:.015 3.1:.015 3.35:0'],
  ]),
  '叹气': mood([], {}, 3.6, [
    ['LeanInput', '0:0 .8:5 1.8:-7 2.8:-6 3.5:0'],
    ['FaceAngleY', '0:0 .8:7 1.8:-9 2.8:-8 3.5:0'],
    ['ViewSquash', '0:0 .8:-.02 1.2:-.02 1.9:.03 2.8:.025 3.5:0'],
    ['EyeOpen', '0:0 .8:-.2 1.8:-.6 2.8:-.55 3.5:0'],
    ['ParamMouthOpenY', '0:0 1.1:0 1.4:.3 2.2:.12 2.6:0'],
    ['MouthFunnel', '0:0 1.1:0 1.4:.9 2.2:.6 2.6:0'],
    ['BrowInnerUp', '0:0 1:.6 2.8:.6 3.5:0'],
  ]),
  // 鼠标在她身上停了几秒时的小反应；摸头松手后按摸了多久分三档。
  '摸后失落': mood(['脸红'], { BrowInnerUp: 0.7, MouthPressLipOpen: 0.3, ParamMouthForm: -0.1, ParamEyeBallY: -0.4, FaceAngleY: -5, FaceAngleZ: 4 }, 3.4, [
    ['FaceAngleZ', '0:0 .5:3 1.3:-2 2.1:3 3.4:0'],
    ['ViewSquash', '0:0 .3:.01 2.8:.01 3.4:0'],
  ]),
  '摸后不舍': mood(['脸红'], { EyeSmile: 0.45, BrowInnerUp: 0.9, MouthPressLipOpen: 0.5, ParamMouthForm: 0.2, ParamEyeBallY: -0.45, FaceAngleY: -8, FaceAngleZ: 7 }, 4, [
    ['LeanInput', '0:0 .5:-9 3.3:-8 4:0'],
    ['FaceAngleZ', '0:0 .7:3 1.5:-3 2.3:3 3.1:-2 4:0'],
    ['ViewSquash', '0:0 .4:.02 3.4:.02 4:0'],
  ]),
  '摸后腻歪': mood(['脸红'], { EyeSmile: 0.6, ParamMouthForm: 1, MouthPressLipOpen: 0.4, BrowInnerUp: 0.6, FaceAngleY: -6, FaceAngleZ: 9 }, 4.8, [
    ['LeanInput', '0:0 .5:-15 3.9:-14 4.8:0'],
    ['FaceAngleZ', '0:0 .8:3 1.6:-3 2.4:3 3.2:-3 4:2 4.8:0'],
    ['FaceAngleX', '0:0 .8:-4 1.8:4 2.8:-4 3.8:3 4.8:0'],
    ['ViewSquash', '0:0 .5:.03 4.1:.03 4.8:0'],
  ], CHEST),
  // 摸头彩蛋：有效抚摸满 20 秒、融化后松手；6 秒。
  '摸后融化': mood(['脸红'], { EyeSmile: 0.55, ParamMouthForm: 0.9, MouthPressLipOpen: 0.35, BrowInnerUp: 0.5, FaceAngleY: -4, FaceAngleZ: 4, LeanInput: -17 }, 6, [
    ['LeanInput', '0:0 .8:1 4.8:1 6:0'],
    ['FaceAngleZ', '0:0 .8:5 2:-2 3.6:3 6:0'],
    ['FaceAngleX', '0:0 .7:-3 2.2:2 3.8:-2 6:0'],
    ['EyeOpen', '0:0 .2:-1 .28:-.2 .45:0 .95:-1 1.03:-.2 1.2:0 6:0'],
    ['ViewSquash', '0:0 .6:.02 5.2:.02 6:0'],
  ], CHEST),
  '悬停头': mood([], { FaceAngleZ: 11, FaceAngleX: -3, ParamEyeBallY: 0.3, BrowInnerUp: 0.4, EyeSmile: 0.35 }, 2.8, [
    ['FaceAngleZ', '0:0 .3:3 .8:-2 1.4:2 2.8:0'],
  ], null, true),
  '悬停脸': mood(['脸红'], { ParamMouthForm: 0.5, ParamEyeBallX: 0.4, ParamEyeBallY: -0.2, FaceAngleY: -4 }, 2.6, [
    ['EyeOpen', '0:0 .15:-1 .3:0 1.1:0 1.25:-1 1.4:0 2.6:0'],
    ['ViewSquash', '0:0 .3:.012 2.2:.01 2.6:0'],
  ], null, true),
  '悬停手': mood([], { EyeSmile: 0.8, ParamMouthForm: 1, FaceAngleY: 4, FaceAngleZ: -4 }, 2.8, [
    ['FaceAngleZ', '0:0 .4:-5 1:-2 1.6:-5 2.8:0'],
  ], CHEST),
  '悬停裙': mood([], { ParamEyeBallX: 0.7, ParamEyeBallY: -0.3, ParamMouthForm: -0.3, ParamBrowLY: -0.3, ParamBrowRY: -0.3, FaceAngleX: -8 }, 2.6, [
    ['ViewSquash', '0:0 .12:.025 .5:.012 2.2:.01 2.6:0'],
  ], null, true),
  '悬停尾': mood(['流冷汗'], { ParamEyeBallX: 0.7, ParamEyeBallY: -0.3, ParamMouthForm: -0.4, FaceAngleX: -10, BrowInnerUp: 0.4 }, 2.6, [
    ['ViewSquash', '0:0 .08:.03 .4:.01 2.2:.01 2.6:0'],
    ['FaceAngleY', '0:0 .1:-5 .5:0 2.6:0'],
  ], null, true),
  '悬停身': mood([], { FaceAngleZ: 9, ParamEyeBallY: 0.3, BrowInnerUp: 0.3 }, 2.6, [
    ['FaceAngleX', '0:0 .5:3 1.1:-2 1.8:2 2.6:0'],
  ], null, true),
  '玩狗尾草': mood([], { ParamEyeBallX: -0.7, ParamEyeBallY: -0.3, EyeOpen: 0.75, EyeSmile: 1, ParamMouthForm: 1 }, 10, [
    ['FaceAngleX', '0:0 .5:0 1.6:-10 9.2:-10 10:0'],
    ['FaceAngleZ', '0:0 .5:0 1.6:8 2.6:3 3.6:9 4.6:3 5.6:9 6.6:4 7.6:8 9.2:6 10:0'],
    ['FaceAngleY', '0:0 .5:0 1.6:-5 9.2:-5 10:0'],
  ], GRASS),
  // 左右摇曳（owner 2026-11-29）：头身一起慢慢左右摆，像鱼在水里玩。
  '摇曳': mood([], { EyeSmile: 0.2, ParamMouthForm: 0.35 }, 7, [
    ['FaceAngleX', '0:0 .7:7 1.7:-7 2.7:7 3.7:-7 4.7:6 5.7:-4 7:0'],
    ['FaceAngleZ', '0:0 .7:-4 1.7:4 2.7:-4 3.7:4 4.7:-3 5.7:2 7:0'],
    ['ViewRoll', '0:0 .7:1.6 1.7:-1.6 2.7:1.6 3.7:-1.6 7:0'],
  ]),
  // ── 本轮新增的两套待机（METHOD §4 G7）：慢、轻、5 秒左右 ─────────────
  // 好奇：歪头、看远、轻轻前倾；头往一侧偏过去再慢慢回一点。
  'curious': mood([], {
    FaceAngleZ: 14,
    FaceAngleX: 6,
    FaceAngleY: -4,
    ParamEyeBallX: -0.45,
    ParamEyeBallY: 0.25,
    BrowInnerUp: 0.45,
    EyeSmile: 0.25,
    ParamMouthForm: 0.15,
    LeanInput: -6,
  }, 8, [
    ['FaceAngleZ', '0:0 .8:14 4.2:14 5.4:16 6.8:12 8:0'],
    ['FaceAngleX', '0:0 1:4 4:6 6.8:3 8:0'],
    ['LeanInput', '0:0 1:-3 6:-2 8:0'],
  ], null, true),
  // 专注：正视、微微前倾、眼睛不必乱转；少眨眼由 behavior 层的通用规则负责。
  'focus': mood([], {
    FaceAngleY: 2,
    FaceAngleX: -2,
    FaceAngleZ: -2,
    LeanInput: -5,
    BrowInnerUp: 0.35,
    ParamBrowLY: -0.15,
    ParamBrowRY: -0.15,
    EyeOpen: 0.9,
    ParamMouthForm: -0.1,
  }, 8, [
    ['LeanInput', '0:0 .8:-2 6.4:-1 8:0'],
    ['FaceAngleY', '0:0 .8:2 6.4:2 8:0'],
    ['FaceAngleZ', '0:0 .8:-2 4:-3 8:0'],
  ]),
})

/** Behavior.cs:80 — what she does when left alone. */
export const IDLE_MOODS = Object.freeze(['张望', '哼歌', '害羞', '得意', '思考', '打哈欠', '打瞌睡', '歪头', '发呆', '叹气', '玩狗尾草', '摇曳'])

/** Behavior.cs:81 — late at night these weigh four times as much. */
export const SLEEPY = Object.freeze(['打哈欠', '打瞌睡'])

/** 36 ported from DeepFish; `MOODS` has 38 including curious/focus. */
export const PORTED_MOOD_COUNT = 36

/** The two owner-requested idle moods added on top of the ported set. */
export const EXTRA_MOODS = Object.freeze(['curious', 'focus'])

/** DeepFish input name → pose-player body channel. Face params stay in the mood. */
const POSE_CHANNEL_OF = Object.freeze({
  FaceAngleX: 'AngleX',
  FaceAngleY: 'AngleY',
  FaceAngleZ: 'AngleZ',
  LeanInput: 'LeanInput',
})

/** Pose-player transition length; METHOD §5.3 asks for 420–600 ms. */
export const POSE_TRANSITION_MS = 480

/**
 * Moods as pose-player recipes. `channels` carries only body axes, `look`
 * carries the held eye position, and `duration` is the spring transition —
 * the mood's own `seconds` is a hold time for the behavior layer, not a
 * transition. Returns a fresh array on every call so callers may tweak it.
 */
export function toPoses() {
  return Object.entries(MOODS).map(([name, item]) => {
    const channels = {}
    for (const [id, value] of Object.entries(item.params)) {
      const channel = POSE_CHANNEL_OF[id]
      if (channel) channels[channel] = value
    }
    return {
      name,
      channels,
      duration: POSE_TRANSITION_MS,
      look: {
        x: item.params.ParamEyeBallX ?? 0,
        y: item.params.ParamEyeBallY ?? 0,
      },
    }
  })
}
