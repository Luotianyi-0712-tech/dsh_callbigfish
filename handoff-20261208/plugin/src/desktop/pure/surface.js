/**
 * W6 · capture policy per platform (H22).
 *
 * Moved verbatim out of `desktop-stage.js` (W6 Step 5).
 */

/* ------------------------------------------------------------------ */
/* H22 · capture policy per platform                                   */
/* ------------------------------------------------------------------ */

/** The OS the page is running on, from the WebView's user agent. */
export function detectSurfacePlatform(win) {
  const nav = win && typeof win === 'object' ? win.navigator : null
  const ua = String(nav?.userAgent || '')
  const platform = String(nav?.platform || '')
  const probe = `${ua} ${platform}`.toLowerCase()
  if (!probe.trim()) return 'unknown'
  if (probe.includes('windows') || probe.includes('win32') || probe.includes('win64')) return 'windows'
  if (probe.includes('mac os') || probe.includes('macintosh') || probe.includes('macintel') || probe.includes('darwin')) return 'macos'
  if (probe.includes('linux') || probe.includes('x11') || probe.includes('android')) return 'linux'
  return 'unknown'
}

/** Text of the recording notice; null on Windows (excluded from capture). */
export const CAPTURE_VISIBLE_NOTICE = '此平台录屏会拍到桌宠'
export function captureNotice(platform) {
  return platform === 'windows' || platform === 'unknown' ? null : CAPTURE_VISIBLE_NOTICE
}

/**
 * H22: `WDA_EXCLUDEFROMCAPTURE` has no equivalent off Windows, so a screen
 * recording (OBS/QuickTime) *will* include the companion there. The shell's
 * capture module already answers `unsupported`; this is the visible half — a
 * single unobtrusive pill the owner can see once, never a modal.
 */
export function noteCapturePolicy(win, doc) {
  const platform = detectSurfacePlatform(win)
  const text = captureNotice(platform)
  const root = doc && doc.documentElement
  if (root && root.dataset) root.dataset.fatfishCapturePolicy = platform
  if (!text || !doc || !doc.body) return null
  if (doc.getElementById('fatfish-capture-notice')) return null
  const pill = doc.createElement('div')
  pill.id = 'fatfish-capture-notice'
  pill.setAttribute('role', 'status')
  pill.textContent = text
  pill.style.cssText = [
    'position:fixed', 'left:8px', 'bottom:8px', 'z-index:20',
    'padding:2px 8px', 'border-radius:999px',
    'background:rgba(11,22,38,.82)', 'border:1px solid rgba(255,255,255,.18)',
    'color:#dcecff', 'font:11px/1.5 system-ui, sans-serif',
    'pointer-events:none', 'opacity:.8', 'white-space:nowrap',
  ].join(';')
  doc.body.appendChild(pill)
  return pill
}
