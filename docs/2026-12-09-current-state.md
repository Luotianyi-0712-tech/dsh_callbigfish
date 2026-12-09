# 当前状态（唯一真相）· 2026-12-09 清理线

> 本文件是仓库**当前状态**的唯一入口：分支/提交、测试、构建、壳、UI 证据、护栏、未部署项、回滚。
> 历史报告只解释"当时为什么那么改"；与本文冲突时以本文为准。
> 最近更新：2026-12-09，W10（接手成本）收口后。

## 1. 分支与提交

- 工作树：`E:\root\projects\live2d-fatfish\.agents\worktrees\dsh-0f6a57f6-e467`
- 分支：`dsh-0f6a57f6-e467`；W0–W9 已提交，基线 HEAD `47971e9`（W6）。
- W10 同批改动（本文件 + 根文档 + 低风险单源/命名）**尚未单独提交**，由 Lead 统一收口；之后以 `git log --oneline -15` 为准。
- 备份 tag：`backup/pre-cleanup-20261209`（`16aa4ee`）。

清理线提交（`git log --oneline 16aa4ee..HEAD`）：

```
47971e9 W6  desktop-stage.js → 278 行入口 + 25 模块
3b8f16c W9  护栏（可达性/硬编码/op）+ 壳命令清单 + 交付材料
75b9dfa W8  start-web 启动超时 + netstat 发现 pid
ff2444f W5b 尺寸/DPI/字形/模型名/残留路径适配
94732f1 W7  Stage → 5 模块 / 10 hook，client.js 281 行
d61df56 W8  start-web 就绪探测超时
01db6a9 W4  companion-ui.js → 37 行门面 + 18 模块
eaa33c3 W5a 语音/OCR/扩展/壳去作者机器假设
c7d6707 W3  routes.js → 26 行门面 + src/host 31 模块
211d1f5 W2  公共值/工具单一来源
9186f33 W1  删死代码（生产源码 −3,230 行；含测试/脚本/vendor 的 tracked diff 为 +1,849/−4,277）
9cbed1a W8  独立 DSH + Chrome CDP 验收环境
42f4258 W0  测试解锁与跨平台，68/68
```

- 嵌套壳仓：`handoff-20261208/shell`，分支 `baseline`，最新壳提交 `be56691`（W9：29 条 Tauri 命令与 ACL 对齐）。
- W10 同批改动清单见 `docs/2026-12-09-w10-report.md` §改动文件。

## 2. 版本

| 工件 | 版本 | 位置 |
|---|---|---|
| 插件源码 | **0.7.3** | `handoff-20261208/plugin/package.json` |
| 壳源码 | **2.1.0** | `handoff-20261208/shell/src-tauri/Cargo.toml` |
| Chrome 扩展 | **0.1.x** | `handoff-20261208/outer/ext/manifest.json` |

版本号不随清理线递增：源码 0.7.3 与线上 12-08 安装的 0.7.3 同号但内容不同，**不要用版本号判断是否已部署**。

## 3. 测试（68/68）

2026-12-09 W10 改动后实测：

```
$ cd handoff-20261208/plugin && node scripts/test-all.mjs
68/68 test files passed in 15971 ms
```

- 68 = `test/` 下 `*.test.mjs` 文件数（另有 3 个非测试助手）。
- 逐文件执行，任一文件失败即整体非 0；换机要求仍为 68/68。

## 4. 构建

```
$ cd handoff-20261208/plugin && npm run build
build-vts: source missing → skip（保留已提交的 src/motion/v3/vts-data.js）
build-content: unchanged (513 entries, 9 files) → src/content-data.js
build-client: lib/client.js（wrapped 4,224,204 chars；UTF-8 文件 4,268,013 B）
              sha256 26880AF54F1975447F22D8ED4D5D5D07ABE4EBE78B72B54A027A5A0B9D3B15C2
build-desktop-stage: lib/desktop-stage.js 1,696 KiB / lib/desktop-stage.html 1,838 KiB（自包含）
exit 0
```

- `lib/` 是 gitignore 构建产物，可随时重建；`npm pack` 会带上它们。
- 本次 `tools/verify` 实际打包：tgz 2,436,684 B，sha256 `0ae5858619e34c83d1de5356617b7ed1668f243a0de7c6c8d2bd91edcb67b3eb`（201 entries）。
- 复跑：`cd handoff-20261208/plugin && npm run build`。

## 5. 壳（Tauri）

2026-12-09 W10 复核（壳源码自 W9 起未改）：

```
$ cd handoff-20261208/shell/src-tauri
$ cargo check --all-targets   # exit 0（9 条既有 warning，无 error）
$ cargo test                  # 47 passed; 0 failed
```

- 壳源码仍只在 `handoff-20261208/shell` 嵌套 git 中（`baseline` 分支，最新 `be56691`）。
- 换机构建需要 VS BuildTools 的 vcvars64 与 `shell/dist`（`cargo build --release`）。

## 6. 真实界面验收（PASS）

2026-12-09 18:39（W10 改动后）用 `node tools/verify/run-all.mjs --stop-after` 全量跑：

- 证据目录：`E:\root\evidence\live2d-fatfish\20261209-1839-cleanup-baseline`
- `verdict=PASS`；checks：`stageReady / stageCanvas / modelRoute / callPage / settingsPage / settingsSections / settingsApplied / consoleClean` 全 `true`；`consoleBenign=4`；`failedChecks=[]`
- 截图：`01-stage-ready.png`、`02-call-page.png`、`05-settings.png`、`06-settings-applied.png`；日志：`cdp-steps.json` / `cdp-steps.md` / `console.json`
- 真实 CDP 点击（mouseMoved/Pressed/Released），不是 `element.click()`。

其他证据：

- 清理线基线（W10 前）：`20261209-1741-cleanup-baseline`（同类 8 项 PASS）。
- 桌面舞台 smoke：`20261209-1827-desktop-stage-smoke`（`desktop-stage-ready.png`）。
- 一条命令复跑：仓库根 `node tools/verify/run-all.mjs --stop-after`；机制/故障排查见 `docs/2026-12-09-verify-harness.md`。
- 边界：harness 只验 Web 舞台；桌面壳另验 `cargo check` + `/desktop/live2d/stage` + 桌面窗口截图。

## 7. 护栏

```
$ cd handoff-20261208/plugin && npm run check
PASS reachability: 184 production files reachable from 8 entries, 0 unresolved imports
scanned 269 production files (plugin 187, shell 76, ext 6)
PASS .gitattributes: LF + binary asset rules present
PASS hardcodes: 0 hits for 7 author-machine patterns
op-inventory: 4/4

$ node tools/check-companion-wiring.mjs     # 需先 npm run build
13/13 checks passed
```

184 个可达文件 = W6 收口后的 182 + W10 新增的 `src/stage-app/constants.js`、`src/motion/v3/random.js`。

## 8. 未部署（重要）

| 项 | 线上现状（2026-12-09 18:4x 核对） | 结论 |
|---|---|---|
| 插件 | `~/.dsh/profiles/web/node_modules/dsh-live2d-fatfish` 安装于 2026-12-08 23:13，版本号同为 0.7.3 | 12-09 清理线**未上线** |
| 壳 exe | `E:\apps\FatFish\fatfish-shell.exe` 时间 2026-12-07 23:00（W5a/W5b/W9 之前） | **未替换** |
| 用户服务 | 本机 `:3082` / tailnet `:8446` 全程只读，未重启 | **未触碰** |
| 扩展 | 未重新加载 | 12-09 的扩展适配未生效 |

部署步骤（插件 tgz / 壳 exe / 扩展 / 部署后回读）与回滚见根 `PROJECT.md`。

## 9. 回滚

- 源码：`git checkout backup/pre-cleanup-20261209`（`16aa4ee`，清理前状态）。
- 完整备份：`E:\root\backups\live2d-fatfish\20261209-precleanup\`（`source-16aa4ee.zip`、`shell-src.tar.gz`、`main-uncommitted-wip.patch`）。
- 插件：恢复 `~/.dsh/backups/` 里部署前备份，或 `dsh plugin --profile web add <旧 tgz>` → 重启服务。
- 壳：`E:\apps\FatFish\fatfish-shell.exe.bak-*` 覆盖回 → 重启计划任务；壳源码用嵌套 git 回退到 `be56691` 或更早。
- 配置：`~/.dsh/profiles/web/cordis.patch.yml` 改前先备份；换机后 `hosts.json` 的 activeHost 按实际环境重设。

## 10. 文档地图

| 文件 | 状态 |
|---|---|
| `2026-12-09-cleanup-plan.md` | 现行：本轮目标、工单、门禁 |
| `2026-12-09-reaudit-{deadcode,modularity,device}.md` | 现行：三份重审核（具体证据） |
| `2026-12-09-w0…w7（含 W5a/W5b）、w9、w10-report.md` | 现行：各片实施报告；W8 = `2026-12-09-verify-harness.md` |
| `2026-12-09-handover-review.md` | 现行：接手成本审查（W10 的输入） |
| `2026-12-09-current-state.md` | 本文件（唯一当前真相） |
| `2026-12-08-modularity-audit.md`、`2026-12-09-dup-dead-hardcode-audit.md` | **已被 reaudit 取代**，只作历史 |
| `handoff-20261208/{START-HERE,HANDOFF,QUICKSTART,VERSIONS}.md` | **历史 2026-12-08**，顶部有横幅 |

## 11. 本轮没做（评估后留后续）

- `director.js` 改名（4 个 director 里根模块最该改名，牵动 `index.js`/`tool.js`/p6 测试）。
- `src/companion/session-bridge.js`（≈1,420 行单闭包工厂）**不拆**。
- `src/renderer.js` 的 `createRenderer`/`makeParamApi` 与 `src/stage.js` 门面拆分（风险高，需真机点击复验）。
- `relativeTime` 两套语义统一（会改 UI 文案，需截图）。
- `index.js` 的 services / companion-boot 拆分（需同步改 wiring 断言）。
- 根 `HANDOFF-20261208-ui.md` 仍是 12-08 文档、未加历史横幅（不在 W10 文档范围）。
