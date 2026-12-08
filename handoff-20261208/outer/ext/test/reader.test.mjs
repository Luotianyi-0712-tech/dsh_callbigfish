/**
 * 大肥鱼陪看桥 · reader.js 行为测试（DOM 桩，不需要浏览器）。
 *
 * 为什么要有这一层：Chrome 137+ 移除了 `--load-extension`，解压扩展只能人工加载，
 * 自动化跑不了真扩展。于是用最小 DOM 桩执行**真实的 reader.js**，验证：
 *   - 页面没有 video 时每一拍静默（零上报）；
 *   - 只取第一个**可见** video（0×0 / display:none 的跳过）；
 *   - fullscreen 取自 document.fullscreenElement；
 *   - 扩展被卸载（chrome.runtime.id 消失）后停止计时器；
 *   - 0.1.1：只有页面 origin == endpoint origin（DSH 页面）才同源
 *     GET /api/live2d-fatfish?op=ext-token，并把 token 交给 background；
 *     失败只重试一次（30s），成功后不再试。
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createContext, runInContext } from 'node:vm'
import test from 'node:test'

const readerSource = readFileSync(new URL('../reader.js', import.meta.url), 'utf8')
const EXT_TOKEN_PATH = '/api/live2d-fatfish?op=ext-token'
const GOOD_TOKEN = 'T'.repeat(43)

const flush = async (turns = 6) => {
  for (let i = 0; i < turns; i += 1) {
    await new Promise((resolve) => setImmediate(resolve))
  }
}

function makeVideo({
  width = 640,
  height = 360,
  connected = true,
  style = { display: 'block', visibility: 'visible', opacity: '1' },
  currentTime = 0,
  duration = 100,
  paused = false,
  muted = false,
  playbackRate = 1,
} = {}) {
  return {
    isConnected: connected,
    _style: style,
    currentTime,
    duration,
    paused,
    muted,
    playbackRate,
    getBoundingClientRect() {
      return { width, height }
    },
  }
}

/**
 * 在 vm 里执行 reader.js：setInterval / setTimeout 被捕获，测试手动驱动，
 * 避免真实等待；sendMessage 记录全部消息，并可按 type 回 endpoint。
 */
function loadReader({
  videos = [],
  fullscreenElement = null,
  title = '测试页',
  href = 'https://example.com/watch?v=1',
  endpointReply = undefined,
  fetchImpl = null,
} = {}) {
  const messages = []
  const intervals = new Map()
  const timeouts = new Map()
  const cleared = []
  let nextTimer = 1
  const replyFor = (message) => {
    if (!message || message.type !== 'fatfish:endpoint') return undefined
    return typeof endpointReply === 'function' ? endpointReply() : endpointReply
  }
  const runtime = {
    id: 'test-extension-id',
    sendMessage(message) {
      messages.push(message)
      return Promise.resolve(replyFor(message))
    },
  }
  const documents = {
    title,
    fullscreenElement,
    querySelectorAll(selector) {
      return selector === 'video' ? videos : []
    },
  }
  const context = createContext({
    chrome: { runtime },
    document: documents,
    location: { href, origin: new URL(href).origin },
    URL,
    fetch: fetchImpl || (() => Promise.reject(new Error('reader 不应在本页发起网络请求'))),
    getComputedStyle: (video) => video._style,
    setInterval: (fn) => {
      const id = nextTimer++
      intervals.set(id, fn)
      return id
    },
    clearInterval: (id) => {
      cleared.push(id)
      intervals.delete(id)
    },
    setTimeout: (fn, ms) => {
      const id = nextTimer++
      timeouts.set(id, { fn, ms })
      return id
    },
    clearTimeout: (id) => {
      timeouts.delete(id)
    },
  })
  runInContext(readerSource, context, { filename: 'reader.js' })
  return {
    messages,
    documents,
    runtime,
    cleared,
    timeouts,
    reports() {
      return messages.filter((message) => message && message.type === 'fatfish:report')
    },
    tokenMessages() {
      return messages.filter((message) => message && (message.kind === 'ext-token' || message.type === 'fatfish:ext-token'))
    },
    endpointQueries() {
      return messages.filter((message) => message && message.type === 'fatfish:endpoint')
    },
    tick() {
      const fn = intervals.values().next().value
      assert.ok(fn, 'reader.js 应注册 1Hz 计时器')
      fn()
    },
    /** 手动触发第 index 个 setTimeout（token 失败重试用）。 */
    runTimeout(index = 0) {
      const entries = [...timeouts.entries()]
      const entry = entries[index]
      if (!entry) return false
      timeouts.delete(entry[0])
      entry[1].fn()
      return true
    },
  }
}

test('没有 video：立即拍与后续拍都静默，且注册 1s 计时器', async () => {
  const reader = loadReader({ videos: [] })
  assert.equal(reader.reports().length, 0)
  reader.tick()
  reader.tick()
  assert.equal(reader.reports().length, 0)
  await flush()
  assert.equal(reader.reports().length, 0, 'token 流程不得产生上报')
})

test('只取第一个可见 video：0×0 与 display:none 的跳过', () => {
  const hiddenBySize = makeVideo({ width: 0, height: 0, currentTime: 999 })
  const hiddenByStyle = makeVideo({ currentTime: 888, style: { display: 'none', visibility: 'visible', opacity: '1' } })
  const visible = makeVideo({ currentTime: 42.5, duration: 1440, paused: true, muted: true, playbackRate: 1.25 })
  const reader = loadReader({ videos: [hiddenBySize, hiddenByStyle, visible] })
  reader.tick()
  const last = reader.reports().at(-1)
  assert.ok(last, '应发出一条上报')
  assert.equal(last.type, 'fatfish:report')
  assert.equal(last.url, 'https://example.com/watch?v=1')
  assert.equal(last.title, '测试页')
  // vm 里创建的对象跨 realm，spread 回宿主对象再比较
  assert.deepEqual({ ...last.video }, {
    currentTime: 42.5,
    duration: 1440,
    paused: true,
    muted: true,
    playbackRate: 1.25,
  })
  assert.equal(last.fullscreen, false)
})

test('fullscreen 取自 document.fullscreenElement', () => {
  const video = makeVideo({ currentTime: 7 })
  const reader = loadReader({ videos: [video], fullscreenElement: video })
  reader.tick()
  assert.equal(reader.reports().at(-1).fullscreen, true)
})

test('扩展上下文失效（chrome.runtime.id 消失）后停止计时器，不再发消息', () => {
  const video = makeVideo({ currentTime: 1 })
  const reader = loadReader({ videos: [video] })
  const before = reader.reports().length
  reader.tick()
  assert.equal(reader.reports().length, before + 1)
  reader.runtime.id = undefined
  reader.tick()
  assert.ok(reader.cleared.length >= 1, '应 clearInterval')
  assert.equal(reader.reports().length, before + 1, '失效后不再发消息')
})

test('只读：不往 document 挂新属性，也不改标题', () => {
  const video = makeVideo({ currentTime: 1 })
  const reader = loadReader({ videos: [video], title: '页面标题' })
  const before = new Set(Object.keys(reader.documents))
  reader.tick()
  const after = new Set(Object.keys(reader.documents))
  assert.deepEqual([...after].sort(), [...before].sort(), 'document 不应被扩展挂新属性')
  assert.equal(reader.documents.title, '页面标题')
  assert.equal(reader.documents.fullscreenElement, null)
})

test('DSH 同源页面：同源 GET ext-token 并把 token 交给 background', async () => {
  const origin = 'https://dsh.example.com:8443'
  const fetched = []
  const reader = loadReader({
    href: `${origin}/win?token=WEB_LOGIN_TOKEN#/chat`,
    endpointReply: { type: 'fatfish:endpoint', endpoint: origin, origin },
    fetchImpl: async (url, options) => {
      fetched.push({ url, options })
      return { ok: true, status: 200, json: async () => ({ ok: true, token: GOOD_TOKEN, extIdHint: 'bolaeincnldjdaimgaadgdmbhicfidaj' }) }
    },
  })

  await flush()
  assert.equal(reader.endpointQueries().length, 1, '加载时应问一次 endpoint')
  assert.equal(fetched.length, 1, '同源页面应请求一次 ext-token')
  assert.equal(fetched[0].url, EXT_TOKEN_PATH)
  assert.equal(fetched[0].options.credentials, 'include', '必须带 DSH cookie')
  assert.equal(fetched[0].options.cache, 'no-store')

  const tokenMessages = reader.tokenMessages()
  assert.equal(tokenMessages.length, 1)
  const [message] = tokenMessages
  assert.equal(message.kind, 'ext-token')
  assert.equal(message.type, 'fatfish:ext-token')
  assert.equal(message.token, GOOD_TOKEN)
  assert.equal(message.origin, origin)
  assert.equal(reader.timeouts.size, 0, '成功后不再重试')
})

test('origin 不一致：不发 ext-token 请求；30s 重试一次，命中后不再重试', async () => {
  const fetched = []
  let endpoint = 'http://127.0.0.1:8080'
  const reader = loadReader({
    href: 'https://example.com/watch?v=1',
    endpointReply: () => ({ type: 'fatfish:endpoint', endpoint, origin: endpoint }),
    fetchImpl: async (url) => {
      fetched.push(url)
      return { ok: true, status: 200, json: async () => ({ ok: true, token: GOOD_TOKEN }) }
    },
  })

  await flush()
  assert.equal(fetched.length, 0, '普通页面不得向非本页 origin 发请求')
  assert.equal(reader.tokenMessages().length, 0)
  const [{ ms }] = [...reader.timeouts.values()]
  assert.equal(ms, 30000, '失败后 30s 重试一次')

  // 用户在 30s 内把接口地址改成当前页面 origin（例如刚保存了整条 DSH 链接）
  endpoint = 'https://example.com'
  assert.equal(reader.runTimeout(), true)
  await flush()
  assert.equal(fetched.length, 1)
  assert.equal(reader.tokenMessages().length, 1)
  assert.equal(reader.tokenMessages()[0].origin, 'https://example.com')
  assert.equal(reader.timeouts.size, 0, '成功后停止重试')
})

test('宿主 401：不发 token 消息，30s 只重试一次', async () => {
  let fetches = 0
  const reader = loadReader({
    href: 'https://example.com/',
    endpointReply: { type: 'fatfish:endpoint', endpoint: 'https://example.com' },
    fetchImpl: async () => {
      fetches += 1
      return { ok: false, status: 401, json: async () => ({ ok: false, reason: 'unauthorized' }) }
    },
  })

  await flush()
  assert.equal(fetches, 1)
  assert.equal(reader.tokenMessages().length, 0)
  assert.equal(reader.timeouts.size, 1)

  reader.runTimeout()
  await flush()
  assert.equal(fetches, 2, '失败后只重试一次')
  assert.equal(reader.tokenMessages().length, 0)
  assert.equal(reader.timeouts.size, 0, '两次都失败后不再重试')
})

test('响应形状不对（token 太短 / ok:false）时不发送 token 消息', async () => {
  const reader = loadReader({
    href: 'https://example.com/',
    endpointReply: { type: 'fatfish:endpoint', endpoint: 'https://example.com' },
    fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ ok: true, token: 'short' }) }),
  })
  await flush()
  assert.equal(reader.tokenMessages().length, 0)
  assert.equal(reader.timeouts.size, 1, '无效 token 按失败处理（还可重试一次）')
})

test('非 http(s) 页面：不发 endpoint 查询、不取 token', async () => {
  const reader = loadReader({ href: 'chrome://extensions/', endpointReply: { endpoint: 'chrome://extensions' } })
  await flush()
  assert.equal(reader.endpointQueries().length, 0)
  assert.equal(reader.tokenMessages().length, 0)
})
