# 对应问题 / 独立验收 FAIL 清单（下一轮照着改）

来源：fresh-context 验收员 + 2026-12-07/08 实测。**实现者自验不算数；每条都要在 Windows 上重跑。**

## 已修（0.6.10，未部署）

| 项 | 改动 | 测试 |
|---|---|---|
| S1 自动显示鱼 | `plugin/src/desktop-stage.js` `autoShowForCall()`：`ringing/active/dialing/pending` → `safeInvoke('show_window')` | 65/65 |
| 场景按钮删除 | `plugin/src/panels.js` 删 `COMPANION_SCENES`/场景行/10 按钮；`companion-ui.js` 删 `sceneButtonsFor`/import | 65/65 |
| 场景 prompt 删除 | `plugin/src/companion/session-bridge.js` 删 `SCENE_SECTION` + `systemPrompt.section` 注入 | 65/65（断言无 `live2d:scene`） |

## 仍未修（按优先级）

### P0

1. **0.6.10 未部署/未实点**：S1 必须点「陪伴通话」看鱼自动出现，不能只看代码。
2. **B 页面内可见鱼**：
   - `src/client.js:375-377` `shouldRenderWebOverlay` 在 `desktopConnected` 时返回 false；
   - B 的 screen bridge 被当成 desktop 客户端 → 8444 页面鱼让位；
   - `desktop.hideWebSurface:false` 应禁用 handover，但需客户端 config 重载/重启；当前 `/desktop/live2d/info` 仍 `surface=desktop`（这是 desktop route 标签；真正看客户端 config）。
3. **B 设置/通话 UI 证据**：
   - 正确 B 设置页：`evidence/B-settings-069-20261207-2321.png`；
   - `B-call-…2323.png` 地址栏是 8080，是 A，不是 B；B 通话目前只有 API 证据。

### P1

4. **same-monitor 不完整**：`shell/src-tauri/src/guards.rs` 只给 foreground 加同屏判断；`presentation` / capture overlay 仍全局隐藏。要么扩展，要么在文档里明确取舍。
5. **S2 间隔回读**：`A-state.json` 仍 `minGapSec=3`；没有 15 秒回读/频率前后对比。
6. **S4 同框证据**：`A-fish-video-bubble-2306.png` 是 DSH 图片查看器里的合成图，不是一次成图；需要鱼+视频+气泡同框，以及非浏览器画面。
7. **设置页误报**：「宿主会话接口超时，稍后自动重试」「模型目录读不到」用户可见；C10 未做。

### P2

8. **静默丢句**：`plugin/src/companion/session-bridge.js` `voiceInFlight` 直接 return（668 附近），未写 `lastSilent`；main-busy/publish-failed 只计数。
9. **pin 失败静默**：`plugin/src/client.js:111-118` `pinCompanionSession` catch 吞掉；可加 toast/可见状态。
10. **托盘/菜单中文视觉**：AC1 只到日志级，四条中文未亲见；需截图。

## 证据修正

- `B-settings-069-20261207-2320.png` 是 8444 首页，不是设置页；用 `2321`。
- `B-call-069-20261207-2323.png` 是 A（8080）；B 只算 API 级。
- `A-fish-guardfix-2303.png` 证明鱼可见；但 reviewer 认为与守卫“同屏全屏应隐藏”矛盾（可能是截图工具抢前台），不能单独证明 same-monitor 修复；需重取最终进程启动/guard 日志。

## 验收员原话结论

“代码底子有进展，但用户要的四场景和‘无场景限制’还没闭环，证据也有标错；不能收工。”
