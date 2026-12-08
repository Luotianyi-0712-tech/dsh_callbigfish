# 大肥鱼 Live2D 陪伴体 · 根因诊断与修改计划

> 日期：2026-12-07 · 分支：`live2d-diagnosis-20261207`（外仓）· 基线：`3261e85`
> 插件基线：`plugin/` 0.6.8（独立 git，未纳入外仓）· DSH：0.2.2-rc.5（Linux / Windows 同）
> 性质：**只读诊断 + 计划**。本轮没有修改任何产品代码、配置、会话或 Windows 文件；只收集证据并写本文档。
> 证据：`/home/luo/dsh/tmp/diag-20261207/`（WS1/WS2/WS3/WS4 报告 + `ev/` + `verify/`）。

---

## 0. 结论先行

主人这次提的四件事，根因不是四个，而是**五条互相加固的断链**：

| # | 现象 | 一句话根因 | 证据 |
|---|---|---|---|
| 1 | Windows 小鱼乱码 | 桌面**实际运行的是 2026-12-01 构建的 0.1.0 旧 exe**。它没有 label 修复层，把 `hosts.json` 里已经坏掉的 mojibake 原样画进菜单；修好的 2.0.0 exe 在 `E:\apps\FatFish`，从未被自启。 | 运行 pid 4548 路径 `C:\Users\luo\AppData\Local\FatFish\fatfish-shell.exe`，`FileVersion=0.1.0`，二进制无 `hosts: label repaired`；两个自启入口（HKCU Run + Startup\FatFish.lnk）都指向它。 |
| 2 | 全屏自动隐藏后不出来 | 新源码 `guards.rs:233` 把「恢复」绑在「开关已关闭」上：`show_now = !hide_enabled_now && …`，默认开关是开的 ⇒ 恢复分支是死代码。另有两个叠加 bug：`auto_hidden.swap` 清零过早导致锁屏场景丢恢复；`user_hidden` 会永久压制自动显示。 | 源码 + 日志：12-06 23:48:54 自动隐藏 → 23:53:15 手动关开关才恢复，卡 4m21s；旧 0.1.0 二进制反而 20:43:08→20:43:30 正常恢复。回归引入于 `a3054d7`，`66c36d0` 声称修复但保留了错误条件。 |
| 3 | 最新版没推到桌面 / 新 release 崩溃 | **版本从未真正部署**：两个自启入口 + 4 个陈旧计划任务都指向旧路径；单实例机制让手工启动的新 exe 只唤醒旧进程后退出。**0xC0000409 不是新构建的锅**：它是从 **Session 0（SSH/非交互）** 启动时 WebView2 返回 `0x80070578 无效的窗口句柄`，Tauri 在 `app.rs:1534` panic-abort；同一个 exe 在 Session 1 可以正常启动。 | 构建日志 9m22s 成功；PE 时间戳与 build.log 对齐；崩溃日志 `Failed to setup app … WebView2 error … 无效的窗口句柄`；SSH 进程 Session=0，活实例 Session=1；12-03 起 5 次同类崩溃。 |
| 4 | 陪伴对话不在 DSH 工作区 / 没置顶 | **human 模式根本不写会话**：`submitVoice` 只调 voice 引擎 + 总线气泡，`turns=0`。会话文件只有 title/end-seed，0 条 message；DSH 侧栏过滤 `blank=true` 的会话；插件也从未 `attachSession` 到工作区；pin 只 pin「绑定聊天」且失败静默。 | `live2d-companion-linux` 会话 0 turn；`workspace.json` 的 `sessionIds` 不含她；`pinnedSessionIds` 只有无关的「口琴听声识谱功能调研」；设置页却显示「已置顶到工作区顶部」。 |
| 5 | 说话太少 / 被静默吞掉 | **先是没有输入，再是闸门静默**：屏幕采集 13h46m 0 帧（`capture.timeouts=1098/1141=96.2%`），浏览器层 `unavailable`；有输入的 11m39s 里 4 句，真正杀手是 `ignored-streak`（每说 2–3 句无主人打字就封 5–10 分钟）、导演 `silent`、24h `duplicate-hash`、预算口径矛盾（6/10min 需 36/h，但 hour=12 先封死），以及 `main-busy`/`voice-busy`/`publish-failed` 直接丢句且无计数。 | 状态/台账/模拟：`screen.attempts=1181/captures=16`；`lastFrameAt 00:03:44`；23:52–00:03 4 句；模拟纯陪看 30 分钟 39/46 条被 ignored-streak 拦。 |
| 6 | 「场景限制删掉」 | **场景不是硬闸门**：voice 模式不经过 `canDeliver`，`canSpeak` 没有 scene 参数；`scene-policy` 的频率/禁用语只在 classic 才注入，而 voice-only 启动根本不 `session.start()`。删 scene 不会让她多说一句；真正该删的是设置页 10 个场景按钮、classic 频率文案和 `companion.scene.enabled` 死配置。 | `session-bridge.js:520`、`policy.js:410-453`、`runtime.js:335-343`；用真实模块模拟证明删 scene 对说话量无影响。 |

**Windows 验证方式的结论**：链路已经跑通到「Linux DSH 能读宿主状态、能取 Windows 截图、能在 Session 1 跑脚本、能用 CDP 读鱼舞台、能用无头 Chrome 点 DSH Web 的陪伴通话/设置」。**唯一没跑通的是「在用户 Session 1 里参数化点击/输入」**——现有任务都是写死脚本，且 Windows 侧 LLM 月额度 429（剩 9d23h），不能靠 Windows DSH 代理。补齐它只需要**一次性注册一个固定脚本任务**（`DSH-Verify`，需要主人点头），之后 S1–S4 全部可由 Linux DSH 单方推进。

---

## 1. 需求复述与验收标准

### 1.1 需求复述（主人原话要点）

1. 乱码：之前说修过，但主人电脑上的小鱼依然乱码；全屏自动隐藏后有时退出全屏不出来；希望**每一次最新版都推送到桌面**。
2. Linux 插件最新但看不到对话落在 DSH 工作区哪里；之前要求「对话固定在一处并在工作区顶置」没有生效。Windows 插件之后没有更新验证过。
3. 静默问题（GitHub issue 0001/0002）：不要任何「静默删除」；场景限制删掉，觉得没用。
4. Windows 验收：点击陪伴通话能弹出看到小鱼；陪伴设置每次更改都可行（说话频率等有改变）；能在 DSH 工作区看到对应会话；自动点开现有网页的 B 站视频，小鱼能看到并吐槽；不用浏览器时能截图识别并吐槽。验证要 DSH 指挥完成，可提问让主人配合，但模型要一步步推进。

### 1.2 验收标准（AC）

| AC | 操作/检查 | 期望 |
|---|---|---|
| AC1 版本与乱码 | Windows：`Get-Process fatfish-shell` 路径/版本；两个自启入口；托盘菜单截图；`hosts.json` 6 条 label | 运行 `E:\apps\FatFish\fatfish-shell.exe`，Session=1，版本=最新构建，sha 与构建产物一致；两个自启都指向它；菜单全中文无 mojibake；`winreal` 仍为「妹妹 · 本机 DSH」；重启登录后不变 |
| AC2 全屏恢复 | 开启自动隐藏 → 进全屏（视频/截图浮层）→ 退出 | ≤5s 小鱼自动回来；日志有 `guard: auto-hide` → `fullscreen ended; restoring` → `window visible=true`；托盘隐藏/锁屏两种抑制仍正确 |
| AC3 崩溃与启动 | 从 Session 0 启动；从 Session 1 连续启动 5 次 | Session 0 明确报错/退出码 2，不再 0xC0000409；Session 1 5/5 成功；部署脚本以 Session 1 + `tray ready` 为通过条件 |
| AC4 对话固定一处 | DSH 侧栏 `/home/luo/dsh` 分组第一行；点开；F5；重启 dsh-web | 标题「大肥鱼·陪伴」置顶带徽标；点开有最近台词；刷新/重启后仍在；用户主会话不被 pin；`turns>0`、`blank=false`、会话文件有 message/turn |
| AC5 不静默 | 10 分钟真实陪看；检查 state/台账 | ≥6 句且与画面相关；`observations = policyBlocks + busyDrops + directorSilent + engineFailures + produced`，`produced = published + drops(带 reason)`，**unexplained=0**；被拦有 reason/waitUntil/计数；面板常显 |
| AC6 安静时段 | 设置页关/开；23:30 实测 | 默认关闭；可自定义并持久化；关闭后 23:30 仍说话；重开恢复；面板显示「安静中，到 HH:MM」 |
| AC7 场景限制 | 设置页/代码 | 删除场景按钮与频率/沉默文案；`companion.scene.enabled` 死配置删除；scene 只保留只读标签或整体删除；抽样 20 条台词相关性不下降 |
| AC8 设置页 | 逐项改：说话间隔、静音、安静时段、屏幕层、浏览器层、模型/会话读数 | 每项 200、回读一致、面板「已同步」、重启后仍生效（持久项）；`discover-off` 不再显示成「接口超时」；模型目录读不到给出可操作原因 |
| AC9 屏幕观察 | 10 分钟自动陪看 | `capture.timeouts/requests < 5%`；`lastFrameAge < 60s`；每 10 分钟 ≥8 帧、≥6 条观察；不可用时面板红条+原因 |
| AC10 B 站与截图 | 现有 Chrome 打开 B 站视频；切到非浏览器界面 | 60s 内各至少 1 条与画面相关的台词；证据截图/录屏；扩展在线时 `/desktop/live2d/video` 有 1Hz 事实 |
| AC11 Windows 验收链 | 按 §5 跑 S1–S4 | Linux DSH 单方指挥完成；L1/L2/L3 证据齐全；无 Windows LLM 依赖；失败可重试/回滚；独立验收员全 PASS |
| AC12 不回归 | `plugin npm run test:all`；shell `cargo test/check`；Linux dsh-web 正常 | 65/65+ 全绿；shell 测试/检查通过；主会话不被污染；不回退旧行为 |

---

## 2. 现状矩阵

| 层 | 位置 | 版本/状态 | 说明 |
|---|---|---|---|
| Linux DSH | `127.0.0.1:3080` / Tailscale `:8444` | 0.2.2-rc.5，2026-12-06 23:52 起 | 插件 `dsh-live2d-fatfish@0.6.8`；companion ready；voice.mode=human；fish 客户端 1（Windows 壳） |
| Linux 插件 | `~/.dsh/profiles/web/node_modules/dsh-live2d-fatfish` | 0.6.8 | 与 `plugin/` 源逐文件一致（WS2 校验） |
| Windows DSH | `127.0.0.1:8080` + `:3082` | 0.2.2-rc.5 | 插件 **0.4.4**（`C:/Users/luo/.dsh/packages/dsh-live2d-fatfish-0.4.4.tgz`）；companion `live2d-companion-win` ready，但 turns=0；浏览器层 unavailable |
| Windows 壳 | `C:\Users\luo\AppData\Local\FatFish\fatfish-shell.exe` | **0.1.0**，4,745,728 B，SHA256 `3F3EBC9C…`，12-01 00:15 | 当前 pid 4548，Session=1；无 label repair、旧托盘菜单；`capture_screen` 命令不存在/被拒 |
| Windows 壳（部署目录） | `E:\apps\FatFish\fatfish-shell.exe` | 2.0.0，19,133,952 B，SHA256 `16ABCD9B…`，12-03 23:11 | 含 `hosts: label repaired`、新菜单、capture 权限；**未被自启**；12-06 23:47 在 Session 1 正常起过 |
| Windows 自启 | HKCU Run `FatFish` + Startup `FatFish.lnk` | 都指向 AppData 0.1.0 | 登录即回旧版 |
| 陈旧任务 | `FatFishStart3` / `FatFishRun` / `FatFishP0Restart` / `FatFishR2P2Shell` | Ready | 指向更老的 `C:\dsh\workspace\...` / `C:\Users\luo\AppData\Local\Programs\FatFish` |
| 桌面壳 exe 备份 | `E:\apps\FatFish\fatfish-shell.exe.bak-voice20261206` | 与当前 exe **同 sha** | 是「同版副本」，不是上一版；真回滚材料缺失 |
| Windows LLM | headless `dsh` | 429 `GoUsageLimitError`（剩 9d23h） | 不能作为验收执行者；验证走 Linux DSH + Session 1 脚本 |
| 鱼台下限 | Windows WebView2 CDP `127.0.0.1:9222` | 开 | 可 `Runtime.evaluate` 读 `window.__TAURI__`/页面、CDP `Input.dispatchMouseEvent` 真点击、抓舞台截图；`capture_screen`/`set_panel_mode` 在旧 exe 返回 ACL 拒绝 |
| 桌面面板 | 鱼页面内 `live2d-desktop-panel` | 永远「未绑定会话」 | 桌面页用 Web `/api/live2d-fatfish?op=session-status`，但只有桌面 cookie、没有 Web 登录 cookie → 401；宿主 `/desktop/live2d/status` 其实 `session.bound=true` |

---

## 3. 根因

### 3.1 Windows 壳：乱码不是「修了又坏」，是「根本没跑修好的版本」

**证据链**

1. 运行进程 `pid=4548` 路径 `C:\Users\luo\AppData\Local\FatFish\fatfish-shell.exe`，`FileVersion=0.1.0`，PE 时间戳 2026-11-30T16:15:54Z。
2. 该二进制字符串表：**没有** `hosts: label repaired`，**有** `打开连接配置`，**没有** `连接配置…` ⇒ 落盘于 Companion 2.0 / M1-6（12-03）之前。
3. 当前日志段（12-07 09:08 起）的 `hosts: loaded` 是旧格式（无 `bytes=/encoding=/hosts=`），且启动前没有任何 `hosts: label repaired`；全日志 222 条 repair 记录都来自 12-03 之后的新二进制。
4. `hosts.json` 是合法 UTF-8，但 4 条 label 是「UTF-8 字节被按 GB18030 解码后再存 UTF-8」的 mojibake：`alt/linux/main/selfcheck`；`winreal` 干净。用 `label.encode('gb18030').decode('utf-8')` 可精确还原：
   - alt → `本机 DSH · 8080（别名）`
   - linux → `姐姐 · Linux DSH`
   - main → `妹妹 · 本机 DSH · 8080`
   - selfcheck → `自检 / 诊断（独立窗口）`
5. 新二进制的 `repair_label` 能处理这些 PUA（22:41 日志 `hosts: label repaired key=alt/linux/main`），但它只在 `display_label` **内存渲染**时修；`repair_labels()`（`hosts.rs:616`）**全仓无生产调用**，`hosts: label repaired on disk` 全日志 0 条。所以：新 exe 看着正常、文件永远脏、旧 exe 一跑就乱码。
6. 乱码怎么来的（未证实，但不影响修复）：最可能是 PowerShell 5.1 以 ANSI/GBK 读无 BOM UTF-8、再以 UTF-8 写回；12-01 12:41 的备份 `hosts.json.bak-r2p2` label 全对，12-03 11:09 已出现 2419 B 的坏文件。仓库内没有写 hosts.json 的脚本。

**根因**：版本未部署（见 3.3）+ 数据层 mojibake + 修复不落盘。

### 3.2 Windows 壳：全屏恢复是源码回归

`shell/src-tauri/src/guards.rs`：

```rust
// :57 默认开
fullscreen_hide: AtomicBool::new(true),
// :231-233
let hide_enabled_now = hide_enabled;
let hide_now = hide_enabled_now && active_streak >= 2;
let show_now = !hide_enabled_now && inactive_streak >= 3;   // ← 默认开时恒假
// :243
} else if show_now && flags.auto_hidden.swap(false, Ordering::AcqRel) { … show(…) }
```

`hide_now` 要求开关开、`show_now` 要求开关关 ⇒ 自动隐藏后恢复分支永远不可达。日志实证：

```
12-06 23:48:54 window visible=false reason=fullscreen
12-06 23:48:54 guard: auto-hide presentation=true foreground_fullscreen=true ... overlay=Snipping Tool Overlay
12-06 23:51:47 report_ready: window auto-hidden (fullscreen); not showing
12-06 23:53:15 tray: fullscreen auto-hide=false
12-06 23:53:15 window visible=true reason=tray-fullscreen-off
```

卡 4m21s，唯一恢复路径是手动关开关。旧 0.1.0 二进制反而正常（20:43:08 隐藏 → 20:43:30 自动恢复），说明这是 12-03 `a3054d7` 引入、`66c36d0` 声称修复但保留错误条件的回归。

另两个叠加 bug：

- `auto_hidden.swap(false)` 在判断 `session_hidden/session_locked` **之前**执行；锁屏期间结束全屏会清掉「欠账」，解锁只补 `session_hidden`，不会补这次 show ⇒ 永久消失。
- `user_hidden`（用户按过「隐藏窗口」）会压制 `report_ready` 与 guard 的自动 show（`main.rs:936-937`、`guards.rs:244-245`），所以「先手动藏过、再进/出全屏」也不会回来。

### 3.3 Windows 壳：0xC0000409 是 Session 0 启动的假象

- 崩溃第一现场：`PANIC at tauri-2.13.0/src/app.rs:1534 :: Failed to setup app: … failed to create webview: WebView2 error: … HRESULT(0x80070578) "无效的窗口句柄"`。Rust release `panic=abort` → `__fastfail(7)` → `0xC0000409`，WER `BEX64 P9=7`。
- 该 panic 发生在 Tauri 内部建窗阶段，早于我们自己的 `setup()`、早于 ACL/页面/协议；`capabilities/remote.json`、custom-protocol、bundle 资源、Tauri 构建配置都可排除。
- 5 次同类崩溃：12-03 11:09（`--diagnose` ×2）、12-03 22:28（`--diagnose`）、12-06 23:41（刚重建完 24s）、12-06 23:43（换回旧 exe 再跑）。**同一个 exe** 12-06 23:43 崩、23:47 在 Session 1 正常起。
- 实测 SSH 进程 `Session=0`，活实例 `Session=1`；`0x80070578` 是 WebView2 在非交互窗口站拿不到有效父窗口的典型错误。
- 另有 3 次 12-06 10:01/10:13 的崩溃 faulting path 是 `E:\root\apps\FatFish\...` junction，连 `booting` 都没有——这是 AGENTS.md §8.4 记录的「从 `E:\root\...` 启动 exe 会 0xC0000409」的已知怪癖。

**结论**：不要再用 Session 0 启动壳做验收；也不要再得出「新 release 崩溃、回滚旧 exe」的结论。ACL 修复（`remote.json` 已含精确 Origin 与 `allow-capture-screen`）**从未在 Session 1 验证过**。

### 3.4 Windows 壳：版本没推到桌面

- 两个自启入口都指向 AppData 0.1.0：HKCU `...\Run\FatFish` 与 Startup `FatFish.lnk`。
- 4 个 Ready 任务指向更老路径：`FatFishStart3`（`C:\Users\luo\fatfish-start.cmd` → E: 新 exe，但仅一次）、`FatFishRun`、`FatFishP0Restart`、`FatFishR2P2Shell`。
- 单实例机制：旧进程在跑时，启动新 exe 只会 `wake: second instance signalled` 后退出，**不会替换旧进程**。所以手工跑一次 E: 版只在当次有效；登录又回旧版。
- `E:\apps\FatFish` 的三个 exe 字节完全相同（`ffish2.exe`、`.bak-voice20261206` 与主 exe 同 sha），没有真正的上一版备份。

### 3.5 陪伴对话：五条断链

```
[1] voice.mode=human：submitVoice 直接调 voice.speak + 总线气泡
      session-bridge.js:520 → submitVoice → runVoice
      ⇒ 从不 agent.followup / 不写 session ⇒ turns=0，会话 0 message
[2] blank=true：侧栏 sessionVisible 过滤 blank 会话（client-ui-workspace/…/client.js ≈18396）
      blank 只有提交过 turn/start 才清零（api-session-controller:2744-2751）
[3] 从未 attachSession：插件整包 0 处 workspaceRegistry/attachSession；
      agents.create 不登记；bootstrap 只在 initialized=false 跑一次（当前 true）
[4] pin 错对象且一次性：client.js:126 / companion-ui.js:1477,1695 只在绑定成功时 pin
      「用户当前聊天」，失败 catch{} 静默；她的会话从未被 pin
[5] 没有入口打开她：companion-ui.js:2370 打开的是 bound 聊天，不是她
```

实测：

- `GET /desktop/live2d/companion/state`：`status=ready`、`turns=0`、`published=0`、`sessionId=live2d-companion-linux`、`voice.ledger.spoken=10`。
- `~/.dsh/sessions/--home-luo-dsh--/live2d-companion-linux/session.v4.jsonl.zstd`：21 行，只有 `session`、`permission/preset`、`sandbox/mode`、`approval/policy`、`session/title ×9`、`session/end-seed ×8`；**0 条 message/turn**。
- `workspace.json`：`/home/luo/dsh` 的 115 条 sessionIds 不含她；`pinnedSessionIds` 只有 `session-e83dd69e…`（「口琴听声识谱功能调研」）。
- 设置页却显示「已固定 · Live2D项目界面重构与设计计划 · 已置顶到工作区顶部」——**UI 在说谎**。

**语义冲突**：`bind.json` 是「她读哪条聊天 / 通话挂哪」，不是「她的家」。产品把「绑定聊天」叫成「陪伴会话」并只 pin 它一次，主人要的是「她自己的会话固定一处」。两者不是同一个东西。

### 3.6 静默：先断粮，再静默丢句

**输入断流（当前 100% 不说话的直接原因）**

- `lastObservation/lastFrameAt` 停在 **2026-12-07 00:03:43/44**，采样时已 13h46m 无帧。
- `capture.requests=1141 / timeouts=1098`（96.2%）；`screen.attempts=1181 / captures=16 / observations=16 / submitted=9`。
- 窗口句柄端：旧 exe 没有 `capture_screen` 命令（12-02 才加入），远程页 `invoke('capture_screen')` 返回 `Command capture_screen not allowed by ACL`；旧 exe 的 `clients=1` 只是 SSE 页，不代表能抓屏。
- 独立 `screen-bridge.mjs` 兜底曾工作（12-06 23:49 起），但进程已不在；`capture.requests` 继续增长、帧不再来。
- 浏览器层：Linux 宿主没装 `dsh-chrome-bridge`（`browser_eval` 工具不存在），`browser.status=unavailable reason=execute-failed`，`errors=1669`、`submits=0`；Windows Chrome 也没装「大肥鱼陪看桥」扩展；扩展上报的 `/desktop/live2d/video` 事实**没有接进 companion observation**。

**有输入窗口的真实损失（23:52–00:03，11m39s）**

- 16 observations → 9 submitted（7 次前置 `canSpeak` 拒绝，只有最后一条 `ignored-streak` 原因可见）→ 5 次导演 `silent` → 4 次模型调用 4 句。
- `ignored-streak`：`recordSpoken` 每说一句 `ignoredStreak++`；只有主人发消息/点她/「叫醒她」才清零。纯陪看时只增不减 ⇒ 2 句封 5 分钟、3 句封 10 分钟。模拟 30 分钟、每 40s 一条：39/46 被拦，10 分钟最多 3 句、稳态 1 句/10min。
- 预算矛盾：`speakPer10Min=6` 需要 36 句/h，但 `speakPerHour=12` 会在第三段 10 分钟封死；`textPerHour` 与 `speakPerHour` 读同一个 `spoken` 数组，是第二个同义上限。
- `duplicate-hash` 24h：同一静态画面（hash 不含 intensity/at）一整天不再说。
- 导演 `silent`：强度 <5、无话题匹配、距上次说话 <90s 就沉默；`idleOpen` 要 8 分钟。
- 静默丢弃无计数：`voice-busy` 直接丢 observation；`waitForIdle` 20s 等不到主回复流就丢掉**已生成**的台词；`publish-failed`、`voice-error` 只写单槽 `lastSilent`；`reply-router` 的重复/发布失败计数从不进 state；`runtime.snapshot` 用 `voiceSnapshot()` 覆盖了桥的 `dropped/published`。
- 面板只在 `ignoredRemainingMs>0` 时显示 `lastSilent`，其余拦截完全隐形；`quietHoursLines` 只收字符串而 host 透出 `{start,end}` 对象，配了安静时段反而显示空。

**场景不是闸门**：`submitVoice` 不经过 `canDeliver`；`canSpeak` 没有 scene 参数；voice prompt 只用场景标签；`scene-policy` 的频率/禁用语只在 classic 注册，而 voice-only 启动不 `session.start()`。删 scene 不会多说一句。

### 3.7 设置页：看起来坏了，部分是假的

- 「宿主会话接口超时，稍后自动重试」：实际是 `discover-off` 的 `degraded:true`，UI 把「会话发现已关闭」误报成超时。
- 「模型目录读不到」：同样因为 discover-off / catalogUnavailable，不是模型坏了。
- 说话间隔：改动**只写运行时**（`policy.setMinGap`，`Not persisted`），重启回默认 5s；设置页预设有「关闭/15/30/60/180」，当前 5 不在其中 ⇒ 没有按钮高亮。
- 安静时段：只读 chip，无写入 op；默认代码值仍是 `['23:30-08:00']`（现网 `[]` 是 12-06 验收临时改的，注释写着「验完可改回」）。
- 热情程度：三档里两档 disabled，显示「只读 / 下一轮接入」。
- 场景 10 个按钮：只改标签/表情，不改说话频率——主人觉得没用是对的。
- 浏览器层开关是开的，但 `unavailable`。

### 3.8 两个「会话」与两个宿主

- Linux 宿主（8444）插件 0.6.8 + 主人的 Windows Chrome 实际打开的是 **Windows 本地 DSH 8080**；Windows 8080 插件 0.4.4、companion ready 但也 `turns=0`。主人可能在 8080 的侧栏找 Linux 宿主的陪伴会话——本来就不可能找到。
- 唯一可用模型额度在 Linux 宿主（Windows `OPENCODE_API_KEY` 月额度 429）。因此**陪伴的 canonical host 应是 Linux 8444**；Windows 8080 只作为本地工作台，插件同步到 0.6.8 但不要把陪伴 voice 指过去。

### 3.9 桌面面板「未绑定」与 CDP 调试口

- 鱼页面内的桌面面板（`live2d-desktop-panel`）用 `createSessionStatusPoll()` 默认请求 Web `/api/live2d-fatfish?op=session-status`（`plugin/src/session-status.js:14`、`client.js:103`）。桌面页只有桌面 bind cookie，没有 Web 登录 cookie，实测 **401 `unauthorized`**；面板因此 `bound=false`、通话按钮永久 disabled。宿主桌面路由 `/desktop/live2d/status` 里其实有 `session.bound=true`。这是 S1 桌面面板路径的直接阻断项。
- 旧壳 0.1.0 还拒绝 `set_panel_mode` / `capture_screen`（`Command … not allowed by ACL`），所以桌面面板打不开/抓屏不可用；2.0.0 壳未启动。
- CDP `9222` 是 WebView2 调试端口：**本机任意进程都能驱动鱼**。验收期可临时用；生产应关闭或加 token/仅回环 + 显式 debug 开关。

---

## 4. 修改计划（P0 / P1 / P2）

> 原则：先让「能更新、能看见、能说话、能验证」四个闭环成立，再清理。每个 WP 都对应 AC，独立可回滚。写范围互斥，详见 `.task/DIAGNOSIS-20261207/tasks.md`。

### P0-A Windows 壳（AC1/AC2/AC3/S1）

| # | 改动 | 文件:位置 | 验收 |
|---|---|---|---|
| A1 | 全屏恢复条件去掉开关耦合：`show_now = inactive_streak >= 3`；`auto_hidden` 按归属清账；锁屏补账；托盘关开关时按 `user_hidden` 决定是否恢复 | `shell/src-tauri/src/guards.rs:231-255,302-309`；`main.rs:2578-2586` | AC2；日志四段；≤5s |
| A2 | 启动时 `repair_labels` + `write_hosts_atomic` 落盘（备份+回读）；config 保存后也跑一次；补 PUA 单测；配置页显示「已修复 N 条」 | `shell/src-tauri/src/hosts.rs:616,698`；`main.rs` setup / `config_save` | AC1；`hosts.json` 干净；`winreal` 不变 |
| A3 | 一次性数据修复脚本（GB18030 严格回环 + 备份 + 原子写 + 回读），只修 4 条，不动 token/activeHost | `tools/fix-hosts-labels.ps1`（待建） | AC1；托盘四项正确 |
| A4 | deploy-on-change：Linux `bin/fatfish-deploy.sh` → Windows 构建 → 备份**上一版真实字节** → 覆盖 `E:\apps\FatFish` → 统一自启（HKCU Run + Startup lnk）→ 清理 4 个陈旧任务 → Session 1 启动 → 读回 path/session/hash/version/日志/截图 → 失败回滚 | `bin/fatfish-deploy.sh` + `E:\root\dsh\bin\deploy-*.ps1`（待建） | AC1/AC3；退出码 0/2/3/4/5 |
| A5 | Session 0 预检：`ProcessIdToSessionId()==0` 时明确日志 + `exit(2)`，不 panic；启动日志写 session id | `shell/src-tauri/src/main.rs` main 开头 | AC3 |
| A6 | 通话显示：新增 `show_window` 命令（尊重 user_hidden？通话是用户主动操作，应显示并清 user_hidden）；页面在 call 状态 `ringing/active` 时 invoke；确认窗口/HUD | `main.rs` 新命令；`plugin/src/desktop-stage.js` call 状态 effect；`routes` 无需改 | S1；点击后 ≤2s 鱼出现 |
| A7 | 崩溃可诊断：启动日志记录 `session_id`、WebView2 版本、`additionalBrowserArgs`；ready 失败时写 `startup-error.json` | `main.rs` | AC3 |
| A9 | 桌面面板改用桌面路由：新增 `GET /desktop/live2d/session-status`（或复用 `/desktop/live2d/status` 的 session 字段），面板不再请求 Web `/api`；面板「未绑定」修复 | `plugin/src/session-status.js:14`、`client.js:103`、`routes.js` | 面板显示已绑定、通话按钮可点 |
| A10 | CDP 9222 生产关闭/加开关：默认不监听，`--debug-cdp` 或环境变量开启；文档标注仅验收期 | `shell/src-tauri/tauri.conf.json`、`main.rs` | 安全回归 |
| A8 | 清理：删除 PiP 休眠代码/`compact_*`、删除 `FatFishR2P2Shell` 等 4 个陈旧任务、删除 AppData 旧安装或改为 junction 提示 | `guards.rs`、任务计划、`E:\apps` | P2；无回归 |

### P0-B 陪伴会话（AC4/S3）

| # | 改动 | 文件:位置 | 验收 |
|---|---|---|---|
| B1 | `runStart` 成功后 `workspaceRegistry.resolveByPath(cwd).attachSession(targetId)`（失败只 warn；幂等） | `plugin/src/companion/session-bridge.js:774-830`；参照 `dsh-schedule/lib/index.js:1510-1518` | 会话进 `/home/luo/dsh` 分组 |
| B2 | human 模式每句成功发布后写一条**完成的 turn**（`turn/start → user/message(观察) → assistant/message(台词) → step/end → turn/end`），`commit` 后写、按 hash+at 去重、节流（60s 合并/保留最近 20 条）；配置开关 `companion.session.transcript: append / followup / off` | `session-bridge.js:627-708`；形状参照 `dsh-deepseek-chat-import/lib/index.js:298-420`；`Session.append`（`dsh-session:1561`） | `turns>0`、`blank=false`、文件有 turn |
| B3 | client 在 companion `ready` 后 pin **她的** `snapshot.sessionId`（不是 bound 聊天）；每页面一次；失败显示 toast 不是静默 | `plugin/src/client.js:104-129` + 新 effect；`companion-ui.js:2339-2344` | `pinnedSessionIds[0]='live2d-companion-linux'` |
| B4 | 「打开会话」/hover/菜单指向她；设置页文案区分「她的会话（固定）」与「正在读：<绑定聊天>」；修 `bind.json` `mode` 恒真 bug | `companion-ui.js:1480-1487,2370`；`bridge/session-service.js:161` | 点开能看到对话 |
| B5 | 移除「绑定时 pin 用户聊天」的旧行为（或默认关 `pinBoundSession:false`）；bind 只作输入源/通话挂载 | `client.js:126`；`companion-ui.js:1477,1695` | 主会话不被 pin |
| B6 | Windows 插件升级到 0.6.8（复制 tgz + `dsh plugin --profile web add` + 重启 8080）；配置对齐；只把 Linux 8444 作为陪伴 voice host | `E:\root\dsh\...`、`~/.dsh/profiles/web`（Windows） | Windows 侧栏/设置与 Linux 同版本；不重复说话 |

### P0-C 静默与设置（AC5/AC6/AC8）

| # | 改动 | 文件:位置 | 验收 |
|---|---|---|---|
| C1 | policy 增加 `blocks`（per-reason 计数）、`lastBlocks`（环形 20）、`lastBlockedAt`；`canDeliver/canSpeak` 的 `blocked()` 全部记账；snapshot 透出 | `policy.js:380-534` | 被拦可见、可解释 |
| C2 | `ignored-streak` 重定义：只有说话前 15 分钟内有主人活动才累计；`ignored2QuietMin=1`、`ignored3QuietMin=1.5`；计数 | `policy.js:245-249,358-362,463` | 纯陪看不自封 |
| C3 | 已生成台词不丢：`voiceInFlight` 存 1 条 pending（TTL 30s）；`waitForIdle` 失败存 `deferredSpeech`（最长 120s，空闲即发）；`publish-failed` 重试一次；所有 drop 进 `drops` | `session-bridge.js:573-708`、`runtime.js:563` | `unexplained=0` |
| C4 | 导演放宽：`idleOpenMs=3min`；`spokenAge>=45s && intensity>=2 → react`；`silent` 只在 45s 内；`nothing-to-say` 指令改「不知道就说短的」 | `voice/director.js:63-121` | 6 句/10min 可达成 |
| C5 | `duplicateHashHours=2`；scene 变化跳过；hash 加入 intensity/scene 变化旁路 | `policy.js:69,251-259` | 静态画面不封一天 |
| C6 | 预算默认/现网自洽：`6/36/180/36`；`textPerHour` 删除或与 hour 分离；`minGapSec=0` | `policy.js:61-73` | 第三段 10min 不再 0 句 |
| C7 | 安静时段：代码默认 `[]`；新增 `POST ?op=companion-policy`（quietHours/预算）；持久化 `<stateDir>/companion-policy.json`（仿 `bridge/screen-state.js`）；启动 apply；UI 开关+HH:MM+剩余 | `policy.js:68`；`routes.js`；`companion-ui.js:1367-1379`；新 `bridge/companion-policy-state.js` | AC6/AC8 |
| C8 | 风格违规不再整句丢：第二次仍命中 → 发布清洗文本 + `registerWarnings++`；`silencesByReason` 计数 | `voice/index.js:255-287` | 已生成必有去处 |
| C9 | state 合并：`runtime.snapshot` 合并桥的 `voice.{turns,published,dropped,failures,inFlight}`、`drops`、`router`；`published` 用 voice+classic；`lastSilent` 带 `waitUntil/count` | `runtime.js:563`；`session-bridge.js:913-920`；`routes.js:175-227` | 面板能显示「说 N / 拦 M」 |
| C10 | 设置页误报修正：`degraded reason=discover-off` 显示「会话发现已关闭」；模型目录同；会话/模型接口超时不再冒充故障 | `companion-ui.js:1451-1534`；`session-status.js` | AC8 |
| C11 | 说话间隔：补 5s 预设或读取当前值高亮；持久化到 companion-policy；「已同步」回读实际值 | `companion-ui.js:1260-1290` | 每次改动可见 |

### P0-D 观察输入（AC9/AC10）

| # | 改动 | 文件:位置 | 验收 |
|---|---|---|---|
| D1 | 远程页抓屏 ACL：用当前 `remote.json`（精确 Origin + allow-capture-screen）重建/部署；Session 1 起后用 CDP `invoke('capture_screen')` 验证返回 `{ok:true}`；若仍拒绝，改 shell 原生定时抓屏（host 侧 `capture_screen` 不依赖网页 ACL） | `shell/src-tauri/capabilities/remote.json`；`shell/src-tauri/src/capture.rs`；`main.rs` | CDP 返回帧；host `capture.timeouts=0` |
| D2 | 抓屏 watchdog：`screen-bridge.mjs` 变成一次性计划任务/守护（开机启动，失败重启），单飞、超时 20s；先查它 12-06 日志里的 `frame cap-* -> 404`（endpoint/桌面 cookie 过期）再启用；host 侧连续 3 次失败熔断 60s + 面板红条；`capture.available` 不再被任意 SSE 客户端误置 true | `E:\root\dsh\bin\screen-bridge.mjs`；`screen-loop.js:160-219`；`routes.js:2310-2316` | `lastFrameAge<60s` |
| D3 | 浏览器层：Windows Chrome 安装「大肥鱼陪看桥」扩展（0.1.3）；把 `/desktop/live2d/video` 事实接进 companion（新 `video-adapter` 或扩展 `browser-adapter` 支持 ingestion），去掉对 `browser_eval`/`dsh-chrome-bridge` 的硬依赖；`browser.status` 显示真实原因 | `plugin/ext`；`routes.js:2557-2613`；`src/companion/browser-adapter.js`；`runtime.js` | S4 视频事实 1Hz；台词引用视频 |
| D4 | 观察节奏：`intervalSec=10`、`pSample=40`、`capture.timeoutMs=20000`、vision 12s；每 10 分钟 ≥8 帧 | `cordis.patch.yml`；`screen-loop.js`；`vision.js` | AC9 |

### P1-E 场景与设置体验（AC7/AC8）

| # | 改动 | 文件:位置 | 验收 |
|---|---|---|---|
| E1 | 场景限制删除（方案 A）：删除设置页 10 个场景按钮、`sceneButtonsFor`；`renderScene` 只保留一行标签或整段不再注册；删除 `SCENE_SILENCE_HINT` 使用；删除 `companion.scene.enabled` 死配置；保留分类做展示/提示 | `companion-ui.js:575-578,1353-1365`；`panels.js:348-354`；`scene-policy.js:44,243-265`；`session-bridge.js:402-417`；`cordis.patch.yml:209` | AC7 |
| E2 | 设置页重排：会话区区分「她的家 / 正在读」；模型区显示真实原因；说话区加安静时段开关/时间输入/剩余；热情档位要么接预算要么删；每项「已同步」+ 回读 | `companion-ui.js` | AC8 |
| E3 | 文档/文案：README/设置页不再说「绑定后置顶」；明确「她的会话固定在 /home/luo/dsh 顶部」；Windows 侧只作为本地工作台 | `plugin/README.md`、`docs/` | 语义一致 |

### P1-F 验证基建（AC11）

| # | 改动 | 文件:位置 | 验收 |
|---|---|---|---|
| F1 | 一次性 Session 1 动作任务 `DSH-Verify`：固定脚本 `E:\root\dsh\bin\verify-run.ps1` 读**独立目录** `E:\root\dsh\verify-inbox\<id>\actions.json`（不碰 `inbox`，避免误触 headless DSH），执行白名单动作 screenshot/click/type/key/windows/uia/wait，证据写 `verify-outbox\<id>\`；无 LLM、无常驻 | Windows 计划任务（需主人点头一次） | `sessionId=1` + 2 张截图 |
| F2 | Linux 编排 `bin/live2d-verify.sh`：预检（Session 1/版本/pending=0/截帧）→ S1→S4 **串行** → 读 host state/CDP/截图 → PASS/FAIL 表 → 证据目录 `E:\root\evidence\live2d-fatfish\<ts>-<topic>\`；支持 `--dry-run`/`--scenario`；S2 加锁并按写前值恢复 | `bin/live2d-verify.sh` | AC11 |
| F3 | 独立验收：按 `windows-acceptance` 技能派 fresh-context 子智能体，只给用户原话 + 交付 + AC + 操作方式；主智能体逐条回应 FAIL | 流程 | 全 PASS 才可说完成 |
| F4 | 复现基线：保留本次 red baseline（S1 无鱼、S3 无会话、S4 无帧）作为回归对照 | `tmp/diag-20261207/verify/` | 修复后逐条转绿 |

### 实施顺序

1. **P0-A1/A2/A3/A4/A5**（壳正确性 + 部署）→ 先让桌面跑上真最新版。
2. **P0-B1/B2/B3/B4**（会话可见）→ 同时发插件 0.6.9。
3. **P0-C1~C7**（不静默 + 安静时段）→ 插件同批。
4. **P0-D1/D2**（抓屏）→ 用 A4 的新壳验证 ACL；D3/D4 随后。
5. **P0-F1/F2**（验证基建）→ 每步都用它跑红/绿。
6. **P1-E1/E2**、**P2-A8** 清理。

---

## 5. Windows 验证协议（AC11）

### 5.1 已跑通的链路（2026-12-07 实测）

| # | 能力 | 做法 | 结果/证据 |
|---|---|---|---|
| V1 | Linux 读宿主状态 | `curl` `/desktop/live2d/{status,companion/state,session,call}`，Bearer=`desktop.bindToken`（配置层） | `status ok`、`companion ready`、`call active`；`desktop-token` 文件曾被写坏，已恢复为配置值 |
| V2 | Linux 取 Windows 截图 | `bin/win-live.sh` → 触发 `DSH-Screenshot`（Session 1）→ `latest.jpg` | 13:36 成功，2560×1600，817 KB，ddagrab |
| V3 | Linux 在 Session 1 跑脚本 | `schtasks /run /tn DSH-Windows-Test` → `gui-windows.ps1` → outbox JSON | `sessionId=1, ok=true`；窗口列表含 Chrome/设置/微信 |
| V4 | Linux 读鱼舞台 | SSH 隧道 `127.0.0.1:9222` → CDP `Runtime.evaluate` | 页面 title「大肥鱼 · 桌面舞台」、`window.__TAURI__=true`、`get_stage_state` 返回 768×1080@DISPLAY5；`capture_screen`/`set_panel_mode` 返回 ACL 拒绝（旧 exe） |
| V5 | Linux 操作 DSH Web | 无头 Chrome 登录 8444 → 点「陪伴通话」「陪伴设置」 | 通话中 00:31；设置页快照；宿主 call active/ended |
| V6 | Linux 真点鱼舞台 | CDP `Input.dispatchMouseEvent` 点 (256,420) | `tapCount 0→1`，气泡 `null → "想要击掌吗？"`；`Page.captureScreenshot` 有鱼+气泡 |
| V7 | Linux 开关桌面面板/读 HUD | CDP 发 `fatfish://panel {open:true}`；读 `dataset` | 面板 DOM 出现（5 按钮）；call 中 HUD `data-visible=true/false` |
| V8 | Windows LLM | 任务包 + DSH-Interactive | **429**（月额度，剩 9d23h）→ 不可用，明确记录 |
| V9 | 空队列触发 DSH-Interactive | pending=0 → `schtasks /run` | Session 1 dispatcher 起来，无 LLM 调用；**有 pending 时绝不能触发** |
| V10 | 参数化 Session 1 动作 | 需一次性 `DSH-Verify` 任务 | **未跑**（待主人点头一次注册） |

> V1–V7 已证明「Linux DSH 能读宿主、能取整屏、能在 Session 1 跑固定脚本、能读/点鱼舞台、能点 DSH Web、能读 HUD」。V10 只是把 V3 的固定脚本参数化（白名单动作 + 独立 `verify-inbox/outbox`），代码量约 40 行；它是 S1–S4 里唯一需要 Windows 桌面任意点击的部分。注意 V6/V7 的 CDP 点击只覆盖鱼自己的 WebView2，不能点 Chrome/DSH 侧栏。

### 5.2 证据分级

- **L1 代码级**：`plugin npm run test:all`（65/65 基线）、shell `cargo test/check`、构建日志/sha、host state JSON。
- **L2 运行级**：Windows `Get-Process` path/session、`%TEMP%\fatfish-shell.log` 的 `booting/tray ready`、host `clients/status`、截图。
- **L3 交互级**：真实点击（陪伴通话/设置/B 站）→ 界面变化截图序列；动画/流程 10–30s 录屏。
- 证据目录：`E:\root\evidence\live2d-fatfish\<YYYYMMDD-HHMM>-<topic>\`，取回 Linux 后在最终回复内联。

### 5.3 四场景步骤与 PASS 口径

#### S1 陪伴通话弹出小鱼

**前置**：鱼进程在 Session 1；DSH Web 8444 已登录；`clients=1`。

| 步 | 操作 | 期望 | 证据 |
|---|---|---|---|
| 1 | 若鱼隐藏：A6 生效后点「陪伴通话」应自动显示；否则用 `DSH-Verify` 点托盘「显示窗口」或主人点 | 窗口 visible | 截图 A |
| 2 | 无头 Chrome 打开 8444 → 点「陪伴通话」 | 面板进入「正在接通/通话中」，host `call.state=ringing/active` | 截图 B + `call` JSON |
| 3 | 等 2s，截 Windows 全屏；CDP 读 `data-fatfish-call-hud` | 鱼可见（若被全屏隐藏，call 应强制显示）+ 右上角通话 HUD `data-visible=true/phase=active` | 截图 C + `cdp/call-active-state.json` |
| 4 | 挂断 | 面板「已挂断」，HUD 消失，call 记录落盘 | `call/records` |

**PASS**：call active + 截图 C 有鱼 + HUD；**当前 red baseline：FAIL**——后端 `start→active→HUD data-visible=true→end→记录` 全通过（`s1-*.json`、`cdp/fish-page-call-active.png`），但 Windows 截图无鱼；桌面面板还因 `/api` 401 永远「未绑定」。

#### S2 陪伴设置每次更改可行

| 步 | 操作 | 期望 | 证据 |
|---|---|---|---|
| 1 | 打开「陪伴设置」 | 会话/模型/说话/屏幕/浏览器各区有真实读数；`discover-off` 显示为「会话发现已关闭」而不是超时 | 截图 |
| 2 | 点说话间隔 15s→30s | 200 + `policy.minGapSec` 回读 30 + 面板「已同步」 | API JSON |
| 3 | 改回 5s（或关闭） | 回读 5/0 | API JSON |
| 4 | 关安静时段；重启 dsh-web 后再看 | 仍关闭；持久化文件存在 | 重启后 state |
| 5 | 切屏幕层/浏览器层 | state 回读 enabled 翻转；不可用有红条 | 截图 |
| 6 | 每项改完刷新设置页 | 值保持，不跳回默认 | 截图 |

**串行锁**：验收期间同一运行期有其他 workstream 在改 `minGapSec`（实测 5→30→…→5），必须用 `LOCK` + 「写前立刻读、写后立刻读、按写前值恢复」；发现写前值变了就标 `RACE` 重跑该项。

**PASS**：6/6；**当前 red baseline：部分**——间隔/静音写入+回读通过（`s2-write-15.json`、`s2-mute-*.json`），但不持久、安静时段只读、两处误报超时、热情档位不可改。

#### S3 DSH 工作区看到对应会话

| 步 | 操作 | 期望 | 证据 |
|---|---|---|---|
| 1 | 无头 Chrome 打开 8444 侧栏 | `/home/luo/dsh` 分组第一行「大肥鱼·陪伴」+ 🐟 徽标 | 截图 |
| 2 | 点开 | 有最近 ≥1 条台词（时间 <10min） | 截图 |
| 3 | F5 | 仍在第一行 | 截图 |
| 4 | 重启 dsh-web（获批后） | 仍在第一行、可点开 | 截图 + `workspace.json` |
| 5 | 检查 `workspace.json`/projcache | `member=true`、`pinned[0]=live2d-companion-linux`、`blank=false`、`turn/start>=1` | JSON |

**PASS**：5/5；**当前 red baseline：FAIL（不在成员/不在 pin/设置页假称已置顶）**。

#### S4 B 站视频 + 非浏览器截图

| 步 | 操作 | 期望 | 证据 |
|---|---|---|---|
| 1 | 主人配合：Chrome 打开现有 B 站视频并播放（或 `DSH-Verify` 聚焦 Chrome + 点标签 + 空格） | 视频在播 | 截图 |
| 2 | Linux DSH 用 `DSH-Screenshot`/`win-live.sh` 取帧；等 30–60s | host `screen.lastObservation.gist` 提到视频内容；`lastSpeech.text` 相关 | state JSON + 鱼气泡截图 |
| 3 | 切到非浏览器界面（终端/桌面/VS Code） | 30–60s 内新观察 + 台词；`lastFrameAge<60s` | 截图 + state |
| 4 | 若扩展安装：读 `/desktop/live2d/video` | `latest` 1Hz、`title/url/currentTime` 合理 | JSON |
| 5 | 不可用时 | 面板红条 + `lastError`；不能假装通过 | 截图 |

**PASS**：步骤 2/3 各 ≥1 条相关台词；**当前 red baseline：FAIL**（13h46m 无帧、browser unavailable、扩展未装）。

**浏览器层架构纠正**：`dsh-chrome-bridge` 是 native messaging + CDP、只驱动**与 DSH 同机**的 Chrome；Linux DSH 即使装上也够不到 Windows Chrome。跨机只有两条：① Windows 侧的「大肥鱼陪看桥」扩展 HTTP 上报 `/desktop/live2d/video`（当前未装、也未接进 observation）；② Windows 侧把 Chrome CDP 以鉴权方式 relay 给 Linux（更重，需安全设计）。S4 首选 ① + 屏幕截图兜底。

### 5.4 以后每次改完的自动验收 Runbook

```
1. 部署：bin/fatfish-deploy.sh --version <v>   # 壳；插件另走 dsh plugin add + 重启
2. 预检：bin/live2d-verify.sh preflight
   - ssh win 可用、Session 1、进程 path/session、版本/sha、clients>=1
   - capture.lastFrameAge < 60s；否则先修 D1/D2，不进 S1-S4
3. S1：verify s1 → 截图/通话状态；FAIL 停
4. S2：verify s2 → 逐项改+回读；FAIL 记录继续
5. S3：verify s3 → 侧栏/置顶/内容；FAIL 停
6. S4：verify s4 → 需要时向主人提问：
   「请把 Chrome 打开到要看的 B 站视频并点播放，回复『好了』」
   然后取帧/读 state；再切到非浏览器界面重复
7. 汇总：PASS/FAIL 表 + 证据路径 + 运行版本；FAIL 逐条给期望 vs 实际
8. 独立验收：fresh-context 子智能体按 windows-acceptance 复跑；全 PASS 才说完成
```

**向主人提问的固定话术**（只在必要处）：

- 「请把鱼显示出来（托盘→显示窗口），回复『好了』」——仅当 S1 需要初始可见。
- 「请把 Chrome 打开到 B 站视频并播放，回复『好了』」——S4。
- 「我要重启 dsh-web 验证置顶持久化，会中断当前会话，回复『可以』」——S3 第 4 步。

**失败处理**：每条失败保留截图/JSON；`--retry 1` 只重试该场景；仍失败则回滚部署并报告，不静默跳过。

### 5.5 本轮 red baseline（修复前必须保留）

| 场景 | 结果 | 证据 |
|---|---|---|
| S1 | FAIL：点击陪伴通话 → host call active，Windows 截图无鱼 | `/tmp/diag-20261207/call-state.jpg`、`verify/s1-*.json` |
| S2 | PARTIAL：间隔 30 生效但不持久；安静时段只读；设置页两处误报超时 | `verify/s2-*.json`、设置页快照 |
| S3 | FAIL：侧栏 pin 是「口琴听声识谱功能调研」；无「大肥鱼·陪伴」；设置页假称已置顶 | `workspace.json`、侧栏快照 |
| S4 | FAIL：`lastFrameAge=13h46m`、`capture 96.2% timeout`、`browser unavailable`、扩展未装 | `companion/state`、`job-429-evidence.log` |

---

## 6. 版本推送流水线（deploy-on-change）

### 6.1 目标

- 唯一部署位置：`E:\apps\FatFish\fatfish-shell.exe`（**永远不要从 `E:\root\...` junction 启动**）。
- 唯一自启：HKCU Run `FatFish` + Startup `FatFish.lnk` 都指向部署位置；删除/改正 4 个陈旧任务。
- 每次保留**上一版真实字节**（当前 `.bak-voice20261206` 与主 exe 同 sha，是假备份）。
- 启动必须在 **Session 1**；Session 0 只做预检/失败退出。
- 「验证运行中的版本」，不信「已复制」；失败自动回滚。

### 6.2 接口

```
bin/fatfish-deploy.sh [--version V] [--dry-run] [--no-restart] [--verify-only] [--rollback <bak>]

环境：
  WIN_SSH=win
  WIN_SRC=E:/root/projects/fatfish-shell-src     # Windows 构建目录（源码从 git 同步）
  WIN_DEPLOY=E:/apps/FatFish
  BACKUP_KEEP=5
  VERIFY_TIMEOUT=120

退出码：0=成功并验收；2=构建失败；3=部署失败已回滚；4=启动失败已回滚；5=验收不一致已回滚
产物：/home/luo/dsh/tmp/fatfish-deploy/<ts>/result.json + 日志尾/截图/hash
```

### 6.3 步骤

| # | 步骤 | 关键命令 | 失败 |
|---|---|---|---|
| 0 | 预检 | git 干净、ssh、`Get-Process` 无残留、`query user` Active | 2 |
| 1 | 版本 | 读 `tauri.conf.json` version，必须高于线上 `FileVersion` | 2 |
| 2 | 同步源码 | `rsync -a --delete --exclude target --exclude dist` → Windows | 2 |
| 3 | 构建 | Windows `cargo build --release`（约 9–10 min） | 2 |
| 4 | 指纹 | `Get-FileHash` + `VersionInfo` + PE stamp | 2 |
| 5 | 备份 | `Copy-Item` 上一版真实字节 → `.bak-<ver>-<ts>`；滚动保留 5 | 3 |
| 6 | 停旧 | 只在 Session 1 `Stop-Process`（或主人点退出），确认无残留 | 3 |
| 7 | 覆盖 | 复制 + 字节校验 sha 必须等于步骤 4 | 回滚 |
| 8 | 自启 | 写 HKCU Run + 修 `FatFish.lnk`；删除/改正 4 个陈旧任务 | 记录 |
| 9 | 启动 | 任务包 → `DSH-Interactive` / 或 `DSH-Verify` 的启动动作 | 4 |
| 10 | 验证 | path/session/hash/version + 日志 `booting→tray ready` + `window visible` + 菜单字符串（含 `连接配置…`、不含 `打开连接配置`） | 5 回滚 |
| 11 | 截图 | `DSH-Screenshot` → `E:\root\evidence\live2d-fatfish\<ts>-deploy\desktop.png` → scp | 未验 |
| 12 | 收尾 | 写 result.json（版本/sha/耗时/证据/回滚命令） | — |

**回滚**：

```powershell
Copy-Item "E:\apps\FatFish\fatfish-shell.exe.bak-<ver>-<ts>" "E:\apps\FatFish\fatfish-shell.exe" -Force
Start-ScheduledTask -TaskName 'DSH-Interactive'   # 或 DSH-Verify 的启动动作
# 校验 path/hash + tray ready + window visible
```

### 6.4 插件同步

- Linux：`plugin npm run build && npm pack` → `dsh plugin --profile web add <tgz>` → `sudo systemctl restart dsh-web`（重启会中断当前会话；用独立 timer/通知，不在工具调用里直接重启）。
- Windows：把同一 tgz 复制到 `C:/Users/luo/.dsh/packages/` → `dsh plugin --profile web add` → 重启 8080（用计划任务，Session 1）。
- 配置：只把 Linux 8444 作为 companion voice host；Windows 8080 的 companion 可关或只做只读。

---

## 7. 风险、回滚、未验证

| 风险 | 影响 | 规避/回滚 |
|---|---|---|
| 合成 turn 使用 `Session.append` 内部 API | DSH 升级后形状可能变 | `companion.session.transcript: followup / off` 开关；先测试 harness；失败回退 classic |
| 写会话导致历史膨胀 | 请求变长/变贵 | 60s 合并、最近 20 条、compaction；单独开关 |
| 全屏恢复改动引入「该藏不藏」 | 用户手动隐藏被覆盖 | 严格区分 `user_hidden/auto_hidden/session_*`；四场景回归表 |
| 部署脚本重启打断主人 | 桌面鱼短暂消失 | 只在主人同意的时间窗；自动回滚；`--dry-run` |
| 注册 `DSH-Verify` 任务 | 新增系统任务 | 一次性、固定脚本、无 LLM、独立 `verify-inbox/outbox`（不碰 `inbox`，避免误触 headless DSH）、可删除；执行前需主人点头 |
| CDP 9222 调试口 | 本机任意进程可驱动鱼 | 生产默认关闭或加 token/仅回环 + 显式 debug 开关；验收期临时用 |
| 桌面面板请求 Web `/api` | 面板永远「未绑定」 | 新增 `/desktop/live2d/session-status` 桌面路由；不要用 Web cookie |
| 抓屏走原生/ACL | 安全面扩大 | 只允许本地环回/精确 Origin；不新增文件系统权限；帧校验 |
| 场景删除过度 | 台词相关性下降 | 方案 A（只删限制文案/按钮），保留分类；抽样 20 条对比 |
| Windows 插件 0.4.4 → 0.6.8 | 配置/兼容性 | 先备份 `package.json`；同版本 tgz；失败 `dsh plugin add` 回滚 |
| 未验证：`Session.append` live surface、attachSession 当前调用、blank 过滤是否 0.2.2 新增、token 轮换根因 | — | 实施时先 dry-run + 单元/临时 profile；写进 HANDOFF |

---

## 8. 复用检索（不重复造轮子）

| 需求 | 复用对象 | 位置 | 结论 |
|---|---|---|---|
| 会话进工作区 | DSH `workspaceRegistry.resolveByPath().attachSession(id)` | `dsh-schedule/lib/index.js:1510-1518` | 直接照抄（幂等、失败 warn） |
| 写 transcript | `Session.append([[type,data,opts],…])` + chat-import 事件形状 | `dsh-session/lib/index.js:1561`；`dsh-deepseek-chat-import:298-420` | 复用形状；保留开关 |
| 置顶 | `uiWorkspace.pinSession(sessionId)`（registry-global） | `dsh-workspace:574-597`；`dsh-client-ui-workspace` | 直接调用，不自己维护置顶 |
| 设置持久化 | `bridge/screen-state.js` 的原子写/0600/启动 apply | `plugin/bridge/screen-state.js` | 复制模式做 `companion-policy.json` |
| 屏幕截图 | 现有 `DSH-Screenshot`/`capture-once.ps1`/`ddagrab` | `E:\root\dsh\live\capture-once.ps1` | 保留；加 watchdog/单飞 |
| 浏览器视频事实 | 现有 Chrome 扩展 + `/desktop/live2d/video` 路由 | `plugin/ext`、`routes.js:2557-2613` | 接进 companion，不再依赖 `browser_eval` |
| 窗口/桌面操作 | `win-gui.ps1`（Session 1，拒绝 Session 0） | `E:\root\dsh\bin\win-gui.ps1` | 复用；新增参数化 runner |
| 验收入口 | `windows-acceptance` / `task-protocol` 技能 | `~/.dsh/skills/` | 直接走；独立上下文 |
| 设置页 | 现有 `companion-ui.js` Section/SpeechSection | `plugin/src/companion-ui.js` | 增量改，不重写 |

---

## 9. 证据索引

| 主题 | 文件 | 关键内容 |
|---|---|---|
| Windows 壳 | `/home/luo/dsh/tmp/diag-20261207/WS1-shell.md` | 乱码/全屏/0xC0000409/部署；`ev/` 只读脚本与输出 |
| 会话与置顶 | `.../WS2-session.md` | 5 条断链；DSH API 行号；H1–H5 设计；机器/人工验收 |
| 静默与场景 | `.../WS3-silence.md` | 闸门表；ignored-streak 模拟；场景非闸门；默认值；`check-10min.mjs` |
| 验证链 | `.../verify/`、`WS4-verify.md`（如已生成） | 截图/CDP/Session1/429/设置读写 |
| 运行日志 | `/tmp/fatfish-shell.log` | 150 次启动；auto-hide/restore；PANIC；label repaired |
| hosts 字节 | `/tmp/hosts.json` | 6 条 label；4 条 mojibake；GB18030 回环 |
| 配置 | `~/.dsh/profiles/web/cordis.patch.yml` | voice.mode=human；session id；screen/browser/policy |
| 会话状态 | `~/.dsh/state/live2d-fatfish/web/` | `bind.json`、`dialogue-ledger.json`、`desktop-token`（已恢复配置值） |
| 工作区 | `~/.dsh/storages/workspace.json` | 成员/pin 实测 |
| Windows 插件 | `C:/Users/luo/.dsh/profiles/web/package.json` | `dsh-live2d-fatfish` 0.4.4 |
| Windows 调试 | `http://127.0.0.1:9222/json`、CDP eval | 舞台页/`__TAURI__`/ACL 拒绝 |

---

## 10. 本轮未做 / 下一步

- **未改**任何产品代码、配置、会话、Windows 文件；未重启 dsh-web；未结束鱼进程。
- 诊断中为验证设置接口临时改过 `minGapSec` 与静音，已恢复（`minGapSec=5`、未静音）；`desktop-token` 被探针写坏后已恢复为配置 `bindToken`。
- 下一步（需主人点头）：
  1. 注册一次性 `DSH-Verify` 任务，把「参数化点击」跑通（约 40 行脚本 + 一条 `schtasks /create`）。
  2. 按 P0-A 先修壳并部署；用 §5 的 red/green 表回归。
  3. B/C/D 插件修复同批发 0.6.9，再跑 S1–S4 独立验收。

> 这份文档是**诊断与计划**，不是完成声明。当前四场景的 red baseline 明确为 FAIL/PARTIAL；修复后必须由 fresh-context 验收员按 `windows-acceptance` 重跑，全 PASS 才能说「完成」。
