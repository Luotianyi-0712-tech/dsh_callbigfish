/**
 * Minimal RIFF/WAVE reader.
 *
 * The pipeline needs three facts from a WAV and nothing else: how long it is,
 * what format it is, and the samples themselves for RMS/alignment. No ffmpeg on
 * this host, so the header is walked by hand.
 */

const FORMAT_PCM = 1
const FORMAT_FLOAT = 3
const FORMAT_EXTENSIBLE = 0xfffe

function tag(buffer, offset) {
  return buffer.toString('ascii', offset, offset + 4)
}

function codecFor(audioFormat, bitsPerSample) {
  if (audioFormat === FORMAT_PCM) {
    if (bitsPerSample === 8) return 'pcm_u8'
    if (bitsPerSample === 16) return 'pcm_s16le'
    if (bitsPerSample === 24) return 'pcm_s24le'
    if (bitsPerSample === 32) return 'pcm_s32le'
  }
  if (audioFormat === FORMAT_FLOAT && bitsPerSample === 32) return 'pcm_f32le'
  return `unknown_${audioFormat}_${bitsPerSample}`
}

/**
 * @param {Buffer|Uint8Array} input
 * @returns {{ok:true, container:'wav', audioFormat:number, codec:string,
 *   channels:number, sampleRate:number, bitsPerSample:number, blockAlign:number,
 *   byteRate:number, dataOffset:number, dataBytes:number, frames:number,
 *   durationMs:number}}
 */
export function parseWav(input) {
  const buffer = Buffer.isBuffer(input) ? input : Buffer.from(input)
  if (buffer.length < 44) throw new Error('wav: too short')
  if (tag(buffer, 0) !== 'RIFF' || tag(buffer, 8) !== 'WAVE') throw new Error('wav: not a RIFF/WAVE file')

  let fmt = null
  let dataOffset = -1
  let dataBytes = 0
  let offset = 12
  while (offset + 8 <= buffer.length) {
    const id = tag(buffer, offset)
    const size = buffer.readUInt32LE(offset + 4)
    const payload = offset + 8
    if (id === 'fmt ' && payload + 16 <= buffer.length) {
      fmt = {
        audioFormat: buffer.readUInt16LE(payload),
        channels: buffer.readUInt16LE(payload + 2),
        sampleRate: buffer.readUInt32LE(payload + 4),
        byteRate: buffer.readUInt32LE(payload + 8),
        blockAlign: buffer.readUInt16LE(payload + 12),
        bitsPerSample: buffer.readUInt16LE(payload + 14),
      }
      // WAVE_FORMAT_EXTENSIBLE stores the real format tag in its SubFormat GUID.
      if (fmt.audioFormat === FORMAT_EXTENSIBLE && size >= 40 && payload + 26 <= buffer.length) {
        fmt.audioFormat = buffer.readUInt16LE(payload + 24)
      }
    } else if (id === 'data') {
      dataOffset = payload
      dataBytes = Math.min(size, Math.max(0, buffer.length - payload))
      // A streaming writer may leave 0xFFFFFFFF here; the file length is truth.
      if (size === 0xffffffff || size === 0) dataBytes = Math.max(0, buffer.length - payload)
      break
    }
    offset = payload + size + (size & 1)
  }

  if (!fmt) throw new Error('wav: missing fmt chunk')
  if (dataOffset < 0) throw new Error('wav: missing data chunk')
  if (!(fmt.sampleRate > 0) || !(fmt.channels > 0)) throw new Error('wav: bad format header')

  const blockAlign = fmt.blockAlign || (fmt.channels * fmt.bitsPerSample) / 8
  const frames = blockAlign > 0 ? Math.floor(dataBytes / blockAlign) : 0
  return {
    ok: true,
    container: 'wav',
    ...fmt,
    blockAlign,
    dataOffset,
    dataBytes,
    frames,
    durationMs: (frames / fmt.sampleRate) * 1000,
    codec: codecFor(fmt.audioFormat, fmt.bitsPerSample),
  }
}

/**
 * Decode PCM into normalised mono Float32. Only the formats System.Speech and
 * Edge TTS emit are supported; anything else returns null instead of guessing.
 */
export function readSamples(info, input, { maxSamples = Infinity } = {}) {
  const buffer = Buffer.isBuffer(input) ? input : Buffer.from(input)
  const channels = info.channels
  const frames = Math.min(info.frames, Math.ceil(maxSamples / Math.max(1, channels)))
  if (frames <= 0) return new Float32Array(0)
  const out = new Float32Array(frames)
  const base = info.dataOffset
  const bits = info.bitsPerSample
  const step = info.blockAlign || (channels * bits) / 8

  if (bits === 16) {
    for (let f = 0; f < frames; f++) {
      let sum = 0
      const row = base + f * step
      for (let c = 0; c < channels; c++) sum += buffer.readInt16LE(row + c * 2)
      out[f] = sum / channels / 32768
    }
    return out
  }
  if (bits === 32 && info.audioFormat === FORMAT_FLOAT) {
    for (let f = 0; f < frames; f++) {
      let sum = 0
      const row = base + f * step
      for (let c = 0; c < channels; c++) sum += buffer.readFloatLE(row + c * 4)
      out[f] = sum / channels
    }
    return out
  }
  if (bits === 8) {
    for (let f = 0; f < frames; f++) {
      let sum = 0
      const row = base + f * step
      for (let c = 0; c < channels; c++) sum += buffer.readUInt8(row + c) - 128
      out[f] = sum / channels / 128
    }
    return out
  }
  return null
}

/** Format facts worth putting in a manifest (no paths, no samples). */
export function wavFormatSummary(info) {
  return {
    container: info.container,
    codec: info.codec,
    sampleRate: info.sampleRate,
    bitsPerSample: info.bitsPerSample,
    channels: info.channels,
    blockAlign: info.blockAlign,
    byteRate: info.byteRate,
  }
}
