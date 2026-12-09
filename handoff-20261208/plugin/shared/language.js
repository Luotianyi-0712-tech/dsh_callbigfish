/**
 * Companion language (device audit H29) — one place decides "what language she
 * speaks".
 *
 * Four surfaces used to hard-code Chinese independently: the OCR language
 * (`chi_sim+eng`), the two default TTS voices (Huihui / Xiaoxiao), the vision
 * prompt, and the Edge SSML `xml:lang`. On a non-Chinese machine that is the
 * wrong language on every one of them — the OCR engine misses words, a
 * non-Chinese Windows has no Huihui installed at all (synthesis throws
 * `voice_unavailable`) and English text is read with Chinese prosody.
 *
 * Precedence, highest first:
 *   1. explicit configuration (`companion.language` / `voice.language`, and the
 *      per-request `lang` on a synthesize call);
 *   2. `$LC_ALL`, then `$LANG`, then `$LANGUAGE` (POSIX conventions);
 *   3. the runtime locale (Intl), for Windows/macOS where LANG is unset;
 *   4. `DEFAULT_LANGUAGE`.
 *
 * The fallback is `'zh'` rather than the host locale's counterpart because the
 * persona, the shipped voice clips and the dialogue prompts are Chinese-first:
 * "unset" is documented as Chinese, not as a guess.
 *
 * Pure JS (no I/O, no import of Node built-ins): the host, the Web bundle and
 * the desktop page can all import it.
 */

/** Language used when neither config nor environment says anything. */
export const DEFAULT_LANGUAGE = 'zh'
/** Languages the product actually ships voices/prompts for. */
export const LANGUAGES = Object.freeze(['zh', 'en'])

/** BCP-47 tag for a supported language (`xml:lang`, `Intl`, HTTP). */
const TEXT_LOCALE = Object.freeze({ zh: 'zh-CN', en: 'en-US' })

/** Default voices per language: SAPI (Windows System.Speech) and Edge TTS. */
const VOICES = Object.freeze({
  zh: { sapi: 'Microsoft Huihui Desktop', edge: 'zh-CN-XiaoxiaoNeural' },
  en: { sapi: 'Microsoft Zira Desktop', edge: 'en-US-AriaNeural' },
})

/** OCR language packs per language; `+` means "try both, best wins". */
const OCR_LANG = Object.freeze({ zh: 'chi_sim+eng', en: 'eng' })

/**
 * `zh_CN.UTF-8` / `en-US` / `zh` → `'zh'` | `'en'` | `''`.
 *
 * `''` means "no opinion": `C`, `POSIX`, `ja_JP`, junk and non-strings must not
 * be silently treated as Chinese by the caller — that is what
 * [`resolveLanguage`] is for.
 */
export function normalizeLanguage(value) {
  if (typeof value !== 'string') return ''
  const tag = value.trim().toLowerCase()
  if (!tag || tag === 'c' || tag === 'posix') return ''
  const primary = tag.split(/[._\-@]/)[0]
  return LANGUAGES.includes(primary) ? primary : ''
}

function localeOf(locale) {
  if (typeof locale === 'string' && locale.trim()) return locale.trim()
  try {
    return Intl.DateTimeFormat().resolvedOptions().locale
  } catch {
    return ''
  }
}

/**
 * Language the environment asks for, or `''` when it does not say.
 * `LC_ALL` wins over `LANG`/ `LANGUAGE` (POSIX); a hostile/absent Intl is not an
 * error.
 */
export function detectLanguage({ env = process.env, locale } = {}) {
  const fromEnv = normalizeLanguage(env?.LC_ALL)
    || normalizeLanguage(env?.LANG)
    || normalizeLanguage(env?.LANGUAGE)
  if (fromEnv) return fromEnv
  return normalizeLanguage(localeOf(locale))
}

/**
 * Resolve the companion language for this host.
 * Never throws; unknown values fall through to the next source.
 */
export function resolveLanguage({ configured, env = process.env, locale } = {}) {
  return normalizeLanguage(configured)
    || detectLanguage({ env, locale })
    || DEFAULT_LANGUAGE
}

/** BCP-47 tag for `xml:lang` / `Intl`; unknown language falls back to Chinese. */
export function textLocale(language) {
  return TEXT_LOCALE[normalizeLanguage(language)] || TEXT_LOCALE[DEFAULT_LANGUAGE]
}

/** Default SAPI + Edge voices for a language (explicit config always wins). */
export function defaultVoices(language) {
  const key = normalizeLanguage(language) || DEFAULT_LANGUAGE
  return { ...VOICES[key] }
}

/** OCR language packs for a language. */
export function ocrLangs(language) {
  const key = normalizeLanguage(language) || DEFAULT_LANGUAGE
  return OCR_LANG[key]
}
