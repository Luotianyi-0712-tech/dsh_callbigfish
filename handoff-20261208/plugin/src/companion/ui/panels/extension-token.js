/**
 * P3-A · 扩展 token 行：点一下把 token 写进剪贴板，**永不画进 DOM**。
 */
import { React, el } from '../react.js'
import { BTN, MUTED } from '../tokens.js'
import { extensionPortsHint } from '../view-model.js'

/** Copy the extension token without ever painting it into the DOM. */
export function ExtensionTokenRow() {
  const [notice, setNotice] = React.useState('')
  const copy = React.useCallback(async () => {
    setNotice('')
    try {
      const response = await fetch('/api/live2d-fatfish?op=ext-token', { credentials: 'same-origin', cache: 'no-store' })
      const body = await response.json()
      if (!body || body.ok !== true || typeof body.token !== 'string') {
        setNotice('读取失败（宿主未启用扩展接口）')
        return
      }
      const token = body.token
      const clipboard = typeof navigator !== 'undefined' ? navigator.clipboard : null
      if (!clipboard || typeof clipboard.writeText !== 'function') {
        setNotice('浏览器拒绝剪贴板，请到宿主 stateDir 取 ext-token')
        return
      }
      await clipboard.writeText(token)
      setNotice(`已复制（${token.length} 字符，不显示）${body.extIdHint ? ` · 扩展 ID ${body.extIdHint}` : ''}`)
    } catch (error) {
      setNotice(`读取失败：${String(error?.message || error)}`)
    }
  }, [])
  return el('div', {
    'data-testid': 'live2d-ext-token',
    style: { display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center', ...MUTED },
  },
  el('button', { type: 'button', style: BTN, onClick: () => { void copy() } }, '扩展 token：复制'),
  el('span', { style: { fontSize: 11 } }, '首次打开本设置即生成（扩展首次上报前 /video 会 401，属预期）'),
  el('span', { style: { fontSize: 11 } }, extensionPortsHint()),
  notice ? el('span', { 'data-testid': 'live2d-ext-notice', style: { fontSize: 11, color: '#9FE7FF' } }, notice) : null)
}
