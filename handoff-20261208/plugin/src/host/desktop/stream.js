/*
 * The desktop SSE stream: hello snapshot from the bus backlog, 15 s named
 * heartbeat, and the stream-client counter the Web overlay yields to.
 */
import { sendJson, sendText } from '../http.js'
import { DESKTOP_PROTOCOL } from '../desktop-paths.js'
import { foldBusState, frameToSse, subscribeBus } from '../bus.js'
import { busBacklog } from '../payloads.js'

export function createStreamHandlers(ctx) {
  const { auth, settings, bus, stream, syncCaptureAvailability, paths: DESKTOP_PATHS } = ctx


  function writeSseEvent(res, type, data, id = null) {
    let chunk = ''
    if (id) chunk += `id: ${id}\n`
    chunk += `event: ${type}\ndata: ${JSON.stringify(data === undefined ? {} : data)}\n\n`
    try {
      res.write(chunk)
      return true
    } catch {
      return false
    }
  }

  async function handleStream(req, res) {
    if (req.method !== 'GET') return sendText(req, res, 405, 'method not allowed')
    if (!auth.checkCookie(req)) {
      return sendJson(req, res, 401, { error: 'unauthorized', reason: 'cookie-required', path: DESKTOP_PATHS.auth })
    }
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-store, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    })
    if (typeof res.flushHeaders === 'function') res.flushHeaders()
    try { res.write('retry: 3000\n\n') } catch {}
    stream.clients += 1
    stream.lastStreamAt = Date.now()
    syncCaptureAvailability()

    const backlog = busBacklog(bus)
    const epoch = bus && typeof bus.epoch === 'string' ? bus.epoch : 'desktop'
    const seq = bus && Number.isFinite(bus.seq)
      ? bus.seq
      : backlog.length ? Number(backlog[backlog.length - 1].seq) || 0 : 0
    writeSseEvent(res, 'hello', {
      v: DESKTOP_PROTOCOL,
      sessionId: settings.hostId,
      epoch,
      seq,
      serverTime: Date.now(),
      resync: true,
      hostId: settings.hostId,
      label: settings.label,
      identity: settings.identity,
      limits: { cps: 12, maskIntervalMs: 250 },
      state: foldBusState(backlog),
      backlog: backlog.length,
    })

    const unsubscribe = subscribeBus(bus, frame => {
      const event = frameToSse(frame)
      if (event) writeSseEvent(res, event.type, event.data, event.id)
    })
    // Named heartbeat, not an SSE comment frame. A `: ping` comment keeps the
    // socket warm but is *never dispatched to JavaScript* by EventSource, so a
    // browser/WebView client cannot tell "stream is alive but quiet" from
    // "stream is half-open and silently dead" — which is exactly the failure a
    // Tailscale/WebView2 path produces after a sleep or a NAT rebind. The named
    // frame is inert for older clients (they just see a `ping` event they do
    // not subscribe to) and lets a client watchdog close + redial.
    const ping = setInterval(() => {
      writeSseEvent(res, 'ping', { at: Date.now() })
    }, 15000)
    if (typeof ping.unref === 'function') ping.unref()

    let closed = false
    const cleanup = () => {
      if (closed) return
      closed = true
      stream.clients = Math.max(0, stream.clients - 1)
      syncCaptureAvailability()
      clearInterval(ping)
      unsubscribe()
      try { res.end() } catch {}
    }
    req.on('close', cleanup)
    req.on('aborted', cleanup)
    res.on('close', cleanup)
    res.on('error', cleanup)
  }

  return { handleStream }
}
