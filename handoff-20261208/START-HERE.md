# START HERE — 大肥鱼 Live2D Windows 交接包（2026-12-08）

> **历史文档（2026-12-08）**：最新状态见 [docs/2026-12-09-current-state.md](../docs/2026-12-09-current-state.md)。本文只保留当时的现场记录；路径、主机、版本、测试数可能已过时，不要按本文部署或回滚。

## 这是什么

这是 2026-12-07 那一轮 Windows 实测 + 0.6.10 代码修复后的**完整源码与交接**，供你在 Windows 上直接开下一轮修改/测试。

**当前真实状态：A 基本通，B 运行级通但页面内鱼未通；0.6.10 代码已改、测试 65/65，但还没部署到 Windows。**
不要把这个包当成“已完成验收”。

## 目录

| 目录 | 内容 |
|---|---|
| `outer/` | 外层仓库源码（分支 `task/dialogue-humanlike`，commit `3261e85`；已含 2026-12-07 工作树） |
| `plugin/` | 插件源码 **0.6.10**（分支 `task/win-fix-impl`，commit `cd072a0`；含 src/test/lib/scripts） |
| `shell/` | 桌面壳源码 **2.1.0**（分支 `task/shell-win-fix`，commit `e64a996`；含 core/dist/src-tauri） |
| `docs/` | 诊断计划、执行记录、独立验收 FAIL 清单、0.6.10 修复说明、下一轮 runbook |
| `artifacts/` | 0.6.10 tgz、2.1.0 壳 exe（EF84，最新 same-monitor + full clamp） |
| `evidence/` | A/B 关键截图与 state JSON（只作参考，不是全量证据） |

## 最先读

1. `HANDOFF.md` — 当前问题、已修/未修、文件与 commit。
2. `QUICKSTART.md` — Windows 上装插件/建壳/起 DSH/跑 S1–S4。
3. `ISSUES.md` — 独立验收的 P0/P1/P2 清单，下一轮照着改。
4. `VERSIONS.md` — 版本、分支、sha、回滚。

## 三条硬提醒

- **不要在 `E:\root\...` 直接启动 exe**：实测会 `0xC0000409`。壳放 `E:\apps\FatFish`，项目源码放 `E:\root\projects\live2d-fatfish`。
- **0.6.10 没在 Windows 跑过**：装完必须点一次「陪伴通话」确认鱼自动出现；不要只看文件已复制。
- **鱼窗截图会被 `WDA_EXCLUDEFROMCAPTURE` 排除**：整屏截图看不到鱼不代表鱼不在；用 CDP `Page.captureScreenshot` 抓舞台，或临时把窗口 affinity 设为 `WDA_NONE` 再截。

完整注意事项在 `HANDOFF.md` §5。
