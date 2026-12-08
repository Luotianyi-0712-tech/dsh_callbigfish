# 下一轮 Runbook（等主人重新授权后执行）

> 2026-12-07 21:45 起暂停：两小时电脑使用授权到期。**未重新授权前不碰 Windows。**
> 目标仍 active；本文件只写操作顺序，不代表已执行。

## 0. 前置

- 主人回复「继续，再用两小时」或明确重新授权。
- Windows 保持登录/解锁；Chrome 可前台。
- 确认 A 宿主：`http://127.0.0.1:8080`，插件 0.6.9，壳 2.1.0，Session 1。
- 确认 `DSH-Verify` 任务仍在；`FatFishScreenBridge8080` 已停止（新壳原生 capture）。

## 1. 先修「鱼窗口可见性」（最高优先）

现象：`show_window` 返回 `{ok:true,visible:true}`，但 21:41 截屏里没有鱼；21:21 有鱼。
可能原因按概率：
1. 窗口在 DISPLAY5 但被 Chrome/其他 topmost 窗口盖住；
2. 舞台页 `stagePaused=true` / `document.hidden=true`，窗口显示但画布不渲染；
3. `stage-state.json` 位置在截图区域外（副屏/负坐标）；
4. 新壳 `show()` 没有触发 WebView2 visibilitychange。

诊断（只读，先做，不改）：
```powershell
# shell log
Select-String -Path $env:TEMP\fatfish-shell.log -Pattern 'window visible','reason=call','fullscreen','auto-hide' | Select-Object -Last 20
# process/window
Get-Process fatfish-shell | Select Id,SessionId,MainWindowHandle,MainWindowTitle
Get-Content "$env:APPDATA\fatfish-shell\stage-state.json" -Raw
```
CDP（本机 9222，Linux 经 SSH 隧道）：
```js
await window.__TAURI__.core.invoke('window_state')
document.hidden
document.documentElement.dataset.fatfishStagePaused
document.documentElement.dataset.fatfishPaused
await window.__TAURI__.core.invoke('get_stage_state')
```
判定：
- `visible=true` 但 `MainWindowHandle=0` → 窗口未真正 show；
- `stagePaused=true`/`document.hidden=true` → 渲染暂停，优先修页面 resume；
- 位置不在 0..2560/0..1600 → 拉回主屏；
- 都正常但截图无鱼 → 检查 topmost/透明度，截图 ddagrab 是否排除。

最小修复（按诊断选一）：
- A. 壳 `show_window`：`window.show()` 后 `window.eval("document.dispatchEvent(new Event('visibilitychange'))")`，并 `app.emit("fatfish://show",{reason:"call"})`。
- B. 插件 `desktop-stage.js`：监听 `fatfish://show`，强制 `syncStagePause()` 并 `report_ready`；`doc.visibilitychange` 已有，补 `focus`。
- C. A6 接线：call `ringing/active` 时客户端 `invoke('show_window')`（目前未接）。
- 重新构建壳/插件 → 部署 → 拍「鱼 + 视频 + 气泡」。

## 2. S4 收口（A）

1. Chrome 打开 B 站视频（已有 `BV1currBXEAX` 标签）；点击播放。
2. 等 20–30s；读 `companion/state` 的 `lastObservation.gist/comment`、`lastSpeech`。
3. 用 §1 修好的 `show_window` 显示鱼；截「视频 + 鱼 + 气泡」。
4. 非浏览器：`Win+D` 显示桌面或切 GreenNote → 等 20–30s → 读 observation/speech → 截图。
5. PASS：两条各 ≥1 条与画面相关的台词；截图里能看到鱼/气泡。

## 3. B（Linux 8444）部署与测试

1. 备份 Linux profile：`package.json`、`cordis.patch.yml`、`~/.dsh/backups/`。
2. 安装 0.6.9 tgz（`/tmp/dsh-live2d-fatfish-0.6.9.tgz`）→ `dsh plugin --profile web add`。
3. 配置：`companion.session.sessionId='live2d-companion-linux'`、cwd `/home/luo/dsh`、`transcript: append`、`pinBoundSession:false`、`stage.surface: web`、`desktop.hideWebSurface:false`、DeepSeek account（与 A 一致）。
4. **重启 `dsh-web`（会中断当前会话，需主人明确批准）** → 确认 0.6.9 运行。
5. 采集端：临时启 `screen-bridge.mjs` 接 8444（或把新壳 host 切回 linux）；确认 `capture.lastFrameAt` 新鲜。
6. 浏览器测试仍用 Windows Chrome 打开 8444（不用 Linux 无头）：
   - S1 点陪伴通话 → 鱼/HUD；
   - S2 设置改间隔/静音/安静时段 → 回读；
   - S3 侧栏第一行「大肥鱼·陪伴」→ 点开有台词；
   - S4 视频/桌面截图吐槽。
7. 记录 B 的 PASS/FAIL 表。

## 4. 收尾

- 停掉临时 screen-bridge；恢复 `hosts.json` activeHost 到主人常用（linux 或 main，问主人）。
- 清理 Chrome 里本轮新增的标签页（8444/8080 home）。
- 独立验收员（fresh context）按 `windows-acceptance` 复跑 S1–S4；全 PASS 才可报完成。
- 更新 `docs/diagnosis/2026-12-07-round1-execution.md` 与交接。

## 5. 需要问主人的

1. 是否重新授权两小时电脑使用？
2. B 部署要重启 `dsh-web`（会中断当前会话）——可以吗？
3. 最终 canonical host 是 Windows 8080（A）还是 Linux 8444（B）？还是双宿主都保留？
