/**
 * Single source of truth for the Live2D performance contract.
 * The Host tool schema, Client enums, tests and docs must be generated from this file.
 */
export const CONTRACT_VERSION = '0.1.0'

export const EMOTIONS = [
  'neutral', 'happy', 'excited', 'shy', 'sad', 'angry', 'smug', 'confused', 'surprised', 'love',
]
export const MOTIONS = ['none', 'hand_raise', 'point_on', 'grass_on', 'tracking_lost']
export const LOOKS = ['user', 'screen', 'away', 'down']
export const OUTFITS = ['keep', 'P1', 'P2', 'P3', 'P4', 'P5', 'P6']

/**
 * Call lifecycle states (CONTRACTS-P2P3 §P2-A/B): the wire value of
 * `live2d.companion.call.state` and of every `{type:'call'}` frame.
 * `missed` is an *ended* call that was never answered. Frozen — the projection,
 * the bus client and the Host schema all read this one list.
 */
export const CALL_STATES = Object.freeze(['idle', 'ringing', 'active', 'ended', 'missed'])

export const OUTFIT_PRESETS = {
  P1: { Clothes1: 1, Clothes2: 0, Clothes3: 0, Clothes4: 0, Clothes5: 1 },
  P2: { Clothes1: 0, Clothes2: 0, Clothes3: 0, Clothes4: 0, Clothes5: 1 },
  P3: { Clothes1: 0, Clothes2: 0.4, Clothes3: 0, Clothes4: 1, Clothes5: 0 },
  P4: { Clothes1: 1, Clothes2: 1, Clothes3: 0, Clothes4: 0, Clothes5: 1 },
  P5: { Clothes1: 0, Clothes2: 0.4, Clothes3: 1, Clothes4: 1, Clothes5: 1 },
  P6: { Clothes1: 0, Clothes2: 1, Clothes3: 1, Clothes4: 1, Clothes5: 0 },
}

export const EMOTION_ATOMS = {
  neutral: {},
  happy: { key7: 1 },
  excited: { key9: 1, AngleY: -3 },
  shy: { key5: 1, key7: 1, key13: 1, AngleY: 5, AngleZ: 6 },
  sad: { key2: 1, AngleY: -6 },
  angry: { key6: 1, key1: 1, AngleZ: -5 },
  smug: { key6: 1, key9: 1, AngleZ: 5 },
  confused: { key3: 1, AngleZ: 8 },
  surprised: { key5: 1, key13: 1, AngleY: -8 },
  love: { key4: 1, key7: 1, AngleZ: 3 },
}

export const MOTION_PARAMS = {
  none: {},
  hand_raise: { Movement2: 1 },
  point_on: { Movement3: 1 },
  grass_on: { Movement1: 1 },
  tracking_lost: { AngleX: 8, AngleY: 6, ParamEyeBallX: 0.2 },
}

export const LOOK_PARAMS = {
  user: { AngleX: 0, AngleY: 0, PositionX: 0, ParamEyeBallX: 0, ParamEyeBallY: 0 },
  screen: { AngleX: 0, AngleY: -8, PositionX: 0, ParamEyeBallX: 0, ParamEyeBallY: -0.3 },
  away: { AngleX: 18, AngleY: 0, PositionX: 3, ParamEyeBallX: -0.7, ParamEyeBallY: 0.1 },
  down: { AngleX: -4, AngleY: 14, PositionX: -1, ParamEyeBallX: 0.1, ParamEyeBallY: -0.8 },
}

export const LIMITS = {
  minCueIntervalMs: 1500,
  minIntensity: 0,
  maxIntensity: 1,
  maxReplyChars: 40,
}

export const SYSTEM_PROMPT = [
  'Live2D performance is planned automatically from your reply text by a separate companion layer.',
  'Do not call live2d_perform for ordinary replies. Only call it when the user explicitly asks for manual control or a specific pose.',
  'Write naturally; the companion layer chooses emotion, gesture, gaze and outfit from what you say.',
  'If you do call it, choose only the listed enums; the Host may reject it and you continue speaking.',
].join(' ')

export function enums() {
  return { emotions: EMOTIONS, motions: MOTIONS, looks: LOOKS, outfits: OUTFITS }
}
