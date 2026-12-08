/**
 * UI 自检：把真实的陪伴通话 / 陪伴设置组件渲染出来，用无头 Chrome 截图。
 *
 *   node tools/preview/serve.mjs [--out <dir>]
 *
 * 产物：<out>/call-connecting.png、call-iris-glitch.png、call-live.png、
 * call-ended.png、call-empty.png、settings.png。只用于自检，不进包。
 */
import { build } from 'esbuild'
import fs from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawn } from 'node:child_process'

const here = path.dirname(fileURLToPath(import.meta.url))
const root = path.resolve(here, '..', '..')
const argv = process.argv.slice(2)
const outIndex = argv.indexOf('--out')
const outDir = path.resolve(outIndex >= 0 ? argv[outIndex + 1] : path.join(root, 'lab', 'preview'))
const reactDir = process.env.FATFISH_REACT_DIR
  ? path.resolve(process.env.FATFISH_REACT_DIR, '..', 'node_modules')
  : null

await fs.mkdir(outDir, { recursive: true })
await build({
  entryPoints: [path.join(here, 'preview-entry.js')],
  bundle: true,
  write: true,
  outfile: path.join(here, 'preview.js'),
  format: 'iife',
  platform: 'browser',
  target: 'es2022',
  legalComments: 'none',
  logLevel: 'warning',
  ...(reactDir ? { nodePaths: [reactDir] } : {}),
})

const CHROME = process.env.CHROME_PATH
  || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'

const SHOTS = [
  ['call-connecting.png', 'page=call&phase=connecting', 1600],
  ['call-iris-glitch.png', 'page=call&phase=iris&freeze=260', 900],
  ['call-live.png', 'page=call&phase=live', 900],
  ['call-ended.png', 'page=call&phase=ended', 900],
  ['call-empty.png', 'page=call&phase=empty', 900],
  ['settings.png', 'page=settings', 1600],
]

for (const [name, query, wait] of SHOTS) {
  const file = path.join(outDir, name)
  const url = `file://${path.join(here, 'index.html').replace(/\\/g, '/')}?${query}`
  await new Promise((resolve, reject) => {
    const child = spawn(CHROME, [
      '--headless=new',
      '--disable-gpu',
      '--hide-scrollbars',
      '--window-size=1280,860',
      `--virtual-time-budget=${wait}`,
      `--screenshot=${file}`,
      url,
    ], { stdio: 'ignore' })
    child.on('exit', code => (code === 0 ? resolve() : reject(new Error(`chrome exit ${code} for ${name}`))))
    child.on('error', reject)
  })
  console.log('shot', file)
}
