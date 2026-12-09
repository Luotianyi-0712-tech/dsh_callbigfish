#!/usr/bin/env node
/**
 * 一键验收：build → install → start → verify（→ 可选 stop）。
 *
 *   node tools/verify/run-all.mjs                  # 跑完保留 3099 与证据截图
 *   node tools/verify/run-all.mjs --bind-session   # 额外走一遍 开呼→挂断
 *   node tools/verify/run-all.mjs --stop-after     # 跑完关掉 3099 + 测试 Chrome
 *   node tools/verify/run-all.mjs --skip-build     # 复用最近一次 tgz
 *
 * 每一步都是可单独运行的脚本（见 docs/2026-12-09-verify-harness.md）；
 * 失败即停，不会碰用户 3082/8446 上的 DSH。
 */
import { spawnSync } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const argv = process.argv.slice(2)
const flag = name => argv.includes('--' + name)
const pass = names => names.flatMap(name => (flag(name) ? ['--' + name] : []))

function run(label, script, args = []) {
  process.stdout.write('\n=== ' + label + ' ===\n')
  const result = spawnSync(process.execPath, [path.join(here, script), ...args], { stdio: 'inherit', cwd: here })
  if (result.status !== 0) {
    console.error('\n[run-all] ' + label + ' failed (exit ' + result.status + ')')
    process.exit(result.status || 1)
  }
}

if (!flag('skip-build')) run('① build + pack', 'build-plugin.mjs')
run('② install into profile', 'install-profile.mjs')
run('③ start dsh web', 'start-web.mjs', pass(['restart']))
run('④ CDP verify（真实点击 + 截图）', 'verify.mjs', pass(['bind-session', 'headful']))
if (flag('stop-after')) run('⑤ stop', 'stop.mjs')
console.log('\n[run-all] done')
