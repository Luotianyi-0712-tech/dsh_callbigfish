/**
 * W6 · boot subsystem: host info handshake.
 *
 * Moved verbatim out of `desktop-stage.js:1543-1613` (W6 Step 5). `/info` is
 * the sole source of the perf config and the protocol gate.
 */
import { normalizePerf } from '../../perf.js'
import { DESKTOP_PROTOCOL } from '../pure.js'
import { INFO_URL } from '../pure/constants.js'

export function createInfo(ctx, api) {
  const { win, doc, handle } = ctx

  async function loadInfo() {
    const readInfo = () => win.fetch(INFO_URL, { cache: 'no-store', credentials: 'same-origin' })
    let response
    try {
      response = await readInfo()
    } catch (error) {
      api.showError({
        key: 'info',
        title: '宿主信息不可用',
        message: `GET /desktop/live2d/info 失败：${String(error?.message || error)}`,
        hint: '确认 host 在线；点击重试会重新绑定并读取 info。',
      })
      return null
    }
    if (response.status === 401) {
      // P2-6: the bind cookie expired (12h) — renew once from page memory.
      const renewed = await api.reauthenticate('GET /info 401')
      if (renewed) {
        try {
          response = await readInfo()
        } catch (error) {
          api.showError({
            key: 'info',
            title: '宿主信息不可用',
            message: `重新绑定后 GET /desktop/live2d/info 仍失败：${String(error?.message || error)}`,
            hint: '确认 host 在线；点击重试会重新绑定并读取 info。',
          })
          return null
        }
      }
    }
    if (!response.ok) {
      if (response.status === 401) {
        api.requireRebind('GET /info 仍返回 401')
        return null
      }
      api.showError({
        key: 'info',
        title: '宿主信息不可用',
        message: `宿主信息请求被拒绝（HTTP ${response.status}）。`,
        hint: '检查 desktop.enabled 与 Origin 配置。',
      })
      return null
    }
    let info = null
    try {
      info = await response.json()
    } catch (error) {
      api.showError({ key: 'info', title: '宿主信息损坏', message: `info 不是合法 JSON：${String(error?.message || error)}` })
      return null
    }
    handle.protocol = info?.protocol ?? null
    handle.info = info
    handle.perf = normalizePerf(info?.perf)
    handle.fpsCap = api.currentFps()
    doc.documentElement.dataset.fatfishFps = String(handle.fpsCap)
    if (info?.hostId) doc.documentElement.dataset.fatfishHost = String(info.hostId)
    if (info?.stageVersion != null) doc.documentElement.dataset.fatfishStageVersion = String(info.stageVersion)
    if (info?.protocol !== DESKTOP_PROTOCOL) {
      api.showError({
        key: 'protocol',
        title: '宿主协议不匹配',
        message: `需要 protocol=${DESKTOP_PROTOCOL}，宿主返回 ${info?.protocol == null ? '缺失' : info.protocol}。拒绝挂载以避免半兼容状态。`,
        hint: '升级 host 插件到桌面鱼 v2，或把桌面壳降级到匹配版本。',
      })
      return null
    }
    api.clearError('info')
    api.clearError('protocol')
    return info
  }

  return { loadInfo }
}
