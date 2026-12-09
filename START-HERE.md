# START HERE — 大肥鱼 Live2D · 2026-12-09 清理线

> 先读这一页，再读 **`docs/2026-12-09-current-state.md`**（唯一当前真相：分支/提交、68 测试、构建、cargo、UI 证据、未部署项、回滚）。
> `handoff-20261208/{START-HERE,HANDOFF,QUICKSTART,VERSIONS}.md` 是 **2026-12-08 历史文档**，只保留当时的现场记录；里面的路径/主机/版本/测试数可能过时，不要按它部署。

## 现在是什么状态

2026-12-09 清理线（W0–W10）已在工作树 `dsh-0f6a57f6-e467` 落地，**未合并 master、未部署**：

| 片 | 内容 | 结果 |
|---|---|---|
| W0 | 测试解锁 + 跨平台（POSIX 权限/路径） | 68/68 |
| W1 | 删死代码 | 净 −3,801 行（生产源码 −3,230） |
| W2 | 公共值/工具单一来源 | 5+3+3+7+16 份副本收敛 |
| W3 | `routes.js` → 26 行门面 + `src/host` 31 模块 | op 集合 18 POST / 21 GET / 35 不变 |
| W4 | `companion-ui.js` → 37 行门面 + 18 模块 | 63 导出不变 |
| W5a/W5b | 换机/换屏/换平台 H1–H30 + 作者痕迹清零 | hardcodes 0 |
| W6 | `desktop-stage.js` → 278 行 + `src/desktop/` 25 模块 | 41 导出不变 |
| W7 | `client.js` 的 Stage → 5 模块 / 10 hook | 门面 281 行 |
| W8 | 真实界面验收环境 `tools/verify/` | Chrome CDP PASS |
| W9 | 可达性/硬编码/op 护栏 + 壳 29 命令 + 交付材料 | check 全绿 |
| W10 | 文档真相 + 低风险单源/命名 | 见 `docs/2026-12-09-w10-report.md` |

## 10 分钟自验

```powershell
cd handoff-20261208/plugin
node scripts/test-all.mjs              # 68/68
npm run build                          # lib/client.js + lib/desktop-stage.*
npm run check                          # reachability + hardcodes + op-inventory
node tools/check-companion-wiring.mjs  # 13/13（需先 build）

# 真实界面（仓库根目录；独立 profile + :3099，不碰用户服务）
cd ../..
node tools/verify/run-all.mjs --stop-after
```

壳（源码未部署）：`cd handoff-20261208/shell/src-tauri; cargo check --all-targets; cargo test` → 47/47。

## 证据在哪

- UI（W10 后）：`E:\root\evidence\live2d-fatfish\20261209-1839-cleanup-baseline`（4 张截图 + `cdp-steps.json/md` + `console.json`）。
- 桌面舞台 smoke：`20261209-1827-desktop-stage-smoke`。
- 各片报告：`docs/2026-12-09-w0…w7（含 W5a/W5b）、w9、w10-report.md`；W8 = `docs/2026-12-09-verify-harness.md`；当前状态 = `docs/2026-12-09-current-state.md`。

## 硬提醒

- **不要在 `E:\root\...` 直接启动 exe**：本机会 `0xC0000409`；壳放 `E:\apps\FatFish`。
- **不要重启用户服务**：本机 DSH `:3082` / tailnet `:8446` 只读；验收固定 `:3099`。
- **鱼窗截图会被 `WDA_EXCLUDEFROMCAPTURE` 排除**：整屏截图看不到鱼不代表没渲染；用 CDP `Page.captureScreenshot` 抓舞台。
- **12-08 文档不是当前状态**：入口在 `docs/2026-12-09-current-state.md`，部署/回滚以根 `PROJECT.md` 为准。

## 出问题回滚

见 `PROJECT.md` §回滚：源码 tag `backup/pre-cleanup-20261209`；完整备份 `E:\root\backups\live2d-fatfish\20261209-precleanup\`；插件/壳按部署前备份恢复。
