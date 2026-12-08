/**
 * S4 · content: `Conditions.cs` grammar, weights, dedupe, props, intimacy.
 *
 * Run: node test/content.test.mjs
 */
import assert from 'node:assert/strict'
import {
  createContent,
  parseCondition,
  matchesCondition,
  normalizeBirthday,
  conditionBoost,
  lunarMonthDay,
  PERIODS,
  SOLAR_FESTIVALS,
  LUNAR_FESTIVALS,
} from '../src/motion/v3/content.js'

let checks = 0
const ok = label => { checks += 1; void label }

const at = (y, m, d, h = 12, min = 0) => new Date(y, m - 1, d, h, min, 0, 0).getTime()
const always = parseCondition(null).condition
const matches = (spec, when, ctx = {}) => matchesCondition(parseCondition(spec).condition, when, ctx)
const fail = spec => parseCondition(spec).ok

/* ---------------------------------------------------------------- */
/* 1. parse: every Conditions.cs category, plus typos                 */
/* ---------------------------------------------------------------- */

assert.deepEqual(
  { plain: always.plain, boost: always.boost, chime: always.chime, level: always.minLevel },
  { plain: true, boost: 1, chime: false, level: 0 },
  'no condition = always available, weight 1',
)
assert.equal(fail(null), true)
assert.equal(fail('   '), true)

// 时段 (Conditions.cs uses [from,to): 清晨 = 5,6,7).
for (const [name, span] of Object.entries(PERIODS)) {
  const parsed = parseCondition(name)
  assert.equal(parsed.ok, true, `${name} parses`)
  assert.deepEqual(parsed.condition.periods, [name])
  assert.equal(parsed.condition.boost, 4, `${name} weighs ×4`)
  assert.deepEqual(parsed.condition.periods.length, 1)
  assert.ok(span[0] < span[1])
}
// 深夜 is its own marker, not a [from,to) pair.
const deepNight = parseCondition('深夜')
assert.equal(deepNight.ok, true)
assert.deepEqual(deepNight.condition.periods, ['深夜'])
assert.equal(deepNight.condition.boost, 4)

// 几点.
assert.deepEqual(parseCondition('8点 23点 0点').condition.hours, [8, 23, 0])
assert.equal(parseCondition('24点').ok, false)
assert.equal(parseCondition('24点').bad, '24点')
assert.equal(parseCondition('-1点').ok, false)

// 星期 / 工作日 / 周末.
assert.deepEqual(parseCondition('周一 周五').condition.days, ['周一', '周五'])
assert.deepEqual(parseCondition('工作日 周末').condition.days, ['工作日', '周末'])
assert.equal(parseCondition('周八').ok, false)

// 日期 / 节日 / 生日: all weigh ×15.
const fixed = parseCondition('10月21日')
assert.equal(fixed.ok, true)
assert.deepEqual(fixed.condition.dates, ['10月21日'])
assert.equal(fixed.condition.boost, 15)
assert.equal(parseCondition('2月29日').ok, true, 'leap day is valid (2024 base)')
assert.equal(parseCondition('2月30日').ok, false)
assert.equal(parseCondition('13月1日').ok, false)
assert.equal(parseCondition('生日').condition.boost, 15)
for (const name of [...Object.keys(SOLAR_FESTIVALS), ...Object.keys(LUNAR_FESTIVALS), '除夕']) {
  const parsed = parseCondition(name)
  assert.equal(parsed.ok, true, `${name} parses`)
  assert.equal(parsed.condition.boost, 15, `${name} weighs ×15`)
}

// 整点 and 亲密.
const chimeSpec = parseCondition('整点 10点 工作日')
assert.equal(chimeSpec.ok, true)
assert.equal(chimeSpec.condition.chime, true)
assert.deepEqual(chimeSpec.condition.hours, [10])
assert.deepEqual(chimeSpec.condition.days, ['工作日'])
assert.equal(chimeSpec.condition.boost, 4)
assert.equal(parseCondition('亲密3').condition.minLevel, 3)
assert.equal(parseCondition('亲密3').condition.boost, 4)
assert.equal(parseCondition('亲密5 周末').condition.minLevel, 5)
assert.equal(parseCondition('亲密6').ok, false)
assert.equal(parseCondition('亲密0').ok, false)

// Unknown token: logged + skipped by createContent, never “always”.
assert.equal(parseCondition('雨天').ok, false)
assert.equal(parseCondition('雨天').bad, '雨天')
assert.equal(parseCondition('清晨 雨天').ok, false)
// Mixed separators (spaces, full-width spaces, commas, 、).
assert.deepEqual(parseCondition('周五，晚上、工作日　深夜').condition.days, ['周五', '工作日'])
assert.deepEqual(parseCondition('周五，晚上、工作日　深夜').condition.periods, ['晚上', '深夜'])
assert.equal(conditionBoost(parseCondition('春节').condition), 15)
assert.equal(conditionBoost(parseCondition('清晨').condition), 4)
assert.equal(conditionBoost(always), 1)
ok('condition grammar')

/* ---------------------------------------------------------------- */
/* 2. matching: periods, weekdays, festivals, intimacy, birthday      */
/* ---------------------------------------------------------------- */

const mondayMorning = at(2026, 3, 2, 10, 0) // 2026-03-02 is a Monday
assert.equal(new Date(mondayMorning).getDay(), 1)
assert.equal(matches('上午', mondayMorning), true)
assert.equal(matches('清晨', mondayMorning), false)
assert.equal(matches('深夜', mondayMorning), false)
assert.equal(matches('下午', mondayMorning), false)
assert.equal(matches('工作日', mondayMorning), true)
assert.equal(matches('周末', mondayMorning), false)
assert.equal(matches('周一', mondayMorning), true)
assert.equal(matches('周二', mondayMorning), false)
assert.equal(matches('10点', mondayMorning), true)
assert.equal(matches('9点', mondayMorning), false)

// Period boundaries are half-open.
assert.equal(matches('清晨', at(2026, 3, 2, 5, 0)), true)
assert.equal(matches('清晨', at(2026, 3, 2, 7, 59)), true)
assert.equal(matches('清晨', at(2026, 3, 2, 8, 0)), false)
assert.equal(matches('上午', at(2026, 3, 2, 8, 0)), true)
assert.equal(matches('晚上', at(2026, 3, 2, 22, 59)), true)
assert.equal(matches('深夜', at(2026, 3, 2, 23, 0)), true)
assert.equal(matches('深夜', at(2026, 3, 2, 0, 30)), true)
assert.equal(matches('深夜', at(2026, 3, 2, 4, 59)), true)
assert.equal(matches('深夜', at(2026, 3, 2, 5, 0)), false)

// Different categories AND together; one category ORs.
assert.equal(matches('周五 晚上', at(2026, 3, 6, 20, 0)), true)
assert.equal(matches('周五 晚上', at(2026, 3, 6, 10, 0)), false)
assert.equal(matches('周五 晚上', at(2026, 3, 7, 20, 0)), false)
assert.equal(matches('清晨 上午', at(2026, 3, 2, 6, 0)), true)
assert.equal(matches('清晨 上午', at(2026, 3, 2, 9, 0)), true)
assert.equal(matches('清晨 上午', at(2026, 3, 2, 12, 0)), false)

// Fixed date / solar festivals.
assert.equal(matches('10月21日', at(2026, 10, 21)), true)
assert.equal(matches('10月21日', at(2026, 10, 22)), false)
assert.equal(matches('元旦', at(2026, 1, 1)), true)
assert.equal(matches('圣诞', at(2026, 12, 25)), true)
assert.equal(matches('跨年', at(2026, 12, 31)), true)
assert.equal(matches('情人节', at(2026, 2, 15)), false)

// Lunar festivals (Chinese calendar, same dates as ChineseLunisolarCalendar).
assert.deepEqual(lunarMonthDay(new Date(at(2024, 2, 10))), { month: 1, day: 1 })
assert.equal(matches('春节', at(2024, 2, 10)), true)
assert.equal(matches('除夕', at(2024, 2, 9)), true)
assert.equal(matches('春节', at(2024, 2, 9)), false)
assert.equal(matches('端午', at(2024, 6, 10)), true)
assert.equal(matches('中秋', at(2024, 9, 17)), true)
assert.equal(matches('春节', at(2025, 1, 29)), true)
assert.equal(matches('中秋', at(2025, 10, 6)), true)
assert.equal(matches('春节', at(2026, 2, 17)), true)
assert.equal(matches('除夕', at(2026, 2, 16)), true)
assert.equal(matches('春节 除夕', at(2024, 2, 9)), true)
// A leap month is not the festival month (2023 has 闰二月).
assert.equal(lunarMonthDay(new Date(at(2023, 3, 22))), null)
assert.deepEqual(lunarMonthDay(new Date(at(2023, 3, 21))), { month: 2, day: 30 })

// Birthday: unset = never; `10-21` / `10/21` / `1021` normalise to MM-DD.
assert.equal(normalizeBirthday(null), null)
assert.equal(normalizeBirthday(''), null)
assert.equal(normalizeBirthday('10-21'), '10-21')
assert.equal(normalizeBirthday('10/21'), '10-21')
assert.equal(normalizeBirthday('1021'), '10-21')
assert.equal(normalizeBirthday('10月21日'), '10-21')
assert.equal(normalizeBirthday('2-3'), '02-03')
assert.equal(normalizeBirthday('13-40'), null)
assert.equal(matches('生日', at(2026, 10, 21)), false, 'no birthday set -> never')
assert.equal(matches('生日', at(2026, 10, 21), { birthday: '10-21' }), true)
assert.equal(matches('生日', at(2026, 10, 22), { birthday: '10-21' }), false)

// Intimacy 1–5, default 0 = locked.
for (let level = 0; level < 3; level += 1) {
  assert.equal(matches('亲密3', at(2026, 3, 2), { level }), false, `level ${level} < 3`)
}
assert.equal(matches('亲密3', at(2026, 3, 2), { level: 3 }), true)
assert.equal(matches('亲密3', at(2026, 3, 2), { level: 5 }), true)
assert.equal(matches('亲密3', at(2026, 3, 2)), false, 'default intimacy is 0')
ok('condition matching')

/* ---------------------------------------------------------------- */
/* 3. generated content: pools, weights, props, seconds, dedupe       */
/* ---------------------------------------------------------------- */

const START = at(2026, 3, 2, 10, 0)
const content = createContent({ now: START, random: () => 0 })
const stats = content.stats()
assert.equal(stats.warnings.length, 0, 'every generated condition parses')
assert.deepEqual(stats.counts, {
  mutter: 146, skits: 111, touch: 55, events: 126,
  alarms: 22, stroke: 22, hover: 20, dizzy: 10, welcome: 1,
})
const texts = list => list.map(item => item.text)
assert.ok(!texts(content.candidates('mutter')).includes('零点了……主人，真的该睡了'), '整点 lines stay out of the normal pool')
assert.ok(!texts(content.candidates('mutter')).includes('主人，生日快乐！！'), 'birthday line is locked without a birthday')
assert.ok(!texts(content.candidates('mutter')).includes('周五啦！再撑一下就是周末'), 'Friday line is not drawn on Monday')
assert.ok(!texts(content.candidates('mutter')).includes('主人，这么晚了还不睡吗……'), 'deep-night line is not drawn at 10:00')
assert.ok(texts(content.candidates('mutter')).includes('上午效率最高，主人冲呀'), 'morning line is eligible')

// Weight ×4 for a time condition, ×1 for a plain line, ×15 for a date.
const byText = (list, text) => list.find(item => item.text === text)
assert.equal(byText(content.candidates('mutter'), '上午效率最高，主人冲呀').weight, 4)
assert.equal(byText(content.candidates('mutter'), 'token 来!').weight, 1)
const newYear = createContent({ now: at(2024, 2, 10, 10, 0) })
const newYearSkit = newYear.candidates('skits').filter(item => item.name === '春节快乐')
assert.ok(newYearSkit.length > 0, 'the 春节 skit is eligible on 春节')
for (const line of newYearSkit) assert.equal(line.weight, 15, 'date condition weighs ×15')

// Birthday and intimacy come from the caller (intimacy defaults to 0).
const birthday = content.candidates('mutter', { at: at(2026, 3, 2), birthday: '03-02' })
assert.ok(texts(birthday).includes('主人，生日快乐！！'), 'birthday line unlocks on the day')
assert.ok(!texts(content.candidates('hover')).includes('想摸就摸嘛，我又不会躲'), '亲密3 hover line stays locked at level 0')
assert.ok(texts(content.candidates('hover', { level: 3 })).includes('想摸就摸嘛，我又不会躲'), '亲密3 hover line unlocks at level 3')

// pick() shape + skit dwell seconds + sibling columns.
const picked = content.pick('mutter', { random: () => 0 })
assert.deepEqual(Object.keys(picked).sort(), ['cue', 'kind', 'name', 'prop', 'seconds', 'text'])
assert.equal(picked.kind, 'mutter')
assert.equal(picked.seconds, null)
assert.equal(typeof picked.cue, 'string')
const skitLine = content.pick('skits', { random: () => 0 })
assert.equal(skitLine.kind, 'skits')
assert.equal(typeof skitLine.seconds, 'number')
assert.ok(skitLine.seconds > 0)
assert.ok(content.candidates('mutter').some(item => item.prop), 'generated mutter keeps its @道具 column')

// Skit scenes: title, temporary prop, ordered steps, per-step dwell.
const detective = content.skit('名侦探')
assert.ok(detective)
assert.equal(detective.name, '名侦探')
assert.equal(detective.prop, '单片眼镜')
assert.equal(detective.steps.length, 4)
assert.ok(detective.steps.every(step => typeof step.seconds === 'number' && step.seconds >= 1))
assert.equal(content.skit('不存在的剧场'), null)
const scene = content.pickSkit({ random: () => 0 })
assert.ok(scene && scene.name && scene.steps.length > 0)
assert.ok(scene.prop === null || typeof scene.prop === 'string')
assert.notEqual(content.pickSkit({ random: () => 0 }).name, scene.name, 'a skit never repeats back to back')

// Recent two texts are excluded while the pool has alternatives.
const dedupe = createContent({ now: START, random: () => 0 })
const first = dedupe.pick('mutter', { random: () => 0 })
const second = dedupe.pick('mutter', { random: () => 0 })
const third = dedupe.pick('mutter', { random: () => 0 })
const fourth = dedupe.pick('mutter', { random: () => 0 })
assert.equal(new Set([first.text, second.text, third.text]).size, 3, 'three different lines in a row')
assert.notEqual(fourth.text, second.text, 'the previous line is still excluded')
assert.notEqual(fourth.text, third.text, 'the last line is excluded')
assert.equal(fourth.text, first.text, 'only the last two are remembered')
assert.equal(dedupe.stats().recent.length, 2)

// 整点报时: only through pickChime, and only for the current hour.
assert.ok(content.candidates('mutter', { chime: true }).length > 0, 'the chime pool exists')
const chime = content.pickChime({ at: at(2026, 3, 2, 10, 1) })
assert.equal(chime.text, '十点整，起来动一动，喝口水')
assert.equal(content.pickChime({ at: at(2026, 3, 2, 11, 1) }).text, '十一点了，快到午饭时间咯')
assert.ok(!texts(content.candidates('mutter')).includes(chime.text), 'chime lines never enter the normal pool')
assert.equal(createContent({ now: START }).pickChime({ at: at(2026, 3, 2, 12, 1) }).text, '十二点整！主人，该吃午饭啦')

// Determinism: same seed/clock -> same order.
const seeded = () => {
  let state = 7
  return () => {
    state = (state * 1103515245 + 12345) & 0x7fffffff
    return state / 0x7fffffff
  }
}
const a = createContent({ now: START, random: seeded() })
const b = createContent({ now: START, random: seeded() })
for (let i = 0; i < 8; i += 1) {
  assert.equal(a.pick('mutter').text, b.pick('mutter').text)
}
ok('generated content')

/* ---------------------------------------------------------------- */
/* 4. unreadable condition: logged and skipped, never always-on       */
/* ---------------------------------------------------------------- */

const warnings = []
const originalWarn = console.warn
console.warn = message => warnings.push(String(message))
let broken
try {
  broken = createContent({
    now: START,
    entries: [
      { name: null, text: '永远可用', cue: null, prop: null, condition: null, seconds: null, kind: 'mutter' },
      { name: null, text: '雨天限定', cue: null, prop: null, condition: '雨天', seconds: null, kind: 'mutter' },
    ],
  })
} finally {
  console.warn = originalWarn
}
assert.equal(warnings.length, 1)
assert.ok(warnings[0].includes('雨天'))
assert.equal(broken.warnings.length, 1)
assert.equal(broken.warnings[0].bad, '雨天')
assert.deepEqual(texts(broken.candidates('mutter')), ['永远可用'])
assert.equal(broken.pick('mutter').text, '永远可用')
assert.equal(broken.stats().counts.mutter, 1, 'the broken line is dropped, not treated as always')
ok('bad conditions are skipped')

/* ---------------------------------------------------------------- */

console.log(`content tests passed (${checks} groups)`)
