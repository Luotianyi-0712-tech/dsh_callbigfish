/**
 * R2-P2 · WP-B · browser perception tests (AC6).
 *
 * No Chrome, no CDP, no network: the browser_eval tool is faked and the eval
 * expression itself is executed against a tiny DOM stub in this process. That
 * lets the suite prove the spoiler gate at its source:
 *   - only cues with `startTime <= currentTime + 0.2` are returned;
 *   - a 20-minute film's future lines never appear anywhere in the payload;
 *   - the B站 DOM fallback only reads what is already rendered;
 *   - the adapter parses position/subtitle, throttles submits, and degrades to
 *     `status='unavailable'` with a 30 s backoff instead of throwing.
 *
 * Run: cd plugin && node test/companion-browser.test.mjs
 */
import assert from 'node:assert/strict'

import {
  BROWSER_EVAL_EXPRESSION,
  classifySceneFromText,
  createBrowserAdapter,
  formatClock,
} from '../src/companion/browser-adapter.js'
import { createMusicState } from '../src/companion/music-state.js'

let passed = 0
const failures = []

async function test(name, fn) {
  try {
    await fn()
    passed += 1
    console.log(`  ok  ${name}`)
  } catch (error) {
    failures.push(`${name}: ${error.message}`)
    console.error(`  FAIL ${name}: ${error.message}`)
  }
}

/* ------------------------------------------------------------------ */
/* DOM stub: evaluate the real expression against fake page objects.    */

function makeVideo({ width = 1280, height = 720, t = 0, d = 7200, paused = false, rate = 1, cues = [] } = {}) {
  return {
    clientWidth: width,
    clientHeight: height,
    readyState: 4,
    currentTime: t,
    duration: d,
    paused,
    playbackRate: rate,
    textTracks: [{ cues }],
  }
}

function makeDocument({ videos = [], title = '标题', visibility = 'visible', biliDom = null } = {}) {
  return {
    title,
    visibilityState: visibility,
    querySelectorAll(selector) {
      return selector === 'video' ? videos : []
    },
    querySelector(selector) {
      if (selector === '.bpx-player-subtitle-text' && biliDom !== null) return { textContent: biliDom }
      return null
    },
  }
}

function evaluateExpression(expression, { document, window = {}, location = { href: 'https://example.com/watch' } }) {
  // The expression is a self-contained IIFE; passing the globals as params is
  // exactly the isolation a page main world would provide.
  const run = new Function('document', 'window', 'location', `"use strict"; return ${expression}`)
  return run(document, window, location)
}

/* ------------------------------------------------------------------ */
/* adapter fakes                                                       */

function makeToolsReplies(replies) {
  const calls = []
  let index = 0
  return {
    calls,
    schemas: () => [{ name: 'browser_eval', description: 'fake', parameters: {} }],
    execute(input) {
      calls.push(input)
      const reply = typeof replies === 'function'
        ? replies(input, index)
        : (Array.isArray(replies) ? replies[Math.min(index, replies.length - 1)] : replies)
      index += 1
      if (reply === 'never') return new Promise(() => {})
      if (reply && reply.isError) return Promise.resolve(reply)
      return Promise.resolve({ isError: false, content: [{ type: 'text', text: JSON.stringify(reply) }] })
    },
  }
}

function makeBridge({ accepted = true } = {}) {
  const submissions = []
  return {
    submissions,
    submit(observation) {
      submissions.push(observation)
      return { accepted, reason: accepted ? 'ok' : 'rejected', observationId: observation.id }
    },
  }
}

const PAGE = {
  href: 'https://www.bilibili.com/video/BV1xx',
  title: '某搞笑综艺：整活合集',
  visibility: 'visible',
  video: { t: 754, d: 3600, paused: false, rate: 1 },
  subtitle: { now: '这句是当前字幕', upcomingBlocked: true },
  bili: { api: null, dom: null },
}

/* ================================================================== */
/* expression                                                          */

await test('expression: a 20-minute film returns only the current cue, never a future one', () => {
  const cues = []
  for (let i = 0; i < 400; i += 1) {
    cues.push({ startTime: i * 3, endTime: i * 3 + 2.8, text: `第${i}句` })
  }
  const output = evaluateExpression(BROWSER_EVAL_EXPRESSION, {
    document: makeDocument({ videos: [makeVideo({ t: 600, cues })], title: '长片' }),
  })
  assert.equal(output.video.t, 600)
  assert.equal(output.video.d, 7200)
  assert.equal(output.subtitle.now, '第200句')
  assert.equal(output.subtitle.upcomingBlocked, true)

  const payload = JSON.stringify(output)
  for (const cue of cues.filter(item => item.startTime > 600.2)) {
    assert.equal(payload.includes(cue.text), false, `future cue ${cue.text} leaked`)
  }
})

await test('expression: the 0.2 s horizon includes 600.2 and excludes 600.21', () => {
  const cues = [
    { startTime: 100, endTime: 103, text: '当前句' },
    { startTime: 100.2, endTime: 104, text: '刚好到线' },
    { startTime: 100.21, endTime: 105, text: '未来一句' },
  ]
  const output = evaluateExpression(BROWSER_EVAL_EXPRESSION, {
    document: makeDocument({ videos: [makeVideo({ t: 100, cues })] }),
  })
  assert.equal(output.subtitle.now, '刚好到线')
  assert.equal(JSON.stringify(output).includes('未来一句'), false)
})

await test('expression: picks the largest ready video and reads visibility', () => {
  const small = makeVideo({ width: 320, height: 180, t: 5 })
  const large = makeVideo({ width: 1920, height: 1080, t: 42 })
  const output = evaluateExpression(BROWSER_EVAL_EXPRESSION, {
    document: makeDocument({ videos: [small, large], visibility: 'hidden' }),
  })
  assert.equal(output.video.t, 42)
  assert.equal(output.visibility, 'hidden')
})

await test('expression: B站 DOM fallback only when textTracks has no current cue', () => {
  const output = evaluateExpression(BROWSER_EVAL_EXPRESSION, {
    document: makeDocument({
      videos: [makeVideo({ t: 30, cues: [] })],
      biliDom: '已经显示在屏幕上的这句',
    }),
  })
  assert.equal(output.subtitle.now, '已经显示在屏幕上的这句')
  assert.equal(output.bili.dom, '已经显示在屏幕上的这句')
})

await test('expression: a whole-track B站 API string is not exposed as a subtitle', () => {
  const output = evaluateExpression(BROWSER_EVAL_EXPRESSION, {
    document: makeDocument({ videos: [makeVideo({ t: 30, cues: [] })] }),
    window: { player: { getSubtitle: () => '未来台词一\n未来台词二' } },
  })
  assert.equal(output.bili.api, null)
  assert.equal(output.subtitle.now, null)
  assert.equal(JSON.stringify(output).includes('未来台词'), false)

  const short = evaluateExpression(BROWSER_EVAL_EXPRESSION, {
    document: makeDocument({ videos: [makeVideo({ t: 30, cues: [] })] }),
    window: { player: { getSubtitle: () => '当前这一句' } },
  })
  assert.equal(short.bili.api, '当前这一句')
  assert.equal(short.subtitle.now, null, 'api is diagnostics only; never the subtitle source')
})

await test('expression: no video is a normal empty result, not an error', () => {
  const output = evaluateExpression(BROWSER_EVAL_EXPRESSION, {
    document: makeDocument({ videos: [] }),
  })
  assert.equal(output.video, null)
  assert.equal(output.subtitle.now, null)
  assert.equal(output.subtitle.upcomingBlocked, true)
})

/* ================================================================== */
/* adapter                                                             */

await test('adapter: polls browser_eval and submits one normalized browser observation', async () => {
  const music = createMusicState({ now: () => 0 })
  music.set({ title: '陪看的歌', artist: '歌手', status: 'playing' })
  const tools = makeToolsReplies(PAGE)
  const bridge = makeBridge()
  const adapter = createBrowserAdapter({ tools, bridge, music, now: () => 0 })

  await adapter.poll(1000)
  assert.equal(tools.calls.length, 1)
  const call = tools.calls[0]
  assert.equal(call.name, 'browser_eval')
  assert.equal(call.arguments.expression, BROWSER_EVAL_EXPRESSION)
  assert.match(call.callId, /^fatfish-browser-\d+$/)
  assert.equal(typeof call.signal, 'object')

  assert.equal(bridge.submissions.length, 1)
  const obs = bridge.submissions[0]
  assert.equal(obs.source, 'browser')
  assert.equal(obs.scene, 'comedy')
  assert.equal(obs.sceneConfidence, 0.55)
  assert.equal(obs.gist, '正在看《某搞笑综艺：整活合集》 12:34')
  assert.equal(obs.comment, '这句是当前字幕')
  assert.equal(obs.subtitle, '这句是当前字幕')
  assert.equal(obs.intensity, 5)
  assert.equal(obs.url, PAGE.href)
  assert.equal(obs.title, PAGE.title)
  assert.deepEqual(obs.position, { t: 754, d: 3600, paused: false, rate: 1 })
  assert.equal(obs.music.title, '陪看的歌')

  const snapshot = adapter.snapshot()
  assert.equal(snapshot.status, 'ok')
  assert.equal(snapshot.available, true)
  assert.equal(snapshot.submits, 1)
  assert.equal(snapshot.lastTitle, PAGE.title)
  assert.equal(snapshot.lastPosition.t, 754)
  assert.equal(snapshot.lastScene, 'comedy')
  assert.equal(adapter.isActive(), true)
})

await test('adapter: submits are throttled to submitEveryMs unless paused/seek/scene changes', async () => {
  const play = { ...PAGE, title: '普通页面' }
  const replies = [
    { ...play, video: { t: 10, d: 1000, paused: false, rate: 1 } },
    { ...play, video: { t: 11, d: 1000, paused: false, rate: 1 } },
    { ...play, video: { t: 35, d: 1000, paused: false, rate: 1 } },
    { ...play, video: { t: 65, d: 1000, paused: false, rate: 1 } },
  ]
  const tools = makeToolsReplies(replies)
  const bridge = makeBridge()
  const adapter = createBrowserAdapter({ tools, bridge })

  await adapter.poll(1000) // first → submit
  await adapter.poll(2000) // natural 1 s advance → throttle
  assert.equal(bridge.submissions.length, 1)
  await adapter.poll(26_000) // 25 s since the last submit → submit
  assert.equal(bridge.submissions.length, 2)
  await adapter.poll(27_000) // +30 s jump against a 1 s expectation → seek
  assert.equal(bridge.submissions.length, 3)
})

await test('adapter: pause transition and scene change submit immediately', async () => {
  const paused = [
    { ...PAGE, title: '游戏实况：某游戏', video: { t: 10, d: 1000, paused: false, rate: 1 } },
    { ...PAGE, title: '游戏实况：某游戏', video: { t: 10, d: 1000, paused: true, rate: 1 } },
    { ...PAGE, title: '游戏实况：某游戏', video: { t: 10, d: 1000, paused: true, rate: 1 } },
  ]
  const pauseTools = makeToolsReplies(paused)
  const pauseBridge = makeBridge()
  const pauseAdapter = createBrowserAdapter({ tools: pauseTools, bridge: pauseBridge })
  await pauseAdapter.poll(1000)
  await pauseAdapter.poll(2000)
  assert.equal(pauseBridge.submissions.length, 2)
  await pauseAdapter.poll(3000)
  assert.equal(pauseBridge.submissions.length, 2)
  // AC6: a visible page that owns a video still owns the foreground while
  // paused; the screen layer must not start screenshotting under it.
  assert.equal(pauseAdapter.isActive(), true)

  const scene = [
    { ...PAGE, title: '游戏实况：某游戏', video: { t: 10, d: 1000, paused: false, rate: 1 } },
    { ...PAGE, title: '音乐MV合集', video: { t: 11, d: 1000, paused: false, rate: 1 } },
  ]
  const sceneTools = makeToolsReplies(scene)
  const sceneBridge = makeBridge()
  const sceneAdapter = createBrowserAdapter({ tools: sceneTools, bridge: sceneBridge })
  await sceneAdapter.poll(1000)
  await sceneAdapter.poll(2000)
  assert.equal(sceneBridge.submissions.length, 2)
  assert.equal(sceneAdapter.snapshot().lastScene, 'music')
})

await test('adapter: UNKNOWN_TOOL degrades to unavailable and backs off 30 s', async () => {
  let calls = 0
  const tools = {
    schemas: () => [{ name: 'browser_eval' }],
    execute() {
      calls += 1
      if (calls === 1) {
        return Promise.resolve({ isError: true, content: [], error: { code: 'UNKNOWN_TOOL', message: 'unknown' } })
      }
      return Promise.resolve({ isError: false, content: [{ type: 'text', text: JSON.stringify(PAGE) }] })
    },
  }
  const bridge = makeBridge()
  const adapter = createBrowserAdapter({ tools, bridge })
  await adapter.poll(1000)
  assert.equal(adapter.snapshot().status, 'unavailable')
  assert.equal(adapter.snapshot().reason, 'UNKNOWN_TOOL')
  assert.equal(calls, 1)

  await adapter.poll(2000) // inside the 30 s backoff
  assert.equal(calls, 1)

  await adapter.poll(32_000) // retry lands
  assert.equal(calls, 2)
  assert.equal(adapter.snapshot().status, 'ok')
  assert.equal(bridge.submissions.length, 1)
})

await test('adapter: missing tools / bad JSON / timeout never throw', async () => {
  const noTools = createBrowserAdapter({ tools: null, bridge: makeBridge() })
  await noTools.poll(1000)
  assert.equal(noTools.snapshot().status, 'unavailable')
  assert.equal(noTools.snapshot().reason, 'no-tools')

  const badJson = {
    schemas: () => [{ name: 'browser_eval' }],
    execute: () => Promise.resolve({ isError: false, content: [{ type: 'text', text: 'not json' }] }),
  }
  const badAdapter = createBrowserAdapter({ tools: badJson, bridge: makeBridge() })
  await badAdapter.poll(1000)
  assert.equal(badAdapter.snapshot().status, 'unavailable')
  assert.equal(badAdapter.snapshot().reason, 'bad-json')

  const hanging = {
    schemas: () => [{ name: 'browser_eval' }],
    execute: () => new Promise(() => {}),
  }
  const timeoutAdapter = createBrowserAdapter({
    tools: hanging,
    bridge: makeBridge(),
    config: { browser: { toolTimeoutMs: 15 } },
  })
  const started = Date.now()
  await timeoutAdapter.poll(1000)
  assert.ok(Date.now() - started < 50)
  assert.equal(timeoutAdapter.snapshot().status, 'unavailable')
  assert.equal(timeoutAdapter.snapshot().reason, 'timeout')
})

await test('adapter: no video means no submission and no active screen', async () => {
  const tools = makeToolsReplies({ ...PAGE, video: null, subtitle: { now: null, upcomingBlocked: true } })
  const bridge = makeBridge()
  const adapter = createBrowserAdapter({ tools, bridge })
  await adapter.poll(1000)
  assert.equal(adapter.snapshot().status, 'no-video')
  assert.equal(bridge.submissions.length, 0)
  assert.equal(adapter.isActive(), false)
})

await test('adapter: hidden page and disabled config are inactive', async () => {
  const hiddenTools = makeToolsReplies({ ...PAGE, visibility: 'hidden' })
  const hidden = createBrowserAdapter({ tools: hiddenTools, bridge: makeBridge() })
  await hidden.poll(1000)
  assert.equal(hidden.isActive(), false)
  assert.equal(hidden.snapshot().submits, 1)

  const offTools = makeToolsReplies(PAGE)
  const off = createBrowserAdapter({
    tools: offTools,
    bridge: makeBridge(),
    config: { browser: { enabled: false } },
  })
  await off.poll(1000)
  assert.equal(off.snapshot().status, 'disabled')
  assert.equal(offTools.calls.length, 0)
  assert.equal(off.isActive(), false)
})

await test('adapter: a bridge failure does not throw or stop later polls', async () => {
  let submits = 0
  const bridge = {
    submit() {
      submits += 1
      throw new Error('bridge down')
    },
  }
  const tools = makeToolsReplies([
    { ...PAGE, video: { t: 10, d: 1000, paused: false, rate: 1 } },
    { ...PAGE, video: { t: 11, d: 1000, paused: false, rate: 1 } },
  ])
  const adapter = createBrowserAdapter({ tools, bridge })
  await adapter.poll(1000)
  assert.equal(submits, 1)
  assert.equal(adapter.snapshot().errors, 1)
  assert.equal(adapter.snapshot().status, 'ok')
  await adapter.poll(2000)
  assert.equal(submits, 1)
})

/* ================================================================== */
/* small exports                                                       */

await test('classify / formatClock follow the frozen keyword and clock rules', () => {
  assert.equal(classifySceneFromText('某搞笑综艺').scene, 'comedy')
  assert.equal(classifySceneFromText('催泪电影').scene, 'sad')
  assert.equal(classifySceneFromText('恐怖片').scene, 'thriller')
  assert.equal(classifySceneFromText('动作大片').scene, 'action')
  assert.equal(classifySceneFromText('恋爱心动').scene, 'romance')
  assert.equal(classifySceneFromText('游戏攻略').scene, 'game')
  assert.equal(classifySceneFromText('公开课程').scene, 'study')
  assert.equal(classifySceneFromText('写代码').scene, 'coding')
  assert.equal(classifySceneFromText('音乐MV').scene, 'music')
  assert.equal(classifySceneFromText('随便看看').scene, 'unknown')
  assert.equal(classifySceneFromText('随便看看').confidence, 0.55)
  assert.equal(formatClock(754), '12:34')
  assert.equal(formatClock(3725), '1:02:05')
  assert.equal(formatClock(0), '00:00')
})

/* ------------------------------------------------------------------ */

if (failures.length) {
  console.error(`\ncompanion browser tests FAILED: ${failures.length} failure(s), ${passed} passed`)
  for (const failure of failures) console.error(` - ${failure}`)
  process.exit(1)
}
console.log(`\ncompanion browser tests passed (${passed} checks)`)
