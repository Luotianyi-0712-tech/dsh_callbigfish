# Windows 快速上手（下一轮改测从这里开始）

> **历史文档（2026-12-08）**：最新状态见 [docs/2026-12-09-current-state.md](../docs/2026-12-09-current-state.md)。本文只保留当时的现场记录；路径、主机、版本、测试数可能已过时，不要按本文部署或回滚。

> 所有路径以交接包解压到 `E:\root\projects\live2d-fatfish\handoff-20261208` 为例；你可以改成别的，但**不要放 `E:\root` 下直接运行 exe**。

## 0. 先确认环境

- Windows 已登录（Session 1），Chrome 可前台。
- `E:\apps\FatFish` 存在；`E:\root\projects\live2d-fatfish` 存在。
- Node、pnpm、Rust/VS BuildTools、DSH CLI 可用（壳构建需要 vcvars64）。
- 不要在 SSH 的 Session 0 里启动 GUI/壳；用计划任务 `DSH-Verify`（Interactive，Session 1）。

## 1. 装插件 0.6.10（A 和 B 各自 profile）

```powershell
# A（Windows web profile）
dsh plugin --profile web add .\artifacts\dsh-live2d-fatfish-0.6.10.tgz
node -e "console.log(require(process.env.USERPROFILE + '/.dsh/profiles/web/node_modules/dsh-live2d-fatfish/package.json').version)"
# 期望 0.6.10
```

B 是 Linux 8444；在 Linux 侧同样 `dsh plugin --profile web add ...`（或把 tgz 拷到 Linux）。A 的 DSH 8080 由 `dsh8080-run`/`dsh --profile web` 启动，装完按需重启 8080；Linux 8444 可热重载，但客户端资产建议强刷页面。

## 2. 壳 2.1.0

### 直接跑现成 exe（最快）

```powershell
# 先备份正在跑的
Copy-Item E:\apps\FatFish\fatfish-shell.exe E:\apps\FatFish\fatfish-shell.exe.bak-$(Get-Date -Format yyyyMMdd-HHmmss)
Copy-Item .\artifacts\fatfish-shell-2.1.0-EF84.exe E:\apps\FatFish\fatfish-shell.exe -Force
# 停旧进程，再在 Session 1 启动（不要 SSH 直接 Start-Process）
Get-Process fatfish-shell -ErrorAction SilentlyContinue | Stop-Process -Force
# 用 DSH-Verify 的 run 动作，或已有 FatFish 计划任务：
#   文件 E:\apps\FatFish\fatfish-shell.exe 参数 --host=main
```

`--host=main` → Windows 8080；`--host=linux` → Linux 8444。启动日志在 `%TEMP%\fatfish-shell.log`，看 `booting ... shell=2.1.0`。

### 从源码构建

```powershell
# 需要 VS BuildTools 的 vcvars64 + cargo；shell/dist 必须存在（tauri frontendDist）
cd .\shell\src-tauri
# 最简单：在 "Developer PowerShell for VS" 里直接 cargo build --release；否则把本机 vcvars64.bat 路径填进下一行
cmd /c 'call "<本机 vcvars64.bat 路径>" && set' > %TEMP%\vcvars.txt
# 在同一个 cmd 里 set 环境后：
cargo build --release
# 产物 target\release\fatfish-shell.exe
```

如果报 `frontendDist ../dist does not exist`，把 `shell/dist` 一起放好（本包已含）。

## 3. 启动 DSH 与配置

- A：`dsh --profile web`（或现有 `dsh8080-run` 任务），端口 8080。
- B：Linux `systemctl status dsh-web`；重启才用 `sudo systemctl restart dsh-web`。
- 配置在 `~/.dsh/profiles/web/cordis.patch.yml`；本包不含 token，沿用机器上现有 `live2d-fatfish` 配置。
- 关键配置（0.6.9/0.6.10）：
  - `companion.session.sessionId=live2d-companion-*`、`cwd` 对应工作区
  - `transcript: append`、`transcriptMinGapMs: 60000`
  - `pinBoundSession:false`、`pinCompanionSession:true`
  - `stage.surface: web`、`desktop.hideWebSurface:false`（页面鱼；B 需重载才生效）
- 改完配置用 `dsh --profile web --dump-config` 查合成结果。

## 4. 跑 A 的四场景（Windows）

1. **S1 通话**：打开 8080 → 点「陪伴通话」→ 期望鱼自动出现（0.6.10 新逻辑）；截「通话中 + 鱼」。
2. **S2 设置**：点「陪伴设置」→ 点 15 秒 → 回读 `minGapSec=15`；再点 30 秒/关闭确认变化；截图。
3. **S3 工作区**：侧栏应看到「大肥鱼·陪伴」置顶；点开有内容；对照 `workspace.json` 的 `pinnedSessionIds`。
4. **S4 屏幕**：打开 B 站视频播放 → 等 20–30s → 看鱼气泡/台词；再切非浏览器窗口重复。鱼截图用 CDP，不要用整屏（WDA 会排除鱼）。

## 5. 跑 B（8444）

- 在 Windows Chrome 打开你的 DSH Web 地址（本机 `http://127.0.0.1:3082/`，或实际的 tailnet 地址；以当前环境为准）。
- 先确认插件版本 0.6.9/0.6.10；设置页应显示「她的家（固定）：大肥鱼·陪伴」、已置顶。
- 通话可用 API 先验：

```bash
curl -s -X POST -H "Authorization: Bearer <bindToken>" -H 'content-type: application/json' \
  -d '{"action":"start"}' http://127.0.0.1:3080/desktop/live2d/call
curl -s -H "Authorization: Bearer <bindToken>" http://127.0.0.1:3080/desktop/live2d/call
```

- B 页面内鱼：screen bridge 连接会让 Web overlay 让位；要页面鱼就设 `desktop.hideWebSurface:false` 并硬刷新/重启 dsh-web，或换成桌面壳 `--host=linux`。
- B screen bridge 任务名 `FatFishScreenBridge8444`；当前已停，需要时再启动。

## 6. 证据与回滚

- 截图/录屏放 `E:\root\evidence\live2d-fatfish\<date>-<topic>\`；每点至少一张带时间戳。
- 壳回滚：备份 exe 覆盖回 `E:\apps\FatFish\fatfish-shell.exe`，重启 Session 1 进程。
- 插件回滚：`dsh plugin --profile web add <0.6.9.tgz>`；配置备份在 `~/.dsh/backups/`。
