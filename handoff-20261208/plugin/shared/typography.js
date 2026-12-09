/**
 * Typography shared by every surface (§H27).
 *
 * The stage, the bubble, the companion panels, the voice panel, the desktop
 * page and the "not built yet" page each carried a hand-written `font-family`
 * list. Three of them were missing a CJK face — on Windows the small panel
 * title fell back to plain `sans-serif` while its neighbour used YaHei, so the
 * same panel rendered two different typefaces. One stack, in preference order:
 *
 *   system-ui          the OS UI face (Segoe UI on Windows, SF on macOS)
 *   Segoe UI           Windows, when `system-ui` is not understood
 *   Microsoft YaHei    Simplified Chinese on Windows
 *   PingFang SC        Simplified Chinese on macOS
 *   Noto Sans CJK SC   Linux
 *   sans-serif         last resort
 *
 * Pure JS (one string): importable from the host, the Web bundle and the
 * desktop page alike.
 */
export const FONT_STACK = 'system-ui, "Segoe UI", "Microsoft YaHei", "PingFang SC", "Noto Sans CJK SC", sans-serif'
