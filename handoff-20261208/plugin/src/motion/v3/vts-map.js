/**
 * VTube Studio mapping layer — the author's `ParameterSettings` applied at
 * runtime, exactly like the DeepFish renderer (`renderer/main.cpp:596-610`).
 *
 * The model's file holds 40 entries; one (`Auto Breath`) has an empty `Input`
 * because the Cubism framework breathes on its own, so 39 are real mappings.
 * Several settings can share one input: `FaceAngleX` drives both `AngleX` and
 * `PositionX`, which is what makes her body follow her head the way the author
 * tuned it.
 *
 * Per frame, for every mapping whose input is present:
 *
 *   span   = inputHigh - inputLow
 *   part   = span === 0 ? 0 : (input - inputLow) / span
 *   part   = clamp(part, 0, 1)                    // when ClampInput
 *   target = outputLow + part * (outputHigh - outputLow)
 *   target = clamp(target, min(outLow,outHigh), max(...))  // ClampOutput
 *   lag    = Smoothing * 0.005 seconds
 *   value  = !started || lag <= 0
 *              ? target
 *              : value + (target - value) * (1 - exp(-dt / lag))
 *
 * Inputs are the DeepFish input names (`FaceAngleX/Y/Z`, `EyeRightX/Y`,
 * `EyeOpenLeft/Right`, `Brows`, `Mouth*`, `JawOpen`, `Voice*`…). Outputs are
 * rig parameters. A missing input leaves that mapping's last value alone, as
 * the renderer does.
 */
import { VTS_SETTINGS } from './vts-data.js'

/** Entries in the author's file, including the skipped breathing row. */
export const VTS_SOURCE_COUNT = VTS_SETTINGS.length

/** The entries that actually map an input (39 of 40). */
export const VTS_MAPPINGS = Object.freeze(
  VTS_SETTINGS.filter(setting => setting.input).map(setting => Object.freeze({
    name: setting.name,
    input: setting.input,
    inputLow: setting.inputLow,
    inputHigh: setting.inputHigh,
    output: setting.output,
    outputLow: setting.outputLow,
    outputHigh: setting.outputHigh,
    clampInput: setting.clampInput,
    clampOutput: setting.clampOutput,
    smoothing: setting.smoothing,
  })),
)

export const VTS_MAPPED_COUNT = VTS_MAPPINGS.length

function clamp(value, a, b) {
  const low = Math.min(a, b)
  const high = Math.max(a, b)
  return Math.min(high, Math.max(low, value))
}

/**
 * Stateful per-frame mapper. One instance per model/renderer; call `apply`
 * once per frame with the whole input map. `options.mappings` exists so tests
 * can exercise clamping with a synthetic entry; production uses the author's
 * 39 mappings.
 */
export function createVtsMapper(options = {}) {
  const source = Array.isArray(options.mappings) && options.mappings.length > 0 ? options.mappings : VTS_MAPPINGS
  const mappings = source.map(mapping => ({
    name: mapping.name ?? mapping.output,
    ...mapping,
    value: 0,
    started: false,
  }))

  return {
    /**
     * Map one frame. `inputs` is a plain object keyed by input name; `dt` is
     * seconds since the previous frame. Returns only outputs that were driven
     * this frame (a missing input does not clear the last value).
     */
    apply(inputs = {}, dt = 0) {
      const seconds = Number.isFinite(Number(dt)) && Number(dt) > 0 ? Number(dt) : 0
      const out = {}
      for (const mapping of mappings) {
        const raw = inputs[mapping.input]
        if (raw === undefined || raw === null) continue
        const input = Number(raw)
        if (!Number.isFinite(input)) continue

        const span = mapping.inputHigh - mapping.inputLow
        let part = span === 0 ? 0 : (input - mapping.inputLow) / span
        if (mapping.clampInput) part = Math.min(1, Math.max(0, part))
        let target = mapping.outputLow + part * (mapping.outputHigh - mapping.outputLow)
        if (mapping.clampOutput) target = clamp(target, mapping.outputLow, mapping.outputHigh)

        const lag = mapping.smoothing * 0.005
        mapping.value = !mapping.started || lag <= 0
          ? target
          : mapping.value + (target - mapping.value) * (1 - Math.exp(-seconds / lag))
        mapping.started = true
        out[mapping.output] = mapping.value
      }
      return out
    },

    /** Forget the smoothing state (new renderer / hard reset). */
    reset() {
      for (const mapping of mappings) {
        mapping.value = 0
        mapping.started = false
      }
    },

    /** Last value of every started output, for tests and diagnostics. */
    get values() {
      const out = {}
      for (const mapping of mappings) if (mapping.started) out[mapping.output] = mapping.value
      return out
    },

    /** How many mappings have produced at least one value. */
    get startedCount() {
      return mappings.filter(mapping => mapping.started).length
    },
  }
}
