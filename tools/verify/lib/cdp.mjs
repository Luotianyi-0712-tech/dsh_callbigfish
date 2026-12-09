/**
 * 最小 CDP 客户端（零依赖，Node 22 自带 WebSocket + fetch）。
 *
 * 用途：给「真实界面验收」脚本驱动系统 Chrome —— 起独立 --user-data-dir +
 * --remote-debugging-port，导航、真鼠标点击、读 DOM、截图、收 console。
 *
 * 来源：沿用本机已验证可用的 E:\root\dsh\lab 系脚本 / C:\dsh\workspace\live2d-perf2\cdp.mjs
 * 的写法（Page/Runtime/Input 三组命令 + pending map），不引入 puppeteer。
 */
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'

export const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

/** 起一个独立 Chrome 实例，等 /json/version 可用。 */
export async function launchChrome({
  chrome = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  port = 9411,
  userDataDir,
  headless = true,
  width = 1600,
  height = 1000,
  extraArgs = [],
} = {}) {
  if (!fs.existsSync(chrome)) throw new Error(`chrome not found: ${chrome}`)
  fs.mkdirSync(userDataDir, { recursive: true })
  const args = [
    ...(headless ? ['--headless=new'] : []),
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${userDataDir}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--no-sandbox',
    '--disable-background-timer-throttling',
    '--disable-backgrounding-occluded-windows',
    '--disable-renderer-backgrounding',
    // Live2D 需要 WebGL：无 GPU 的验收机上走 SwiftShader 软件光栅。
    '--enable-unsafe-swiftshader',
    '--ignore-gpu-blocklist',
    `--window-size=${width},${height}`,
    'about:blank',
    ...extraArgs,
  ]
  const child = spawn(chrome, args, { stdio: 'ignore', windowsHide: true })
  let stderr = ''
  child.on('error', error => { stderr += String(error) })
  const deadline = Date.now() + 45000
  let version = null
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/json/version`)
      if (response.ok) { version = await response.json(); break }
    } catch { /* not up yet */ }
    await sleep(300)
  }
  if (!version) {
    try { child.kill() } catch {}
    throw new Error(`chrome devtools endpoint did not come up on ${port}; ${stderr.slice(0, 400)}`)
  }
  return { child, port, version }
}

/** 连到第一个 page target（about:blank）。 */
export async function connectPage(port) {
  const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()
  const page = targets.find(target => target.type === 'page' && target.webSocketDebuggerUrl)
  if (!page) throw new Error('no page target')
  const ws = new WebSocket(page.webSocketDebuggerUrl)
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve, { once: true })
    ws.addEventListener('error', () => reject(new Error('ws connect failed')), { once: true })
  })
  let seq = 0
  const pending = new Map()
  const events = []
  ws.addEventListener('message', event => {
    let message
    try { message = JSON.parse(event.data) } catch { return }
    if (message.id && pending.has(message.id)) {
      const { resolve, reject } = pending.get(message.id)
      pending.delete(message.id)
      if (message.error) reject(new Error(`CDP ${message.error.code}: ${message.error.message}`))
      else resolve(message.result)
      return
    }
    if (message.method) events.push(message)
  })
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++seq
    pending.set(id, { resolve, reject })
    ws.send(JSON.stringify({ id, method, params }))
  })
  return {
    ws,
    events,
    send,
    onEvent: fn => {
      ws.addEventListener('message', event => {
        try { fn(JSON.parse(event.data)) } catch {}
      })
    },
    close: () => { try { ws.close() } catch {} },
  }
}

/** 一次性 evaluate：返回 JS 值（结构化 JSON）。带超时，避免页面卡死拖垮验收。 */
export async function evaluate(cdp, expression, { timeoutMs = 30000, awaitPromise = true } = {}) {
  const result = await Promise.race([
    cdp.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise, userGesture: true }),
    sleep(timeoutMs).then(() => { throw new Error('evaluate timeout') }),
  ])
  if (result.exceptionDetails) {
    const text = result.exceptionDetails.exception?.description || result.exceptionDetails.text || ''
    throw new Error(`evaluate threw: ${String(text).slice(0, 400)}`)
  }
  return result.result ? result.result.value : null
}

/** 轮询直到表达式返回真值。 */
export async function waitFor(cdp, expression, { timeoutMs = 30000, pollMs = 400, label = expression } = {}) {
  const deadline = Date.now() + timeoutMs
  let last = null
  while (Date.now() < deadline) {
    try {
      const value = await evaluate(cdp, expression, { timeoutMs: 15000 })
      if (value) return value
      last = value
    } catch (error) { last = String(error?.message || error) }
    await sleep(pollMs)
  }
  throw new Error(`waitFor timeout: ${label} (last=${JSON.stringify(last)})`)
}

/** 元素中心点（视口坐标）。找不到/零尺寸返回 null。 */
export async function elementCenter(cdp, selector) {
  return evaluate(cdp, `(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) return null;
    const r = el.getBoundingClientRect();
    if (!r.width || !r.height) return { x: 0, y: 0, w: 0, h: 0, zero: true };
    return { x: r.x + r.width / 2, y: r.y + r.height / 2, w: Math.round(r.width), h: Math.round(r.height), text: (el.innerText || '').replace(/\\s+/g, ' ').trim().slice(0, 60) };
  })()`)
}

/** 真鼠标点击（Input.dispatchMouseEvent 三连）。截图证据要的是“人点了”而不是 JS click。 */
export async function clickSelector(cdp, selector, { settleMs = 600 } = {}) {
  const box = await elementCenter(cdp, selector)
  if (!box || box.zero) return { ok: false, selector, reason: box ? 'zero-size' : 'not-found' }
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: box.x, y: box.y, buttons: 0 })
  await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: box.x, y: box.y, button: 'left', buttons: 1, clickCount: 1 })
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: box.x, y: box.y, button: 'left', buttons: 0, clickCount: 1 })
  if (settleMs) await sleep(settleMs)
  return { ok: true, selector, box }
}

/** 截图到文件（PNG）。headless=new 下 captureBeyondViewport=false 即整页可视区。 */
export async function screenshot(cdp, file) {
  const { data } = await cdp.send('Page.captureScreenshot', { format: 'png', fromSurface: true, captureBeyondViewport: false })
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, Buffer.from(data, 'base64'))
  return file
}

/** 把本页 console/pageerror/网络失败抽出来（只留 error/warning，截断）。 */
export function consoleProblems(cdp, limit = 40) {
  const out = []
  for (const event of cdp.events) {
    if (event.method === 'Runtime.exceptionThrown') {
      const details = event.params.exceptionDetails || {}
      out.push({ kind: 'pageerror', text: String(details.exception?.description || details.text || '').slice(0, 300), url: details.url || '' })
    } else if (event.method === 'Runtime.consoleAPICalled' && ['error', 'warning'].includes(event.params.type)) {
      const text = (event.params.args || []).map(arg => String(arg.value ?? arg.description ?? '')).join(' ').slice(0, 300)
      out.push({ kind: `console.${event.params.type}`, text })
    } else if (event.method === 'Log.entryAdded') {
      const entry = event.params.entry || {}
      if (entry.level === 'error' || entry.level === 'warning') {
        out.push({ kind: `log.${entry.level}`, text: String(entry.text || '').slice(0, 300), url: entry.url || '' })
      }
    }
  }
  return out.slice(-limit)
}
