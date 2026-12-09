# 真实界面验收环境（tools/verify）· 2026-12-09 清理基线

> 目的：给「大肥鱼 Live2D 插件」一套**可一条命令复现**的真界面验收：真 plugin 源码 → 真 tgz →
> 真 DSH Web（独立 profile、独立端口）→ 真 Chrome 点击 → 真截图 + DOM/console 证据。
> 全程**不碰**用户正在用的 DSH（127.0.0.1:3082 / tailnet:8446），**不改**插件生产源码，**不 commit**。

本轮结果：**PASS**。证据目录
`E:\root\evidence\live2d-fatfish\20261209-1351-cleanup-baseline\`（4 张 PNG + cdp-steps.json/md + console.json）。

---

## 1. 一键命令

```powershell
# 全流程：构建 tgz → 装进 ffverify → 起 3099 → Chrome 点击截图 → 保留服务
node tools/verify/run-all.mjs

# 跑完顺手关掉 3099 和测试 Chrome
node tools/verify/run-all.mjs --stop-after

# 复用最近一次 tgz（不重新构建）
node tools/verify/run-all.mjs --skip-build

# 额外走一遍「绑已有会话 → 自动开呼 → 接通 → 挂断」（会读真实会话，只写本 profile 状态）
node tools/verify/run-all.mjs --bind-session
```

分步（每步都能单独跑、幂等）：

```powershell
cd tools/verify
node build-plugin.mjs        # ① build-content/client/desktop-stage + npm pack（跳过缺源的 build-vts）
node install-profile.mjs     # ② tgz → %USERPROFILE%\.dsh\profiles\ffverify + 生成 cordis.patch.yml
node start-web.mjs           # ③ 127.0.0.1:3099 起 dsh web，token URL 记到 .runtime/server-3099.json
node verify.mjs              # ④ Chrome(headless, CDP 9411) 打开并点击，截图 + cdp-steps.json/md
node stop.mjs                # ⑤ 只关自己起的进程（核对命令行）
```
```

> 端口冲突时可覆盖：`$env:FF_PORT=3199`（脚本会拒绝 3082/8446/3080/8080 这些用户端口）。

---

## 2. 环境与产物

| 项 | 值 |
|---|---|
| 工作树 | `E:\root\projects\live2d-fatfish\.agents\worktrees\dsh-0f6a57f6-e467` |
| 插件源码 | `handoff-20261208\plugin`（行尾 LF，`core.autocrlf=false`） |
| 构建产物 | `plugin/lib/client.js`、`lib/desktop-stage.{js,html}`（gitignored，可随时重建） |
| tgz | `tools/verify/.artifacts/pack-<ts>/dsh-live2d-fatfish-0.7.3.tgz`（2,401,560 B，sha256 `e7f667cf…93d1`） |
| profile | `%USERPROFILE%\.dsh\profiles\ffverify`（bundles：`dsh-base` + `dsh-web-app` + `dsh-live2d-fatfish`） |
| 独立端口 | `127.0.0.1:3099`（web 启动日志里带 token） |
| state / memory | `tools/verify/.runtime\{state,memory}`（不写用户 web profile） |
| 模型资产 | `C:\dsh\workspace\lab\public\model`（大肥鱼.model3.json + moc3 + textures） |
| Cubism core | `C:\dsh\workspace\lab\public\core\live2dcubismcore.min.js` |
| Chrome | `C:\Program Files\Google\Chrome\Application\chrome.exe`，独立 `--user-data-dir=.runtime\chrome-profile`、`--remote-debugging-port=9411`、`--headless=new` |
| 证据 | `E:\root\evidence\live2d-fatfish\<YYYYMMDD>-<HHMM>-cleanup-baseline\` |

**为什么不用 `dsh plugin add`**：那一步要 pnpm 联网解析依赖。`install-profile.mjs` 复用已有
minimal profile（默认 `fftest`）的 hoisted `node_modules`（提供 `zod`），只把
`dsh-live2d-fatfish` 目录换成刚打的 tgz —— 与 `pnpm add file:<tgz>` 的落盘结果等价，且离线可跑。
旧目录改名为 `dsh-live2d-fatfish.pre-<ts>` 留档（不做递归删除）。

---

## 3. 点击路径与选择器（本机实测可用）

| 步骤 | 选择器 | 断言 |
|---|---|---|
| 打开 | 启动日志里的 `http://127.0.0.1:3099/?token=…` | 页面 title = `DeepSeek Harness` |
| 舞台出现 | `[data-testid=live2d-fatfish-stage]` | `data-status="ready"`、`data-motion-v3="true"`、内层 `canvas` 480×720 |
| 模型资产 | `GET /api/live2d-fatfish?op=info` | `model3` + `core` 都为真 |
| 陪伴通话入口 | `button[aria-label="陪伴通话"]`（侧栏 `sidebar.panellist`） | 出现 `[data-testid=live2d-call-page]` |
| 通话页状态 | `[data-fatfish-call-phase]` / `[data-fatfish-call-state]` | 未绑会话时 `phase=empty` + `[data-testid=live2d-call-empty]` |
| 陪伴设置入口 | `button[aria-label="陪伴设置"]` | 出现 `[data-testid=live2d-call-settings]` + `[data-section]` ≥ 7 段 |
| 改说话间隔 | `[data-testid=live2d-speech-gap-30]` | `GET ?op=companion-settings` 回读 `settings.minGapSec=30`、`effective.minGapSec=30` |
| 舞台调试面 | `window.__FATFISH_DEBUG__.renderer()` | `motionV3=true`，可读参数快照 |

点击全部走 CDP `Input.dispatchMouseEvent`（mouseMoved/Pressed/Released 三连，真鼠标），
不是 `element.click()`；每步前后各存一份 DOM 快照（`cdp-steps.json` 的 `before/after`）。

### 本轮证据（PASS）

- `01-stage-ready.png`：DSH 首页 + 大肥鱼全身渲染（canvas 480×720），侧栏有「陪伴通话 / 陪伴设置」。
- `02-call-page.png`：点开通话页 —— 整页深色通话surface，空态卡片「还没有可读的聊天」。
- `05-settings.png`：设置页 7 段（会话/模型/说话/屏幕/配对/token/最近通话）。
- `06-settings-applied.png`：点「30 秒」后 `data-active=true`，服务端回读 `minGapSec=30`。
- 机械校验：stageReady / stageCanvas / modelRoute / callPage / settingsPage / settingsSections /
  settingsApplied / consoleClean 全 true；`consoleBenign=5`（见 §5）。

---

## 4. 启动 / 停止的边界

- `start-web.mjs` 用 **PowerShell `Start-Process`** 起进程（node 的 `spawn detached` 在本机
  会被上层工具的进程树回收连带杀掉），stdout/stderr 落 `.runtime/dsh-3099.{out,err}.log`，
  启动成功的权威信号是日志里那行 `dsh web: http://…?token=…`（端口探测在 Windows 上会被
  TIME_WAIT / bind 竞争误判）。
- `stop.mjs` 只杀**命令行同时含 `--profile ffverify` 和 `--port 3099` 的 `bin.js`** 进程；
  记录里的 PID 已死时会按命令行兜底扫描。端口在白名单外才动手。
- 用户服务 3082（本机）/ 8446（tailnet）**全程只读**：本轮只 list 过端口，没有任何 stop/restart。

---

## 5. 已知失败模式（照这条排查）

| 现象 | 原因 | 处理 |
|---|---|---|
| `HTTP 401` / 页面白屏要求 token | DSH Web 需要 `?token=<32B base64url>` | 从 `.runtime/dsh-3099.out.log` 的 `dsh web: http://…?token=…` 取；`start-web.mjs` 已自动解析写 `server-3099.json` |
| `listen EADDRINUSE: 127.0.0.1:3099` | 上一轮 server 没退干净 / TIME_WAIT | `node stop.mjs`（会兜底扫描）后重跑；或 `--restart` |
| `cannot resolve profile bundle "dsh-live2d-fatfish"` | profile 的 `node_modules/dsh-live2d-fatfish` 缺失（上一次安装被中断） | 重跑 `node install-profile.mjs` |
| 静态资源 404、首页 `/app` 404 | 少了 `@deepseek-ai/dsh-web-app` bundle | 检查 profile `package.json` 的 `dsh.profile.bundles` |
| `404 /desktop/live2d/status`（console） | 本 profile 故意 `desktop.enabled=false`，桌面路由不注册；Web 舞台不用它们 | **无害**，`verify.mjs` 已归类 benign（本轮 5 条） |
| `_autoInteract is deprecated` warning | untitled-pixi-live2d-engine v1.4 的弃用提示 | 无害，只记录不判失败 |
| 舞台 `data-status=error` | `op=model3`/`op=core` 不可用；看 `.runtime/state` 日志与 `op=info` | 核对 `modelDir`/`corePath`；`op=info` 返回 503 即路径没配 |
| 无头下鱼不渲染（白/黑画布） | 无 GPU 时 WebGL 被禁 | 已带 `--enable-unsafe-swiftshader --ignore-gpu-blocklist`；仍不行改 `--headful` 跑一次 |
| `node build-plugin.mjs` 在 npm 处 ENOENT/EINVAL | Windows 上 npm 是 `.cmd`，Node 22 需 shell | 已在脚本里用 `shell:true`（不要改回去） |

---

## 6. 本轮限制（**没有**覆盖的东西）

1. **通话页是空态**：ffverify 故意 `companion.session.enabled=false`，profile 没绑定任何会话，
   所以点开只有 `phase=empty` 的空态卡（`还没有可读的聊天`），**没有**「拨号 → 接通 → 挂断」全流程截图。
   要整条通话：`node run-all.mjs --bind-session`（读一条真实会话并绑到本 profile 状态里，
   再自动开呼 / 挂断，产出 `03-call-live.png`、`04-call-ended.png`）。本轮按时间盒**未跑**。
2. **桌面壳（Tauri）不在本 harness 内**：这里只验 Web 舞台。壳的验收是 `cargo check` + 壳页面
   （`/desktop/live2d/stage`）+ 桌面窗口截图，属于另一条线。
3. **build-vts 跳过**：缺作者 `.vtube.json` 源，`src/motion/v3/vts-data.js` 用已提交的生成物；
   脚本对缺源只记录 skip，不失败。
4. **Chrome profile 体积**：`verify.mjs` 现在把 `--user-data-dir` 放 `.runtime\chrome-profile`
   （gitignored）。本轮早期版本曾写进证据目录，`20261209-1351-cleanup-baseline\.chrome-profile`（41.9 MB）
   是那次残留 —— 受沙箱删除限制未能自动清理，**可手工删除**，不影响证据。
5. profile 里会累积 `node_modules\dsh-live2d-fatfish.pre-*` 旧版本目录（改名留档，不删）。

---

## 7. 环境变量（换机器只改这些）

| 变量 | 默认 |
|---|---|
| `FF_PORT` / `FF_CDP_PORT` | 3099 / 9411 |
| `FF_PROFILE` | ffverify |
| `FF_CLONE_PROFILE` | fftest（提供 zod 的 donor profile） |
| `FF_MODEL_DIR` / `FF_CORE_PATH` | `C:\dsh\workspace\lab\public\model` / `…\core\live2dcubismcore.min.js` |
| `FF_CHROME` | `C:\Program Files\Google\Chrome\Application\chrome.exe` |
| `FF_EVIDENCE_ROOT` / `FF_TOPIC` | `E:\root\evidence\live2d-fatfish` / cleanup-baseline |
| `FF_PLUGIN_DIR` / `FF_ARTIFACTS_DIR` / `FF_RUNTIME_DIR` | 工作树内默认值 |
| `FATFISH_REACT_DIR` | `E:\root\projects\live2d-fatfish\.tools\react\vendor`（desktop-stage 构建用） |

---

## 8. 复现校验（本轮实跑）

```
node build-plugin.mjs   → exit 0；build-vts skipped；client.js 4,214,974 chars；tgz 2,401,560 B / 123 entries；missing=[] forbidden=[]
node install-profile.mjs→ exit 0；installed 0.7.3 → %USERPROFILE%\.dsh\profiles\ffverify
node start-web.mjs      → exit 0；http://127.0.0.1:3099/?token=…（pid 记录在 .runtime/server-3099.json）
node verify.mjs         → exit 0；verdict PASS；4 张 PNG；cdp-steps.json/md + console.json
```
