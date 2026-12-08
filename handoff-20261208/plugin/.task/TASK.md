# 大肥鱼 Live2D 灵动性 P0–P3（本轮）

## 需求复述
在**不换当前 `大肥鱼.moc3` 模型**的前提下，把待机/输出时的动作做成 Neuro-sama 那种“一直在演”的感觉：
- P0：常驻微动作（重心/头/肩/呼吸/扫视/双眨）
- P1：动作调度（idle/fidget/冷却/不重复）+ 少量手势
- P2：说话节拍（句首/重音/句末点头、抬手）
- P3：Windows/Linux 实机截图 + GIF + 量化验收

## 验收标准（AC）
AC1 `npm run build` + 全量 `test/*.mjs` 绿。
AC2 P0 60s trace：`AngleX/AngleZ/PositionX/LeanInput/ParamBreath` 的 std 均 >0；无 NaN；无 300ms 冻结；不写 `ParamAngleX`/`ParamBodyAngleX`。
AC3 P1 10min trace：眨眼 12–20/min；扫视 12–24/min；手势 3–8/min；无完全相同的 3 连动作。
AC4 P2 说话：句首/句末有点头或手势；打断后嘴 1 帧内归零；不影响现有 cue/手部。
AC5 P3 证据：≥10 张原生截图（before/after/关键动作）+ 1 个 10–15s GIF + FPS/参数 JSONL；独立验收 PASS。
AC6 模型文件 `lab/public/model/大肥鱼.moc3` 字节不变；不引入 c_0120。

## 范围
做：`plugin/src/motion/*`、`plugin/shared/model-params.js`、`renderer/stage/client` 接线、测试、证据脚本。
不做：R2 看视频/看桌面、R3 语音、R4 记忆面板、Minecraft、换模型。

## git
分支：main（本轮新建基线）；提交按 AC 标注。
