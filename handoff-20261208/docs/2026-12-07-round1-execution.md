# Live2D Windows 执行轮 1（2026-12-07 20:00–21:40）

> 环境：Windows 实机 + Linux DSH/构建机；本轮只动 Windows 本机（允许范围内）。
> 结论：**A（Windows 8080）主链路基本打通；B（Linux 8444）只做了基线，未部署 0.6.9。**
> 目标未全部完成，继续下一轮。

## 1. 已完成（A · Windows 8080）

| 项 | 结果 | 证据 |
|---|---|---|
| 壳升级 2.0.0 → **2.1.0** | 已构建、备份、部署 `E:\apps\FatFish\fatfish-shell.exe`；运行 Session 1；自启改到 E: | `A-shell-log.txt`：`booting … shell=2.1.0`、`session: id=1` |
| 乱码数据修复（A2） | 启动日志 `hosts: repaired 4 labels on disk`；`hosts.json` 四条中文正确、`winreal` 保持 | 同上；`A-workspace` 无关；托盘/菜单待截图 |
| 全屏恢复（A1） | F11 进/出全屏：`window visible=false reason=fullscreen` → `fullscreen ended; restoring window` → `window visible=true`，约 5s | `A-shell-log.txt` 末两行 |
| 插件 0.4.4 → **0.6.9** | Windows web profile 安装 0.6.9；DeepSeek 账号模型 `deepseek-account/deepseek-flash`（OpenCode Go 月度 429 绕过） | 版本查询 0.6.9；`A-state.json` voice human、turns 4 |
| 她的会话进工作区 + 置顶（B1–B4） | `live2d-companion-green` 成员 `E:\GreenNote`；`pinnedSessionIds=['live2d-companion-green']`；`blank=false`；turns=4 | `A-workspace.json`、`A-projcache.json`、`A-state.json` |
| human 模式写 turn | turns=4、published=4；设置页显示「她的家（固定）：大肥鱼·陪伴」「已记下 4 条对话」 | `A-settings-069-20261207-2115.png` |
| 屏幕观察 + 吐槽 | 新壳原生 capture：`requests=48/timeouts=3`、45 captures、44 observations、13 submitted；`lastSpeech` 为真实台词 | `A-state.json` |
| 陪伴通话 | 页面 call active/HUD；新壳鱼可见 + 通话 HUD 截图 | `A-call-fish-20261207-2121.png`、`A-callpage-069-20261207-2117.png` |
| Windows 浏览器内点击 | 用 UIA 在主人 Chrome 里点「陪伴通话」「陪伴设置」「15 秒」；设置回读 `minGap=15` | 多个 `verify-outbox/*` 作业；截图 |
| 场景按钮删除（E1） | 0.6.9 设置页已无 10 个场景按钮 | `A-settings-069-20261207-2115.png` |

## 2. B（Linux 8444）基线（未修复）

- 插件仍是 **0.6.8**；`live2d-companion-linux` `turns=0`、未 attach/pin；设置页「会话」仍是「已固定 阅读目前的这个live2d大肥鱼项」（绑定聊天，不是她的家）。
- `capture.lastFrameAt` 停在 12-07 00:03；`requests=2923/timeouts=2839`、`lastError=desktop-unavailable`（桌面壳已切到 A，8444 没有采集客户端）。
- 页面本身能显示鱼（`B-settings-068-20261207-2131.png`），说明 B 的 Web overlay/旧壳可渲染；缺 0.6.9 与采集端。
- **下一轮**：Linux 安装 0.6.9 → 重启 `dsh-web`（会中断当前会话，需提前批准）→ 用新壳或 screen-bridge 接 8444 → 重跑 S1–S4。

## 3. 本轮未完成 / 阻塞

1. **S4 B 站视频**：只打开到搜索页，没有稳定点开并播放一个视频；屏幕观察虽工作，但「视频内容→台词」还没做一次干净的 PASS。
2. **S4 非浏览器截图**：屏幕 capture 已工作，但还没有「切到非浏览器界面 → 鱼吐槽」的干净证据。
3. **browser 层**：`browser.status=unavailable execute-failed`；陪看桥扩展未装、`/video` 事实未接 companion。当前 S4 靠屏幕视觉，不靠浏览器层。
4. **A5 Session 0 预检 / A6 show_window**：代码已构建，未做运行级验收（A6 未接到 plugin 通话状态；A5 未从 SSH 起 exe 验证退出码 2）。
5. **安静时段**：0.6.9 仍是只读；C7 设置写入/持久化未做。
6. **B 全量**：未部署 0.6.9，S1–S4 未跑。

## 4. 现场状态 / 清理

- 新壳 2.1.0 在跑（pid 33052→现进程），连接 `presence:win-local`（A）；旧 0.1.0 已停止。
- 自启：HKCU Run `FatFish` 与 Startup `FatFish.lnk` 已指向 `E:\apps\FatFish\fatfish-shell.exe`；备份 `fatfish-shell.exe.bak-2.0.0-<ts>`。
- 屏幕桥 `FatFishScreenBridge8080` 已停止（新壳可原生 capture）；`DSH-Verify` 任务保留，用于后续验收。
- 通话已挂断；`minGapSec` 测试后为 15（配置 3，重启会回到配置）。
- Chrome 里新增了 8444 / 8080 home 两个标签页；未关闭用户原标签。

## 5. 下一轮顺序

1. 修 S4：打开一个 B 站视频（UIA 点结果卡 → 播放）→ 等 20–30s → 读 `lastObservation/lastSpeech`；再 Win+D/切非浏览器界面重复。
2. 部署 B 0.6.9（Linux profile + 重启 dsh-web + 接 8444 采集）→ S1–S4。
3. 补 A5/A6 运行验收；补安静时段设置写入；browser 层扩展/video 接入。
4. 独立验收员按 `windows-acceptance` 复跑，全 PASS 才收工。

---

## 6. 补充（21:36–21:42）：S4 屏幕视觉首次 PASS（状态级）

- 在 Windows Chrome 打开 B 站《走向共和》视频并播放（`BV1currBXEAX`，字幕“我绝不食言/不行 坚决不行”）。
- A 宿主自动观察：
  - `lastObservation.gist`：`B站《走向共和》播放到老者说“我绝不食言”的对话画面…`
  - `comment`：`画面里一位留着八字胡的老者正对镜头，字幕显示“我绝不食言”。`
  - 随后新 observation：`《走向共和》清代官员室内对白镜头…`；`lastSpeech`：`这人站那儿跟等谁开口似的。瓜子都嗑一半了。`
  - `capture.requests=60/timeouts=3`；`screen.observations=58`，`submitted=14`。
- 未完成：鱼窗口的**可见气泡截图**。`show_window` 返回 `{ok:true,visible:true}`，但截屏里未看到鱼（可能窗口在 DISPLAY5/被 Chrome 覆盖/渲染暂停）。下一次优先修这个可见性，再拍「鱼+视频+气泡」一张。
- 证据：`round1/A-s4-state.json`、`A-bilibili-show-20261207-2141.png`（视频画面）、`A-bilibili-speech-20261207-2138.png`。

---

## 7. 鱼窗口「看不见」的真正根因（2026-12-07 23:00 修复）

不是鱼不在，是两层原因叠加：

1. **全屏守卫误判**：`foreground_fullscreen` 只看「前台窗口是否铺满它自己的显示器」。Chrome 在一个**副屏**上铺满时，鱼在主屏也会被隐藏；日志反复出现
   `guard: auto-hide presentation=true foreground_fullscreen=true normal_maximized=false`
   → `window visible=false reason=fullscreen`，随后又 `fullscreen ended; restoring`，所以「有时候不见」。
2. **窗口位置越界**：`fit_window` 只做 `KeepVisible::Partial`，`stage-state` 把窗口锚在 y≈1029（+1080 超出 1600 主屏），部分在屏外；截图里自然看不到。
3. 桌面壳还会对**自己的截图请求**设置 `WDA_EXCLUDEFROMCAPTURE`，整屏抓图会主动排除鱼窗；这也让「截图没鱼」进一步坐实。

修复（已构建/部署/运行）：
- `foreground_fullscreen` 增加 **same-monitor** 判断：只有全屏窗口和鱼在同一显示器才隐藏（`core/src/win32.rs`、`platform.rs`、`guards.rs`）。
- `fit_window` 改为 `KeepVisible::FullyInside`，窗口始终夹回工作区（`main.rs`）。
- 新壳版本 2.1.0，sha `EF8406A6…`；窗口 `(1792,448)`、768×1080，完全在主屏内。
- 证据：`A-fish-guardfix-20261207-2303.png`（B 站全屏视频 + 鱼在右下角）、`A-fish-stage-bubble-20261207-2239.png`（CDP 直抓鱼+气泡）。

## 8. S4 状态（A）

- 视频观察：`lastObservation.gist` 曾为「B站《走向共和》…老者说‘我绝不食言’…」；`lastSpeech` 为「这人站那儿跟等谁开口似的。瓜子都嗑一半了。」
- 鱼+视频截图：`A-fish-guardfix-20261207-2303.png`（真桌面截图，鱼在视频右下角）。
- 之后鱼继续观察当前屏幕（用户正在看 Cloudcampus 课程页，gist/comment 准确），说明屏幕视觉链路持续工作。
- 鱼气泡截图：CDP 舞台 `A-fish-stage-bubble-20261207-2239.png`；真实说话气泡与视频同框的「一次成图」仍未拿到（用户正在用电脑，暂停打扰）。

## 9. B（8444）待办

- 插件仍 0.6.8；`live2d-companion-linux` turns=0；未 attach/pin；`capture` 无桌面端。
- 需要：安装 0.6.9 → **重启 dsh-web（会中断当前 8444 会话）** → 接采集端 → S1–S4。重启必须主人给窗口。


---

## 10. B（Linux 8444）0.6.9 运行级结果（2026-12-07 23:17–23:27）

- 0.6.9 安装后 **dsh-web 热重载生效，无需重启**（定时重启器已取消；服务仍是 12-06 23:52 启动的进程）。
- B 状态：`status=ready`、`sessionId=live2d-companion-linux`、`turns=5`、`published=5`。
- 会话：`workspace.json` 的 `pinnedSessionIds[0]=live2d-companion-linux`；`/home/luo/dsh` member；projcache `blank=false`、`turns=5`。
- 采集：`capture.available=true`、`requests=21`、`timeouts=0`、`lastFrameAt` 持续更新（Windows 侧 `FatFishScreenBridge8444`）。
- 语音/观察：`voice.mode=human`、calls=5/silences=2；`lastSpeech=“所以你倒是看完了没，鱼还在终端里等你呢。”`；`lastObservation.gist=“调试通话状态时，终端返回 active，视频窗口黑屏。”`（准确看到当前屏幕）。
- 设置页（Windows Chrome 8444）：[B-settings-069-20261207-2321.png](../../../../tmp/diag-20261207/round1/B-settings-069-20261207-2321.png)
  - 「她的会话 / 她的家（固定）：大肥鱼·陪伴 / 已就绪 · 已记下 3 条对话 / 正在读：阅读目前的这个live2d大肥鱼项」。
- 通话：`POST /desktop/live2d/call {action:start}` → `active`（绑定会话「阅读目前的这个live2d大肥鱼项」），随后 `end` 成功；B 通话后端 PASS。
- 未闭环：
  1. B 页面的**可见鱼/通话页截图**（Chrome 多窗口，UIA 按名字命中了 8080 窗口；需按窗口句柄隔离）。
  2. B 的 `browser` 层仍 `unavailable`。
  3. B 的安静时段仍只读；S2 只能算部分 PASS。
  4. 独立验收员全量 S1–S4。

---

## 11. B 桌面壳可切换验证（2026-12-07 23:50–23:53）

- 用 `fatfish-shell.exe --host=linux` 启动桌面壳：
  - B `/desktop/live2d/status`：`clients=2`（桌面壳 + screen bridge），`hostId=linux-main`，`lastStreamAt` 更新。
  - 说明同一桌面壳可以连 A（8080）也可以连 B（8444），B 的桌面壳通道是通的。
- 但当时 Windows 前台是 B 站全屏视频，`foreground_fullscreen=true` 触发按设计自动隐藏，鱼窗仍不可见；Esc 被页面提示“按 Esc 退出全屏”挡住，未强退。
- 已切回 A：`--host=main`，A `clients=1`、hostId=win-local；B `clients=1`（只剩 screen bridge）。
- B 的 Web overlay 仍未在页面内出现（`/info surface=desktop`；`stage.surface` 配置未反映到运行 surface，需真正重启或改客户端 surface 判定）。所以 B 的“页面内可见鱼”仍待修；B 的桌面壳通道已验证可连。
- B 后端：`live2d-companion-linux` turns=5/published=5、pin、blank=false、capture 21/0、call start/end 成功。
