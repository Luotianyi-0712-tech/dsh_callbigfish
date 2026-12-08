/**
 * 真机渲染自检（本机 8080 上真正在跑的那一份）：
 *   1. 用绑定 token 换 `fatfish_desktop` cookie；
 *   2. 打开 `/desktop/live2d/stage`（桌面舞台页，和桌宠同一个页面）；
 *   3. 正常态截图；再模拟「接通」时的 data-fatfish-call="connecting"（应整层隐藏）；
 *   4. 给舞台挂 `fatfish-call-fx`，把动画冻结在若干毫秒处截图（乱码 → 成体）。
 *
 * 用法: node tools/preview/stage-check.mjs --token <bind> [--out <dir>] [--url http://127.0.0.1:8080]
 */
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'

const argv = process.argv.slice(2)
const arg = (name, fallback) => {
  const i = argv.indexOf(name)
  return i >= 0 ? argv[i + 1] : fallback
}
const TOKEN = arg('--token', process.env.FATFISH_BIND_TOKEN || '')
const BASE = arg('--url', 'http://127.0.0.1:8080')
const OUT = path.resolve(arg('--out', 'stage-check'))
const PORT = Number(arg('--debug-port', '9223'))
const CHROME = process.env.CHROME_PATH || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'
const COOKIE = createHash('sha256').update(`fatfish-desktop-v1\0${TOKEN}`).digest('base64url')

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

async function cdp(wsUrl) {
  const ws = new WebSocket(wsUrl)
  let id = 0
  const pending = new Map()
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve, { once: true })
    ws.addEventListener('error', reject, { once: true })
  })
  ws.addEventListener('message', event => {
    const msg = JSON.parse(event.data)
    if (msg.id && pending.has(msg.id)) {
      const entry = pending.get(msg.id)
      pending.delete(msg.id)
      if (msg.error) entry.reject(new Error(JSON.stringify(msg.error)))
      else entry.resolve(msg.result)
    }
  })
  const send = (method, params = {}, sessionId = undefined) => new Promise((resolve, reject) => {
    id += 1
    pending.set(id, { resolve, reject })
    ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }))
  })
  return { send, close: () => ws.close() }
}

const chrome = spawn(CHROME, [
  '--headless=new',
  `--remote-debugging-port=${PORT}`,
  '--remote-allow-origins=*',
  `--user-data-dir=${path.join(OUT, '.chrome-profile')}`,
  '--window-size=760,960',
  '--hide-scrollbars',
  '--enable-unsafe-swiftshader',
  '--use-angle=swiftshader',
  '--mute-audio',
  'about:blank',
], { stdio: 'ignore' })

try {
  await fs.mkdir(OUT, { recursive: true })
  let version = null
  for (let i = 0; i < 50 && !version; i += 1) {
    await sleep(200)
    try {
      version = await (await fetch(`http://127.0.0.1:${PORT}/json/version`)).json()
    } catch { /* still booting */ }
  }
  if (!version) throw new Error('chrome devtools not reachable')
  const { send, close } = await cdp(version.webSocketDebuggerUrl)

  const shot = async (session, name) => {
    const { data } = await send('Page.captureScreenshot', { format: 'png' }, session)
    const file = path.join(OUT, name)
    await fs.writeFile(file, Buffer.from(data, 'base64'))
    console.log('shot', file)
  }

  const { targetId } = await send('Target.createTarget', { url: 'about:blank' })
  const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true })
  await send('Page.enable', {}, sessionId)
  await send('Runtime.enable', {}, sessionId)
  await send('Network.enable', {}, sessionId)
  await send('Network.setCookie', {
    name: 'fatfish_desktop',
    value: COOKIE,
    url: BASE,
    path: '/',
    httpOnly: true,
  }, sessionId)

  await send('Page.navigate', { url: `${BASE}/desktop/live2d/stage` }, sessionId)
  let ready = null
  for (let i = 0; i < 40; i += 1) {
    await sleep(500)
    const state = await send('Runtime.evaluate', {
      expression: `document.documentElement.dataset.fatfishDesktop || (document.getElementById('live2d-fatfish-stage') ? 'stage' : 'none')`,
      returnByValue: true,
    }, sessionId)
    ready = state.result.value
    if (ready === 'ready') break
  }
  // 普通浏览器里没有 Tauri IPC：把错误卡与提示条藏掉，只留舞台。
  await send('Runtime.evaluate', {
    expression: `(() => {
      for (const id of ['fatfish-error', 'fatfish-toast', 'fatfish-offline-pill']) {
        const node = document.getElementById(id)
        if (node) node.style.display = 'none'
      }
      return true
    })()`,
  }, sessionId)
  await sleep(1200)
  await shot(sessionId, '01-stage-normal.png')

  const info = await send('Runtime.evaluate', {
    expression: `JSON.stringify({
      desktop: document.documentElement.dataset.fatfishDesktop || null,
      call: document.documentElement.dataset.fatfishCall || null,
      hasStage: Boolean(document.getElementById('live2d-fatfish-stage')),
      canvas: Boolean(document.querySelector('#live2d-fatfish-stage canvas')),
      bus: document.documentElement.dataset.fatfishBus || null,
    })`,
    returnByValue: true,
  }, sessionId)
  console.log('page', info.result.value)

  await send('Runtime.evaluate', {
    expression: `document.documentElement.dataset.fatfishCall = 'connecting'`,
  }, sessionId)
  await sleep(400)
  await shot(sessionId, '02-connecting-hidden.png')

  const freeze = async (ms, name) => {
    await send('Runtime.evaluate', {
      expression: `(() => {
        const stage = document.getElementById('live2d-fatfish-stage')
        document.documentElement.dataset.fatfishCall = 'active'
        stage.classList.remove('fatfish-call-fx')
        void stage.offsetWidth
        stage.classList.add('fatfish-call-fx')
        stage.style.animationDelay = '-${ms}ms'
        stage.style.animationPlayState = 'paused'
        stage.style.animationFillMode = 'both'
        return { cls: stage.className }
      })()`,
      returnByValue: true,
    }, sessionId)
    await sleep(300)
    await shot(sessionId, name)
  }

  await freeze(120, '03-fx-glitch-120ms.png')
  await freeze(320, '04-fx-glitch-320ms.png')
  await freeze(560, '05-fx-glitch-560ms.png')
  await freeze(900, '06-fx-reveal-900ms.png')
  await freeze(1099, '07-fx-end-1099ms.png')

  await send('Runtime.evaluate', {
    expression: `(() => {
      const stage = document.getElementById('live2d-fatfish-stage')
      stage.classList.remove('fatfish-call-fx')
      stage.style.animationDelay = ''
      stage.style.animationPlayState = ''
      stage.style.animationFillMode = ''
      document.documentElement.dataset.fatfishCall = 'active'
    })()`,
  }, sessionId)
  await sleep(500)
  await shot(sessionId, '08-stage-after-call.png')
  close()
} finally {
  chrome.kill()
}
