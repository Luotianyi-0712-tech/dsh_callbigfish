/*
 * POST op=plan - LLM director. A planner failure never escapes: the client
 * always receives JSON and falls back to its own rules timing.
 */

export function createPlanOps(ctx) {
  const { planner } = ctx


  /**
   * POST ?op=plan — {"text": "...", "sessionId": "..."} -> planner result.
   * Never lets a planner failure escape: the client always receives JSON and
   * falls back to its own rules timing.
   */
  async function handlePlan(request) {
    if (!planner) return Response.json({ error: 'planner unavailable' }, { status: 503 })
    let body = null
    try {
      body = await request.json()
    } catch {
      return Response.json({ error: 'invalid json body' }, { status: 400 })
    }
    const text = typeof body?.text === 'string' ? body.text : ''
    if (!text.trim()) return Response.json({ error: 'text required' }, { status: 400 })
    if (text.length > 8000) return Response.json({ error: 'text too long', limit: 8000 }, { status: 413 })
    let result
    try {
      result = await planner.plan(text, {
        sessionId: typeof body.sessionId === 'string' ? body.sessionId : undefined,
        provider: typeof body.provider === 'string' ? body.provider : undefined,
        model: typeof body.model === 'string' ? body.model : undefined,
        signal: request.signal,
      })
    } catch (error) {
      result = { plan: null, planSource: 'rules', latencyMs: 0, reason: `planner-error:${String(error?.message || error)}` }
    }
    return Response.json({ ...result, schemaVersion: 1 }, {
      headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
    })
  }

  return { planPost: handlePlan }
}
