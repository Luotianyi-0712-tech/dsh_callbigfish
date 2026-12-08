/**
 * R10 · "让 DSH 看屏幕" (screen observation) toggle — host persistence.
 *
 * This is **not** the companion on/off switch: when it is false the screen loop
 * does no capture and submits no observations, while the companion session,
 * voice and calls keep working. The choice lives in
 * `<stateDir>/screen-state.json` (0600, atomic) and defaults to enabled.
 *
 * The live runtime is told through `companion.toggle({screen})` (which also
 * start/stops the sampler) so `/companion/state`'s `screen.attempts` stops
 * growing immediately.
 */

import {
  chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync,
} from 'node:fs'
import path from 'node:path'

export const SCREEN_STATE_FILE = 'screen-state.json'
export const SCREEN_DEFAULT_ENABLED = true

function resolveStateDir(stateDir) {
  const raw = typeof stateDir === 'string' && stateDir.trim() ? stateDir.trim() : ''
  if (!raw) return null
  let expanded = raw
  if (expanded === '~' || expanded.startsWith('~/')) {
    expanded = path.join(process.env.HOME || process.env.USERPROFILE || '', expanded.slice(1))
  }
  expanded = expanded.replace(/%([^%]+)%/g, (match, name) => {
    const value = process.env[name]
    return typeof value === 'string' && value ? value : match
  })
  return path.resolve(expanded)
}

function readStateFile(file) {
  if (!file) return null
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'))
    if (!parsed || typeof parsed !== 'object') return null
    return typeof parsed.enabled === 'boolean' ? parsed.enabled : null
  } catch {
    return null
  }
}

/**
 * @param {object} options
 * @param {string} [options.stateDir]
 * @param {Function} [options.getCompanion] returns the live companion runtime
 * @param {object} [options.logger]
 */
export function createScreenState({ stateDir = null, getCompanion = null, logger = null } = {}) {
  const dir = resolveStateDir(stateDir)
  const file = dir ? path.join(dir, SCREEN_STATE_FILE) : null
  const stored = readStateFile(file)
  let enabled = typeof stored === 'boolean' ? stored : SCREEN_DEFAULT_ENABLED
  let lastChangedAt = null

  function persist() {
    if (!file) return
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 })
      const temp = `${file}.${process.pid}.tmp`
      writeFileSync(temp, `${JSON.stringify({ enabled, updatedAt: Date.now() }, null, 2)}\n`, { mode: 0o600 })
      try { chmodSync(temp, 0o600) } catch {}
      renameSync(temp, file)
    } catch (error) {
      logger?.warn?.(`live2d-fatfish: screen-state.json not written (${String(error?.message || error)})`)
    }
  }

  /** Apply the value to the live runtime (best effort; it may not be booted yet). */
  function applyToCompanion(value) {
    const companion = typeof getCompanion === 'function' ? getCompanion() : null
    if (!companion) return false
    try {
      if (typeof companion.toggle === 'function') {
        companion.toggle({ screen: value })
        return true
      }
      if (companion.screen && typeof companion.screen.setEnabled === 'function') {
        companion.screen.setEnabled(value)
        if (value && typeof companion.screen.start === 'function') companion.screen.start()
        if (!value && typeof companion.screen.stop === 'function') companion.screen.stop()
        return true
      }
    } catch (error) {
      logger?.warn?.(`live2d-fatfish: screen toggle not applied (${String(error?.message || error)})`)
    }
    return false
  }

  /**
   * `POST /companion/screen {enabled}`. Returns
   * `{ok, enabled, changed, applied}`; a no-op write is avoided.
   */
  function setEnabled(value) {
    const next = value === true
    const changed = next !== enabled
    enabled = next
    if (changed) {
      lastChangedAt = Date.now()
      persist()
    }
    const applied = applyToCompanion(next)
    return { ok: true, enabled, changed, applied }
  }

  /** Re-apply the persisted value once the runtime exists (boot hook). */
  function syncCompanion() {
    return applyToCompanion(enabled)
  }

  function snapshot() {
    return {
      enabled,
      file,
      defaultEnabled: SCREEN_DEFAULT_ENABLED,
      lastChangedAt,
      // Whether the companion runtime actually accepted the current value.
      applied: applyToCompanionGetOnly(),
    }
  }

  function applyToCompanionGetOnly() {
    const companion = typeof getCompanion === 'function' ? getCompanion() : null
    if (!companion) return false
    try {
      if (companion.screen && typeof companion.screen.snapshot === 'function') {
        return companion.screen.snapshot().enabled === enabled
      }
      if (typeof companion.snapshot === 'function') {
        const screen = companion.snapshot()?.screen
        return screen ? screen.enabled === enabled : false
      }
    } catch {
      return false
    }
    return false
  }

  return {
    get enabled() { return enabled },
    file,
    setEnabled,
    syncCompanion,
    snapshot,
  }
}
