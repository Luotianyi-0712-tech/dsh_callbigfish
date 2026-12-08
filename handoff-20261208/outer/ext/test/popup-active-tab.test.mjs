/**
 * 大肥鱼陪看桥 · popup「用当前 DSH 页面」与 IPv6 授权错误。
 *
 * popup.js 是单例模块，每个测试文件在独立进程里跑，所以这里可以放心再 import 一次。
 * 只做 DOM/chrome 桩，不启动浏览器：
 *   - 点「用当前 DSH 页面」读取活动标签页 URL，只把 origin 填进输入框；
 *   - 保存该 origin 会申请 `origin/*` 授权，成功后通知 background 清退避；
 *   - `http://[::1]:3082` 授权被 Chrome 拒绝时，提示「IPv6 地址暂不支持授权，请用 127.0.0.1」，
 *     而不是「地址格式无效」；
 *   - chrome.tabs 不可用时提示手动粘贴，不抛异常。
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

import { normalizeSettings } from '../lib.js'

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

test('popup：用当前 DSH 页面填 origin、IPv6 授权失败说人话、tabs 不可用有兜底', async () => {
  assert.match(popupHtml, /id="useActiveTab"/, 'popup 必须有「用当前 DSH 页面」按钮')
  assert.match(popupHtml, /origin 完全一致/, 'popup 必须提示 origin 一致才自动取 token')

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
  const calls = { messages: [], permissionRequests: [], tabQueries: 0 }
  let activeTabUrl = 'https://dsh.example.com:8443/win?token=WEB_LOGIN_TOKEN#/chat'
  let permissionRequestMode = 'grant'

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
      endpointCheck: { ok: true, optional: true, origin: settings.endpoint },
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
        if (permissionRequestMode === 'throw') throw new Error('denied-by-browser')
        return true
      },
    },
    tabs: {
      async query(queryInfo) {
        calls.tabQueries += 1
        assert.deepEqual(queryInfo, { active: true, currentWindow: true })
        return [{ url: activeTabUrl }]
      },
    },
  }

  const originalSetInterval = globalThis.setInterval
  const originalSetTimeout = globalThis.setTimeout
  globalThis.setInterval = () => 1 // popup 的 1s 状态刷新不需要真的跑
  globalThis.setTimeout = (fn, ms) => {
    const handle = originalSetTimeout(fn, ms)
    if (handle && typeof handle.unref === 'function') handle.unref()
    return handle
  }

  try {
    await import(new URL('../popup.js', import.meta.url).href)
    for (let i = 0; i < 100 && el('endpoint').value === ''; i += 1) await sleep(10)
    assert.equal(el('endpoint').value, 'http://127.0.0.1:8080')

    // 1) 按钮：读取当前活动标签页，只填 origin。
    el('useActiveTab').dispatch('click', {})
    for (let i = 0; i < 100 && el('endpoint').value !== 'https://dsh.example.com:8443'; i += 1) await sleep(10)
    assert.equal(el('endpoint').value, 'https://dsh.example.com:8443')
    assert.equal(calls.tabQueries, 1)
    assert.match(el('endpointHint').textContent, /已填入当前页面 https:\/\/dsh\.example\.com:8443/)
    assert.doesNotMatch(el('endpoint').value, /token|win/, '不得把 path/query 填进接口地址')

    // 2) 保存 → 申请 origin + /* 授权，并通知 background。
    el('form').dispatch('submit', { preventDefault() {} })
    for (let i = 0; i < 100 && store.endpoint !== 'https://dsh.example.com:8443'; i += 1) await sleep(10)
    assert.equal(store.endpoint, 'https://dsh.example.com:8443')
    for (let i = 0; i < 100 && calls.permissionRequests.length === 0; i += 1) await sleep(10)
    assert.deepEqual(calls.permissionRequests.at(-1), ['https://dsh.example.com:8443/*'])
    for (let i = 0; i < 100 && !calls.messages.some((m) => m && m.type === 'fatfish:permission-changed'); i += 1) {
      await sleep(10)
    }
    assert.ok(
      calls.messages.some((m) => m && m.type === 'fatfish:permission-changed'),
      '授权成功后应通知 background 清退避',
    )
    assert.doesNotMatch(JSON.stringify(store), /WEB_LOGIN_TOKEN/)

    // 3) IPv6：授权被浏览器拒绝 → 明确提示换 127.0.0.1，且地址仍已保存。
    permissionRequestMode = 'throw'
    el('endpoint').value = 'http://[::1]:3082'
    el('form').dispatch('submit', { preventDefault() {} })
    for (let i = 0; i < 100 && store.endpoint !== 'http://[::1]:3082'; i += 1) await sleep(10)
    assert.equal(store.endpoint, 'http://[::1]:3082', '授权失败不回滚已保存地址')
    for (let i = 0; i < 100 && !/IPv6 地址暂不支持授权/.test(el('endpointHint').textContent); i += 1) await sleep(10)
    assert.equal(el('endpointHint').textContent, 'IPv6 地址暂不支持授权，请用 127.0.0.1')
    assert.deepEqual(calls.permissionRequests.at(-1), ['http://[::1]:3082/*'])
    assert.doesNotMatch(el('endpointHint').textContent, /地址格式无效/)

    // 4) chrome.tabs 不可用：给手动粘贴提示，不抛异常。
    permissionRequestMode = 'grant'
    delete globalThis.chrome.tabs
    el('useActiveTab').dispatch('click', {})
    for (let i = 0; i < 100 && !/无法读取当前标签页地址/.test(el('endpointHint').textContent); i += 1) await sleep(10)
    assert.match(el('endpointHint').textContent, /请手动粘贴 DSH 链接/)
  } finally {
    globalThis.setInterval = originalSetInterval
    globalThis.setTimeout = originalSetTimeout
    delete globalThis.chrome
    delete globalThis.document
  }
})
