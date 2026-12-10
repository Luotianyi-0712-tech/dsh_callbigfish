# 2026-12-09 新版安装记录（用户自测前）

> 时间：2026-12-09 21:15–22:12（+08:00）
> 分支：dsh-0f6a57f6-e467；安装时 HEAD 45303ca。
> 原则：旧版全部保留备份，不删除；新版与旧版可区分。

## 1. 插件（dsh-live2d-fatfish 0.8.0）

| 项 | 值 |
|---|---|
| 新包 | E:\root\backups\live2d-fatfish\20261209-deploy\dsh-live2d-fatfish-0.8.0.tgz（2,437,252 B） |
| 安装方式 | dsh plugin --profile web add <tgz>，exit 0 |
| profile 依赖 | C:\Users\luo\.dsh\profiles\web\package.json 指向上述 tgz |
| 已安装目录 | ~/.dsh/profiles/web/node_modules/dsh-live2d-fatfish，版本 0.8.0 |
| 旧版备份 | E:\root\backups\live2d-fatfish\20261209-deploy\installed-plugin-0.7.3\（完整目录） |
| profile 配置备份 | 同目录 profile-package.json / profile-pnpm-lock.yaml / profile-cordis.patch.yml |
| 运行中的 DSH | PID 12840 仍在内存里跑 0.7.3；必须重启 DSH web 才会加载 0.8.0。为不打断当前会话，本次没有杀它。 |

重启方法（任选）：
- 用 DSH 界面的重启/插件重载入口；
- 或结束 PID 12840，E:\root\dsh\bin\start-web.cmd 的 wrapper 会在 30s 内自动拉起（日志在 E:\root\dsh\logs\dsh-web*.log）。

## 2. 浏览器扩展（大肥鱼陪看桥 0.2.1）

| 项 | 值 |
|---|---|
| 新版源 | E:\root\projects\live2d-fatfish\.agents\worktrees\dsh-0f6a57f6-e467\handoff-20261208\outer\ext（manifest 0.2.1） |
| 实际加载目录 | E:\root\projects\live2d-fatfish\handoff-20261208\outer\ext（Chrome 已注册的 unpacked 路径，已用新版覆盖） |
| 旧版备份 | E:\apps\FatFishBridge\old-ext-0.2.0-20261209\ |
| Chrome 状态 | 已通过 chrome://restart 重启；扩展页显示 大肥鱼陪看桥 0.2.1、开关 ON、ID bolaeincnldjdaimgaadgdmbhicfidaj |
| 备注 | Chrome 卡片仍显示一个橙色/红色错误徽标；扩展测试 56/56 通过、manifest/service worker 可加载，但未在详情页定位该徽标的具体错误。测试时若桥不上报，先看该徽标/Service Worker 控制台。 |

## 3. 桌面壳（fatfish-shell，release 5c5108…de40）

| 项 | 值 |
|---|---|
| 新 exe | E:\apps\FatFish\fatfish-shell.exe（5,204,992 B，sha256 5c510808f1be5e4110357d69b7c182a5a1dd0e768e7050e1a465168e69e6de40，2026-12-09 19:42 构建） |
| 旧 exe 保留 | E:\apps\FatFish\fatfish-shell-old-20261207-ef8406a6.exe（5,208,064 B，sha256 ef8406a6…e4be4） |
| 旧 exe 备份 | E:\root\backups\live2d-fatfish\20261209-deploy\fatfish-shell-old-20261207.exe |
| 启动记录 | 22:06 启动 PID 38232（Session 2），日志显示：连接 3082、导航 /desktop/live2d/stage、report_ready、窗口 visible、stage-state 保存、面板打开/关闭、mask 到达、22:10 用户托盘退出（quit requested (tray)，非崩溃）。 |
| 当前状态 | 已退出（日志明确 tray quit）。如需继续测试，重新启动 E:\apps\FatFish\fatfish-shell.exe 即可。 |
| 注意 | 壳内页面当前仍由运行中的旧插件 0.7.3 提供；DSH 重启后自动换成 0.8.0。 |

## 4. 启动 / 回滚

- 启动壳：Start-Process E:\apps\FatFish\fatfish-shell.exe -WorkingDirectory E:\apps\FatFish。
- 回滚壳：把 fatfish-shell-old-20261207-ef8406a6.exe 覆盖回 fatfish-shell.exe，重启。
- 回滚插件：dsh plugin --profile web add <安装前旧 tgz> 或恢复 installed-plugin-0.7.3 + profile 备份，然后重启 DSH。
- 回滚扩展：把 old-ext-0.2.0-20261209 覆盖回 Chrome 加载目录，Chrome 扩展页点“重新加载”。
## 5. 2026-12-10 21:55 最终确认（用户批准全量替换后）

- **DSH 插件已是新版**：运行中的 web 服务 PID 23884 启动于 2026-12-10 10:33:39，晚于 0.8.0 安装（2026-12-09 21:18）；profile 依赖与 node_modules 均为 0.8.0，因此内存中加载的是 0.8.0，不是旧 0.7.3。
- **壳已替换为新版**：检查发现 21:39 有一个旧版 exe（文件名 fatfish-shell-old-20261207-ef8406a6.exe，PID 33012）被从资源管理器启动，占着单实例；已优雅关闭。21:53:22 启动正式路径 `E:\apps\FatFish\fatfish-shell.exe`（PID 37544，Session 1，sha256 5c5108…de40），日志显示 fit_window 576×720 CSS×1.5、update_mask、拖拽等正常。
- **扩展加载路径**为 `E:\root\projects\live2d-fatfish\handoff-20261208\outer\ext`，manifest 已是 0.2.1；Chrome 于 2026-12-10 10:34 启动，加载此路径。
- **Git 全量替换**：`master` 已 fast-forward 到 `11464e2`，与清理分支同一提交；打 tag `v0.8.0-cleanup`。仓库没有配置任何 remote，因此无法执行 `git push`；改动已全部落在本地 master 与 tag。
- 旧插件目录、旧壳 exe、旧扩展目录均保留在上述备份路径，未删除。

