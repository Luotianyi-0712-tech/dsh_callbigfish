/**
 * AC6 · desktop handover for the Web overlay.
 *
 * W10: renamed from `desktop-presence.js`. The other "presence" in the repo is
 * `bridge/presence.js` (the host heartbeat file the shell discovers), which is a
 * different thing; this module is the Web-side handover poll/decision.
 *
 * When the desktop pet is connected to this host it owns the stage; the DSH Web
 * overlay should disappear instead of showing a second fish. The desktop page
 * keeps one SSE connection to `/desktop/live2d/stream`, so the host can answer a
 * cheap, no-auth `GET /desktop/live2d/status` with `{connected, clients, …}`.
 *
 * This module is deliberately React-free so the polling/decision logic is
 * unit-testable in Node; `client.js` only adapts it to `useSyncExternalStore`.
 *
 * Config: the DSH server may strip the server-only `desktop` block from the
 * client config (it carries the bind token), so hiding must not depend on it.
 * The status route is the authority: the client polls it by default, and a 404
 * (no desktop surface on this host) simply means "not connected". Opt out with
 * `stage.hideWhenDesktop: false` (or `desktop.hideWebSurface: false` for older
 * configs) if the surface should always stay.
 */

/** Pure config decision: should the Web overlay yield to a connected desktop? */
export function shouldHideWebSurface(config = {}) {
  const value = config && typeof config === 'object' && !Array.isArray(config) ? config : {}
  const desktop = value.desktop && typeof value.desktop === 'object' && !Array.isArray(value.desktop)
    ? value.desktop
    : null
  if (desktop && desktop.enabled === false) return false
  if (desktop && desktop.hideWebSurface === false) return false
  const stage = value.stage && typeof value.stage === 'object' && !Array.isArray(value.stage)
    ? value.stage
    : null
  if (stage && stage.hideWhenDesktop === false) return false
  return true
}

const DEFAULT_URL = '/desktop/live2d/status'
const DEFAULT_INTERVAL_MS = 5000

/**
 * Poll the host's desktop status. Returns a tiny external store:
 *   - `connected` (boolean) tells the overlay to render or hide;
 *   - `subscribe(fn)` is stable for `useSyncExternalStore`;
 *   - `start()/stop()` own the 5s timer (tests can call `check()` directly).
 *
 * A failed poll (desktop disabled, host restarting, network) clears
 * `connected`, so the Web overlay comes back rather than hiding forever.
 */
export function createDesktopPresencePoll({
  enabled = true,
  intervalMs = DEFAULT_INTERVAL_MS,
  url = DEFAULT_URL,
  fetchImpl = null,
  now = () => Date.now(),
} = {}) {
  const listeners = new Set()
  const fetcher = fetchImpl || (typeof fetch === 'function' ? fetch.bind(globalThis) : null)
  let connected = false
  // `known` is false until the first probe resolves while handover is enabled;
  // the overlay stays hidden during that one round-trip (never two fish).
  let known = !enabled
  let timer = 0
  let stopped = false
  let checks = 0
  let lastCheckedAt = 0
  let lastError = null

  function notify() {
    for (const fn of [...listeners]) {
      try {
        fn()
      } catch {
        /* a listener must never break the poller */
      }
    }
  }

  function set(next) {
    const value = next === true
    if (value === connected) return
    connected = value
    notify()
  }

  function markKnown() {
    if (known) return
    known = true
    notify()
  }

  async function check() {
    if (!enabled || !fetcher) return connected
    checks += 1
    try {
      const response = await fetcher(url, { cache: 'no-store', credentials: 'same-origin' })
      lastCheckedAt = now()
      lastError = null
      if (!response || !response.ok) {
        set(false)
      } else {
        const data = await response.json()
        set(Boolean(data && data.connected === true))
      }
    } catch (error) {
      lastCheckedAt = now()
      lastError = String(error?.message || error)
      set(false)
    }
    markKnown()
    return connected
  }

  function start() {
    if (!enabled || stopped || timer) return false
    void check()
    timer = setInterval(() => { void check() }, intervalMs)
    return true
  }

  function stop() {
    stopped = true
    if (timer) clearInterval(timer)
    timer = 0
  }

  return {
    enabled: Boolean(enabled),
    url,
    get connected() { return connected },
    get known() { return known },
    get running() { return Boolean(timer) },
    get checks() { return checks },
    get lastCheckedAt() { return lastCheckedAt },
    get lastError() { return lastError },
    subscribe(fn) {
      if (typeof fn !== 'function') return () => {}
      listeners.add(fn)
      return () => listeners.delete(fn)
    },
    start,
    stop,
    check,
  }
}
