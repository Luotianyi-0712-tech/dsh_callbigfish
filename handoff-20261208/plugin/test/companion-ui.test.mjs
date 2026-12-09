/**
 * 陪伴 2.0 · 通话页 / 陪伴设置页 的纯函数 + 源码契约。
 *
 * 这里钉住三件事：
 *   1. 状态机（connecting → iris[glitch+reveal] → live）与计时文案只读宿主时钟；
 *   2. 镜头/设置图标是内联 SVG；大肥鱼本体是系统 emoji 🐳，不再手画剪影；
 *   3. 通话页零设置、设置页分区齐全、普通会话行内不再有电话按钮。
 *
 * Run: node --test test/companion-ui.test.mjs
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import {
  CALL_FLOOR_MS,
  CALL_FLOOR_REDUCED_MS,
  CALL_GLITCH_MS,
  CALL_IRIS_MS,
  CALL_REVEAL_MS,
  CALL_STAGE_CSS,
  COMPANION_CSS,
  ICONS,
  MOTION,
  PASSION_TIERS,
  SPEECH_GAP_PRESETS,
  PAIRING_POLL_INTERVAL_MS,
  SETTINGS_SECTION_IDS,
  SettingsIcon,
  TOKENS,
  VideoCallIcon,
  WHALE_ICON,
  WhaleMark,
  badgeFor,
  callBarLabel,
  callBarTimerText,
  callButtonFor,
  callPhaseDataset,
  conversationTargetOf,
  callPhaseFor,
  callStatusText,
  connectingFloorMs,
  dndStaleLabel,
  gapRemainingSeconds,
  holdIrisPhase,
  ignoredMinutesLeft,
  menuActionFor,
  muteIsActive,
  muteRemainingText,
  pairedDeviceRows,
  pairingCountdown,
  passionTierFor,
  pendingPairRows,
  prefersReducedMotion,
  quietHoursLines,
  quietLine,
  recordLine,
  relativeTime,
  screenToggleHint,
  screenToggleLabel,
  speechGapSeconds,
  silentReasonText,
} from '../src/companion-ui.js'
import * as COMPANION_UI from '../src/companion-ui.js'

import { readSourceTree, sourceRegion } from './_source-tree.mjs'

// companion-ui.js becomes a facade over src/companion/ui/, client.js a facade
// over src/stage-app/ and routes.js one over src/host/. Reading the *trees* keeps
// "this copy/testid appears once" assertions valid across a pure split.
const UI_TREE = readSourceTree(['src/companion-ui.js', 'src/companion/ui'])
const UI_SRC = UI_TREE.text
const CLIENT_SRC = readSourceTree(['src/client.js', 'src/stage-app']).text
const ROUTES_SRC = readSourceTree(['routes.js', 'src/host']).text
const SESSION_SRC = readSourceTree(['src/session-status.js']).text

const EMOJI = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}\u{2B00}-\u{2BFF}]/u
// Both pages move to src/companion/ui/pages/; sourceRegion() slices inside the
// file that declares the function (and stops at the next export if the closing
// marker moved to another module), so the page-scoped assertions stay scoped.
const CALL_PAGE_SRC = sourceRegion(UI_TREE, 'export function CallPanelPage', 'export const SETTINGS_SECTION_IDS')
const SETTINGS_PAGE_SRC = sourceRegion(UI_TREE, 'export function CompanionSettingsPage')

/* ------------------------------------------------------------------ */
/* Private components: render the real body without React              */
/* ------------------------------------------------------------------ */

/**
 * CallBar / EmptyCallState are module-private and React is null in Node, so the
 * old test sliced CallBar out of the file and asserted byte order. That slice is
 * meaningless once the component lives in another module. Instead, evaluate the
 * real function body with a virtual `el()` factory: assertions then check the
 * element tree CallBar would render.
 */
function renderPrivateComponent(name, endMarker, props) {
  const region = sourceRegion(UI_TREE, 'function ' + name + '(', endMarker)
  const stub = () => undefined
  Object.defineProperties(stub, {
    toString: { value: () => '' },
    valueOf: { value: () => '' },
  })
  const scope = new Proxy(Object.create(null), {
    has: () => true,
    get(target, key) {
      if (key === Symbol.unscopables) return undefined
      if (key === 'el') {
        return (type, attrs, ...children) => ({ type, props: attrs || {}, children: children.flat(Infinity) })
      }
      if (key === 'undefined') return undefined
      if (typeof key === 'string' && key in globalThis) return globalThis[key]
      return stub
    },
  })
  const factory = new Function('scope', 'with (scope) { return (' + region + ') }')
  return factory(scope)(props)
}

function collectElements(node, out = []) {
  if (!node || typeof node !== 'object') return out
  if (Array.isArray(node)) {
    for (const child of node) collectElements(child, out)
    return out
  }
  if (node.type !== undefined) {
    out.push(node)
    for (const child of node.children || []) collectElements(child, out)
  }
  return out
}

function elementsWithTestId(tree, testId) {
  return collectElements(tree).filter(node => node.props && node.props['data-testid'] === testId)
}
function status(overrides = {}) {
  return {
    status: 'ok',
    bound: true,
    session: { sessionId: 'ses-a', title: '修打包脚本', hostId: 'luo-test' },
    catalog: null,
    call: { state: 'idle', since: null, durationMs: 0, sessionId: null },
    missed: 0,
    at: 1,
    error: null,
    ...overrides,
  }
}

/* ------------------------------------------------------------------ */
/* 设计令牌 + 动效                                                     */
/* ------------------------------------------------------------------ */

test('设计令牌与动效时长是冻结的那一套', () => {
  assert.equal(TOKENS.abyss, '#071019')
  assert.equal(TOKENS.deep, '#0B1726')
  assert.equal(TOKENS.surface, '#101F31')
  assert.equal(TOKENS.line, 'rgba(255,255,255,.09)')
  assert.equal(TOKENS.text, '#E9F2FF')
  assert.equal(TOKENS.muted, '#8FA9C6')
  assert.equal(TOKENS.signal, '#57D7F2')
  assert.equal(TOKENS.live, '#FF5C7A')
  assert.equal(TOKENS.ok, '#3DDC84')
  assert.deepEqual({ ...MOTION }, { hover: 120, panel: 220, iris: 1100, ring: 1200 })
  assert.equal(CALL_FLOOR_MS, 1500)
  assert.equal(CALL_FLOOR_REDUCED_MS, 300)
  assert.equal(CALL_GLITCH_MS, 620)
  assert.equal(CALL_REVEAL_MS, 480)
  assert.ok(CALL_GLITCH_MS >= 500 && CALL_GLITCH_MS <= 800, '信号条纹乱码 500–800ms')
  assert.equal(CALL_IRIS_MS, MOTION.iris)
  assert.equal(CALL_IRIS_MS, CALL_GLITCH_MS + CALL_REVEAL_MS)
  assert.ok(CALL_FLOOR_MS >= 1400 && CALL_FLOOR_MS <= 1800, '连接期 1.4–1.8s')
})

/* ------------------------------------------------------------------ */
/* 图标 / 大肥鱼本体                                                    */
/* ------------------------------------------------------------------ */

test('侧边栏镜头图标仍是内联 SVG；大肥鱼本体改成系统 🐳', () => {
  assert.equal(ICONS.videoCall.viewBox, '0 0 24 24')
  assert.equal(ICONS.videoCall.strokeWidth, 1.7)
  assert.equal(ICONS.videoCall.fill, 'none')
  assert.deepEqual(ICONS.videoCall.parts.map(part => part.tag), ['rect', 'path'])
  // 圆角机身
  assert.equal(ICONS.videoCall.parts[0].attrs.rx, 3.5)
  assert.equal(ICONS.videoCall.parts[0].attrs.width, 12)
  // 右侧三角镜头
  assert.match(ICONS.videoCall.parts[1].attrs.d, /^M14\.5 10\.4/)
  assert.match(ICONS.videoCall.parts[1].attrs.d, /v10\.8/)

  for (const name of ['videoCall', 'sliders']) {
    const icon = ICONS[name]
    assert.equal(icon.viewBox, '0 0 24 24', `${name} uses the 24 grid`)
    assert.ok(!EMOJI.test(JSON.stringify(icon)), `${name} must not embed an emoji`)
  }
  assert.equal(ICONS.sliders.strokeWidth, 1.7)
  // 手画鲸鱼剪影删干净：不再有 whale 图标数据。
  assert.equal(ICONS.whale, undefined)
  assert.ok(!UI_SRC.includes('M2.7 15.1'), '手画鲸鱼 path 必须删掉')

  assert.equal(typeof VideoCallIcon, 'function')
  assert.equal(typeof SettingsIcon, 'function')
  assert.equal(typeof WhaleMark, 'function')

  // H28: WhaleMark 画的是内联 SVG，不再依赖系统 emoji 字体（三平台同形）。
  assert.equal(COMPANION_UI.WHALE_GLYPH, undefined, 'emoji 常量必须删掉')
  assert.equal(COMPANION_UI.WHALE_EMOJI_FONT, undefined, 'emoji 字体栈必须删掉')
  assert.equal(WHALE_ICON.viewBox, '0 0 24 24')
  assert.ok(WHALE_ICON.fills.length >= 2, '身体 + 尾鳍')
  assert.ok(WHALE_ICON.strokes.length >= 1, '喷水线条')
  assert.ok(!EMOJI.test(JSON.stringify(WHALE_ICON)), '图标里不许有 emoji')
  // 身体轮廓里的第二个子路径是眼睛挖孔（evenodd），不是贴图。
  assert.match(WHALE_ICON.fills[0].d, /a1\.1 1\.1/)
  assert.equal(WHALE_ICON.fills[0].fillRule, 'evenodd')
  const whaleMark = sourceRegion(UI_TREE, 'export function WhaleMark', (text, start) => text.indexOf('/*', start + 10))
  assert.match(whaleMark, /el\('svg'/)
  assert.match(whaleMark, /data-fatfish-whale': 'svg'/)
  assert.match(whaleMark, /width: size/)
  assert.match(whaleMark, /height: size/)
  assert.match(whaleMark, /WHALE_ICON/)
  assert.ok(!whaleMark.includes('fontSize'), '不再用字号决定大小')
  assert.ok(!whaleMark.includes("el('span'"), '不再是 emoji 字体 span')
  assert.ok(!EMOJI.test(whaleMark), 'WhaleMark 源码里不许有 emoji')
  // 绑定色走 currentColor/color 参数，徽标 11px 与空态 72px 都受益。
  assert.match(whaleMark, /color = 'currentColor'/)
  // 两处调用点保持原尺寸：空态 72 / 侧栏徽标 11。
  assert.match(UI_SRC, /el\(WhaleMark, \{ size: 72 \}\)/)
  assert.match(UI_SRC, /el\(WhaleMark, \{ size: 11, color: TOKENS\.signal \}\)/)

  // CallPanelIcon 组件本体只画 SVG + 状态点，不再用 🐟/📞 当图标。
  const panelIcon = sourceRegion(UI_TREE, 'export function CallPanelIcon', 'export function CompanionSettingsIcon')
  assert.match(panelIcon, /VideoCallIcon/)
  assert.match(panelIcon, /data-fatfish-dot/)
  assert.ok(!panelIcon.includes('🐟'))
  assert.ok(!panelIcon.includes('📞'))
  assert.ok(!EMOJI.test(panelIcon))
  // 设置页图标同样走 SVG。
  const settingsIcon = sourceRegion(UI_TREE, 'export function CompanionSettingsIcon', 'P3-A · extension token row')
  assert.match(settingsIcon, /SettingsIcon/)
  assert.ok(!EMOJI.test(settingsIcon))
  // stroke 属性在渲染器里统一成 round cap/join。
  assert.match(UI_SRC, /strokeLinecap: icon\.strokeWidth \? 'round'/)
  assert.match(UI_SRC, /strokeLinejoin: icon\.strokeWidth \? 'round'/)
})

/* ------------------------------------------------------------------ */
/* 通话页状态机                                                         */
/* ------------------------------------------------------------------ */

test('callPhaseFor：connecting 至少 1500ms，随后 iris 1100ms（乱码+成体）才 live', () => {
  assert.equal(callPhaseFor({ bound: false }), 'empty')
  assert.equal(callPhaseFor({ bound: true, hostState: 'active' }), 'live', '进页已在通话 → 直接 live')
  assert.equal(callPhaseFor({ bound: true, hostState: 'idle', startedAt: 1000, now: 1500 }), 'connecting')
  // 宿主已经 active 也要等本地 floor 走完（1000 + 1500 = 2500）
  assert.equal(callPhaseFor({ bound: true, hostState: 'active', startedAt: 1000, now: 2490 }), 'connecting')
  assert.equal(callPhaseFor({ bound: true, hostState: 'active', startedAt: 1000, now: 2500 }), 'iris')
  assert.equal(callPhaseFor({ bound: true, hostState: 'active', startedAt: 1000, now: 3590 }), 'iris')
  assert.equal(callPhaseFor({ bound: true, hostState: 'active', startedAt: 1000, now: 3600 }), 'live')
  // 来电先接听
  assert.equal(callPhaseFor({ bound: true, hostState: 'ringing', startedAt: 0, now: 5000 }), 'connecting')
  // 很久没接通
  assert.equal(callPhaseFor({ bound: true, hostState: 'idle', startedAt: 1000, now: 12_900 }), 'connecting')
  assert.equal(callPhaseFor({ bound: true, hostState: 'idle', startedAt: 1000, now: 13_000 }), 'timeout')
  // 挂断后粘住
  assert.equal(callPhaseFor({ bound: true, hostState: 'ended', startedAt: 1000, now: 90_000 }), 'ended')
  // 「再打一次」：宿主还停在 ended 的 2s 宽容窗内仍是 connecting
  assert.equal(
    callPhaseFor({ bound: true, hostState: 'ended', startedAt: 1000, restartedAt: 90_000, now: 90_500 }),
    'connecting',
  )
  assert.equal(
    callPhaseFor({ bound: true, hostState: 'ended', startedAt: 1000, restartedAt: 90_000, now: 93_000 }),
    'ended',
  )
})

test('holdIrisPhase：宿主提早 active 也要把接通特效放完，reduced 直接瞬切', () => {
  assert.equal(holdIrisPhase('connecting', { now: 1 }), 'connecting')
  assert.equal(holdIrisPhase('live', {}), 'live')
  // 没记到 iris 起点（例如进页已在通话）→ 不硬撑，直接 live
  assert.equal(holdIrisPhase('live', { irisStartedAt: 0, now: 5000 }), 'live')
  assert.equal(holdIrisPhase('live', { irisStartedAt: 1000, now: 1500 }), 'iris')
  assert.equal(holdIrisPhase('live', { irisStartedAt: 1000, now: 2099 }), 'iris')
  assert.equal(holdIrisPhase('live', { irisStartedAt: 1000, now: 2100 }), 'live')
  assert.equal(holdIrisPhase('live', { irisStartedAt: 1000, now: 1200, reducedMotion: true }), 'live')
})

test('prefers-reduced-motion 把 connecting 地板降到 300ms，并跳过 iris', () => {
  assert.equal(prefersReducedMotion(null), false)
  assert.equal(prefersReducedMotion({ matchMedia: () => ({ matches: true }) }), true)
  assert.equal(prefersReducedMotion({ matchMedia: () => ({ matches: false }) }), false)
  assert.equal(prefersReducedMotion({ matchMedia: () => { throw new Error('no matchMedia') } }), false)
  assert.equal(connectingFloorMs(false), 1500)
  assert.equal(connectingFloorMs(true), 300)
  const floor = connectingFloorMs(true)
  assert.equal(callPhaseFor({ bound: true, hostState: 'active', startedAt: 1000, now: 1250, floorMs: floor }), 'connecting')
  assert.equal(callPhaseFor({ bound: true, hostState: 'active', startedAt: 1000, now: 1310, floorMs: floor }), 'iris')
  // reduced 下 irisMs = 0：地板一到就是 live（瞬切，不播条纹）。
  assert.equal(callPhaseFor({ bound: true, hostState: 'active', startedAt: 1000, now: 1310, floorMs: floor, irisMs: 0 }), 'live')
})

test('callPhaseDataset：connecting 藏舞台，iris / live 交给接通特效与常态', () => {
  assert.equal(callPhaseDataset('connecting'), 'connecting')
  assert.equal(callPhaseDataset('iris'), 'active')
  assert.equal(callPhaseDataset('live'), 'active')
  assert.equal(callPhaseDataset('empty'), '')
  assert.equal(callPhaseDataset('ended'), '')
  assert.equal(callPhaseDataset('timeout'), '')
})

test('通话计时只读宿主 since/durationMs，且是 tabular 数字', () => {
  assert.equal(callBarTimerText({ state: 'active', since: 1_000_000, durationMs: 0 }, { now: 1_003_000 }), '00:03')
  assert.equal(callBarTimerText({ state: 'active', since: 1_000_000, durationMs: 723_000 }, { now: 1_724_000 }), '12:04')
  assert.equal(callBarTimerText({ state: 'ended', since: 1_000_000, durationMs: 723_000 }), '12:03')
  assert.equal(callBarTimerText({ state: 'idle', durationMs: 0 }), '00:00')
  assert.equal(callBarLabel({ state: 'active' }), '通话中')
  assert.equal(callBarLabel({ state: 'ended' }), '已挂断')
  assert.equal(callBarLabel({ state: 'missed' }), '未接来电')
  assert.equal(callBarLabel({ state: 'ringing' }), '来电')
  assert.match(UI_SRC, /fontVariantNumeric: 'tabular-nums'/)
  assert.match(UI_SRC, /live2d-call-timer/)
})

test('徽标只给已绑定会话；通话状态不外泄到会话行', () => {
  assert.equal(badgeFor(null, 'ses-a'), null)
  assert.equal(badgeFor(status(), 'ses-a'), 'companion')
  assert.equal(badgeFor(status(), 'ses-b'), null)
  assert.equal(badgeFor(status({ bound: false, session: null }), 'ses-a'), null)
  const active = status({ call: { state: 'active', since: 1, durationMs: 2, sessionId: 'ses-a' } })
  assert.equal(badgeFor(active, 'ses-a'), 'companion')
})

test('会话菜单：只有陪伴会话能呼叫，其它会话改为「让她读这条聊天」', () => {
  assert.deepEqual(menuActionFor(status(), 'ses-a'), { kind: 'start', text: '开始陪伴通话' })
  assert.deepEqual(menuActionFor(status(), 'ses-b'), { kind: 'bind', text: '让她读这条聊天' })
  const active = status({ call: { state: 'active', since: 1, durationMs: 2, sessionId: 'ses-a' } })
  assert.deepEqual(menuActionFor(active, 'ses-a'), { kind: 'end', text: '挂断通话' })
  assert.equal(menuActionFor(active, 'ses-b').kind, 'none')
  assert.equal(menuActionFor(status({ bound: false, session: null }), 'ses-b').kind, 'bind')
})

test('状态文案 / 历史行 / 桌面按钮沿用宿主状态', () => {
  assert.equal(callStatusText(status(), { now: 1000 }), '陪伴中 · 空闲')
  assert.equal(callStatusText(status({ bound: false, session: null }), { now: 1000 }), '未绑定会话')
  assert.equal(callStatusText(status({ call: { state: 'ringing', since: 1, durationMs: 0, sessionId: 'ses-a' } })), '她打来了…')
  assert.equal(
    callStatusText(status({ call: { state: 'active', since: 1_000_000, durationMs: 0, sessionId: 'ses-a' } }), { now: 1_003_000 }),
    '通话中 00:03',
  )
  assert.equal(
    callStatusText(status({ call: { state: 'ended', since: 1_000_000, durationMs: 723_000, sessionId: 'ses-a' } })),
    '刚结束 · 12:03 · 已记录',
  )
  assert.deepEqual(callButtonFor(status()), { kind: 'start', text: '开始陪伴通话' })
  assert.deepEqual(
    callButtonFor(status({ call: { state: 'active', since: 1, durationMs: 2, sessionId: 'ses-a' } })),
    { kind: 'end', text: '挂断通话' },
  )
  assert.ok(!EMOJI.test(JSON.stringify(callButtonFor(status()))))

  const now = 1_700_000_000_000
  assert.equal(relativeTime(0, { now }), '')
  assert.equal(relativeTime(now - 5_000, { now }), '刚刚')
  assert.equal(relativeTime(now - 8 * 60_000, { now }), '8 分钟前')
  assert.equal(relativeTime(now - 26 * 60 * 60_000, { now }), '1 天前')
  const line = recordLine({ callId: 'c-1', sessionId: 'ses-a', durationMs: 723_000, endedAt: now - 8 * 60_000, missed: true }, { now })
  assert.match(line, /8 分钟前/)
  assert.match(line, /12:03/)
  assert.match(line, /未接/)
})

/* ------------------------------------------------------------------ */
/* 通话页：电话，不是控制台                                             */
/* ------------------------------------------------------------------ */

test('通话页自动开呼、零设置、未绑定给鲸鱼空态', () => {
  // 真实导出锚点（比源码字面量更强：门面/分文件后仍成立）
  assert.equal(typeof COMPANION_UI.CallPanelPage, 'function', 'CallPanelPage is exported')
  assert.match(CALL_PAGE_SRC, /poll\.startCall\(\)/)
  assert.match(CALL_PAGE_SRC, /status\.bound !== true/)
  assert.match(UI_SRC, /正在接通 大肥鱼…/)
  assert.match(UI_SRC, /已接通/)
  assert.match(UI_SRC, /挂断/)
  assert.match(UI_SRC, /打开会话/)
  assert.match(UI_SRC, /去挑一条会话/)
  assert.match(UI_SRC, /WhaleMark/)
  assert.match(UI_SRC, /WHALE_ICON/)
  assert.match(CALL_PAGE_SRC, /data-fatfish-call-phase/)
  for (const forbidden of [
    'live2d-model-select',
    'live2d-effort-select',
    'live2d-pairing',
    'live2d-ext-token',
    'live2d-screen-toggle',
    'PairingPanel',
    'ExtensionTokenRow',
    'ScreenToggleRow',
    '配对的设备',
    '扩展 token',
    '模型',
    '看屏幕开关',
  ]) {
    assert.ok(!CALL_PAGE_SRC.includes(forbidden), `通话页不该出现「${forbidden}」`)
  }
})

test('通话页：接通前藏鱼 → 鱼本体信号条纹乱码 → 在桌宠位置成体', () => {
  assert.match(UI_SRC, /dataset\.fatfishCall = key/)
  assert.match(CALL_PAGE_SRC, /playCallFx\(\{ reducedMotion: reduced \}\)/)
  assert.match(CALL_STAGE_CSS, /#live2d-fatfish-stage/)
  assert.match(CALL_STAGE_CSS, /html\[data-fatfish-call="connecting"\]/)
  assert.match(CALL_STAGE_CSS, /opacity:0!important/)
  // 乱码段：横条 + 扫描线 + 红青色散 + 左右抖动，全在鱼本体上。
  assert.match(CALL_STAGE_CSS, /@keyframes fatfish-call-glitch/)
  assert.match(CALL_STAGE_CSS, /clip-path:inset\(47% 0 47% 0\)/)
  assert.match(CALL_STAGE_CSS, /drop-shadow\(4px 0 0 rgba\(255,92,122,\.7\)\)/)
  assert.match(CALL_STAGE_CSS, /translateX\(-14px\)/)
  assert.match(CALL_STAGE_CSS, /repeating-linear-gradient\(0deg,rgba\(87,215,242,\.34\)/)
  assert.match(CALL_STAGE_CSS, /mix-blend-mode:screen/)
  assert.match(CALL_STAGE_CSS, /@keyframes fatfish-call-scan/)
  assert.match(CALL_STAGE_CSS, /fatfish-call-glitch 1100ms/)
  // 位置不动：keyframes 结束在 translateX(0) / scale(1) / clip-path 全开。
  assert.match(CALL_STAGE_CSS, /100%\{opacity:1;transform:none;clip-path:inset\(0 0 0 0\);filter:none\}/)
  // 连接期：3 圈涟漪错峰 + 图标扫描线。
  assert.match(UI_SRC, /\$\{MOTION\.ring\}ms/)
  assert.match(UI_SRC, /fatfish-call-ring--2\{animation-delay:400ms\}/)
  assert.match(UI_SRC, /fatfish-call-ring--3\{animation-delay:800ms\}/)
  assert.match(UI_SRC, /fatfish-call-scan/)
  assert.match(UI_SRC, /@keyframes fatfish-scan/)
  // 必须尊重 reduced motion：直接瞬切。
  assert.match(CALL_STAGE_CSS, /@media \(prefers-reduced-motion: reduce\)/)
  assert.match(CALL_STAGE_CSS, /animation:none!important;clip-path:none!important/)
  // 注入的样式表里必须真有这些规则（不只是源码里出现过）。
  assert.match(COMPANION_CSS, /@keyframes fatfish-scan/)
  assert.match(COMPANION_CSS, /@keyframes fatfish-call-glitch/)
  assert.match(COMPANION_CSS, /html\[data-fatfish-call="connecting"\]/)
  // 整页都有底色：接通后不再露出宿主面板的白底。
  assert.match(CALL_PAGE_SRC, /el\(StageBackdrop, null\)/)
  assert.ok(!/phase === 'connecting' \|\| phase === 'iris' \|\| phase === 'boot' \|\| phase === 'empty'\s*\?\s*el\(StageBackdrop/.test(CALL_PAGE_SRC))
  // 纯 CSS：不 canvas、不每帧 JS。
  assert.ok(!CALL_PAGE_SRC.includes('canvas'))
  assert.ok(!CALL_PAGE_SRC.includes('requestAnimationFrame'))
})

test('通话 UI 只在这个对话框里：没有全局 HUD、没有悬浮卡、没有桌面面板', () => {
  assert.equal('CallHud' in COMPANION_UI, false)
  assert.equal('DesktopCallPanel' in COMPANION_UI, false)
  assert.equal('CompanionHover' in COMPANION_UI, false)
  assert.ok(!UI_SRC.includes('shell.overlay'))
  assert.ok(!UI_SRC.includes('sidebar.session.row.hover'))
  assert.ok(!UI_SRC.includes('DesktopCallPanel'))
  assert.ok(!CLIENT_SRC.includes('DesktopCallPanel'))
  // 从「⋯」菜单开呼后直接把这个对话框打开。
  assert.match(UI_SRC, /await poll\.startCall\(sessionId\)[\s\S]{0,80}onOpenCall\?\.\(\)/)
})

test('「打开会话」只在接通后出现，失败要有一句提示', () => {
  assert.match(CALL_PAGE_SRC, /打开会话失败/)
  assert.match(CALL_PAGE_SRC, /live2d-call-open-error/)
  // CallBar 里按钮挂在 live 分支下：直接渲染（虚拟 element tree）看按钮出现与顺序。
  const liveBar = renderPrivateComponent('CallBar', 'function EmptyCallState', {
    status: status({ call: { state: 'active', since: 1_000_000, durationMs: 0, sessionId: 'ses-a' } }),
    phase: 'live',
    busy: '',
    line: '她在听。',
    onHangup() {},
    onOpenConversation() {},
    onRedial() {},
  })
  assert.equal(elementsWithTestId(liveBar, 'live2d-call-open').length, 1, 'live: 打开会话 button exists')
  const rendered = collectElements(liveBar)
  const openIndex = rendered.findIndex(node => node.props && node.props['data-testid'] === 'live2d-call-open')
  const hangupIndex = rendered.findIndex(node => node.props && node.props['data-testid'] === 'live2d-call-hangup')
  assert.ok(openIndex > hangupIndex, '打开会话 comes after 挂断 in the live action row')
  const connectingBar = renderPrivateComponent('CallBar', 'function EmptyCallState', {
    status: status({ call: { state: 'idle', since: null, durationMs: 0, sessionId: null } }),
    phase: 'connecting',
    busy: '',
    line: '',
    onHangup() {},
    onOpenConversation() {},
    onRedial() {},
  })
  assert.equal(elementsWithTestId(connectingBar, 'live2d-call-open').length, 0, 'connecting: no 打开会话 button')
})

/* ------------------------------------------------------------------ */
/* 影响：说话 / 静音 / 场景 / 安静时段 / 热情                            */
/* ------------------------------------------------------------------ */

test('设置页不再有「说话宿主预算」', () => {
  assert.equal('speechBudgetRows' in COMPANION_UI, false)
  assert.equal('budgetMeterPercent' in COMPANION_UI, false)
  assert.equal('budgetLine' in COMPANION_UI, false)
  assert.ok(!UI_SRC.includes('live2d-speech-budget'))
  assert.ok(!UI_SRC.includes('说话量（宿主预算）'))
})

test('静音读数与「取消静音」状态', () => {
  const now = 1_700_000_000_000
  assert.equal(muteRemainingText(null), '未静音')
  assert.equal(muteRemainingText(0), '未静音')
  assert.equal(muteRemainingText(now - 1, { now }), '未静音')
  assert.equal(muteRemainingText(now + 125_000, { now }), '静音中 · 还需 3 分')
  assert.equal(muteRemainingText(now + 30 * 60_000, { now }), '静音中 · 还需 30 分')
  assert.equal(muteRemainingText(now + 60 * 60_000, { now }), '静音中 · 还需 1 小时')
  assert.equal(muteRemainingText(now + 75 * 60_000, { now }), '静音中 · 还需 1 小时 15 分')
  assert.equal(muteIsActive({ muted: true }, { now }), true)
  assert.equal(muteIsActive({ mutedUntil: now + 1000 }, { now }), true)
  assert.equal(muteIsActive({ mutedUntil: now - 1000 }, { now }), false)
  assert.equal(muteIsActive({}, { now }), false)
  assert.match(UI_SRC, /companion-mute/)
  assert.match(UI_SRC, /静音 15 分钟|15 分钟/)
})

test('安静时段两种 payload 形状都认，读不到就空数组', () => {
  assert.deepEqual(quietHoursLines({ quietHours: ['23:30-08:00'] }), ['23:30 – 08:00'])
  assert.deepEqual(quietHoursLines({ policy: { quietHours: ['12:00-13:00', '01:00'] } }), ['12:00 – 13:00', '01:00'])
  assert.deepEqual(quietHoursLines({ policy: { config: { quietHours: ['22:00-07:00'] } } }), ['22:00 – 07:00'])
  assert.deepEqual(quietHoursLines({ policy: { quiet: { hours: ['09:00-10:00'] } } }), ['09:00 – 10:00'])
  assert.deepEqual(quietHoursLines({ quietHours: ['bad', 42] }), ['bad'])
  assert.deepEqual(quietHoursLines({ quietHours: [] }), [])
  assert.deepEqual(quietHoursLines(null), [])
  assert.deepEqual(quietHoursLines({}), [])
  // 宿主 payload 顶层透出（routes.js）与降级文案都在。
  assert.match(ROUTES_SRC, /quietHours: Array\.isArray\(companion\?\.policy\?\.config\?\.quietHours\)/)
  assert.match(UI_SRC, /安静时段由宿主配置决定/)
})

test('热情程度可写：安静 / 正常 / 热情，走 companion-settings', () => {
  assert.equal(PASSION_TIERS.length, 3)
  assert.deepEqual(PASSION_TIERS.map(tier => tier.label), ['安静', '正常', '热情'])
  assert.deepEqual(passionTierFor({}), { current: 'normal' })
  assert.equal(passionTierFor({ passion: 'quiet' }).current, 'quiet')
  assert.equal(passionTierFor({ passion: 'warm' }).current, 'warm')
  assert.equal(passionTierFor({ passion: 'nope' }).current, 'normal')
  assert.equal('PASSION_LOCK_NOTE' in COMPANION_UI, false)
  // 设置页渲染三格分段控件，三格都可点。
  assert.match(UI_SRC, /live2d-speech-passion/)
  assert.match(UI_SRC, /gridTemplateColumns: 'repeat\(3, 1fr\)'/)
  assert.match(UI_SRC, /data-tier/)
  assert.match(UI_SRC, /save\('passion', \{ passion: item\.id \}/)
  assert.ok(!/disabled: !active/.test(UI_SRC))
})

test('说话间隔可写且有倒计时：关闭 / 15 秒 / 30 秒 / 1 分钟 / 3 分钟 / 5 分钟', () => {
  assert.deepEqual(SPEECH_GAP_PRESETS.map(item => item.seconds), [0, 15, 30, 60, 180, 300])
  assert.deepEqual(SPEECH_GAP_PRESETS.map(item => item.label), ['关闭', '15 秒', '30 秒', '1 分钟', '3 分钟', '5 分钟'])
  assert.ok(SPEECH_GAP_PRESETS.every(item => item.seconds >= 0 && item.seconds <= 3600))
  // 默认（宿主没给 / 非法值）高亮「关闭」。
  assert.equal(speechGapSeconds({}), 0)
  assert.equal(speechGapSeconds(null), 0)
  assert.equal(speechGapSeconds({ minGapSec: 'nope' }), 0)
  assert.equal(speechGapSeconds({ minGapSec: -5 }), 0)
  assert.equal(speechGapSeconds({ minGapSec: 15 }), 15)
  assert.equal(speechGapSeconds({ minGapSec: 180 }), 180)
  // 倒计时读宿主的 nextSpeakAt。
  const now = 1_700_000_000_000
  assert.equal(gapRemainingSeconds(null, { now }), 0)
  assert.equal(gapRemainingSeconds({ nextSpeakAt: 0 }, { now }), 0)
  assert.equal(gapRemainingSeconds({ nextSpeakAt: now - 1000 }, { now }), 0)
  assert.equal(gapRemainingSeconds({ nextSpeakAt: now + 12_400 }, { now }), 13)
  assert.match(UI_SRC, /live2d-speech-gap-/)
  assert.match(UI_SRC, /\$\{item\.seconds\}/)
  assert.match(UI_SRC, /save\('gap', \{ minGapSec: item\.seconds \}/)
  assert.match(UI_SRC, /data-active/)
  assert.match(UI_SRC, /下次 \$\{gapLeft\} 秒后开口/)
  // 节拍状态：到没到点 + 上一拍为什么没说，都要能在设置页看见。
  assert.match(UI_SRC, /live2d-speech-cadence/)
  assert.match(UI_SRC, /data-due/)
  assert.match(UI_SRC, /silentReasonText/)
  assert.equal(silentReasonText('cadence-no-observation'), '上一拍没观察到可说的')
  assert.equal(silentReasonText('muted'), '静音中')
  assert.equal(silentReasonText('budget:10min'), '说话预算用完了')
  assert.equal(silentReasonText(''), '')
  // 旧的 runtime-only companion-gap 接口删掉了。
  assert.ok(!UI_SRC.includes('companion-gap'))
  assert.ok(!ROUTES_SRC.includes("'companion-gap'"))
  assert.match(ROUTES_SRC, /'companion-settings':/)
})


test('屏幕层 / 浏览器层两个开关走 companion-toggle', () => {
  assert.match(UI_SRC, /companion-toggle/)
  assert.match(UI_SRC, /label: '屏幕层'/)
  assert.match(UI_SRC, /label: '浏览器层'/)
  assert.match(UI_SRC, /role: 'switch'/)
})

/* ------------------------------------------------------------------ */
/* 陪伴设置页：分区                                                     */
/* ------------------------------------------------------------------ */

test('设置页分区顺序：会话 → 模型 → 说话 → 看屏幕 → 配对 → token → 通话记录', () => {
  assert.deepEqual([...SETTINGS_SECTION_IDS], ['session', 'model', 'speech', 'screen', 'pairing', 'token', 'records'])
  assert.ok(SETTINGS_SECTION_IDS.indexOf('speech') < SETTINGS_SECTION_IDS.indexOf('screen'))
  assert.ok(SETTINGS_SECTION_IDS.indexOf('model') < SETTINGS_SECTION_IDS.indexOf('speech'))
  assert.equal(typeof COMPANION_UI.CompanionSettingsPage, 'function', 'CompanionSettingsPage is exported')
  for (const id of SETTINGS_SECTION_IDS) {
    assert.match(UI_SRC, new RegExp(`'data-section': '${id}'|\\{ id: '${id}',`), `missing section ${id}`)
  }
  assert.match(SETTINGS_PAGE_SRC, /data-testid': 'live2d-call-settings'/)
  assert.match(SETTINGS_PAGE_SRC, /这里的改动立刻生效/)
  // 会话分区：她的家（固定）+ 正在读 + 让她读另一条
  assert.match(UI_SRC, /live2d-settings-change-session/)
  assert.match(UI_SRC, /她的家（固定）/)
  assert.match(UI_SRC, /live2d-settings-candidates/)
  // 模型分区可自选：provider/model 下拉 + 思考强度 + 改回跟随配置。
  const modelSection = sourceRegion(UI_TREE, 'function ModelSection', 'function RecordsSection')
  assert.match(modelSection, /el\('select'/)
  assert.match(modelSection, /live2d-settings-model/)
  assert.match(modelSection, /live2d-settings-effort/)
  assert.match(modelSection, /跟随宿主配置/)
  assert.match(modelSection, /settings\.patch\(\{ model \}\)/)
  assert.match(UI_SRC, /op=companion-settings/)
})

test('设置页挂载扩展 token / 配对 / 看屏幕 / 叫醒她', () => {
  assert.equal((UI_SRC.match(/el\(PairingPanel, null\)/g) || []).length, 1)
  assert.equal((UI_SRC.match(/el\(ExtensionTokenRow, null\)/g) || []).length, 1)
  assert.equal((UI_SRC.match(/el\(ScreenToggleRow, \{ poll \}\)/g) || []).length, 1)
  assert.equal((UI_SRC.match(/el\(WakeCompanionRow, \{ poll \}\)/g) || []).length, 1)
  assert.match(UI_SRC, /首次打开本设置即生成/)
  assert.match(UI_SRC, /宿主会话接口超时/)
  assert.match(UI_SRC, /live2d-ext-token/)
  assert.match(UI_SRC, /live2d-pairing/)
  assert.match(UI_SRC, /live2d-screen-toggle/)
  assert.match(UI_SRC, /live2d-settings-records/)
  assert.match(UI_SRC, /recordLine\(record\)/)
})

test('滑动冲突：通话页与设置页是两个 panellist + 两个 main', () => {
  assert.match(UI_SRC, /register\('sidebar\.panellist', \{\s*id: 'live2d-call',\s*order: 20,\s*label: \(\) => '陪伴通话'/)
  assert.match(UI_SRC, /register\('main', \{ key: 'live2d-call', inject \}, CallPanelPage\)/)
  assert.match(UI_SRC, /register\('sidebar\.panellist', \{\s*id: 'live2d-call-settings',\s*order: 21,\s*label: \(\) => '陪伴设置'/)
  assert.match(UI_SRC, /register\('main', \{ key: 'live2d-call-settings', inject \}, CompanionSettingsPage\)/)
  // 跳转用 layout 服务，失败静默
  assert.match(UI_SRC, /selectPanel\('live2d-call-settings'\)/)
  assert.match(UI_SRC, /selectPanel\('live2d-call'\)/)
  assert.match(UI_SRC, /service\('layout'\)\?\.selectPanel\?\.\(id\)/)
})

/* ------------------------------------------------------------------ */
/* 固定会话 / 行内不再有 call action                                    */
/* ------------------------------------------------------------------ */

test('普通会话行内不再有电话按钮（slot + 组件 + 纯函数都删了）', () => {
  assert.ok(!UI_SRC.includes('sidebar.workspaces.session.row.action'))
  assert.ok(!UI_SRC.includes('CompanionRowAction'))
  assert.ok(!UI_SRC.includes('rowActionFor'))
  assert.equal('rowActionFor' in COMPANION_UI, false)
  assert.equal('CompanionRowAction' in COMPANION_UI, false)
  // 其它 seat 仍然在
  for (const slot of [
    'sidebar.session.row.leading',
    'sidebar.workspaces.session.menu.item',
    'sidebar.panellist',
    'main',
  ]) {
    assert.ok(UI_SRC.includes(`'${slot}'`), `missing slot ${slot}`)
  }
  assert.match(UI_SRC, /data-fatfish-badge/)
})

test('client.js：默认 pin 她的会话（companion-state.sessionId），不 pin 绑定聊天', () => {
  assert.match(CLIENT_SRC, /createSessionStatusPoll\(\)/)
  assert.match(CLIENT_SRC, /registerCompanionSlots\(ctx, \{ poll: sessionStatus, pinBoundSession: pinBoundSessionEnabled \}\)/)
  assert.match(CLIENT_SRC, /companionKnown !== 'ok' \|\| companionBound === true/)
  assert.match(CLIENT_SRC, /shouldPinCompanionSession/)
  assert.match(CLIENT_SRC, /pinCompanionSession\(target\)/)
  assert.match(CLIENT_SRC, /get\('uiWorkspace'\)/)
  assert.match(CLIENT_SRC, /pinSession\?\.\(sessionId\)/)
  assert.match(CLIENT_SRC, /result\.catch\(\(\) => \{\}\)/)
  // B5：绑定聊天默认不 pin，只有显式打开才保留旧行为。
  assert.match(CLIENT_SRC, /pinBoundSessionEnabled = companionConfig\.pinBoundSession === true/)
  assert.match(CLIENT_SRC, /if \(result\?\.ok && pinBoundSessionEnabled\) pinCompanionSession\(sessionId\)/)
  assert.ok(!/if \(result\?\.ok\) pinCompanionSession\(sessionId\)/.test(CLIENT_SRC))
  // 桌面鱼窗口不再挂悬浮面板；两个 context capture 都还在
  assert.ok(!CLIENT_SRC.includes('panelOpen && desktop'))
  assert.ok(!CLIENT_SRC.includes('DesktopCallPanel'))
  assert.match(CLIENT_SRC, /companionClientCtx = ctx \|\| null/)
})

test('B4：打开会话指向她的家；设置文案区分「她的家」与「正在读」', () => {
  assert.match(UI_SRC, /conversationTargetOf\(poll\.getSnapshot\(\)\)/)
  assert.equal(conversationTargetOf({
    companion: { home: { sessionId: 'live2d-companion-linux' } },
    session: { sessionId: 'session-owner-chat' },
  }), 'live2d-companion-linux')
  assert.equal(conversationTargetOf({ companion: { home: null }, session: { sessionId: 'session-owner-chat' } }), 'session-owner-chat')
  assert.equal(conversationTargetOf({}), null)
  assert.match(UI_SRC, /她的家（固定）/)
  assert.match(UI_SRC, /正在读：/)
  assert.match(UI_SRC, /live2d-settings-home/)
  assert.match(UI_SRC, /live2d-settings-reading/)
  assert.match(ROUTES_SRC, /companionHomeOf/)
  assert.match(SESSION_SRC, /home: normalizeHome/)
})

/* ------------------------------------------------------------------ */
/* 宿主侧新增                                                          */
/* ------------------------------------------------------------------ */

test('接听 / 拒接 action 接进共享 poll', () => {
  assert.match(SESSION_SRC, /answerCall: \(\) => post\('call', \{ action: 'answer' \}\)/)
  assert.match(SESSION_SRC, /declineCall: \(\) => post\('call', \{ action: 'decline' \}\)/)
  assert.match(UI_SRC, /poll\.answerCall\(\)/)
  assert.match(UI_SRC, /poll\.declineCall\(\)/)
})

/* ------------------------------------------------------------------ */
/* 旧覆盖：配对 / 看屏幕 / 叫醒她                                        */
/* ------------------------------------------------------------------ */

test('pairingCountdown 渲染 mm:ss 且本地时钟标记过期', () => {
  assert.equal(PAIRING_POLL_INTERVAL_MS, 1000)
  const now = 1_700_000_000_000
  assert.equal(pairingCountdown(now + 125_000, now), '02:05')
  assert.equal(pairingCountdown(now, now), '00:00')
  assert.equal(pairingCountdown(now - 5_000, now), '00:00')
  const rows = pendingPairRows({
    pending: [
      { code: '123456', codeMasked: '•••456', deviceName: '客厅 PC', expiresAt: now + 90_000, state: 'pending' },
      { code: '654321', codeMasked: '•••321', deviceName: '书房 PC', expiresAt: now - 1, state: 'pending' },
    ],
  }, { now })
  assert.equal(rows[0].countdown, '01:30')
  assert.equal(rows[0].state, 'pending')
  assert.equal(rows[1].state, 'expired')
  assert.equal(pendingPairRows(null).length, 0)
})

test('pairedDeviceRows 永不泄露 token', () => {
  const rows = pairedDeviceRows({
    devices: [{ deviceId: 'dev-1', name: '客厅 PC', createdAt: 1, lastSeenAt: 2, token: 'must-not-leak' }, null],
  })
  assert.deepEqual(rows[0], { deviceId: 'dev-1', name: '客厅 PC', createdAt: 1, lastSeenAt: 2 })
  assert.equal(JSON.stringify(rows).includes('must-not-leak'), false)
  assert.equal(pairedDeviceRows({}).length, 0)
  assert.match(UI_SRC, /op=pair-pending/)
  assert.match(UI_SRC, /pair-approve/)
  assert.match(UI_SRC, /device-revoke/)
})

test('看屏幕开关只描述观察层', () => {
  assert.equal(screenToggleLabel(true), '开')
  assert.equal(screenToggleLabel(false), '关')
  assert.match(screenToggleHint(true), /观察/)
  assert.match(screenToggleHint(false), /不截屏、不观察/)
  assert.match(screenToggleHint(false), /通话与语音不受影响/)
  assert.match(UI_SRC, /poll\.setScreenEnabled\(!enabled\)/)
  assert.match(UI_SRC, /screenToggleHint\(enabled\)/)
})

test('叫醒她 / 安静文案 / 非阻断 DND 标签', () => {
  assert.equal(ignoredMinutesLeft(0), 0)
  assert.equal(ignoredMinutesLeft(-5), 0)
  assert.equal(ignoredMinutesLeft(1_000), 1)
  assert.equal(ignoredMinutesLeft(61_000), 2)
  assert.equal(quietLine({ ignoredRemainingMs: 0 }), '她现在可以说话')
  assert.match(quietLine({ ignoredRemainingMs: 125_000 }), /她暂时安静：还需 3 分/)
  assert.equal(quietLine(null), '她现在可以说话')
  assert.equal(dndStaleLabel(null), '')
  assert.equal(dndStaleLabel({ dnd: { mainBusy: false }, dndAgeMs: {} }), '')
  assert.match(dndStaleLabel({ dnd: { mainBusy: true }, dndAgeMs: { mainBusy: 5 * 60_000 } }), /主会话忙（已 5 分，非阻断）/)
  assert.match(dndStaleLabel({ dnd: { subagentRunning: true }, dndAgeMs: { subagentRunning: 12 * 60_000 } }), /后台任务（已 12 分，非阻断）/)
  assert.equal(dndStaleLabel({ dnd: { mainBusy: true }, dndAgeMs: { mainBusy: 30_000 } }), '')
  assert.match(UI_SRC, /poll\.wakeCompanion\(\)/)
  assert.match(UI_SRC, /live2d-quiet-line/)
})
