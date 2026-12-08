/**
 * N5 · Spoiler policy surface.
 *
 * The implementation lives in srt.js next to the parser/alignment it guards;
 * this module is the stable import path promised by the WBS (M3-3) and the
 * place for policy constants. Zero tolerance is the default: a cue that has
 * not started is never visible, and pause / rewind physically mute the
 * subtitle channel.
 */

import { isSpoilerSafe, spoilerGate } from './srt.js'

export {
  spoilerGate,
  isSpoilerSafe,
  createSpoilerGate,
  SPOILER_MODES,
} from './srt.js'

export const SPOILER_POLICY = Object.freeze({
  leadMs: 0,
  tailMs: 0,
  pauseMutes: true,
  rewindMutes: true,
  rewindToleranceMs: 1500,
  catchupGraceMs: 250,
  futureTimelineVisible: false,
})

/** Throw when a future cue leaks. Used by tests and the companion director. */
export function assertNoSpoilers(cues, nowMs, options = {}) {
  const visible = spoilerGate(cues, nowMs, options)
  if (!isSpoilerSafe(visible, nowMs, options)) {
    throw new Error(`future cue visible at ${nowMs}ms`)
  }
  return true
}
