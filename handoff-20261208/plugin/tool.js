import { defineTool } from '@deepseek-ai/dsh-tools'
import { EMOTIONS, MOTIONS, LOOKS, OUTFITS, SYSTEM_PROMPT } from './contract.js'
import { PerformanceDirector } from './director.js'

// DSH may apply the bundle once per agent scope. Keep the director keyed by the
// stable Session id (`agent.id`) so rate limits, cue ids and `outfit: keep`
// survive across turns in one session while staying isolated between sessions.
const bySession = new Map()
let anonymous = null

function directorFor(agent, config) {
  const key = agent && typeof agent.id === 'string' ? agent.id : null
  if (!key) {
    anonymous ??= new PerformanceDirector(config)
    return anonymous
  }
  let director = bySession.get(key)
  if (!director) {
    if (bySession.size >= 64) bySession.delete(bySession.keys().next().value)
    director = new PerformanceDirector(config)
    bySession.set(key, director)
  }
  return director
}

export function createTool(directorOrConfig = undefined) {
  const fixed = directorOrConfig instanceof PerformanceDirector ? directorOrConfig : null
  const config = fixed ? undefined : directorOrConfig
  let fallback = fixed
  const pick = exec => {
    if (fixed) return fixed
    if (exec?.agent) return directorFor(exec.agent, config)
    fallback ??= new PerformanceDirector(config)
    return fallback
  }
  const tool = defineTool({
    name: 'live2d_perform',
    description: 'Manual override only. Ordinary reply performance is planned automatically; do not call this for normal conversation. Use it when the user explicitly asks for a specific pose/emotion.',
    parameters: {
      emotion: { type: 'string', enum: EMOTIONS, required: true, description: 'Emotional beat of the reply.' },
      intensity: { type: 'number', required: true, description: '0..1; use 0.3 subtle, 0.6 normal, 0.9 strong.' },
      motion: { type: 'string', enum: MOTIONS, required: true, description: 'Requested gesture; none when no gesture is needed.' },
      look: { type: 'string', enum: LOOKS, required: true, description: 'Where she looks during the line.' },
      outfit: { type: 'string', enum: OUTFITS, required: true, description: 'keep = no change; otherwise a wardrobe preset.' },
    },
    output: {
      schema: {
        oneOf: [
          {
            type: 'object', additionalProperties: false,
            properties: {
              accepted: { type: 'boolean', required: true },
              cueId: { type: 'string', required: true },
              applied: { type: 'json', required: true },
              queueDepth: { type: 'integer', required: true },
              params: { type: 'json', required: true },
            },
          },
          {
            type: 'object', additionalProperties: false,
            properties: {
              accepted: { type: 'boolean', required: true },
              code: { type: 'string', required: true },
              message: { type: 'string', required: true },
              allowed: { type: 'json' },
            },
          },
        ],
      },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    async execute(args, exec) { return pick(exec).submit(args) },
  })
  return { tool, director: fallback ?? directorFor(null, config) }
}

export { SYSTEM_PROMPT, EMOTIONS, MOTIONS, LOOKS, OUTFITS }
