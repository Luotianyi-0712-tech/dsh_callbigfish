#!/usr/bin/env node
/**
 * Generate `src/motion/v3/vts-data.js` from the model's VTube Studio file.
 *
 * The author's `ParameterSettings` is the authority for how a tracked face
 * drives the rig: input/output ranges, clamps and smoothing. The renderer reads
 * the same block (`renderer/main.cpp:453-466`), so copying the data verbatim —
 * rounded to six decimals — keeps our numbers identical.
 *
 * Idempotent: running it twice writes byte-identical output. The generated
 * module is committed so the runtime never parses 140 KB of JSON.
 *
 * Usage: node scripts/build-vts.mjs [path/to/model.vtube.json]
 *
 * Without an explicit path, a missing model file is not an error: the generated
 * module is committed, so a fresh clone / another machine still builds. An
 * explicitly passed path that cannot be read is always an error.
 */
import { readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const pluginRoot = path.resolve(here, '..')
const projectRoot = path.resolve(pluginRoot, '..')
const defaultSource = path.join(projectRoot, 'DeepSeek免费公皮', 'DeepSeek', '大肥鱼.vtube.json')
const explicitSource = process.argv[2]
const source = path.resolve(explicitSource || defaultSource)
const target = path.join(pluginRoot, 'src', 'motion', 'v3', 'vts-data.js')

function round(value) {
  const number = Number(value)
  if (!Number.isFinite(number)) return 0
  const rounded = Math.round((number + Number.EPSILON) * 1e6) / 1e6
  return Object.is(rounded, -0) ? 0 : rounded
}

function quote(text) {
  return `'${String(text).replace(/\\/g, '\\\\').replace(/'/g, "\\'").replace(/\n/g, '\\n')}'`
}

function main() {
  let raw
  try {
    raw = readFileSync(source, 'utf8')
  } catch (error) {
    if (!explicitSource) {
      // The generated module is committed; keep it instead of failing a fresh
      // clone where the author's model file does not exist.
      try {
        readFileSync(target, 'utf8')
      } catch {
        console.error(`build-vts: cannot read ${source} and the committed target is missing`)
        console.error('  Pass the model .vtube.json path as the first argument.')
        process.exit(1)
      }
      console.warn(`build-vts: source missing (${source}); keeping committed ${path.relative(projectRoot, target)}`)
      return
    }
    console.error(`build-vts: cannot read ${source}`)
    console.error(`  ${error.message}`)
    console.error('  Pass the model .vtube.json path as the first argument if it moved.')
    process.exit(1)
  }

  let json
  try {
    json = JSON.parse(raw.replace(/^\uFEFF/, ''))
  } catch (error) {
    console.error(`build-vts: ${source} is not valid JSON: ${error.message}`)
    process.exit(1)
  }

  const settings = json.ParameterSettings
  if (!Array.isArray(settings) || settings.length === 0) {
    console.error(`build-vts: ${source} has no ParameterSettings array`)
    process.exit(1)
  }

  const entries = settings.map((entry, index) => {
    const input = String(entry.Input ?? '').trim()
    const output = String(entry.OutputLive2D ?? '').trim()
    if (!output) throw new Error(`ParameterSettings[${index}] has no OutputLive2D`)
    if (!input && output !== 'ParamBreath') {
      console.warn(`build-vts: ParameterSettings[${index}] (${output}) has an empty Input; runtime skips it`)
    }
    return {
      name: String(entry.Name ?? ''),
      input,
      inputLow: round(entry.InputRangeLower),
      inputHigh: round(entry.InputRangeUpper),
      output,
      outputLow: round(entry.OutputRangeLower),
      outputHigh: round(entry.OutputRangeUpper),
      clampInput: Boolean(entry.ClampInput),
      clampOutput: Boolean(entry.ClampOutput),
      smoothing: round(entry.Smoothing),
      useBlinking: Boolean(entry.UseBlinking),
      useBreathing: Boolean(entry.UseBreathing),
    }
  })

  const lines = []
  lines.push('// GENERATED FILE — do not edit by hand.')
  lines.push('// Source: DeepSeek免费公皮/DeepSeek/大肥鱼.vtube.json → ParameterSettings')
  lines.push('// Regenerate: node scripts/build-vts.mjs')
  lines.push('')
  lines.push('/** The 40 entries in the author\'s VTube Studio file, in file order. */')
  lines.push('export const VTS_SETTINGS = Object.freeze([')
  for (const entry of entries) {
    const fields = [
      `name: ${quote(entry.name)}`,
      `input: ${quote(entry.input)}`,
      `inputLow: ${entry.inputLow}`,
      `inputHigh: ${entry.inputHigh}`,
      `output: ${quote(entry.output)}`,
      `outputLow: ${entry.outputLow}`,
      `outputHigh: ${entry.outputHigh}`,
      `clampInput: ${entry.clampInput}`,
      `clampOutput: ${entry.clampOutput}`,
      `smoothing: ${entry.smoothing}`,
      `useBlinking: ${entry.useBlinking}`,
      `useBreathing: ${entry.useBreathing}`,
    ]
    lines.push(`  Object.freeze({ ${fields.join(', ')} }),`)
  }
  lines.push('])')
  lines.push('')
  const text = lines.join('\n')

  let previous = null
  try {
    previous = readFileSync(target, 'utf8')
  } catch {
    // first generation
  }
  if (previous === text) {
    console.log(`build-vts: unchanged (${entries.length} settings) → ${path.relative(projectRoot, target)}`)
    return
  }
  writeFileSync(target, text)
  const mapped = entries.filter(entry => entry.input).length
  console.log(`build-vts: wrote ${entries.length} settings (${mapped} mapped, ${entries.length - mapped} skipped) → ${path.relative(projectRoot, target)}`)
}

main()
