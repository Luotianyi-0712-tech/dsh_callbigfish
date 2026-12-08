/**
 * 陪伴设置（持久化）—— 说话间隔 / 热情程度 / 她用的模型。
 *
 * 宿主配置（`cordis.patch.yml`）只提供出厂值；用户在「陪伴设置」里改的东西写进
 * `<stateDir>/companion-settings.json`，重启后继续生效。三项都是「没写过就跟随
 * 配置」（`null`），写过一次就以这里为准。
 *
 * 这个模块只管存取与校验，不碰运行时：生效由 `runtime.applySettings()` 完成。
 */

import {
  chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync,
} from 'node:fs'
import path from 'node:path'

import { PASSION_IDS } from './policy.js'

export const COMPANION_SETTINGS_FILE = 'companion-settings.json'
export const MIN_GAP_MAX_SEC = 3600

function cleanText(value, max = 120) {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (!trimmed) return null
  return trimmed.length > max ? trimmed.slice(0, max) : trimmed
}

function normalizeModel(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const provider = cleanText(value.provider, 80)
  const model = cleanText(value.model, 120)
  if (!provider || !model) return null
  return { provider, model, reasoningEffort: cleanText(value.reasoningEffort, 40) }
}

/**
 * 校验一份设置。`null` = 跟随宿主配置；给了值就必须是合法值，否则回落 `null`
 * （宁可回到配置默认值，也不要把脏数据写进磁盘）。
 */
export function normalizeCompanionSettings(raw) {
  const value = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  const gap = Number(value.minGapSec)
  return {
    minGapSec: Number.isFinite(gap) && gap >= 0
      ? Math.min(MIN_GAP_MAX_SEC, Math.round(gap))
      : null,
    passion: PASSION_IDS.includes(value.passion) ? value.passion : null,
    model: normalizeModel(value.model),
  }
}

function readFile(file) {
  if (!file) return normalizeCompanionSettings(null)
  try {
    return normalizeCompanionSettings(JSON.parse(readFileSync(file, 'utf8')))
  } catch {
    return normalizeCompanionSettings(null)
  }
}

/**
 * @param {object} [options]
 * @param {string|null} [options.stateDir] 桌面 state 目录（没有就不持久化）
 * @param {object|null} [options.logger]
 */
export function createCompanionSettingsStore({ stateDir = null, logger = null } = {}) {
  const dir = typeof stateDir === 'string' && stateDir.trim() ? path.resolve(stateDir.trim()) : null
  const file = dir ? path.join(dir, COMPANION_SETTINGS_FILE) : null
  let current = readFile(file)

  function write(next) {
    if (!file) return
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 })
      const temp = `${file}.${process.pid}.tmp`
      writeFileSync(temp, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 })
      try { chmodSync(temp, 0o600) } catch {}
      renameSync(temp, file)
    } catch (error) {
      logger?.warn?.(`live2d-fatfish: companion settings not written (${String(error?.message || error)})`)
    }
  }

  return {
    file,
    get: () => ({ ...current, model: current.model ? { ...current.model } : null }),
    /**
     * 合并写入。`model: null` 表示「改回跟随配置」，`undefined` 表示不改。
     * 返回校验后的整份设置（调用方负责生效）。
     */
    patch(patch = {}) {
      const next = normalizeCompanionSettings({
        minGapSec: patch?.minGapSec === undefined ? current.minGapSec : patch.minGapSec,
        passion: patch?.passion === undefined ? current.passion : patch.passion,
        model: patch?.model === undefined ? current.model : patch.model,
      })
      current = next
      write(next)
      return this.get()
    },
  }
}
