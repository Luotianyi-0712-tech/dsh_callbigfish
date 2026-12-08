# 实施验收（P0–P2）

> 2026-11-30 · 主人拍板 Balanced 30/20/15/10、说话 30、全屏/锁屏暂停及时恢复。
> 证据：`../../live2d-desktop/evidence/perf/win-20261130/impl/` + `docs/PERF-IMPLEMENTATION-REPORT.md`。

| AC | 结果 | 证据 |
|---|---|---|
| AC1 构建/部署 | **PASS** | `npm run build` 成功；36/36 test files pass；Windows 8080 `/desktop/live2d/info` 返回 `perf`（enabled/singleClock/30/20/15/10）；桌面页 `data-status=ready` |
| AC2 单时钟 30fps | **PASS** | active：29.5 更新/s、29.5 渲染/s、1.00 次/渲染、renderer 51.0%、GPU 17.4%、合计 70.5%（旧 140.6%） |
| AC3 档位 20/15 | **PASS** | idle：19.9/19.9、renderer 45.2%、合计 63.1%；deep：15/15、renderer 32.9%、合计 47.8%；`data-fatfish-fps`/`dataset.fps`/`perf.cap` 三处一致 |
| AC4 全屏/锁屏暂停 | **PASS（锁屏端到端待测）** | 页面 pause：updates=0、进程树 CPU 16.2%（非 0，WebView2 idle）；resume 19.9 更新/s（idle 20 档；95.9% 为同一次文本活跃 30fps 的 CPU）；全屏同一时刻 shell `visible=false` + 页面 `window_state.visible=false` + `data-fatfish-paused=true`；锁屏守卫 2s 防抖、`session_hidden` 抑制 report_ready/fallback/fullscreen 恢复；未实际锁屏 |
| AC5 交互/视觉 | **PASS（基本）** | 15fps 截图；`__FATFISH_DEBUG__.tap('head')` 返回 tap+摸头 mood；36/36 tests；未逐像素 11 区点击回归 |
| AC6 回滚 | **PASS（部署级）** | 备份 45 文件 + 安装/壳 SHA256 清单 `live2d-desktop/evidence/perf/win-20261130/impl/backup-manifest.json`；plugin `git switch task/desktop-v2-fix` + build/部署；shell `git switch task/r2-v2-report` + 重建；`perf.enabled:false` 仅放宽档位（60/30/30/10），不是旧双时钟 |
| AC7 git/构建 | **PASS** | plugin `task/perf-opt` `19941a1`/`b896109`/`2df33d7`/`1a7ad0a`/`c8dbaf3`；外层 `task/perf-opt` `5031a95`/`bb9684c`/`432d02c`；壳 exe SHA256 `6D58ECEA…5604FF`（23:43 构建） |

## 未做/注意

- 锁屏端到端测试（需主人同意，会锁屏）。
- `perf.enabled:false` 不恢复旧双时钟；完整回滚用备份/git。
- 15fps 观感、风扇/功耗/温度未测（只有 CPU/GPU 进程代理）。
- 手部 `HandSwitch` 视觉回归未做；v3 手势/表情路径未改。
