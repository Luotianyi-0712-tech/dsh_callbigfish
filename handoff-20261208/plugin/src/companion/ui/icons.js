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

/** 大肥鱼本体：直接用系统鲸鱼 emoji（不再手画剪影，也不引图片）。 */
export const WHALE_GLYPH = '🐳'
/** 系统 emoji 字体栈（颜色由 emoji 自带，没有 color 参数）。 */
export const WHALE_EMOJI_FONT = '"Apple Color Emoji","Segoe UI Emoji","Noto Color Emoji",sans-serif'

/** 空态 / 徽标 / 设置页会话卡共用的大肥鱼标记。 */
export function WhaleMark({ size = 96, title = '' } = {}) {
  if (!React) return null
  return el('span', {
    'data-fatfish-whale': 'emoji',
    role: title ? 'img' : undefined,
    'aria-label': title || undefined,
    'aria-hidden': title ? undefined : 'true',
    title: title || undefined,
    style: {
      display: 'inline-flex',
      alignItems: 'center',
      justifyContent: 'center',
      fontSize: size,
      lineHeight: 1,
      fontFamily: WHALE_EMOJI_FONT,
      userSelect: 'none',
    },
  }, WHALE_GLYPH)
}

/* 图标到此为止：音 / 设置页 / 面板组件都不在这个文件里（见 pages/ 与 panels/）。 */
