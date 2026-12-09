/*
 * N6 memory ops: POST op=memory + GET op=memory|memory-brief.
 */
import { json, readJsonBody } from '../http.js'
import { MAX_MEMORY_BODY } from '../limits.js'
import { buildMemoryBrief } from '../../../memory/select.js'
import { MEMORY_VERSION } from '../../../memory/store.js'

export function createMemoryOps(ctx) {
  const { memory } = ctx


  /* ---------------- N6 memory ---------------- */

  function memoryUnavailable() {
    return json({ ok: false, reason: 'memory-unavailable' }, 503)
  }

  async function handleMemoryPost(request) {
    if (!memory) return memoryUnavailable()
    const parsed = await readJsonBody(request, MAX_MEMORY_BODY)
    if (!parsed.ok) return json({ ok: false, reason: parsed.reason }, 400)
    const body = parsed.body
    const action = String(body.action || '')
    try {
      if (action === 'remember') {
        const result = memory.remember({
          layer: body.layer,
          kind: body.kind,
          text: body.text,
          evidence: body.evidence,
          confidence: body.confidence,
          valence: body.valence,
          arousal: body.arousal,
          ttlMs: body.ttlMs,
          meta: body.meta,
        })
        return json({ ok: !!result.ok, reason: result.reason, duplicate: !!result.duplicate, entry: result.entry })
      }
      if (action === 'recall') {
        const entries = memory.recall(body.query ?? '', { layer: body.layer, limit: 20 })
        return json({ ok: true, count: entries.length, entries })
      }
      if (action === 'mood') {
        const result = memory.setMood({ valence: body.valence, arousal: body.arousal, label: body.label })
        return json({ ok: !!result.ok, reason: result.reason, mood: result.mood || memory.mood() })
      }
      if (action === 'cursor') {
        const result = memory.cursor(body.key, {
          positionMs: body.positionMs,
          label: body.label,
          media: body.media,
          episode: body.episode,
          evidence: body.evidence,
        })
        if (result && result.ok === false) return json({ ok: false, reason: result.reason }, 400)
        return json({ ok: true, cursor: result })
      }
      if (action === 'settings') {
        const result = memory.settings(body.settings || body.patch || {})
        if (result && result.ok === false) return json({ ok: false, reason: result.reason }, 400)
        return json({ ok: true, settings: result })
      }
      if (action === 'clear') {
        const result = memory.clear(body.layer || 'all')
        return json({ ok: true, cleared: result.cleared, layer: body.layer || 'all' })
      }
      if (action === 'session') {
        const id = typeof body.sessionId === 'string' ? body.sessionId.slice(0, 120) : ''
        if (!id) return json({ ok: false, reason: 'session-required' }, 400)
        memory.session(id)
        return json({ ok: true, sessionId: memory.snapshot().activeSessionId })
      }
      if (action === 'flush') {
        memory.flush()
        return json({ ok: true })
      }
      return json({ ok: false, reason: 'unknown-action' }, 400)
    } catch (error) {
      return json({ ok: false, reason: `memory-error:${String(error?.message || error)}` }, 500)
    }
  }

  function handleMemoryGet(request, url) {
    if (!memory) return memoryUnavailable()
    const op = url.searchParams.get('op') || ''
    if (op === 'memory') return json({ ok: true, version: MEMORY_VERSION, snapshot: memory.snapshot() })
    if (op === 'memory-brief') {
      const brief = buildMemoryBrief(memory, {})
      return json({ ok: true, ...brief })
    }
    return json({ ok: false, reason: 'unknown-op' }, 404)
  }

  return { memoryPost: handleMemoryPost, memoryGet: handleMemoryGet }
}
