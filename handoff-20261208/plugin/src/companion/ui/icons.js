/**
 * 图标：内联 SVG（24 网格 / stroke 1.7 / round cap+join / currentColor）+ 大肥鱼本体。
 *
 * 图标是纯数据（`ICONS`）+ 一个渲染器（`renderIcon`），Node 测试可以直接断言数据，
 * 不需要 React；大肥鱼本体是系统 emoji 🐳（不手画、不引图片）。
 */
import { React, el } from './react.js'

/**
 * 图标描述（纯数据，Node 测试可直接断言，不需要 React）。
 * `parts` 里每个元素渲染成 `<tag attrs>`，默认继承外层的 stroke 设置。
 */
export const ICONS = Object.freeze({
  /** 微信视频通话式镜头：圆角机身 + 右侧三角镜头。 */
  videoCall: Object.freeze({
    viewBox: '0 0 24 24',
    strokeWidth: 1.7,
    fill: 'none',
    parts: Object.freeze([
      Object.freeze({ tag: 'rect', attrs: Object.freeze({ x: 2.5, y: 5.5, width: 12, height: 13, rx: 3.5 }) }),
      Object.freeze({ tag: 'path', attrs: Object.freeze({ d: 'M14.5 10.4 21.2 6.6v10.8l-6.7-3.8z' }) }),
    ]),
  }),
  /** 陪伴设置：两条滑杆 + 两个圆钮。 */
  sliders: Object.freeze({
    viewBox: '0 0 24 24',
    strokeWidth: 1.7,
    fill: 'none',
    parts: Object.freeze([
      Object.freeze({ tag: 'path', attrs: Object.freeze({ d: 'M4 8h16' }) }),
      Object.freeze({ tag: 'circle', attrs: Object.freeze({ cx: 9.2, cy: 8, r: 2.6 }) }),
      Object.freeze({ tag: 'path', attrs: Object.freeze({ d: 'M4 16h16' }) }),
      Object.freeze({ tag: 'circle', attrs: Object.freeze({ cx: 15, cy: 16, r: 2.6 }) }),
    ]),
  }),
})

export function renderIcon(name, { size = 18, color = 'currentColor', title = '', extra = null } = {}) {
  const icon = ICONS[name]
  if (!React || !icon) return null
  const children = icon.parts.map((part, index) => el(part.tag, { key: `p${index}`, ...part.attrs }))
  if (extra) children.push(extra)
  return el('svg', {
    viewBox: icon.viewBox,
    width: size,
    height: size,
    fill: icon.fill,
    stroke: icon.strokeWidth ? color : 'none',
    strokeWidth: icon.strokeWidth || undefined,
    strokeLinecap: icon.strokeWidth ? 'round' : undefined,
    strokeLinejoin: icon.strokeWidth ? 'round' : undefined,
    color,
    'aria-hidden': title ? undefined : 'true',
    role: title ? 'img' : undefined,
    focusable: 'false',
    style: { display: 'block', flex: '0 0 auto', color },
  }, ...children)
}

/** 视频通话镜头图标（默认 18px，颜色继承 currentColor）。 */
export function VideoCallIcon({ size = 18, color = 'currentColor', title = '' } = {}) {
  if (!React) return null
  return renderIcon('videoCall', { size, color, title })
}

/** 陪伴设置（滑杆）图标。 */
export function SettingsIcon({ size = 18, color = 'currentColor', title = '' } = {}) {
  if (!React) return null
  return renderIcon('sliders', { size, color, title })
}

/**
 * 大肥鱼本体：内联 SVG 剪影（H28）。
 *
 * 之前是系统 emoji 🐳：Windows 上是扁的 Segoe 鲸、macOS 上是立体鲸、没有
 * Noto Color Emoji 的 Linux 直接豆腐块，同一个 `size` 三平台占位都不同；徽标
 * 只有 11 px 时更糊。现在是一条按 24 网格画的鲸鱼，颜色走 currentColor，
 * 眼睛用 evenodd 挖孔（不依赖任何字体/图片/网络）。
 */
export const WHALE_ICON = Object.freeze({
  viewBox: '0 0 24 24',
  /** 填充面：身体（含眼睛挖孔）+ 尾鳍。 */
  fills: Object.freeze([
    Object.freeze({
      // 身体：椭圆轮廓（头在左），第二个子路径是眼睛 → evenodd 挖空。
      d: 'M10.2 8.2a8 4.8 0 1 0 0 9.6a8 4.8 0 1 0 0 -9.6Z M6 11.3a1.1 1.1 0 1 0 0 2.2a1.1 1.1 0 1 0 0 -2.2Z',
      fillRule: 'evenodd',
    }),
    Object.freeze({
      // 尾鳍：从身体右端向右展开的两片叶子。
      d: 'M16.4 13C19.2 12 21.9 9.7 23.3 7.7C23.6 7.3 24 7.6 23.9 8.1L22.6 13L23.9 17.9C24 18.4 23.6 18.7 23.3 18.3C21.9 16.3 19.2 14 16.4 13Z',
    }),
  ]),
  /** 线条：喷水（只在 >=32 px 时才看得出，11 px 徽标里不会糊成一团）。 */
  strokes: Object.freeze([
    Object.freeze({ d: 'M7.1 7.6c-.1-1.3 .5-2.3 1.5-2.9 M5.3 8.3c-1-.2-1.7-.8-2.1-1.7' }),
  ]),
})

/** 空态 / 徽标 / 设置页会话卡共用的大肥鱼标记（内联 SVG，任意尺寸）。 */
export function WhaleMark({ size = 96, title = '', color = 'currentColor' } = {}) {
  if (!React) return null
  const children = [
    ...WHALE_ICON.fills.map((part, index) => el('path', {
      key: `f${index}`,
      d: part.d,
      fill: color,
      fillRule: part.fillRule || undefined,
      stroke: 'none',
    })),
    ...WHALE_ICON.strokes.map((part, index) => el('path', {
      key: `s${index}`,
      d: part.d,
      fill: 'none',
      stroke: color,
      strokeWidth: 1.1,
      strokeLinecap: 'round',
      strokeLinejoin: 'round',
    })),
  ]
  return el('svg', {
    'data-fatfish-whale': 'svg',
    viewBox: WHALE_ICON.viewBox,
    width: size,
    height: size,
    role: title ? 'img' : undefined,
    'aria-label': title || undefined,
    'aria-hidden': title ? undefined : 'true',
    focusable: 'false',
    style: { display: 'inline-block', flex: '0 0 auto', color, userSelect: 'none' },
  }, ...children)
}

/* 图标到此为止：音 / 设置页 / 面板组件都不在这个文件里（见 pages/ 与 panels/）。 */
