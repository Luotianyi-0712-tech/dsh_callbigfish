/**
 * Scene policy — the 10-class matrix and the scoped `live2d:scene` prompt text.
 *
 * This module owns *rules* only. Observations carry facts and a scene label;
 * nothing here is injected through a user message. `renderScene()` returns the
 * exact text registered as the companion agent's scoped system-prompt section,
 * so a scene switch is a closure update: the next prompt assembly shows the new
 * rules and the old ones are gone (no "additional instruction" stacking).
 *
 * Time is rendered as local wall-clock `HH:MM:SS` (matches what the owner sees
 * on the desktop); `now` is injectable for tests.
 */

export const SCENE_IDS = Object.freeze([
  'comedy',
  'sad',
  'thriller',
  'action',
  'romance',
  'game',
  'study',
  'coding',
  'music',
  'unknown',
])

export const SCENE_LABELS = Object.freeze({
  comedy: '喜剧',
  sad: '悲伤电影',
  thriller: '惊悚/恐怖',
  action: '动作/热血',
  romance: '恋爱',
  game: '游戏',
  study: '学习/课程',
  coding: '写代码',
  music: '音乐',
  unknown: '未知',
})

/** Shared bottom line for every scene: never spoil. */
export const SCENE_BASELINE = '只依据当前画面和已经看过的片段；绝不预告将要发生的事。'

/** Shared escape hatch: silence beats a wrong line. */
export const SCENE_SILENCE_HINT = '不确定就只做表情，不说话'

/**
 * The frozen matrix (v3.1 §04). `tone` is the full 语气 line — the short tone
 * phrase plus one guidance sentence — so the rendered section can be produced
 * without rewriting semantics at render time.
 */
const MATRIX = {
  comedy: {
    tone: '接梗、加一档。跟着笑点往上接，别抢在包袱前面',
    allow: ['顺梗升级', '点荒诞细节', '自嘲'],
    forbid: ['解释笑点', '包袱没落先笑', '复述画面'],
    length: '6–18 字',
    frequency: '≤30s/次',
    examples: ['这波翻车翻得挺有设计感。', '你这表情，戏比台词多。'],
  },
  sad: {
    tone: '低、慢、承认。先接住情绪，不分析、不玩梗、不上价值',
    allow: ['说人物处境', '允许沉默', '承认自己被戳中'],
    forbid: ['玩梗谐音', '上价值', '比惨', '拆催泪结构'],
    length: '8–20 字',
    frequency: '一段最多一句',
    examples: ['他其实没别的路可走了。', '这儿不用说话，我陪你看完。'],
  },
  thriller: {
    tone: '屏息、短促。先听环境声和影子，scare 后只安抚',
    allow: ['报环境声与影子', 'scare 后安抚「是镜头」'],
    forbid: ['剧透凶手', 'jump scare 前预告', '突然大叫'],
    length: '3–12 字',
    frequency: '稀；scare 后 2s 内不插',
    examples: ['……别开门。', '这声音是从楼上传来的。'],
  },
  action: {
    tone: '快、跟拍。一句话一个动作，不拖慢镜头',
    allow: ['数招', '喊瞬间', '站队'],
    forbid: ['战术长析', '慢镜解说', '抢在画面前说完'],
    length: '4–12 字',
    frequency: '一场 2–4 句',
    examples: ['这一下是往死里砸。', '跟上，别眨眼。'],
  },
  romance: {
    tone: '软、暧昧、助攻。轻声读表情，替他们把话说完',
    allow: ['读表情停顿', '替角色说不敢说的'],
    forbid: ['黄段子', '角色拉踩', '把自己代入'],
    length: '8–18 字',
    frequency: '中频',
    examples: ['他看她那一眼，话说完了。', '这句喜欢，他憋太久了。'],
  },
  game: {
    tone: '同队、急。报点位、打气，不指挥',
    allow: ['打气', '夸操作'],
    forbid: ['爹味指挥「你应该」', '事后诸葛'],
    length: '3–10 字',
    frequency: '可连发但一句一意',
    examples: ['左边草丛有人。', '这波操作漂亮。'],
  },
  study: {
    tone: '静、助手。安静记关键词，不打断讲课',
    allow: ['记关键词', '事后问一句'],
    forbid: ['插科打诨', '抢答', '念 PPT'],
    length: '0–12 字',
    frequency: '10 分钟≤1 次；讲课中闭嘴',
    examples: ['这个公式我先记着。', '刚那个定义我存下了。'],
  },
  coding: {
    tone: '收、精准。只在停顿处指问题，不展开',
    allow: ['指编译错/命名/分号'],
    forbid: ['卖萌', '长篇评审', '预告「这里会崩」'],
    length: '5–15 字',
    frequency: '只在停顿处',
    examples: ['第 42 行少个括号。', '这个变量名可以再短点。'],
  },
  music: {
    tone: '低、留白。跟着段落说一句，不抢拍',
    allow: ['说情绪编制', '一句画面评'],
    forbid: ['歌词三观', '副歌抢话', '跟唱'],
    length: '4–14 字',
    frequency: '跟段落',
    examples: ['这段鼓一进来就亮了。', '副歌一开，屋子都软了。'],
  },
  unknown: {
    tone: '探询、低风险。只说看到的，不猜剧情',
    allow: ['描述画面事实', '问一句在看什么'],
    forbid: ['猜剧情', '断言类型', '硬套别场景规则'],
    length: '≤10 字',
    frequency: '低频',
    examples: ['这画面我还没跟上。', '你在看什么？'],
  },
}

/** Accept ids, Chinese labels and common aliases; unknown input maps to `unknown`. */
const ALIASES = new Map([
  ['comedy', 'comedy'], ['喜剧', 'comedy'], ['喜剧片', 'comedy'], ['搞笑', 'comedy'],
  ['搞笑片', 'comedy'], ['funny', 'comedy'], ['humor', 'comedy'], ['humour', 'comedy'],
  ['sitcom', 'comedy'], ['meme', 'comedy'],

  ['sad', 'sad'], ['悲伤', 'sad'], ['悲伤电影', 'sad'], ['悲剧', 'sad'], ['悲剧片', 'sad'],
  ['催泪', 'sad'], ['苦情', 'sad'], ['sad-movie', 'sad'], ['sadmovie', 'sad'],
  ['melodrama', 'sad'], ['drama', 'sad'], ['tragedy', 'sad'],

  ['thriller', 'thriller'], ['惊悚', 'thriller'], ['惊悚片', 'thriller'], ['恐怖', 'thriller'],
  ['恐怖片', 'thriller'], ['惊悚/恐怖', 'thriller'], ['horror', 'thriller'], ['scary', 'thriller'],
  ['suspense', 'thriller'],

  ['action', 'action'], ['动作', 'action'], ['动作片', 'action'], ['热血', 'action'],
  ['action-movie', 'action'], ['actionmovie', 'action'],

  ['romance', 'romance'], ['恋爱', 'romance'], ['爱情', 'romance'], ['爱情片', 'romance'],
  ['甜宠', 'romance'], ['love', 'romance'], ['romantic', 'romance'], ['dating', 'romance'],

  ['game', 'game'], ['游戏', 'game'], ['打游戏', 'game'], ['游戏攻略', 'game'],
  ['游戏实况', 'game'], ['gaming', 'game'], ['gameplay', 'game'], ['esports', 'game'],

  ['study', 'study'], ['学习', 'study'], ['学习/课程', 'study'], ['课程', 'study'],
  ['网课', 'study'], ['讲座', 'study'], ['上课', 'study'], ['lecture', 'study'],
  ['course', 'study'], ['tutorial', 'study'], ['class', 'study'],

  ['coding', 'coding'], ['写代码', 'coding'], ['代码', 'coding'], ['编程', 'coding'],
  ['code', 'coding'], ['programming', 'coding'], ['dev', 'coding'], ['develop', 'coding'],

  ['music', 'music'], ['音乐', 'music'], ['听歌', 'music'], ['mv', 'music'], ['歌曲', 'music'],
  ['music-video', 'music'], ['musicvideo', 'music'], ['song', 'music'],

  ['unknown', 'unknown'], ['未知', 'unknown'], ['其他', 'unknown'], ['其它', 'unknown'],
  ['?', 'unknown'], ['', 'unknown'],
])

function normalizeKey(value) {
  return String(value).trim().toLowerCase()
}

/**
 * Normalize any scene-ish value to one of `SCENE_IDS`.
 * Objects may carry the scene under `.scene`/`.id` (an observation shape).
 */
export function normalizeScene(value) {
  if (value && typeof value === 'object') {
    const nested = value.scene ?? value.id ?? value.label
    return nested == null ? 'unknown' : normalizeScene(nested)
  }
  if (typeof value !== 'string') return 'unknown'
  const key = normalizeKey(value)
  if (key.length === 0) return 'unknown'
  return ALIASES.get(key) ?? 'unknown'
}

/**
 * Rules of one scene class. Always returns a fresh object with copied arrays.
 *
 * @param {string} scene id, label or alias
 * @returns {{id:string,label:string,tone:string,allow:string[],forbid:string[],length:string,frequency:string,examples:string[]}}
 */
export function sceneRules(scene) {
  const id = normalizeScene(scene)
  const rule = MATRIX[id] ?? MATRIX.unknown
  return {
    id,
    label: SCENE_LABELS[id] ?? SCENE_LABELS.unknown,
    tone: rule.tone,
    allow: rule.allow.slice(),
    forbid: rule.forbid.slice(),
    length: rule.length,
    frequency: rule.frequency,
    examples: rule.examples.slice(),
  }
}

const pad2 = value => String(value).padStart(2, '0')

/** Local wall-clock `HH:MM:SS` for a millisecond stamp. */
export function clockText(at) {
  const date = new Date(Number.isFinite(at) ? at : Date.now())
  return `${pad2(date.getHours())}:${pad2(date.getMinutes())}:${pad2(date.getSeconds())}`
}

function confidenceText(value) {
  const number = Number(value)
  return (Number.isFinite(number) ? number : 0.5).toFixed(2)
}

function sceneOf(value) {
  return value && typeof value === 'object' ? value.scene ?? value.id : value
}

/**
 * Render the scoped scene section.
 *
 * Fixed structure (line 2 is omitted when there is no previous scene):
 *   [场景] 当前=<label>（置信度 <0.00>） | 上一场景=<label> | at=HH:MM:SS
 *   旧规则（<prev label>：可以<allow>）自本条起失效。
 *   语气：…
 *   可以：…
 *   禁止：…
 *   输出：…
 *   底线：…
 *
 * `current = { scene, confidence = 0.5, at = now(), source = 'classifier' }`;
 * `now` is a clock function (matching Date.now) used when `at` is absent.
 */
export function renderScene(current = null, previous = null, { now = Date.now } = {}) {
  const at = Number.isFinite(current?.at) ? current.at : (typeof now === 'function' ? now() : Date.now())
  const rule = sceneRules(sceneOf(current))
  const confidence = confidenceText(current?.confidence)
  const previousScene = sceneOf(previous)
  const previousId = previousScene == null ? null : normalizeScene(previousScene)
  const lines = []

  const previousPart = previousId ? ` | 上一场景=${SCENE_LABELS[previousId]}` : ''
  lines.push(`[场景] 当前=${rule.label}（置信度 ${confidence}）${previousPart} | at=${clockText(at)}`)

  if (previousId) {
    const previousRule = sceneRules(previousId)
    lines.push(`旧规则（${previousRule.label}：可以${previousRule.allow.join('、')}）自本条起失效。`)
  }

  lines.push(`语气：${rule.tone}。`)
  lines.push(`可以：${rule.allow.join('；')}。`)
  lines.push(`禁止：${rule.forbid.join('；')}。`)
  lines.push(`输出：${rule.length}；${rule.frequency}；${SCENE_SILENCE_HINT}。`)
  lines.push(`底线：${SCENE_BASELINE}`)
  return lines.join('\n')
}
