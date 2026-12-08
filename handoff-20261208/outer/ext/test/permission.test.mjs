/**
 * 大肥鱼陪看桥 · background 授权闸门测试。
 *
 * 背景：跨主机/端口要先有 optional origin 的运行时授权；未授权时 Chrome 只会在
 * fetch 层抛一个笼统的 TypeError，旧版把它显示成「网络不可达」，用户被误导。
 * 这里在最小 chrome 桩下跑真实 background.js，钉死：
 *   - 未授权 → 不发 fetch，lastError 是「未授权：…」，popup 会提示点保存；
 *   - popup 授权成功后发 fatfish:permission-changed → 清退避并立即上报；
 *   - chrome.permissions 不可用（老版本/桩）→ 退化为直接 fetch；
 *   - https 的 TypeError → 「https 证书可能不受信任」；http 仍报「网络不可达」；
 *   - 本机便利清单 origin 不查授权（manifest.host_permissions 已覆盖）。
 */
import assert from 'node:assert/strict'
import test from 'node:test'

import { UNAUTHORIZED_HINT } from '../lib.js'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function installChromeStub(initial) {
  const store = { ...initial }
  const messageListeners = []
  const changeListeners = []
  const permissionCalls = []
  const state = { granted: false }
  globalThis.chrome = {
    runtime: {
      id: 'test-extension-id',
      onMessage: { addListener: (fn) => messageListeners.push(fn) },
    },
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
      onChanged: { addListener: (fn) => changeListeners.push(fn) },
    },
    permissions: {
      async contains({ origins }) {
        permissionCalls.push(origins)
        return state.granted
      },
    },
  }
  return { store, messageListeners, changeListeners, permissionCalls, state }
}

test('background 授权闸门：未授权不发请求，授权后立即补发，权限 API 缺失时退化', async () => {
  const stub = installChromeStub({
    endpoint: 'https://dsh.example.com:8443',
    token: 'T'.repeat(24),
    tokenSource: 'manual',
    enabled: true,
  })
  const calls = []
  let fetchMode = 'ok'
  globalThis.fetch = async (url, options) => {
    calls.push({ url, options })
    if (fetchMode === 'typeerror') throw new TypeError('Failed to fetch')
    return { ok: true, status: 204 }
  }

  try {
    await import('../background.js')
    const listener = stub.messageListeners[0]
    assert.ok(listener, 'background 应注册 onMessage')

    const ask = (message, sender = {}) => new Promise((resolve) => {
      assert.equal(listener(message, sender, resolve), true, '异步消息应返回 true')
    })
    const report = (tabId) => listener(
      {
        type: 'fatfish:report',
        url: 'https://example.com/watch?v=1',
        title: '页面标题',
        video: { currentTime: 1.5, duration: 10, paused: false, muted: false, playbackRate: 1 },
        fullscreen: false,
      },
      { tab: { id: tabId, url: 'https://example.com/watch?v=1', title: '标签页标题' } },
      () => {},
    )

    // 等 init 读完 storage（status 查询会等 ready）。
    const initial = await ask({ type: 'fatfish:status' })
    assert.equal(initial.settings.endpoint, 'https://dsh.example.com:8443')
    assert.equal(initial.endpointCheck.optional, true)

    // 1) 未授权：不 fetch，原因必须是「未授权」而不是「网络不可达」。
    stub.state.granted = false
    report(1)
    await sleep(40)
    assert.equal(calls.length, 0, '未授权时不得发请求')
    assert.deepEqual(stub.permissionCalls.at(-1), ['https://dsh.example.com:8443/*'], '用 origin + /* 查授权')
    let status = await ask({ type: 'fatfish:status' })
    assert.equal(status.status.lastError, UNAUTHORIZED_HINT)
    assert.match(status.status.lastError, /未授权/)
    assert.doesNotMatch(status.status.lastError, /网络不可达/)
    assert.equal(status.status.failures, 1)
    assert.ok(status.status.nextAttemptAt > 0, '未授权也计入退避，避免每秒刷屏')

    // 2) popup 授权成功 → permission-changed 清退避 → 立即补发。
    stub.state.granted = true
    listener({ type: 'fatfish:permission-changed' }, {}, () => {})
    await sleep(20)
    report(2)
    await sleep(40)
    assert.equal(calls.length, 1, '授权后应立即上报')
    assert.equal(calls[0].url, 'https://dsh.example.com:8443/desktop/live2d/video')
    assert.equal(calls[0].options.headers['X-FatFish-Ext'], 'T'.repeat(24))
    status = await ask({ type: 'fatfish:status' })
    assert.equal(status.status.failures, 0, '成功后退避清零')

    // 3) chrome.permissions 不可用 → 退化为直接 fetch（老版本/桩）。
    delete globalThis.chrome.permissions
    report(3)
    await sleep(40)
    assert.equal(calls.length, 2, '没有 permissions API 时不得挡住上报')

    // 4) https + TypeError → 证书提示，不是「网络不可达」。
    fetchMode = 'typeerror'
    report(4)
    await sleep(40)
    assert.equal(calls.length, 3)
    status = await ask({ type: 'fatfish:status' })
    assert.equal(status.status.lastError, 'https 证书可能不受信任')

    // 5) http + TypeError → 仍报「网络不可达」。
    stub.store.endpoint = 'http://dsh.example.com:8080'
    stub.changeListeners[0]({ endpoint: { oldValue: 'https://dsh.example.com:8443', newValue: stub.store.endpoint } }, 'local')
    await sleep(20)
    report(5)
    await sleep(40)
    assert.equal(calls.length, 4)
    status = await ask({ type: 'fatfish:status' })
    assert.equal(status.status.lastError, '网络不可达')

    // 6) 本机便利清单 origin（host_permissions 已覆盖）不查运行时授权。
    stub.store.endpoint = 'http://127.0.0.1:8080'
    stub.changeListeners[0]({ endpoint: { oldValue: 'http://dsh.example.com:8080', newValue: stub.store.endpoint } }, 'local')
    await sleep(20)
    const permissionCallsBefore = stub.permissionCalls.length
    fetchMode = 'ok'
    report(6)
    await sleep(40)
    assert.equal(calls.length, 5, '本机默认地址照常上报')
    assert.equal(stub.permissionCalls.length, permissionCallsBefore, '默认回环地址不应再查授权')
  } finally {
    delete globalThis.chrome
    delete globalThis.fetch
  }
})
