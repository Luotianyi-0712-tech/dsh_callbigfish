/**
 * AC6 · Web overlay handover decision + presence poll.
 *
 * The Web overlay must yield while a desktop pet holds the host SSE stream and
 * come back when it disconnects. `src/desktop-handover.js` (renamed from
 * desktop-presence.js in W10) is React-free, so the polling and config decision
 * are tested here; `client.js` only binds it to `useSyncExternalStore`.
 *
 * Run: node test/desktop-handover-poll.test.mjs
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import { createDesktopPresencePoll, shouldHideWebSurface } from '../src/desktop-handover.js'

function response(json, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    async json() { return json },
  }
}

test('shouldHideWebSurface defaults on because the client config may strip desktop', () => {
  // The server strips `desktop` from the client config (bindToken is secret);
  // the status route decides. A missing block must not disable the handover.
  assert.equal(shouldHideWebSurface({}), true)
  assert.equal(shouldHideWebSurface(null), true)
  assert.equal(shouldHideWebSurface({ stage: { surface: 'web' } }), true)
  assert.equal(shouldHideWebSurface({ desktop: 'yes' }), true)
  assert.equal(shouldHideWebSurface({ desktop: {} }), true)
  assert.equal(shouldHideWebSurface({ desktop: { enabled: true } }), true)
  assert.equal(shouldHideWebSurface({ desktop: { enabled: false } }), false)
  assert.equal(shouldHideWebSurface({ desktop: { hideWebSurface: false } }), false)
  assert.equal(shouldHideWebSurface({ stage: { hideWhenDesktop: false } }), false)
})

test('presence poll flips only on change and clears on 404/network errors', async () => {
  const calls = []
  const poll = createDesktopPresencePoll({
    enabled: true,
    fetchImpl: async (url, init) => {
      calls.push({ url, init })
      return response({ connected: true, clients: 1, hostId: 'luo-test' })
    },
  })
  let notifications = 0
  const unsubscribe = poll.subscribe(() => { notifications += 1 })
  assert.equal(poll.connected, false)
  assert.equal(poll.known, false) // overlay stays hidden during first probe
  assert.equal(await poll.check(), true)
  assert.equal(poll.known, true)
  assert.equal(poll.connected, true)
  // one notification for the first successful check + one for `known`
  assert.equal(notifications, 2)
  assert.equal(calls[0].url, '/desktop/live2d/status')
  assert.equal(calls[0].init.credentials, 'same-origin')

  // Same answer → no extra render notifications.
  assert.equal(await poll.check(), true)
  assert.equal(notifications, 2)

  // Desktop went away → overlay returns.
  const gone = createDesktopPresencePoll({
    enabled: true,
    fetchImpl: async () => response({ connected: false, clients: 0 }),
  })
  await gone.check()
  assert.equal(gone.connected, false)

  // A failed probe must not hide the Web overlay forever.
  const broken = createDesktopPresencePoll({
    enabled: true,
    fetchImpl: async () => response({ error: 'desktop disabled' }, 404),
  })
  await broken.check()
  assert.equal(broken.connected, false)

  const offline = createDesktopPresencePoll({
    enabled: true,
    fetchImpl: async () => { throw new Error('offline') },
  })
  await offline.check()
  assert.equal(offline.connected, false)
  assert.equal(offline.known, true) // resolved probe restores the overlay
  assert.match(offline.lastError, /offline/)

  unsubscribe()
  assert.equal(typeof unsubscribe, 'function')
})

test('disabled poll never starts and start/stop owns the timer', async () => {
  const disabled = createDesktopPresencePoll({ enabled: false, fetchImpl: async () => response({ connected: true }) })
  assert.equal(disabled.known, true) // handover off → overlay renders immediately
  assert.equal(disabled.start(), false)
  assert.equal(disabled.running, false)
  assert.equal(await disabled.check(), false)

  const active = createDesktopPresencePoll({
    enabled: true,
    intervalMs: 10,
    fetchImpl: async () => response({ connected: true }),
  })
  assert.equal(active.start(), true)
  assert.equal(active.running, true)
  await new Promise(resolve => setTimeout(resolve, 35))
  assert.ok(active.checks >= 2, `expected periodic checks, got ${active.checks}`)
  active.stop()
  assert.equal(active.running, false)
})
