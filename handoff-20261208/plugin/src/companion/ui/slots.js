/**
 * 槽位注册：把陪伴的每个 seat 一次性挂到 DSH 客户端。
 *
 * `poll` 是 `client.js` 里那个共享的 `session-status` store；没有 P2 路由的宿主
 * 只会让这些组件隐藏 / 空着，注册本身不受影响。
 */
import { CompanionBadge, CompanionMenuCall, CallPanelIcon, CompanionSettingsIcon } from './panels/badge.js'
import { CallPanelPage } from './pages/call.js'
import { CompanionSettingsPage } from './pages/settings.js'
import { conversationTargetOf } from './view-model.js'

/**
 * Register every companion seat. `poll` is the shared `session-status` store
 * from `client.js`; a host without the P2 routes simply answers 503 and the
 * components stay hidden/empty.
 *
 * @param {object} ctx DSH client plugin context (`slots`)
 * @param {{poll: object}} options
 */
export function registerCompanionSlots(ctx, { poll, pinBoundSession = false } = {}) {
  if (!ctx || !ctx.slots || !poll) return

  // 面板跳转：layout 服务在 shell 里注册；插件加载顺序不保证，所以每次调用时取值。
  const service = name => {
    try { return typeof ctx.get === 'function' ? ctx.get(name) || null : null } catch { return null }
  }
  const selectPanel = id => {
    try { service('layout')?.selectPanel?.(id) } catch {}
  }
  const pinSession = sessionId => {
    try {
      const result = service('uiWorkspace')?.pinSession?.(sessionId)
      if (result && typeof result.catch === 'function') result.catch(() => {})
    } catch {}
  }
  const openWorkspaceSession = sessionId => {
    let opened = false
    try {
      const workspace = service('uiWorkspace')
      const layout = service('layout')
      if (layout && typeof layout.selectPanel === 'function') {
        layout.selectPanel(null)
        opened = true
      }
      if (sessionId && typeof workspace?.openSession === 'function') {
        // 已知会话传 { sessionId } 最稳（SessionTarget），字符串形态各版本不一。
        workspace.openSession({ sessionId })
        opened = true
      }
    } catch {
      opened = false
    }
    return opened
  }

  const inject = () => ({
    poll,
    // B5: pinning the bound chat is opt-in (`companion.pinBoundSession`); the
    // companion Session itself is pinned by client.js from `op=companion-state`.
    pins: pinBoundSession ? { pinSession } : null,
    onOpenSettings: () => selectPanel('live2d-call-settings'),
    onOpenCall: () => selectPanel('live2d-call'),
    // B4: open her home Session, not the bound chat she is reading.
    onOpenConversation: () => openWorkspaceSession(conversationTargetOf(poll.getSnapshot())),
  })

  const register = (name, definition, component) => {
    ctx.slots.inject(name, () => ctx.slots.register({ name, ...definition }, component))
  }

  register('sidebar.session.row.leading', { id: 'live2d-companion-mark', order: 20, inject }, CompanionBadge)
  // §companion2.0: 普通会话不再有电话按钮——只保留「⋯」里的设为陪伴会话 / 通话。
  // 通话本身的一切 UI 只在「陪伴通话」对话框里（没有全局 HUD、没有悬浮卡）。
  register('sidebar.workspaces.session.menu.item', { id: 'live2d-companion-menu', order: 30, inject }, CompanionMenuCall)
  register('sidebar.panellist', {
    id: 'live2d-call',
    order: 20,
    label: () => '陪伴通话',
    inject,
  }, CallPanelIcon)
  register('main', { key: 'live2d-call', inject }, CallPanelPage)
  register('sidebar.panellist', {
    id: 'live2d-call-settings',
    order: 21,
    label: () => '陪伴设置',
    inject,
  }, CompanionSettingsIcon)
  register('main', { key: 'live2d-call-settings', inject }, CompanionSettingsPage)
}
