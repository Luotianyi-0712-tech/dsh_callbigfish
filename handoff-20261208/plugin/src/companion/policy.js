/**
 * Companion policy — the single place that decides "may I speak now?".
 *
 * Everything is budgeted on one clock: the delivery gate (do we even wake the
 * companion session for this observation?) and the speech gate (may the reply
 * it produced reach the stage?). Time and randomness are injected so the tests
 * run on a fixed clock with no sleeps.
 *
 * Rules (CONTRACT §4):
 *  - mute, DND keys and quiet hours silence both gates;
 *  - delivery is probabilistic: `pSpeak + (intensity-5)*8`, clamped to 10–95,
 *    but a scene change always gets through the session (no dice);
 *  - speech is capped: ≤speakPer10Min / speakPerHour / speakPerDay sliding
 *    windows, plus textPerHour across text+voice;
 *  - an ignored streak (spoken, then no owner activity) decays to 30 min / 2 h
 *    of silence;
 *  - the same picture hash within 24 h and the same scene+gist topic within
 *    10 min are deduped.
 *
 * 节拍模式（cadence，companion 2.2）
 * --------------------------------
 * 「说话间隔」`minGapSec > 0` 不是普通的闸门，而是用户显式设下的**节拍**：
 * 从上次成功发布起每过 N 秒，只要手里有一条带材料的观察（见
 * `hasObservationMaterial`），就必须说一句。所以 `minGapSec > 0` 时本策略进入
 * 节拍模式，`canDeliver` / `canSpeak` 在「到点」后跳过投骰子、强度门槛、去重、
 * 话题冷却、忽略连击以及全部说话预算（10 分钟 / 1 小时 / 今天 / textPerHour）。
 *
 * 仍然尊重用户显式关掉的东西：静音、安静时段、`passion==='quiet'`（安静档优先，
 * 因为那是用户自己选的档位，不因「设了间隔」被绕过），以及真正不可用的硬 DND
 * （`approvalPending` / `fullscreen` / `meeting`）。`DND_NON_BLOCKING_KEYS` 里的
 * 事实照旧只展示、不阻断。
 *
 * 节拍以「上次成功发布」（`recordSpoken` 的 `lastSpokenAt`）为起点：发布失败或
 * 被丢弃不重置计时。判定口径统一走 `policy.cadenceAt(at)`，状态里同时给出
 * `cadence: { enabled, dueAt, due }`。
 */

import { hasObservationMaterial } from './observation.js'

const MINUTE = 60_000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR

/** DND switches, in the order used for `dnd:<key>` reasons. */
export const DND_KEYS = Object.freeze([
  'mainBusy',
  'approvalPending',
  'subagentRunning',
  'fullscreen',
  'meeting',
  'inputActive',
  'screenShared',
])

/**
 * DND keys that are tracked/displayed but must never silence her.
 *
 * Turn/background facts (`mainBusy`, `subagentRunning`) and ambient activity
 * (`inputActive`, `screenShared`) are not "the owner is unavailable": a missed
 * `turn/end`, a crash, or merely moving the mouse used to mute the companion
 * forever (field bugs). They stay visible in state/UI but never gate speech;
 * only deliberate hard blocks (`approvalPending`, `fullscreen`, `meeting`)
 * silence her. Interrupting typing is handled by the ignored streak and speech
 * budgets instead of a 15 s live gate.
 */
export const DND_NON_BLOCKING_KEYS = Object.freeze(['mainBusy', 'subagentRunning', 'inputActive', 'screenShared'])

/** Durable turn facts: no producer refresh ⇒ expire from state after this TTL. */
export const DND_DURABLE_TTL_KEYS = Object.freeze(['mainBusy', 'subagentRunning'])

/** DND keys that are short-lived observations, not durable turn state. */
export const DND_FACT_KEYS = Object.freeze([
  'fullscreen',
  'meeting',
  'inputActive',
  'screenShared',
])

/**
 * 热情程度（陪伴设置里可写）：
 *  - `quiet`  只在被叫到时才开口（不主动搭话）；
 *  - `normal` 按观察强度与预算自然插话；
 *  - `warm`   更主动：主动开口的门槛更低，语气也更热络。
 * 说话间隔（`minGapSec`）对三档一视同仁，热情档不会绕过它。
 */
export const PASSION_IDS = Object.freeze(['quiet', 'normal', 'warm'])

export const POLICY_DEFAULTS = Object.freeze({
  speakPer10Min: 3,
  speakPerHour: 6,
  speakPerDay: 30,
  // Companion 2.0「说话间隔」: 两次主动开口之间的最小间隔（秒）。0 = 关闭。
  // 预算管的是「单位时间说几句」，这个管的是「别一直连珠炮」。
  // 2.2 起 >0 即进入节拍模式：到点就必须说（见文件头的节拍注释）。
  minGapSec: 0,
  // 热情程度：陪伴设置可写，持久化在 companion-settings.json。
  passion: 'normal',
  textPerHour: 12,
  quietHours: ['23:30-08:00'],
  duplicateHashHours: 24,
  topicCooldownMin: 10,
  // An ignored streak now recovers quickly: 5 min at 2 misses, 10 min at 3+.
  ignored2QuietMin: 5,
  ignored3QuietMin: 10,
  // Facts (fullscreen/input/meeting/screen-share) only arrive with a sample;
  // if the producer stops (vision unavailable, browser paused, shell hidden)
  // they must expire instead of silencing the companion forever.
  dndFactTtlMs: 45_000,
  // Typing is a much shorter fact than "a game is fullscreen".
  inputActiveTtlMs: 15_000,
  // A missed turn/end must not leave `mainBusy/subagentRunning` true forever;
  // after this long without a producer refresh the fact is dropped from state.
  durableDndTtlMs: 10 * 60_000,
})

const POLICY_KEYS = Object.keys(POLICY_DEFAULTS)

const clamp = (value, min, max) => Math.min(max, Math.max(min, value))

function finiteOr(value, fallback) {
  const number = Number(value)
  return Number.isFinite(number) ? number : fallback
}

function positiveOr(value, fallback) {
  const number = finiteOr(value, fallback)
  return number > 0 ? number : fallback
}

function normalizeQuietHours(value) {
  const list = Array.isArray(value) ? value : typeof value === 'string' ? [value] : []
  const windows = []
  for (const entry of list) {
    if (typeof entry !== 'string') continue
    const match = /^(\d{1,2}):(\d{2})\s*-\s*(\d{1,2}):(\d{2})$/.exec(entry.trim())
    if (!match) continue
    const start = Number(match[1]) * 60 + Number(match[2])
    const end = Number(match[3]) * 60 + Number(match[4])
    if (start < 0 || start >= 1440 || end < 0 || end >= 1440) continue
    if (start === end) continue
    windows.push({ start, end })
  }
  return windows
}

function flatPolicyOf(config) {
  if (!config || typeof config !== 'object') return {}
  if (config.policy && typeof config.policy === 'object') return config.policy
  const out = {}
  for (const key of POLICY_KEYS) {
    if (config[key] !== undefined) out[key] = config[key]
  }
  return out
}

function intensityTier(value) {
  const number = finiteOr(value, 5)
  if (number >= 8) return 'high'
  if (number >= 5) return 'mid'
  return 'low'
}

function chanceTier(chance) {
  if (chance >= 70) return 'high'
  if (chance >= 40) return 'mid'
  return 'low'
}

function topicKeyOf(obs) {
  const scene = typeof obs?.scene === 'string' ? obs.scene.trim().toLowerCase() : 'unknown'
  const gist = typeof obs?.gist === 'string' ? obs.gist.slice(0, 24) : ''
  return `${scene}|${gist}`
}

export function createCompanionPolicy({ config = {}, now = Date.now, random = Math.random, logger = null } = {}) {
  const clock = typeof now === 'function' ? now : Date.now
  const roll = typeof random === 'function' ? random : Math.random
  const flat = flatPolicyOf(config)
  const screen = config && typeof config.screen === 'object' ? config.screen : {}

  const cfg = {
    speakPer10Min: positiveOr(flat.speakPer10Min, POLICY_DEFAULTS.speakPer10Min),
    speakPerHour: positiveOr(flat.speakPerHour, POLICY_DEFAULTS.speakPerHour),
    speakPerDay: positiveOr(flat.speakPerDay, POLICY_DEFAULTS.speakPerDay),
    textPerHour: positiveOr(flat.textPerHour, POLICY_DEFAULTS.textPerHour),
    minGapSec: clamp(finiteOr(flat.minGapSec, POLICY_DEFAULTS.minGapSec), 0, 3600),
    passion: PASSION_IDS.includes(flat.passion) ? flat.passion : POLICY_DEFAULTS.passion,
    duplicateHashHours: positiveOr(flat.duplicateHashHours, POLICY_DEFAULTS.duplicateHashHours),
    topicCooldownMin: positiveOr(flat.topicCooldownMin, POLICY_DEFAULTS.topicCooldownMin),
    ignored2QuietMin: positiveOr(flat.ignored2QuietMin, POLICY_DEFAULTS.ignored2QuietMin),
    ignored3QuietMin: positiveOr(flat.ignored3QuietMin, POLICY_DEFAULTS.ignored3QuietMin),
    dndFactTtlMs: positiveOr(flat.dndFactTtlMs, POLICY_DEFAULTS.dndFactTtlMs),
    inputActiveTtlMs: positiveOr(flat.inputActiveTtlMs, POLICY_DEFAULTS.inputActiveTtlMs),
    durableDndTtlMs: positiveOr(flat.durableDndTtlMs, POLICY_DEFAULTS.durableDndTtlMs),
    quietHours: normalizeQuietHours(flat.quietHours ?? POLICY_DEFAULTS.quietHours),
  }
  const pSpeak = clamp(finiteOr(screen.pSpeak ?? config?.pSpeak, 60), 0, 100)

  const dnd = Object.fromEntries(DND_KEYS.map(key => [key, false]))
  const dndAt = Object.fromEntries(DND_KEYS.map(key => [key, 0]))
  // Per-key, per-source facts. A background browser tab saying "not
  // fullscreen" must not erase the shell's foreground fullscreen fact.
  const dndSources = new Map(DND_KEYS.map(key => [key, new Map()]))
  const dndTtl = Object.fromEntries(DND_KEYS.map(key => [key, 0]))
  for (const key of DND_KEYS) dndTtl[key] = key === 'inputActive' ? cfg.inputActiveTtlMs : cfg.dndFactTtlMs

  let mutedUntil = 0
  let muteReason = null
  /** @type {{at:number, source:string, text:string, hash:string|null, channel:string}[]} */
  let spoken = []
  /** @type {{hash:string, at:number, kind:'observation'|'spoken'}[]} */
  let hashes = []
  /** @type {{key:string, at:number}[]} */
  let topics = []
  let ignoredStreak = 0
  let lastSpokenAt = null
  let lastSpeechText = null
  let lastHash = null
  let lastObservationAt = null
  let lastUserActivityAt = null
  let warnedInvalidQuiet = false

  function prune(at) {
    const hashFloor = at - cfg.duplicateHashHours * HOUR
    const topicFloor = at - cfg.topicCooldownMin * MINUTE
    const speakFloor = at - DAY
    spoken = spoken.filter(entry => entry.at >= speakFloor)
    hashes = hashes.filter(entry => entry.at >= hashFloor)
    topics = topics.filter(entry => entry.at >= topicFloor)
  }

  function countWithin(windowMs, at) {
    let count = 0
    for (const entry of spoken) if (at - entry.at < windowMs) count += 1
    return count
  }

  function releaseAt(windowMs, at, limit) {
    const inWindow = spoken.filter(entry => at - entry.at < windowMs)
    if (inWindow.length < limit) return null
    const index = inWindow.length - limit
    return inWindow[index].at + windowMs
  }

  function activeDndKey(at = clock()) {
    for (const key of DND_KEYS) {
      // Background subagent work is not a reason to stay silent.
      if (DND_NON_BLOCKING_KEYS.includes(key)) continue
      if (!dnd[key]) continue
      if (DND_FACT_KEYS.includes(key)) {
        const stamp = dndAt[key] || 0
        const ttl = dndTtl[key] || factTtlFor(key)
        if (!stamp || at - stamp > ttl) continue
      }
      return key
    }
    return null
  }

  function quietUntil(at) {
    if (cfg.quietHours.length === 0) return null
    const date = new Date(at)
    const minuteOfDay = date.getHours() * 60 + date.getMinutes()
    for (const window of cfg.quietHours) {
      const inside = window.start < window.end
        ? minuteOfDay >= window.start && minuteOfDay < window.end
        : minuteOfDay >= window.start || minuteOfDay < window.end
      if (!inside) continue
      const end = new Date(at)
      end.setHours(Math.floor(window.end / 60), window.end % 60, 0, 0)
      if (end.getTime() <= at) end.setDate(end.getDate() + 1)
      return end.getTime()
    }
    return null
  }

  function ignoredUntil() {
    if (ignoredStreak < 2 || lastSpokenAt == null) return null
    const minutes = ignoredStreak >= 3 ? cfg.ignored3QuietMin : cfg.ignored2QuietMin
    return lastSpokenAt + minutes * MINUTE
  }

  /**
   * 节拍模式的唯一判定口径（`minGapSec > 0` 即开启）。
   *
   * @returns {{enabled:boolean, dueAt:number|null, due:boolean}}
   *  - `dueAt`：下一次必须开口的时刻；`0` 表示「还没说过，现在就到点」；
   *    关闭时为 `null`。
   *  - `due`：`at >= dueAt`，即这一拍已经到点了。
   */
  function cadenceAt(at) {
    const stamp = Number.isFinite(at) ? at : clock()
    const enabled = cfg.minGapSec > 0
    if (!enabled) return { enabled: false, dueAt: null, due: false }
    const dueAt = Number.isFinite(lastSpokenAt) ? lastSpokenAt + cfg.minGapSec * 1000 : 0
    return { enabled: true, dueAt, due: stamp >= dueAt }
  }

  function findHash(hash, at, kind = null) {
    if (typeof hash !== 'string' || hash.length === 0) return null
    for (const entry of hashes) {
      if (entry.hash !== hash) continue
      if (kind && entry.kind !== kind) continue
      if (at - entry.at < cfg.duplicateHashHours * HOUR) return entry
    }
    return null
  }

  function findTopic(key, at) {
    for (const entry of topics) {
      if (entry.key !== key) continue
      if (at - entry.at < cfg.topicCooldownMin * MINUTE) return entry
    }
    return null
  }

  function rememberHash(hash, at, kind) {
    if (typeof hash !== 'string' || hash.length === 0) return
    hashes.push({ hash, at, kind })
  }

  function factTtlFor(key) {
    if (key === 'inputActive') return cfg.inputActiveTtlMs
    return cfg.dndFactTtlMs
  }

  /** Recompute one merged key from its per-source facts. */
  function foldDndKey(key, at) {
    const sources = dndSources.get(key)
    let merged = false
    let latest = 0
    let ttl = factTtlFor(key)
    for (const entry of sources.values()) {
      if (!entry.value) continue
      if (DND_FACT_KEYS.includes(key)) {
        const limit = entry.ttlMs ?? factTtlFor(key)
        if (at - entry.at > limit) continue
        ttl = Math.max(ttl, limit)
      } else if (DND_DURABLE_TTL_KEYS.includes(key)) {
        // Stale turn facts expire from state as well (they no longer block).
        const limit = entry.ttlMs ?? cfg.durableDndTtlMs
        if (at - entry.at > limit) continue
        ttl = Math.max(ttl, limit)
      }
      merged = true
      latest = Math.max(latest, entry.at)
    }
    dnd[key] = merged
    if (merged) {
      dndAt[key] = latest
      dndTtl[key] = ttl
    }
  }

  /**
   * Merge one producer's DND facts.
   *
   * @param patch - `{ [DND_KEYS]: boolean }`
   * @param options.source - producer id (`host`/`screen`/`browser`/`web`)
   * @param options.ttlMs - override the fact TTL for this key
   */
  function setDnd(patch = {}, { source = 'host', at, ttlMs = null } = {}) {
    if (!patch || typeof patch !== 'object') return getDnd()
    const stamp = Number.isFinite(at) ? at : clock()
    const who = typeof source === 'string' && source ? source : 'host'
    for (const key of DND_KEYS) {
      if (patch[key] === undefined) continue
      const map = dndSources.get(key)
      map.set(who, { value: Boolean(patch[key]), at: stamp, ttlMs })
      foldDndKey(key, stamp)
    }
    return getDnd()
  }

  /** Drop every fact a layer produced (e.g. browser adapter stopped). */
  function clearDndSource(source) {
    const who = typeof source === 'string' && source ? source : 'host'
    const stamp = clock()
    for (const key of DND_KEYS) {
      dndSources.get(key).delete(who)
      foldDndKey(key, stamp)
    }
    return getDnd()
  }

  function getDnd() {
    // Sampling facts expire; reading the switches must reflect the same truth
    // the gates use, otherwise a stale `fullscreen:true` would sit in the panel.
    // Durable turn facts get a long TTL for the same reason (missed turn/end).
    const at = clock()
    for (const key of DND_FACT_KEYS) foldDndKey(key, at)
    for (const key of DND_DURABLE_TTL_KEYS) foldDndKey(key, at)
    return { ...dnd }
  }

  /** Boot hook: a crash/restart must not inherit a previous run's turn facts. */
  function clearDurableDndFacts({ at } = {}) {
    const stamp = Number.isFinite(at) ? at : clock()
    for (const key of DND_DURABLE_TTL_KEYS) {
      dndSources.get(key).set('host', { value: false, at: stamp, ttlMs: null })
      foldDndKey(key, stamp)
    }
    return getDnd()
  }

  function noteUserActivity({ at, sessionId = null } = {}) {
    lastUserActivityAt = Number.isFinite(at) ? at : clock()
    ignoredStreak = 0
    void sessionId
  }

  function muteFor(ms, reason = 'user') {
    mutedUntil = clock() + Math.max(0, finiteOr(ms, 0))
    muteReason = reason
    return { mutedUntil, muted: mutedUntil > clock(), reason }
  }

  function unmute() {
    mutedUntil = 0
    muteReason = null
    return { mutedUntil, muted: false, reason: null }
  }

  function isMuted(at = clock()) {
    return mutedUntil > at
  }

  function canDeliver(obs = {}, { sceneChanged = false, at } = {}) {
    const stamp = Number.isFinite(at) ? at : clock()
    prune(stamp)
    const intensity = clamp(finiteOr(obs?.intensity, 5), 0, 10)
    const chance = cfg.passion === 'warm'
      ? 95
      : clamp(Math.round(pSpeak + (intensity - 5) * 8), 10, 95)
    const tier = chanceTier(chance)
    const blocked = reason => ({ ok: false, reason, chance, tier, waitUntil: null })

    if (isMuted(stamp)) return { ...blocked('muted'), waitUntil: mutedUntil }
    // 「安静」档：不主动搭话，只有他开口（reply）才说话。
    if (cfg.passion === 'quiet') return blocked('passion-quiet')
    const dndKey = activeDndKey(stamp)
    if (dndKey) return blocked(`dnd:${dndKey}`)
    const quiet = quietUntil(stamp)
    if (quiet) return { ...blocked('quiet-hours'), waitUntil: quiet }

    // 节拍模式：到点 + 有可用的观察 → 必须送进会话。骰子、去重、话题冷却都不看：
    // 用户设的是「每 N 秒一句」，不是「每 N 秒掷一次骰子」。
    if (cadenceAt(stamp).due && hasObservationMaterial(obs)) {
      return { ok: true, reason: 'cadence', chance, tier, waitUntil: null }
    }

    const hashEntry = findHash(obs?.hash, stamp)
    if (hashEntry) return { ...blocked('duplicate-hash'), waitUntil: hashEntry.at + cfg.duplicateHashHours * HOUR }

    const topic = topicKeyOf(obs)
    const topicEntry = findTopic(topic, stamp)
    if (topicEntry) return { ...blocked('topic-cooldown'), waitUntil: topicEntry.at + cfg.topicCooldownMin * MINUTE }

    // A scene change must always reach the session: the scoped section has to
    // switch even if the delivery dice would say "not this time".
    if (sceneChanged) return { ok: true, reason: 'scene-changed', chance, tier, waitUntil: null }

    return roll() * 100 < chance
      ? { ok: true, reason: 'ok', chance, tier, waitUntil: null }
      : { ok: false, reason: 'chance', chance, tier, waitUntil: null }
  }

  function canSpeak({ source, text = '', intensity = 5, hash = null, at, isUserTurn = false } = {}) {
    const stamp = Number.isFinite(at) ? at : clock()
    prune(stamp)
    const tier = intensityTier(intensity)
    // 节拍模式下「说」的门槛完全不同：只有用户显式关掉的东西还算数。
    const cadence = cadenceAt(stamp)
    const blocked = (reason, waitUntil = null) => ({
      ok: false,
      reason,
      waitUntil,
      tier,
      cadence,
    })
    void source
    void text

    if (isMuted(stamp)) return blocked('muted', mutedUntil)
    // 安静档优先于节拍：两者同时设了的时候，用户显式选的档位（只在被叫到时说话）
    // 不被「每隔 N 秒」绕过。没设间隔时这里不改既有行为（导演自己会返回
    // passion-quiet，回话路径不受影响）。
    if (cadence.enabled && cfg.passion === 'quiet') return blocked('passion-quiet')
    const dndKey = activeDndKey(stamp)
    if (dndKey) return blocked(`dnd:${dndKey}`)
    if (isUserTurn) return blocked('user-turn')
    const quiet = quietUntil(stamp)
    if (quiet) return blocked('quiet-hours', quiet)
    const ignoreUntil = ignoredUntil()
    if (!cadence.enabled && ignoreUntil != null && stamp < ignoreUntil) return blocked('ignored-streak', ignoreUntil)

    if (cfg.minGapSec > 0 && Number.isFinite(lastSpokenAt) && stamp - lastSpokenAt < cfg.minGapSec * 1000) {
      return blocked('min-gap', lastSpokenAt + cfg.minGapSec * 1000)
    }

    // 到点：节拍模式跳过忽略连击、重复画面、话题冷却和全部说话预算。
    if (cadence.enabled) return { ok: true, reason: 'cadence', waitUntil: null, tier, cadence }

    const hashEntry = findHash(hash, stamp, 'spoken')
    if (hashEntry) return blocked('duplicate-hash', hashEntry.at + cfg.duplicateHashHours * HOUR)

    const violations = []
    if (countWithin(10 * MINUTE, stamp) >= cfg.speakPer10Min) {
      violations.push({ reason: 'budget:10min', waitUntil: releaseAt(10 * MINUTE, stamp, cfg.speakPer10Min) })
    }
    if (countWithin(HOUR, stamp) >= cfg.speakPerHour) {
      violations.push({ reason: 'budget:hour', waitUntil: releaseAt(HOUR, stamp, cfg.speakPerHour) })
    }
    if (countWithin(DAY, stamp) >= cfg.speakPerDay) {
      violations.push({ reason: 'budget:day', waitUntil: releaseAt(DAY, stamp, cfg.speakPerDay) })
    }
    if (countWithin(HOUR, stamp) >= cfg.textPerHour) {
      violations.push({ reason: 'text-per-hour', waitUntil: releaseAt(HOUR, stamp, cfg.textPerHour) })
    }
    if (violations.length > 0) {
      const waitUntil = Math.max(...violations.map(item => item.waitUntil ?? stamp))
      return blocked(violations[0].reason, waitUntil)
    }

    return { ok: true, reason: 'ok', waitUntil: null, tier, cadence }
  }

  function recordSpoken({ source = 'companion', text = '', hash = null, at, channel = 'text' } = {}) {
    const stamp = Number.isFinite(at) ? at : clock()
    prune(stamp)
    spoken.push({ at: stamp, source, text, hash, channel })
    rememberHash(hash, stamp, 'spoken')
    lastSpokenAt = stamp
    lastSpeechText = text
    lastHash = hash
    ignoredStreak += 1
    prune(stamp)
    return { seen: spoken.length, ignoredStreak }
  }

  function recordObservation(obs = {}, { at } = {}) {
    const stamp = Number.isFinite(at) ? at : clock()
    prune(stamp)
    lastObservationAt = stamp
    rememberHash(obs?.hash, stamp, 'observation')
    topics.push({ key: topicKeyOf(obs), at: stamp })
    prune(stamp)
  }

  function snapshot() {
    const stamp = clock()
    prune(stamp)
    const speak10Min = countWithin(10 * MINUTE, stamp)
    const speakHour = countWithin(HOUR, stamp)
    const speakDay = countWithin(DAY, stamp)
    const textHour = countWithin(HOUR, stamp)
    // 「下次最早能开口」：间隔闸门的绝对时刻（0 = 现在就能说）。
    const nextSpeakAt = cfg.minGapSec > 0 && Number.isFinite(lastSpokenAt)
      ? lastSpokenAt + cfg.minGapSec * 1000
      : 0
    return {
      speak10Min,
      speakHour,
      speakDay,
      textHour,
      // Shapes the companion panel already reads: window counts under
      // `windows`, configured limits flat next to the counts.
      windows: { tenMin: speak10Min, hour: speakHour, day: speakDay },
      speakPer10Min: cfg.speakPer10Min,
      speakPerHour: cfg.speakPerHour,
      speakPerDay: cfg.speakPerDay,
      textPerHour: cfg.textPerHour,
      limits: {
        speakPer10Min: cfg.speakPer10Min,
        speakPerHour: cfg.speakPerHour,
        speakPerDay: cfg.speakPerDay,
        textPerHour: cfg.textPerHour,
      },
      dnd: getDnd(),
      // How long a true fact has been sitting there (stale turn residue is
      // visible in the panel instead of silently gating speech).
      dndAgeMs: (() => {
        const out = {}
        const current = getDnd()
        for (const key of DND_KEYS) {
          if (current[key]) out[key] = Math.max(0, stamp - (dndAt[key] || 0))
        }
        return out
      })(),
      muted: isMuted(stamp),
      mutedUntil,
      muteReason,
      quiet: quietUntil(stamp) != null,
      quietUntil: quietUntil(stamp),
      ignoredStreak,
      // The panel shows "她暂时安静：还需 X 分" from these two fields.
      ignoredUntil: ignoredUntil(),
      ignoredRemainingMs: (() => {
        const until = ignoredUntil()
        return until == null ? 0 : Math.max(0, until - stamp)
      })(),
      lastSpokenAt,
      minGapSec: cfg.minGapSec,
      passion: cfg.passion,
      nextSpeakAt,
      gapRemainingMs: Math.max(0, nextSpeakAt - stamp),
      // 节拍模式：设置页 / 状态接口据此显示「下次到点」与「现在是否到点」，
      // 不需要自己从 minGapSec 猜。
      cadence: cadenceAt(stamp),
      lastSpeechText,
      lastHash,
      lastObservationAt,
      lastUserActivityAt,
      recentHashes: hashes.length,
      recentTopics: topics.length,
    }
  }

  if (cfg.quietHours.length === 0 && Array.isArray(flat.quietHours) && flat.quietHours.length > 0 && !warnedInvalidQuiet) {
    warnedInvalidQuiet = true
    logger?.warn?.('companion policy: ignored unparsable quietHours entries')
  }

  /**
   * Companion 2.0「说话间隔」: runtime-only minimum gap between utterances.
   * Clamped 0..3600s; `0` disables the gate. Not persisted — a restart falls
   * back to the configured `minGapSec`.
   *
   * Companion 2.2: `> 0` is not just a minimum gap, it switches the policy into
   * 节拍模式 (see the file header) — every N seconds a line must be produced.
   */
  function setMinGap(seconds) {
    const next = clamp(finiteOr(seconds, cfg.minGapSec), 0, 3600)
    cfg.minGapSec = next
    return next
  }

  /** 热情程度（`quiet` / `normal` / `warm`）；未知档位保持原值。 */
  function setPassion(tier) {
    if (!PASSION_IDS.includes(tier)) return cfg.passion
    cfg.passion = tier
    return cfg.passion
  }

  return {
    setDnd,
    getDnd,
    setMinGap,
    setPassion,
    passion: () => cfg.passion,
    noteUserActivity,
    canDeliver,
    canSpeak,
    recordSpoken,
    recordObservation,
    muteFor,
    unmute,
    isMuted,
    setDnd,
    clearDndSource,
    clearDurableDndFacts,
    cadenceAt,
    snapshot,
    get config() {
      return { ...cfg, pSpeak }
    },
  }
}
