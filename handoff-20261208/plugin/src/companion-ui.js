/**
 * 陪伴 2.0 · DSH 侧「陪伴通话」与「陪伴设置」客户端 UI 的唯一公开入口。
 *
 * 两个面（一个 `sidebar.panellist` 入口对应一个 `main` 页面）：
 *   - 陪伴通话（`live2d-call`）        —— 点开就是打电话：connecting(1500ms) →
 *                                       iris（鱼本体信号条纹乱码 → 在桌宠位置成体）→ live。
 *   - 陪伴设置（`live2d-call-settings`）—— 会话 / 模型 / 说话 / 看屏幕 / 配对 / 扩展 token / 最近通话。
 * 其它 seat：会话行前的 16px 陪伴徽标、会话「⋯」菜单里的设为陪伴会话 / 开始 / 挂断。
 *
 * **本文件只做 re-export**：实现全部在 `src/companion/ui/**`（tokens / icons / controls /
 * styles / hooks / view-model / pages/** / panels/** / slots），公开面与拆分前逐字一致
 * （63 个名字）。内部组件（Section/LabelRow/Switch、StageBackdrop、ConnectingStage、
 * CallBar、EmptyCallState、SpeechSection…）只在各自模块 export，不从门面转出。
 */
export { CALL_STAGE_CSS } from './call-fx.js'
export {
  CALL_FLOOR_MS, CALL_FLOOR_REDUCED_MS, CALL_GLITCH_MS, CALL_IRIS_MS, CALL_REVEAL_MS,
  CALL_RESTART_GRACE_MS, CALL_TIMEOUT_MS, FONT, MOTION, TOKENS,
} from './companion/ui/tokens.js'
export { ICONS, SettingsIcon, VideoCallIcon, WHALE_EMOJI_FONT, WHALE_GLYPH, WhaleMark } from './companion/ui/icons.js'
export { COMPANION_CSS } from './companion/ui/styles.js'
export {
  PASSION_TIERS, SPEECH_GAP_PRESETS, badgeFor, callBarLabel, callBarTimerText, callButtonFor,
  callPhaseDataset, callPhaseFor, callStatusText, connectingFloorMs, conversationTargetOf,
  dndStaleLabel, extensionPortsHint, gapRemainingSeconds, holdIrisPhase, ignoredMinutesLeft,
  menuActionFor, muteIsActive, muteRemainingText, pairedDeviceRows, pairingCountdown,
  passionTierFor, pendingPairRows, prefersReducedMotion, quietHoursLines, quietLine, recordLine,
  relativeTime, screenToggleHint, screenToggleLabel, silentReasonText, speechGapSeconds,
} from './companion/ui/view-model.js'
export { CallPanelPage } from './companion/ui/pages/call.js'
export { CompanionSettingsPage, SETTINGS_SECTION_IDS } from './companion/ui/pages/settings.js'
export { CallPanelIcon, CompanionBadge, CompanionMenuCall, CompanionSettingsIcon } from './companion/ui/panels/badge.js'
export { ExtensionTokenRow } from './companion/ui/panels/extension-token.js'
export { PAIRING_POLL_INTERVAL_MS, PairingPanel } from './companion/ui/panels/pairing.js'
export { ScreenToggleRow } from './companion/ui/panels/screen-toggle.js'
export { WakeCompanionRow } from './companion/ui/panels/wake.js'
export { registerCompanionSlots } from './companion/ui/slots.js'
