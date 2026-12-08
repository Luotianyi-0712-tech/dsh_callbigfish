/**
 * Content — the runtime half of DeepFish's nine content files.
 *
 * `src/content-data.js` is generated at build time from `content/*.txt`
 * (`node scripts/build-content.mjs`); this file never reads a text file. What it
 * adds is the `Conditions.cs` grammar and the draw:
 *
 *   condition  = 时段 / 几点 / 星期 / 工作日 / 周末 / 日期 / 节日 / 生日 /
 *                整点 / 亲密1…5, separated by spaces and commas.
 *                同一类「或」，不同类「且」；
 *                dates (fixed day, solar/lunar festival, birthday) weigh ×15,
 *                any other condition ×4, a plain line ×1；
 *                不符合条件的这次不抽（权重 0），不是“永远可用”。
 *   整点       not part of the normal pool: `pickChime()` only. Every hour the
 *                first three minutes may announce the time (Behavior.cs).
 *   道具       `@道具` is stored on every skit step (`prop`); the behavior
 *                layer applies it for the whole scene, then takes it off.
 *   停留秒     `|seconds` on skits/events; `seconds` is a dwell time, never a
 *                line-blocking wait (the caller decides how to use it).
 *
 * `pick(kind, ctx)` returns `{ text, cue, prop, seconds, name, kind }`; the
 * last two picked texts are excluded while the pool has alternatives (the
 * owner's “最近 2 条不重复”), so a small pool never starves.
 *
 * Pure JS: no DOM, no fs, no clock of its own. Local time comes from `at` (ms)
 * so a test can replay any day. 农历 uses `Intl`'s Chinese calendar (full ICU in
 * Node and Chrome); if the runtime lacks it, lunar festivals simply never
 * match — the same “out of range → null” fallback as `ChineseLunisolarCalendar`.
 */
import { CONTENT } from '../../content-data.js'

/** `Conditions.cs` periods, as [from, to) local hours. 深夜 is 23–5. */
export const PERIODS = Object.freeze({
  清晨: Object.freeze([5, 8]),
  上午: Object.freeze([8, 11]),
  中午: Object.freeze([11, 14]),
  下午: Object.freeze([14, 17]),
  傍晚: Object.freeze([17, 19]),
  晚上: Object.freeze([19, 23]),
})

const DAY_NAMES = Object.freeze({
  周日: 0, 周一: 1, 周二: 2, 周三: 3, 周四: 4, 周五: 5, 周六: 6,
})

/** `Conditions.cs` solar festivals. */
export const SOLAR_FESTIVALS = Object.freeze({
  元旦: Object.freeze([1, 1]),
  情人节: Object.freeze([2, 14]),
  妇女节: Object.freeze([3, 8]),
  劳动节: Object.freeze([5, 1]),
  儿童节: Object.freeze([6, 1]),
  教师节: Object.freeze([9, 10]),
  国庆: Object.freeze([10, 1]),
  平安夜: Object.freeze([12, 24]),
  圣诞: Object.freeze([12, 25]),
  跨年: Object.freeze([12, 31]),
})

/** `Conditions.cs` lunar festivals (month, day in the lunar month). */
export const LUNAR_FESTIVALS = Object.freeze({
  春节: Object.freeze([1, 1]),
  元宵: Object.freeze([1, 15]),
  端午: Object.freeze([5, 5]),
  七夕: Object.freeze([7, 7]),
  中秋: Object.freeze([8, 15]),
  重阳: Object.freeze([9, 9]),
})

/** Lunar month labels `Intl` may emit → the number `Conditions.cs` compares. */
const LUNAR_MONTHS = Object.freeze({
  正月: 1,
  二月: 2,
  三月: 3,
  四月: 4,
  五月: 5,
  六月: 6,
  七月: 7,
  八月: 8,
  九月: 9,
  十月: 10,
  十一月: 11,
  冬月: 11,
  腊月: 12,
  十二月: 12,
})

const FIXED_DATE = /^(\d{1,2})月(\d{1,2})日$/
const HOUR_OF_DAY = /^(\d{1,2})点$/
const CLOSENESS = /^亲密([1-5])$/
const TOKEN_SPLIT = /[\s\u3000,，、]+/

const ALWAYS = Object.freeze({
  periods: Object.freeze([]),
  hours: Object.freeze([]),
  days: Object.freeze([]),
  dates: Object.freeze([]),
  chime: false,
  minLevel: 0,
  plain: true,
  boost: 1,
})

function clamp(value, lo, hi) { return Math.min(hi, Math.max(lo, value)) }

function isValidDay(month, day) {
  if (!Number.isInteger(month) || month < 1 || month > 12) return false
  if (!Number.isInteger(day) || day < 1) return false
  // `Conditions.cs` validates with DateTime.DaysInMonth(2024, month); 2024 is a
  // leap year, which is also the only case that matters for 2月29日.
  const lengths = [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31]
  return day <= lengths[month - 1]
}

/**
 * `10-21`, `10/21`, `1021` and `10月21日` all become `MM-DD`; anything else is
 * null (`Condition.NormalBirthday`). An unset birthday means 生日 never matches.
 */
export function normalizeBirthday(text) {
  if (text === null || text === undefined) return null
  const raw = String(text).trim()
  if (!raw) return null
  let digits = (raw.match(/\d+/g) || []).map(Number)
  if (digits.length === 1 && digits[0] >= 101 && digits[0] <= 1231) {
    digits = [Math.floor(digits[0] / 100), digits[0] % 100]
  }
  if (digits.length !== 2) return null
  const [month, day] = digits
  if (!isValidDay(month, day)) return null
  return `${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`
}

let lunarFormatter
function getLunarFormatter() {
  if (lunarFormatter !== undefined) return lunarFormatter
  try {
    lunarFormatter = new Intl.DateTimeFormat('zh-CN-u-ca-chinese', { month: 'long', day: 'numeric' })
  } catch {
    lunarFormatter = null
  }
  return lunarFormatter
}

/**
 * Lunar month/day of a local date, or null for a leap month / unsupported
 * runtime (`ChineseLunisolarCalendar` returns null for leap months too).
 */
export function lunarMonthDay(date) {
  const formatter = getLunarFormatter()
  if (!formatter) return null
  try {
    let month = null
    let day = null
    for (const part of formatter.formatToParts(date)) {
      if (part.type === 'month') {
        const label = String(part.value).replace(/^闰/, '')
        if (String(part.value).startsWith('闰')) return null
        const numeric = Number(label)
        month = Number.isInteger(numeric) ? numeric : LUNAR_MONTHS[label] ?? null
      } else if (part.type === 'day') {
        day = Number(part.value)
      }
    }
    if (!month || !Number.isInteger(day)) return null
    return { month, day }
  } catch {
    return null
  }
}

/** One-day local step (no DST arithmetic surprises). */
function nextLocalDay(date) {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate() + 1, 12, 0, 0)
}

/**
 * Parse one condition string. Returns `{ ok: true, condition }` or
 * `{ ok: false, bad }` — a bad token is never "always available"
 * (`Condition.Parse`).
 */
export function parseCondition(spec) {
  if (spec === null || spec === undefined || !String(spec).trim()) {
    return { ok: true, condition: ALWAYS }
  }
  const periods = []
  const hours = []
  const days = []
  const dates = []
  let chime = false
  let minLevel = 0
  for (const token of String(spec).split(TOKEN_SPLIT).filter(Boolean)) {
    if (token === '整点') {
      chime = true
      continue
    }
    const close = CLOSENESS.exec(token)
    if (close) {
      minLevel = Math.max(minLevel, Number(close[1]))
      continue
    }
    if (token === '深夜' || Object.prototype.hasOwnProperty.call(PERIODS, token)) {
      periods.push(token)
      continue
    }
    const hour = HOUR_OF_DAY.exec(token)
    if (hour) {
      const value = Number(hour[1])
      if (value < 0 || value > 23) return { ok: false, bad: token }
      hours.push(value)
      continue
    }
    if (Object.prototype.hasOwnProperty.call(DAY_NAMES, token) || token === '工作日' || token === '周末') {
      days.push(token)
      continue
    }
    const fixed = FIXED_DATE.exec(token)
    if (fixed) {
      const month = Number(fixed[1])
      const day = Number(fixed[2])
      if (!isValidDay(month, day)) return { ok: false, bad: token }
      dates.push(token)
      continue
    }
    if (Object.prototype.hasOwnProperty.call(SOLAR_FESTIVALS, token) ||
        Object.prototype.hasOwnProperty.call(LUNAR_FESTIVALS, token) ||
        token === '除夕' || token === '生日') {
      dates.push(token)
      continue
    }
    return { ok: false, bad: token }
  }
  const plain = periods.length + hours.length + days.length + dates.length === 0 && !chime && minLevel === 0
  const boost = dates.length > 0 ? 15
    : periods.length + hours.length + days.length > 0 || minLevel > 0 ? 4
      : 1
  return {
    ok: true,
    condition: Object.freeze({
      periods: Object.freeze(periods.slice()),
      hours: Object.freeze(hours.slice()),
      days: Object.freeze(days.slice()),
      dates: Object.freeze(dates.slice()),
      chime,
      minLevel,
      plain,
      boost,
    }),
  }
}

/** The weight one condition carries when it matches (`Condition.Boost`). */
export function conditionBoost(condition) {
  return condition && Number.isFinite(condition.boost) ? condition.boost : 1
}

/** Day facts for one local date; cached because a draw checks many lines. */
function makeDateInfo(at) {
  const date = new Date(at)
  const weekday = date.getDay()
  const month = date.getMonth() + 1
  const day = date.getDate()
  let lunar
  let tomorrowLunar
  return {
    date,
    hour: date.getHours(),
    weekday,
    month,
    day,
    key: `${date.getFullYear()}-${month}-${day}`,
    lunar() {
      if (lunar === undefined) lunar = lunarMonthDay(date)
      return lunar
    },
    nextLunar() {
      if (tomorrowLunar === undefined) tomorrowLunar = lunarMonthDay(nextLocalDay(date))
      return tomorrowLunar
    },
  }
}

function inPeriod(name, hour) {
  if (name === '深夜') return hour >= 23 || hour < 5
  const span = PERIODS[name]
  return Boolean(span) && hour >= span[0] && hour < span[1]
}

function onDay(name, weekday) {
  if (name === '工作日') return weekday >= 1 && weekday <= 5
  if (name === '周末') return weekday === 0 || weekday === 6
  return DAY_NAMES[name] === weekday
}

function onDate(name, info, birthday) {
  const fixed = FIXED_DATE.exec(name)
  if (fixed) return info.month === Number(fixed[1]) && info.day === Number(fixed[2])
  const solar = SOLAR_FESTIVALS[name]
  if (solar) return info.month === solar[0] && info.day === solar[1]
  if (name === '除夕') {
    const tomorrow = info.nextLunar()
    return Boolean(tomorrow) && tomorrow.month === 1 && tomorrow.day === 1
  }
  if (name === '生日') {
    if (!birthday) return false
    const mm = String(info.month).padStart(2, '0')
    const dd = String(info.day).padStart(2, '0')
    return `${mm}-${dd}` === birthday
  }
  const lunar = LUNAR_FESTIVALS[name]
  if (!lunar) return false
  const today = info.lunar()
  return Boolean(today) && today.month === lunar[0] && today.day === lunar[1]
}

/**
 * Does `condition` match the local date at `at`?
 *
 * @param {object} condition parsed condition
 * @param {number|Date} at local timestamp
 * @param {{level?:number, birthday?:string|null}} [ctx]
 */
export function matchesCondition(condition, at, ctx = {}) {
  const info = makeDateInfo(at instanceof Date ? at.getTime() : at)
  const params = condition || ALWAYS
  const level = Number.isFinite(Number(ctx.level)) ? Math.max(0, Math.floor(Number(ctx.level))) : 0
  const birthday = normalizeBirthday(ctx.birthday ?? null)
  if (level < params.minLevel) return false
  if (params.periods.length && !params.periods.some(name => inPeriod(name, info.hour))) return false
  if (params.hours.length && !params.hours.includes(info.hour)) return false
  if (params.days.length && !params.days.some(name => onDay(name, info.weekday))) return false
  if (params.dates.length && !params.dates.some(name => onDate(name, info, birthday))) return false
  return true
}

function resolveAt(ctx, clock) {
  const raw = ctx && ctx.at !== undefined ? ctx.at : typeof clock === 'function' ? clock() : clock
  const value = raw instanceof Date ? raw.getTime() : Number(raw)
  return Number.isFinite(value) ? value : Date.now()
}

function resolveRandom(ctx, random) {
  const fn = ctx && typeof ctx.random === 'function' ? ctx.random : random
  return typeof fn === 'function' ? fn : Math.random
}

/** Weighted pick; weights <= 0 are never chosen. */
function weightedPick(items, random, weightOf = item => item.weight ?? 1) {
  if (!items.length) return null
  const weights = items.map(item => {
    const value = Number(weightOf(item))
    return Number.isFinite(value) && value > 0 ? value : 0
  })
  const total = weights.reduce((sum, value) => sum + value, 0)
  if (!(total > 0)) return null
  let left = clamp(Number(random()) || 0, 0, 0.999999) * total
  for (let i = 0; i < items.length; i += 1) {
    left -= weights[i]
    if (left < 0) return items[i]
  }
  return items[items.length - 1]
}

function toResult(item) {
  return {
    text: item.text,
    cue: item.cue,
    prop: item.prop,
    seconds: item.seconds,
    name: item.name,
    kind: item.kind,
  }
}

/**
 * @param {object} [options]
 * @param {Function|number} [options.now] clock used when `ctx.at` is absent
 * @param {Function} [options.random] PRNG (tests pass a seeded one)
 * @param {Array} [options.entries] content rows (defaults to the generated data)
 */
export function createContent(options = {}) {
  const clock = options.now ?? Date.now
  const random = typeof options.random === 'function' ? options.random : Math.random
  const source = Array.isArray(options.entries) ? options.entries : CONTENT

  const records = []
  const warnings = []
  for (const entry of source) {
    if (!entry || typeof entry !== 'object' || typeof entry.kind !== 'string') continue
    const parsed = parseCondition(entry.condition)
    if (!parsed.ok) {
      warnings.push({ kind: entry.kind, text: entry.text, condition: entry.condition, bad: parsed.bad })
      continue // a typo must not become an always-available line
    }
    records.push({ entry, condition: parsed.condition })
  }
  if (warnings.length && typeof console !== 'undefined' && typeof console.warn === 'function') {
    console.warn(`[content] skipped ${warnings.length} line(s) with unreadable conditions: ` +
      warnings.map(item => item.bad).join(', '))
  }

  const recentTexts = []
  let lastSkitName = null

  function context(ctx) {
    const at = resolveAt(ctx, clock)
    const params = ctx && typeof ctx === 'object' ? ctx : {}
    return {
      at,
      level: Number.isFinite(Number(params.level)) ? Math.max(0, Math.floor(Number(params.level))) : 0,
      birthday: normalizeBirthday(params.birthday ?? null),
      chime: Boolean(params.chime),
      random: resolveRandom(params, random),
    }
  }

  /**
   * Every eligible row of `kind` for this moment, each with its `weight`
   * (×15 date, ×4 condition, ×1 plain). `ctx.chime` selects the 整点 pool.
   */
  function candidates(kind, ctx = {}) {
    const params = context(ctx)
    const out = []
    for (const record of records) {
      if (record.entry.kind !== kind) continue
      if (params.chime !== record.condition.chime) continue
      if (!matchesCondition(record.condition, params.at, params)) continue
      out.push({ ...record.entry, weight: conditionBoost(record.condition) })
    }
    return out
  }

  function remember(text) {
    if (typeof text !== 'string' || !text) return
    recentTexts.push(text)
    while (recentTexts.length > 2) recentTexts.shift()
  }

  function pickFrom(pool, params) {
    if (!pool.length) return null
    let choices = pool.filter(item => !item.text || !recentTexts.includes(item.text))
    if (!choices.length) choices = pool
    const picked = weightedPick(choices, params.random)
    if (!picked) return null
    remember(picked.text)
    return toResult(picked)
  }

  /** One eligible line, or null when this kind has nothing to say right now. */
  function pick(kind, ctx = {}) {
    const params = context(ctx)
    return pickFrom(candidates(kind, { ...ctx, at: params.at }), params)
  }

  /** 整点报时: the `整点` lines whose hour is the current one. */
  function pickChime(ctx = {}) {
    const params = context({ ...ctx, chime: true })
    return pickFrom(candidates('mutter', { ...ctx, chime: true, at: params.at }), params)
  }

  /** An eligible skit as a scene: `{ name, prop, steps }`, or null. */
  function pickSkit(ctx = {}) {
    const params = context(ctx)
    const pool = candidates('skits', { ...ctx, at: params.at })
    if (!pool.length) return null
    const groups = new Map()
    for (const line of pool) {
      if (!groups.has(line.name)) groups.set(line.name, [])
      groups.get(line.name).push(line)
    }
    let list = [...groups.values()]
    if (list.length > 1 && lastSkitName) {
      list = list.filter(lines => lines[0].name !== lastSkitName)
    }
    const picked = weightedPick(
      list.map(lines => ({ lines, weight: Math.max(...lines.map(line => line.weight)) })),
      params.random,
      item => item.weight,
    )
    if (!picked) return null
    const lines = picked.lines
    lastSkitName = lines[0].name
    return {
      name: lines[0].name,
      prop: lines.find(line => line.prop)?.prop ?? null,
      steps: lines.map(line => ({ text: line.text, cue: line.cue, seconds: line.seconds, prop: line.prop })),
    }
  }

  /** One named skit, ignoring conditions (debug / “想马上看一个”). */
  function skit(name) {
    const lines = records
      .filter(record => record.entry.kind === 'skits' && record.entry.name === name)
      .map(record => ({ ...record.entry }))
    if (!lines.length) return null
    return {
      name,
      prop: lines.find(line => line.prop)?.prop ?? null,
      steps: lines.map(line => ({ text: line.text, cue: line.cue, seconds: line.seconds, prop: line.prop })),
    }
  }

  function stats() {
    const counts = {}
    for (const record of records) counts[record.entry.kind] = (counts[record.entry.kind] || 0) + 1
    return { counts, warnings: warnings.slice(), recent: recentTexts.slice(), lastSkit: lastSkitName }
  }

  return {
    /** Rows per source file (after dropping unreadable conditions). */
    stats,
    warnings,
    candidates,
    pick,
    pickChime,
    pickSkit,
    skit,
    /** Reset the recent-text memory (a fresh session / tests). */
    reset() {
      recentTexts.length = 0
      lastSkitName = null
    },
  }
}
