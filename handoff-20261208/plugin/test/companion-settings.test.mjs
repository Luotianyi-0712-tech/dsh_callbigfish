/**
 * 陪伴设置（持久化）+ 热情程度 + 说话间隔闸门。
 *
 * 钉住：
 *   1. `companion-settings.json` 的校验 / 合并 / 落盘（脏值回落「跟随配置」）；
 *   2. 热情三档在策略闸门里的行为（安静不主动、热情更主动、不绕过间隔）；
 *   3. 间隔是硬规则：闸门给出 `nextSpeakAt` / `gapRemainingMs`；
 *   4. 语音路由可以被设置改掉。
 *
 * Run: node --test test/companion-settings.test.mjs
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import {
  COMPANION_SETTINGS_FILE,
  createCompanionSettingsStore,
  normalizeCompanionSettings,
} from '../src/companion/settings.js'
import { PASSION_IDS, createCompanionPolicy } from '../src/companion/policy.js'
import { planAct } from '../src/companion/voice/director.js'
import { buildVoicePrompt } from '../src/companion/voice/prompt.js'

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'fatfish-settings-'))
}

test('校验：null = 跟随宿主配置，脏值一律回落', () => {
  assert.deepEqual(normalizeCompanionSettings(null), { minGapSec: null, passion: null, model: null })
  assert.deepEqual(normalizeCompanionSettings({}), { minGapSec: null, passion: null, model: null })
  assert.deepEqual(normalizeCompanionSettings({ minGapSec: 30, passion: 'warm' }), {
    minGapSec: 30,
    passion: 'warm',
    model: null,
  })
  assert.equal(normalizeCompanionSettings({ minGapSec: -1 }).minGapSec, null)
  assert.equal(normalizeCompanionSettings({ minGapSec: 'nope' }).minGapSec, null)
  assert.equal(normalizeCompanionSettings({ minGapSec: 99999 }).minGapSec, 3600)
  assert.equal(normalizeCompanionSettings({ passion: 'loud' }).passion, null)
  assert.equal(normalizeCompanionSettings({ model: { provider: 'p' } }).model, null)
  assert.deepEqual(normalizeCompanionSettings({ model: { provider: ' p ', model: ' m ', reasoningEffort: 'high' } }).model, {
    provider: 'p',
    model: 'm',
    reasoningEffort: 'high',
  })
})

test('落盘：patch 合并写入，重开进程读回同一份', () => {
  const dir = tmpDir()
  const store = createCompanionSettingsStore({ stateDir: dir })
  assert.equal(store.get().minGapSec, null)
  const next = store.patch({ minGapSec: 60 })
  assert.equal(next.minGapSec, 60)
  store.patch({ passion: 'quiet' })
  store.patch({ model: { provider: 'deepseek-account', model: 'deepseek-flash' } })
  const file = path.join(dir, COMPANION_SETTINGS_FILE)
  assert.ok(fs.existsSync(file))
  const reopened = createCompanionSettingsStore({ stateDir: dir }).get()
  assert.equal(reopened.minGapSec, 60)
  assert.equal(reopened.passion, 'quiet')
  assert.equal(reopened.model.model, 'deepseek-flash')
  // `model: null` = 改回跟随配置；`undefined` = 不改。
  assert.equal(store.patch({ model: null }).model, null)
  assert.equal(store.patch({ passion: 'warm' }).minGapSec, 60)
})

test('策略：热情三档 + 间隔闸门给出下次最早开口时刻', () => {
  let at = 1_000_000
  const policy = createCompanionPolicy({ config: { policy: { minGapSec: 60, quietHours: [] } }, now: () => at, random: () => 0 })
  assert.deepEqual([...PASSION_IDS], ['quiet', 'normal', 'warm'])
  assert.equal(policy.passion(), 'normal')
  assert.equal(policy.setPassion('loud'), 'normal', '未知档位保持原值')
  assert.equal(policy.setPassion('quiet'), 'quiet')

  // 安静：不主动搭话（canDeliver 直接拦下）。
  assert.equal(policy.canDeliver({ intensity: 9 }, { at }).reason, 'passion-quiet')
  policy.setPassion('warm')
  assert.equal(policy.canDeliver({ intensity: 1 }, { at }).ok, true, '热情：低强度也愿意开口')

  // 间隔是硬规则：说完一句后 60 秒内一律 min-gap。
  policy.setPassion('normal')
  assert.equal(policy.canSpeak({ at }).ok, true)
  policy.recordSpoken({ at })
  const blocked = policy.canSpeak({ at: at + 30_000 })
  assert.equal(blocked.ok, false)
  assert.equal(blocked.reason, 'min-gap')
  assert.equal(blocked.waitUntil, at + 60_000)
  const snapshot = policy.snapshot()
  assert.equal(snapshot.minGapSec, 60)
  assert.equal(snapshot.passion, 'normal')
  assert.equal(snapshot.nextSpeakAt, at + 60_000)
  assert.equal(snapshot.gapRemainingMs, 60_000)
  at += 61_000
  assert.equal(policy.canSpeak({ at }).ok, true)
  assert.equal(policy.snapshot().gapRemainingMs, 0)
})

test('导演：安静只回话；热情门槛更低', () => {
  const ledger = { lastUser: null, lastSpoken: { at: 0 }, threads: () => [] }
  const observation = { intensity: 4, gist: '有人在唱歌' }
  assert.equal(planAct({ observation, ledger, now: () => 100_000 }).act, 'react')
  const quiet = planAct({ observation, ledger, now: () => 100_000, passion: 'quiet' })
  assert.equal(quiet.act, 'silent')
  assert.equal(quiet.reason, 'passion-quiet')
  // 他刚开口 → 安静档也要回。
  const replied = planAct({
    observation,
    ledger: { lastUser: { at: 99_000 }, lastSpoken: { at: 0 }, threads: () => [] },
    now: () => 100_000,
    passion: 'quiet',
  })
  assert.equal(replied.act, 'reply')
  // 热情：强度 3 就值得反应，正常档要 5（刚说完 50 秒、画面也没大变化）。
  const fresh = { lastUser: null, lastSpoken: { at: 50_000 }, threads: () => [] }
  assert.equal(planAct({ observation: { intensity: 3, gist: 'x' }, ledger: fresh, now: () => 100_000 }).act, 'silent')
  assert.equal(planAct({ observation: { intensity: 3, gist: 'x' }, ledger: fresh, now: () => 100_000, passion: 'warm' }).act, 'react')
})

test('提示词：热情档带一句状态，正常档不带', () => {
  const normal = buildVoicePrompt({ passion: 'normal' })
  assert.ok(!normal.messages[0].content[0].text.includes('[状态]'))
  const warm = buildVoicePrompt({ passion: 'warm' })
  assert.match(warm.messages[0].content[0].text, /\[状态\] 你今天兴致很高/)
  const quiet = buildVoicePrompt({ passion: 'quiet' })
  assert.match(quiet.messages[0].content[0].text, /\[状态\] 你今天话少/)
})
