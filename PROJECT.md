# 大肥鱼 live2d-fatfish · PROJECT

## 是什么
- DSH 插件 `dsh-live2d-fatfish`：Live2D 舞台、陪伴通话页、陪伴设置页（host + client）。
- Windows Tauri 壳 `fatfish-shell`：透明桌宠窗口、四组托盘、隐藏=停止渲染、通话计时 HUD。
- Chrome 扩展「大肥鱼陪看桥」：只读上报当前标签页视频进度（0.1.x）。

## 入口
- Linux 源码：`~/dsh/projects/live2d-fatfish`（外层 git：shell/ext/docs；内层 `plugin/` 独立 git）。
- Windows 壳安装：`E:\apps\FatFish\fatfish-shell.exe`（`E:\root\apps\FatFish` 是 junction）；启动 `fatfish-start.cmd`（设 `FATFISH_STAGE_URL`/`FATFISH_BIND_TOKEN`）或计划任务 `FatFishStart3`。
- **注意**：可执行文件不要放 `E:\root\...`，实测会 0xC0000409 崩溃。
- 运行中的 host：Linux DSH `https://home-nas.tail4c9a02.ts.net:8444`（插件 profile=web）。

## 怎么跑
- 插件：`cd plugin && npm run build && npm pack` → `dsh plugin --profile web add <tgz>` → `sudo systemctl restart dsh-web`。
- 壳：`cd shell && cargo build --release --manifest-path src-tauri/Cargo.toml -j 8` → 备份旧 exe → 覆盖 `apps/FatFish` → 重启 `FatFishStart3`。
- 扩展：Chrome `chrome://extensions` 加载/刷新 `ext/` 目录（Chrome 156+ 不能命令行加载）。

## 怎么验
- L1：`plugin/node scripts/test-all.mjs`（全绿）、`ext/node --test test/*.mjs`、`cargo check --target x86_64-pc-windows-msvc`。
- L2：Windows 进程在 Session 1；Linux `/desktop/live2d/status` → `clients≥1`。
- L3：真实界面点「陪伴通话」→ 涟漪 → 信号乱码 → 横条揭示 → 通话条计时；托盘四组菜单；桌面鱼右上角计时。
- 证据：`E:\root\evidence\live2d-fatfish\<时间>-<主题>\`。

## 部署 / 回滚
- 插件回滚：`dsh plugin --profile web add ~/.dsh/backups/dsh-live2d-fatfish-0.3.1-rollback.tgz` → 重启。
- 壳回滚：`E:\apps\FatFish\fatfish-shell.exe.bak-*` 覆盖 + 重启任务。
- 配置：`%APPDATA%\fatfish-shell\hosts.json`（activeHost 应为 `linux`）；`~/.dsh/profiles/web/cordis.patch.yml`。

## 已知
- Windows sshd 偶发拒绝新认证（TCP 通、认证包 reset）；等几分钟自愈。
- 桌面鱼可能停在副屏（stage-state 记 DISPLAY5）；托盘「显示窗口」会拉回。
- 线上插件版本以 `~/.dsh/profiles/web/node_modules/dsh-live2d-fatfish/package.json` 为准。
