# 交接 · 2026-12-08 15:20 · 陪伴通话 / 陪伴设置改版（0.7.0）

> **2026-12-08 16:15 更新**：0.7.0 已打包并装进 `profile web`，服务端已热重载到新代码（见文末「安装测试记录」）。
> 代码已改完并提交（`33205f0`，基线 `055c22f`），测试与构建通过。
> 仓库：`E:\root\projects\live2d-fatfish`（本次新建的 git，只跟踪 `handoff-20261208/plugin` + 交接文档）。
> 工作副本：`handoff-20261208/plugin`（0.6.10 → **0.7.0**）。线上仍是 0.6.9（`~/.dsh/profiles/web/node_modules/dsh-live2d-fatfish`）。

## 1. 这一轮做完了什么（对应你的四条）

### ① 通话接通重做
- 新增 `src/call-fx.js`（网页 + 桌面壳共用一份 CSS / 时序）：
  `connecting` 鱼整层隐藏（1.5s）→ `glitch` 620ms **鱼本体**信号条纹乱码（横条 clip-path + 扫描线 `::after` + 红青色散 drop-shadow + 左右抖动）→ `reveal` 480ms 合拢成体，**位置不动**，停在原来的桌宠位置。
- 通话页改成**一块居中的卡片**（`CALL_CARD`），不再是整页铺满的图标 + 文案；`live` 卡片带状态点 / 计时 / **她刚说的那句**（读 `op=companion-state.lastSpeech`）/ 挂断 / 打开会话。
- **整页永远有深色底**（`StageBackdrop` 不再只在 connecting/iris 挂）→ 接通后不再露出宿主面板的白底（你说的「文字条目下面一片白」就是这里）。
- 桌面壳 `src/desktop-stage.js`：`mirrorCallDataset` 改写 `data-fatfish-call=connecting|active`，接通转场播同一份特效。

### ② 陪伴设置
- **自选模型**：`GET/POST op=companion-settings`；设置页模型分区变成两个下拉（模型 / 思考强度）+「跟随宿主配置」。走 `sessionController.modelCatalog()`（新 `sessionService.catalog()`，**不依赖会话发现**，60s 缓存），写盘 + 立刻换掉她说话的路由（`voice.setRoute`），并顺手 `selectModel` 她的会话。
- **说话间隔（硬规则）**：预设 关闭/15s/30s/1min/3min/5min，写 `companion-settings.json`（**持久化，重启不丢**）。闸门在 `policy.canSpeak`（模型调用前）+ `session-bridge.runVoice` **发布前再查一次**（模型调用和等主回复会花时间）。设置页显示「她下次最早 N 秒后开口」倒计时（读 `policy.nextSpeakAt`）。
- **热情程度可写**：安静 / 正常 / 热情。安静 = 不主动搭话（`canDeliver` 拦 `passion-quiet`，导演只留 `reply`）；热情 = 主动门槛降低（强度 3 即可）+ 提示词加一句状态。三档都受间隔约束。
- **删掉「说话宿主预算」**：`speechBudgetRows / budgetMeterPercent / budgetLine`、`panels.js` 的 `companionBudgetRows` 与预算行全部删除。
- 顺手修：`sessionService.current()` 在「会话发现关闭」时不再报 `degraded`（设置页那句「宿主会话接口超时」是误报）。

### ③ 通话 UI 只在对话框
- 删除 `CallHud`（全局 `shell.overlay` 计时胶囊）、`CompanionHover`（会话悬浮卡那一行）、`DesktopCallPanel`（桌面鱼窗口里的悬浮面板）及其 slot 注册；桌面壳自带的通话计时 HUD 也删了。
- 会话行徽标只表示「她在读这条聊天」，不再升级成通话态；从「⋯」菜单开呼后**自动打开通话对话框**。

### ④ 顺手修 / 发现的问题
- `voiceInFlight` 静默丢句现在写 `lastSilent: voice-busy`（原 P2）。
- `transcript: 'followup'` 仍未实现（只有 `append` / `off`），代码里有 warn。
- 壳托盘的「面板」开关现在**没有任何界面**（面板已删）——见 §3。
- 7 个测试文件在 Windows 上本来就红（断言 `0600` 文件权限，Windows 给 `0666`=438；`desktop-presence` 还有路径分隔符）——**不是本轮引入**，`git stash` 回基线同样红。

## 2. 验证到了哪一级

| 级别 | 结果 |
|---|---|
| 单测 | `node scripts/test-all.mjs` → **59/66**；红的 7 个全是上面那批 Windows 权限/路径断言（基线同样红）。新增 `test/call-fx.test.mjs`、`test/companion-settings.test.mjs`、`test/companion-settings-routes.test.mjs` 全绿；`companion-ui` / `companion-client` 已按新契约改写并全绿；删了 `test/desktop-call-hud.test.mjs`（HUD 已删）。 |
| 构建 | `node scripts/build-client.mjs` ✅、`node scripts/build-desktop-stage.mjs` ✅（需要 `FATFISH_REACT_DIR` 指向含 `react.production.min.js` / `react-dom.production.min.js` 的目录，本机用 `E:\root\projects\live2d-fatfish\.tools\react\vendor`）。 |
| UI 截图 | `node tools/preview/serve.mjs --out <dir>`（无头 Chrome 渲染**真实组件** + 假宿主数据）→ `E:\root\evidence\live2d-fatfish\20261208-1330-ui\`：`call-connecting / call-iris-glitch / call-live / call-ended / call-empty / settings.png`。已看 connecting + iris：卡片居中、整页深色、鱼在右下角带扫描线与色散。 |
| **真实界面** | ❌ 没做：没装插件、没在 8080 点过通话、没看设置页真实下拉、没验证桌面壳窗口。 |

已知截图瑕疵：`call-iris-glitch.png` 里卡片显示的是「通话中」而不是「已接通」——预览入口没给 `startedAt`，`callPhaseFor` 直接判成 `live`；特效本身是对的（冻结在 260ms）。真实页面走 `startedAt` 路径会显示「已接通 / 信号接入中」。

## 3. 下一步（按顺序）

1. **真机点一遍（最重要）**
   - `cd handoff-20261208/plugin && npm run build && npm pack` → `dsh plugin --profile web add <tgz>` → 重启 / 热重载 → 强刷 8080。
   - 点「陪伴通话」：确认 1.5s 后**鱼在桌宠位置**闪条纹再成体；接通后整页没有白底；卡片里有她刚说的那句。
   - 点「陪伴设置」：模型下拉能选、选完 `op=companion-settings` 返回 `effective.model` 变了；间隔选 1 分钟 → 说完一句后倒计时在走、期间她不再开口；热情三档能点。
   - 桌面壳：通话时鱼窗口不再有计时胶囊；托盘「面板」开关现在是空的（要么删掉壳里的开关，要么给它一个新面板）。
2. **把预览里那条假数据修掉**：`tools/preview/preview-entry.js` 给 `phase=iris` 造一个 `startedAt`（或让 poll 走 `ringing→active`），让截图和真实一致。
3. **壳侧清理**：`shell/src-tauri` 里 `panelOpen` / `set_panel_mode` 相关命令与托盘项已经失去界面（`desktop-stage.js` 只保留状态同步），要么删要么补面板。
4. **文档 / 版本**：`PROJECT.md`、`handoff-20261208/VERSIONS.md`、`plugin/README.md` 还没写 0.7.0；`ISSUES.md` 的 P0「0.6.10 未部署」现在变成「0.7.0 未部署」。
5. **可选项**：`transcript: 'followup'` 要么实现要么删；`pinCompanionSession` 失败仍是静默 catch。

## 4. 改动文件清单

新增：`src/call-fx.js`、`src/companion/settings.js`、`test/call-fx.test.mjs`、`test/companion-settings.test.mjs`、`test/companion-settings-routes.test.mjs`、`tools/preview/*`（自检截图，不进包）。
修改：`src/companion-ui.js`（通话页 / 设置页重写，删 HUD·悬浮卡·桌面面板·预算）、`src/client.js`、`src/panels.js`、`src/desktop-stage.js`、`src/companion/{policy,runtime,session-bridge}.js`、`src/companion/voice/{index,director,prompt}.js`、`bridge/session-service.js`、`routes.js`、`index.js`、`package.json`（0.7.0）、`test/{companion-ui,companion-client}.test.mjs`。
删除：`test/desktop-call-hud.test.mjs`。

## 5. 硬提醒（沿用上一轮）
- 别在 `E:\root\...` 直接跑 exe（`0xC0000409`）；壳装在 `E:\apps\FatFish`。
- 鱼窗 `WDA_EXCLUDEFROMCAPTURE`：整屏截图看不到鱼，用 CDP `Page.captureScreenshot`。
- `hosts.json` / `desktop-token` 含密钥，不要提交。

---

## 6. 安装测试记录（2026-12-08 15:20–16:20）

### 做了什么
1. 重新构建两个 bundle：`node scripts/build-client.mjs`、`node scripts/build-desktop-stage.mjs`（需要 `FATFISH_REACT_DIR=E:\root\projects\live2d-fatfish\.tools\react\vendor`）。
2. `npm pack` → `dsh-live2d-fatfish-0.7.0.tgz`（123 个文件，2.39 MB）。
3. 备份旧版：`C:\Users\luo\.dsh\backups\live2d-fatfish-0.6.9-20261208-152230`（整包目录 + `cordis.patch.yml.bak` + `package.json.bak`）。
4. `dsh plugin --profile web add .\dsh-live2d-fatfish-0.7.0.tgz` → 装在 `C:\Users\luo\.dsh\profiles\web\node_modules\dsh-live2d-fatfish`（0.7.0）。
5. **不用重启进程**：用 `plugin_manager` 把 `include:live2d-fatfish` 停一次再开一次，DSH 重新 import 了磁盘上的新包。

### 验证到的（有证据）
| 项 | 证据 |
|---|---|
| 服务端确实是 0.7.0 | `GET /desktop/live2d/companion/state`（Bearer bind token）返回 `policy.passion = "normal"`、`policy.nextSpeakAt = <epoch>`——这两个字段只有 0.7.0 的 `policy.snapshot()` 才有（重载前同一接口没有）。 |
| 新舞台页已上线 | `GET /desktop/live2d/stage` 返回的 HTML（1.87 MB，15:22:43）里含 `fatfish-call-fx` / `fatfish-call-glitch`。 |
| 桌面壳已加载新页 | `fatfish-shell.exe` PID 17392 于 15:58 启动（晚于重载），拿到的就是新 `<html>`。 |
| 页面能起来 | 无头 Chrome 打开 stage 页：`data-fatfish-desktop="ready"`、canvas 存在、SSE `bus=open`、Cubism Core 5.1 初始化完成、`/desktop/live2d/{info,model3,core}` 全 200。 |
| 客户端 UI | `tools/preview/serve.mjs` 用**真实组件**渲染：`E:\root\evidence\live2d-fatfish\20261208-1330-ui\`（connecting / iris 乱码 / live / ended / empty / settings）。 |

### 没验到的（重要）
- **鱼本体在无头 Chrome 里画不出来**：桌面舞台页依赖壳的 `fit_window` / `set_stage_scale` / `update_mask` 三个 Tauri IPC；普通 Chrome 里这些全部 `failed: desktop bridge unavailable`，舞台没被适配到窗口，canvas 抽出来是空白。→ **鱼的真实观感只能在 `E:\apps\FatFish` 的桌宠窗口里看**（该窗口又被 `WDA_EXCLUDEFROMCAPTURE` 排除，整屏截图抓不到）。
- **`op=companion-settings` 没有从真机 HTTP 验过**：`/api/*` 在 DSH 登录闸门后面（`curl` 打 `/` 也是 401），我没有浏览器登录态。设置页模型下拉 / 间隔倒计时的**真实点击**要你刷新页面后点一遍。
- 设置写入文件 `<stateDir>\companion-settings.json` 目前还不存在（没点过任何设置项），属于预期。

### 你现在该做的两步
1. **浏览器 F5 刷新 127.0.0.1:8080**（客户端 bundle 是 0.7.0，旧页面还跑着 0.6.9 的 UI）。
2. 点「陪伴通话」→ 看鱼是不是先藏 1.5 秒、再在桌宠位置闪条纹成体；点「陪伴设置」→ 选一个模型、把间隔调到 1 分钟、切一次热情档，然后看 `op=companion-settings` 返回值和 `companion-settings.json` 是否落盘。

回滚：`dsh plugin --profile web add C:\Users\luo\.dsh\backups\live2d-fatfish-0.6.9-20261208-152230`（目录形式需要重新 `npm pack`，或者直接 `New-Item -ItemType SymbolicLink` / 复制回 node_modules）。

---

## 7. 2026-12-08 22:10 · 0.7.1：修 `settings-unavailable`

**现象**：设置页整块「设置读不到：settings-unavailable」，三个设置项全不可用。

**根因**：`routes.js` 的 `registerModelRoute()` 自己组装 deps 时**没有透传 `settings`**：

```js
const deps = { ..., device: extra.device || null, screen: extra.screen || null }   // ← 少了 settings
```

`index.js` 明明传了 `settings: companionSettings`，但这一层把它丢了，`createModelRoute` 里
`const companionSettings = deps.settings || null` 恒为 `null` → 每个 `op=companion-settings` 都回
`{ok:false,reason:'settings-unavailable'}`。单测直接调 `createModelRoute` 并自己塞了 settings，所以没暴露。

**修复**（0.7.1）：deps 补 `settings: extra.settings || services.settings || null`；
新增回归测试 `test/companion-settings-routes.test.mjs` 最后一条，走**真实入口** `registerModelRoute` 断言
`built.deps.settings` 存在且 GET 200、不传时 503。

**已部署**：`npm pack` → `dsh plugin --profile web add dsh-live2d-fatfish-0.7.1.tgz` → `plugin_manager`
停/启 `include:live2d-fatfish`（热重载，无需重启 DSH）。客户端 bundle 无变化，**刷新页面即可**。

> 踩坑：改 `package.json` 用了 PowerShell `Set-Content -Encoding utf8` 会写 BOM，`dsh plugin add` 会报
> `Unexpected token '﻿'` 并回滚。改 JSON 一律用 node 读写。

## 8. 桌宠 exe / 连接地址 / 浏览器扩展（2026-12-08 22:15）

- **exe**：`E:\apps\FatFish\fatfish-shell.exe`，双击即开（托盘图标出现；托盘菜单：显示/隐藏、切换 host、
  三档帧率、锁定穿透、全屏缩成小窗、开机自启）。该目录**没有** `fatfish-start.cmd`；计划任务里已有
  `FatFishRun`（开机/手动启动用）。
- **重要**：DSH 现在跑在 `127.0.0.1:3082`（对外 `https://node.tail4c9a02.ts.net:8446/`），**不再是 8080**。
  壳的 `%APPDATA%\fatfish-shell\hosts.json` 里 `main` / `alt` 原来都指向 8080（已死），已备份并改成
  `http://127.0.0.1:3082`；重启壳后 `/desktop/live2d/status` 返回 `connected:true, clients:1`。
- 壳的行为：前台有全屏应用时会把鱼藏起来（`fullscreen` 守卫），Chrome 全屏时看不到鱼是预期；托盘「显示窗口」可拉回。
- **浏览器扩展**：`handoff-20261208/outer/ext`（manifest v3「大肥鱼陪看桥」0.1.3）。**本机 Chrome 里没有装**
  （`Default/Preferences`、`Secure Preferences` 都没有 fatfish 记录）。装法：`chrome://extensions` → 开发者模式 →
  「加载已解压的扩展程序」→ 选这个目录；然后点扩展图标，endpoint 填 `http://127.0.0.1:3082`，
  token 到「陪伴设置 → 扩展 token：复制」拿。manifest 的固定 host_permissions 只有 8080/3080，
  3082 会走 `optional_host_permissions` 的运行时授权（会弹一次）。
