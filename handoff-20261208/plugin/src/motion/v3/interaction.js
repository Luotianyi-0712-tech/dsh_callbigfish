/**
 * Interaction state machine (S5) — taps, multi-taps, hover, drag.
 *
 * Ported from DeepFish `Behavior.cs:182-247` (`Zone`/`ClickMood`/`ClickSpan`)
 * and `PetWindow.Touch.cs:480-506` (hover), adapted to the owner's S5 list.
 * The module is pure state + event emission: no DOM, no renderer import, no
 * timers. The caller injects `now()` and feeds zones from `regions.js`; the
 * wiring worker decides what a `mood`/`flash`/`outfit`/`gesture` event means.
 *
 * Click window: every tap stays in a 2.5 s queue. Conditions are evaluated in
 * the METHOD §5.5 priority order, and **exactly one** action fires per tap:
 *
 *   1. total ≥ 5                  → mood 挨打 (steel basin), 8 s cooldown, clears all
 *   2. same-side face ≥ 3         → mood 戳脸 + flash 脸红, 3 s cooldown, clears that face
 *   3. body ≥ 3                   → mood lean_in, 4 s cooldown, clears body
 *   4. legs ≥ 2 (either side)     → outfit Clothes1 toggle, 1.5 s cooldown, clears legs
 *   5. shoe ≥ 1                   → outfit Clothes4 toggle, 1.5 s cooldown, clears shoe
 *   6. total ≥ 4                  → mood sway, 6 s cooldown, **total is not cleared**
 *   7. otherwise                  → the zone's single-tap reaction
 *
 * `total` only resets on the basin or when the 2.5 s window expires; a sway
 * does not clear it, so the 4th tap sways and the 5th still reaches the basin.
 * A region action that is still cooling down degrades to a single reaction —
 * it never queues and never falls through to sway ("冷却中降级单次").
 *
 * Direction (CONTENT #10, `Pushed` mirroring): `faceLeft` → head turns to the
 * viewer's right, `faceRight` → head turns to the viewer's left. Events carry
 * `direction: 'left' | 'right'` plus `pushed: true` for the mood player.
 */

/** 2.5 s multi-click window (DeepFish `ClickSpan`). */
export const CLICK_WINDOW_MS = 2500
/** Hover must stay 10 s on the same zone before it reacts. */
export const HOVER_MS = 10000
/** After a hover reaction, wait 30 s before another one. */
export const HOVER_COOLDOWN_MS = 30000
/** Steel-basin (挨打) cooldown. */
export const BASIN_COOLDOWN_MS = 8000
/** Same-side face blush cooldown. */
export const FACE_COOLDOWN_MS = 3000
/** Lean-in mood cooldown. */
export const LEAN_COOLDOWN_MS = 4000
/** Outfit toggle cooldown (legs and shoes share the duration, not the state). */
export const OUTFIT_COOLDOWN_MS = 1500
/** Click-sway cooldown. */
export const SWAY_COOLDOWN_MS = 6000
/** How long the face-blush flash lasts. */
export const FACE_BLUSH_MS = 3000
/** Drag distance/speed that map to a full sway impulse. */
export const DRAG_FULL_SWAY_PX = 240
export const DRAG_FULL_SWAY_SPEED = 1800

/** Every zone the state machine accepts. */
export const ZONES = Object.freeze([
  'head',
  'faceLeft',
  'faceRight',
  'handLeft',
  'handRight',
  'body',
  'skirt',
  'legLeft',
  'legRight',
  'shoe',
  'tail',
])

const ZONE_SET = new Set(ZONES)

/** Which counter a zone feeds. Face sides and each leg are counted separately. */
const COUNTER_OF = Object.freeze({
  faceLeft: 'faceLeft',
  faceRight: 'faceRight',
  body: 'body',
  legLeft: 'leg',
  legRight: 'leg',
  shoe: 'shoe',
})

/** Zone → mood for a plain tap (DeepFish `ClickMood`). */
const SINGLE_MOOD = Object.freeze({
  head: '摸头',
  body: '开心',
  skirt: '护裙',
  legLeft: '害羞',
  legRight: '害羞',
  tail: '震惊',
})

/** Zone → small reaction after a 10 s hover. */
const HOVER_MOOD = Object.freeze({
  head: '悬停头',
  faceLeft: '悬停脸',
  faceRight: '悬停脸',
  handLeft: '悬停手',
  handRight: '悬停手',
  body: '悬停身',
  skirt: '悬停裙',
  legLeft: '悬停裙',
  legRight: '悬停裙',
  shoe: '悬停裙',
  tail: '悬停尾',
})

/** Pushed mirroring: the touched cheek turns her head the other way. */
const FACE_DIRECTION = Object.freeze({
  faceLeft: 'right',
  faceRight: 'left',
})

const clamp01 = (value) => Math.min(1, Math.max(0, value))
const num = (value, fallback = 0) =>
  typeof value === 'number' && Number.isFinite(value) ? value : fallback

/**
 * Sway intensity for a finished drag. Distance and release speed both count,
 * whichever is stronger; no window physics is simulated here.
 *
 * @param {{dx?:number,dy?:number,distance?:number,durationMs?:number}} [drag]
 * @returns {number} 0–1
 */
export function swayIntensityFor(drag = {}) {
  const dx = num(drag.dx)
  const dy = num(drag.dy)
  const distance = Number.isFinite(Number(drag.distance))
    ? Math.abs(Number(drag.distance))
    : Math.hypot(dx, dy)
  const durationMs = num(drag.durationMs)
  const speed = durationMs > 0 ? distance / (durationMs / 1000) : 0
  return clamp01(Math.max(distance / DRAG_FULL_SWAY_PX, speed / DRAG_FULL_SWAY_SPEED))
}

/** Resolve the `now` option: a function, a fixed number, or `Date.now`. */
function createClock(nowOption) {
  if (typeof nowOption === 'function') {
    return {
      read: nowOption,
      push: () => {},
    }
  }
  let clock = typeof nowOption === 'number' && Number.isFinite(nowOption) ? nowOption : Date.now()
  return {
    read: () => clock,
    push(value) {
      if (typeof value === 'number' && Number.isFinite(value) && value > clock) clock = value
    },
  }
}

/**
 * Create one interaction state machine.
 *
 * @param {object} [options]
 * @param {(() => number)|number} [options.now] injectable clock (ms).
 * @param {number} [options.clothes1] initial Clothes1 (1 = short skirt).
 * @param {number} [options.clothes4] initial Clothes4 (0 = shoes on).
 */
export function createInteraction(options = {}) {
  const clock = createClock(options.now)
  const outfit = {
    Clothes1: Number.isFinite(Number(options.clothes1)) ? Number(options.clothes1) : 1,
    Clothes4: Number.isFinite(Number(options.clothes4)) ? Number(options.clothes4) : 0,
  }

  /** @type {{id:number, zone:string, at:number}[]} taps inside the window. */
  let clicks = []
  let nextClickId = 1

  /** Last click id already consumed by an action, per counter (and `total`). */
  const cleared = {
    total: 0,
    faceLeft: 0,
    faceRight: 0,
    body: 0,
    leg: 0,
    shoe: 0,
  }

  /** Earliest timestamp at which an action may fire again. */
  const readyAt = {
    basin: -Infinity,
    faceLeft: -Infinity,
    faceRight: -Infinity,
    lean: -Infinity,
    clothes1: -Infinity,
    clothes4: -Infinity,
    sway: -Infinity,
  }

  let hoverState = { zone: null, since: 0, fired: false }
  let hoverReadyAt = -Infinity

  let dragActive = false

  const stamp = (at) => {
    const value = Number.isFinite(Number(at)) ? Number(at) : clock.read()
    clock.push(value)
    return value
  }

  const prune = (at) => {
    if (!clicks.length) return
    clicks = clicks.filter((click) => at - click.at <= CLICK_WINDOW_MS)
  }

  const count = (counter, at, zones) => {
    const cutoff = cleared[counter] || 0
    let hits = 0
    for (const click of clicks) {
      if (click.id <= cutoff) continue
      if (at - click.at > CLICK_WINDOW_MS) continue
      if (zones && !zones.has(click.zone)) continue
      hits += 1
    }
    return hits
  }

  const totalCount = (at) => count('total', at, null)
  const legCount = (at) => count('leg', at, new Set(['legLeft', 'legRight']))
  const rawZoneCount = (zone, at) => {
    let hits = 0
    for (const click of clicks) {
      if (click.zone !== zone) continue
      if (at - click.at > CLICK_WINDOW_MS) continue
      hits += 1
    }
    return hits
  }

  const cooling = (key, at) => at < readyAt[key]

  const forget = (counter) => {
    cleared[counter] = nextClickId - 1
  }

  const avatar = (zone) => (FACE_DIRECTION[zone] ? { direction: FACE_DIRECTION[zone] } : {})

  /** The tap's single reaction (priority 7, also the cooling fallback). */
  const singleEvents = (zone, at, total, degraded) => {
    const base = { zone, at, priority: 7, source: 'tap', total }
    if (degraded) base.degraded = degraded
    if (zone === 'faceLeft' || zone === 'faceRight') {
      return [{ type: 'mood', name: '戳脸', ...avatar(zone), pushed: true, ...base }]
    }
    if (zone === 'handLeft' || zone === 'handRight') {
      return [{ type: 'gesture', name: 'wave_hi', ...base }]
    }
    if (SINGLE_MOOD[zone]) {
      return [{ type: 'mood', name: SINGLE_MOOD[zone], ...base }]
    }
    // Shoes have no single reaction of their own: their plain tap is the
    // outfit toggle (priority 5), so a cooling shoe tap stays silent.
    return []
  }

  const basinAction = (zone, at, total) => {
    if (cooling('basin', at)) return singleEvents(zone, at, total, 'basin')
    forget('total')
    for (const counter of ['faceLeft', 'faceRight', 'body', 'leg', 'shoe']) forget(counter)
    readyAt.basin = at + BASIN_COOLDOWN_MS
    return [{ type: 'mood', name: '挨打', zone, at, priority: 1, source: 'clicks', total }]
  }

  const faceAction = (side, at, total) => {
    const hits = count(side, at, new Set([side]))
    if (cooling(side, at)) return singleEvents(side, at, total, side)
    forget(side)
    readyAt[side] = at + FACE_COOLDOWN_MS
    return [
      {
        type: 'mood',
        name: '戳脸',
        zone: side,
        ...avatar(side),
        pushed: true,
        at,
        priority: 2,
        source: 'clicks',
        count: hits,
        total,
      },
      // ＞＜ rides on the mood recipe; blush is the extra expression the
      // owner asked for when the same cheek is poked three times.
      { type: 'flash', name: '脸红', ms: FACE_BLUSH_MS, zone: side, at },
    ]
  }

  const leanAction = (zone, at, total) => {
    const hits = count('body', at, new Set(['body']))
    if (cooling('lean', at)) return singleEvents(zone, at, total, 'lean')
    forget('body')
    readyAt.lean = at + LEAN_COOLDOWN_MS
    return [
      { type: 'mood', name: 'lean_in', zone, at, priority: 3, source: 'clicks', count: hits, total },
    ]
  }

  const legAction = (zone, at, total) => {
    const hits = legCount(at)
    if (cooling('clothes1', at)) return singleEvents(zone, at, total, 'clothes1')
    forget('leg')
    readyAt.clothes1 = at + OUTFIT_COOLDOWN_MS
    const previous = outfit.Clothes1
    outfit.Clothes1 = previous >= 0.5 ? 0 : 1
    return [
      {
        type: 'outfit',
        name: 'Clothes1',
        value: outfit.Clothes1,
        previous,
        zone,
        at,
        priority: 4,
        source: 'clicks',
        count: hits,
        total,
      },
    ]
  }

  const shoeAction = (zone, at, total) => {
    const hits = count('shoe', at, new Set(['shoe']))
    if (cooling('clothes4', at)) return singleEvents(zone, at, total, 'clothes4')
    forget('shoe')
    readyAt.clothes4 = at + OUTFIT_COOLDOWN_MS
    const previous = outfit.Clothes4
    outfit.Clothes4 = previous >= 0.5 ? 0 : 1
    return [
      {
        type: 'outfit',
        name: 'Clothes4',
        value: outfit.Clothes4,
        previous,
        zone,
        at,
        priority: 5,
        source: 'clicks',
        count: hits,
        total,
      },
    ]
  }

  const swayAction = (zone, at, total) => {
    if (cooling('sway', at)) return singleEvents(zone, at, total, 'sway')
    readyAt.sway = at + SWAY_COOLDOWN_MS
    // total deliberately survives: the next tap must still reach the basin.
    return [{ type: 'mood', name: 'sway', zone, at, priority: 6, source: 'clicks', total }]
  }

  /** METHOD §5.5 priority table — first matching condition claims the tap. */
  const decide = (zone, at) => {
    const total = totalCount(at)
    if (total >= 5) return basinAction(zone, at, total)

    const faceLeft = count('faceLeft', at, new Set(['faceLeft']))
    if (faceLeft >= 3) return faceAction('faceLeft', at, total)
    const faceRight = count('faceRight', at, new Set(['faceRight']))
    if (faceRight >= 3) return faceAction('faceRight', at, total)

    const body = count('body', at, new Set(['body']))
    if (body >= 3) return leanAction(zone, at, total)

    if (legCount(at) >= 2) return legAction(zone, at, total)

    if (count('shoe', at, new Set(['shoe'])) >= 1) return shoeAction(zone, at, total)

    if (total >= 4) return swayAction(zone, at, total)

    return singleEvents(zone, at, total, null)
  }

  /**
   * Record one tap on `zone`.
   * @param {string} zone one of `ZONES`
   * @returns {object[]} events: a `tap` plus at most one action group.
   */
  function tap(zone) {
    if (!ZONE_SET.has(zone)) return []
    const at = stamp()
    prune(at)
    const click = { id: nextClickId, zone, at }
    nextClickId += 1
    clicks.push(click)

    const events = [
      { type: 'tap', zone, count: rawZoneCount(zone, at), total: totalCount(at), at },
    ]
    events.push(...decide(zone, at))
    return events
  }

  /**
   * Point the hover tracker at a zone (or `null` to leave). Repeated calls for
   * the same zone keep the original timer; a change of zone restarts it.
   */
  function hover(zone) {
    const at = stamp()
    if (dragActive || !ZONE_SET.has(zone)) {
      hoverState = { zone: null, since: at, fired: false }
      return []
    }
    if (hoverState.zone !== zone) {
      hoverState = { zone, since: at, fired: false }
    }
    return []
  }

  /** Start a stage drag: hover is abandoned, as DeepFish does. */
  function dragStart(info = {}) {
    const at = stamp()
    dragActive = true
    hoverState = { zone: null, since: at, fired: false }
    return [{ type: 'notice', name: 'dragStart', at, ...(info.zone ? { zone: info.zone } : {}) }]
  }

  /**
   * End a stage drag. The returned `notice` carries the sway intensity
   * (`sway`/`intensity`) for the renderer's spring; no physics runs here.
   */
  function dragEnd(info = {}) {
    const at = stamp()
    if (!dragActive) return []
    dragActive = false
    const intensity = swayIntensityFor(info)
    return [
      {
        type: 'notice',
        name: 'dragEnd',
        at,
        sway: intensity,
        intensity,
        dx: num(info.dx),
      },
    ]
  }

  /**
   * Advance time: prune the click window and fire a hover reaction when the
   * pointer has rested 10 s and the 30 s cooldown is over.
   * @param {number} [at] explicit timestamp (ms)
   * @returns {object[]} events (`mood` + `notice` for hover)
   */
  function tick(at) {
    const now = stamp(at)
    prune(now)
    const events = []
    if (
      hoverState.zone &&
      !hoverState.fired &&
      now - hoverState.since >= HOVER_MS &&
      now >= hoverReadyAt
    ) {
      const zone = hoverState.zone
      events.push({
        type: 'mood',
        name: HOVER_MOOD[zone],
        zone,
        at: now,
        source: 'hover',
      })
      events.push({ type: 'notice', name: 'hover', zone, at: now })
      hoverState.fired = true
      hoverReadyAt = now + HOVER_COOLDOWN_MS
    }
    return events
  }

  /** Read-only counters/state, mainly for tests and the debug HUD. */
  function snapshot() {
    const at = clock.read()
    return {
      at,
      total: totalCount(at),
      counts: {
        faceLeft: count('faceLeft', at, new Set(['faceLeft'])),
        faceRight: count('faceRight', at, new Set(['faceRight'])),
        body: count('body', at, new Set(['body'])),
        leg: legCount(at),
        shoe: count('shoe', at, new Set(['shoe'])),
      },
      clicks: clicks.length,
      outfit: { ...outfit },
      hover: {
        zone: hoverState.zone,
        elapsedMs: hoverState.zone ? at - hoverState.since : 0,
        fired: hoverState.fired,
      },
      dragging: dragActive,
    }
  }

  return { tap, hover, dragStart, dragEnd, tick, snapshot }
}
