/**
 * Zod schema for the LLM director's JSON reply (N4B).
 *
 * The model is asked for a *beat list*; `planner.js` converts beats into the
 * shared plan shape `{ version, text, segments[] }` and hands it to
 * `shared/plan.js#normalizePlan`, which is the single authority on whether a
 * plan is legal and covers the reply text.
 *
 * Kept dependency-free apart from `zod` + `contract.js` so the Host bundle can
 * import it without pulling node builtins.
 */
import { z } from 'zod'
import { EMOTIONS, MOTIONS, LOOKS, OUTFITS } from './contract.js'

export const PLANNER_SCHEMA_VERSION = 1

/** One performance beat, char offsets into the assistant reply. */
export const plannerBeatSchema = z
  .object({
    startChar: z.number().int().min(0),
    endChar: z.number().int().min(1),
    emotion: z.enum(EMOTIONS),
    intensity: z.number().min(0).max(1),
    motion: z.enum(MOTIONS).default('none'),
    look: z.enum(LOOKS).default('user'),
    outfit: z.enum(OUTFITS).default('keep'),
    pauseAfterMs: z.number().int().min(0).max(2000).optional(),
  })
  .strict()

/** Top-level LLM reply. `mood`/`note` are optional hints, never required. */
export const plannerResponseSchema = z
  .object({
    version: z.literal(PLANNER_SCHEMA_VERSION).default(PLANNER_SCHEMA_VERSION),
    beats: z.array(plannerBeatSchema).min(1).max(6),
    mood: z.enum(EMOTIONS).optional(),
    note: z.string().max(120).optional(),
  })
  .strict()

/**
 * Pull the first balanced JSON object out of model output.
 * Tolerates ```json fences, leading prose and trailing commentary.
 * @param {unknown} raw
 * @returns {object|null}
 */
export function extractJsonObject(raw) {
  if (typeof raw !== 'string') return null
  let text = raw.trim()
  if (!text) return null
  // Strip a fenced block if present (```json … ``` or ``` … ```).
  const fence = text.match(/```(?:json|JSON)?\s*([\s\S]*?)```/)
  if (fence && fence[1]) text = fence[1].trim()
  const start = text.indexOf('{')
  if (start < 0) return null
  let depth = 0
  let inString = false
  let escaped = false
  for (let i = start; i < text.length; i++) {
    const ch = text[i]
    if (inString) {
      if (escaped) escaped = false
      else if (ch === '\\') escaped = true
      else if (ch === '"') inString = false
      continue
    }
    if (ch === '"') inString = true
    else if (ch === '{') depth += 1
    else if (ch === '}') {
      depth -= 1
      if (depth === 0) {
        try {
          return JSON.parse(text.slice(start, i + 1))
        } catch {
          return null
        }
      }
    }
  }
  return null
}

/**
 * Parse + validate one LLM reply. Never throws.
 * @param {unknown} raw
 * @returns {{ok: true, value: object} | {ok: false, reason: string}}
 */
export function parsePlannerResponse(raw) {
  const obj = extractJsonObject(raw)
  if (!obj) return { ok: false, reason: 'invalid-json' }
  const parsed = plannerResponseSchema.safeParse(obj)
  if (!parsed.success) {
    const first = parsed.error?.issues?.[0]
    return { ok: false, reason: `schema:${first?.path?.join('.') || 'root'}:${first?.message || 'invalid'}` }
  }
  return { ok: true, value: parsed.data }
}

/**
 * Convert validated beats into the shared plan input shape.
 * Offsets are passed through untouched — `normalizePlan` is responsible for
 * rejecting gaps/overlaps/over-long segments.
 * @param {{beats: object[]}} reply
 * @param {string} text
 */
export function beatsToPlan(reply, text) {
  const segments = (reply?.beats || []).map(beat => ({
    startChar: beat.startChar,
    endChar: beat.endChar,
    emotion: beat.emotion,
    intensity: beat.intensity,
    motion: beat.motion ?? 'none',
    look: beat.look ?? 'user',
    outfit: beat.outfit ?? 'keep',
    ...(Number.isFinite(beat.pauseAfterMs) ? { pauseAfterMs: beat.pauseAfterMs } : {}),
  }))
  return { version: PLANNER_SCHEMA_VERSION, text, segments }
}
