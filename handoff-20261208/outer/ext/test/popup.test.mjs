/**
 * 大肥鱼陪看桥 · popup.js 接线测试（最小 DOM + chrome 桩，跑真实 ES module）。
 *
 * 0.1.0 的 popup.js 曾在非 async 箭头里 await，整个模块解析失败——测试全绿但弹窗是死的。
 * 这里真的 import 它，按用户路径走一遍：
 *   - 加载：回填当前 origin（不再拆 host/port）；
 *   - 粘贴整条 DSH 链接（含 ?token=、path、hash）→ 只存 origin，Web token 不落盘；
 *   - 保存后提示「已识别地址；token 将自动获取」；
 *   - 手动 token 优先、可清除后改回自动获取；
 *   - 后台 1.5s 不回 → 显示「未连接」，不停在「读取中」。
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

import { isEndpointAllowed, normalizeSettings } from '../lib.js'

const popupHtml = readFileSync(new URL('../popup.html', import.meta.url), 'utf8')

const realSetTimeout = setTimeout
const sleep = (ms) => new Promise((resolve) => realSetTimeout(resolve, ms))

function makeElement(id) {
  const listeners = new Map()
  return {
    id,
    value: '',
    placeholder: '',
    textContent: '',
    className: '',
    checked: false,
    listeners,
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, [])
      listeners.get(type).push(fn)
    },
    dispatch(type, event = {}) {
      for (const fn of listeners.get(type) || []) fn(event)
    },
  }
}

test('popup 接线：整条链接只存 origin、不吞 Web token、1.5s 超时显示未连接', async () => {
  const elements = new Map()
  globalThis.document = {
    getElementById(id) {
      if (!elements.has(id)) elements.set(id, makeElement(id))
      return elements.get(id)
    },
  }
  const el = (id) => globalThis.document.getElementById(id)

  const store = {
    endpoint: 'http://127.0.0.1:8080',
    token: '',
    tokenSource: 'auto',
    enabled: true,
  }
  const calls = { messages: [], permissionRequests: [] }
  let statusMode = 'live'
  let timerFn = null

  const liveReply = () => {
    const settings = normalizeSettings(store)
    return {
      type: 'fatfish:status',
      settings: {
        endpoint: settings.endpoint,
        tokenSet: Boolean(settings.token),
        tokenSource: settings.tokenSource,
        enabled: settings.enabled,
      },
      endpointCheck: isEndpointAllowed(settings.endpoint),
      status: { lastOkAt: 0, lastFailAt: 0, lastError: '', failures: 0, nextAttemptAt: 0 },
    }
  }

  globalThis.chrome = {
    storage: {
      local: {
        async get(keys) {
          const wanted = Array.isArray(keys) ? keys : typeof keys === 'string' ? [keys] : Object.keys(keys || {})
          const out = {}
          for (const key of wanted) if (Object.hasOwn(store, key)) out[key] = store[key]
          return out
        },
        async set(values) {
          Object.assign(store, values)
        },
      },
    },
    runtime: {
      sendMessage(message) {
        calls.messages.push(message)
        if (statusMode === 'hang') return new Promise(() => {})
        if (message && message.type === 'fatfish:status') return Promise.resolve(liveReply())
        return Promise.resolve(undefined)
      },
    },
    permissions: {
      async contains() {
        return true
      },
      async request({ origins }) {
        calls.permissionRequests.push(origins)
        return true
      },
    },
  }

  const originalSetInterval = globalThis.setInterval
  const originalSetTimeout = globalThis.setTimeout
  globalThis.setInterval = (fn) => {
    timerFn = fn
    return 1
  }
  // 让 popup 内部 1.5s/1.8s 计时器不把测试进程吊住（仍会在事件循环存活时触发）。
  globalThis.setTimeout = (fn, ms) => {
    const handle = originalSetTimeout(fn, ms)
    if (handle && typeof handle.unref === 'function') handle.unref()
    return handle
  }

  try {
    const popupUrl = new URL('../popup.js', import.meta.url).href
    await import(popupUrl)
    assert.equal(elements.has('port'), false, '0.1.1 不应再读取端口输入框')

    // 加载完成：接口地址回填当前 origin，状态显示「等待 token」
    for (let i = 0; i < 100 && el('endpoint').value === ''; i += 1) await sleep(10)
    assert.equal(el('endpoint').value, 'http://127.0.0.1:8080')
    for (let i = 0; i < 100 && el('badge').textContent === '读取中'; i += 1) await sleep(10)
    assert.equal(el('badge').textContent, '等待 token')
    assert.equal(el('detail').textContent, '等待从 DSH 页面自动获取（请打开 DSH 页面）')
    assert.match(el('tokenHint').textContent, /留空：打开 DSH 页面后自动获取 token/)

    // 用户粘贴整条 DSH 链接：输入时先给出解析预览
    el('endpoint').value = 'https://dsh.example.com:8443/win?token=WEB_LOGIN_TOKEN#/chat'
    el('endpoint').dispatch('input', {})
    assert.match(el('endpointHint').textContent, /将保存为 https:\/\/dsh\.example\.com:8443/)
    assert.match(el('endpointHint').textContent, /Web 登录 token/)

    // 保存：只落盘 origin；Web 登录 token 绝不写进 storage.token
    el('form').dispatch('submit', { preventDefault() {} })
    for (let i = 0; i < 100 && store.endpoint !== 'https://dsh.example.com:8443'; i += 1) await sleep(10)
    assert.equal(store.endpoint, 'https://dsh.example.com:8443')
    assert.equal(store.token, '', '链接里的 ?token= 不得成为扩展 token')
    assert.equal(store.tokenSource, 'auto')
    assert.doesNotMatch(JSON.stringify(store), /WEB_LOGIN_TOKEN/)
    for (let i = 0; i < 100 && calls.permissionRequests.length === 0; i += 1) await sleep(10)
    assert.equal(calls.permissionRequests.length, 1, '非默认 origin 应申请授权')
    assert.deepEqual(calls.permissionRequests[0], ['https://dsh.example.com:8443/*'])

    for (let i = 0; i < 60 && !/已识别地址/.test(el('endpointHint').textContent); i += 1) await sleep(10)
    assert.match(el('endpointHint').textContent, /已识别地址；token 将自动获取/)
    assert.match(el('endpointHint').textContent, /Web 登录 token/)

    // 手动 token：填了就优先
    el('token').value = 'manual-token-1234567890'
    el('form').dispatch('submit', { preventDefault() {} })
    for (let i = 0; i < 100 && store.token !== 'manual-token-1234567890'; i += 1) await sleep(10)
    assert.equal(store.token, 'manual-token-1234567890')
    assert.equal(store.tokenSource, 'manual')
    for (let i = 0; i < 60 && !/手动 token/.test(el('tokenHint').textContent); i += 1) await sleep(10)
    assert.match(el('tokenHint').textContent, /手动 token 已保存（优先于自动获取）/)

    // 后台自动拿到 token：下一次刷新应显示「已自动获取 token」
    store.token = 'A'.repeat(43)
    store.tokenSource = 'auto'
    assert.ok(timerFn, 'popup 应注册 1s 刷新计时器')
    timerFn()
    await sleep(80)
    assert.equal(el('tokenHint').textContent, '已自动获取 token')
    assert.match(el('detail').textContent, /已自动获取 token/)

    // 清除 token → 改回自动获取
    el('clearToken').dispatch('click', {})
    for (let i = 0; i < 100 && store.token !== ''; i += 1) await sleep(10)
    assert.equal(store.token, '')
    assert.equal(store.tokenSource, 'auto')
    await sleep(120)

    // 后台 1.5s 不回：必须落到「未连接」，而不是永远「读取中」
    statusMode = 'hang'
    const startedAt = Date.now()
    timerFn()
    await sleep(1750)
    assert.ok(Date.now() - startedAt >= 1400, '应等满 1.5s 超时')
    assert.equal(el('badge').textContent, '未连接')
    assert.match(el('detail').textContent, /1\.5 秒/)
  } finally {
    globalThis.setInterval = originalSetInterval
    globalThis.setTimeout = originalSetTimeout
  }
})

/* ------------------------------------------------------------------ */
/* 头部品牌：系统 🐳 emoji（0.1.3 起不再自绘 SVG） */

test('popup 头部：品牌是系统 🐳 emoji，不再有内联 SVG 鲸鱼', () => {
  assert.match(popupHtml, /🐳/, '头部必须用 🐳 emoji')

  const brand = popupHtml.slice(popupHtml.indexOf('class="brand"'), popupHtml.indexOf('</header>'))
  assert.match(brand, /<span class="whale" aria-hidden="true">🐳<\/span>/, '品牌是 span.whale + 🐳')
  assert.match(brand, /<h1>大肥鱼陪看桥<\/h1>/, 'h1 不变')

  // 手绘的鲸鱼（SVG / 镂空 mask / 信号青 / 冻结几何）全部退场，别偷偷留一半
  assert.doesNotMatch(popupHtml, /<svg/i, 'popup 里不该再有 SVG')
  for (const relic of ['whaleEye', '#57D7F2', 'M35 16c11 0 20 7 20 16', 'M15 34c-3 4-7 6-11 6', 'currentColor']) {
    assert.ok(!popupHtml.includes(relic), `旧手绘残留：${relic}`)
  }

  // 字号 20px + 三平台字体栈：Windows Chrome → Segoe UI Emoji，macOS → Apple Color Emoji，Linux → Noto
  const rule = (popupHtml.match(/\.whale\s*\{[^}]*\}/) || [''])[0]
  assert.match(rule, /font-size:\s*20px/, 'emoji 字号 20px')
  assert.match(rule, /"Apple Color Emoji", "Segoe UI Emoji", "Noto Color Emoji"/, '字体栈要覆盖三平台')
  assert.match(rule, /line-height:\s*1/)
  assert.match(rule, /display:\s*block/)
  assert.doesNotMatch(rule, /color:\s*#e9f2ff/i, 'emoji 自带颜色，不该再上色')
  assert.doesNotMatch(popupHtml, /(?:src|href)\s*=\s*["']?https?:/i, '不引外部资源')
})
