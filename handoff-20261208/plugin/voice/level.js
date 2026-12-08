/**
 * Voice level math — no DOM, no Node APIs, so both the browser player and the
 * offline lab tools (waveform PNGs, manifest alignment) share one definition of
 * "mouth open".
 *
 * The mouth value is RMS of the 40 ms window that ends *now*, mapped through a
 * floor/ceiling pair. Raw RMS never reaches 1.0 for speech (a 0.3 RMS WAV is
 * already loud), so the ceiling compresses it into the 0..1 the renderer wants.
 */

export const DEFAULT_WINDOW_MS = 40
export const DEFAULT_FLOOR = 0.006
export const DEFAULT_CEILING = 0.28

export function clamp(value, min = 0, max = 1) {
  return value < min ? min : value > max ? max : value
}

/** Smallest power of two >= n, so `fftSize` covers at least a 40 ms window. */
export function nextPowerOfTwo(n) {
  let size = 1
  while (size < n) size *= 2
  return size
}

/** Samples in one analyser window at a given sample rate. */
export function windowSamples(sampleRate, windowMs = DEFAULT_WINDOW_MS) {
  return Math.max(1, Math.round((sampleRate * windowMs) / 1000))
}

/** RMS of a Float32 sample range, no allocation. */
export function rmsOfFloat32(samples, from = 0, to = samples.length) {
  const start = Math.max(0, Math.floor(from))
  const end = Math.min(samples.length, Math.floor(to))
  if (end <= start) return 0
  let sum = 0
  for (let i = start; i < end; i++) {
    const v = samples[i]
    sum += v * v
  }
  return Math.sqrt(sum / (end - start))
}

/** RMS of signed 16-bit integer samples. */
export function rmsOfInt16(samples, from = 0, to = samples.length) {
  const start = Math.max(0, Math.floor(from))
  const end = Math.min(samples.length, Math.floor(to))
  if (end <= start) return 0
  let sum = 0
  for (let i = start; i < end; i++) {
    const v = samples[i] / 32768
    sum += v * v
  }
  return Math.sqrt(sum / (end - start))
}

/**
 * RMS over just the trailing `windowMs` of an analyser buffer.
 *
 * AnalyserNode hands back its whole fftSize history; only the tail is "the last
 * 40 ms", which is what the mouth should follow.
 */
export function levelFromFloat32Window(samples, { sampleRate = 48000, windowMs = DEFAULT_WINDOW_MS, floor = DEFAULT_FLOOR, ceiling = DEFAULT_CEILING } = {}) {
  const count = windowSamples(sampleRate, windowMs)
  const from = Math.max(0, samples.length - count)
  return rmsToLevel(rmsOfFloat32(samples, from, samples.length), { floor, ceiling })
}

/** Map raw RMS into 0..1 with a dead floor and a compressed ceiling. */
export function rmsToLevel(rms, { floor = DEFAULT_FLOOR, ceiling = DEFAULT_CEILING } = {}) {
  if (!Number.isFinite(rms) || rms <= floor) return 0
  const span = Math.max(1e-6, ceiling - floor)
  return clamp((rms - floor) / span)
}

/**
 * Non-overlapping RMS windows, the offline twin of the analyser loop.
 * The trailing partial window is dropped so every value means exactly 40 ms.
 */
export function rmsWindows(pcm, { sampleRate = 24000, windowMs = DEFAULT_WINDOW_MS, hopMs = windowMs, floor = DEFAULT_FLOOR, ceiling = DEFAULT_CEILING } = {}) {
  const win = windowSamples(sampleRate, windowMs)
  const hop = Math.max(1, Math.round((sampleRate * hopMs) / 1000))
  const out = []
  for (let start = 0; start + win <= pcm.length; start += hop) {
    const rms = rmsOfFloat32(pcm, start, start + win)
    out.push({ atMs: (start / sampleRate) * 1000, rms, level: rmsToLevel(rms, { floor, ceiling }) })
  }
  return out
}

/** Peak absolute sample, for drawing waveforms without normalising per pixel. */
export function peakOfFloat32(samples) {
  let peak = 0
  for (let i = 0; i < samples.length; i++) {
    const v = Math.abs(samples[i])
    if (v > peak) peak = v
  }
  return peak
}

/**
 * Which sentence is being spoken at `tSec`. Clamped to the last entry, because
 * the tail of a WAV (trailing silence) still belongs to the last line.
 */
export function sentenceIndexAt(sentences, tSec) {
  if (!Array.isArray(sentences) || sentences.length === 0) return -1
  if (!Number.isFinite(tSec)) return -1
  let lo = 0
  let hi = sentences.length - 1
  let found = 0
  while (lo <= hi) {
    const mid = (lo + hi) >> 1
    if (sentences[mid].atSec <= tSec) {
      found = mid
      lo = mid + 1
    } else {
      hi = mid - 1
    }
  }
  return found
}

/**
 * Attack/release smoothing. Speech onset should punch through (high attack),
 * decay should be gentle so the mouth does not chatter between syllables.
 */
export function smoothLevel(prev, next, { attack = 0.65, release = 0.18 } = {}) {
  const base = Number.isFinite(prev) ? prev : 0
  const target = Number.isFinite(next) ? clamp(next) : 0
  const k = target > base ? attack : release
  return clamp(base + (target - base) * k)
}
