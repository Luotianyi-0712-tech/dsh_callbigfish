# 大肥鱼 live2d-fatfish · PROJECT

> 一页纸：源码 / 构建 / 测试 / 验收 / 部署 / 回滚。**当前状态与最近证据**见 `docs/2026-12-09-current-state.md`。
> 2026-12-08 的交接文档在 `handoff-20261208/`（顶部有历史横幅），只作当时现场记录，不要按它部署。

## 是什么

- DSH 插件 `dsh-live2d-fatfish` **0.7.3**：DSH Web 里的 Live2D 舞台、陪伴通话页、陪伴设置页；Host 侧 `live2d_perform` 工具、performance 投影、规则/LLM 导演、记忆/语音/屏幕服务、模型路由。
- Windows Tauri 壳 `fatfish-shell` **2.1.0**：透明桌宠窗口（四组托盘）、隐藏=停止渲染、通话计时 HUD、桌面舞台页。
- Chrome 扩展「大肥鱼陪看桥」**0.1.x**：只读上报当前标签页视频进度。

## 源码（当前工作树）

| 路径 | 内容 |
|---|---|
| `handoff-20261208/plugin/` | 插件源码 + `test/`（68 个测试文件）+ `scripts/`（构建/护栏）+ `contract.js`（共享契约单一来源） |
| `handoff-20261208/shell/` | 壳源码（嵌套 git，分支 `baseline`；`src-tauri/` + `core/` + `dist/`） |
| `handoff-20261208/outer/ext/` | Chrome 扩展 |
| `tools/verify/` | 真实界面验收（独立 profile `ffverify`、端口 3099、Chrome CDP） |
| `docs/` | 清理计划、重审核、W0–W10 报告、当前状态、历史审计 |

工作树：`E:\root\projects\live2d-fatfish\.agents\worktrees\dsh-0f6a57f6-e467`（分支 `dsh-0f6a57f6-e467`）。
**可执行文件不要放 `E:\root`**（实测 0xC0000409）；壳装到 `E:\apps\FatFish`，源码放 `E:\root\projects`。

## 构建

```powershell
cd handoff-20261208/plugin
npm install            # 首次 / 换机
npm run build          # build-vts(缺源 skip) → content → client → desktop-stage；产物在 lib/（已 gitignore）

cd ../shell/src-tauri
cargo check --all-targets
cargo build --release  # 需要 VS BuildTools 的 vcvars64 + shell/dist（tauri frontendDist）
```

## 测试 / 护栏

```powershell
cd handoff-20261208/plugin
node scripts/test-all.mjs              # 68/68 test files（约 16 s）
npm run check                          # reachability + hardcodes + op-inventory
node tools/check-companion-wiring.mjs  # 13/13（读壳/扩展源码；需要先 npm run build）

cd ../shell/src-tauri
cargo check --all-targets
cargo test                             # 47/47
```

以上都是 Node / 静态检查，不需要起服务。

## 真实界面验收

```powershell
# 在仓库根目录；一条命令：构建 tgz → 装 ffverify → 起 127.0.0.1:3099 → Chrome CDP 点击/截图
node tools/verify/run-all.mjs --stop-after
```

- 不碰用户 DSH（本机 `:3082` / tailnet `:8446`），固定用独立 profile + 3099 端口。
- 最近 PASS：`E:\root\evidence\live2d-fatfish\20261209-1839-cleanup-baseline`（W10 后全量：舞台/通话/设置/console 全绿）；桌面舞台 smoke：`20261209-1827-desktop-stage-smoke`。
- 机制、选择器与故障排查：`docs/2026-12-09-verify-harness.md`。

## 部署（2026-12-09 清理线尚未部署）

- 用户 `~/.dsh/profiles/web` 里是 2026-12-08 安装的同号 0.7.3；`E:\apps\FatFish\fatfish-shell.exe` 仍是 2026-12-07 的旧壳。12-09 的源码改动都还没上线。
- 插件：`npm run build && npm pack` → 备份 profile → `dsh plugin --profile web add <tgz>` → 重启对应 DSH 服务。
- 壳：备份 `E:\apps\FatFish\fatfish-shell.exe` → 覆盖新 exe → 重启计划任务（必须 Session 1；SSH 的 Session 0 起不了 GUI）。
- 扩展：`chrome://extensions` 重新加载 `handoff-20261208/outer/ext`。
- 部署后回读：插件版本、壳日志 `shell=2.1.0`，并点一遍舞台 / 陪伴通话 / 陪伴设置 / 托盘菜单。

## 回滚

- 源码：tag `backup/pre-cleanup-20261209`（`16aa4ee`）；完整备份 `E:\root\backups\live2d-fatfish\20261209-precleanup\`（source zip / shell tar / WIP patch）。
- 插件：恢复 `~/.dsh/backups/` 里部署前的 profile 备份，或 `dsh plugin --profile web add <旧 tgz>`。
- 壳：用 `fatfish-shell.exe.bak-*` 覆盖回 + 重启任务；源码用嵌套 git `git -C handoff-20261208/shell log` 回退。
- 配置：改 `cordis.patch.yml` 前先备份；换机后 `hosts.json` 的 activeHost 按实际环境重设。

## 已知边界

- 鱼窗截图会被 `WDA_EXCLUDEFROMCAPTURE` 排除：整屏看不到鱼不代表没渲染，用 CDP 截舞台。
- 线上版本以实际 profile 的 `node_modules/dsh-live2d-fatfish/package.json` 为准，不要只看源码版本号。
- 换机：verify 的环境变量（模型目录 / Chrome / 端口）见 `docs/2026-12-09-verify-harness.md` §7。
