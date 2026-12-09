#!/usr/bin/env node
/**
 * ③ 起一份独立 DSH Web（默认 127.0.0.1:3099），并把带 token 的 URL 记到 .runtime/server-<port>.json。
 *
 * 关键安全约束：
 *  - 只允许非用户端口（config.FORBIDDEN_PORTS 里 3082/8446/3080/8080 直接拒绝）；
 *  - 只认自己的子进程 PID，stop 前会核对命令行里的 profile + 端口；
 *  - stdout 只写 .runtime/dsh-<port>.out.log，绝不碰用户的 DSH 进程。
 *
 * 已知失败模式（脚本会原样打印日志尾部，方便定位）：
 *  - bind EADDRINUSE：端口被占（先跑 stop.mjs 或换 FF_PORT）；
 *  - HTTP 401：web 需要 ?token=… —— 本脚本从启动日志里解析；
 *  - 静态资源 404：profile 少了 @deepseek-ai/dsh-web-app bundle；
 *  - 路由 404（/desktop/live2d/*）：desktop.enabled=false 属预期，不影响 Web 舞台。
 *
 * 用法：node tools/verify/start-web.mjs [--restart] [--port 3099] [--profile ffverify]
 */
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import net from 'node:net'
import {
  DSH_BIN, NODE_BIN, PORT, PROFILE, RUNTIME_DIR, assertSafePort, ensureDir, readServer, sleep, writeServer,
} from './lib/config.mjs'

const argv = process.argv.slice(2)
const restart = argv.includes('--restart')
const portIndex = argv.indexOf("--port")
const port = portIndex >= 0 ? Number(argv[portIndex + 1]) : PORT
const profileIndex = argv.indexOf("--profile")
const profile = profileIndex >= 0 ? argv[profileIndex + 1] : PROFILE

assertSafePort(port, "dsh web port")
if (!fs.existsSync(DSH_BIN)) throw new Error("dsh launcher not found: " + DSH_BIN + " (set FF_DSH_BIN)")

function portOpen(target) {
  return new Promise(resolve => {
    const socket = net.connect({ host: "127.0.0.1", port: target });
    const done = value => { try { socket.destroy() } catch {} resolve(value) };
    socket.setTimeout(1200);
    socket.once("connect", () => done(true));
    socket.once("timeout", () => done(false));
    socket.once("error", () => done(false));
  })
}

function pidAlive(pid) {
  try { process.kill(pid, 0); return true } catch { return false }
}

// 已有一份由本脚本起的服务：默认复用（幂等），--restart 才重起。
const existing = readServer(port)
if (existing && existing.pid && pidAlive(existing.pid) && !restart) {
  process.stdout.write("[start] reusing running server pid=" + existing.pid + " url=" + existing.url + "\n")
  console.log(JSON.stringify({ ok: true, reused: true, ...existing }, null, 2))
  process.exit(0)
}

ensureDir(RUNTIME_DIR)
const outLog = path.join(RUNTIME_DIR, "dsh-" + port + ".out.log")
const errLog = path.join(RUNTIME_DIR, "dsh-" + port + ".err.log")
for (const file of [outLog, errLog]) { try { fs.writeFileSync(file, "") } catch {} }
// Windows 上必须用 PowerShell Start-Process 起：这样进程脱离本次调用的进程树，
// 不会被上层工具的超时/取消连带杀掉（node spawn detached 在本机不保险）。
const quote = value => "'" + String(value).replace(/'/g, "''") + "'"
const psArgs = ['--profile', profile, '--port', String(port), '--no-open', '--host', '127.0.0.1']
const psCommand = [
  "Start-Process -FilePath " + quote(NODE_BIN),
  "-ArgumentList @(" + [DSH_BIN, ...psArgs].map(quote).join(', ') + ")",
  "-PassThru",
  "-RedirectStandardOutput " + quote(outLog),
  "-RedirectStandardError " + quote(errLog),
  "-WindowStyle Hidden",
  "| Select-Object -ExpandProperty Id",
].join(' ')
// PowerShell occasionally keeps the execFileSync stdout pipe open after
// Start-Process returns; give it a hard 15 s ceiling and discover the listener
// PID from netstat instead of failing the whole run.
function listenerPid() {
  try {
    const rows = execFileSync('cmd.exe', ['/d', '/s', '/c', 'netstat -ano -p tcp'], { encoding: 'utf8' })
    for (const line of rows.split(/\r?\n/)) {
      const m = /^\s*TCP\s+\S+:(\d+)\s+\S+\s+LISTENING\s+(\d+)\s*$/i.exec(line)
      if (m && Number(m[1]) === port) return Number(m[2])
    }
  } catch {}
  return 0
}
let pid = 0
try {
  pid = Number(execFileSync('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', psCommand], { encoding: 'utf8', timeout: 15000, env: { ...process.env, DSH_PROFILE: profile } }).trim())
} catch {
  // Start-Process already launched the detached server; find it below.
}
if (!Number.isInteger(pid) || pid <= 0) {
  for (let attempt = 0; attempt < 10 && !pid; attempt += 1) {
    await sleep(500)
    pid = listenerPid()
  }
}

const startedAt = new Date().toISOString()
const deadline = Date.now() + 120000
let url = null
let listening = false
// 启动日志里带 token 的 URL 只在 listen 成功后打印，它才是权威的“起来了”信号；
// 端口探测在 Windows 上会被 TIME_WAIT/bind 竞争误判，不能当唯一判据。
while (Date.now() < deadline) {
  await sleep(700)
  const text = fs.existsSync(outLog) ? fs.readFileSync(outLog, 'utf8') : ''
  const match = /https?:\/\/\S+/.exec(text)
  if (match) {
    url = match[0]
    // 端口 + 启动日志里的 token URL 双重确认；不要用 fetch()——DSH 的
    // 401 challenge 在个别 undici 版本里会把无 body 的探测挂住。
    listening = await portOpen(port)
    if (listening) break
  }
  if (!pidAlive(pid)) break
}

const stdoutTail = fs.existsSync(outLog) ? fs.readFileSync(outLog, "utf8").slice(-4000) : ""
const stderrTail = fs.existsSync(errLog) ? fs.readFileSync(errLog, "utf8").slice(-4000) : ""
if (!listening || !url) {
  process.stderr.write("[start] failed to boot dsh web on " + port + "\n");
  process.stderr.write("--- stdout ---\n" + stdoutTail + "\n");
  process.stderr.write("--- stderr ---\n" + stderrTail + "\n");
  console.error(JSON.stringify({ ok: false, port, profile, pid, listening, url, stdoutTail, stderrTail }, null, 2));
  try { process.kill(pid) } catch {}
  process.exit(1)
}

const record = writeServer(port, {
  pid,
  port,
  profile,
  url,
  origin: "http://127.0.0.1:" + port,
  token: (new URL(url).searchParams.get("token")) || null,
  outLog,
  errLog,
  startedAt,
})
process.stdout.write("[start] dsh web up: " + url + " (pid " + pid + ")\n")
console.log(JSON.stringify({ ok: true, pid, port, profile, url, outLog, errLog, record }, null, 2))
