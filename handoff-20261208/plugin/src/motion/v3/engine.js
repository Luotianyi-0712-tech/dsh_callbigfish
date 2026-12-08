/**
 * v3 performance engine — the single entry point used by the stage page and by
 * the Node tests.
 *
 *   createEngine({ seed, script }) -> {
 *     tick(dtMs, ctx) -> { params, events, state }
 *     applyEvent(event), performText(text),
 *     setScript(events), snapshot()
 *   }
 *
 * Layering per frame (why this order):
 *   the caller (Behavior / speaking director / a cue) decides *what* to perform
 *   -> pose player / expression stack / hand lane animate their own channels
 *   with independent springs -> composer merges into one writable map ->
 *   renderer applies it, then physics runs.
 *
 * S6b removed the in-engine director: idle comes from the client's Behavior
 * layer and the speech rhythm from `speaking-director.js`, so the engine has
 * exactly one scheduler (whoever hands it events) and never acts on its own
 * during a quiet chat. `createEngine({director})` is still accepted and ignored
 * so older callers keep working.
 *
 * The engine is pure JS (no DOM, no fs). Poses come from `moods.toPoses()`:
 * every DeepFish mood is a pose-player recipe for the body axes, while its
 * face keys / one-shot tracks stay in the mood and are applied by the Body DSL.
 *
 * Ambient layer: even after a pose settles, the head drifts, the eyes dart, the
 * chest breathes and the body sways (DeepFish G1/G2, `ambient.js`). That is
 * what keeps the "dead zone" metric near 0 % between poses — v2 only had a
 * ±0.8° wobble and no actual performance on top.
 *
 * Gaze layer (`gaze.js`): a four-state machine owns the eyes and the additive
 * head offset — tracking the pointer, idle, action, speaking. While it is
 * tracking, ambient's own big motion is suppressed (owner's rule: "追视时不叠加
 * 其他动作"); an action pauses tracking and tracking returns 1.5 s after it ends.
 */
import { createPosePlayer } from './pose-player.js'
import { toPoses } from './moods.js'
import { createExpressionLayer, BASE_EXPRESSIONS, FLASH_EXPRESSIONS } from './expression-layer.js'
import { createHandController } from './hand-controller.js'
import { createComposer } from './compose-v3.js'
import { createAmbient } from './ambient.js'
import { createGaze } from './gaze.js'
import { createBody } from './body-dsl.js'
import { createLine } from './line.js'
import { createView } from './view.js'
import { NEUTRAL } from './params.js'
import { REDUCED_MOTION_GAINS } from './tempo.js'

const TAU = Math.PI * 2

function clamp(v, lo, hi) { return Math.min(hi, Math.max(lo, v)) }

/** Small deterministic PRNG (mulberry32). */
export function mulberry32(seed) {
  let a = seed >>> 0
  return function rand() {
    a = (a + 0x6D2B79F5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const NOD_MS = 320
const DEFAULT_GESTURE_HOLD_MS = 2400
/** An explicit look cue owns the body for 1.5 s; tracking returns after that. */
const ACTION_LOOK_MS = 1500

/**
 * DeepFish G3 blink (`main/renderer/main.cpp:375-378`): `CubismEyeBlink` with
 * `SetBlinkingInterval(3.2f)` — the author's comment says the framework default
 * 3.5 s "looks sleepy". A real eyelid is also irregular: ±0.4 s jitter and a
 * ~10 % chance of a quick second blink 180 ms later (a "double blink" reads as
 * alive, not as a twitch). The 150 ms close/open envelope is kept from the v3
 * prototype: a blink should be visible for 3–4 frames at 60 fps.
 */
export const BLINK_INTERVAL_MS = 3200
export const BLINK_JITTER_MS = 400
export const BLINK_DOUBLE_CHANCE = 0.10
export const BLINK_DOUBLE_GAP_MS = 180
export const BLINK_FRAME_MS = 150

/** Idle mouth (S4-AC8): 0.8–1.2 Hz, ParamMouthOpenY 0.02–0.04, form ±0.05. */
export const IDLE_MOUTH_HZ = 1.0
export const IDLE_MOUTH_FORM_HZ = 0.9

export function createEngine(options = {}) {
  const seed = Number.isFinite(options.seed) ? Number(options.seed) : 20261127
  // S8: the caller reads `fatfish.reducedMotion` from localStorage (tempo.js
  // `readReducedMotion`) and passes the boolean. Ambient then keeps a scale of
  // `{ big: 0, saccade: 0.25 }`; breathing is not scaled.
  const reducedMotion = Boolean(options.reducedMotion)
  // S6b: no in-engine director. `options.director` is accepted for compatibility
  // and ignored — Behavior owns idle and the client's speaking director owns the
  // speech rhythm (docs/port/METHOD.md §5.7, SLICES S6).
  void options.director
  const rand = mulberry32(seed)
  // S7: the separate pose library is gone. The 36 DeepFish moods (+ curious
  // and focus) are the pose set: `toPoses()` strips each recipe to the body
  // channels the pose player owns, so a `{type:'pose'}` event is just a named
  // mood recipe.
  const poses = toPoses()
  const poseByName = new Map(poses.map(p => [p.name, p]))
  const player = createPosePlayer({ poses, initialPose: poses[0] })
  const expressions = createExpressionLayer({ expressions: options.expressions })
  const hand = createHandController({ gestures: options.gestures })
  const composer = createComposer({ ambient: true })
  // Body DSL: the 〔〕 language (holds / overlays / one-shot tracks / hand).
  const body = createBody({ vts: options.vts })
  // Camera layer for ViewX/Y/Roll/Squash (never a model parameter).
  const view = createView()

  // The old ambient block drew four random phases from this generator. They are
  // still the sway phases ambient.js wants; keeping the draws also keeps the
  // engine's PRNG stream (blink schedule, nod sign) stable across this change.
  const phases = [rand() * TAU, rand() * TAU, rand() * TAU, rand() * TAU]
  const ambient = createAmbient({
    seed: seed ^ 0x5F3759DF,
    phase: phases,
    gains: reducedMotion ? REDUCED_MOTION_GAINS : undefined,
  })
  const gazeLayer = createGaze()

  const state = { context: 'idle', speaking: 0, busy: false }
  let timeMs = 0
  let lastParams = {}
  let script = []
  let scriptIndex = 0
  let scripted = false
  let lastAction = null
  let actionLog = []
  let poseStarts = 0
  let flashStarts = 0
  let gestureStarts = 0
  let nodCount = 0
  let moodName = null
  let bodyHandDownSeen = false
  // Active Line (performText) + its queued body events.
  let lineRecord = null
  let pendingLine = null
  let lineEventQueue = []

  // Gaze ownership. `actionExplicit` is the caller's flag (setActionActive);
  // `actionUntil` is the tail of a discrete event (pose transition, gesture
  // hold, nod) so a one-shot action pauses tracking on its own.
  let actionExplicit = false
  let actionUntil = -1e9
  let actionActive = false
  let speakingOverride = null
  let lastExplicitLookAt = -1e9
  let nextBlinkAt = BLINK_INTERVAL_MS + (rand() * 2 - 1) * BLINK_JITTER_MS
  let blinkStart = -1e9
  let doubleBlinkAt = -1e9
  let blinkCount = 0
  let doubleBlinkCount = 0
  let lastBlink = 1
  let nodStart = -1e9
  let nodSize = 1
  let nodSign = 1
  let gazeEye = { x: 0, y: 0 }
  let gazeMode = 'idle'
  let suppressAutonomous = false
  let ambientFrame = null

  function syncAction() {
    const next = actionExplicit || timeMs < actionUntil
    if (next === actionActive) return
    actionActive = next
    gazeLayer.setAction(next)
  }

  function autoAction(ms) {
    const span = Number.isFinite(ms) ? Math.max(0, ms) : 0
    if (span <= 0) return
    actionUntil = Math.max(actionUntil, timeMs + span)
    syncAction()
  }

  function setActionActive(value) {
    actionExplicit = Boolean(value)
    syncAction()
    return actionExplicit
  }

  function setPointer(nx, ny, opts = {}) {
    return gazeLayer.setPointer(nx, ny, opts)
  }

  function setSpeaking(value) {
    speakingOverride = value === null || value === undefined ? null : Boolean(value)
    if (speakingOverride === true) state.speaking = Math.max(state.speaking, 0.9)
    else if (speakingOverride === false) state.speaking = 0
    return speakingOverride
  }

  function speakingNow() {
    if (speakingOverride !== null) return speakingOverride
    return state.speaking > 0.05 || state.context === 'speaking'
  }

  function applyAction(action, events) {
    if (!action) return
    lastAction = action
    actionLog.push({ t: timeMs, type: action.type, name: action.name || action.value || null })
    if (actionLog.length > 500) actionLog = actionLog.slice(-300)
    switch (action.type) {
      case 'pose': {
        const pose = poseByName.get(action.name) || null
        if (pose) {
          player.play(pose, { durationMs: action.durationMs })
          poseStarts += 1
          // The transition owns the body; tracking comes back 1.5 s later.
          autoAction(action.durationMs ?? pose.duration)
        }
        break
      }
      case 'mood':
      case 'expression': {
        // DeepFish mood names (开心/害羞…) are the S4 recipes: the Body DSL
        // turns them into face keys + hold channels + one-shot tracks + hand.
        // Legacy expression names (happy/shy…) are not moods, so the old
        // expression-stack fallback still paints them (applyV3 compatibility).
        moodName = action.name ?? moodName
        const applied = body.applyMood(action.name, { gesture: !action.idle })
        if (applied.ok) {
          // Mood `seconds` is a hold, not a line wait; it only owns the body
          // long enough that pointer tracking does not fight the recipe.
          if (applied.seconds > 0) autoAction(applied.seconds * 1000)
          break
        }
        const direct = expressions.has(action.name)
        const fallback = action.fallback && expressions.has(action.fallback) ? action.fallback : null
        if (direct || fallback) {
          expressions.setBase(direct ? action.name : fallback, { intensity: action.intensity ?? 1 })
        }
        break
      }
      case 'flash':
      case 'expression-flash': {
        if (expressions.has(action.name)) {
          expressions.flash(action.name, { durationMs: action.durationMs, intensity: action.intensity })
          flashStarts += 1
        }
        break
      }
      case 'gesture': {
        if (hand.play(action.name, { holdMs: action.holdMs })) gestureStarts += 1
        // The hand lane owns the body for the whole hold, including when the
        // same gesture is only extended (play() returns false then).
        autoAction(Number.isFinite(action.holdMs) ? action.holdMs : (hand.holdRemainingMs || DEFAULT_GESTURE_HOLD_MS))
        break
      }
      case 'nod': {
        nodStart = timeMs
        nodSize = Number(action.size) || 1
        nodSign = action.sign ?? (rand() < 0.5 ? -1 : 1)
        nodCount += 1
        autoAction(NOD_MS)
        break
      }
      case 'look': {
        // A cue / pose look is a gaze target, not pointer tracking (it must not
        // count as "the user is moving the mouse" and wake the shake rule).
        // It also owns the body for 1.5 s: pointer tracking must not fight it.
        gazeLayer.setLook(action.x, action.y)
        lastExplicitLookAt = timeMs
        autoAction(ACTION_LOOK_MS)
        break
      }
      case 'context': {
        state.context = ['idle', 'speaking', 'thinking', 'busy'].includes(action.value) ? action.value : 'idle'
        break
      }
      case 'speaking': {
        state.speaking = clamp(Number(action.level) || 0, 0, 1)
        break
      }
      case 'busy': {
        state.busy = Boolean(action.value)
        break
      }
      default:
        break
    }
    events.push({ type: action.type, name: action.name ?? action.value ?? null, t: timeMs, scripted: Boolean(action.scripted) })
  }

  function lineTalking() {
    return Boolean(lineRecord && !lineRecord.line.Done && lineRecord.line.Talking)
  }

  /**
   * Advance the active Line. Cues run synchronously: `body.apply` returns the
   * `wait` DeepFish adds to the text clock, and its events are queued for the
   * frame that is being built right now.
   */
  function advanceLine(dt) {
    if (pendingLine) {
      if (timeMs < pendingLine.startAt) return
      lineRecord = pendingLine
      pendingLine = null
      lineRecord.line.advance(0)
    }
    if (!lineRecord || lineRecord.line.Done) return
    lineRecord.line.advance(lineRecord.line.Clock + Math.max(0, dt) / 1000)
  }

  /** The Body DSL hand slot drives the same hand lane as moods / gestures. */
  function syncBodyHand(bodyHand) {
    if (!bodyHand) return
    if (bodyHand.down) {
      // Consume the release latch: a later gesture must not be
      // dropped frame after frame by a stale `down`.
      if (!bodyHandDownSeen) {
        bodyHandDownSeen = true
        hand.play('none')
      }
    } else {
      bodyHandDownSeen = false
    }
    const gesture = bodyHand.gesture
    if (!gesture) return
    // Re-assert every frame: body holds last until the DSL changes them, while
    // the hand lane otherwise auto-releases after its hold window.
    hand.play(gesture, { holdMs: DEFAULT_GESTURE_HOLD_MS })
  }

  /**
   * Speak a `〔〕` line with the body DSL (content / interaction / tests).
   * `at` is an absolute engine time in ms (defaults to now); a cue starts when
   * the clock reaches it. Returns the parsed line so callers can inspect it.
   */
  function performText(text, { source = 'manual', at = 0 } = {}) {
    const act = (cue, info) => {
      const result = body.apply(cue, { spoken: info.spoken, tone: info.tone })
      for (const ev of result.events) {
        lineEventQueue.push({ ...ev, t: timeMs, source, cue })
      }
      // A body action owns the body for its wait; tracking resumes 1.5 s after.
      if (result.wait > 0) autoAction(result.wait * 1000)
      return result.wait
    }
    const line = createLine(text, act)
    const startAt = Number.isFinite(Number(at)) && Number(at) > timeMs ? Number(at) : timeMs
    lineRecord = null
    pendingLine = { line, source, startAt }
    return {
      ok: true,
      text: line.Plain,
      cues: line.Cues,
      startAt,
      source,
      line: line.snapshot(),
    }
  }

  /** Apply one raw cue body without a line (event bridge / tests). */
  function applyCueEvent(event, events) {
    const result = body.apply(event.text, {
      spoken: Number.isFinite(Number(event.spoken)) ? Number(event.spoken) : 0,
      tone: typeof event.tone === 'string' ? event.tone : '',
    })
    for (const ev of result.events) events.push({ ...ev, t: timeMs, source: event.source || 'cue' })
    if (result.wait > 0) autoAction(result.wait * 1000)
    return result
  }

  function applyScript(dt) {
    // Catch up on any scripted events whose time has passed (a long frame or a
    // seek must not silently drop a cue).
    while (scriptIndex < script.length && script[scriptIndex].at <= timeMs) {
      applyAction({ ...script[scriptIndex], scripted: true }, [])
      scriptIndex += 1
    }
    void dt
  }

  return {
    get timeMs() { return timeMs },
    get poseName() { return player.poseName },
    get context() { return state.context },
    get expressions() { return expressions },
    get hand() { return hand },
    get composer() { return composer },
    get ambient() { return ambient },
    get gazeLayer() { return gazeLayer },
    get body() { return body },
    get view() { return view },
    get line() { return lineRecord ? { ...lineRecord.line.snapshot(), source: lineRecord.source } : null },
    get mood() { return moodName },
    get gazeMode() { return gazeMode },
    get suppressAutonomous() { return suppressAutonomous },

    /** Pointer input for the gaze layer, in normalised model space (-1..1). */
    setPointer(nx, ny, opts = {}) {
      return setPointer(nx, ny, opts)
    },

    /** Force the action state (an interaction / cue owns the body right now). */
    setActionActive(value) {
      return setActionActive(value)
    },

    /** Speaking state; `null` hands control back to the tick context. */
    setSpeaking(value) {
      return setSpeaking(value)
    },

    setTracking(active) {
      return gazeLayer.setTracking(active)
    },

    setScript(events) {
      script = Array.isArray(events)
        ? events.map((e, i) => ({ ...e, at: Number(e.at) || 0, _i: i }))
          .sort((a, b) => a.at - b.at || a._i - b._i)
        : []
      scriptIndex = 0
      scripted = script.length > 0
      return script.length
    },

    applyEvent(event) {
      const events = []
      if (!event || typeof event !== 'object') return { ok: false, events }
      if (event.type === 'cue' && typeof event.text === 'string') {
        applyCueEvent(event, events)
        return { ok: true, events }
      }
      applyAction(event, events)
      return { ok: true, events }
    },

    /** Speak a `〔〕` line (Line + Body DSL); see `performText` above. */
    performText(text, options = {}) {
      return performText(text, options)
    },

    tick(dtMs, ctx = {}) {
      const dt = clamp(Number(dtMs) || 0, 0, 1000)
      timeMs += dt
      if (ctx && typeof ctx === 'object') {
        if (ctx.context && ctx.context !== state.context) state.context = ctx.context
        if (typeof ctx.speaking === 'number') state.speaking = clamp(ctx.speaking, 0, 1)
        if (typeof ctx.busy === 'boolean') state.busy = ctx.busy
        if (ctx.context === 'speaking' && state.speaking === 0) state.speaking = 0.75
        if (ctx.context && ctx.context !== 'speaking' && typeof ctx.speaking !== 'number') state.speaking = 0
        // Optional gaze inputs: a renderer/stage can drive the layer without
        // the three explicit setters, which keeps `tick(dt, ctx)` usable as a
        // single-call harness.
        if (ctx.action !== undefined) actionExplicit = Boolean(ctx.action)
        if (ctx.tracking !== undefined) gazeLayer.setTracking(Boolean(ctx.tracking))
        if (ctx.tracking !== false && ctx.pointer && typeof ctx.pointer === 'object') {
          gazeLayer.setPointer(ctx.pointer.x, ctx.pointer.y, ctx.pointer)
        }
      }
      // An explicit setSpeaking() outranks the per-tick context (it is how a
      // caller forces a speech state without a context change).
      if (speakingOverride === true) state.speaking = Math.max(state.speaking, 0.9)
      else if (speakingOverride === false) state.speaking = 0

      // The Line advances before the gaze layer: a cue's wait and its
      // action state must colour the frame that triggers them, not the next.
      advanceLine(dt)
      const events = []
      for (const ev of lineEventQueue) events.push(ev)
      lineEventQueue.length = 0
      // A `performText` line drives the mouth itself while it has a talking
      // character (the client's SpeechPlayer does the same through setSpeaking).
      if (lineTalking()) state.speaking = Math.max(state.speaking, 0.65)
      syncAction()

      // Gaze owns the eyes/head offset for this frame.
      gazeLayer.setSpeaking(speakingNow())
      if (state.context === 'thinking' && timeMs - lastExplicitLookAt > 1500) gazeLayer.setLook(-0.35, -0.5)
      else if (state.context === 'speaking' && timeMs - lastExplicitLookAt > 1500) gazeLayer.setLook(0.05, 0.08)
      const gazeFrame = gazeLayer.tick(dt)
      gazeMode = gazeFrame.mode
      suppressAutonomous = gazeFrame.suppressAutonomous

      applyScript(dt)

      // No in-engine director since S6b: every performance event this frame
      // comes from the Line/Body DSL above, a cue, or the caller (Behavior and
      // the speaking director live in the page). A written script is applied by
      // `applyScript`; the engine still animates everything it is handed.

      const playerFrame = player.tick(dt)
      for (const ev of playerFrame.events) events.push({ ...ev, t: timeMs })
      const exprFrame = expressions.tick(dt)
      for (const ev of exprFrame.events) events.push({ ...ev, t: timeMs })
      // Body DSL first: its hand slot must reach the hand lane before this
      // frame's spring tick, and its view target before the camera follow.
      const bodyFrame = body.tick(dt, { speaking: speakingNow() })
      syncBodyHand(bodyFrame.hand)
      for (const ev of bodyFrame.events || []) events.push({ ...ev, t: timeMs })
      const viewFrame = view.tick(dt, bodyFrame.view)
      const handFrame = hand.tick(dt)
      for (const ev of handFrame.events) events.push({ ...ev, t: timeMs })

      // --- blink -----------------------------------------------------------
      // DeepFish G3: one blink every 3.2 s ±0.4 s, and ~10 % of them are a
      // double blink 180 ms after the first. The second blink is scheduled at
      // trigger time so it survives a long frame (it is re-based, not skipped).
      if (timeMs >= nextBlinkAt) {
        blinkStart = timeMs
        blinkCount += 1
        nextBlinkAt = timeMs + BLINK_INTERVAL_MS + (rand() * 2 - 1) * BLINK_JITTER_MS
        if (rand() < BLINK_DOUBLE_CHANCE) doubleBlinkAt = timeMs + BLINK_DOUBLE_GAP_MS
      }
      if (doubleBlinkAt >= 0 && timeMs >= doubleBlinkAt) {
        blinkStart = doubleBlinkAt
        doubleBlinkAt = -1e9
        blinkCount += 1
        doubleBlinkCount += 1
      }
      const blinkAge = timeMs - blinkStart
      let blink = 1
      if (blinkAge >= 0 && blinkAge <= BLINK_FRAME_MS) {
        blink = 1 - 0.96 * Math.sin((Math.PI * blinkAge) / BLINK_FRAME_MS)
      }
      lastBlink = blink

      // --- nod -------------------------------------------------------------
      let nodY = 0
      let nodX = 0
      const nodAge = timeMs - nodStart
      if (nodAge >= 0 && nodAge <= NOD_MS) {
        const env = Math.sin((Math.PI * nodAge) / NOD_MS)
        nodY = 3.8 * nodSize * env
        nodX = 0.7 * nodSize * env * nodSign
      }

      // --- speaking mouth --------------------------------------------------
      let mouth = 0
      if (state.speaking > 0.05) {
        const s = timeMs / 1000
        const flutter = 0.5 + 0.28 * Math.sin(s * 11.3) + 0.14 * Math.sin(s * 27.7 + 1.3) + 0.08 * Math.sin(s * 43.1 + 2.1)
        mouth = clamp(state.speaking * clamp(flutter, 0.06, 0.95) * 0.55, 0, 1)
      }

      // --- ambient ---------------------------------------------------------
      // Head drift / saccade / breath / sway from DeepFish G1–G2. An action
      // freezes ambient's own big motion (never the action itself), tracking
      // halves it, speaking keeps a little; the breath never stops.
      ambientFrame = ambient.tick(dt, {
        tracking: gazeMode === 'tracking',
        speaking: gazeMode === 'speaking',
        // Freeze only while the action itself runs: the 1.5 s gaze recovery
        // is a settle window, not a reason to keep the whole body still.
        action: actionActive,
      })
      gazeEye = {
        x: clamp(gazeFrame.eye.x + ambientFrame.eye.x, -1, 1),
        y: clamp(gazeFrame.eye.y + ambientFrame.eye.y, -1, 1),
      }
      const ambientHead = {
        x: ambientFrame.head.x + gazeFrame.head.x,
        y: ambientFrame.head.y + gazeFrame.head.y,
        z: ambientFrame.head.z + gazeFrame.head.z,
      }

      const composed = composer.compose({
        pose: playerFrame.values,
        poseOffsets: handFrame.offsets,
        body: bodyFrame.body,
        bodyFace: bodyFrame.face,
        bodyEyeOpen: bodyFrame.eyeOpen,
        view: viewFrame,
        expression: exprFrame.params,
        hand: handFrame.params,
        gaze: gazeEye,
        blink,
        nodY,
        nodX,
        mouthOpen: mouth,
        // S4-AC8 / DeepFish idle mouth: a 1 Hz, 2 cm breath of the lips plus a
        // 0.9 Hz mouth-form sway. ParamMouthOpenY stays in 0.02–0.04 and the
        // form in ±0.05, so it never reads as "talking to herself".
        idleMouth: state.speaking > 0.05 ? 0 : (0.03 + 0.01 * Math.sin(TAU * IDLE_MOUTH_HZ * (timeMs / 1000))),
        idleMouthForm: state.speaking > 0.05 ? 0 : 0.05 * Math.sin(TAU * IDLE_MOUTH_FORM_HZ * (timeMs / 1000)),
        breath: ambientFrame.breath,
        sway: ambientFrame.sway,
        ambientHead,
        dtMs: dt,
      })
      lastParams = composed.params
      const outEvents = events.slice()
      return {
        params: composed.params,
        events: outEvents,
        state: {
          t: timeMs,
          context: state.context,
          speaking: state.speaking,
          busy: state.busy,
          pose: player.poseName,
          transitioning: playerFrame.transitioning,
          blend: playerFrame.blend,
          expressions: exprFrame.snapshot,
          hand: handFrame.active,
          gestureTarget: handFrame.target,
          gaze: { x: gazeEye.x, y: gazeEye.y },
          gazeMode,
          suppressAutonomous,
          ambient: {
            head: { ...ambientFrame.head },
            eye: { ...ambientFrame.eye },
            breath: ambientFrame.breath,
            sway: { ...ambientFrame.sway },
          },
          nodY,
          mouth,
          blink: lastBlink,
          body: bodyFrame,
          view: viewFrame,
          line: lineRecord ? { ...lineRecord.line.snapshot(), source: lineRecord.source } : null,
          rejected: composed.rejected,
          counts: { poseStarts, flashStarts, gestureStarts, nodCount, blinkCount, doubleBlinkCount },
        },
      }
    },

    snapshot() {
      return {
        t: timeMs,
        seed,
        context: state.context,
        speaking: state.speaking,
        busy: state.busy,
        pose: player.snapshot(),
        expressions: expressions.snapshot(),
        hand: hand.snapshot(),
        // S6b: the old director is gone; Behavior + speaking director live in
        // the page. Kept as null so evidence readers see the seam explicitly.
        director: null,
        gaze: {
          ...gazeLayer.snapshot(),
          x: gazeEye.x,
          y: gazeEye.y,
          // The values this frame actually used (the layer may already hold a
          // newer action flag set between ticks).
          mode: gazeMode,
          suppressAutonomous,
        },
        ambient: ambient.snapshot(),
        body: body.snapshot(),
        view: view.snapshot(),
        mood: moodName,
        line: lineRecord ? { ...lineRecord.line.snapshot(), source: lineRecord.source } : null,
        reducedMotion,
        blink: { value: lastBlink, nextInMs: Math.max(0, nextBlinkAt - timeMs), count: blinkCount, doubles: doubleBlinkCount },
        params: lastParams,
        counts: { poseStarts, flashStarts, gestureStarts, nodCount, blinkCount, doubleBlinkCount },
        scripted: scripted,
        scriptLength: script.length,
        scriptIndex,
        baseExpressions: BASE_EXPRESSIONS,
        flashExpressions: FLASH_EXPRESSIONS,
        neutralKeys: Object.keys(NEUTRAL).length,
      }
    },
  }
}
