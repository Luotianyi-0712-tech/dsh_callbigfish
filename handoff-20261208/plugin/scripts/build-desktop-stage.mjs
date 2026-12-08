#!/usr/bin/env node
/**
 * W2 · Build the desktop stage page.
 *
 * Two outputs in `plugin/lib/`:
 *
 *   desktop-stage.js    IIFE bundle of `src/desktop-stage.js` + the real
 *                       `client.js` Stage (pixi/Live2D inlined), with React
 *                       left external (`window.React`).
 *   desktop-stage.html  self-contained page: CSS, React 18 UMD and the bundle
 *                       are all inlined (`</script` escaped), so the only
 *                       network requests are the host's model/core/SSE routes.
 *
 * Loading contract (same as the DSH `__ModuleLoader__` and the STAGE-REUSE
 * spike): `client.js` mixes ESM imports with `require('react')` and
 * `exports.Stage = …`, so the banner below defines free `module`, `exports`
 * and `require` before the bundle body runs. `require('react')` maps to the
 * inlined React UMD; `react/jsx-runtime` degrades to `createElement`.
 *
 * Usage: node scripts/build-desktop-stage.mjs [--minify=false]
 */

import { build } from 'esbuild'
import fs from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const root = path.resolve(here, '..')
const libDir = path.join(root, 'lib')
const minify = !process.argv.includes('--minify=false')

const ENTRY = path.join(root, 'src', 'desktop-stage.js')
const OUT_JS = path.join(libDir, 'desktop-stage.js')
const OUT_HTML = path.join(libDir, 'desktop-stage.html')
const EXPORTS_GLOBAL = '__FATFISH_DESKTOP_EXPORTS__'

/* ------------------------------------------------------------------ */
/* React 18 UMD (the repo's vendored copy; no CDN, no npm install)     */
/* ------------------------------------------------------------------ */

const REACT_FILES = {
  react: 'react.production.min.js',
  dom: 'react-dom.production.min.js',
}

async function findVendored(name) {
  const dirs = [
    process.env.FATFISH_REACT_DIR,
    path.join(root, 'lab', 'voice', 'harness'),        // plugin/lab/... (if a plugin-local lab exists)
    path.join(root, '..', 'lab', 'voice', 'harness'),  // repo/lab/voice/harness (current home)
    path.join(root, '..', 'lab', 'public'),
    path.join(root, '..', '.task', 'desktop-v2', 'spike', 'vendor'),
  ].filter(Boolean)
  for (const dir of dirs) {
    const file = path.join(dir, name)
    try {
      const bytes = await fs.readFile(file)
      if (bytes.length > 0) return { file, source: bytes.toString('utf8') }
    } catch {}
  }
  throw new Error(
    `build-desktop-stage: cannot find ${name}. Looked in:\n  ${dirs.join('\n  ')}\n` +
    'Set FATFISH_REACT_DIR to a directory containing the React 18.3.x UMD files.',
  )
}

/* ------------------------------------------------------------------ */
/* page CSS                                                            */
/* ------------------------------------------------------------------ */

const CSS = `
:root {
  color-scheme: dark;
  --fatfish-ink: #08111f;
  --fatfish-card: rgba(9, 18, 32, 0.94);
  --fatfish-text: #eaf4ff;
  --fatfish-dim: #9fc0e0;
  --fatfish-accent: #6fd2ff;
  --fatfish-danger: #ffb4ad;
}
* { box-sizing: border-box; }
html, body {
  margin: 0;
  width: 100%;
  height: 100%;
  overflow: hidden;
  background: transparent;
  color: var(--fatfish-text);
  font: 14px/1.6 system-ui, -apple-system, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
  user-select: none;
  -webkit-user-select: none;
}
#root { position: relative; width: 100%; height: 100%; }
html[data-fatfish-preview="1"] body {
  background:
    radial-gradient(circle at 22% 18%, rgba(255, 92, 138, 0.5), transparent 42%),
    radial-gradient(circle at 78% 30%, rgba(95, 190, 255, 0.5), transparent 45%),
    radial-gradient(circle at 50% 92%, rgba(255, 214, 120, 0.3), transparent 50%),
    #08101c;
}
#fatfish-error {
  position: fixed;
  inset: 0;
  display: none;
  align-items: center;
  justify-content: center;
  padding: 18px;
  z-index: 90;
  pointer-events: none;
}
#fatfish-error[data-visible="true"] { display: flex; }
#fatfish-error .fatfish-card {
  pointer-events: auto;
  max-width: min(92vw, 440px);
  padding: 18px 20px 16px;
  border-radius: 16px;
  border: 1px solid rgba(255, 138, 128, 0.4);
  background: var(--fatfish-card);
  box-shadow: 0 18px 50px rgba(0, 0, 0, 0.45);
}
#fatfish-error h1 {
  margin: 0 0 8px;
  font-size: 16px;
  line-height: 1.4;
  color: var(--fatfish-danger);
}
#fatfish-error p {
  margin: 0 0 10px;
  font-size: 13px;
  line-height: 1.7;
  color: var(--fatfish-text);
  word-break: break-word;
}
#fatfish-error .hint {
  color: var(--fatfish-dim);
  font-size: 12px;
}
#fatfish-retry {
  appearance: none;
  padding: 6px 16px;
  border-radius: 999px;
  border: 1px solid rgba(111, 210, 255, 0.45);
  background: rgba(20, 40, 64, 0.9);
  color: var(--fatfish-accent);
  font: inherit;
  font-size: 13px;
  cursor: pointer;
}
#fatfish-retry[hidden] { display: none; }
#fatfish-retry:hover { background: rgba(30, 60, 92, 0.95); }
#fatfish-status {
  position: fixed;
  left: 50%;
  bottom: 14px;
  transform: translateX(-50%);
  display: none;
  max-width: min(88vw, 520px);
  padding: 5px 13px;
  border-radius: 999px;
  border: 1px solid rgba(160, 215, 255, 0.22);
  background: rgba(6, 13, 24, 0.8);
  color: var(--fatfish-dim);
  font-size: 12px;
  letter-spacing: 0.02em;
  text-align: center;
  pointer-events: none;
  z-index: 80;
}
#fatfish-status[data-visible="true"] { display: block; }
#fatfish-status[data-tone="warn"] { color: #ffd9a0; border-color: rgba(255, 200, 120, 0.4); }
#fatfish-status[data-tone="error"] { color: var(--fatfish-danger); border-color: rgba(255, 138, 128, 0.45); }
@media (prefers-reduced-motion: reduce) {
  #fatfish-status, #fatfish-retry { transition: none; }
}
`

/* ------------------------------------------------------------------ */
/* run                                                                 */
/* ------------------------------------------------------------------ */

function escapeInlineScript(source) {
  // A literal `</script` or `<!--` inside an inline script would end/derail
  // the script element; escape both without changing program semantics.
  return source.replace(/<\/script/gi, '<\\/script').replace(/<!--/g, '<\\!--')
}

const banner = `var module = { exports: {} };
var exports = window.${EXPORTS_GLOBAL} = module.exports;
var require = function (id) {
  if (id === 'react') return window.React;
  if (id === 'react/jsx-runtime') return { jsx: window.React.createElement, jsxs: window.React.createElement, Fragment: window.React.Fragment };
  throw new Error('fatfish-desktop: require(' + id + ') is not provided');
};`

const result = await build({
  entryPoints: [ENTRY],
  bundle: true,
  write: false,
  format: 'iife',
  platform: 'browser',
  target: 'es2022',
  minify,
  legalComments: 'none',
  sourcemap: false,
  logLevel: 'warning',
  charset: 'utf8',
  banner: { js: banner },
  define: { 'process.env.NODE_ENV': '"production"' },
  external: ['react', 'react/jsx-runtime'],
})

const bundle = result.outputFiles[0].text
// Guard the loading contract: the Stage must really be in the bundle and React
// must remain external, or the page would silently render nothing.
if (!bundle.includes(EXPORTS_GLOBAL)) {
  throw new Error('build-desktop-stage: bundle is missing the module/exports banner')
}
if (!bundle.includes('live2d-fatfish-stage') || !bundle.includes('__FATFISH_DEBUG__')) {
  throw new Error('build-desktop-stage: bundle does not contain the Stage (client.js graph missing)')
}

const [react, reactDom] = await Promise.all([
  findVendored(REACT_FILES.react),
  findVendored(REACT_FILES.dom),
])

const html = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="dark">
<title>大肥鱼 · 桌面舞台</title>
<style>${CSS}</style>
</head>
<body>
<div id="root" data-fatfish-desktop="root"></div>
<div id="fatfish-error" data-visible="false" role="alert" data-fatfish-ui>
  <div class="fatfish-card">
    <h1 id="fatfish-error-title">桌面舞台启动失败</h1>
    <p id="fatfish-error-message"></p>
    <p id="fatfish-error-hint" class="hint" hidden></p>
    <button id="fatfish-retry" type="button">重试</button>
  </div>
</div>
<div id="fatfish-status" data-visible="false" data-tone="info" role="status"></div>
<script>
  (function () {
    try {
      if (/[?&]preview=1(?:&|$)/.test(location.search)) document.documentElement.dataset.fatfishPreview = '1';
    } catch (error) {}
  })();
</script>
<script>${escapeInlineScript(react.source)}</script>
<script>${escapeInlineScript(reactDom.source)}</script>
<script>${escapeInlineScript(bundle)}</script>
</body>
</html>
`

const external = [...html.matchAll(/(?:src|href)="(https?:)?\/\/([^"]+)"/g)].map(match => match[0])
if (external.length) {
  console.error(`build-desktop-stage: refusing to ship external references: ${external.join(', ')}`)
  process.exit(1)
}
// AC14: the page must stay fully self-contained. Cubism Core is licensed
// runtime data and is loaded by `desktop-stage.js` *after* the bind handshake
// (dynamic <script> injection), never baked into this page as a static src —
// that would make an unauthenticated request to /desktop/live2d/core and leak
// the asset. Any <script src> here — CDN or core — is a build error.
const scriptSrcs = [...html.matchAll(/<script[^>]+src="([^"]+)"/gi)].map(match => match[1])
if (scriptSrcs.length) {
  console.error(`build-desktop-stage: refusing external <script src>: ${scriptSrcs.join(', ')}`)
  process.exit(1)
}

await fs.mkdir(libDir, { recursive: true })
await fs.writeFile(OUT_JS, `${bundle}\n`)
await fs.writeFile(OUT_HTML, html)

const bytes = value => `${(value / 1024).toFixed(0)} KiB`
console.log(`react   ${path.relative(root, react.file)} (${bytes(Buffer.byteLength(react.source))})`)
console.log(`react-dom ${path.relative(root, reactDom.file)} (${bytes(Buffer.byteLength(reactDom.source))})`)
console.log(`built ${path.relative(root, OUT_JS)} (${bytes(Buffer.byteLength(bundle))})`)
console.log(`built ${path.relative(root, OUT_HTML)} (${bytes(Buffer.byteLength(html))}, self-contained)`)
console.log('serve at /desktop/live2d/stage and /desktop/live2d/app.js')
