# 大肥鱼 Live2D 交接（2026-12-08）

> **历史文档（2026-12-08）**：最新状态见 [docs/2026-12-09-current-state.md](../docs/2026-12-09-current-state.md)。本文只保留当时的现场记录；路径、主机、版本、测试数可能已过时，不要按本文部署或回滚。

## 1. 一句话状态

- **A（Windows 8080）**：壳 2.1.0 + 插件 0.6.9 已运行；会话 attach/pin、human turn、屏幕观察、鱼可见性修复都有实测。
- **B（Linux 8444）**：插件 0.6.9 热重载生效；会话 attach/pin、turn、capture、通话 API 通过；**8444 页面内可见鱼未通**。
- **插件 0.6.10**：场景限制删除 + 通话自动 `show_window` 已写、65/65 测试过、**未部署**。
- **不能算完成**：S1 自动弹鱼/场景 UI/S2 间隔回读/S4 同框证据/B 页面鱼都还差运行级验收。

## 2. 源码位置与版本

| 工件 | 路径 | 分支 / commit |
|---|---|---|
| 外层 | `outer/` | `task/dialogue-humanlike` / `3261e85` |
| 插件 0.6.10 | `plugin/` | `task/win-fix-impl` / `cd072a0` |
| 壳 2.1.0 | `shell/` | `task/shell-win-fix` / `e64a996` |
| 0.6.10 包 | `artifacts/dsh-live2d-fatfish-0.6.10.tgz` | sha `bbfb7b27adb3297696b8d4775022ec2baf49e9e98a91d9bc06ab28487eccae89` |
| 壳 exe | `artifacts/fatfish-shell-2.1.0-EF84.exe` | sha `EF8406A6…` |

## 3. 已修（有证据）

- A 乱码：启动日志 `hosts: repaired 4 labels on disk`；hosts 四条中文正确。
- A 全屏恢复：`window visible=false reason=fullscreen` → `fullscreen ended; restoring window` → `visible=true`。
- A 会话：`live2d-companion-green` attach 到 `E:\GreenNote`、pinned、`blank=false`、turns=8。
- A 鱼可见性：副屏全屏误判改为 same-monitor（foreground 分支）；`fit_window` 改 `FullyInside`；新壳 EF84。
- B 0.6.9：`live2d-companion-linux` pin、`blank=false`、turns=5、capture 21/0、通话 API start/end。
- 场景限制（代码）：0.6.10 删除 `panels.js` 场景按钮、`companion-ui` 场景函数、`live2d:scene` prompt。
- S1（代码）：`desktop-stage` 在通话 `ringing/active` 自动 `safeInvoke('show_window')`。

## 4. 未修 / 未验（下一轮优先）

| 优先级 | 问题 | 位置/说明 |
|---|---|---|
| P0 | 0.6.10 未部署，S1 自动弹鱼未实点 | 安装 tgz → 点通话 → 看鱼 |
| P0 | B 页面内可见鱼 | `shouldRenderWebOverlay` 在任何桌面客户端连接时让位；B 的 screen bridge 被当桌面端。`desktop.hideWebSurface:false` 需客户端 config 重载/重启才生效 |
| P1 | same-monitor 只覆盖 foreground | `presentation` / capture overlay 仍全局；要么扩展，要么明确取舍 |
| P1 | S2 15 秒回读/频率变化无证据 | 设置页 `minGapSec` 仍是 3；需点 15 秒后回读 |
| P1 | S4 同框证据 | 需要鱼+视频+气泡一次成图；非浏览器画面也要 |
| P2 | 静默丢句 | `session-bridge.js` 的 `voiceInFlight` 直接 return，未写 `lastSilent` |
| P2 | pin 失败静默 | `client.js` 的 `pinSession` catch 吞掉 |
| P2 | 设置页“接口超时/模型目录读不到”误报 | 用户可见 |

## 5. Windows 注意事项（踩过的坑）

1. **Session 0 不能 GUI**：SSH 直接启动 exe 会崩；用 `DSH-Verify` / DSH-Interactive 计划任务（Session 1）。
2. **`E:\root` 启动 exe 会 0xC0000409**：安装/运行放 `E:\apps\FatFish`；项目源码放 `E:\root\projects`。
3. **鱼窗 WDA_EXCLUDEFROMCAPTURE**：整屏截图会主动排除鱼；验收鱼用 CDP `Page.captureScreenshot`，或临时 `SetWindowDisplayAffinity(hwnd,0)` 截完恢复。
4. **Chrome 单窗口多标签**：UIA 按名字会点到别的标签（8444/8080 混）；按窗口句柄或标签索引隔离，别用全局名字硬点。
5. **全屏守卫误判**：副屏 Chrome 铺满会让主屏鱼被隐藏；0.6.9/2.1.0 只修了 foreground 分支；presentation/捕获浮层仍全局。
6. **自动隐藏开关不持久**：托盘“全屏时自动隐藏”重启会回默认；需要保持可见就手动关。
7. **B Web overlay**：screen bridge 连接也会触发 let-way；要页面鱼就把 `desktop.hideWebSurface` 设 false 并重载客户端（或重启 dsh-web）。
8. **插件热重载**：Linux 8444 装 0.6.9 后热重载生效，无需重启；但 0.6.10 的客户端资产是否热更新未验，装完查版本/强刷。
9. **模型目录**：B 设置页“模型目录读不到”是误报；模型目录实际存在。
10. **密钥**：`hosts.json` / `desktop-token` 含 token，不要提交/贴出；本包 docs 不含密钥。

## 6. 回滚

- 壳：`E:\apps\FatFish\fatfish-shell.exe.bak-2.1.0-*`（部署时生成）；复制回即可。
- 插件：`~/.dsh/backups/web-package.json.bak-b069-*`、`web-cordis.patch.yml.bak-b069-*`；或 `dsh plugin --profile web add <0.6.9.tgz>`。
- Linux 服务：本包未重启 8444；如后续重启，`sudo systemctl restart dsh-web`，失败看 `journalctl -u dsh-web -n 100`。

## 7. 关键证据（相对 `evidence/`）

- `A-fish-guardfix-20261207-2303.png`：B 站全屏 + 鱼在右下（说明鱼可见性修复后的现场）。
- `A-fish-stage-bubble-20261207-2239.png`：CDP 舞台鱼+气泡。
- `B-settings-069-20261207-2321.png`：B 0.6.9「她的家（固定）」设置页。
- `A-state.json`、`A-workspace.json`、`A-projcache.json`、`B-state2.json`：A/B 会话/采集原始状态。
- `A-shell-log.txt`：2.1.0 启动 + hosts 修复 + 全屏恢复。
