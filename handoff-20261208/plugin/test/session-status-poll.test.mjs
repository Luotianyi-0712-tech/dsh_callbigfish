/**
 * R10 P2 · client session/call poll store.
 *
 * One shared 1 Hz `op=session-status` poll feeds the sidebar badges, HUD, call
 * page and desktop panel; every surface reads the host's call clock instead of
 * accumulating seconds locally (CONTRACTS-P2P3 §3.8).
 *
 * Run: node --test test/session-status-poll.test.mjs
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import {
  SESSION_STATUS_DESKTOP_URL,
  SESSION_STATUS_INTERVAL_MS,
  SESSION_STATUS_URL,
  createSessionAutoBind,
  createSessionStatusPoll,
  desktopOpPath,
  emptySessionStatus,
  isDesktopSurface,
  normalizeSessionStatus,
  resolveSessionStatusUrl,
} from '../src/session-status.js'

import { readSourceTree } from './_source-tree.mjs'

// client.js becomes a facade that re-exports the stage-app split: read the
// whole tree so the wiring assertions survive the move.
const CLIENT_SRC = readSourceTree(['src/client.js', 'src/stage-app']).text

function payload(overrides = {}) {
  return {
    ok: true,
    bound: true,
    session: {
      sessionId: 'ses-a',
      title: '修打包脚本',
      hostId: 'luo-test',
      model: { provider: 'deepseek', model: 'deepseek-v4.1-flash' },
      reasoningEffort: 'high',
      status: 'idle',
      lastMessageAt: 5000,
    },
    catalog: { groups: [] },
    call: { state: 'idle', since: null, durationMs: 0, sessionId: null },
    missed: 0,
    at: 1,
    ...overrides,
  }
}

function fakeFetch(handler) {
  const calls = []
  const fetcher = async (url, init = {}) => {
    calls.push({ url, init })
    return handler(url, init)
  }
  fetcher.calls = calls
  return fetcher
}

function jsonResponse(body, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    async json() { return body },
  }
}

test('normalizeSessionStatus pins the frozen shape and drops garbage', () => {
  const status = normalizeSessionStatus(payload(), { now: () => 9 })
  assert.equal(status.status, 'ok')
  assert.equal(status.bound, true)
  assert.equal(status.session.title, '修打包脚本')
  assert.equal(status.session.status, 'idle')
  assert.deepEqual(status.call, { state: 'idle', since: null, durationMs: 0, sessionId: null })
  assert.equal(status.at, 1)

  const bogus = normalizeSessionStatus({
    ok: false,
    reason: 'session-unavailable',
    call: { state: 'exploded', since: 'x', durationMs: -5 },
    missed: -2,
  }, { now: () => 9 })
  assert.equal(bogus.status, 'error')
  assert.equal(bogus.error, 'session-unavailable')
  assert.equal(bogus.call.state, 'idle')
  assert.equal(bogus.call.durationMs, 0)
  assert.equal(bogus.missed, 0)
  assert.equal(bogus.at, 9)

  assert.deepEqual(normalizeSessionStatus(null, { now: () => 1 }).call.state, 'idle')
  assert.deepEqual(emptySessionStatus(), {
    status: 'unknown',
    bound: false,
    session: null,
    catalog: null,
    call: { state: 'idle', since: null, durationMs: 0, sessionId: null },
    missed: 0,
    screen: { enabled: true },
    companion: { status: null, ignoredUntil: null, ignoredRemainingMs: 0, lastSilent: null, dnd: null, dndAgeMs: {}, home: null },
    degraded: false,
    catalogUnavailable: false,
    at: 0,
    error: null,
  })
})

test('check() publishes host truth once per distinct payload', async () => {
  let body = payload()
  const poll = createSessionStatusPoll({ fetchImpl: fakeFetch(() => jsonResponse(body)) })
  let notifications = 0
  poll.subscribe(() => { notifications += 1 })
  try {
    const first = await poll.check()
    assert.equal(first.bound, true)
    assert.equal(notifications, 1)
    assert.equal(poll.getSnapshot().session.sessionId, 'ses-a')

    await poll.check()
    assert.equal(notifications, 1, 'an unchanged payload must not re-render')

    body = payload({ call: { state: 'active', since: 1000, durationMs: 2000, sessionId: 'ses-a' }, missed: 1 })
    const active = await poll.check()
    assert.equal(active.call.state, 'active')
    assert.equal(active.missed, 1)
    assert.equal(notifications, 2)
  } finally {
    poll.stop()
  }
})

test('a failed request keeps the last good data and marks the status', async () => {
  let fail = false
  const poll = createSessionStatusPoll({
    fetchImpl: fakeFetch(() => (fail ? jsonResponse({ ok: false }, 503) : jsonResponse(payload()))),
  })
  try {
    await poll.check()
    assert.equal(poll.getSnapshot().session.sessionId, 'ses-a')
    fail = true
    await poll.check()
    const state = poll.getSnapshot()
    assert.equal(state.status, 'error')
    assert.equal(state.error, 'http-503')
    assert.equal(state.session.sessionId, 'ses-a', 'the last good session stays visible')
  } finally {
    poll.stop()
  }
})

test('retain() refcounts the shared interval and never polls without subscribers', async () => {
  const fetcher = fakeFetch(() => jsonResponse(payload()))
  const poll = createSessionStatusPoll({ fetchImpl: fetcher, intervalMs: 10_000 })
  assert.equal(poll.running, false)
  const releaseA = poll.retain()
  const releaseB = poll.retain()
  assert.equal(poll.running, true)
  assert.equal(poll.retained, 2)
  assert.equal(fetcher.calls.length, 1, 'one immediate check on the first retain')
  releaseA()
  assert.equal(poll.running, true, 'the second subscriber keeps it alive')
  releaseB()
  assert.equal(poll.running, false)
  assert.equal(poll.retained, 0)
  // The disposer is idempotent.
  releaseB()
  assert.equal(poll.retained, 0)
})

test('post()/actions hit the same-origin op and refresh the snapshot', async () => {
  const calls = []
  const fetcher = async (url, init = {}) => {
    calls.push({ url, init })
    if (String(url).includes('op=session-status')) return jsonResponse(payload({ call: { state: 'active', since: 1, durationMs: 2, sessionId: 'ses-a' } }))
    return jsonResponse({ ok: true, call: { state: 'active' } })
  }
  const poll = createSessionStatusPoll({ fetchImpl: fetcher })
  try {
    const result = await poll.startCall('ses-a')
    assert.equal(result.ok, true)
    assert.equal(calls[0].url, `${SESSION_STATUS_URL.split('?')[0]}?op=call`)
    assert.equal(calls[0].init.method, 'POST')
    assert.equal(calls[0].init.credentials, 'same-origin')
    assert.deepEqual(JSON.parse(calls[0].init.body), { action: 'start', sessionId: 'ses-a' })
    assert.equal(calls[1].url, SESSION_STATUS_URL, 'a successful action refreshes immediately')
    assert.equal(poll.getSnapshot().call.state, 'active')

    const failure = createSessionStatusPoll({
      fetchImpl: async () => jsonResponse({ ok: false, reason: 'call-in-progress' }, 409),
    })
    const failed = await failure.startCall()
    assert.deepEqual({ ok: failed.ok, reason: failed.reason, status: failed.status }, {
      ok: false, reason: 'call-in-progress', status: 409,
    })
    failure.stop()
  } finally {
    poll.stop()
  }
})

test('loadRecords and candidates degrade to empty data on errors', async () => {
  const poll = createSessionStatusPoll({
    fetchImpl: async url => {
      if (String(url).includes('op=call-records')) return jsonResponse({ ok: true, records: [{ callId: 'c-1' }], missed: 2 })
      if (String(url).includes('op=session-candidates')) return jsonResponse({ ok: true, sessions: [{ sessionId: 'ses-a' }] })
      return jsonResponse(payload())
    },
  })
  const records = await poll.loadRecords(5)
  assert.equal(records.ok, true)
  assert.equal(records.records[0].callId, 'c-1')
  assert.equal(records.missed, 2)
  const candidates = await poll.fetchCandidates()
  assert.equal(candidates[0].sessionId, 'ses-a')

  const broken = createSessionStatusPoll({ fetchImpl: async () => ({ ok: false, status: 500, async json() { return null } }) })
  assert.deepEqual(await broken.loadRecords(), { ok: false, records: [], missed: 0 })
  assert.deepEqual(await broken.fetchCandidates(), [])
  broken.stop()
  poll.stop()
})

test('auto-bind debounces the active chat and binds once per switch', async () => {
  const binds = []
  const selection = { provider: 'deepseek', model: 'deepseek-v4.1-flash', reasoningEffort: 'high' }
  const auto = createSessionAutoBind({
    bind: (sessionId, title, choice) => { binds.push([sessionId, title, choice]); return Promise.resolve() },
    delayMs: 10,
  })
  try {
    assert.equal(auto.schedule('ses-a', '修打包脚本', selection), true)
    assert.equal(auto.schedule('ses-a', '修打包脚本', selection), false, 'the same target is deduped while pending')
    await new Promise(resolve => setTimeout(resolve, 30))
    assert.deepEqual(binds, [['ses-a', '修打包脚本', selection]])

    assert.equal(auto.schedule('ses-a', '修打包脚本', selection), false, 'already bound: no repeat bind')
    assert.equal(auto.schedule('ses-b', '别的会话', null), true)
    await new Promise(resolve => setTimeout(resolve, 30))
    assert.deepEqual(binds, [['ses-a', '修打包脚本', selection], ['ses-b', '别的会话', null]])
    assert.equal(auto.bindCount, 2)
    // A changed modelSelection re-arms the bind so bind.json stays current.
    assert.equal(auto.schedule('ses-b', '别的会话', { provider: 'deepseek', model: 'deepseek-v4.1', reasoningEffort: 'max' }), true)
    await new Promise(resolve => setTimeout(resolve, 30))
    assert.equal(auto.bindCount, 3)

    // A blank id never binds; dispose cancels a pending debounce.
    assert.equal(auto.schedule('  '), false)
    assert.equal(auto.schedule('ses-c'), true)
    auto.dispose()
    await new Promise(resolve => setTimeout(resolve, 30))
    assert.equal(auto.bindCount, 3, 'a disposed debounce is cancelled')
  } finally {
    auto.dispose()
  }
})

test('the companion quiet state is normalised and 叫醒她 posts activity', async () => {
  const status = normalizeSessionStatus({
    ok: true,
    bound: true,
    companion: {
      status: 'ready',
      ignoredUntil: 1_700_000_000_000,
      ignoredRemainingMs: 125_000,
      lastSilent: { reason: 'ignored-streak', at: 1 },
      dnd: { subagentRunning: true },
    },
  }, { now: () => 1 })
  assert.equal(status.companion.status, 'ready')
  assert.equal(status.companion.ignoredRemainingMs, 125_000)
  assert.equal(status.companion.lastSilent.reason, 'ignored-streak')
  assert.equal(status.companion.dnd.subagentRunning, true)
  assert.deepEqual(status.companion.dndAgeMs, {})
  assert.equal(normalizeSessionStatus({ ok: true }).companion.ignoredRemainingMs, 0)

  const calls = []
  const poll = createSessionStatusPoll({
    fetchImpl: async (url, init = {}) => {
      calls.push({ url, init })
      if (String(url).includes('op=session-status')) return { ok: true, status: 200, async json() { return { ok: true, bound: true } } }
      return { ok: true, status: 200, async json() { return { ok: true } } }
    },
  })
  try {
    await poll.wakeCompanion()
    const wake = calls.find(call => call.url === '/api/live2d-fatfish?op=companion-activity')
    assert.ok(wake)
    assert.equal(wake.init.method, 'POST')
    assert.deepEqual(JSON.parse(wake.init.body), {})
  } finally {
    poll.stop()
  }
})

test('the screen-observation toggle is normalised and posted', async () => {
  const off = normalizeSessionStatus({
    ok: true,
    bound: true,
    session: null,
    screen: { enabled: false },
  }, { now: () => 1 })
  assert.deepEqual(off.screen, { enabled: false })
  // Older hosts without the field default to enabled.
  assert.deepEqual(normalizeSessionStatus({ ok: true }).screen, { enabled: true })

  const calls = []
  const poll = createSessionStatusPoll({
    fetchImpl: async (url, init = {}) => {
      calls.push({ url, init })
      if (String(url).includes('op=session-status')) return { ok: true, status: 200, async json() { return { ok: true, bound: true, screen: { enabled: false } } } }
      return { ok: true, status: 200, async json() { return { ok: true, enabled: false } } }
    },
  })
  try {
    await poll.setScreenEnabled(false)
    const toggle = calls.find(call => call.url === '/api/live2d-fatfish?op=screen-toggle')
    assert.ok(toggle)
    assert.equal(toggle.init.method, 'POST')
    assert.deepEqual(JSON.parse(toggle.init.body), { enabled: false })
    assert.equal(poll.getSnapshot().screen.enabled, false)
  } finally {
    poll.stop()
  }
})

test('bindSession posts the sessionId plus the optional title', async () => {
  const calls = []
  const poll = createSessionStatusPoll({
    fetchImpl: async (url, init = {}) => {
      calls.push({ url, init })
      if (String(url).includes('op=session-status')) return { ok: true, status: 200, async json() { return { ok: true, bound: true } } }
      return { ok: true, status: 200, async json() { return { ok: true } } }
    },
  })
  try {
    await poll.bindSession('ses-a', '修打包脚本', {
      provider: 'deepseek',
      model: 'deepseek-v4.1-flash',
      reasoningEffort: 'high',
    })
    const binds = () => calls.filter(call => call.url === '/api/live2d-fatfish?op=session-bind')
    assert.equal(binds()[0].init.method, 'POST')
    assert.deepEqual(JSON.parse(binds()[0].init.body), {
      sessionId: 'ses-a',
      title: '修打包脚本',
      model: { provider: 'deepseek', model: 'deepseek-v4.1-flash' },
      reasoningEffort: 'high',
    })
    await poll.bindSession('ses-b')
    assert.deepEqual(JSON.parse(binds()[1].init.body), { sessionId: 'ses-b' })
  } finally {
    poll.stop()
  }
})

test('client.js auto-binds the active chat from the session header', () => {
  assert.match(CLIENT_SRC, /createSessionAutoBind\(\{/)
  assert.match(CLIENT_SRC, /sessionAutoBind\.schedule\(sessionId, bridge\.title, bridge\.selection\)/)
  assert.match(CLIENT_SRC, /sessionStatus\.bindSession\(sessionId, title\)/)
  // The client reads the modelSelection projection for the auto-bind payload.
  assert.match(CLIENT_SRC, /modelSelection/)
  assert.match(CLIENT_SRC, /projectionsBySession\?\.\[sessionId\]\?\.values/)
})

test('A9: the desktop page polls the desktop-auth route and maps writes', async () => {
  assert.equal(SESSION_STATUS_DESKTOP_URL, '/desktop/live2d/session-status')
  assert.equal(isDesktopSurface({ pathname: '/desktop/live2d/stage' }), true)
  assert.equal(isDesktopSurface({ pathname: '/chat/1' }), false)
  assert.equal(isDesktopSurface(null), false)
  assert.equal(resolveSessionStatusUrl({ pathname: '/desktop/live2d/stage' }), SESSION_STATUS_DESKTOP_URL)
  assert.equal(resolveSessionStatusUrl({ pathname: '/' }), SESSION_STATUS_URL)
  assert.equal(desktopOpPath('call'), '/desktop/live2d/call')
  assert.equal(desktopOpPath('unknown-op'), null)

  const fetcher = fakeFetch(url => String(url).includes('/desktop/live2d/session-status')
    ? jsonResponse(payload({ companion: { status: 'ready', home: { sessionId: 'live2d-companion-linux', title: '大肥鱼·陪伴', status: 'ready', turns: 2 } } }))
    : jsonResponse({ ok: true }))
  const poll = createSessionStatusPoll({ desktop: true, fetchImpl: fetcher })
  await poll.check()
  assert.equal(fetcher.calls[0].url, SESSION_STATUS_DESKTOP_URL)
  assert.equal(poll.getSnapshot().companion.home.sessionId, 'live2d-companion-linux')

  await poll.startCall()
  const call = fetcher.calls.find(item => item.init.method === 'POST')
  assert.equal(call.url, '/desktop/live2d/call')
  poll.stop()
})

test('A9: normalize keeps companion.home separate from the bound session', () => {
  const status = normalizeSessionStatus(payload({
    companion: {
      status: 'ready',
      ignoredUntil: null,
      ignoredRemainingMs: 0,
      lastSilent: null,
      dnd: null,
      dndAgeMs: {},
      home: {
        sessionId: 'live2d-companion-linux',
        title: '大肥鱼·陪伴',
        status: 'ready',
        turns: 4,
        transcript: { mode: 'append', turns: 3, appended: 3, failures: 1, lastError: 'boom' },
      },
    },
  }))
  assert.equal(status.session.sessionId, 'ses-a')
  assert.equal(status.companion.home.sessionId, 'live2d-companion-linux')
  assert.equal(status.companion.home.turns, 4)
  assert.equal(status.companion.home.transcript.failures, 1)
  const empty = normalizeSessionStatus({ ok: true, bound: false, session: null })
  assert.equal(empty.companion.home, null)
})

test('the poll defaults match the frozen 1 Hz contract', () => {
  assert.equal(SESSION_STATUS_INTERVAL_MS, 1000)
  assert.equal(SESSION_STATUS_URL, '/api/live2d-fatfish?op=session-status')
})
