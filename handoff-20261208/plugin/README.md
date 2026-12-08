# dsh-live2d-fatfish

大肥鱼 Live2D companion stage for DSH — v3 motion engine (poses, expressions, gestures, props, persistence, bubbles).

## What it does

- Host: `live2d_perform` tool, `live2d.performance` projection, planner (rules + optional LLM), memory/voice/screen services, model route.
- Client: full-stage Live2D overlay (`lib/client.js`), v3 engine in `src/motion/v3/` (the only motion layer), pointer gaze, speech beats, emoji bubbles, localStorage mood/outfit persistence.

## Build

```bash
npm install
npm run build        # writes lib/client.js
npm run test:all     # every test file in test/
```

## Install (DSH web profile)

```bash
npm pack
dsh plugin --profile web add ./dsh-live2d-fatfish-<version>.tgz
# add "dsh-live2d-fatfish" to dsh.profile.bundles in ~/.dsh/profiles/web/package.json
# add config under id: live2d-fatfish in ~/.dsh/profiles/web/cordis.patch.yml
sudo systemctl restart dsh-web
```

Minimum config:

```yaml
- id: live2d-fatfish
  config:
    modelDir: /absolute/path/to/lab/public/model
    memoryDir: /home/luo/.dsh/state/live2d-fatfish/web
```

### 0.6.9 · her Session is the home (B1–B4, A9)

- `companion.session.sessionId` is **her home** (`大肥鱼·陪伴`): it is attached
  to the Workspace at `companion.session.cwd`, pinned in the DSH sidebar, and
  human-mode lines are transcribed into it as real turns.
- `bind.json` now only means *which chat she is reading / where the call hangs*.
  It is no longer called "the companion session" and is not pinned by default.
- `companion.session.transcript` (default `append`) writes each published line
  as one completed turn (`turn/start → user/message → assistant/message →
  step/end → turn/end`). Lines spoken inside `transcriptMinGapMs` (default
  60000) are merged into one turn. `off` restores the ledger-only behaviour;
  `followup` is reserved (warns and writes nothing in this build).
- `companion.pinBoundSession` (default `false`) restores the pre-0.6.9 "pin the
  bound chat once" behaviour. Her own Session is pinned once per page load from
  `op=companion-state.sessionId`.
- The desktop panel now polls `/desktop/live2d/session-status` (desktop cookie)
  instead of the Web `/api` op, so it no longer shows 「未绑定」 on the shell.

### P2 · session discovery is OFF by default

`desktop.session.discover` defaults to `false`. On Windows,
`sessionQuery.listSessions()` can block the event loop for seconds (measured
8.9 s), which would freeze DSH every time the pet refreshed. With discovery off:

- the pet **follows the DSH active session** (the client auto-binds on mount and
  on every session switch, debounced 500 ms);
- `GET /desktop/live2d/session/candidates` answers immediately with
  `{ok:true, sessions:[], degraded:true, reason:'discover-off'}`;
- `GET /session` reads `bind.json` + the (empty) cache only; `catalogUnavailable`
  is reported instead of a silent `null`.

Only set `discover: true` when the host's session list is known to be fast:

```yaml
    desktop:
      session:
        discover: true   # opt-in; one failed list opens a 5-minute circuit
```

## Version

0.6.9 — 会话归位：她的会话进工作区/置顶/写入转录；桌面面板改用桌面路由（B1–B4, A9）
0.6.8 — 会说话 2.1（导演顺序修正：长静默先 open，再 90s changed react）
0.6.7 — 会说话 2.1（导演更活：强度≥5 就反应，90s 后变化也接；主流式最多等 20s）
0.6.6 — 会说话 2.1（注入 attachments，修复 vision 后端不可用）
0.6.5 — 会说话 2.1（vision 自动挑选 image-capable 模型；companion-state 暴露 vision 状态）
0.6.4 — 会说话 2.1（digest 只认 90s 内的「他接了」；通话中观察走 call 卡）
0.6.3 — 会说话 2.1（修复气泡角括号残留、过滤 harness 的异常续跑消息）
0.6.2 — 会说话 2.1（+ `/companion/observe` 探针、voice 状态、气泡去引号）
0.6.1 — 会说话 2.1（+ `/companion/observe` 探针与 voice 状态）
0.6.0 — 会说话 2.1: `companion.voice.mode='human'` (dialogue ledger + voice cards + speech director + text-matched cue + bubble arbitration). `classic` keeps the 0.5.0 behaviour; call register is off by default. See `.task/dialogue-humanlike/`.
0.3.0 — S7: v2 motion tree and dead experiment modules deleted; v3 is the only motion layer (`npm run test:all` regression, same public cue API).
0.2.1 — R9: Windows 62fps validation, all 29 expressions / 12 gestures / 6 outfits, blackFace+cry in daily flash pool, visible outfit changes, auto-fallback.
