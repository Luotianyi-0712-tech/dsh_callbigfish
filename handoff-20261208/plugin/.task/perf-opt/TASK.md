# P0–P2 实施：大肥鱼单时钟 + 档位 + 暂停/恢复

> 2026-11-30 · 主人已拍板：Balanced 30/20/15/10，说话 30fps，全屏/锁屏暂停且及时恢复；实施 P0–P2 并验证。
> 计划依据：`../../live2d-desktop/docs/PERF-OPTIMIZATION-PLAN.md`（独立验收 4 轮 PASS）。

## 需求复述

1. 把「两条时钟」并成一条：PIXI ticker 唯一驱动，模型显式绑 `ticker: app.ticker`；删掉 client 第二次 core update。
2. 档位：活跃 30 / 空闲 20 / 深空闲 15 / 隐藏 10；说话 30；web 默认也走该 active 档。
3. 全屏/锁屏暂停，恢复要快；隐藏时 renderer 停 ticker，可见时立刻恢复并补一帧。
4. 回滚：部署备份/`git switch task/desktop-v2-fix` 回旧双时钟；`perf.enabled:false` 只放宽档位（60/30/30/10），不恢复旧架构。配置可改档位。
5. P0 配置/计数器/构建链；P1 单时钟；P2 档位+暂停；全部在 Windows 真机验证。

## 验收标准

| AC | 操作 | 期望 |
|---|---|---|
| AC1 | `npm run build` + Windows 部署 + 重启 DSH Web | 构建成功；`/desktop/live2d/info` 返回 `perf`；舞台可加载 |
| AC2 | Chrome 加载桌面舞台，30s 窗口 | `updates/s ≤35`、`callsPerRender 1.0±0.1`；renderer ≤55%、合计 ≤80% |
| AC3 | 等 20s / 120s 再测 | `data-fatfish-fps` = 20 / 15；CPU 递减；FPS 与档位一致 |
| AC4 | 全屏窗口覆盖 | 鱼隐藏、renderer 停止、CPU 明显下降（实测 16.2%，非 0）；关掉全屏后 2s 内恢复、档位回 30。锁屏端到端待主人同意后另测（守卫已构建） |
| AC5 | 点 head/face/body/tail、气泡、换装、说话 | 无回归；手部/表情正常 |
| AC6 | 部署备份/`git switch task/desktop-v2-fix` | 回到旧双时钟（~140%）；`perf.enabled:false` 仅放宽档位到 60/30/30，不复旧架构 |
| AC7 | git/构建/部署 | plugin 仓 `task/perf-opt` commit；构建产物与安装目录一致；回滚命令 |

## 范围

做：P0 配置/计数器/构建；P1 单时钟；P2 档位 + 全屏/锁屏暂停；Windows 真机验证；部署到 Windows DSH。
不做：P3 遮罩/物理、P4 低模、P5 原生后端；不改 Linux DSH 生产配置。

## git

- 仓库：`projects/live2d-fatfish/plugin`（嵌套仓），分支 `task/perf-opt`。
- 回滚：`git switch task/desktop-v2-fix` + 重新 build/部署；配置 `perf.enabled:false`。
- 部署目标：`C:\Users\luo\.dsh\profiles\web\node_modules\dsh-live2d-fatfish`；重启 `DSH-Web`。
