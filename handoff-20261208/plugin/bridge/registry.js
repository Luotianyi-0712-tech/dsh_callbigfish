/**
 * Bridge registry — one live desktop bridge per plugin instance.
 *
 * `createBridge` stores the bridge here so routes (which are registered by a
 * different inject scope) and tests can reach the same bus/director without
 * threading a module-level dependency through every call site.
 */

let bridge = null

/** Install (or clear with null) the current desktop bridge. Returns it. */
export function setBridge(next) {
  bridge = next && typeof next === 'object' ? next : null
  return bridge
}

/** The current desktop bridge, or null when `desktop.enabled` is false. */
export function getBridge() {
  return bridge
}
