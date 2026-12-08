#!/usr/bin/env node
/**
 * W2 · local desktop-stage smoke server (for the Lead + a real Chrome open).
 *
 * Serves the *real* `/desktop/live2d/*` route table (`createDesktopRoutes`) over
 * a throwaway 127.0.0.1 port, using the repo model/core assets:
 *
 *   /                   302 → /desktop/live2d/stage#t=<bindToken>
 *   /desktop/live2d/*   stage HTML, bundle, core, model3/file, auth, info, SSE
 *   /health             JSON: port + build/asset presence
 *
 * The page is opened in Chrome without Tauri, so the expected evidence is:
 *   - model data-status=ready and the fish rendered on a transparent page,
 *   - the explicit "桌面桥不可用" error layer (window.__TAURI__ is absent),
 *   - `__FATFISH_DESKTOP__().snapshot()` showing auth/info/protocol/scale/bus.
 *
 * Usage:
 *   node test/smoke-desktop-stage.mjs                 # serve 300 s, Ctrl-C early
 *   node test/smoke-desktop-stage.mjs --timeout=120
 *   node test/smoke-desktop-stage.mjs --port=3123
 *   node test/smoke-desktop-stage.mjs --check         # route self-check, exit
 *
 * The server always stops when the script exits; no port is left occupied.
 */
import { createServer } from 'node:http'
import { readFile, stat } from 'node:fs/promises'
import { randomBytes } from 'node:crypto'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { createDesktopRoutes } from '../routes.js'
import { createCueBus } from '../bridge/cue-bus.js'
import { createInteractionConsumer } from '../bridge/interaction-consumer.js'

const here = path.dirname(fileURLToPath(import.meta.url))
const pluginRoot = path.resolve(here, '..')
const repoRoot = path.resolve(pluginRoot, '..')
const libDir = path.join(pluginRoot, 'lib')
const labPublic = path.join(repoRoot, 'lab', 'public')

const args = process.argv.slice(2)
function argValue(name, fallback) {
  const hit = args.find(value => value === `--${name}` || value.startsWith(`--${name}=`))
  if (!hit) return fallback
  const at = hit.indexOf('=')
  return at >= 0 ? hit.slice(at + 1) : true
}

const checkOnly = args.includes('--check')
const portArg = Number(argValue('port', 3123))
const timeoutArg = Number(argValue('timeout', checkOnly ? 15 : 300))
const modelDir = String(process.env.FATFISH_MODEL_DIR || path.join(labPublic, 'model'))
const modelFile = String(process.env.FATFISH_MODEL_FILE || '大肥鱼.model3.json')
const corePath = String(process.env.FATFISH_CORE_PATH || path.join(labPublic, 'core', 'live2dcubismcore.min.js'))
const bindToken = String(process.env.FATFISH_BIND_TOKEN || `smoke-${randomBytes(12).toString('hex')}`)
const stageHtmlPath = path.join(libDir, 'desktop-stage.html')
const stageBundlePath = path.join(libDir, 'desktop-stage.js')

const log = (...values) => console.log(new Date().toISOString(), ...values)

async function sizeOf(file) {
  try {
    return (await stat(file)).size
  } catch {
    return 0
  }
}

async function main() {
  const stageBytes = await sizeOf(stageHtmlPath)
  const bundleBytes = await sizeOf(stageBundlePath)
  const modelBytes = await sizeOf(path.join(modelDir, modelFile))
  if (!stageBytes || !bundleBytes) {
    console.error(
      `[smoke] missing build: run \`node scripts/build-desktop-stage.mjs\` first ` +
      `(looked for ${stageHtmlPath} and ${stageBundlePath})`,
    )
    process.exit(1)
  }
  if (!modelBytes) {
    console.error(`[smoke] model not found: ${path.join(modelDir, modelFile)}`)
    process.exit(1)
  }

  const bus = createCueBus({ ringSize: 64 })
  const interactions = createInteractionConsumer({ bus })
  interactions.start()
  const built = createDesktopRoutes({
    modelDir,
    modelFile,
    corePath,
    desktop: {
      enabled: true,
      bindToken,
      hostId: 'linux-smoke',
      label: '姐姐·冒烟',
      stateDir: path.join(os.tmpdir(), 'fatfish-desktop-smoke-state'),
    },
  }, { bus, interactions })

  const matchRoute = pathname => {
    for (const route of built.routes) {
      if (route.kind === 'exact' && route.path === pathname) return route
      if (route.kind === 'prefix' && (pathname === route.path || pathname.startsWith(`${route.path}/`))) return route
    }
    return null
  }

  const server = createServer((req, res) => {
    const started = Date.now()
    const url = new URL(req.url || '/', 'http://smoke')
    res.on('finish', () => {
      log(`${req.method} ${url.pathname}${url.search} → ${res.statusCode} (${Date.now() - started} ms)`)
    })
    if (url.pathname === '/favicon.ico') {
      res.writeHead(204)
      res.end()
      return
    }
    if (url.pathname === '/health') {
      const payload = JSON.stringify({
        ok: true,
        port: server.address().port,
        bindUrl: `http://127.0.0.1:${server.address().port}/#t=${bindToken}`,
        build: { html: stageBytes, bundle: bundleBytes },
        model: { dir: modelDir, file: modelFile, bytes: modelBytes, core: corePath },
        interactions: interactions.stats(),
        tauri: false,
      })
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
      res.end(payload)
      return
    }
    if (url.pathname === '/' || url.pathname === '/stage') {
      res.writeHead(302, { location: `/desktop/live2d/stage#t=${bindToken}`, 'cache-control': 'no-store' })
      res.end()
      return
    }
    const route = matchRoute(url.pathname)
    if (!route) {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' })
      res.end('not found (routes: /, /health, /desktop/live2d/*)')
      return
    }
    Promise.resolve(route.handler(req, res)).catch(error => {
      log('ERR', String(error?.message || error))
      try { res.destroy() } catch {}
    })
  })

  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(portArg, '127.0.0.1', resolve)
  })
  const port = server.address().port
  const url = `http://127.0.0.1:${port}/#t=${bindToken}`

  log('smoke server ready')
  log(`modelDir=${modelDir}`)
  log(`modelFile=${modelFile} (${modelBytes} bytes)`)
  log(`corePath=${corePath} (${await sizeOf(corePath)} bytes)`)
  log(`desktop-stage.html=${stageBytes} bytes, desktop-stage.js=${bundleBytes} bytes`)
  log(`open in Chrome: ${url}`)
  log('expected: Stage data-status=ready + "桌面桥不可用" error layer (no Tauri in Chrome)')
  log('evidence: __FATFISH_DESKTOP__.snapshot()  |  __FATFISH_DEBUG__.mask() (after B1)  |  /info')

  if (checkOnly) {
    const ok = await selfCheck(port, url)
    interactions.stop()
    bus.close()
    await new Promise(resolve => server.close(resolve))
    log(ok ? 'self-check PASS' : 'self-check FAIL')
    process.exit(ok ? 0 : 1)
  }

  const timeoutMs = Number.isFinite(timeoutArg) && timeoutArg > 0 ? timeoutArg * 1000 : 0
  const stop = () => {
    log('stopping smoke server')
    interactions.stop()
    bus.close()
    server.close(() => process.exit(0))
    setTimeout(() => process.exit(0), 1500).unref?.()
  }
  process.on('SIGINT', stop)
  process.on('SIGTERM', stop)
  if (timeoutMs > 0) {
    const timer = setTimeout(stop, timeoutMs)
    timer.unref?.()
    log(`auto-stop in ${timeoutArg}s (Ctrl-C to stop now)`)
  } else {
    log('running until Ctrl-C (--timeout=0)')
  }
}

/* ------------------------------------------------------------------ */
/* --check: the exact route contract without a browser                 */
/* ------------------------------------------------------------------ */

async function selfCheck(port, url) {
  const base = `http://127.0.0.1:${port}`
  let failures = 0
  const check = (name, condition, detail = '') => {
    if (condition) {
      log(`  ok   ${name}${detail ? ` (${detail})` : ''}`)
    } else {
      failures += 1
      log(`  FAIL ${name}${detail ? ` (${detail})` : ''}`)
    }
  }
  const token = url.split('#t=')[1]
  let cookie = ''

  const stage = await fetch(`${base}/desktop/live2d/stage`)
  const stageText = await stage.text()
  check('GET /desktop/live2d/stage', stage.status === 200 && /data-fatfish-desktop="root"/.test(stageText), `HTTP ${stage.status}`)
  const scriptSrcs = [...stageText.matchAll(/<script[^>]+src="([^"]+)"/gi)].map(match => match[1])
  check(
    'stage page is fully self-contained (no static script src)',
    scriptSrcs.length === 0 && !/(?:src|href)="https?:\/\//.test(stageText),
    scriptSrcs.join(',') || 'no script src',
  )

  const bundle = await fetch(`${base}/desktop/live2d/app.js`)
  const bundleText = await bundle.text()
  check('GET /desktop/live2d/app.js', bundle.status === 200 && bundleText.includes('__FATFISH_DESKTOP_EXPORTS__'), `HTTP ${bundle.status}`)

  // AC14: licensed core/model assets must refuse an unauthenticated caller
  // before the bind handshake (the page's dynamic core <script> only runs
  // after POST /auth sets the cookie).
  const model3Path = `${base}/desktop/live2d/model/${encodeURIComponent('大肥鱼.model3.json')}`
  const anonymousCore = await fetch(`${base}/desktop/live2d/core`)
  check('GET core anonymous → 401', anonymousCore.status === 401, `HTTP ${anonymousCore.status}`)
  const anonymousModel = await fetch(model3Path)
  check('GET model3 anonymous → 401', anonymousModel.status === 401, `HTTP ${anonymousModel.status}`)

  const auth = await fetch(`${base}/desktop/live2d/auth`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}` },
  })
  cookie = String(auth.headers.get('set-cookie') || '').split(';')[0]
  check('POST /desktop/live2d/auth', auth.status === 200 && cookie.startsWith('fatfish_desktop='), `HTTP ${auth.status}`)

  const core = await fetch(`${base}/desktop/live2d/core`, { headers: { cookie } })
  const coreText = await core.text()
  check(
    'GET core after auth (Cubism runtime)',
    core.status === 200 && coreText.includes('Live2DCubismCore'),
    `HTTP ${core.status} bytes=${coreText.length}`,
  )

  const model3 = await fetch(model3Path, { headers: { cookie } })
  const modelJson = model3.status === 200 ? await model3.json() : null
  check(
    'GET model3 after auth (rewritten absolute URLs)',
    model3.status === 200 && String(modelJson?.FileReferences?.Moc || '').startsWith('/desktop/live2d/model/'),
    `HTTP ${model3.status}`,
  )

  const info = await fetch(`${base}/desktop/live2d/info`, { headers: { cookie } })
  const infoJson = await info.json()
  check(
    'GET /desktop/live2d/info protocol/stageVersion',
    info.status === 200 && infoJson.protocol === 1 && infoJson.stageVersion === 2,
    `HTTP ${info.status} protocol=${infoJson.protocol} stageVersion=${infoJson.stageVersion}`,
  )

  // SSE: first frame must be `event: hello` (proves the stream the page uses).
  const controller = new AbortController()
  try {
    const stream = await fetch(`${base}/desktop/live2d/stream`, { headers: { cookie }, signal: controller.signal })
    const reader = stream.body.getReader()
    const first = await reader.read()
    const text = new TextDecoder().decode(first.value || new Uint8Array())
    check('GET /desktop/live2d/stream hello', stream.status === 200 && text.includes('event: hello'), text.split('\n')[0])

    // AC6: while the desktop SSE client is open, the no-auth status probe says
    // `connected:true` (this is what hides the Web overlay).
    const liveStatus = await (await fetch(`${base}/desktop/live2d/status`)).json()
    check(
      'status connected while SSE client is open (AC6)',
      liveStatus.connected === true && liveStatus.clients >= 1 && Number.isFinite(liveStatus.lastStreamAt),
      `connected=${liveStatus.connected} clients=${liveStatus.clients}`,
    )

    await reader.cancel().catch(() => {})
    // After the stream closes the probe must clear again (overlay returns).
    let after = liveStatus
    for (let i = 0; i < 40 && after.connected; i += 1) {
      await new Promise(resolve => setTimeout(resolve, 25))
      after = await (await fetch(`${base}/desktop/live2d/status`)).json()
    }
    check('status clears after SSE close (AC6)', after.connected === false && after.clients === 0, `connected=${after.connected} clients=${after.clients}`)
  } catch (error) {
    check('GET /desktop/live2d/stream hello', false, String(error?.message || error))
  } finally {
    controller.abort()
  }

  const interaction = await fetch(`${base}/desktop/live2d/interaction`, {
    method: 'POST',
    headers: { cookie, 'content-type': 'application/json' },
    body: JSON.stringify({ kind: 'tap', zone: 'head', x: 1, y: 2, from: 'desktop' }),
  })
  const interactionJson = await interaction.json()
  check(
    'POST /desktop/live2d/interaction (consumer)',
    interaction.status === 200 && interactionJson.broadcasted === true,
    `HTTP ${interaction.status} broadcasted=${interactionJson.broadcasted}`,
  )
  const info2 = await fetch(`${base}/desktop/live2d/info`, { headers: { cookie } })
  const info2Json = await info2.json()
  check(
    '/info lastInteractionAt after tap',
    Number.isFinite(info2Json.lastInteractionAt) && info2Json.interactionCount === 1,
    `lastInteractionAt=${info2Json.lastInteractionAt} count=${info2Json.interactionCount}`,
  )

  log(failures ? `self-check: ${failures} failure(s)` : 'self-check: all route checks passed')
  return failures === 0
}

main().catch(error => {
  console.error('[smoke] failed:', error)
  process.exit(1)
})
