/**
 * N4C · comic speech bubble.
 *
 * Drawn as plain DOM (no JSX, no CSS files): a white/dark speech balloon with a
 * 2px ink border, a tail that points back at the character's head, clamped to
 * the viewport with four-way flipping, at most six lines before it scrolls, and
 * click-to-skip.
 *
 * N4-2 adds scroll-follow:
 *  - new characters keep the newest line visible while the reader is at the
 *    bottom (`follow = true`);
 *  - a manual wheel/drag/scroll-bar move turns follow off for good until the
 *    reader comes back to the bottom; the first 2 s after the manual move are
 *    additionally reported as a lock (`data-follow-locked`) so a stray
 *    programmatic scroll can never fight the reader;
 *  - a new reply (text that is not a growth of the previous text) and a fresh
 *    mount (session switch) jump back to the top;
 *  - the six-line height never changes while the reply streams: an inner body
 *    element owns the scrolling so the outer balloon stays put.
 *
 * The follow decision is a pure function (`followAfterUserScroll`,
 * `followAfterContent`) so it can be tested without a DOM; the component is
 * only the glue between those functions and the scroll element. Observability:
 * `data-follow`, `data-scroll-top`, `data-scroll-height` and friends.
 *
 * React is pulled lazily so this module stays importable from a Node test.
 */

const LINE_HEIGHT = 20
const MAX_LINES = 6
const TAIL = 12
const MARGIN = 8

/** How long after a manual scroll the bubble will not steal the position. */
export const FOLLOW_TIMEOUT_MS = 2000
/** Pixels of slack that still count as "the reader is at the bottom". */
export const SCROLL_TOLERANCE = 2

const PALETTES = {
  light: { bg: '#fffdf6', fg: '#1b2430', border: '#1b2430', shadow: 'rgba(27,36,48,0.18)' },
  dark: { bg: '#1c222b', fg: '#f1f6fc', border: '#f1f6fc', shadow: 'rgba(0,0,0,0.55)' },
}

function prefersDark() {
  if (typeof window === 'undefined' || !window.matchMedia) return false
  try {
    return window.matchMedia('(prefers-color-scheme: dark)').matches
  } catch {
    return false
  }
}

export function viewportSize() {
  if (typeof window === 'undefined') return { width: 1024, height: 768 }
  return { width: window.innerWidth || 1024, height: window.innerHeight || 768 }
}

/* ------------------------------------------------------------------ */
/* scroll-follow state machine (pure)                                  */
/* ------------------------------------------------------------------ */

function metricNumber(value) {
  const n = Number(value)
  return Number.isFinite(n) ? Math.max(0, n) : 0
}

/** Normalise the scroll geometry of one element into plain numbers. */
export function scrollMetrics(metrics = {}) {
  return {
    scrollTop: metricNumber(metrics.scrollTop ?? metrics.top),
    scrollHeight: metricNumber(metrics.scrollHeight ?? metrics.height),
    clientHeight: metricNumber(metrics.clientHeight ?? metrics.client),
  }
}

/** Largest legal scrollTop for this geometry. */
export function maxScrollTop(metrics = {}) {
  const { scrollHeight, clientHeight } = scrollMetrics(metrics)
  return Math.max(0, scrollHeight - clientHeight)
}

/** True when the visible window is within `tolerance` px of the bottom. */
export function isNearBottom(metrics = {}, tolerance = SCROLL_TOLERANCE) {
  const { scrollTop, scrollHeight, clientHeight } = scrollMetrics(metrics)
  if (scrollHeight <= clientHeight) return true
  return scrollHeight - scrollTop - clientHeight <= Math.max(0, metricNumber(tolerance))
}

/**
 * The new follow state after the reader moved the viewport.
 * At the bottom follow resumes; anywhere else follow is switched off and the
 * 2 s lock window starts now (`manualUntil`).
 */
export function followAfterUserScroll(state = {}, metrics = {}, now = 0) {
  const m = scrollMetrics(metrics)
  const atBottom = isNearBottom(m)
  return {
    follow: atBottom,
    manualUntil: atBottom ? 0 : metricNumber(now) + FOLLOW_TIMEOUT_MS,
    top: m.scrollTop,
    atBottom,
  }
}

/**
 * Where the viewport should be after the text changed (or on mount).
 *
 * - `reset` (new reply / fresh mount) puts the reader at the top and re-arms
 *   follow;
 * - while following, the viewport tracks the newest line;
 * - while not following, the reader's position is kept (clamped to the new
 *   geometry) and follow stays off until they scroll back down.
 */
export function followAfterContent(state = {}, metrics = {}, now = 0, options = {}) {
  const m = scrollMetrics(metrics)
  const max = maxScrollTop(m)
  if (options.reset) {
    return { follow: true, manualUntil: 0, top: 0, atBottom: m.scrollHeight <= m.clientHeight }
  }
  if (state.follow === false) {
    const top = Math.min(m.scrollTop, max)
    return {
      follow: false,
      manualUntil: metricNumber(state.manualUntil),
      top,
      atBottom: isNearBottom({ ...m, scrollTop: top }),
    }
  }
  return { follow: true, manualUntil: 0, top: max, atBottom: true }
}

/** True while the 2 s "do not steal my scroll" window is still open. */
export function followLocked(state = {}, now = 0) {
  return state.follow === false && metricNumber(state.manualUntil) > metricNumber(now)
}

/* ------------------------------------------------------------------ */
/* placement                                                           */
/* ------------------------------------------------------------------ */

/**
 * Place a bubble of `width`x`height` near the head anchor, flipping when the
 * preferred side does not fit and clamping the result inside the viewport.
 * Returns { left, top, placement, tailOffset } in screen coordinates.
 *
 * `anchor.fallback` (desktop only, see `bubbleAnchorForBounds` in stage.js):
 * when the preferred side cannot hold this bubble, prefer that fallback anchor
 * (below the face, tail on the top edge) over the generic left/right/bottom
 * order — otherwise a long reply would flip next to, or above, the hair with
 * its tail pointing away from the head. Web anchors have no `fallback`, so
 * their behaviour is byte-for-byte unchanged.
 */
export function placeBubble(anchor = {}, size = {}, viewport = viewportSize()) {
  const width = Math.max(120, size.width || 260)
  const height = Math.max(40, size.height || 80)
  const ax = Number.isFinite(anchor.x) ? anchor.x : viewport.width / 2
  let ay = Number.isFinite(anchor.y) ? anchor.y : viewport.height / 2
  const prefer = anchor.placement || 'top'
  const fits = {
    top: ay - TAIL - height >= MARGIN,
    bottom: ay + TAIL + height <= viewport.height - MARGIN,
    left: ax - TAIL - width >= MARGIN,
    right: ax + TAIL + width <= viewport.width - MARGIN,
  }
  const order = [prefer, 'top', 'left', 'right', 'bottom']
  let placement = order.find(side => fits[side]) || 'top'

  const fallback = anchor.fallback
  if (!fits[prefer] && fallback && Number.isFinite(fallback.y)) {
    const side = fallback.placement === 'top' ? 'top' : 'bottom'
    const fFits = side === 'bottom'
      ? fallback.y + TAIL + height <= viewport.height - MARGIN
      : fallback.y - TAIL - height >= MARGIN
    if (fFits) {
      placement = side
      ay = fallback.y
    }
  }

  let left = ax - width / 2
  let top = ay - TAIL - height
  if (placement === 'bottom') top = ay + TAIL
  if (placement === 'left') {
    left = ax - TAIL - width
    top = ay - height / 2
  }
  if (placement === 'right') {
    left = ax + TAIL
    top = ay - height / 2
  }

  const maxLeft = Math.max(MARGIN, viewport.width - width - MARGIN)
  const maxTop = Math.max(MARGIN, viewport.height - height - MARGIN)
  const clampedLeft = Math.min(maxLeft, Math.max(MARGIN, left))
  const clampedTop = Math.min(maxTop, Math.max(MARGIN, top))

  // Keep the tail aimed at the head even after clamping: the offset is how far
  // the bubble slid away from the anchor.
  let tailOffset = 0
  if (placement === 'top' || placement === 'bottom') {
    tailOffset = Math.min(width / 2 - TAIL * 2, Math.max(-(width / 2 - TAIL * 2), ax - (clampedLeft + width / 2)))
  } else {
    tailOffset = Math.min(height / 2 - TAIL * 2, Math.max(-(height / 2 - TAIL * 2), ay - (clampedTop + height / 2)))
  }

  return { left: clampedLeft, top: clampedTop, placement, tailOffset, width, height }
}

function tailStyle(placement, tailOffset, palette) {
  const base = {
    position: 'absolute',
    width: TAIL,
    height: TAIL,
    background: palette.bg,
    boxSizing: 'border-box',
  }
  if (placement === 'top') {
    return {
      ...base,
      left: `calc(50% + ${tailOffset}px - ${TAIL / 2}px)`,
      bottom: -TAIL / 2,
      borderRight: `2px solid ${palette.border}`,
      borderBottom: `2px solid ${palette.border}`,
      transform: 'rotate(45deg)',
    }
  }
  if (placement === 'bottom') {
    return {
      ...base,
      left: `calc(50% + ${tailOffset}px - ${TAIL / 2}px)`,
      top: -TAIL / 2,
      borderLeft: `2px solid ${palette.border}`,
      borderTop: `2px solid ${palette.border}`,
      transform: 'rotate(45deg)',
    }
  }
  if (placement === 'left') {
    return {
      ...base,
      top: `calc(50% + ${tailOffset}px - ${TAIL / 2}px)`,
      right: -TAIL / 2,
      borderRight: `2px solid ${palette.border}`,
      borderTop: `2px solid ${palette.border}`,
      transform: 'rotate(45deg)',
    }
  }
  return {
    ...base,
    top: `calc(50% + ${tailOffset}px - ${TAIL / 2}px)`,
    left: -TAIL / 2,
    borderLeft: `2px solid ${palette.border}`,
    borderBottom: `2px solid ${palette.border}`,
    transform: 'rotate(45deg)',
  }
}

/* ------------------------------------------------------------------ */
/* component                                                           */
/* ------------------------------------------------------------------ */

/**
 * SpeechBubble({ text, visible, anchor, onSkip, theme = 'auto', done = false })
 * `visible` is the partially revealed string; when absent the whole `text` is
 * shown. Clicking (or Enter/Space when focused) calls `onSkip`.
 *
 * The body scrolls inside a fixed six-line window. Observability attributes on
 * the root: `data-follow`, `data-scroll-top`, `data-scroll-height`,
 * `data-scroll-client-height`, `data-scroll-max`, `data-scroll-lines`,
 * `data-follow-locked`, `data-overflow` and `data-body-chars`.
 */
export function SpeechBubble({ text = '', visible, anchor, onSkip, theme = 'auto', done = false }) {
  const React = typeof require === 'function' ? require('react') : null
  if (!React) return null
  const useLayout = React.useLayoutEffect || React.useEffect
  const [autoDark, setAutoDark] = React.useState(() => prefersDark())
  const [vp, setVp] = React.useState(() => viewportSize())

  const bodyRef = React.useRef(null)
  const lastBodyRef = React.useRef(null)
  const followRef = React.useRef(true)
  const manualUntilRef = React.useRef(0)
  const lastAutoTopRef = React.useRef(-1)
  const [view, setView] = React.useState(() => ({ follow: true, top: 0, height: 0, client: 0, manualUntil: 0 }))

  React.useEffect(() => {
    if (theme !== 'auto' || typeof window === 'undefined' || !window.matchMedia) return undefined
    const media = window.matchMedia('(prefers-color-scheme: dark)')
    const onChange = () => setAutoDark(media.matches)
    media.addEventListener?.('change', onChange)
    return () => media.removeEventListener?.('change', onChange)
  }, [theme])

  React.useEffect(() => {
    if (typeof window === 'undefined') return undefined
    const onResize = () => setVp(viewportSize())
    window.addEventListener('resize', onResize)
    return () => window.removeEventListener('resize', onResize)
  }, [])

  const shown = typeof visible === 'string' ? visible : text
  const body = shown || ''
  const dark = theme === 'dark' || (theme === 'auto' && autoDark)
  const palette = dark ? PALETTES.dark : PALETTES.light
  const maxHeight = LINE_HEIGHT * MAX_LINES + 22
  const wanted = { width: 280, height: Math.min(maxHeight, 26 + Math.ceil(Math.max(1, body.length) / 17) * LINE_HEIGHT) }
  const box = placeBubble(anchor, wanted, vp)

  const sample = element => ({
    scrollTop: element.scrollTop,
    scrollHeight: element.scrollHeight,
    clientHeight: element.clientHeight,
  })

  // Keep the newest line visible; never fight a reader who scrolled up.
  useLayout(() => {
    const element = bodyRef.current
    if (!element) return
    const metrics = sample(element)
    const previous = lastBodyRef.current
    const firstMount = previous === null
    // A non-prefix change is a new reply (or a settled rewrite): top + follow.
    const newReply = !firstMount && !body.startsWith(previous)
    lastBodyRef.current = body
    const next = followAfterContent(
      { follow: followRef.current, manualUntil: manualUntilRef.current, top: metrics.scrollTop },
      metrics,
      Date.now(),
      { reset: firstMount || newReply },
    )
    if (metrics.scrollTop !== next.top) {
      element.scrollTop = next.top
      lastAutoTopRef.current = element.scrollTop
    }
    followRef.current = next.follow
    manualUntilRef.current = next.manualUntil
    setView({
      follow: next.follow,
      top: element.scrollTop,
      height: element.scrollHeight,
      client: element.clientHeight,
      manualUntil: next.manualUntil,
    })
  }, [body, done, vp])

  // Expire the 2 s lock even when no new text arrives, so `data-follow-locked`
  // is honest for screenshots and the reader is never treated as "locked"
  // forever (follow itself still waits for a scroll back to the bottom).
  React.useEffect(() => {
    if (!view.manualUntil) return undefined
    const delay = Math.max(0, view.manualUntil - Date.now())
    const timer = setTimeout(() => {
      manualUntilRef.current = 0
      setView(previous => (previous.manualUntil ? { ...previous, manualUntil: 0 } : previous))
    }, delay + 16)
    return () => clearTimeout(timer)
  }, [view.manualUntil])

  const onScroll = event => {
    const element = event.currentTarget
    const metrics = sample(element)
    const programmatic = Math.abs(metrics.scrollTop - lastAutoTopRef.current) < 1
    if (programmatic) {
      // Our own layout scroll: refresh the numbers, keep the follow state.
      setView(previous => (
        previous.top === metrics.scrollTop && previous.height === metrics.scrollHeight && previous.client === metrics.clientHeight
          ? previous
          : { ...previous, top: metrics.scrollTop, height: metrics.scrollHeight, client: metrics.clientHeight }
      ))
      return
    }
    const next = followAfterUserScroll(
      { follow: followRef.current, manualUntil: manualUntilRef.current },
      metrics,
      Date.now(),
    )
    followRef.current = next.follow
    manualUntilRef.current = next.manualUntil
    setView({
      follow: next.follow,
      top: metrics.scrollTop,
      height: metrics.scrollHeight,
      client: metrics.clientHeight,
      manualUntil: next.manualUntil,
    })
  }

  const skip = (event) => {
    event?.preventDefault?.()
    onSkip?.()
  }

  const scrollMax = Math.max(0, view.height - view.client)
  const locked = view.manualUntil > 0 && Date.now() < view.manualUntil

  return React.createElement(
    'div',
    {
      id: 'live2d-speech-bubble',
      'data-testid': 'live2d-speech-bubble',
      'data-theme': dark ? 'dark' : 'light',
      'data-placement': box.placement,
      'data-follow': String(view.follow),
      'data-scroll-top': String(Math.round(view.top)),
      'data-scroll-height': String(Math.round(view.height)),
      'data-scroll-client-height': String(Math.round(view.client)),
      'data-scroll-max': String(Math.round(scrollMax)),
      'data-scroll-lines': String(MAX_LINES),
      'data-line-height': String(LINE_HEIGHT),
      'data-follow-timeout-ms': String(FOLLOW_TIMEOUT_MS),
      'data-follow-locked': String(locked),
      'data-overflow': String(view.height > view.client + 1),
      'data-body-chars': String(body.length),
      role: 'button',
      tabIndex: 0,
      'aria-live': 'off',
      'aria-label': '大肥鱼说话气泡，点击跳过',
      onClick: skip,
      onKeyDown: event => {
        if (event.key === 'Enter' || event.key === ' ') skip(event)
      },
      style: {
        position: 'fixed',
        left: box.left,
        top: box.top,
        width: box.width,
        boxSizing: 'border-box',
        padding: '9px 13px',
        background: palette.bg,
        color: palette.fg,
        border: `2px solid ${palette.border}`,
        borderRadius: 16,
        boxShadow: `3px 3px 0 ${palette.shadow}`,
        font: `500 14px/${LINE_HEIGHT}px -apple-system, "PingFang SC", "Microsoft YaHei", sans-serif`,
        pointerEvents: 'auto',
        cursor: 'pointer',
        userSelect: 'none',
        zIndex: 2,
        transition: 'opacity 160ms ease',
        opacity: done ? 0.92 : 1,
      },
    },
    React.createElement('div', { style: { ...tailStyle(box.placement, box.tailOffset, palette), pointerEvents: 'none' } }),
    React.createElement(
      'div',
      {
        ref: bodyRef,
        'data-testid': 'live2d-speech-bubble-body',
        onScroll,
        style: {
          maxHeight: LINE_HEIGHT * MAX_LINES,
          overflowY: 'auto',
          overflowX: 'hidden',
          overscrollBehavior: 'contain',
          whiteSpace: 'pre-wrap',
          wordBreak: 'break-word',
          userSelect: 'none',
          scrollbarWidth: 'thin',
        },
      },
      body,
      done ? null : React.createElement('span', {
        'aria-hidden': 'true',
        style: { display: 'inline-block', width: 7, marginLeft: 2, background: palette.fg, opacity: 0.55, animation: 'none' },
      }, '▍'),
    ),
  )
}

export { LINE_HEIGHT, MAX_LINES }
export default SpeechBubble
