#!/usr/bin/env node
/**
 * ④ 真实界面验收：用系统 Chrome（独立 --user-data-dir + --remote-debugging-port）
 *    打开刚起的 DSH Web，按用户路径点一遍，逐步截图并记录 DOM/URL/console 证据。
 *
 * 路径（全部为真点击，Input.dispatchMouseEvent）：
 *   1) 打开带 token 的 URL → 等 [data-testid=live2d-fatfish-stage][data-status=ready]（舞台出现）
 *   2) 点侧栏「陪伴通话」→ 陪伴通话页
 *   3) （可选）绑一条已有会话 → 自动开呼 → 接通 → 点「挂断」
 *   4) 点侧栏「陪伴设置」→ 设置页
 *   5) 点「说话间隔 · 30 秒」→ 回读 op=companion-settings 确认 minGapSec=30
 *
 * 产物（--out 目录）：
 *   01-stage-ready.png / 02-call-page.png / 03-call-live.png / 04-call-ended.png
 *   05-settings.png / 06-settings-applied.png
 *   cdp-steps.json（机器可读全过程）/ cdp-steps.md（人读表格）/ console.json
 *
 * 用法：
 *   node tools/verify/verify.mjs [--out <dir>] [--url <tokenUrl>] [--cdp-port 9411]
 *                               [--chrome <exe>] [--headful] [--bind-session]
 */
import fs from 'node:fs'
import path from 'node:path'
import { CDP_PORT, CHROME, PORT, PROFILE, RUNTIME_DIR, TOPIC, ensureDir, readServer } from './lib/config.mjs'
import {
  clickSelector, connectPage, consoleProblems, evaluate, launchChrome,
  screenshot, sleep, waitFor,
} from './lib/cdp.mjs'

const argv = process.argv.slice(2)
const argOf = (name, fallback = null) => {
  const index = argv.indexOf('--' + name)
  return index >= 0 ? argv[index + 1] : fallback
}
const flag = name => argv.includes('--' + name)

const stamp = () => {
  const now = new Date()
  const pad = value => String(value).padStart(2, '0')
  return now.getFullYear() + pad(now.getMonth() + 1) + pad(now.getDate()) + '-' + pad(now.getHours()) + pad(now.getMinutes())
}

const server = readServer(PORT)
const url = argOf('url', server ? server.url : null)
if (!url) throw new Error('no token URL: start-web.mjs first or pass --url')
const cdpPort = Number(argOf('cdp-port', CDP_PORT))
const chrome = argOf('chrome', CHROME)
const headless = !flag('headful')
const outDir = path.resolve(argOf('out', path.join('E:\\root\\evidence\\live2d-fatfish', stamp() + '-' + TOPIC)))
fs.mkdirSync(outDir, { recursive: true })
// Chrome 的独立 user-data-dir 放 .runtime（gitignored），不污染证据目录。
const chromeProfile = path.join(RUNTIME_DIR, 'chrome-profile')
const bindSession = flag('bind-session')

const run = {
  tool: 'tools/verify/verify.mjs',
  startedAt: new Date().toISOString(),
  profile: PROFILE,
  port: PORT,
  url,
  cdpPort,
  chrome,
  headless,
  viewport: { width: 1600, height: 1000 },
  steps: [],
  checks: {},
  console: [],
  notes: [],
  verdict: 'pending',
}

// 页内状态快照：舞台/通话/设置三块 + 关键 dataset，作为“点击真的改变了 DOM”的证据。
const STATE_EXPR = "(() => {"
  + "const q = s => document.querySelector(s);"
  + "const stage = q('[data-testid=live2d-fatfish-stage]');"
  + "const rect = stage ? stage.getBoundingClientRect() : null;"
  + "const canvas = stage ? stage.querySelector('canvas') : null;"
  + "const call = q('[data-testid=live2d-call-page]');"
  + "const settings = q('[data-testid=live2d-call-settings]');"
  + "const gapActive = [...document.querySelectorAll('[data-testid^=live2d-speech-gap-]')].filter(e => e.getAttribute('data-active') === 'true').map(e => e.getAttribute('data-testid'));"
  + "return {"
  + "  url: location.href, title: document.title,"
  + "  stage: stage ? {"
  + "    status: stage.dataset.status, panel: stage.dataset.panel, session: stage.dataset.session,"
  + "    companion: stage.dataset.companion, motionV3: stage.dataset.motionV3, fill: stage.dataset.fill,"
  + "    rect: { x: Math.round(rect.x), y: Math.round(rect.y), w: Math.round(rect.width), h: Math.round(rect.height) },"
  + "    canvas: canvas ? { w: canvas.width, h: canvas.height, cssW: Math.round(canvas.getBoundingClientRect().width) } : null,"
  + "  } : null,"
  + "  call: call ? {"
  + "    phase: call.getAttribute('data-fatfish-call-phase'),"
  + "    hostState: call.getAttribute('data-fatfish-call-state'),"
  + "    empty: !!q('[data-testid=live2d-call-empty]'),"
  + "    connecting: !!q('[data-testid=live2d-call-connecting]'),"
  + "    bar: !!q('[data-testid=live2d-call-bar]'),"
  + "    hangup: !!q('[data-testid=live2d-call-hangup]'),"
  + "    redial: !!q('[data-testid=live2d-call-redial]'),"
  + "    timer: (q('[data-testid=live2d-call-timer]') || {}).textContent || null,"
  + "    text: (call.innerText || '').replace(/\\s+/g, ' ').trim().slice(0, 160),"
  + "  } : null,"
  + "  settings: settings ? {"
  + "    sections: [...settings.querySelectorAll('[data-section]')].map(e => e.getAttribute('data-section')),"
  + "    gapActive: gapActive,"
  + "    text: (settings.innerText || '').replace(/\\s+/g, ' ').trim().slice(0, 160),"
  + "  } : null,"
  + "  sidebar: [...document.querySelectorAll('button[aria-label]')].map(b => b.getAttribute('aria-label')).filter(l => /陪伴/.test(l)),"
  + "};"
  + "})()"

async function snap(cdp) {
  try { return await evaluate(cdp, STATE_EXPR) } catch (error) { return { error: String(error && error.message || error) } }
}

function record(name, extra, shot) {
  const entry = { index: run.steps.length + 1, name, at: new Date().toISOString(), shot: shot || null, ...extra }
  run.steps.push(entry)
  return entry
}

async function shot(cdp, file) {
  const target = path.join(outDir, file)
  await screenshot(cdp, target)
  return file
}

const chromeInfo = await launchChrome({
  chrome,
  port: cdpPort,
  userDataDir: chromeProfile,
  headless,
  width: 1600,
  height: 1000,
})
run.chromeInfo = { browser: chromeInfo.version.Browser, protocol: chromeInfo.version['Protocol-Version'] }
process.stdout.write('[verify] chrome ' + run.chromeInfo.browser + ' on cdp:' + cdpPort + '\n')

const cdp = await connectPage(cdpPort)
try {
  await cdp.send('Page.enable')
  await cdp.send('Runtime.enable')
  await cdp.send('Log.enable')
  await cdp.send('Network.enable')
  await cdp.send('Emulation.setDeviceMetricsOverride', {
    width: 1600, height: 1000, deviceScaleFactor: 1, mobile: false, screenWidth: 1600, screenHeight: 1000,
  })

  // ---- 1. 打开页面，等舞台 ready ----
  const before = await snap(cdp)
  await cdp.send('Page.navigate', { url })
  const stageReady = await waitFor(cdp, "(() => { const s = document.querySelector('[data-testid=live2d-fatfish-stage]'); return !!s && s.dataset.status === 'ready' })()", { timeoutMs: 90000, label: 'stage data-status=ready' })
    .then(() => true).catch(() => false)
  await sleep(1200)
  const afterLoad = await snap(cdp)
  const debugSnapshot = await evaluate(cdp, "(() => { try { const d = window.__FATFISH_DEBUG__; if (!d) return { available: false }; const r = d.renderer && d.renderer(); return { available: true, params: r && r.params ? Object.keys(r.params).length : null, motionV3: !!(r && r.motionV3), interaction: (d.interaction && d.interaction()) || null }; } catch (e) { return { error: String(e) }; } })()")
  const modelInfo = await evaluate(cdp, "fetch('/api/live2d-fatfish?op=info', { credentials: 'same-origin' }).then(r => r.json()).catch(e => ({ error: String(e) }))")
  const step1 = record('load-stage', {
    action: 'Page.navigate(token url)',
    before, after: afterLoad, stageReady, debugSnapshot, modelInfo,
    shot: await shot(cdp, '01-stage-ready.png'),
  })
  run.checks.stageReady = stageReady
  run.checks.stageCanvas = !!(afterLoad.stage && afterLoad.stage.canvas && afterLoad.stage.canvas.w > 0)
  run.checks.modelRoute = !!(modelInfo && modelInfo.model3 && modelInfo.core)
  process.stdout.write('[verify] stage ready=' + stageReady + ' canvas=' + JSON.stringify(afterLoad.stage && afterLoad.stage.canvas) + '\n')

  // ---- 2. 点「陪伴通话」 ----
  const callClick = await clickSelector(cdp, 'button[aria-label="陪伴通话"]', { settleMs: 900 })
  const callOpened = await waitFor(cdp, "!!document.querySelector('[data-testid=live2d-call-page]')", { timeoutMs: 15000, label: 'call page' })
    .then(() => true).catch(() => false)
  await sleep(1200)
  const afterCall = await snap(cdp)
  record('click-call-panel', {
    action: 'click button[aria-label="陪伴通话"]',
    click: callClick, after: afterCall, pageOpened: callOpened,
    shot: await shot(cdp, '02-call-page.png'),
  })
  run.checks.callPage = callOpened

  // ---- 3. 可选：绑一条已有会话 → 自动开呼 → 挂断 ----
  let callFlow = { attempted: false, reason: 'disabled (pass --bind-session to enable)' }
  if (bindSession) {
    callFlow = await evaluate(cdp, "(async () => {"
      + "const origin = location.origin;"
      + "const headers = { 'content-type': 'application/json' };"
      + "const cand = await fetch(origin + '/api/live2d-fatfish?op=session-candidates&limit=5', { credentials: 'same-origin' }).then(r => r.json()).catch(e => ({ error: String(e) }));"
      + "const list = (cand && cand.sessions) || [];"
      + "if (!list.length) return { attempted: true, bound: false, reason: 'no-session-candidates', cand };"
      + "const pick = list[0];"
      + "const bind = await fetch(origin + '/api/live2d-fatfish?op=session-bind', { method: 'POST', credentials: 'same-origin', headers, body: JSON.stringify({ sessionId: pick.id, title: pick.title || null }) }).then(r => r.json()).catch(e => ({ error: String(e) }));"
      + "return { attempted: true, bound: !!(bind && bind.ok), pick: { id: pick.id, title: pick.title || null }, bind };"
      + "})()").catch(error => ({ attempted: true, bound: false, reason: String(error && error.message || error) }))
    const live = await waitFor(cdp, "(() => { const p = document.querySelector('[data-testid=live2d-call-page]'); return !!p && p.getAttribute('data-fatfish-call-phase') === 'live' })()", { timeoutMs: 20000, label: 'call live' })
      .then(() => true).catch(() => false)
    if (live) {
      const afterLive = await snap(cdp)
      record('call-live', { action: 'session-bind + auto dial', callFlow, after: afterLive, shot: await shot(cdp, '03-call-live.png') })
      const hangup = await clickSelector(cdp, '[data-testid=live2d-call-hangup]', { settleMs: 1200 })
      const ended = await waitFor(cdp, "(() => { const p = document.querySelector('[data-testid=live2d-call-page]'); return !!p && ['ended', 'timeout'].includes(p.getAttribute('data-fatfish-call-phase')) })()", { timeoutMs: 15000, label: 'call ended' })
        .then(() => true).catch(() => false)
      const afterEnd = await snap(cdp)
      record('call-hangup', { action: 'click [data-testid=live2d-call-hangup]', click: hangup, after: afterEnd, ended, shot: await shot(cdp, '04-call-ended.png') })
      run.checks.callLive = true
      run.checks.callEnded = ended
    } else {
      record('call-live', { action: 'session-bind + auto dial', callFlow, live: false })
      run.checks.callLive = false
      run.notes.push('绑会话后没有进入 live（可能是会话接口在独立 profile 里不可用）；通话页空态截图仍然有效。')
    }
  } else {
    record('call-live', { action: 'skipped', callFlow })
    run.notes.push('未传 --bind-session：通话页停在空态（独立 profile 未绑定会话），这是预期行为。')
  }

  // ---- 4. 点「陪伴设置」 ----
  const settingsClick = await clickSelector(cdp, 'button[aria-label="陪伴设置"]', { settleMs: 900 })
  const settingsOpened = await waitFor(cdp, "!!document.querySelector('[data-testid=live2d-call-settings]')", { timeoutMs: 15000, label: 'settings page' })
    .then(() => true).catch(() => false)
  await sleep(1200)
  const afterSettings = await snap(cdp)
  record('click-settings-panel', {
    action: 'click button[aria-label="陪伴设置"]',
    click: settingsClick, after: afterSettings, pageOpened: settingsOpened,
    shot: await shot(cdp, '05-settings.png'),
  })
  run.checks.settingsPage = settingsOpened
  run.checks.settingsSections = !!(afterSettings.settings && afterSettings.settings.sections && afterSettings.settings.sections.length >= 5)

  // ---- 5. 改「说话间隔」并回读 ----
  let apply = { ok: false }
  if (settingsOpened) {
    const gapClick = await clickSelector(cdp, '[data-testid=live2d-speech-gap-30]', { settleMs: 1500 })
    const readback = await evaluate(cdp, "fetch('/api/live2d-fatfish?op=companion-settings', { credentials: 'same-origin' }).then(r => r.json()).catch(e => ({ error: String(e) }))")
    const afterApply = await snap(cdp)
    // 宿主回读形状：{ ok, settings:{minGapSec}, effective:{minGapSec}, gate:{...} }。
    // 写进磁盘的是 settings.minGapSec；effective 再证明运行时已生效。
    const appliedGap = readback && (
      (readback.settings && readback.settings.minGapSec) ||
      (readback.effective && readback.effective.minGapSec) ||
      readback.minGapSec
    )
    apply = { ok: appliedGap === 30, appliedGap: appliedGap === undefined ? null : appliedGap, gapClick, readback, after: afterApply }
    record('settings-apply-gap', {
      action: 'click [data-testid=live2d-speech-gap-30] + GET op=companion-settings',
      click: gapClick, readback, after: afterApply,
      shot: await shot(cdp, '06-settings-applied.png'),
    })
  } else {
    record('settings-apply-gap', { action: 'skipped (settings page did not open)' })
  }
  run.checks.settingsApplied = !!apply.ok

  run.console = consoleProblems(cdp)
  // 已知无害噪声：desktop.enabled=false 时 /desktop/live2d/* 必然 404（Web 舞台不用桌面路由）。
  const benign = /\/desktop\/live2d\//i
  // 只有“错误”才算阻断；warning（如 Live2D 库的 autoInteract 弃用提示）单独记。
  const isError = entry => entry.kind === 'pageerror' || entry.kind === 'log.error' || entry.kind === 'console.error'
  const fatal = run.console.filter(entry => isError(entry) && !benign.test(entry.url || '') && !benign.test(entry.text || ''))
  run.checks.consoleClean = fatal.length === 0
  run.checks.consoleBenign = run.console.length - fatal.length
  run.consoleFatal = fatal
  run.endedAt = new Date().toISOString()
  const required = ['stageReady', 'stageCanvas', 'callPage', 'settingsPage', 'settingsApplied']
  const failed = required.filter(key => run.checks[key] !== true)
  run.verdict = failed.length === 0 ? 'PASS' : 'FAIL'
  run.failedChecks = failed
} catch (error) {
  run.error = String(error && error.stack || error)
  run.verdict = 'ERROR'
} finally {
  try { cdp.close() } catch {}
  try { chromeInfo.child.kill() } catch {}
}

// ---- 落盘证据 ----
fs.writeFileSync(path.join(outDir, 'cdp-steps.json'), JSON.stringify(run, null, 2))
fs.writeFileSync(path.join(outDir, 'console.json'), JSON.stringify({ problems: run.console, fatal: run.consoleFatal || [] }, null, 2))

const md = []
md.push('# CDP 点击/截图证据 · ' + TOPIC)
md.push('')
md.push('- 时间：' + run.startedAt)
md.push('- profile：' + run.profile + '（端口 ' + run.port + '）')
md.push('- URL：' + run.url)
md.push('- Chrome：' + (run.chromeInfo ? run.chromeInfo.browser : 'n/a') + '（headless=' + run.headless + '，CDP ' + run.cdpPort + '）')
md.push('- 结论：**' + run.verdict + '**' + (run.failedChecks && run.failedChecks.length ? '（未过：' + run.failedChecks.join(', ') + '）' : ''))
md.push('')
md.push('| # | 步骤 | 动作 | 关键 DOM 状态 | 截图 |')
md.push('|---|---|---|---|---|')
for (const step of run.steps) {
  const after = step.after || {}
  const bits = []
  if (after.stage) bits.push('stage=' + after.stage.status + ' canvas=' + JSON.stringify(after.stage.canvas))
  if (after.call) bits.push('call.phase=' + after.call.phase + (after.call.empty ? ' empty' : '') + (after.call.bar ? ' bar' : '') + (after.call.hangup ? ' hangup' : ''))
  if (after.settings) bits.push('settings=' + after.settings.sections.join('/') + ' gap=' + after.settings.gapActive.join(','))
  md.push('| ' + step.index + ' | ' + step.name + ' | ' + String(step.action || '').replace(/\|/g, '\\|') + ' | ' + bits.join('<br>') + ' | ' + (step.shot ? '![' + step.shot + '](' + step.shot + ')' : '—') + ' |')
}
md.push('')
md.push('## 机械校验')
md.push('')
for (const [key, value] of Object.entries(run.checks)) md.push('- ' + key + ' = ' + JSON.stringify(value))
if (run.notes && run.notes.length) {
  md.push('')
  md.push('## 说明/限制')
  md.push('')
  for (const note of run.notes) md.push('- ' + note)
}
fs.writeFileSync(path.join(outDir, 'cdp-steps.md'), md.join('\n') + '\n')

console.log(JSON.stringify({
  ok: run.verdict === 'PASS',
  verdict: run.verdict,
  outDir,
  checks: run.checks,
  failedChecks: run.failedChecks || null,
  steps: run.steps.map(step => step.name),
  shots: run.steps.filter(step => step.shot).map(step => step.shot),
  error: run.error || null,
}, null, 2))
if (run.verdict !== 'PASS') process.exit(run.verdict === 'ERROR' ? 2 : 1)
