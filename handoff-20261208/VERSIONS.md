# 版本与提交（2026-12-08）

> **历史文档（2026-12-08）**：最新状态见 [docs/2026-12-09-current-state.md](../docs/2026-12-09-current-state.md)。本文只保留当时的现场记录；路径、主机、版本、测试数可能已过时，不要按本文部署或回滚。

| 工件 | 版本 | 分支 | commit | 备注 |
|---|---|---|---|---|
| 外层仓库 | — | `task/dialogue-humanlike` | `3261e85` | 含 2026-12-07 工作树；`shell/src-tauri/capabilities/remote.json` 为脏改（已复制） |
| 插件源码 | **0.6.10** | `task/win-fix-impl` | `cd072a0` | 场景删除 + 通话自动 show_window；65/65 tests |
| 插件包 | 0.6.10 | — | — | `artifacts/dsh-live2d-fatfish-0.6.10.tgz`，sha256 `bbfb7b27adb3297696b8d4775022ec2baf49e9e98a91d9bc06ab28487eccae89` |
| 桌面壳 | **2.1.0** | `task/shell-win-fix` | `e64a996` | same-monitor（foreground）+ FullyInside + hosts 修复 + Session 0 + show_window |
| 壳 exe | 2.1.0 | — | — | `artifacts/fatfish-shell-2.1.0-EF84.exe`，sha256 `EF8406A654634F85592687524840EDF8F02FC7EFD799C001EABB52394DEE4BE4` |
| 诊断/交接 | — | `live2d-diagnosis-20261207` | 见 `docs/` | 报告、runbook、review、0.6.10 说明 |

## 运行中版本（交接时）

- A（Windows 8080）：插件 **0.6.9**、壳 **2.1.0 EF84**、`--host=main`；0.6.10 未装。
- B（Linux 8444）：插件 **0.6.9**（热重载）、`live2d-companion-linux`；0.6.10 未装；screen bridge 8444 已停。
- 两小时授权 2026-12-08 00:12 到期；之后未再操作电脑。

## 提交范围（插件）

`51bcbaa`（0.6.9 B1/B2）→ `cd072a0`（0.6.10 P0）。建议在 Windows 上从 `plugin/` 直接改，不要拿旧 0.6.8/0.6.9 包覆盖。

## 回滚

- 插件：`dsh plugin --profile web add <旧 tgz>`；配置备份 `~/.dsh/backups/web-*.bak-b069-20261207-231437`。
- 壳：`E:\apps\FatFish\fatfish-shell.exe.bak-2.1.0-*`。
- Linux 服务：本次未重启 8444；如重启失败：`journalctl -u dsh-web -n 100 --no-pager`。
