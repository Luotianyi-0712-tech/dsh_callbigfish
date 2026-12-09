/**
 * W6 · offline ("standby but alive") configuration.
 *
 * Moved verbatim out of `desktop-stage.js` (W6 Step 5).
 */
import { MODEL_FILE } from './constants.js'

/**
 * R10 M6 · offline ("standby but alive") configuration.
 *
 * The packaged page carries `window.__FATFISH_OFFLINE__ = {assetBase, label}`;
 * its bundled model/core live next to the page under that base. Detection must
 * be cheap and pure so tests can drive it without a DOM.
 */
export function resolveOfflineConfig(win) {
  const value = win && typeof win === 'object' ? win.__FATFISH_OFFLINE__ : null
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return { enabled: false, assetBase: '', label: '离线', modelUrl: null, coreUrl: null }
  }
  const raw = typeof value.assetBase === 'string' && value.assetBase.trim()
    ? value.assetBase.trim()
    : '/offline'
  const assetBase = raw.replace(/\/+$/, '') || '/offline'
  const label = typeof value.label === 'string' && value.label.trim() ? value.label.trim() : '离线'
  return {
    enabled: true,
    assetBase,
    label,
    modelUrl: `${assetBase}/model/${encodeURIComponent(MODEL_FILE)}`,
    coreUrl: `${assetBase}/core/live2dcubismcore.min.js`,
  }
}

/** The fake `info` the offline page reports (contract §B.3). */
export const OFFLINE_INFO = Object.freeze({
  hostId: 'offline',
  label: '离线',
  protocol: 1,
  stageVersion: 2,
})
