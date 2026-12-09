# 大肥鱼 live2d · 死代码清理 / 模块化 / 换机适配 作战计划（2026-12-09）

> 状态：G1 重审核完成，G2 作战计划定稿。主智能体：只做规划/切分/验收，不写实现；实现由子智能体并行完成，每片独立提交、独立验证。
> 三份重审核报告：`docs/2026-12-09-reaudit-{deadcode,modularity,device}.md`。验收环境：`docs/2026-12-09-verify-harness.md`（audit-harness 产出中）。

## 0. 目标与红线

**要做的**
1. 清掉审计确认的死代码/重复实现/冗余导出，删减量约 2,950 行（≈7%），不误删活功能（OCR/通话/语音/设置页/桌面壳/扩展全保留）。
2. 把 4 个巨型文件按重审核工单拆成 ≤400 行的模块，原文件只做 re-export 门面，所有既有 import 与测试 import 零改动。
3. 修换机/换屏/换平台问题：POSIX 权限与路径、状态目录、原子写、窗口基准/DPI、字体/emoji/语言、作者机器路径/主机/内网地址；删个人 Tailscale URL。
4. 全量修改后自审 + 独立验收，再交用户审核；界面验证必须有真实截图 + 点击交互。

**红线**
- 不删活功能；不引入运行时新依赖；不为兼容加垫片/双实现。
- 不动用户正在用的 DSH :3082 / :8446；验收用独立 profile + 独立端口。
- 每个切片：失败测试集合不扩大（W0 后要求 68/68 全绿）、`npm run build` 成功、`git diff` 只含预期文件。

## 1. 基线（2026-12-09 13:00–13:40 实测）

| 项 | 值 |
|---|---|
| 分支/工作树 | `dsh-0f6a57f6-e467` @ `.agents/worktrees/dsh-0f6a57f6-e467`，HEAD `ee9164e` |
| 备份 | tag `backup/pre-cleanup-20261209`；`E:\root\backups\live2d-fatfish\20261209-precleanup\`（source zip / shell tar / 主工作区 WIP patch） |
| 插件 | 108 个生产 .js / 42,151 非空行；68 个测试文件；0 环、0 悬挂 import |
| 测试基线 | **61/68**；7 个失败文件 = 6 类 POSIX mode 断言 + 1 类 path.join 分隔符 + session-service 2 个平台无关真问题 |
| 构建 | content/client/desktop-stage 可构建（build-vts 缺源，生成物已提交，跳过）；壳 `cargo check` 通过（需 shell/dist） |
| 模型 | `C:\dsh\workspace\lab\public\model`；`lab/` 已 junction |
| 设备 | Win11 26300 / 2560×1600@150% / DPI 144 / 单屏 |
| 用户服务 | DSH :3082（pid 12840）、tailnet :8446，禁止重启 |

## 2. 重审核关键更正（以报告为准，不照抄原审计）

1. **op 不是 36**：POST 18 + GET 21 = 分支 39，去重并集 35；桌面路径 30 条（29 exact + 1 prefix）。
2. **基线不是全绿**：61/68；验收先以“失败集不扩大”，W0 修完 7 个文件后改为 68/68。
3. **死岛连通**：`screen-runtime.js → screen/{capture,index} → companion/director`；删除顺序必须先 screen-runtime，再 companion/，再 screen/6 文件。`test/companion.test.mjs`（402 行）真实引用 companion/，`test/screen-runtime.test.mjs` 真实引用 screen-runtime → 都是 NEEDS-TEST，不是零风险。
4. **源码夹具 15 文件 / 247 条断言**（不是 13/162）；`companion-ui.test.mjs` 148 条，其中 3 条是“表化路由就红”，Step 0 必须先处理。
5. **`no-v2:57` 不要放宽**（只读 motion 一级，不挡 v3 分层）；`no-v2:82` 要扩扫根目录与 test/*.mjs。
6. **`pack-bundle.mjs` REQUIRED 已坏**：硬列 7 个将删/不在包内文件，删任何文件前先改。
7. **7 个失败测试根因**：6 个 `mode&0o777==0o600` 在 Windows 恒 438；1 个 path.join；**session-service 另有 2 个平台无关真 bug**（degraded 期望过期、runWithTimeout 的 unref 计时器导致 6 用例 cancelled）。
8. **presence 没坏**：2s 心跳活着；126 次 EPERM 是 rename-over-open 撞读句柄，下一拍恢复；但留下 130 个 .tmp 垃圾、recovered 日志带旧错误码误导。修法：rename 失败退化为原地写 + finally 删 tmp + recovered 不带旧码；同族 atomic write 收一份。
9. **H1 后果链修正**：不是 1366×768 被 cap 截断（cap=4×工作区），而是 800→900 每次启动跳变 + 窗口高于屏幕时头顶被裁；本机 scale≥1.13 就裁。
10. **H11-H13 默认不可达**（provider 默认 asset）；仍要改默认值/可配置，保证换机配置不踩作者路径。

## 3. 决策记录（Lead）

| # | 问题 | 决定 |
|---:|---|---|
| 1 | screen.test.mjs | 拆出 `test/screen-ocr.test.mjs` 保留活 OCR 测试，删死模块测试；测试数变化在交付说明写明 |
| 2 | shared/model-params.js | 删生产文件；`motion-v3.test.mjs` 的 2 条断言改测 `src/motion/v3/params.js` 真实数据 |
| 3 | clamp | 只合并**语义相同**的副本到 `src/shared/util/num.js`；语义不同者保留（不强行统一） |
| 4 | test/_source-tree.mjs | 新增测试助手，算测试基础设施，不算改功能 |
| 5 | 全绿 vs 失败集 | W0 把 7 个失败文件修到全绿；之后每个切片要求 68/68 |
| 6 | D3/D4 去重 | 先查 `deps.bus === bridge.bus`；不同实例则先补测试再合并，否则只做“同一 router 单写者”最小收敛 |
| 7 | 640×900 vs 800 | W5 用 UI 截图定夺；优先 640×800 + scale 上限按工作区派生，禁止头裁 |
| 8 | 壳源码不入 git | 在工作树副本修改，交付时提供 unified patch + 修改后 shell 源码 zip；必要时 `git add -f` 仅 source 目录 |
| 9 | build-vts | 不修构建链；保留生成物，另提供“缺源时跳过 vts”的显式脚本（不伪造） |

## 4. 工单与门禁

| ID | 工作 | 写作用域 | 依赖 | 机械验收 |
|---|---|---|---|---|
| W0 | 测试解锁 + 跨平台：`test/_source-tree.mjs`、15 文件口径迁移、`.gitattributes`、POSIX 路径、私有文件 ACL 断言、presence 原子写、session-service C/D | `test/**`, `src/desktop-presence.js`, `bridge/presence.js`, `bridge/state-dir.js`, `.gitattributes` | — | 68/68；win32/linux/darwin 路径单测；presence 无 .tmp 残留 |
| W1 | 删死代码：pack-bundle 先改 → screen-runtime → companion/ → screen/6 → model-params/panels/default/死形参/死分支/barrel | `screen/**`, `companion/**`, `src/screen-runtime.js`, `src/panels.js`, `src/renderer.js`, `shared/model-params.js`, `scripts/pack-bundle.mjs`, `test/**` | W0 | grep 0 残留；找不到不可达文件；测试失败集不扩大；删减行数记录 |
| W2 | 公共值/工具：resolveStateDir、raceTimeout、CALL_STATES、MASK 常量、FONT_STACK、clamp（同义） | `bridge/**`, `shared/**`, `src/**`（不含 routes/companion-ui/desktop-stage/client） | W0,W1 | 副本数下降；新增单测；0 环 |
| W3 | 拆 routes.js：http/auth/payloads/say/mutations/model-route+ops/desktop-route+desktop/*，门面 re-export，op 表化 | `routes.js`, `src/host/**`, `test/**`（仅必要） | W0,W1 | op 集合 18/21/35 不变；405/404/503 契约测试；门面 import 零改；routes.js ≤80 行 |
| W4 | 拆 companion-ui.js：tokens/icons/controls/styles/hooks/view-model/pages/panels/slots | `src/companion-ui.js`, `src/companion/ui/**` | W0,W2 | 63 导出不变；新文件 ≤400；UI 树夹具全绿；截图 |
| W5 | 设备适配：H1-H30（必坏 6 + 尺寸/DPI/字体/emoji/语言/路径/个人地址），壳同步 | `plugin/**`, `ext/**`, `shell/**` | W2,W4 | 硬编码 grep=0；三平台路径单测；DPI/尺寸截图；cargo check |
| W6 | 拆 desktop-stage.js：pure → ctx → tauri/fit/mask/cursor/dom/fps/pause/call/bus/offline，入口保留启动顺序 | `src/desktop-stage.js`, `src/desktop/**` | W4,W5 | 29 导出不变；启动顺序断言；桌面壳跑通截图 |
| W7 | 拆 client.js 的 Stage：5 hook + 编排，`Stage` 仍从 client.js 导出 | `src/client.js`, `src/stage-app/**` | W4,W6 | 真机 6 动作录屏/截图；Stage ≤350 行 |
| W8 | 验收环境与回归：独立 profile/端口 + Chrome CDP 点击/截图，覆盖舞台/通话/设置 | `tools/verify/**` | 随时 | 一条命令复现；≥3 张真实截图 + 点击日志 |
| W9 | 护栏：`scripts/check-reachability.mjs`、op 集合断言、无硬编码扫描、`.gitattributes` | `scripts/**`, `test/**` | W1,W3 | 新增不可达/新硬编码即红 |

## 5. 提交与交付

- 每片独立提交：`refactor(scope): 中文描述(Wx)`；提交前 `git status` + `git diff` 核对。
- 交付包：本计划 + 3 份重审核 + 各片 diff/测试输出 + UI 截图/点击日志 + 壳 patch + 回滚说明。
- 自审：Lead 逐片看 diff、跑关键测试/构建；独立验收：fresh subagent 只按验收标准判 PASS/FAIL，不改代码。
- 用户审核前不合并 master、不部署到用户服务。

## 6. 当前进度

- [x] G0 备份/基线
- [x] G1 重审核（deadcode / modularity / device 完成；harness 进行中）
- [x] G2 作战计划与工单
- [ ] G3 W0 …
