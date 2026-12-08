/**
 * 大肥鱼陪看桥 · lib.js 纯函数测试（无依赖，node --test 直跑）。
 *
 * 0.1.1 起重点覆盖「整条 DSH 链接 → origin」这条用户路径：
 *   - 完整 URL / 带 ?token= / 带 path / 带 hash / 裸 host:port / 非法串；
 *   - ?token= 是 Web 登录 token，解析结果里只标记存在，绝不返回明文；
 *   - 自动 token 的长度/字符集校验与响应解析；
 *   - 状态文案：等待自动获取 / 已自动获取 / 超时未连接。
 * 仍然覆盖冻结契约：上报体归一、1Hz 节流、退避、地址授权、设置归一。
 */
import assert from 'node:assert/strict'
import test from 'node:test'

import {
  BACKOFF_CAP_MS,
  DEFAULT_ENDPOINT,
  DEFAULT_SETTINGS,
  EXT_TOKEN_PATH,
  IPV6_PERMISSION_ERROR,
  POST_PATH,
  REPORT_INTERVAL_MS,
  UNAUTHORIZED_HINT,
  backoffDelay,
  buildPayload,
  canReport,
  endpointOrigin,
  fetchFailureReason,
  formatClock,
  isEndpointAllowed,
  isHttpsEndpoint,
  isIpv6Host,
  isIpv6Origin,
  isPlausibleExtToken,
  normalizeEndpoint,
  normalizeSettings,
  originOfUrl,
  parseEndpointInput,
  permissionPatternForOrigin,
  postUrl,
  saveHint,
  shouldAttempt,
  statusTimeoutView,
  statusView,
  tokenView,
} from '../lib.js'

test('常量与冻结契约一致', () => {
  assert.equal(DEFAULT_ENDPOINT, 'http://127.0.0.1:8080')
  assert.equal(POST_PATH, '/desktop/live2d/video')
  assert.equal(EXT_TOKEN_PATH, '/api/live2d-fatfish?op=ext-token')
  assert.equal(REPORT_INTERVAL_MS, 1000)
  assert.equal(BACKOFF_CAP_MS, 30000)
  assert.equal(UNAUTHORIZED_HINT, '未授权：请在扩展弹窗点「保存」完成一次授权')
  assert.equal(IPV6_PERMISSION_ERROR, 'IPv6 地址暂不支持授权，请用 127.0.0.1')
  assert.deepEqual(DEFAULT_SETTINGS, {
    endpoint: 'http://127.0.0.1:8080',
    token: '',
    tokenSource: 'auto',
    enabled: true,
  })
})

test('buildPayload：字段顺序与契约完全一致', () => {
  const payload = buildPayload({
    url: 'https://www.bilibili.com/video/BV1xx?p=1',
    title: '第 1 集',
    video: { currentTime: 12.3456, duration: 1440.9876, paused: false, muted: true, playbackRate: 1.5 },
    fullscreen: true,
    at: 1764687600000,
  })
  assert.deepEqual(Object.keys(payload), [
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
  assert.equal(payload.url, 'https://www.bilibili.com/video/BV1xx?p=1')
  assert.equal(payload.title, '第 1 集')
  assert.equal(payload.currentTime, 12.346)
  assert.equal(payload.duration, 1440.988)
  assert.equal(payload.paused, false)
  assert.equal(payload.muted, true)
  assert.equal(payload.playbackRate, 1.5)
  assert.equal(payload.fullscreen, true)
  assert.equal(payload.at, 1764687600000)
})

test('buildPayload：NaN/Infinity/负数/非布尔一律归一，不把脏值发给宿主', () => {
  const before = Date.now()
  const payload = buildPayload({
    url: 'https://example.com/',
    title: ' 标题\n\t带控制字符 ',
    video: {
      currentTime: Number.NaN,
      duration: Number.POSITIVE_INFINITY,
      paused: 0,
      muted: 'yes',
      playbackRate: 0,
    },
    fullscreen: 'true',
    at: Number.NaN,
  })
  assert.equal(payload.currentTime, 0)
  assert.equal(payload.duration, 0)
  assert.equal(payload.paused, false)
  assert.equal(payload.muted, false)
  assert.equal(payload.playbackRate, 1)
  assert.equal(payload.fullscreen, false)
  assert.equal(payload.title, '标题 带控制字符')
  assert.ok(payload.at >= before, '缺省 at 用当前时间')
})

test('buildPayload：负时间归零，标题截断 300 字符', () => {
  const payload = buildPayload({
    url: 'https://example.com/',
    title: '🐟'.repeat(400),
    video: { currentTime: -1, duration: -2, paused: true, muted: false, playbackRate: 2 },
    at: 1,
  })
  assert.equal(payload.currentTime, 0)
  assert.equal(payload.duration, 0)
  assert.equal(payload.title.length, 300)
  assert.equal(payload.paused, true)
})

test('canReport：1Hz 边界', () => {
  assert.equal(canReport(0, 1000), true, '首次允许')
  assert.equal(canReport(1000, 1999), false, '不足 1000ms')
  assert.equal(canReport(1000, 2000), true, '正好 1000ms')
  assert.equal(canReport(1000, 2001), true)
  assert.equal(canReport(2000, 1500), false, '时钟回拨时保守丢弃')
  assert.equal(canReport(1000, 0), false, '没有有效时钟')
  assert.equal(canReport(1000, 1500, 500), true, '自定义间隔')
})

test('backoffDelay：1s→2s→4s…封顶 30s', () => {
  assert.equal(backoffDelay(0), 0)
  assert.equal(backoffDelay(-3), 0)
  assert.equal(backoffDelay(1), 1000)
  assert.equal(backoffDelay(2), 2000)
  assert.equal(backoffDelay(3), 4000)
  assert.equal(backoffDelay(4), 8000)
  assert.equal(backoffDelay(5), 16000)
  assert.equal(backoffDelay(6), 30000, '32s 封顶到 30s')
  assert.equal(backoffDelay(30), 30000)
  assert.equal(backoffDelay(1000), 30000)
})

test('shouldAttempt：退避闸门', () => {
  assert.equal(shouldAttempt(1000, 0), true)
  assert.equal(shouldAttempt(999, 1000), false)
  assert.equal(shouldAttempt(1000, 1000), true)
  assert.equal(shouldAttempt(0, 0), false)
})

test('normalizeEndpoint：内部严格模式仍只保留 protocol//host:port', () => {
  assert.deepEqual(normalizeEndpoint('http://127.0.0.1:8080'), {
    ok: true,
    endpoint: 'http://127.0.0.1:8080',
    protocol: 'http:',
    host: '127.0.0.1',
    port: '8080',
  })
  assert.equal(normalizeEndpoint('127.0.0.1:8080').endpoint, 'http://127.0.0.1:8080', '缺协议自动补 http')
  assert.equal(normalizeEndpoint('http://localhost:8080/').endpoint, 'http://localhost:8080', '去尾斜杠')
  assert.equal(normalizeEndpoint('http://127.0.0.1').port, '80', '缺端口用默认端口')
  assert.equal(normalizeEndpoint('https://127.0.0.1:8080').protocol, 'https:')

  assert.equal(normalizeEndpoint('').ok, false)
  assert.equal(normalizeEndpoint('   ').ok, false)
  assert.equal(normalizeEndpoint('http://127.0.0.1:8080/api').ok, false, '严格模式仍拒绝路径')
  assert.equal(normalizeEndpoint('http://127.0.0.1:8080/?x=1').ok, false, '严格模式仍拒绝参数')
  assert.equal(normalizeEndpoint('http://u:p@127.0.0.1:8080').ok, false, '拒绝凭据')
  assert.equal(normalizeEndpoint('ftp://127.0.0.1').ok, false, '只支持 http(s)')
  assert.equal(normalizeEndpoint('http://').ok, false, '空主机')
})

test('parseEndpointInput：完整 DSH 链接 → 只留 origin，?token= 不返回明文', () => {
  // 用户原话里的形状：http://127.0.0.1:8080/?token=XXXX
  const withToken = parseEndpointInput('http://127.0.0.1:8080/?token=WEB_LOGIN_TOKEN')
  assert.equal(withToken.ok, true)
  assert.equal(withToken.endpoint, 'http://127.0.0.1:8080')
  assert.equal(withToken.protocol, 'http:')
  assert.equal(withToken.host, '127.0.0.1')
  assert.equal(withToken.port, '8080')
  assert.equal(withToken.hadPath, false)
  assert.equal(withToken.hadQuery, true)
  assert.equal(withToken.hadHash, false)
  assert.equal(withToken.hadToken, true, '应识别链接里带过 token')
  assert.equal(withToken.dropped, true)
  assert.equal(Object.hasOwn(withToken, 'token'), false, '绝不把 Web token 放在解析结果里')
  assert.doesNotMatch(JSON.stringify(withToken), /WEB_LOGIN_TOKEN/, '解析结果不得包含 token 明文')

  // 带 path + hash 的完整 URL（反向代理 /win 入口，模拟任意远端主机）
  const full = parseEndpointInput('https://dsh.example.com:8443/win?token=abc123#/chat')
  assert.equal(full.ok, true)
  assert.equal(full.endpoint, 'https://dsh.example.com:8443')
  assert.equal(full.hadPath, true)
  assert.equal(full.hadQuery, true)
  assert.equal(full.hadHash, true)
  assert.equal(full.hadToken, true)

  // 裸 host:port / 裸 host
  assert.equal(parseEndpointInput('127.0.0.1:8080').endpoint, 'http://127.0.0.1:8080')
  assert.equal(parseEndpointInput('  localhost:8080  ').endpoint, 'http://localhost:8080')
  assert.equal(parseEndpointInput('http://127.0.0.1').port, '80')
  assert.equal(parseEndpointInput('https://127.0.0.1:8444/x').protocol, 'https:')

  // 非法串
  assert.equal(parseEndpointInput('').ok, false)
  assert.equal(parseEndpointInput('   ').ok, false)
  assert.equal(parseEndpointInput('not a url').ok, false)
  assert.equal(parseEndpointInput('ftp://127.0.0.1:21').ok, false, '只支持 http(s)')
  assert.equal(parseEndpointInput('http://u:p@127.0.0.1:8080').ok, false, '拒绝凭据')
  assert.equal(parseEndpointInput('http://').ok, false, '空主机')
})

test('originOfUrl / endpointOrigin：规范化比较', () => {
  assert.equal(originOfUrl('http://127.0.0.1:8080/?token=x#y'), 'http://127.0.0.1:8080')
  assert.equal(originOfUrl('https://a.example:8444/win'), 'https://a.example:8444')
  assert.equal(originOfUrl('http://127.0.0.1:80/x'), 'http://127.0.0.1', '默认端口归一')
  assert.equal(originOfUrl('chrome://extensions'), '')
  assert.equal(originOfUrl('not a url'), '')
  assert.equal(originOfUrl(''), '')
  assert.equal(endpointOrigin('http://localhost:8080'), 'http://localhost:8080')
  assert.equal(endpointOrigin('bad'), '')
})

test('IPv6：normalizeEndpoint / parseEndpointInput / origin / postUrl 都保留方括号', () => {
  assert.deepEqual(normalizeEndpoint('http://[::1]:3082'), {
    ok: true,
    endpoint: 'http://[::1]:3082',
    protocol: 'http:',
    host: '[::1]',
    port: '3082',
  })
  assert.equal(normalizeEndpoint('[::1]:3082').endpoint, 'http://[::1]:3082', '裸 IPv6:port 自动补 http')
  assert.equal(normalizeEndpoint('http://[::1]').endpoint, 'http://[::1]:80', '缺端口补默认端口')
  assert.equal(normalizeEndpoint('https://[::1]:8443').endpoint, 'https://[::1]:8443')
  assert.equal(normalizeEndpoint('http://[::1').ok, false, '不闭合的 IPv6 仍然拒绝')

  const parsed = parseEndpointInput('http://[::1]:3082/?token=WEB_LOGIN_TOKEN#/chat')
  assert.equal(parsed.ok, true)
  assert.equal(parsed.endpoint, 'http://[::1]:3082')
  assert.equal(parsed.host, '[::1]')
  assert.equal(parsed.port, '3082')
  assert.equal(parsed.hadToken, true)
  assert.doesNotMatch(JSON.stringify(parsed), /WEB_LOGIN_TOKEN/)

  assert.equal(endpointOrigin('http://[::1]:3082'), 'http://[::1]:3082')
  assert.equal(originOfUrl('http://[::1]:3082/x'), 'http://[::1]:3082')
  assert.equal(postUrl('http://[::1]:3082'), 'http://[::1]:3082/desktop/live2d/video')

  assert.equal(isIpv6Host('[::1]'), true)
  assert.equal(isIpv6Host('::1'), false, 'URL.hostname 的 IPv6 一定带方括号')
  assert.equal(isIpv6Host('127.0.0.1'), false)
  assert.equal(isIpv6Origin('http://[::1]:3082'), true)
  assert.equal(isIpv6Origin('http://localhost:3082'), false)
  assert.equal(isIpv6Origin('not a url'), false)

  // IPv6 不在静态 host_permissions 内：必须走运行时授权。
  const check = isEndpointAllowed('http://[::1]:3082')
  assert.equal(check.ok, true)
  assert.equal(check.optional, true)
  assert.equal(check.origin, 'http://[::1]:3082')
  assert.equal(permissionPatternForOrigin('http://[::1]:3082'), 'http://[::1]:3082/*')
})

test('permissionPatternForOrigin：origin + /*，非法地址返回空串', () => {
  assert.equal(permissionPatternForOrigin('http://127.0.0.1:8080'), 'http://127.0.0.1:8080/*')
  assert.equal(permissionPatternForOrigin('https://dsh.example.com:8443/win?token=x'), 'https://dsh.example.com:8443/*')
  assert.equal(permissionPatternForOrigin('http://[::1]:3082'), 'http://[::1]:3082/*')
  assert.equal(permissionPatternForOrigin('chrome://extensions'), '')
  assert.equal(permissionPatternForOrigin(''), '')
})

test('fetchFailureReason：https 的 TypeError 归为证书问题，http 仍是网络不可达', () => {
  const fetchError = new TypeError('Failed to fetch')
  assert.equal(fetchFailureReason('http://127.0.0.1:8080', fetchError), '网络不可达')
  assert.equal(fetchFailureReason('http://dsh.example.com:8080', fetchError), '网络不可达')
  assert.equal(fetchFailureReason('https://dsh.example.com:8443', fetchError), 'https 证书可能不受信任')
  assert.equal(fetchFailureReason('https://127.0.0.1:8443/', fetchError), 'https 证书可能不受信任')

  const aborted = Object.assign(new Error('aborted'), { name: 'AbortError' })
  assert.equal(fetchFailureReason('https://dsh.example.com:8443', aborted), '请求超时')
  assert.equal(fetchFailureReason('not a url', fetchError), '网络不可达', '坏地址按普通失败处理')
  assert.equal(fetchFailureReason('https://dsh.example.com:8443', new Error('boom')), '网络不可达')

  assert.equal(isHttpsEndpoint('https://dsh.example.com:8443'), true)
  assert.equal(isHttpsEndpoint('http://dsh.example.com:8443'), false)
  assert.equal(isHttpsEndpoint('not a url'), false)
})

test('isPlausibleExtToken：只收长度/字符集都像宿主 token 的值', () => {
  const good = 'A'.repeat(43)
  assert.equal(isPlausibleExtToken(good), true)
  assert.equal(isPlausibleExtToken(`  ${good}\n`), true, '首尾空白可 trim')
  assert.equal(isPlausibleExtToken('short'), false)
  assert.equal(isPlausibleExtToken('x'.repeat(513)), false)
  assert.equal(isPlausibleExtToken('has space in token'), false)
  assert.equal(isPlausibleExtToken(42), false)
  assert.equal(isPlausibleExtToken(null), false)
})

test('isEndpointAllowed：便利清单免授权，其余（含 IPv6/远端）走 optional', () => {
  assert.equal(isEndpointAllowed('http://127.0.0.1:8080').ok, true)
  assert.equal(isEndpointAllowed('http://127.0.0.1:8080').optional, false)
  assert.equal(isEndpointAllowed('http://localhost:8080').ok, true)
  assert.equal(isEndpointAllowed('http://127.0.0.1:3082').optional, false)
  assert.equal(isEndpointAllowed('http://localhost:3000').optional, false)
  assert.equal(isEndpointAllowed('http://127.0.0.1:5173').optional, false)
  assert.equal(isEndpointAllowed('http://127.0.0.1:8081').ok, true, '其他回环端口走 optional 运行时确认')
  assert.equal(isEndpointAllowed('http://127.0.0.1:8081').optional, true)
  assert.equal(isEndpointAllowed('https://127.0.0.1:8080').ok, true, 'https 走 optional origin 授权')
  assert.equal(isEndpointAllowed('https://127.0.0.1:8080').optional, true)
  assert.equal(isEndpointAllowed('http://10.0.0.2:8080').ok, true, '远端 IP 走 optional origin 授权')
  assert.equal(isEndpointAllowed('http://10.0.0.2:8080').optional, true)
  assert.equal(isEndpointAllowed('not a url').ok, false)

  const portCheck = isEndpointAllowed('http://127.0.0.1:9090')
  assert.equal(portCheck.ok, true)
  assert.equal(portCheck.optional, true)
  assert.match(portCheck.reason, /授权/)
  const hostCheck = isEndpointAllowed('https://dsh.example.com:8443')
  assert.equal(hostCheck.ok, true)
  assert.equal(hostCheck.optional, true)
})

test('postUrl：拼接冻结路径，非法地址退回默认', () => {
  assert.equal(postUrl('http://127.0.0.1:8080'), 'http://127.0.0.1:8080/desktop/live2d/video')
  assert.equal(postUrl('http://localhost:8080/'), 'http://localhost:8080/desktop/live2d/video')
  assert.equal(postUrl('not a url'), 'http://127.0.0.1:8080/desktop/live2d/video')
})

test('normalizeSettings：坏地址回默认，tokenSource 兼容旧版', () => {
  assert.deepEqual(normalizeSettings({}), {
    endpoint: 'http://127.0.0.1:8080',
    token: '',
    tokenSource: 'auto',
    enabled: true,
  })
  assert.deepEqual(normalizeSettings({ endpoint: 'http://127.0.0.1:9999', token: ' abc ', tokenSource: 'manual', enabled: false }), {
    endpoint: 'http://127.0.0.1:9999',
    token: 'abc',
    tokenSource: 'manual',
    enabled: false,
  })
  assert.equal(normalizeSettings({ endpoint: 'not a url' }).endpoint, 'http://127.0.0.1:8080')
  assert.equal(normalizeSettings({ token: 42 }).token, '')

  // 0.1.0 升级：只有 token、没有 tokenSource —— 当作手动，绝不让自动值覆盖
  assert.equal(normalizeSettings({ token: 'legacy-token-123456' }).tokenSource, 'manual')
  assert.equal(normalizeSettings({ token: 'legacy', tokenSource: 'auto' }).tokenSource, 'auto')
  assert.equal(normalizeSettings({ token: '', tokenSource: 'manual' }).tokenSource, 'manual')
})

test('formatClock：毫秒时间戳 → HH:MM:SS，空值破折号', () => {
  assert.equal(formatClock(0), '—')
  assert.equal(formatClock(Number.NaN), '—')
  const stamp = new Date(2026, 0, 2, 9, 5, 7).getTime()
  assert.equal(formatClock(stamp), '09:05:07')
})

test('statusView：优先级 = 地址 > token > 开关 > 失败 > 成功', () => {
  assert.equal(
    statusView({ endpointCheck: { ok: false, reason: '端口 9090 未授权' }, tokenSet: false }).label,
    '地址未授权',
  )
  const waiting = statusView({ endpointCheck: { ok: true }, tokenSet: false })
  assert.equal(waiting.label, '等待 token')
  assert.equal(waiting.detail, '等待从 DSH 页面自动获取（请打开 DSH 页面）')

  assert.equal(statusView({ tokenSet: true, enabled: false }).label, '上报已关闭')
  assert.equal(
    statusView({ tokenSet: true, enabled: true, lastFailAt: 20, lastOkAt: 10, lastError: 'HTTP 401' }).label,
    '未连接',
  )
  assert.equal(statusView({ tokenSet: true, enabled: true, lastOkAt: 10, lastFailAt: 5 }).label, '已连接')

  const idle = statusView({ tokenSet: true, tokenSource: 'auto', enabled: true })
  assert.equal(idle.label, '等待上报')
  assert.match(idle.detail, /已自动获取 token/)
  assert.equal(
    statusView({ tokenSet: true, tokenSource: 'manual', enabled: true }).detail,
    '打开一个带 video 的页面',
  )

  const failed = statusView({ tokenSet: true, lastFailAt: 20, lastOkAt: 10, lastError: '网络不可达' })
  assert.equal(failed.tone, 'bad')
  assert.equal(failed.detail, '网络不可达')
})

test('statusTimeoutView：1.5s 没回话必须显示「未连接」', () => {
  const view = statusTimeoutView()
  assert.equal(view.label, '未连接')
  assert.equal(view.tone, 'bad')
  assert.match(view.detail, /1\.5 秒/)
  assert.match(statusTimeoutView('自定义原因').detail, /自定义原因/)
})

test('tokenView / saveHint：等待自动获取、已自动获取、手动优先', () => {
  assert.equal(tokenView({ tokenSet: false }).text, '留空：打开 DSH 页面后自动获取 token')
  assert.equal(tokenView({ tokenSet: true, tokenSource: 'auto' }).text, '已自动获取 token')
  assert.equal(tokenView({ tokenSet: true, tokenSource: 'manual' }).text, '手动 token 已保存（优先于自动获取）')

  assert.equal(saveHint({ tokenSet: false, hadWebToken: false }), '已识别地址；token 将自动获取')
  const withWebToken = saveHint({ tokenSet: false, hadWebToken: true })
  assert.match(withWebToken, /已识别地址；token 将自动获取/)
  assert.match(withWebToken, /Web 登录 token/)
  assert.equal(saveHint({ tokenSet: true, tokenSource: 'auto' }), '已自动获取 token')
  assert.match(saveHint({ tokenSet: true, tokenSource: 'manual' }), /手动 token 优先/)
})
