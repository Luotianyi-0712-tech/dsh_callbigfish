/*
 * N4.2 voice ops: POST op=voice + GET op=voice|voice-manifest|voice-info.
 */
import path from 'node:path'
import { json, readJsonBody } from '../http.js'
import { ROUTE } from '../model-assets.js'

export function createVoiceOps(ctx) {
  const { voice } = ctx


  /* ---------------- N4.2 voice ---------------- */

  async function handleVoiceGet(request, url) {
    if (!voice) return json({ ok: false, reason: 'voice-unavailable' }, 503)
    const op = url.searchParams.get('op')
    if (op === 'voice-manifest') {
      const clips = await voice.list().catch(() => [])
      const safe = (clips || []).map(clip => ({
        id: clip.id,
        emotion: clip.emotion,
        text: clip.text,
        durationMs: clip.durationMs,
        atSec: clip.atSec,
        sentences: clip.sentences,
        sha256: clip.sha256,
        bytes: clip.bytes,
        audioUrl: `${ROUTE}?op=voice&id=${encodeURIComponent(clip.id)}`,
      }))
      return json({ ok: true, clips: safe })
    }
    if (op === 'voice-info') return json({ ok: true, info: await voice.info().catch(() => null) })
    const id = url.searchParams.get('id') || ''
    const name = url.searchParams.get('name') || ''
    if (!id && !name) return json({ ok: false, reason: 'id-required' }, 400)
    const found = await voice.read({ id: id || undefined, name: name || undefined }).catch(error => ({ ok: false, code: 'read-error', message: String(error?.message || error) }))
    if (!found.ok) {
      return json({ ok: false, reason: found.code || 'not_found' }, found.code === 'provider_unavailable' ? 503 : 404)
    }
    return new Response(found.bytes, {
      headers: {
        'content-type': found.contentType || 'audio/wav',
        'content-length': String(found.bytes.length),
        'cache-control': 'public, max-age=3600',
        'accept-ranges': 'bytes',
      },
    })
  }

  async function handleVoicePost(request) {
    if (!voice) return json({ ok: false, reason: 'voice-unavailable' }, 503)
    const parsed = await readJsonBody(request, 16 * 1024)
    if (!parsed.ok) return json({ ok: false, reason: parsed.reason }, 400)
    const { text, id, provider, voice: voiceName } = parsed.body
    const result = await voice.synthesize({ text, id, provider, voice: voiceName }).catch(error => ({
      ok: false,
      code: 'synthesize-error',
      message: String(error?.message || error),
    }))
    if (!result.ok) {
      return json({ ok: false, reason: result.code || 'not_found', errors: result.errors }, 200)
    }
    // A freshly synthesized clip lives in `voiceDir/generated/` and is not in
    // the manifest yet; serve it by its safe relative path instead of a 404 id.
    let viaName = null
    if (voice.dir && result.file) {
      const relative = path.relative(path.resolve(voice.dir), path.resolve(result.file))
      if (relative && !relative.startsWith('..') && !path.isAbsolute(relative)) viaName = relative.split(path.sep).join('/')
    }
    const audioUrl = viaName
      ? `${ROUTE}?op=voice&name=${encodeURIComponent(viaName)}`
      : result.clip?.id
        ? `${ROUTE}?op=voice&id=${encodeURIComponent(result.clip.id)}`
        : id ? `${ROUTE}?op=voice&id=${encodeURIComponent(id)}` : null
    return json({
      ok: true,
      id: result.clip?.id || id || null,
      provider: result.provider,
      durationMs: result.durationMs ?? result.clip?.durationMs ?? null,
      sentences: result.sentences || result.clip?.sentences || [],
      audioUrl,
      fallbacks: result.fallbacks || [],
    })
  }

  return { voiceGet: handleVoiceGet, voicePost: handleVoicePost }
}
