/*
 * Model asset ops (GET op=info|core|model3|file). The modelDir gate lives in
 * the dispatcher, so an unconfigured host answers 503 before any handler runs.
 */
import { readFile, stat } from 'node:fs/promises'
import path from 'node:path'
import { ROUTE, TYPES, readModel3, resolveModelFile, safeName } from '../model-assets.js'

export function createMediaOps(ctx) {
  const { modelDir, modelFile, corePath } = ctx


  async function handleInfoGet() {
    // H30: report the file that is actually served (ASCII canonical or the
    // legacy CJK name), not just what the config asked for.
    const resolved = await resolveModelFile(modelDir, modelFile)
    const model3 = path.resolve(modelDir, resolved)
    const core = corePath ? await stat(corePath).then(() => true, () => false) : false
    return Response.json({
      ok: true,
      configured: true,
      modelFile: resolved,
      modelFileConfigured: modelFile,
      core,
      route: ROUTE,
      model3: await stat(model3).then(() => true, () => false),
    })
  }

  async function handleCoreGet() {
    if (!corePath) return new Response('core not configured', { status: 503 })
    const bytes = await readFile(corePath)
    return new Response(bytes, { headers: { 'content-type': TYPES['.js'], 'cache-control': 'no-store' } })
  }

  async function handleModel3Get() {
    const resolved = await resolveModelFile(modelDir, modelFile)
    return new Response(JSON.stringify(await readModel3(modelDir, resolved)), {
      headers: { 'content-type': TYPES['.json'], 'cache-control': 'no-store' },
    })
  }

  async function handleFileGet(request, url) {
    const name = safeName(url.searchParams.get('name'))
    if (!name) return new Response('bad file name', { status: 400 })
    const file = path.resolve(modelDir, name)
    if (!file.startsWith(modelDir + path.sep)) return new Response('bad file name', { status: 400 })
    const bytes = await readFile(file)
    return new Response(bytes, {
      headers: { 'content-type': TYPES[path.extname(name).toLowerCase()], 'cache-control': 'public, max-age=3600' },
    })
  }

  return {
    infoGet: handleInfoGet,
    coreGet: handleCoreGet,
    model3Get: handleModel3Get,
    fileGet: handleFileGet,
  }
}
