#!/usr/bin/env node
/**
 * Generate `src/content-data.js` from `content/*.txt`.
 *
 * The nine files keep DeepFish's grammar (and its comments), so the runtime
 * never parses text. This script is the single reader:
 *
 *   mutter            台词|动作|道具|条件          (missing middle columns are empty)
 *   skits/events      台词|动作|停留秒             under `# 名字`; skits may set
 *                                                 `@道具 名` and `# 名字 @条件`
 *   touch/stroke/      反应|台词|条件               (the first column is the
 *   hover/dizzy                                    selector: 摸头/戳脸/抚摸头1…)
 *   alarms            one utterance per line, `／` separates bubbles, `〔〕`
 *                     stays inline; under `# 名字`
 *   welcome           one line, same `／`/`〔〕` grammar, `|秒` after a bubble
 *
 * Every entry is `{ name, text, cue, prop, condition, seconds, kind }`:
 *   name      section/selector (`null` for mutter)
 *   text      what the bubble shows (inline `〔〕` is preserved for Line)
 *   cue       the action column; `null` when actions are inline only
 *   prop      temporary exp3 prop (`@道具`), `null` when none
 *   condition Conditions.cs condition string (`null` when always available)
 *   seconds   bubble dwell for skits/events (default 3.5), else `null`
 *   kind      source file stem
 *
 * Idempotent: writing the same content twice leaves the file byte-identical.
 *
 * Usage: node scripts/build-content.mjs
 */
import { readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const pluginRoot = path.resolve(here, '..')
const contentDir = path.join(pluginRoot, 'content')
const target = path.join(pluginRoot, 'src', 'content-data.js')

const FILES = Object.freeze([
  'mutter', 'skits', 'touch', 'events', 'alarms', 'stroke', 'hover', 'dizzy', 'welcome',
])

const DEFAULT_SECONDS = 3.5

function columns(line) {
  return line.split('|').map(part => part.trim())
}

function secondsOf(text) {
  if (text === undefined || text === '') return DEFAULT_SECONDS
  const value = Number(text)
  return Number.isFinite(value) ? value : DEFAULT_SECONDS
}

function headerOf(line) {
  const rest = line.slice(1).trim()
  const match = /^(\S+)(?:\s+(.*))?$/.exec(rest)
  return { name: match?.[1] ?? '', tail: match?.[2] ?? '' }
}

/** `# 生日快乐 @生日` → `生日`; `# 跨年倒数 @跨年 晚上 深夜` → `跨年 晚上 深夜`. */
function conditionOf(headerTail) {
  const at = headerTail.indexOf('@')
  if (at < 0) return null
  return headerTail.slice(at + 1).trim() || null
}

/** Welcome/alarms lines: `@道具` and `|秒` are markers, not part of the text. */
function welcomeEntry(kind, name, line) {
  const seconds = [...line.matchAll(/\|(\d+(?:\.\d+)?)/g)].map(match => Number(match[1]))
  const props = [...line.matchAll(/@([^\s〔〕／|]+)/g)].map(match => match[1])
  const text = line
    .replace(/\|\d+(?:\.\d+)?/g, '')
    .replace(/@[^\s〔〕／|]+/g, '')
    .replace(/[ \t]+/g, ' ')
    .trim()
  return {
    name,
    text,
    cue: null,
    prop: props[0] ?? null,
    condition: null,
    seconds: seconds.length ? seconds[seconds.length - 1] : null,
    kind,
  }
}

/**
 * Parse one file. Throws with `file:line` context when a line is malformed,
 * so a typo cannot silently turn into an always-available empty line.
 */
export function parseContent(kind, raw) {
  const entries = []
  let section = null
  let sectionCondition = null
  let sectionProp = null

  const lines = raw.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').split('\n')
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index].trim()
    if (!line || line.startsWith('//')) continue

    if (line.startsWith('#')) {
      const header = headerOf(line)
      section = header.name || null
      sectionCondition = kind === 'skits' ? conditionOf(header.tail) : null
      sectionProp = null
      continue
    }

    if (kind === 'skits' && line.startsWith('@道具')) {
      sectionProp = line.slice(3).trim() || null
      continue
    }
    if (line.startsWith('@')) continue

    const where = `${kind}.txt:${index + 1}`
    const cols = columns(line)

    if (kind === 'mutter') {
      const [text, cue, prop, condition] = cols
      if (!text) throw new Error(`${where}: empty mutter text`)
      entries.push({
        name: null,
        text,
        cue: cue || null,
        prop: prop || null,
        condition: condition || null,
        seconds: null,
        kind,
      })
      continue
    }

    if (kind === 'skits' || kind === 'events') {
      const [text, cue, seconds] = cols
      if (!text && !cue) throw new Error(`${where}: ${kind} line has neither text nor action`)
      entries.push({
        name: section,
        text,
        cue: cue || null,
        prop: kind === 'skits' ? sectionProp : null,
        condition: kind === 'skits' ? sectionCondition : null,
        seconds: secondsOf(seconds),
        kind,
      })
      continue
    }

    if (kind === 'touch' || kind === 'stroke' || kind === 'hover' || kind === 'dizzy') {
      const [name, text, condition] = cols
      if (!name || !text) throw new Error(`${where}: ${kind} line needs 反应|台词`)
      entries.push({
        name,
        text,
        cue: null,
        prop: null,
        condition: condition || null,
        seconds: null,
        kind,
      })
      continue
    }

    if (kind === 'alarms') {
      if (!line) throw new Error(`${where}: empty alarm line`)
      entries.push({
        name: section,
        text: line,
        cue: null,
        prop: null,
        condition: null,
        seconds: null,
        kind,
      })
      continue
    }

    if (kind === 'welcome') {
      entries.push(welcomeEntry(kind, section || '欢迎', line))
      continue
    }

    throw new Error(`${where}: unknown content kind ${kind}`)
  }
  return entries
}

function generate() {
  const all = []
  const counts = {}
  for (const kind of FILES) {
    const file = path.join(contentDir, `${kind}.txt`)
    let raw
    try {
      raw = readFileSync(file, 'utf8')
    } catch (error) {
      console.error(`build-content: cannot read ${file}`)
      console.error(`  ${error.message}`)
      process.exit(1)
    }
    let entries
    try {
      entries = parseContent(kind, raw)
    } catch (error) {
      console.error(`build-content: ${error.message}`)
      process.exit(1)
    }
    if (entries.length === 0) {
      console.error(`build-content: ${kind}.txt produced no entries`)
      process.exit(1)
    }
    counts[kind] = entries.length
    all.push(...entries)
  }

  const lines = []
  lines.push('// GENERATED FILE — do not edit by hand.')
  lines.push('// Source: plugin/content/*.txt (9 files, DeepFish grammar, 主人 appellation).')
  lines.push('// Regenerate: node scripts/build-content.mjs')
  lines.push('')
  lines.push('/** Every playable content line, grouped in file order (mutter → welcome). */')
  lines.push('export const CONTENT = Object.freeze([')
  for (const entry of all) lines.push(`  Object.freeze(${JSON.stringify(entry)}),`)
  lines.push('])')
  lines.push('')
  lines.push('/** Entries per source file; kept in the generated module for quick audits. */')
  lines.push(`export const CONTENT_COUNTS = Object.freeze(${JSON.stringify(counts)})`)
  lines.push('')
  const text = lines.join('\n')

  let previous = null
  try {
    previous = readFileSync(target, 'utf8')
  } catch {
    // first generation
  }
  if (previous === text) {
    console.log(`build-content: unchanged (${all.length} entries, ${Object.keys(counts).length} files) → ${path.relative(pluginRoot, target)}`)
    return
  }
  writeFileSync(target, text)
  const summary = Object.entries(counts).map(([kind, count]) => `${kind} ${count}`).join(', ')
  console.log(`build-content: wrote ${all.length} entries → ${path.relative(pluginRoot, target)}`)
  console.log(`  ${summary}`)
}

generate()
