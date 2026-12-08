/**
 * 预览入口（只给 UI 自检截图用，不进包、不进构建）。
 *
 * 用真实的 `companion-ui.js` 组件 + 假宿主数据渲染「陪伴通话 / 陪伴设置」，
 * 让 `node tools/preview/serve.mjs` 能用无头 Chrome 截图。
 *
 * URL 参数：
 *   page=call|settings     渲染哪个页面（默认 call）
 *   phase=boot|empty|connecting|iris|live|ended|timeout   通话页相位
 *   freeze=<ms>           把接通特效冻结在第 ms 毫秒（截图用）
 */
import React from 'react'
import { createRoot } from 'react-dom/client'

import { CallPanelPage, CompanionSettingsPage } from '../../src/companion-ui.js'
import { CALL_FX_CLASS, CALL_STAGE_CSS } from '../../src/call-fx.js'

const params = new URLSearchParams(window.location.search)
const page = params.get('page') === 'settings' ? 'settings' : 'call'
const phase = params.get('phase') || 'connecting'
const freeze = Number(params.get('freeze') || 0)

const HOST_STATE = {
  connecting: 'ringing',
  iris: 'active',
  live: 'active',
  ended: 'ended',
  timeout: 'idle',
  empty: 'idle',
  boot: 'idle',
}

const CALL_SINCE = Date.now() - 83_000

function statusOf() {
  return {
    status: phase === 'boot' ? 'unknown' : 'ok',
    bound: phase !== 'empty',
    session: phase === 'empty' ? null : { sessionId: 'ses-a', title: '时间线栏目优化重构', hostId: 'win-local', model: { provider: 'deepseek-account', model: 'deepseek-flash' }, reasoningEffort: 'high', status: 'idle', lastMessageAt: null },
    catalog: null,
    call: { state: HOST_STATE[phase] || 'idle', since: HOST_STATE[phase] === 'active' ? CALL_SINCE : null, durationMs: 0, sessionId: 'ses-a' },
    missed: 0,
    screen: { enabled: true },
    companion: { status: 'ready', ignoredUntil: null, ignoredRemainingMs: 0, lastSilent: null, dnd: {}, dndAgeMs: {}, home: { sessionId: 'live2d-companion-green', title: '大肥鱼·陪伴', status: 'ready', turns: 12, transcript: { failures: 0 } } },
    degraded: false,
    catalogUnavailable: false,
    at: Date.now(),
    error: null,
  }
}

/** 共享 1Hz store 的假实现。 */
function createPoll() {
  let state = statusOf()
  const listeners = new Set()
  const noop = async () => ({ ok: true })
  return {
    getSnapshot: () => state,
    subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn) },
    retain: () => () => {},
    startCall: noop,
    endCall: noop,
    answerCall: noop,
    declineCall: noop,
    acknowledgeMissed: noop,
    bindSession: noop,
    setScreenEnabled: noop,
    wakeCompanion: noop,
    fetchCandidates: async () => [],
    loadRecords: async () => ({ ok: true, records: [{ callId: 'c-1', sessionId: 'ses-a', durationMs: 723_000, endedAt: Date.now() - 8 * 60_000, missed: false }] }),
  }
}

const COMPANION_STATE = {
  ok: true,
  status: 'ready',
  policy: { minGapSec: 60, passion: 'normal', mutedUntil: 0, lastSpokenAt: Date.now() - 41_000, nextSpeakAt: Date.now() + 19_000, gapRemainingMs: 19_000, quietHours: [] },
  lastSpeech: { id: 'sp-1', text: '你刚说的那个「先别急」，我记下了。', at: Date.now() - 41_000, turn: 3 },
  screen: { enabled: true, status: 'ready' },
  browser: { enabled: true, status: 'ready' },
  queue: { length: 0, max: 2, ttlMs: 10_000 },
  quietHours: ['23:30-08:00'],
}

const SETTINGS = {
  ok: true,
  settings: { minGapSec: 60, passion: 'normal', model: { provider: 'deepseek-account', model: 'deepseek-flash', reasoningEffort: 'high' } },
  effective: { minGapSec: 60, passion: 'normal', model: { provider: 'deepseek-account', model: 'deepseek-flash', reasoningEffort: 'high' } },
  gate: { lastSpokenAt: Date.now() - 41_000, nextSpeakAt: Date.now() + 19_000, gapRemainingMs: 19_000 },
  catalog: {
    groups: [
      { id: 'deepseek-account', name: 'DeepSeek 账号', models: [{ id: 'deepseek-flash', name: 'DeepSeek Flash', reasoning: { efforts: [{ id: 'low', name: '低' }, { id: 'high', name: '高' }] } }, { id: 'deepseek-v4.1', name: 'DeepSeek V4.1' }] },
      { id: 'minimax', name: 'MiniMax', models: [{ id: 'minimax-m4', name: 'MiniMax M4' }] },
    ],
  },
  catalogUnavailable: false,
}

window.fetch = async (input) => {
  const url = String(input)
  const body = url.includes('op=companion-settings') ? SETTINGS : url.includes('op=companion-state') ? COMPANION_STATE : { ok: true, pending: [], devices: [] }
  return { ok: true, status: 200, json: async () => body }
}

// 舞台替身：一条固定在「桌宠位置」的鱼，接通特效直接作用在它身上。
const stage = document.createElement('div')
stage.id = 'live2d-fatfish-stage'
stage.style.cssText = 'position:fixed;right:36px;bottom:24px;width:300px;height:340px;display:grid;place-items:center;'
stage.innerHTML = '<div style="font-size:180px;line-height:1">🐳</div>'
document.body.appendChild(stage)

const style = document.createElement('style')
style.textContent = CALL_STAGE_CSS
document.head.appendChild(style)

if (freeze > 0) {
  // 把接通特效冻结在某一帧，方便截图。
  stage.classList.add(CALL_FX_CLASS)
  const freezeStyle = document.createElement('style')
  freezeStyle.textContent = `#live2d-fatfish-stage.${CALL_FX_CLASS}{animation-delay:-${freeze}ms!important;animation-play-state:paused!important}`
  document.head.appendChild(freezeStyle)
}

const poll = createPoll()
const root = createRoot(document.getElementById('root'))
root.render(React.createElement(page === 'settings' ? CompanionSettingsPage : CallPanelPage, {
  poll,
  pins: null,
  onOpenSettings: () => {},
  onOpenCall: () => {},
  onOpenConversation: () => true,
}))
