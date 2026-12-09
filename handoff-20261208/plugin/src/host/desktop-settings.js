/*
 * Desktop config normalisation + the unbuilt-stage placeholder page.
 */
import os from 'node:os'
import path from 'node:path'
import { STAGE_MAX_RENDER_DPR } from '../../shared/protocol.js'
import { FONT_STACK } from '../../shared/typography.js'
import { resolvePresenceFile } from '../../bridge/presence.js'
import { MODEL_FILE } from './model-assets.js'

/** Default meeting/voice apps whose foreground window silences the companion. */
const DEFAULT_MEETING_PROCESSES = Object.freeze([
  'Teams.exe', 'ms-teams.exe', 'Zoom.exe', 'zoom.us', 'slack.exe', 'Webex.exe', 'webexmta.exe',
])
const MISSING_STAGE_PAGE = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8">
<title>大肥鱼 · 桌面舞台（未构建）</title>
<style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#08111f;color:#dcecff;font:15px/1.7 ${FONT_STACK}}code{color:#7fd1ff;background:#12233a;padding:1px 5px;border-radius:5px}</style>
</head><body><main>
<h1>舞台资源还没构建</h1>
<p>主机上运行 <code>node scripts/build-desktop-stage.mjs</code>（或 <code>npm run build</code>），
然后刷新本页。</p>
<p>本文件由 <code>plugin/scripts/build-desktop-stage.mjs</code> 生成（<code>plugin/lib/desktop-stage.html</code>）；
这条占位页说明路由已经接通，但没有构建产物。</p>
</main></body></html>
`

function desktopString(value, fallback = null) {
  return typeof value === 'string' && value.trim() ? value.trim() : fallback
}

function stageValue(config) {
  return config && config.stage && typeof config.stage === 'object' && !Array.isArray(config.stage)
    ? config.stage
    : null
}

function renderValue(config) {
  return config && config.render && typeof config.render === 'object' && !Array.isArray(config.render)
    ? config.render
    : null
}

/** H6: 1..4 device px per CSS px; anything else falls back to the contract. */
function normalizeRenderDpr(value) {
  const n = Number(value)
  if (!Number.isFinite(n) || n <= 0) return STAGE_MAX_RENDER_DPR
  return Math.min(4, Math.max(1, n))
}

/**
 * H19: DSH's state root is configurable. Prefer `DSH_STATE_DIR` (already the
 * state root), then `DSH_HOME/state`, then `~/.dsh/state`; the plugin keeps its
 * own `live2d-fatfish/<profile>` subdirectory in every case.
 */
function defaultStateDir(profile) {
  const explicit = typeof process.env.DSH_STATE_DIR === 'string' && process.env.DSH_STATE_DIR.trim()
    ? process.env.DSH_STATE_DIR.trim()
    : ''
  if (explicit) return path.join(path.resolve(explicit), 'live2d-fatfish', profile)
  const dshHome = typeof process.env.DSH_HOME === 'string' && process.env.DSH_HOME.trim()
    ? process.env.DSH_HOME.trim()
    : ''
  if (dshHome) return path.join(path.resolve(dshHome), 'state', 'live2d-fatfish', profile)
  return path.join(os.homedir(), '.dsh', 'state', 'live2d-fatfish', profile)
}

/** Normalise `config.desktop` (+ the model fields it reuses) once per boot. */
export function desktopSettings(config = {}) {
  const desktop = config && typeof config.desktop === 'object' && !Array.isArray(config.desktop)
    ? config.desktop
    : null
  const configured = Boolean(desktop)
  const desktopValue = desktop || {}
  const profile = desktopString(desktopValue.profile) || desktopString(process.env.DSH_PROFILE) || 'web'
  const stateDir = desktopString(desktopValue.stateDir) || defaultStateDir(profile)
  return {
    // Same rule as `index.js` desktopOptions(): a `desktop` block opts in, and
    // only an explicit `enabled: false` turns the surface (and rollback) off.
    // A config without any `desktop` block stays fully off.
    configured,
    enabled: configured && desktopValue.enabled !== false,
    bindToken: desktopString(desktopValue.bindToken),
    cookieTtlMs: Number.isFinite(desktopValue.cookieTtlMs) ? desktopValue.cookieTtlMs : undefined,
    hostId: desktopString(desktopValue.hostId) || os.hostname(),
    label: desktopString(desktopValue.label) || '姐姐·DSH',
    identity: desktopString(desktopValue.identity) || 'host',
    publicUrl: desktopString(desktopValue.publicUrl),
    stateDir,
    tokenFile: desktopString(desktopValue.tokenFile) || path.join(stateDir, 'desktop-token'),
    // §1: an unconfigured host still advertises itself on the platform default
    // path, so `/info` and the actual heartbeat always agree.
    presenceFile: resolvePresenceFile(desktopValue.presenceFile),
    // P3-A: optional extension id used only for the settings copy/allow hint.
    extId: desktopString(desktopValue.extId) || null,
    // P2: session discovery is opt-in. On Windows `sessionQuery.listSessions`
    // can block the event loop for seconds, so the default is "follow the DSH
    // active session" (client auto-bind) and the host never lists sessions.
    sessionDiscover: desktopValue.session && typeof desktopValue.session === 'object'
      ? desktopValue.session.discover === true
      : false,
    modelDir: desktopString(config.modelDir),
    modelFile: desktopString(config.modelFile) || MODEL_FILE,
    corePath: desktopString(config.corePath),
    // H6: canvas resolution cap (device px per CSS px). `stage.maxRenderDpr`,
    // then `render.maxDpr`, then the shared contract default (2).
    maxRenderDpr: normalizeRenderDpr(
      stageValue(config)?.maxRenderDpr ?? renderValue(config)?.maxDpr,
    ),
  }
}

export { DEFAULT_MEETING_PROCESSES, MISSING_STAGE_PAGE, desktopString }
