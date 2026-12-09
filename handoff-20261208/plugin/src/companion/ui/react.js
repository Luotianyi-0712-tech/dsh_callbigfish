/**
 * React 惰性解析 + `el()` 别名：`src/companion/ui/**` 里所有组件共用一份。
 *
 * DSH 的 Web 客户端把 `react` 注入成 CommonJS 依赖（`require('react')`）；
 * Node 测试里没有 `require`，于是 `React === null`，组件统一 `if (!React) return null`。
 * 与 `bubble.js` / `panels.js` 同一模式，只是从「每个文件抄一遍」收成一处。
 */
export const React = typeof require === 'function' ? require('react') : null

/** React.createElement 的小别名：组件内部少写一点样板。 */
export function el(type, props, ...children) {
  return React.createElement(type, props, ...children)
}
