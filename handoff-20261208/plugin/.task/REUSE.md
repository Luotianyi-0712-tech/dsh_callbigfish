# 复用检索（本轮）
- AIRI `randomSaccadeInterval` / blink / breath / spring（MIT）：移植算法到 `src/motion/{saccade,spring}.js`，保留头。
- dsh-bigfish `Director/IdleDirector/motion-policy`（MIT）：移植调度到 `src/motion/director.js`，保留头。
- 当前 `untitled-pixi-live2d-engine@1.4.0`（MIT）：不换引擎。
- 结论：不新增依赖；只复制/改写小函数。
