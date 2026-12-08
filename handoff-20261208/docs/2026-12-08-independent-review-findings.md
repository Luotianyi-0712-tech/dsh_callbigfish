# 独立验收（fresh-context）结论与修正（2026-12-08 00:00）

验收员：acceptance-reviewer（未操作 Windows；代码/证据级）。结论：**不能收工**。

## 真实 FAIL / 未验

1. **S1 自动显示鱼未接线（P0）**
   - `show_window` 只在壳里；`grep -rn show_window plugin/src` 为空；插件通话 `ringing/active` 没有调用它。
   - 之前 A 通话截图里的鱼可能是手动/CDP 显示，不能证明“点通话自动出现”。
2. **场景限制未删干净（P0）**
   - `src/panels.js:348` 仍有 10 个场景按钮，已编译进 `lib/client.js` / `lib/desktop-stage.js`。
   - `src/session-bridge.js:445-457` 仍注册 `live2d:scene` 规则；`scene-policy.js` 仍有场景静默提示。
   - 用户原话“场景限制，删除吧我觉得没用”未满足。
3. **B 的两张证据标错（P0 证据问题）**
   - `B-settings-069-20261207-2320.png` 是 8444 DSH 首页，不是陪伴设置；正确的设置页是 `B-settings-069-20261207-2321.png`。
   - `B-call-069-20261207-2323.png` 地址栏是 127.0.0.1:8080，是 A 宿主，不是 B；B 通话目前只有 API 证据。
4. **S2 / S4 直接操作证据不足（P1）**
   - S2 没有 15 秒回读/说话频率前后对比；`A-state.json` 仍 `minGapSec=3`。
   - S4 的 `A-fish-video-bubble-2306.png` 是 DSH 图片查看器里的合成图，不是“鱼+视频+气泡”一次成图；非浏览器画面没有画面证据。
5. **same-monitor 修复不完整（P1）**
   - 只给 `foreground` 加了同屏判断；`presentation`/捕获浮层仍全局隐藏。
   - 最终 2.1.0 构建（EF84）的 `booting shell=2.1.0` 启动日志与旧日志混在一起；需要重新取最终进程启动行 + guard hide/restore。
6. **静默丢弃/静默 pin 失败（P2）**
   - `session-bridge.js:668/695-697/715` 仍只记 `lastSilent`/计数，不向用户显示“这句被丢”。
   - `client.js:111-118` pin 失败被 catch 吞掉。
7. **B Web overlay 不可见**
   - `/desktop/live2d/info` 仍 `surface=desktop`；B 页无页面内鱼。桌面壳 `--host=linux` 可连（clients=2），但页面内鱼未验。

## 已确认的硬证据（可保留）

- A/B 会话 attach + pin + `blank=false` + turns>0；A `A-workspace.json`、B `workspace.json`/projcache。
- 插件 0.6.9；`npm test 65/65`。
- 壳 2.1.0；hosts 修复日志；A1 全屏恢复日志；B 通话 API start/end。
- A 的鱼可见性修复代码（same-monitor + FullyInside）与鱼+视频截图；但需重新取最终进程日志。

## 下一轮优先级

1. 接 `show_window` 到通话 ringing/active；重拍点击→鱼。
2. 删 `panels.js` 场景按钮 + `session-bridge` 场景规则 + `scene-policy` 提示；跑测试；发 0.6.10。
3. 重取最终 2.1.0 启动/guard 日志；把 same-monitor 扩展到 presentation/overlay（或明确只对 foreground 的取舍）。
4. 重跑 S2 15 秒回读、S4 鱼+视频+气泡同框、非浏览器画面；B 设置/通话 UI 用窗口句柄隔离重拍。
5. 静默丢弃/失败 pin 加可见提示或 pending 记录。
6. 修正证据命名，旧图归档标注，不再混用。
