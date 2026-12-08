/**
 * `op=companion-settings`（Web）—— 说话间隔 / 热情程度 / 自选模型。
 *
 * 走真实的 `createModelRoute`，配一个假的 companion + 设置服务，钉住：
 *   - GET 一次给齐「写进磁盘的设置 / 生效值 / 间隔闸门 / 模型目录」；
 *   - POST 校验参数（秒数越界、未知热情档、缺 provider/model 都 400）；
 *   - POST 跨站 403；没有设置服务时 503；
 *   - 旧的 runtime-only `companion-gap` 已经删掉。
 *
 * Run: node --test test/companion-settings-routes.test.mjs
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import { createModelRoute, registerModelRoute } from '../routes.js'

const WEB = '/api/live2d-fatfish'

function fakeCompanion() {
  return {
    snapshot: () => ({
      ok: true,
      status: 'ready',
      policy: {
        minGapSec: 60,
        passion: 'warm',
        lastSpokenAt: 1_000_000,
        nextSpeakAt: 1_060_000,
        gapRemainingMs: 12_000,
        cadence: { enabled: true, dueAt: 1_060_000, due: false },
      },
      lastSilent: { reason: 'cadence-no-observation', at: 999_000 },
      voice: { route: { provider: 'deepseek-account', model: 'deepseek-flash', reasoningEffort: 'high' } },
    }),
  }
}

function fakeSettings() {
  const state = { minGapSec: 60, passion: 'warm', model: { provider: 'deepseek-account', model: 'deepseek-flash', reasoningEffort: 'high' } }
  const patches = []
  return {
    patches,
    get: () => ({ ...state, model: state.model ? { ...state.model } : null }),
    patch: async (body) => {
      patches.push(body)
      Object.assign(state, body)
      return { ok: true, settings: { ...state }, applied: { minGapSec: state.minGapSec } }
    },
    catalog: async () => ({
      ok: true,
      catalog: { groups: [{ id: 'deepseek-account', name: 'DeepSeek', models: [{ id: 'deepseek-flash', name: 'Flash' }] }] },
      catalogUnavailable: false,
    }),
  }
}

function post(route, body, headers = { 'content-type': 'application/json' }) {
  return route.handle(new Request(`http://x${WEB}?op=companion-settings`, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
  }))
}

test('GET：设置 + 生效值 + 间隔闸门 + 模型目录一次给齐', async () => {
  const route = createModelRoute({}, { companion: fakeCompanion(), settings: fakeSettings() })
  const response = await route.handle(new Request(`http://x${WEB}?op=companion-settings`))
  assert.equal(response.status, 200)
  const body = await response.json()
  assert.equal(body.ok, true)
  assert.equal(body.settings.minGapSec, 60)
  assert.equal(body.effective.minGapSec, 60)
  assert.equal(body.effective.passion, 'warm')
  assert.equal(body.effective.model.model, 'deepseek-flash')
  assert.equal(body.gate.nextSpeakAt, 1_060_000)
  assert.equal(body.gate.gapRemainingMs, 12_000)
  assert.deepEqual(body.gate.cadence, { enabled: true, dueAt: 1_060_000, due: false })
  assert.deepEqual(body.gate.lastSilent, { reason: 'cadence-no-observation', at: 999_000 })
  assert.equal(body.catalogUnavailable, false)
  assert.equal(body.catalog.groups[0].models[0].id, 'deepseek-flash')
})

test('POST：写设置并立刻生效', async () => {
  const settings = fakeSettings()
  const route = createModelRoute({}, { companion: fakeCompanion(), settings })
  const response = await post(route, { minGapSec: 180, passion: 'quiet' })
  assert.equal(response.status, 200)
  const body = await response.json()
  assert.equal(body.ok, true)
  assert.equal(body.settings.minGapSec, 180)
  assert.deepEqual(settings.patches, [{ minGapSec: 180, passion: 'quiet' }])

  const model = await post(route, { model: { provider: 'p', model: 'm' } })
  assert.equal(model.status, 200)
  assert.equal((await model.json()).settings.model.model, 'm')
})

test('POST：参数不合法一律 400，且不碰设置服务', async () => {
  const settings = fakeSettings()
  const route = createModelRoute({}, { companion: fakeCompanion(), settings })
  for (const [body, reason] of [
    [{ minGapSec: -1 }, 'bad-seconds'],
    [{ minGapSec: 99999 }, 'bad-seconds'],
    [{ minGapSec: 'soon' }, 'bad-seconds'],
    [{ passion: 'loud' }, 'bad-passion'],
    [{ model: { provider: 'p' } }, 'bad-model'],
    [{ model: { model: 'm' } }, 'bad-model'],
  ]) {
    const response = await post(route, body)
    assert.equal(response.status, 400, JSON.stringify(body))
    assert.equal((await response.json()).reason, reason)
  }
  assert.deepEqual(settings.patches, [])
})

test('POST：跨站 403；没有设置服务时 503；companion-gap 已删除', async () => {
  const settings = fakeSettings()
  const route = createModelRoute({}, { companion: fakeCompanion(), settings })
  const cross = await post(route, { minGapSec: 30 }, { 'content-type': 'application/json', origin: 'https://evil.invalid' })
  assert.equal(cross.status, 403)
  assert.deepEqual(settings.patches, [])

  const bare = createModelRoute({}, { companion: fakeCompanion() })
  assert.equal((await bare.handle(new Request(`http://x${WEB}?op=companion-settings`))).status, 503)
  assert.equal((await post(bare, { minGapSec: 30 })).status, 503)

  const gap = await bare.handle(new Request(`http://x${WEB}?op=companion-gap`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ seconds: 30 }),
  }))
  // 未知 op：路由直接答 405（method not allowed），不再是可用的写接口。
  assert.equal(gap.status, 405)
})

test('真实启动路径：registerModelRoute 必须把 settings 透进 deps（回归）', async () => {
  const settings = fakeSettings()
  // 真实宿主走 registerModelRoute；裸 ctx 会提前返回 built（等价于没有 connection 服务的宿主）。
  const built = registerModelRoute({}, {}, {}, { companion: fakeCompanion(), settings })
  assert.equal(built.deps.settings, settings, 'settings 必须在 deps 里，否则 op=companion-settings 恒返回 settings-unavailable')
  const response = await built.handle(new Request(`http://x${WEB}?op=companion-settings`))
  assert.equal(response.status, 200)
  assert.equal((await response.json()).ok, true)

  // 没传 settings 时仍然是 503（不伪造一个空对象）。
  const bare = registerModelRoute({}, {}, {}, {})
  assert.equal(bare.deps.settings, null)
  assert.equal((await bare.handle(new Request(`http://x${WEB}?op=companion-settings`))).status, 503)
})
