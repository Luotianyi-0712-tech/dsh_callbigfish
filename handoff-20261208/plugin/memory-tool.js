/**
 * Host memory tool for the 大肥鱼 companion (N6 · emotional memory).
 *
 * The model may only store things the user actually said (or a tool/event that
 * really happened). `evidence` is mandatory and is turned into a structured
 * `{source:'user-said', at, detail}` entry; the store refuses anything that
 * looks like an inference. Recall is read-only and never leaks disabled
 * memory (settings.enabled=false → []).
 *
 * Registered only when the Host configured `memoryDir`; a bare test context
 * keeps the single `live2d_perform` tool.
 */
import { defineTool } from '@deepseek-ai/dsh-tools'
import { ALL_KINDS, LONG_TERM_KINDS } from './memory/store.js'

export const MEMORY_SYSTEM_PROMPT = [
  'You have a persistent emotional memory shared with the Live2D companion.',
  'Use live2d_memory(action="remember") only when the user states a durable fact, preference, relationship detail or work, or explicitly asks you to remember something.',
  'For every remember you MUST quote the user evidence verbatim in `evidence`; never store guesses, moods you inferred, or private file contents.',
  'Use action="recall" before answering questions about the user\'s past preferences or previous sessions.',
  'Do not narrate the memory mechanics unless asked.',
].join(' ')

const MAX_TEXT = 280
const MAX_EVIDENCE = 240
const MAX_QUERY = 120

function trim(value, max) {
  const text = typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : ''
  return text.length > max ? text.slice(0, max) : text
}

function summarize(entry) {
  if (!entry || typeof entry !== 'object') return null
  return {
    id: entry.id,
    layer: entry.layer,
    kind: entry.kind,
    text: entry.text,
    confidence: entry.confidence,
    valence: entry.valence,
    arousal: entry.arousal,
    seen: entry.seen,
    updatedAt: entry.updatedAt,
  }
}

/**
 * @param {{store: import('./memory/store.js').MemoryStore, now?: () => number, logger?: object}} options
 */
export function createMemoryTool(options = {}) {
  const store = options.store
  if (!store) throw new Error('createMemoryTool needs a memory store')
  const now = typeof options.now === 'function' ? options.now : () => Date.now()

  const tool = defineTool({
    name: 'live2d_memory',
    description: 'Persistent companion memory. remember = store a durable user fact/preference (requires a verbatim `evidence` quote); recall = search what is known before answering.',
    parameters: {
      action: { type: 'string', enum: ['remember', 'recall'], required: true, description: 'remember or recall.' },
      layer: { type: 'string', enum: ['session', 'shortTerm', 'longTerm'], description: 'Memory layer; longTerm only for explicit facts/preferences/relationship/work.' },
      kind: { type: 'string', enum: ALL_KINDS, description: 'Entry kind. longTerm accepts only fact/preference/relationship/work.' },
      text: { type: 'string', description: 'What to remember, third person, <=280 chars.' },
      query: { type: 'string', description: 'Recall query (keywords).' },
      evidence: { type: 'string', description: 'Verbatim user quote that justifies a remember. Required for remember.' },
      confidence: { type: 'number', description: '0..1, default 0.6.' },
      valence: { type: 'number', description: '-1..1 emotional valence attached to the memory.' },
      arousal: { type: 'number', description: '0..1 emotional arousal attached to the memory.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean', required: true },
          reason: { type: 'string' },
          entry: { type: 'json' },
          entries: { type: 'json' },
          count: { type: 'integer' },
        },
      },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    async execute(args = {}, exec = {}) {
      const action = String(args.action || '')
      try {
        const agentId = exec && exec.agent && typeof exec.agent.id === 'string' ? exec.agent.id : null
        if (agentId) store.session(agentId)
        if (action === 'remember') {
          const text = trim(args.text, MAX_TEXT)
          const evidenceText = trim(args.evidence, MAX_EVIDENCE)
          if (!text) return { ok: false, reason: 'text-required' }
          if (!evidenceText) return { ok: false, reason: 'evidence-required', entries: [] }
          const layer = args.layer === 'longTerm' || args.layer === 'shortTerm' ? args.layer : 'session'
          let kind = args.kind
          if (!kind) kind = layer === 'longTerm' ? 'fact' : 'event'
          if (layer === 'longTerm' && !LONG_TERM_KINDS.includes(kind)) {
            return { ok: false, reason: 'inference-rejected' }
          }
          const result = store.remember({
            layer,
            kind,
            text,
            evidence: [{ source: 'user-said', at: now(), detail: evidenceText }],
            confidence: Number.isFinite(args.confidence) ? args.confidence : 0.7,
            valence: Number.isFinite(args.valence) ? args.valence : undefined,
            arousal: Number.isFinite(args.arousal) ? args.arousal : undefined,
          })
          if (!result.ok) return { ok: false, reason: String(result.reason || 'rejected') }
          return { ok: true, entry: summarize(result.entry), duplicate: Boolean(result.duplicate) }
        }
        if (action === 'recall') {
          const query = trim(args.query, MAX_QUERY) || trim(args.text, MAX_QUERY)
          const entries = store.recall(query, { layer: args.layer, limit: 8 })
          return { ok: true, count: entries.length, entries: entries.map(summarize).filter(Boolean) }
        }
        return { ok: false, reason: 'invalid-action' }
      } catch (error) {
        return { ok: false, reason: `memory-error:${String(error?.message || error)}` }
      }
    },
  })

  return { tool }
}
