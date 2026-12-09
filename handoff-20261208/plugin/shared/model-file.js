/**
 * The model file name: one ASCII canonical name plus the legacy CJK fallback
 * (H30).
 *
 * The model is supplied by the owner as a directory, and the shipped assets all
 * use `大肥鱼.model3.json`. That name is hostile on the "wrong" machine: a zip
 * unpacked with a GBK code page, a filesystem without UTF-8 name support, or any
 * tool that normalises non-ASCII names gives a 404 for a model that is sitting
 * right there.
 *
 * So the canonical name is ASCII and *the host resolves it*:
 *
 *   GET /desktop/live2d/model/fatfish.model3.json   (stable URL, ASCII)
 *     -> fatfish.model3.json   when the owner's directory uses the new name
 *     -> 大肥鱼.model3.json     when it still has the shipped/legacy name
 *
 * Pure JS (no Node built-ins): the desktop page and the host both import it.
 */

/** Canonical, ASCII-only model entry file. */
export const MODEL_FILE_NAME = 'fatfish.model3.json'

/** Shipped/pre-existing name, still served as a fallback. */
export const MODEL_FILE_LEGACY = '大肥鱼.model3.json'

/** Candidates in preference order; the first one that exists wins. */
export const MODEL_FILE_CANDIDATES = Object.freeze([MODEL_FILE_NAME, MODEL_FILE_LEGACY])

/** True for any `.model3.json` name (case-insensitive). */
export function isModelEntryName(name) {
  return typeof name === 'string' && /\.model3\.json$/i.test(name)
}

/**
 * Pick the entry file to serve for a request.
 *
 * `requested` is what the client asked for (normally {@link MODEL_FILE_NAME});
 * `exists` is the host's `(name) => boolean` probe. An explicit non-canonical
 * request that exists is honoured (an owner may rename the file and set
 * `modelFile`); otherwise the candidate list decides, and when nothing exists
 * the canonical name is returned so the caller's 404 names a real path.
 */
export function resolveModelFileName(requested, exists) {
  const ask = typeof requested === 'string' && requested.trim() ? requested.trim() : MODEL_FILE_NAME
  const probe = typeof exists === 'function' ? exists : () => false
  if (ask !== MODEL_FILE_NAME && ask !== MODEL_FILE_LEGACY && probe(ask)) return ask
  for (const candidate of MODEL_FILE_CANDIDATES) {
    if (probe(candidate)) return candidate
  }
  return ask
}
