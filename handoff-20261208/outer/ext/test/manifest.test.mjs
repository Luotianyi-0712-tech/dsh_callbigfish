/**
 * 大肥鱼陪看桥 · 自检（manifest 约束 + 代码边界 + background 接线）。
 *
 * 这不是「跑一遍 Chrome」的替代品，而是把冻结契约里能用静态/桩验证的部分钉死：
 *   - 权限只有 activeTab/scripting/storage，host_permissions 只有本机 origin；
 *   - 没有 debugger / tabGroups / <all_urls> / tabs；
 *   - content_scripts 是 http/https + reader.js + document_idle；
 *   - key 固定且能算出文档里写的扩展 ID；
 *   - reader 只多一个「同源 ext-token GET」，不写 DOM、不拦事件；
 *   - popup 不引远程资源、不自己发网络请求、不再有 host/port 分段；
 *   - background 在最小 chrome 桩下能加载，按契约 POST，并校验 ext-token 的 origin。
 */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { inflateSync } from 'node:zlib'
import test from 'node:test'

import { DEFAULT_ORIGINS, LAST_GOOD_ORIGIN_KEY, PROBE_PORTS, endpointCandidates } from '../lib.js'

const read = (name) => readFileSync(new URL(`../${name}`, import.meta.url), 'utf8')
const manifestSource = read('manifest.json')
const manifest = JSON.parse(manifestSource)
const readerSource = read('reader.js')
const backgroundSource = read('background.js')
const popupHtml = read('popup.html')
const popupSource = read('popup.js')
const readme = read('README.md')
const libSource = read('lib.js')

/** 去掉注释再做静态断言：注释里写「不做 X」不该被当成「做了 X」。 */
function codeOnly(source) {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/(^|\s)\/\/[^\n]*/g, '$1')
}

const readerCode = codeOnly(readerSource)
const backgroundCode = codeOnly(backgroundSource)
const popupCode = codeOnly(popupSource)
const libCode = codeOnly(libSource)

/** Chrome 扩展 ID：sha256(DER 公钥) 前 32 个 hex，每半字节映射 a..p。 */
function extensionId(key) {
  const digest = createHash('sha256').update(Buffer.from(key, 'base64')).digest('hex')
  return [...digest.slice(0, 32)].map((char) => 'abcdefghijklmnop'['0123456789abcdef'.indexOf(char)]).join('')
}

const ID = extensionId(manifest.key)

test('manifest：MV3 / 名称 / 版本 0.2.1 / 最低 Chrome', () => {
  assert.equal(manifest.manifest_version, 3)
  assert.equal(manifest.name, '大肥鱼陪看桥')
  assert.equal(manifest.version, '0.2.1')
  assert.ok(Number(manifest.minimum_chrome_version) >= 116)
})

test('manifest：permissions 精确为 activeTab + scripting + storage', () => {
  assert.deepEqual([...manifest.permissions].sort(), ['activeTab', 'scripting', 'storage'])
  for (const forbidden of [
    'debugger',
    'tabGroups',
    'tabs',
    'alarms',
    'nativeMessaging',
    'webRequest',
    'cookies',
    'history',
    'bookmarks',
    'downloads',
    'tabCapture',
    'desktopCapture',
    'management',
    'windows',
  ]) {
    assert.ok(!manifest.permissions.includes(forbidden), `不得申请 ${forbidden}`)
  }
})

test('manifest：host_permissions 只静态放行本机回环，其他主机一律运行时授权', () => {
  assert.deepEqual(
    [...manifest.host_permissions].sort(),
    ['http://127.0.0.1/*', 'http://localhost/*'],
  )
  assert.deepEqual(manifest.optional_host_permissions, ['http://*/*', 'https://*/*'])
  assert.equal(manifest.optional_permissions, undefined)
  assert.doesNotMatch(manifestSource, /<all_urls>/)
  assert.doesNotMatch(manifestSource, /"\*:\/\/\*\/\*"/)
})

// 发布机的主机名拆分拼接：这条断言必须认得它，但仓库里不该再出现这个字面量，
// 否则「全仓 grep 作者主机 = 0」永远过不了。
const FORBIDDEN_HOST = ['tail', '4c9a02'].join('')

test('发布版不硬编码任何人的机器名/域名：manifest、lib、popup、README 都不含发布机主机名', () => {
  for (const [name, source] of [
    ['manifest.json', manifestSource],
    ['lib.js', libSource],
    ['popup.js', popupSource],
    ['background.js', backgroundSource],
    ['reader.js', readerSource],
    ['README.md', readme],
  ]) {
    assert.equal(source.toLowerCase().includes(FORBIDDEN_HOST), false, `${name} 仍写着发布机的主机名`)
  }
  // DEFAULT_ORIGINS 只是本机常见端口的便利清单，不是白名单。端口只在
  // PROBE_PORTS 里写一份，清单由它派生 —— 断言也跟着派生，不再硬编码样例。
  assert.ok(PROBE_PORTS.length >= 3)
  assert.equal(DEFAULT_ORIGINS.length, PROBE_PORTS.length * 2, '每个端口都有 127.0.0.1 与 localhost 两条')
  for (const origin of DEFAULT_ORIGINS) {
    assert.match(origin, /^http:\/\/(127\.0\.0\.1|localhost):\d+$/, `${origin} 不是本机回环地址`)
  }
  for (const port of PROBE_PORTS) {
    for (const host of ['127.0.0.1', 'localhost']) {
      const origin = `http://${host}:${port}`
      assert.ok(DEFAULT_ORIGINS.includes(origin), `便利清单应含 ${origin}`)
    }
  }
  assert.equal(new Set(PROBE_PORTS).size, PROBE_PORTS.length, '端口不应重复')
  // 死代码已删：策略是「任意 http(s) 主机 + 运行时授权」，没有 host 白名单。
  assert.doesNotMatch(libSource, /ALLOWED_HOSTS/, 'ALLOWED_HOSTS 是死代码，应删除')
})

test('lib：候选地址「上次成功的 origin」优先于便利清单，显式 endpoint 最优先', () => {
  // 全新 install：没有 endpoint、没有历史 → 清单第一项（即默认 8080）。
  assert.equal(endpointCandidates({})[0], 'http://127.0.0.1:8080')
  // 换过端口并成功过一次：清空 endpoint 后仍找回那个端口，而不是清单默认值。
  const remembered = endpointCandidates({ lastGoodOrigin: 'http://127.0.0.1:49152' })
  assert.equal(remembered[0], 'http://127.0.0.1:49152')
  assert.ok(remembered.includes('http://127.0.0.1:8080'), '便利清单仍作为后备候选')
  // 用户显式保存的地址永远第一，即使它与历史成功值不同。
  const explicit = endpointCandidates({
    endpoint: 'https://dsh.example.com:8443',
    lastGoodOrigin: 'http://127.0.0.1:49152',
  })
  assert.equal(explicit[0], 'https://dsh.example.com:8443')
  assert.equal(explicit[1], 'http://127.0.0.1:49152')
  // 非法值被跳过、重复值只出现一次。
  const cleaned = endpointCandidates({ endpoint: 'not a url', lastGoodOrigin: 'http://127.0.0.1:8080' })
  assert.equal(cleaned[0], 'http://127.0.0.1:8080')
  assert.equal(cleaned.length, new Set(cleaned).size, '同一个 origin 只能出现一次')
  assert.equal(LAST_GOOD_ORIGIN_KEY, 'lastGoodOrigin')
})

test('manifest：content_scripts 是 http/https + reader.js + document_idle', () => {
  assert.equal(Array.isArray(manifest.content_scripts), true)
  assert.equal(manifest.content_scripts.length, 1)
  const [entry] = manifest.content_scripts
  assert.deepEqual([...entry.matches].sort(), ['http://*/*', 'https://*/*'])
  assert.deepEqual(entry.js, ['reader.js'])
  assert.equal(entry.run_at, 'document_idle')
  assert.equal(entry.all_frames, false)
})

test('manifest：background module + action popup', () => {
  assert.deepEqual(manifest.background, { service_worker: 'background.js', type: 'module' })
  assert.equal(manifest.action.default_popup, 'popup.html')
  assert.equal(manifest.action.default_title, '大肥鱼陪看桥')
})

/** 读 PNG 的 IHDR：签名与宽高必须是真值，防止放一张 1×1 或改名的文件糊弄。 */
const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

function pngInfo(file) {
  const buf = readFileSync(new URL(`../${file}`, import.meta.url))
  assert.ok(buf.subarray(0, 8).equals(PNG_SIG), `${file} 不是 PNG`)
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20), bytes: buf.length }
}

test('manifest：icons / action.default_icon 四档齐全，PNG 真实存在且尺寸对得上', () => {
  const expected = {
    16: 'icons/icon16.png',
    32: 'icons/icon32.png',
    48: 'icons/icon48.png',
    128: 'icons/icon128.png',
  }
  assert.deepEqual(manifest.icons, expected, '顶层 icons 必须四档')
  assert.deepEqual(manifest.action.default_icon, expected, '工具栏按钮要用同一套图标')
  for (const [size, file] of Object.entries(expected)) {
    assert.ok(existsSync(new URL(`../${file}`, import.meta.url)), `${file} 不存在`)
    const { width, height, bytes } = pngInfo(file)
    assert.equal(width, Number(size), `${file} 宽应为 ${size}`)
    assert.equal(height, Number(size), `${file} 高应为 ${size}`)
    assert.ok(bytes > 400, `${file} 只有 ${bytes} 字节，像是空图`)
  }
  const onDisk = readdirSync(new URL('../icons/', import.meta.url)).filter((name) => name.endsWith('.png')).sort()
  assert.deepEqual(onDisk, ['icon128.png', 'icon16.png', 'icon32.png', 'icon48.png'], 'icons/ 里不应多一张或少一张 PNG')
  assert.doesNotMatch(manifestSource, /"icons?\/[^"]*https?:/i, '图标必须是本地文件')
})

/** 解 PNG（只支持本仓库产物：8bit RGBA、非隔行），用来断言「透明底 + 彩色」而不是只看文件名。 */
const PNG_CHANNELS = { 6: 4 } // 只做 RGBA；其他色型直接判失败

function paeth(a, b, c) {
  const p = a + b - c
  const pa = Math.abs(p - a)
  const pb = Math.abs(p - b)
  const pc = Math.abs(p - c)
  if (pa <= pb && pa <= pc) return a
  return pb <= pc ? b : c
}

function decodePng(file) {
  const buf = readFileSync(new URL(`../${file}`, import.meta.url))
  let offset = 8
  let width = 0
  let height = 0
  let bitDepth = 0
  let colorType = 0
  let interlace = 0
  const idat = []
  while (offset < buf.length) {
    const length = buf.readUInt32BE(offset)
    const type = buf.toString('latin1', offset + 4, offset + 8)
    const data = buf.subarray(offset + 8, offset + 8 + length)
    if (type === 'IHDR') {
      width = data.readUInt32BE(0)
      height = data.readUInt32BE(4)
      bitDepth = data[8]
      colorType = data[9]
      interlace = data[12]
    } else if (type === 'IDAT') {
      idat.push(data)
    } else if (type === 'IEND') {
      break
    }
    offset += 12 + length
  }
  assert.equal(bitDepth, 8, `${file} 应为 8bit 通道`)
  assert.equal(interlace, 0, `${file} 不应隔行`)
  const channels = PNG_CHANNELS[colorType]
  assert.ok(channels, `${file} 色型 ${colorType} 不受支持（应为 RGBA）`)

  const raw = inflateSync(Buffer.concat(idat))
  const stride = width * channels
  const pixels = Buffer.alloc(stride * height)
  let pos = 0
  for (let y = 0; y < height; y += 1) {
    const filter = raw[pos]
    pos += 1
    const line = raw.subarray(pos, pos + stride)
    pos += stride
    const row = pixels.subarray(y * stride, (y + 1) * stride)
    const prev = y ? pixels.subarray((y - 1) * stride, y * stride) : null
    for (let i = 0; i < stride; i += 1) {
      const left = i >= channels ? row[i - channels] : 0
      const up = prev ? prev[i] : 0
      const upLeft = prev && i >= channels ? prev[i - channels] : 0
      let value = line[i]
      if (filter === 1) value += left
      else if (filter === 2) value += up
      else if (filter === 3) value += (left + up) >> 1
      else if (filter === 4) value += paeth(left, up, upLeft)
      else assert.equal(filter, 0, `${file} 第 ${y} 行 filter=${filter} 非法`)
      row[i] = value & 0xff
    }
  }
  return { width, height, pixels, channels }
}

test('图标：四档都是透明底的彩色 🐳 emoji 栅格（不是深色底板的自绘图形）', () => {
  for (const size of [16, 32, 48, 128]) {
    const file = `icons/icon${size}.png`
    const png = decodePng(file)
    assert.equal(png.width, size)
    assert.equal(png.height, size)
    const total = size * size
    let transparent = 0
    let opaque = 0
    let dark = 0
    const colors = new Set()
    for (let i = 0; i < total; i += 1) {
      const [r, g, b, a] = [...png.pixels.subarray(i * 4, i * 4 + 4)]
      if (a === 0) {
        transparent += 1
      } else if (a > 200) {
        opaque += 1
        colors.add(`${r},${g},${b}`)
        if (r + g + b < 150) dark += 1
      }
    }

    // 透明底：emoji 有大量留白；旧版深色圆角底板只有 3% 透明
    const clear = transparent / total
    assert.ok(clear > 0.15 && clear < 0.75, `${file} 透明占比 ${clear.toFixed(2)}，不像 emoji 透明底`)
    // 不是深色底板：旧版 70% 像素是 #0B1726 深海色，emoji 几乎没有深色块
    assert.ok(dark / opaque < 0.1, `${file} 有 ${(dark / opaque * 100).toFixed(0)}% 深色像素，像画了底板`)
    // 彩色：emoji 自带青蓝身体 + 白肚皮 + 米色嘴线，绝不是单色剪影
    assert.ok(colors.size >= 24, `${file} 只有 ${colors.size} 种颜色，不像彩色 emoji`)
    for (const [x, y] of [[0, 0], [size - 1, 0], [0, size - 1], [size - 1, size - 1]]) {
      const alpha = png.pixels[(y * size + x) * 4 + 3]
      assert.ok(alpha <= 8, `${file} (${x},${y}) alpha=${alpha}，四角应留白`)
    }
  }

  // 128 档看得最清楚：主体是 Noto 蓝鲸的青蓝色（白鲸旧图标是 #E9F2FF 纯白 + 深蓝底）
  const big = decodePng('icons/icon128.png')
  let whaleBlue = 0
  for (let i = 0; i < big.width * big.height; i += 1) {
    const [r, g, b, a] = [...big.pixels.subarray(i * 4, i * 4 + 4)]
    if (a > 200 && b > g && g > r + 15 && b > 120) whaleBlue += 1
  }
  assert.ok(whaleBlue > 2000, `128 档青蓝色像素只有 ${whaleBlue}，不像 🐳 的颜色`)
})

test('manifest：固定 key 能算出稳定 ID，且 README 写的是同一个', () => {
  const der = Buffer.from(manifest.key, 'base64')
  assert.ok(der.length >= 250, 'RSA-2048 SPKI 的 DER 长度应在 250+ 字节')
  assert.match(ID, /^[a-p]{32}$/)
  assert.equal(ID, 'bolaeincnldjdaimgaadgdmbhicfidaj')
  assert.match(readme, new RegExp(ID))
  assert.match(readme, /占位/)
  assert.doesNotMatch(manifest.key, /bippcbb/, '不得复用上游商店 ID 的公钥')
})

test('文件清单完整，manifest 引用的文件都存在', () => {
  for (const file of [
    'manifest.json',
    'background.js',
    'lib.js',
    'reader.js',
    'popup.html',
    'popup.js',
    'test/payload.test.mjs',
    'test/reader.test.mjs',
    'test/popup.test.mjs',
    'test/manifest.test.mjs',
    'test/permission.test.mjs',
    'test/popup-active-tab.test.mjs',
  ]) {
    assert.ok(existsSync(new URL(`../${file}`, import.meta.url)), `${file} 缺失`)
  }
  for (const file of ['background.js', 'reader.js', 'popup.html', 'popup.js']) {
    assert.ok(read(file).length > 0)
  }
})

test('reader.js：只读 video 的 5 个字段 + fullscreen；唯一的网络请求是同源 ext-token', () => {
  for (const field of ['currentTime', 'duration', 'paused', 'muted', 'playbackRate', 'fullscreenElement']) {
    assert.match(readerCode, new RegExp(field), `缺少 ${field}`)
  }
  assert.match(readerCode, /querySelectorAll\(['"]video['"]\)/)
  assert.match(readerCode, /chrome\.runtime\.sendMessage/)
  assert.doesNotMatch(readerCode, /innerHTML|outerHTML|insertAdjacentHTML|document\.write/)
  assert.doesNotMatch(readerCode, /appendChild|insertBefore|removeChild|createElement|replaceChildren/)
  assert.doesNotMatch(readerCode, /classList\.|setAttribute\(\s*['"]style|\.style\./)
  assert.doesNotMatch(readerCode, /addEventListener|preventDefault|stopPropagation|stopImmediatePropagation/)
  assert.doesNotMatch(readerCode, /requestFullscreen|exitFullscreen/)
  assert.doesNotMatch(readerCode, /chrome\.(debugger|tabs|tabGroups|scripting|cookies|history)/)
  assert.doesNotMatch(readerCode, /document\.cookie|localStorage|sessionStorage/)

  // 0.1.1 唯一的额外网络请求：同源 GET ext-token（带 cookie），且只在 origin 匹配时发。
  const fetches = readerCode.match(/\bfetch\s*\(/g) || []
  assert.equal(fetches.length, 1, 'reader 只允许一个 fetch（自动 token）')
  assert.match(readerCode, /fetch\(EXT_TOKEN_PATH,\s*\{\s*credentials:\s*'include'/)
  assert.match(readerCode, /\/api\/live2d-fatfish\?op=ext-token/)
  assert.match(readerCode, /originOf\(endpoint\)\s*!==\s*pageOrigin/)
  assert.doesNotMatch(readerCode, /XMLHttpRequest|navigator\.sendBeacon|new Image\(/)
  assert.doesNotMatch(readerCode, /fetch\(\s*['"]https?:/)
})

test('background.js：只用冻结契约的路径与请求头，无调试/标签组能力', () => {
  assert.match(backgroundCode, /from '\.\/lib\.js'/)
  assert.match(backgroundCode, /X-FatFish-Ext['"]?\s*:\s*settings\.token/)
  assert.match(backgroundCode, /method:\s*'POST'/)
  assert.match(backgroundCode, /Content-Type':\s*'application\/json'/)
  assert.match(backgroundCode, /canReport|REPORT_INTERVAL_MS/)
  assert.match(backgroundCode, /backoffDelay/)
  assert.doesNotMatch(backgroundCode, /chrome\.(debugger|tabGroups|tabs|scripting|windows|storage\.session)/)
  assert.doesNotMatch(backgroundCode, /<all_urls>|Bearer\s/)
  assert.doesNotMatch(backgroundCode, /['"]token['"]\s*:\s*['"][A-Za-z0-9_-]{16,}/, 'token 不得硬编码')
  assert.doesNotMatch(backgroundCode, /DSH 控制中/)
})

test('background.js：可选 origin 发送前先查运行时授权，未授权不发请求', () => {
  assert.match(backgroundCode, /chrome\.permissions/)
  assert.match(backgroundCode, /permissions\.contains\(\{\s*origins:\s*\[pattern\]\s*\}\)/)
  assert.match(backgroundCode, /permissionPatternForOrigin/)
  assert.match(backgroundCode, /UNAUTHORIZED_HINT/)
  assert.match(backgroundCode, /fetchFailureReason/)
  assert.match(backgroundCode, /fatfish:permission-changed/)
  const denied = backgroundCode.indexOf('if (!granted)')
  const fetchAt = backgroundCode.indexOf('await fetch(')
  assert.ok(denied >= 0 && fetchAt > denied, '权限闸门必须在 fetch 之前')
})

test('background.js：自动 token 只接受 endpoint 同源、且手动 token 优先', () => {
  assert.match(backgroundCode, /message\.type === 'fatfish:endpoint'/)
  assert.match(backgroundCode, /message\.kind === 'ext-token'|message\.type === 'fatfish:ext-token'/)
  assert.match(backgroundCode, /isPlausibleExtToken\(token\)/)
  assert.match(backgroundCode, /origin-mismatch/)
  assert.match(backgroundCode, /endpoint-mismatch/)
  assert.match(backgroundCode, /tokenSource === 'manual'/)
  assert.match(backgroundCode, /tokenSource: 'auto'/)
  assert.match(backgroundCode, /X-FatFish-Ext/)
})

test('第 3 方资源：popup 不引远程 CSS/JS/字体/图片，也不自己发请求', () => {
  assert.doesNotMatch(popupHtml, /(src|href)\s*=\s*["']https?:/i)
  assert.doesNotMatch(popupHtml, /@import|url\(\s*["']?https?:/i)
  assert.doesNotMatch(popupHtml, /cdn\.|googleapis|fonts\.gstatic/i)
  const scriptTags = popupHtml.match(/<script\b[^>]*>/gi) || []
  assert.equal(scriptTags.length, 1, '只允许一个脚本标签')
  assert.match(scriptTags[0], /type="module"/)
  assert.match(scriptTags[0], /src="popup\.js"/)
  assert.match(popupCode, /from '\.\/lib\.js'/)
  assert.doesNotMatch(popupCode, /fetch\(|XMLHttpRequest|https?:\/\//)
  // activeTab 已够读当前标签页 URL；不得申请 tabs、更不得用 debugger/tabGroups。
  assert.doesNotMatch(popupCode, /chrome\.(debugger|tabGroups)/)
  assert.doesNotMatch(popupCode, /chrome\.tabs\.(create|update|remove|move|reload|captureVisibleTab|executeScript)/)
  assert.match(popupCode, /chrome\.tabs\.query\(\{\s*active:\s*true,\s*currentWindow:\s*true\s*\}\)/)
  // 0.1.1：只有一个接口地址输入，不再有 host/port 分段。
  assert.match(popupHtml, /接口地址/)
  assert.match(popupHtml, /用当前 DSH 页面/)
  assert.match(popupHtml, /origin 完全一致/, '必须提示 endpoint 与 DSH 页面 origin 一致才自动取 token')
  assert.match(popupHtml, /手动粘贴扩展 token/, 'origin 不一致时的兜底要写清楚')
  assert.match(popupHtml, /扩展 token（可留空自动获取）/)
  assert.match(popupHtml, /清除已保存 token/)
  assert.doesNotMatch(popupCode, /ui\.port|composeEndpoint|endpointForForm/)
  assert.match(popupCode, /parseEndpointInput/)
  assert.match(popupCode, /fillFromActiveTab/)
  assert.match(popupCode, /STATUS_TIMEOUT_MS = 1500/)
  assert.match(popupCode, /statusTimeoutView/)
  assert.match(popupHtml, /最近成功/)
  assert.match(popupHtml, /最近失败/)
  assert.match(popupHtml, /上报开关/)
})

test('popup.js：ES module 语法可解析（0.1.0 的顶层 await 语法错误不再出现）', () => {
  // 0.1.0 的 popup.js 在非 async 箭头函数里 await，整个模块解析失败 → popup 全死。
  // 这里用 node 自己的解析器验一遍，避免再发一个「测试全绿但弹窗打不开」的版本。
  execFileSync(process.execPath, ['--input-type=module', '--check'], {
    input: popupSource,
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  execFileSync(process.execPath, ['--input-type=module', '--check'], {
    input: backgroundSource,
    stdio: ['pipe', 'pipe', 'pipe'],
  })
})

test('README：整条链接 / 自动 token / 权限 / 验收 / 打包 / 图标 都写到了', () => {
  for (const keyword of [
    '接口地址',
    '整条',
    '自动获取',
    'Web 登录 token',
    '扩展 token',
    'X-FatFish-Ext',
    '权限',
    '验收',
    '1Hz',
    'devtools',
    'zip',
    'key',
    'host_permissions',
    'node --test',
    '加载已解压',
    'IPv6',
    '授权',
  ]) {
    assert.match(readme, new RegExp(keyword, 'i'), `README 缺少 ${keyword}`)
  }
  assert.match(readme, /0\.2\.0/, 'README 应记录 0.2.0 版本号')
  assert.match(readme, /##\s*图标/, 'README 缺少「图标」一节')
  for (const file of ['icons/icon16.png', 'icons/icon32.png', 'icons/icon48.png', 'icons/icon128.png']) {
    assert.ok(readme.includes(file), `README 图标一节缺少 ${file}`)
  }
  // 0.1.3 起图标是系统 🐳 emoji 栅格化：README 必须说清楚，别再把手绘当卖点
  assert.match(readme, /🐳/, 'README 应说明图标就是 🐳 emoji')
  assert.match(readme, /Noto Color Emoji/, 'README 应写明渲染用的系统 emoji 字体')
  assert.match(readme, /不[再]?自绘/, 'README 应点明图标不再自绘')
  assert.match(readme, /不建标签组|无标签组|标签组/)
  assert.doesNotMatch(readme, /bippcbb/)
})

test('lib.js：契约路径只在 lib 里定义一次', () => {
  assert.match(libSource, /'\/desktop\/live2d\/video'/)
  assert.match(libSource, /'\/api\/live2d-fatfish\?op=ext-token'/)
  assert.match(libSource, /X-FatFish-Ext/)
  assert.doesNotMatch(libCode, /chrome\.|document\.|window\./)
})

/* ------------------------------------------------------------------ */
/* background 接线：最小 chrome 桩 + 假 fetch，验证契约 POST、退避、自动 token */

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function installChromeStub(initial) {
  const store = { ...initial }
  const messageListeners = []
  const changeListeners = []
  globalThis.chrome = {
    runtime: {
      id: 'test-extension-id',
      onMessage: { addListener: (fn) => messageListeners.push(fn) },
    },
    storage: {
      local: {
        async get(keys) {
          const wanted = Array.isArray(keys) ? keys : typeof keys === 'string' ? [keys] : Object.keys(keys || {})
          const out = {}
          for (const key of wanted) if (Object.hasOwn(store, key)) out[key] = store[key]
          return out
        },
        async set(values) {
          Object.assign(store, values)
        },
      },
      onChanged: { addListener: (fn) => changeListeners.push(fn) },
    },
  }
  return { store, messageListeners, changeListeners }
}

/**
 * background.js 是单例模块：listener 只在首次 import 时注册。
 * 两个接线测试共用一个 chrome 桩 / 一个 listener，避免第二次 import 拿到空数组。
 */
const bg = { stub: null, listener: null, fetchMode: 'ok', calls: [] }

test.before(async () => {
  bg.stub = installChromeStub({
    endpoint: 'http://127.0.0.1:8080',
    token: 'stub-token-please-change',
    enabled: true,
  })
  globalThis.fetch = async (url, options) => {
    bg.calls.push({ url, options })
    if (bg.fetchMode === 'fail') return { ok: false, status: 401 }
    return { ok: true, status: 204 }
  }
  await import('../background.js')
  bg.listener = bg.stub.messageListeners[0]
})

test.after(() => {
  delete globalThis.chrome
})

test('background 接线：契约 POST + 1Hz 节流 + 401 退避 + 成功重置', async () => {
  const { stub, listener } = bg
  const calls = bg.calls
  assert.equal(stub.messageListeners.length, 1, '注册了 onMessage')
  assert.equal(stub.changeListeners.length, 1, '注册了 storage.onChanged')

  const report = (tabId, extra = {}) => listener(
    {
      type: 'fatfish:report',
      url: 'https://example.com/watch?v=1',
      title: '页面标题',
      video: { currentTime: 1.5, duration: 10, paused: false, muted: false, playbackRate: 1 },
      fullscreen: true,
      ...extra,
    },
    { tab: { id: tabId, url: 'https://example.com/watch?v=1', title: '标签页标题' } },
    () => {},
  )

  report(7)
  await sleep(25)
  assert.equal(calls.length, 1, '首条上报')
  const [{ url, options }] = calls
  assert.equal(url, 'http://127.0.0.1:8080/desktop/live2d/video')
  assert.equal(options.method, 'POST')
  assert.equal(options.headers['Content-Type'], 'application/json')
  assert.equal(options.headers['X-FatFish-Ext'], 'stub-token-please-change')
  const body = JSON.parse(options.body)
  assert.deepEqual(Object.keys(body), [
    'url',
    'title',
    'currentTime',
    'duration',
    'paused',
    'muted',
    'playbackRate',
    'fullscreen',
    'at',
  ])
  assert.equal(body.url, 'https://example.com/watch?v=1')
  assert.equal(body.title, '页面标题')
  assert.equal(body.fullscreen, true)
  assert.equal(body.currentTime, 1.5)
  // 成功一次就记住这个 origin：换端口后可以零配置找回（H16）。
  assert.equal(stub.store[LAST_GOOD_ORIGIN_KEY], 'http://127.0.0.1:8080', '成功后写回 lastGoodOrigin')

  // 同一 tab 立刻再来一条：1Hz 节流，不发
  report(7)
  await sleep(15)
  assert.equal(calls.length, 1, '同一 tab 1 秒内只发一次')

  // 换 tab：可以发；改成 401，进入退避
  bg.fetchMode = 'fail'
  report(8)
  await sleep(25)
  assert.equal(calls.length, 2)

  // 退避期内（1s）任何 tab 都不发
  report(9)
  await sleep(15)
  assert.equal(calls.length, 2, '失败后退避闸门生效')

  const failedStatus = await new Promise((resolve) => {
    assert.equal(listener({ type: 'fatfish:status' }, {}, resolve), true)
  })
  assert.equal(failedStatus.type, 'fatfish:status')
  assert.equal(failedStatus.status.failures, 1)
  assert.equal(failedStatus.status.lastError, 'HTTP 401')
  assert.equal(failedStatus.settings.tokenSet, true)
  assert.equal(failedStatus.endpointCheck.ok, true)

  // token 变更 → 重置退避；恢复成功 → 失败计数清零
  bg.fetchMode = 'ok'
  stub.changeListeners[0]({ token: { oldValue: 'x', newValue: 'stub-token-please-change' } }, 'local')
  await sleep(25)
  report(10)
  await sleep(25)
  assert.equal(calls.length, 3, '重置后立即重试')
  const recovered = await new Promise((resolve) => listener({ type: 'fatfish:status' }, {}, resolve))
  assert.equal(recovered.status.failures, 0)
  assert.equal(recovered.status.lastError, '')
  assert.ok(recovered.status.lastOkAt > 0)
})

test('background 接线：endpoint 查询 + ext-token 同源校验 + 手动 token 优先', async () => {
  const { stub, listener } = bg
  const ask = (message, sender = {}) => new Promise((resolve) => {
    assert.equal(listener(message, sender, resolve), true, '异步消息应返回 true')
  })

  // 1) reader 问 endpoint：只回 origin，不回 token
  const endpointReply = await ask({ type: 'fatfish:endpoint' }, {})
  assert.equal(endpointReply.type, 'fatfish:endpoint')
  assert.equal(endpointReply.endpoint, 'http://127.0.0.1:8080')
  assert.equal(endpointReply.origin, 'http://127.0.0.1:8080')
  assert.equal(Object.hasOwn(endpointReply, 'token'), false)

  // 2) 页面 origin 与消息声明不一致 → 拒绝
  const mismatched = await ask(
    { type: 'fatfish:ext-token', kind: 'ext-token', token: 'A'.repeat(43), origin: 'http://127.0.0.1:8080' },
    { tab: { id: 3, url: 'https://evil.example/' } },
  )
  assert.equal(mismatched.ok, false)
  assert.equal(mismatched.reason, 'origin-mismatch')

  // 3) 页面 origin 合法但与当前 endpoint 不同 → 拒绝
  const wrongEndpoint = await ask(
    { kind: 'ext-token', token: 'A'.repeat(43), origin: 'https://dsh.example.com:8443' },
    { tab: { id: 4, url: 'https://dsh.example.com:8443/win?token=x' } },
  )
  assert.equal(wrongEndpoint.ok, false)
  assert.equal(wrongEndpoint.reason, 'endpoint-mismatch')

  // 4) 非法 token 长度 → 拒绝
  const invalid = await ask(
    { kind: 'ext-token', token: 'short', origin: 'http://127.0.0.1:8080' },
    { tab: { id: 5, url: 'http://127.0.0.1:8080/?token=web' } },
  )
  assert.equal(invalid.ok, false)
  assert.equal(invalid.reason, 'token-invalid')

  // 5) 同源 + 合法 token，但已有手动 token（0.1.0 遗留无 tokenSource → 手动）
  const ignored = await ask(
    { kind: 'ext-token', token: 'B'.repeat(43), origin: 'http://127.0.0.1:8080' },
    { tab: { id: 6, url: 'http://127.0.0.1:8080/?token=web-login' } },
  )
  assert.equal(ignored.ok, true)
  assert.equal(ignored.saved, false)
  assert.equal(ignored.ignored, 'manual-token')
  assert.equal(stub.store.token, 'stub-token-please-change', '手动 token 不得被自动值覆盖')

  // 6) 清空手动 token、切回 auto → 同源 token 落盘并立即生效
  stub.store.token = ''
  stub.store.tokenSource = 'auto'
  stub.changeListeners[0]({ token: { oldValue: 'stub-token-please-change', newValue: '' } }, 'local')
  await sleep(20)
  const saved = await ask(
    { kind: 'ext-token', token: 'C'.repeat(43), origin: 'http://127.0.0.1:8080' },
    { tab: { id: 7, url: 'http://127.0.0.1:8080/?token=web-login' } },
  )
  assert.equal(saved.ok, true)
  assert.equal(saved.saved, true)
  assert.equal(stub.store.token, 'C'.repeat(43))
  assert.equal(stub.store.tokenSource, 'auto')

  const after = await new Promise((resolve) => listener({ type: 'fatfish:status' }, {}, resolve))
  assert.equal(after.settings.tokenSet, true)
  assert.equal(after.settings.tokenSource, 'auto', '状态应立刻反映已自动获取 token')

  // 7) 同一个 token 再来一次：不重复写盘
  const again = await ask(
    { kind: 'ext-token', token: 'C'.repeat(43), origin: 'http://127.0.0.1:8080' },
    { tab: { id: 7, url: 'http://127.0.0.1:8080/?token=web-login' } },
  )
  assert.equal(again.saved, false)
  assert.equal(again.ignored, 'unchanged')
})
