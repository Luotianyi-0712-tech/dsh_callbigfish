/**
 * 陪伴 UI 的 hook + HTTP 小工具。
 *
 * - `useCompanionStatus` 订阅共享 1 Hz store（`session-status` poll）；
 * - `useReducedMotion` 跟随系统「减少动态效果」；
 * - `useCallClock` 只在 connecting / iris 期间跑的 250ms 时钟（宿主仍是唯一时钟）；
 * - `useCompanionSnapshot` / `useCompanionSettings` 各自 2 秒轮询一个 op；
 * - `postCompanion` 是所有写操作的唯一出口（`{ ok, reason }` 契约）。
 */
import { React } from './react.js'
import { prefersReducedMotion } from './view-model.js'

export function useCompanionStatus(poll, enabled = true) {
  if (!React) return null
  const value = React.useSyncExternalStore(poll.subscribe, poll.getSnapshot, poll.getSnapshot)
  React.useEffect(() => {
    if (!enabled) return undefined
    return poll.retain()
  }, [enabled, poll])
  return value
}

export function useReducedMotion() {
  const [reduced, setReduced] = React.useState(() => prefersReducedMotion())
  React.useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return undefined
    let media = null
    try { media = window.matchMedia('(prefers-reduced-motion: reduce)') } catch { return undefined }
    if (!media) return undefined
    const onChange = () => setReduced(prefersReducedMotion())
    if (typeof media.addEventListener === 'function') {
      media.addEventListener('change', onChange)
      return () => media.removeEventListener('change', onChange)
    }
    if (typeof media.addListener === 'function') {
      media.addListener(onChange)
      return () => media.removeListener(onChange)
    }
    return undefined
  }, [])
  return reduced
}

/** 250ms 时钟：只在 connecting / iris 期间跑，live 之后交给共享 1Hz store。 */
export function useCallClock(active) {
  const [now, setNow] = React.useState(() => Date.now())
  React.useEffect(() => {
    if (!active) return undefined
    setNow(Date.now())
    const timer = setInterval(() => setNow(Date.now()), 250)
    if (typeof timer.unref === 'function') timer.unref()
    return () => clearInterval(timer)
  }, [active])
  return now
}

export function useCompanionSnapshot(enabled) {
  const [view, setView] = React.useState({ snapshot: null, error: '', at: 0 })
  const load = React.useCallback(async () => {
    if (typeof fetch !== 'function') {
      setView({ snapshot: null, error: 'offline', at: Date.now() })
      return
    }
    try {
      const response = await fetch('/api/live2d-fatfish?op=companion-state', { credentials: 'same-origin', cache: 'no-store' })
      const body = await response.json().catch(() => null)
      if (!response.ok || !body || body.ok === false) {
        setView({ snapshot: null, error: body?.reason || `http-${response.status}`, at: Date.now() })
        return
      }
      setView({ snapshot: body, error: '', at: Date.now() })
    } catch (error) {
      setView({ snapshot: null, error: String(error?.message || error), at: Date.now() })
    }
  }, [])
  React.useEffect(() => {
    if (!enabled) return undefined
    void load()
    const timer = setInterval(() => { void load() }, 2000)
    if (typeof timer.unref === 'function') timer.unref()
    return () => clearInterval(timer)
  }, [enabled, load])
  return { ...view, reload: load }
}

export async function postCompanion(op, body) {
  if (typeof fetch !== 'function') return { ok: false, reason: 'offline' }
  try {
    const response = await fetch(`/api/live2d-fatfish?op=${encodeURIComponent(op)}`, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body || {}),
    })
    const json = await response.json().catch(() => null)
    if (!response.ok || !json || json.ok === false) {
      return { ok: false, reason: json?.reason || `http-${response.status}` }
    }
    return { ok: true, value: json }
  } catch (error) {
    return { ok: false, reason: String(error?.message || error) }
  }
}

export function useCompanionSettings(enabled = true) {
  const [view, setView] = React.useState({ data: null, error: '', at: 0 })
  const [busy, setBusy] = React.useState('')
  const load = React.useCallback(async () => {
    if (typeof fetch !== 'function') {
      setView({ data: null, error: 'offline', at: Date.now() })
      return
    }
    try {
      const response = await fetch('/api/live2d-fatfish?op=companion-settings', { credentials: 'same-origin', cache: 'no-store' })
      const body = await response.json().catch(() => null)
      if (!response.ok || !body || body.ok === false) {
        setView({ data: null, error: body?.reason || `http-${response.status}`, at: Date.now() })
        return
      }
      setView({ data: body, error: '', at: Date.now() })
    } catch (error) {
      setView({ data: null, error: String(error?.message || error), at: Date.now() })
    }
  }, [])
  React.useEffect(() => {
    if (!enabled) return undefined
    void load()
    const timer = setInterval(() => { void load() }, 2000)
    if (typeof timer.unref === 'function') timer.unref()
    return () => clearInterval(timer)
  }, [enabled, load])
  const patch = React.useCallback(async (body) => {
    setBusy(Object.keys(body || {})[0] || 'patch')
    const result = await postCompanion('companion-settings', body)
    setBusy('')
    await load()
    return result
  }, [load])
  return { ...view, busy, reload: load, patch }
}
