# 独立验收报告 · 2026-12-09 大肥鱼清理线

> 验收人：accept-final（fresh context，独立验收子智能体；只判结果、不改代码）
> 验收时间：2026-12-09 19:00–19:10（Asia/Shanghai）
> 工作树：E:\root\projects\live2d-fatfish\.agents\worktrees\dsh-0f6a57f6-e467
> 分支：dsh-0f6a57f6-e467；任务书基线 ee9164e；实测 HEAD 3221e14（任务书写的 b197441 之后又多一个仅文档提交 3221e14 docs(delivery)）
> 备份 tag：backup/pre-cleanup-20261209 = 16aa4ee
> 方法：逐条自己跑命令、读源码、看原始证据；未改任何源码/测试/脚本，只新增本报告；未 commit。
> 验收期间未触碰用户 DSH :3082（pid 12840）与 :8446（pid 9052）；UI 验收只用独立 profile ffverify + :3099。

## 0. 结论

| 维度 | 判定 |
|---|---|
| 测试 / 构建 / 壳编译 / wiring | **PASS** |
| 死代码清理（不误删活功能） | **PASS** |
| 模块化拆分（4 个巨型文件 + op 集合） | **PASS** |
| 换机适配（H1–H30 / 硬编码 / 真界面） | **PASS（6 条必坏全修）**；H19 未处理且未披露 → **F-2** |
| 真实界面截图 + 点击 | **PASS（Web）**；通话 live 与 Tauri 壳运行时 **未验** |
| 可追溯（分支/提交/备份/壳 patch） | **PASS 结构**；壳 patch 含真实 token → **F-1** |
| **总体** | **核心验收 PASS；交付包暂不放行：F-1 必须先修，F-2 需修复或如实披露。** |

两个 FAIL：

1. **F-1（交付材料安全，必须修）**：docs/2026-12-09-shell-changes.patch:1411 是一条“删除行”，但逐字保留作者主机真实 token；任务书要求 shell patch 无密钥。
2. **F-2（“全量 H1–H30”口径不实，低严重度）**：重审核判定 CONFIRMED 的 H19 未实现，也未进 delivery 的“未做”清单；默认安装不触发。

未验（不折算 PASS）：Tauri 壳运行时（E:\apps\FatFish\fatfish-shell.exe 仍是 2026-12-07 23:00 旧 exe）；双屏/负坐标/无显示器真机；通话 live/挂断 UI（harness 未绑会话，按设计 skip）。

## 1. 测试与构建

### 1.1 插件测试 68/68 —— PASS

命令（我独立跑，退出码 0）：

    cd handoff-20261208/plugin
    node scripts/test-all.mjs

结果：**68/68 test files passed in 15797 ms**。test/ 下 .test.mjs 实数 68。test-all.mjs 逐文件 spawn、任一失败即非 0。

### 1.2 npm run check —— PASS

    PASS reachability: 184 production files reachable from 8 entries, 0 unresolved imports
    scanned 269 production files (plugin 187, shell 76, ext 6)
    PASS .gitattributes: LF + binary asset rules present
    PASS hardcodes: 0 hits for 7 author-machine patterns
    op-inventory: 4/4

### 1.3 npm run build —— PASS（含既有降级）

    build-vts: source missing → keeping committed plugin/src/motion/v3/vts-data.js
    build-content: unchanged (513 entries, 9 files)
    built lib/desktop-stage.js (1696 KiB)
    built lib/desktop-stage.html (1838 KiB, self-contained)
    exit 0

| 产物 | 字节 | sha256 |
|---|---:|---|
| lib/client.js | 4,268,013 | 26880af54f1975447f22d8ed4d5d5d07abe4ebe78b72b54a027a5a0b9d3b15c2 |
| lib/desktop-stage.js | 1,736,196 | — |
| lib/desktop-stage.html | 1,882,605 | — |

build-vts 因仓库无 *.vtube.json 源而跳过、保留已提交生成物：已披露的既有降级，非本轮引入。

### 1.4 node tools/check-companion-wiring.mjs —— PASS

    13/13 checks passed

覆盖 29 条 Tauri 命令 × 2 capability、ScreenPanel 不得回归、无 TODO 占位、lib/client.js 比 bundled src 新等。

## 2. 壳（Tauri）

### 2.1 cargo check --all-targets —— PASS

    Finished dev profile ... in 0.25s   (exit 0; 9 warnings, 0 error)

9 条 warning 为既有 dead_code/未用变量（presence.rs discover、STATUS_PATH 等），与 current-state 记载一致。

### 2.2 cargo test —— PASS

    running 47 tests
    test result: ok. 47 passed; 0 failed

### 2.3 壳运行时 —— 未验

E:\apps\FatFish\fatfish-shell.exe：5,208,064 B，LastWriteTime 2026/12/7 23:00:13 → 非本轮构建，未替换/未部署。29 条命令只有编译期/单测/静态接线证据，无真实壳窗口点验。

## 3. 死代码清理（不误删活功能）—— PASS

### 3.1 可达性与删除面

check-reachability：**8 入口、184 个生产文件全部可达、0 个无法解析 import**；脚本扫全部生产 .js（除 lib/vendor/tools/scripts/test/content/docs），不可达即 exit 1。

实际删除（12 个生产文件 + 3 个测试文件）：

    plugin/client.js
    plugin/companion/{director,emotion}.js
    plugin/screen/{capture,index,ocr-client,pipeline,spoiler,srt}.js
    plugin/shared/model-params.js
    plugin/src/screen-runtime.js
    plugin/test/{companion,screen,screen-runtime}.test.mjs

### 3.2 逐项确认删的是死代码（基线 16aa4ee grep 引用者）

| 被删对象 | 基线引用者 | 判定 |
|---|---|---|
| companion/{director,emotion}.js | 只有 src/screen-runtime.js:20-22、test/companion.test.mjs、pack-bundle REQUIRED | 死岛 |
| screen/{capture,pipeline,srt,spoiler,ocr-client,index}.js | 只有 screen-runtime.js、test/screen.test.mjs、pack 列表 | 死岛 |
| src/screen-runtime.js | 生产入口无 import；只有 test、pack 列表、panels.js 注释、wiring“必须已删”断言 | 死岛根 |
| shared/model-params.js | 只有 test/motion-v3.test.mjs:39 | 测试专用死文件 |
| 根 plugin/client.js | 无生产 import；package.json 的 ./client 指向 lib/client.js | 死文件 |
| ScreenPanel | 基线只在 panels.js 自身 + default 聚合对象；无活 import | 死构造 |
| onAlphaMask 死分支 / 死形参 | mask-readback 测试仍绿、行为未变 | 死构造 |

### 3.3 活功能仍在且被引用

| 功能 | 文件 | 引用证据 |
|---|---|---|
| OCR | screen/ocr.js（12,290 B） | index.js:24、src/host/ops/screen.js:7、test/screen-ocr.test.mjs、pack 清单 |
| 语音 | voice/service.js（19,796 B） | index.js:23、test/voice.test.mjs、test/host-services.test.mjs、pack 清单 |
| 陪伴通话 | src/companion/ui/pages/call.js 等 | slots.js:76-81 注册 live2d-call；client.js:268 调 registerCompanionSlots |
| 陪伴设置 | src/companion/ui/pages/settings*.js | slots.js:83-88 注册 live2d-call-settings；截图中设置页可见 |
| 桌面壳 | handoff-20261208/shell/src-tauri | 存在；cargo check/test 通过；29 命令 wiring 一致 |
| 扩展 | handoff-20261208/outer/ext（manifest + 6 源文件） | extension-video 等测试通过；wiring 检查 host_permissions |

HEAD 生产代码已 grep 不到 screen-runtime / companion/director / model-params / screen/pipeline 等残留（0 条）。未发现把活功能当死代码删。

## 4. 模块化 —— PASS

### 4.1 门面行数（自测）

| 文件 | 行数 | 要求 | 判定 |
|---|---:|---|---|
| routes.js | 26 | ≤80 | PASS |
| src/companion-ui.js | 29 | ≤60 | PASS |
| src/desktop-stage.js | 279 | ≤300 | PASS |
| src/client.js | 281 | ≤350 | PASS |

测量：(Get-Content <file>).Count；与交付文 278/281 等 ±1 来自结尾换行口径，均满足阈值。

门面均为 export { … } from './…'，调用方 import 未改；test/p6-contract 仍断言 renderer.EMOTION_ATOMS === contract.EMOTION_ATOMS 等对象同一性。

### 4.2 op / 路由集合 —— PASS

node test/op-inventory.test.mjs：**4/4 通过**

    Web surface keeps 18 POST / 21 GET / 35 distinct ops
    every Web op is wired to a named handler
    desktop surface keeps 30 routes (29 exact + 1 prefix), one per DESKTOP_PATHS key
    desktop route order stays match-safe and groups do not interleave

测试从 POST_OPS/GET_OPS 表与 routes 数组现场解析，不是第二份手写黄金文件。

### 4.3 观察：计划“新模块 ≤400 行”有小偏差（不判 FAIL）

| 文件 | 行数 |
|---|---:|
| src/stage-app/use-stage-live.js | 470 |
| src/stage-app/use-stage-cue.js | 443 |
| 其余新文件 | ≤341 |

W7 报告自述拆分时 502 行，属“保持 hook 调用顺序、硬拆会改行为”的有意例外；用户可见验收标准（4 个门面阈值）全部满足。建议交付说明补一句例外。

## 5. 换机 / 换屏 / 换平台适配 —— PASS（H19 见 F-2）

### 5.1 硬编码 —— PASS

check-hardcodes：扫描 269 个生产文件（plugin 187 / shell 76 / ext 6）；7 类作者痕迹（D:/deng、gpu-win、tail4c9a02、100.86.115.47、/home/luo、/Users/luo、C:\dsh\workspace）**0 命中**；.gitattributes 规则齐全。

该守卫按设计不扫 docs/tests：证明的是“生产运行时无作者痕迹”，不是“仓库文本完全没有旧地址”。

### 5.2 关键常量（读源码确认）

| 项 | 证据 |
|---|---|
| 尺寸单源 | shared/protocol.js:45-46 STAGE_BASE_WIDTH/HEIGHT=640/800；Rust core/src/state.rs:25-26 镜像 + 189-196 单测；tauri.conf.json 640×800 |
| MIN_VISIBLE / DPR / MASK | protocol.js:57/69/27；renderer/桌面 mask/stage 均 import；网页读 screen.availLeft/Top/Width/Height（stage.js:138-157） |
| H30 模型名 | shared/model-file.js:21/24 ASCII 主名 + 中文 legacy；host model-assets.js:85-100 真探测；desktop-routes.test.mjs:367/377-379/391-426 覆盖两套磁盘名 |
| H28 SVG | src/companion/ui/icons.js:80-123 WHALE_ICON + data-fatfish-whale；companion-ui.test.mjs:202-225 断言无 emoji |
| H21 presence | bridge/presence.js:74-100 非 Windows 统一 XDG；desktop-presence.test.mjs:142-174 覆盖 win32/linux/darwin/XDG |
| H11–H14 语音 | voice/service.js:140-144 默认 os.tmpdir()/fatfish-voice、sapiHost=null；:213-217 未配置不发 ssh；语言/SSML 见 :103-110；voice.test.mjs:633-687 |
| H15 OCR | screen/ocr.js 无 DEFAULT_ROOTS/作者路径；只 import('tesseract.js')；optionalDependencies；screen-ocr.test.mjs 覆盖缺依赖降级 |
| H16 扩展 | outer/ext/lib.js:274-282 显式 endpoint → 上次成功 origin → 默认清单 |
| H17/H18 | shell capabilities/remote.json 无个人 tailnet URL；hosts.example activeHost=selfcheck、192.168.1.10:3080、<token> |
| H22/H23 | capture.rs:45-54 非 Windows unsupported + 录屏提示；main.rs:3562-3574 Session 0 文案按平台 |
| H24 | stage.rs:59、hosts.rs:539/585、presence.rs:151 走 paths::config_dir/local_state_dir（Windows APPDATA/LOCALAPPDATA，其他 XDG） |
| H27 字体 | shared/typography.js:20 单源 FONT_STACK；bubble/panels/voice-panel/desktop-settings/offline/companion tokens 6 处引用 |
| 会话 cwd | src/companion/session-bridge.js:103-112 默认 os.homedir()；companion-session.test.mjs:769-773 锁行为 |

### 5.3 六条“换机必坏”

重审核把原文“6 条必坏”更正为“默认安装 0 条必坏、换机/零配置 6 条”。H11/H12/H13/H14/H15/H16/H21 我逐条核实现与测试，全部有代码 + 测试证据，未发现“报告说修了、代码没修”。H1–H10/H22–H30 也能在 HEAD 定位到实现；H7/H8 只有注入单测，真机未验（已披露）。

### 5.4 H19 —— 未实现、未披露（F-2）

src/host/desktop-settings.js:58-60 仍是：

    const profile = ...process.env.DSH_PROFILE... || 'web'
    const stateDir = desktopString(desktopValue.stateDir)
      || path.join(os.homedir(), '.dsh', 'state', 'live2d-fatfish', profile)

不读 DSH_HOME / DSH_STATE_DIR（全仓生产代码 grep 仅见 DSH_PROFILE）。W5b 报告把 H19 列进“依据”但正文无 H19 小节；delivery 的“未做”清单也没有它。

## 6. 真实界面 —— PASS（Web）；壳运行时未验

### 6.1 用户可见证据 20261209-1839-cleanup-baseline

我逐张打开 PNG 目视确认：真实 DSH Web 页面（侧栏、Live2D 模型、通话空态、设置页），非 mock、非纯 DOM 图。

| 文件 | 尺寸 | 字节 | sha256 |
|---|---:|---:|---|
| 01-stage-ready.png | 1600×1000 | 222,211 | e5ff9524f0fb22ac5415d5db9c64c6fd7d235b14f2cd367c3b353da9dc428de2 |
| 02-call-page.png | 1600×1000 | 389,869 | db583a3392c5ad11bd564db1550b7db137c71c12a250e586d874179aded8b5fd |
| 05-settings.png | 1600×1000 | 274,703 | 84e2cfdb6c4bab39038b588d84fc29702299fe693ce8b16b77aed9f597a80cdd |
| 06-settings-applied.png | 1600×1000 | 271,708 | 70066e3b69317091bf16d45d8ef8fa36bfa217f9cff84292d7ae458076d30f78 |

cdp-steps.md：stageReady / stageCanvas / modelRoute / callPage / settingsPage / settingsSections / settingsApplied / consoleClean **全 true**，consoleBenign=4，failedChecks=[]。

点击是真 CDP 鼠标三连（tools/verify/lib/cdp.mjs:146-159 Input.dispatchMouseEvent mouseMoved/Pressed/Released + Page.captureScreenshot），不是 element.click()。设置回读：点 live2d-speech-gap-30 后 GET op=companion-settings 回读 minGapSec=30；默认 minGapSec=0（policy.js:96），是真实状态变化；06 图有“说话间隔已设为 30 秒”提示。

console.json 4 条 problem：3 条 /desktop/live2d/status 404（Web 模式预期）+ 1 条 Live2D autoInteract 弃用 warning；fatal: []。verify.mjs:252-257 只把 /desktop/live2d/* 的 404 归 benign，其他 pageerror/console.error 仍会红，分类合理。

### 6.2 我独立重跑 —— PASS

    node tools/verify/run-all.mjs --restart --stop-after

独立 profile ffverify + 3099 + Chrome headless CDP 9411；verdict=PASS，8 checks 全 true，failedChecks=[]，consoleBenign=6；新证据：E:\root\evidence\live2d-fatfish\20261209-1859-cleanup-baseline\（4 PNG + cdp-steps.json/md + console.json）。结束自动 stop 3099（pid 41180），未碰 3082/8446。

限制：未传 --bind-session，call-live/hangup skip，通话只验到“页面能打开 + 空态”；通话进行/挂断 UI 未验。

### 6.3 桌面舞台冒烟 20261209-1827-desktop-stage-smoke

desktop-stage-ready.png：1600×1000，257,855 B，sha256 2a8c839dbd4ffdba1f4dc2ae220e8b7454c259bb5ae831f3af42fb694ff56dec。

目视：模型已渲染 + 叠加“桌面桥不可用（window.__TAURI__ 缺失）”错误层——这是 Chrome 打开真实 /desktop/live2d/stage、无 Tauri IPC 时的预期画面，证明页面/模型/路由可用，不证明真实 Tauri 壳可用。该目录只有 1 张 PNG，无同目录 status=ready 日志；我另跑 node test/smoke-desktop-stage.mjs --check，路由自检 11 项全过（stage/app.js 200、core/model3 匿名 401、auth 后 200、info protocol=1、stream hello、status 连接/清空、interaction 广播）。

## 7. 可追溯 / 备份 / 壳 patch

### 7.1 git 与备份 —— PASS

- 分支 dsh-0f6a57f6-e467；git log --oneline ee9164e..HEAD 共 **17 个提交**（16 个清理/报告提交 + 3221e14 docs(delivery)，后者仅新增 delivery.md 62 行）。
- 备份 tag backup/pre-cleanup-20261209 → 16aa4eef67bcdf3498a39da3b4edb19007218c2e（16aa4ee）。tag 比任务书基线 ee9164e 早一个 docs 提交；分支第一个清理提交 93d4b95 的父提交才是 ee9164e。代码内容相同（ee9164e 只改 voice-tone-diagnosis.md）。
- 备份文件存在：E:\root\backups\live2d-fatfish\20261209-precleanup\：source-16aa4ee.zip 1,219,044 B（274 entries）、shell-src.tar.gz 244,734 B（103 entries）、main-uncommitted-wip.patch 105,470 B。
- 用户服务未动：验收前后 :3082=pid 12840、:8446=pid 9052 不变；git status 干净。

17 个提交（新→旧）：3221e14、b197441、bfe4233、47971e9、3b8f16c、75b9dfa、ff2444f、94732f1、d61df56、01db6a9、eaa33c3、c7d6707、211d1f5、9186f33、9cbed1a、42f4258、93d4b95。

### 7.2 壳嵌套 git 与 patch —— 结构 PASS，密钥 FAIL

- handoff-20261208/shell 是独立嵌套 git（分支 baseline），相对 baseline 0897aa3 有 **3 个提交**：f22e6e1（W5a）、25f7bd9（W5b）、be56691（W9）；HEAD=be56691，与 docs/2026-12-09-shell-commits.txt 一致。
- docs/2026-12-09-shell-changes.patch：35 个文件、72,868 字符、1,629 行；diff 清单无 target/、无二进制，符合“只带源码/脚本/配置”。
- 但 patch 含真实 token（F-1）。

## 8. FAIL 明细

### 8.1 F-1：shell patch 含真实 bearer token（必须修）

- 位置：docs/2026-12-09-shell-changes.patch:1411（对应 tools/chat-e2e.ps1 的一条被删除行）。
- 形态：-$n3 = 'http://100.86.115.47:3098/?token=<43 位真实令牌>'（令牌形如 AWIhUmOra…G5DM，此处不重复完整值；完整值在该 patch 行）。同文件还出现作者 tailnet IP 与 test-desktop-token 占位；真实 token 是密钥。
- 复现：

    git grep -n -E 'token=[A-Za-z0-9_-]{20,}' HEAD
    # HEAD:docs/2026-12-09-shell-changes.patch:1411

- 期望：交付 patch 不含任何真实 token（任务书：shell patch 无密钥/target）。
- 实际：patch 逐字保留真实 token。当前生产源码 chat-e2e.ps1 已参数化、remote.json 已删个人 URL，但交付材料本身泄露；该 token 也在 pre-cleanup 历史（16aa4ee:.../tools/chat-e2e.ps1）中存在，若曾是真 token 应轮换。
- 建议：重生成 patch 时把该行 token 打码（token=<redacted>），或从交付包移除这份 patch；同时轮换 token。

### 8.2 F-2：H19 未实现且未披露（低严重度）

- 重审核 H19（docs/2026-12-09-reaudit-device.md:70）CONFIRMED：桌面状态目录应先读 DSH_STATE_DIR/DSH_HOME，再退回 ~/.dsh。
- 现状：src/host/desktop-settings.js:58-60 仍是 desktop.stateDir || os.homedir()/.dsh/state/live2d-fatfish/<profile>；全仓生产代码无 DSH_HOME/DSH_STATE_DIR。
- 复现（临时脚本放 %TEMP%，不改工作树）：

    $env:DSH_HOME='E:\tmp\dsh-home-test'; $env:DSH_STATE_DIR='E:\tmp\dsh-state-test'
    node <temp>/accept_h19.mjs
    # 实测 stateDir_default = C:\Users\luo\.dsh\state\live2d-fatfish\web

- 期望：设置 DSH_HOME/DSH_STATE_DIR 后 stateDir 跟着变（或在 delivery“未做”里明说）。实际恒为 C:\Users\luo\.dsh\...。
- 影响：默认机器不触发；仅自定义 DSH_HOME/profile 的换机/容器场景可能让 token/presence 落错位置。严重度低，但“H1-H30 逐条处理”与事实不符。
- 建议：补 DSH_HOME/DSH_STATE_DIR 解析，或在 delivery §4 明列 H19 未做、需显式配 desktop.stateDir。

## 9. 五个“特别挑刺”的结论

### ① 有没有为测试通过放宽断言/删断言？—— 没有发现放水

- test/ 无新增 .only、无新增 skip、无 assert.ok(true)。现存 2 个 skip：port-data 的“模型源不在 checkout”（基线已有）、speech.test.mjs 的 skipPlayer.skip()（fake player 方法，不是测试 skip）。
- 断言总量：git grep -c assert 汇总 HEAD 6,246 行 vs 基线 6,264 行，只少 18；被删 3 个测试（companion 109 断言、screen 174、screen-runtime 8）对应被删死代码；活 OCR 覆盖迁到 screen-ocr.test.mjs（39 断言）。
- 修改过的活测试主要是：拆分后把“单文件源码片段”改成 readSourceTree([...]) 目录树（desktop-compact/fps-tier/companion-ui 等），以及 H1/H28/H30 期望更新（900→800、emoji→SVG、中文名→ASCII 主名+回退）。逐段 diff 未发现“删核心断言而不替代”；desktop-compact 把固定 220×300 的 8 条断言换成 3 个屏的派生尺寸 + 顺序断言，覆盖更强。

### ② 有没有把活功能当死代码删？—— 没有发现

删除面全部在基线只被“死岛/测试/pack 清单”引用（§3.2）；screen/ocr.js、voice/service.js、通话/设置页、壳、扩展均在且被生产入口引用。OCR 的 tesseract.js 改为 optionalDependency、缺依赖降级 ocr-unavailable，是 H15 正确修法，不是删功能。

### ③ 有没有声称全量但遗漏必坏项？—— “全量”口径不成立；必坏项本身未漏

六条换机必坏 H11/H12/H13/H14/H15/H16/H21 逐条有实现+测试，没有遗漏。但 delivery 的“H1-H30 逐条处理”不准确：H19 未实现且未披露（F-2）；H29 的 vision 提示词语言仍中文（已披露）；H7/H8 只有单测、无真机（已披露）。

### ④ 截图是否真实页面？—— 是

4 张 PNG 均为 1600×1000 真实 DSH UI，含侧栏、Live2D 模型、通话空态、设置页与“说话间隔已设为 30 秒”toast；DOM 状态与点击序列来自 CDP；我重跑生成的新截图尺寸/哈希不同，说明新渲染不是复制旧图。限制：通话 live 状态无截图（harness 未绑会话，按设计 skip）。

### ⑤ 是否只在 Web 验证而桌面壳未验？—— 是，且已如实标未验

Web：真 Chrome + 真点击 + 4 图 PASS。桌面：只验“桌面页在 Chrome（无 Tauri）能加载模型 + 预期错误层” + cargo check/test + 路由自检；真实 Tauri 壳 exe（12-07 旧版）未构建、未替换、未点验，不能算 PASS。

## 10. 其它观察（不判 FAIL，建议顺手修）

1. 交付文档 HEAD/提交数漂移：delivery 写“HEAD b197441、16 个提交”；实测 HEAD 3221e14、17 个提交（多出的仅 62 行 delivery.md）。交付前更新。
2. W1 净减行数口径：delivery/报告写“净 −3,801”，git show --shortstat 9186f33 实际 +594/−4,277 = 净 −3,683；差异可能来自统计快照 vs 最终提交（含报告/vendor），建议注明口径。
3. W7 模块 >400 行：use-stage-live 470、use-stage-cue 443，超 reaudit 通用“新文件 ≤400”；属有意例外，建议写进交付说明。
4. 图标文件头注释过期：src/companion/ui/icons.js:5 仍写“本体是系统 emoji 🐳（不手画、不引图片）”，与 H28 的 SVG 实现相反；仅注释。
5. 壳测试夹具仍含作者用户名路径：shell/src-tauri/src/paths.rs:126/138/151 的 C:\Users\luo\...、D:\home\luo\... 是单测输入，不是运行时；硬编码守卫按设计不扫这类测试数据，建议“作者痕迹 grep=0”注明“生产+脚本，不含 .rs 单测夹具”。
6. hosts.example.json 的 local.presencePath 用 %LOCALAPPDATA%\\dsh\\...，macOS/Linux 照抄会得到字面路径；示例仅示例，建议注明非 Windows 留空走默认 XDG。
7. consoleBenign 口径：1839 为 4（3× desktop 404 + 1 deprecation），1859 为 6；都是白名单内预期噪声。不要写“console 零错误”，应写“无 fatal 错误”。

## 11. 放行建议

1. 修 F-1：重生成/打码 patch 第 1411 行 token；若曾可用则轮换；修完 git grep -n -E 'token=[A-Za-z0-9_-]{20,}' HEAD 应为 0 命中。
2. 处理 F-2：补 DSH_HOME/DSH_STATE_DIR（推荐，改动小）或在 delivery“未做”里明列 H19。
3. 更新 delivery 的 HEAD/提交数/净减行数口径；补 W7 >400 行例外。
4. 修完（若改代码）重跑：node scripts/test-all.mjs（68/68）、npm run check、npm run build、node tools/check-companion-wiring.mjs（13/13）、cargo check --all-targets、cargo test（47/47）、node tools/verify/run-all.mjs --restart --stop-after（独立 3099）；改 UI/尺寸时补新截图。
5. 用户审核通过前不要部署：当前用户 web profile、E:\apps\FatFish exe、扩展均未更新（delivery 已如实说明）。

## 12. 复跑命令清单（验收员本机实测）

    cd E:\root\projects\live2d-fatfish\.agents\worktrees\dsh-0f6a57f6-e467\handoff-20261208\plugin
    node scripts/test-all.mjs                     # 68/68
    npm run check                                 # reachability 184 / hardcodes 0 / op 4/4
    npm run build                                 # exit 0
    node tools/check-companion-wiring.mjs         # 13/13

    cd ..\shell\src-tauri
    cargo check --all-targets                     # exit 0
    cargo test                                    # 47 passed

    cd ..\..\..
    node tools\verify\run-all.mjs --restart --stop-after   # 独立 3099；PASS，自动 stop

    git log --oneline ee9164e..HEAD
    git rev-parse backup/pre-cleanup-20261209
    Get-ChildItem E:\root\backups\live2d-fatfish\20261209-precleanup

> 本报告只新增 docs/2026-12-09-acceptance-final.md，未改任何源码/测试/脚本，未 commit。

---

## 复核（F-1 / F-2 修复后，2026-12-09 19:24）

> 复核人：accept-final（同一独立验收员）；复核对象：修复提交 260ee29（壳 patch 令牌打码 + H19 DSH_STATE_DIR/DSH_HOME 适配），以及其后的文档提交 c3c0969 / 5aa0ee6；最终复核 HEAD 5aa0ee6。
> 复核只读代码/证据并跑命令，未改代码；本段追加在报告末尾，**总体判定以本段为准**（覆盖 §0 的“暂不放行”）。

### R1. F-1 修复：patch 不再含真实 token —— PASS

- 修复提交 260ee29 把 docs/2026-12-09-shell-changes.patch:1411 的 URL 改为 `token=<REDACTED>`；diff 只有这一处。
- `git grep -n -E 'token=[A-Za-z0-9_-]{20,}' -- docs` → 无输出、exit 1（0 命中）。
- 全仓同模式复核：`git grep -n -E 'token=[A-Za-z0-9_-]{20,}' HEAD` → 无输出、exit 1（0 命中）；其余 `token=` 均为 `<token>` 占位或 `config/none`。
- 说明：被删的生产源码 tools/chat-e2e.ps1 本来已参数化（只留 `<token>` 示例）；此前泄露只在交付 patch 文本，现已消除。**建议仍按安全惯例轮换该历史 token**（它仍存在于 pre-cleanup 的历史提交 16aa4ee 中；本次修复不改变 git 历史）。

### R2. F-2 修复：H19 状态目录 —— PASS（代码 + 测试 + 实测）

- 代码：src/host/desktop-settings.js 新增 `defaultStateDir(profile)`：
  - `DSH_STATE_DIR` 优先（作为 state 根，拼接 `live2d-fatfish/<profile>`）
  - 其次 `DSH_HOME/state/live2d-fatfish/<profile>`
  - 最后 `~/.dsh/state/live2d-fatfish/<profile>`
  - 显式 `desktop.stateDir` 仍然最高优先。
- 测试：test/desktop-routes.test.mjs 新增 `H19: the default state dir follows DSH_STATE_DIR / DSH_HOME`，覆盖默认值、仅 DSH_HOME、DSH_STATE_DIR 覆盖 DSH_HOME、显式 stateDir 优先四种情况，并保存/恢复 env。
- 实测（临时脚本在 %TEMP%，不改工作树）：

    default                                  -> C:\Users\luo\.dsh\state\live2d-fatfish\web
    DSH_HOME=E:\tmp\dsh-home-test            -> E:\tmp\dsh-home-test\state\live2d-fatfish\web
    DSH_STATE_DIR=E:\tmp\dsh-state-test      -> E:\tmp\dsh-state-test\live2d-fatfish\web
    DSH_HOME + DSH_STATE_DIR                -> E:\tmp\dsh-state-test\live2d-fatfish\web（DSH_STATE_DIR 优先）

- 与重审核 H19 的建议一致；默认安装行为不变，显式配置语义正确。

### R3. 回归 —— PASS

| 检查 | 命令 | 结果 |
|---|---|---|
| 单文件 H19/路由 | `node --test test/desktop-routes.test.mjs` | **19/19 pass**，0 fail（exit 0） |
| 全量测试 | `node scripts/test-all.mjs` | **68/68** test files，15,889 ms（exit 0） |
| 护栏 | `npm run check` | PASS：reachability 184/8 入口/0 unresolved；hardcodes 269 文件 0 命中；op 4/4（exit 0） |
| token | `git grep -n -E 'token=[A-Za-z0-9_-]{20,}' -- docs` | 0 命中（exit 1） |

未重跑：UI harness（本次只改 host 默认状态目录 + 交付 patch/测试，不碰 Web UI；沿用 20261209-1839 与 20261209-1859 两次 PASS 证据）、壳 cargo（shell 未改）。Tauri 壳运行时仍为未验（状态同 §2.3）。

### R4. 复核后总体结论

**修复后 PASS，可交用户审核。** F-1、F-2 均已修复并有可复现证据；68/68、npm run check、desktop-routes 19/19 全绿；无新增代码风险。

交付前仍建议（不阻塞验收）：
1. 轮换历史 token（git 历史仍含 16aa4ee 的旧值；本次只是不再随交付 patch 泄露）。
2. delivery/current-state 的 HEAD/提交数/W1 行数口径已由 c3c0969/5aa0ee6 更新；复核收尾时工作树只剩本报告（已收进提交，本次追加复核段后为未提交修改）。
3. 用户审核通过前仍不要部署：用户 web profile、E:\apps\FatFish 旧 exe、扩展均未更新。

> 复核段由同一验收员追加；未改任何源码/测试/脚本，未 commit。

---

## 补复核（H29 / release，2026-12-09 19:45）

> 复核人：accept-final（同一独立验收员）；对象：提交 640a999（H29 vision 语言）及其后的文档提交 80c85c6/19dee9b；最终 HEAD 19dee9b。
> 本节只追加；复核后总体结论不变，且明确为 **“可交用户审核”**（覆盖 §0 与 R4 的总结论表述）。

### R5. H29 vision 提示词跟随语言 —— PASS

- 代码：`src/companion/vision.js:49-67` 新增 `DEFAULT_PROMPT_EN`（与中文 `DEFAULT_PROMPT` 同一套 JSON 契约：scene/comment/intensity/gist 及长度限制）；`:241-245` 用 `resolveLanguage({ configured: cfg.language || config.language })` 选语言，`en` 用英文提示词，其余（含默认）用中文；显式 `vision.prompt` 仍然最高优先。
- 透传：`src/companion/runtime.js:145-150` 把 `companion.language` 作为 `config.language` 传给 `createVision`；即“陪伴语言”配置生效，而不是只看宿主 env。
- 测试（按要求原命令）：

    node --test --test-reporter=spec test/companion-screen.test.mjs

  结果：`ok  vision: H29 English companion gets an English prompt (config beats env)`；文件内 24 checks；summary `pass 1 / fail 0`，exit 0。
- 全量回归：`node scripts/test-all.mjs` → **68/68 test files，16,233 ms，exit 0**。
- 结论：H29 的快捷键径（中文默认、英文 companion 英文提示词、显式 prompt 覆盖）已实现且有测试；此前 delivery §4 的“H29 vision 未做”已不再成立，相关文档已由 80c85c6 更新。

### R6. 壳 release 构建 —— PASS（产物核对；仍**未部署/未运行时点验**）

| 项 | 实测 |
|---|---|
| 产物路径 | `handoff-20261208/shell/src-tauri/target/release/fatfish-shell.exe` |
| 大小 | **5,204,992 B** |
| 修改时间 | 2026/12/9 19:42:30 |
| sha256 | `5c510808f1be5e4110357d69b7c182a5a1dd0e768e7050e1a465168e69e6de40`（与 Lead 给的 5c5108…de40 一致） |
| 用户运行中 exe | `E:\apps\FatFish\fatfish-shell.exe`：5,208,064 B / `ef8406a6…e4be4` / 2026-12-07 23:00 —— **仍是旧版** |

- 判定：release **构建** PASS（产物存在、大小/哈希与报告一致）；**未部署**，所以 Tauri 壳运行时（窗口 fit / 托盘 / WebView2 / 29 命令）仍为 **未验**，不能把“构建成功”等同于“运行时验收通过”。
- 证据边界：本报告此前只验了 `cargo check/test` + 桌面页在 Chrome（无 Tauri）冒烟；新 release exe 未启动过。若用户要求桌面壳运行时签收，建议把新 exe 复制为旁路文件名（不覆盖 `E:\apps\FatFish` 旧 exe）启动一次，走“舞台 ready + fit/缩放 + 通话 HUD”点击并截图；本轮不擅自部署。

### R7. 补复核后总体结论

**仍为 PASS，可交用户审核。** F-1/F-2 已修，H29 已补且测试覆盖，release 产物可核对；68/68、npm run check、desktop-routes 19/19 全绿。唯一保留的“未验”仍是 Tauri 壳运行时与双屏/无显示器真机——已如实标注，不折算 PASS。

补充建议（不阻塞）：
1. 新 release exe 先旁路启动做一次运行时点验，再决定部署；覆盖旧 exe 前保留 `.bak` 并写回滚。
2. 历史 token 仍建议轮换（git 历史 16aa4ee 仍有旧值；交付 patch 已打码）。

> 补复核段由同一验收员追加；未改任何源码/测试/脚本，未 commit。

---

## 补复核（壳 diagnose，2026-12-09 19:52）

> 复核人：accept-final（同一独立验收员）；对象：提交 8fd94a4 记录的壳 release exe `--diagnose` 隔离实跑；证据目录 E:\root\evidence\live2d-fatfish\20261209-1948-shell-diagnose。
> 只追加；总体结论仍为 **PASS，可交用户审核**（与 R7 一致）。

### R8. `--diagnose` 真实进程产物核对 —— PASS

证据文件（我自行哈希，与 FatFishTest 就地文件比对一致）：

| 文件 | 字节 | sha256 |
|---|---:|---|
| fatfish-diag.json | 1,347 | `a41f4d5d050cb744309953b27fa39bfed88c8d82880c9099577b7b231a7916a8`（与 E:\apps\FatFishTest\temp\fatfish-diag.json 同哈希） |
| fatfish-shell.log | 1,329 | `3d857c1fdb65e93b311a12f1276cc9def01d9caa0b9454d9e79bec94309c8179`（与 FatFishTest\temp 就地日志同哈希） |

JSON 关键字段逐项核对（全部符合 Lead 描述）：

| 字段 | 实测 | 判定 |
|---|---|---|
| mode | `diagnose` | ✓ |
| exe | `E:\apps\FatFishTest\fatfish-shell.exe` | ✓（不是用户 E:\apps\FatFish 的 exe） |
| monitor | `\\.\DISPLAY5` | ✓ |
| scaleFactor | `1.5`（state.dpi=144） | ✓ |
| workArea | `{w:2560,h:1528,x:0,y:0}`（物理 px；换算 CSS 1706.7×1018.7，与既有矩阵 1707×1019 一致） | ✓ |
| window | `960×1200` = 640×800 CSS × 1.5 | ✓ |
| window 位置 | x=1600, y=328（在 2560×1528 工作区内） | ✓ |
| target | `url host=127.0.0.1 path=/` | ✓（日志另证 `origin guard: trusted_origin=http://127.0.0.1:3123`） |
| hosts | path=null、hostCount=0、active=env、仅 selfcheck | ✓（隔离配置下未读用户 hosts） |
| presence | `E:\apps\FatFishTest\localappdata\dsh\fatfish-presence.json`，status=missing | ✓（隔离目录，未碰用户 presence） |
| state path | `E:\apps\FatFishTest\appdata\fatfish-shell\stage-state.json` | ✓ |
| autostart 字段 | `E:\apps\FatFish\fatfish-shell.exe`（读取到的用户现有项，未写入） | ✓ |

真实进程 provenance：

- 日志首行 `1796816911015 booting ... shell=2.1.0`，该 epoch 毫秒 = **2026-12-09 19:48:31.015 +08:00**，与证据文件 mtime 19:48:31 一致；随后 `session: id=2`、`cli: diagnose=true`、`window style: hwnd=7014232 ...`、`monitor: name=Some("\\\\.\\DISPLAY5") scale=1.50 work=(0,0) 2560x1528`、`startup geometry: state=(1600,328) 960x1200 ...`、`diagnose: wrote ... (1347 bytes)`（与 JSON 字节数一致）、`diagnose: exiting 0`。
- 不是手写 JSON：`diagnose: wrote ... (1347 bytes)` 的字节数与磁盘文件完全一致，且证据副本与 FatFishTest 就地文件同哈希；日志出现真实 HWND（7014232）、真实显示器名与缩放、WebView 启动（`bundled url captured=about:blank` → `bundled index=http://tauri.localhost/index.html`）。
- 进程已正常退出：当前无 fatfish-shell 进程（Get-Process 为空），`diagnose: exiting 0` 对应 exit 0。

### R9. 隔离与“未改用户配置/自启”核对 —— PASS

| 项 | 实测 | 判定 |
|---|---|---|
| 用户 hosts.json | `C:\Users\luo\AppData\Roaming\fatfish-shell\hosts.json`：1,339 B，mtime **2026-12-08 22:11:41**，sha256 `da722256…391e` | 诊断前时间，未被改 |
| 用户 stage-state.json | 328 B，mtime **2026-12-09 09:28:36**，sha256 `f8d4dd24…2739c` | 诊断前时间，未被改 |
| 用户自启 | HKCU Run 的 `FatFish` 仍为 `"E:\apps\FatFish\fatfish-shell.exe"`（与 JSON 读出值一致，未变成 FatFishTest） | 未被改 |
| 用户壳 exe | 5,208,064 B / `ef8406a6…e4be4` / 2026-12-07 23:00 | 未被替换 |
| 隔离目录 | `E:\apps\FatFishTest\{appdata,localappdata,temp}`，19:48:30–32 创建；只含 stage-state.json、Microsoft\Windows\Caches、fatfish-diag.json、fatfish-shell.log | 全部写入隔离目录 |
| 用户 presence | `C:\Users\luo\AppData\Local\dsh\fatfish-presence.json` 的 19:51 mtime 是用户正在运行的 DSH(pid 12840) 心跳，不是 diagnose（diagnose 的 presence 路径指向 FatFishTest/localappdata 且 status=missing） | 未被碰 |

代码级佐证（main.rs）：

- `if cli.diagnose { … diagnose_json(…) … app.handle().exit(0); return }`（:3391-3412）——写 JSON 后立即退出，**不进入 tray 构建/交互**。
- `if !cli.spike && !cli.diagnose { repair_hosts_labels_on_disk("startup") }`（:3473-3474）——诊断模式不改用户 hosts。
- `if !cli.spike && !cli.diagnose && !explicit_target { spawn_presence_discovery() }`（:3495-3496）——诊断模式不启动 presence 发现。
- 首次安装默认自启分支含 `&& !cli.diagnose`（:3264）——诊断模式不会写自启。
- `--diagnose` 还刻意跳过单实例互斥（:3644-3646），所以能与用户壳并存；本次用户壳未运行，也未受影响。

### R10. 仍属“未验”的部分（必须保留）

`--diagnose` 只证明：**新 release exe 能真实启动、创建窗口、读取真实显示器/DPI/工作区、按 640×800×1.5 计算 960×1200 窗口、解析目标 URL，并在隔离配置下写出诊断 JSON 后 exit 0**。

以下仍**未验**（诊断模式在写 JSON 后立即退出，日志在 `bundled index=…` 之后没有导航到 stage、没有 fit_window 调用、没有托盘/菜单/点击）：

- 托盘图标/菜单/自启开关的实际交互；
- WebView 真正加载 stage 页面并显示鱼（日志只到 bundled index，未导航到 127.0.0.1 target）；
- `fit_window`/拖拽/缩放/跨屏 fit 的真机行为；
- 通话 HUD 的点击（`live2d-call-open`、挂断）与桌面壳内设置页；
- 双屏/负坐标/无显示器真机（本机单屏）。

因此本轮把“壳 release 构建 + 启动/几何快照”从未验提升为 **PASS**，但**不能**把“桌面壳运行时”整体标 PASS。若用户要求运行时签收，建议用 FatFishTest 旁路环境继续启动一次正常模式（不写用户 autostart），按“stage ready → fit/缩放 → 通话 HUD 点击”截图；不要直接覆盖用户 exe。

### R11. 补复核后总体结论

**仍为 PASS，可交用户审核。** 本轮新增证据闭合了“release exe 只是产物、没启动过”的缺口（diagnose 真实进程启动 + 隔离配置 + 正确几何/目标 + 用户配置未动）；F-1/F-2、H29、68/68 等既有结论不变。保留的未验项（tray/WebView 导航/fit/通话点击/双屏真机）已明确列出，不折算 PASS。

> 补复核（壳 diagnose）段由同一验收员追加；未改任何源码/测试/脚本，未 commit。
