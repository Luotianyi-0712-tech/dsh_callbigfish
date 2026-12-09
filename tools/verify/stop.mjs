#!/usr/bin/env node
/**
 * ⑤ 收尾：只关自己起的东西。
 *
 * 安全规则（写死，不接受参数放宽）：
 *  - 端口属于用户服务（3082/8446/3080/8080）直接拒绝；
 *  - 只杀命令行里同时含 --profile <profile> 和 --port <port> 的 node 进程；
 *  - Chrome 只杀命令行里含本脚本 --chrome-dir 的进程（独立 user-data-dir）。
 *
 * 用法：node tools/verify/stop.mjs [--port 3099] [--profile ffverify] [--chrome-dir <dir>]
 */
import { execFileSync } from 'node:child_process'
import { PORT, PROFILE, FORBIDDEN_PORTS, readServer, sleep } from './lib/config.mjs'

const argv = process.argv.slice(2)
const argOf = (name, fallback) => { const index = argv.indexOf("--" + name); return index >= 0 ? argv[index + 1] : fallback }
const port = Number(argOf("port", PORT))
const profile = argOf("profile", PROFILE)
const chromeDir = argOf("chrome-dir", null)

if (FORBIDDEN_PORTS.includes(port)) {
  console.error("[stop] refuse: port " + port + " is a user-facing DSH port")
  process.exit(1)
}

function ps(command) {
  try {
    return execFileSync("powershell.exe", ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", command], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim()
  } catch (error) {
    return String((error && error.stdout) || "").trim()
  }
}

function commandLineOf(pid) {
  return ps("(Get-CimInstance Win32_Process -Filter \"ProcessId=" + pid + "\" -ErrorAction SilentlyContinue).CommandLine")
}

function alive(pid) { try { process.kill(pid, 0); return true } catch { return false } }

const result = { stopped: [], skipped: [], warnings: [] }

// 1) DSH web：优先按 .runtime/server-<port>.json 的 PID；再兜底按命令行匹配。
const server = readServer(port)
const candidates = new Set()
if (server && server.pid) candidates.add(Number(server.pid))
// 记录的 PID 可能已经死了（上次被中断），此时必须按命令行兜底扫描。
if (candidates.size === 0 || ![...candidates].some(pid => alive(pid))) {
  const listed = ps("Get-CimInstance Win32_Process -Filter \"Name='node.exe'\" | Where-Object { $_.CommandLine -match '--port " + port + "' -and $_.CommandLine -match '" + profile + "' } | Select-Object -ExpandProperty ProcessId")
  for (const line of listed.split(/\r?\n/)) { const pid = Number(line.trim()); if (pid) candidates.add(pid) }
}

for (const pid of candidates) {
  if (!pid || !alive(pid)) { result.skipped.push({ kind: "dsh", pid, reason: "not-running" }); continue }
  const command = commandLineOf(pid)
  const matches = command.includes("--port " + port) && command.includes(profile) && command.includes("bin.js")
  if (!matches) { result.warnings.push("pid " + pid + " command line does not match profile/port; not killed: " + command.slice(0, 200)); continue }
  try { process.kill(pid); result.stopped.push({ kind: "dsh", pid, port, profile }) } catch (error) { result.warnings.push("kill " + pid + " failed: " + String(error)) }
}
await sleep(1200)

// 2) 验收用 Chrome：只按 user-data-dir 精确匹配。
if (chromeDir) {
  const listed = ps("Get-CimInstance Win32_Process -Filter \"Name='chrome.exe'\" | Where-Object { $_.CommandLine -like '*" + chromeDir + "*' } | Select-Object -ExpandProperty ProcessId")
  const pids = listed.split(/\r?\n/).map(line => Number(line.trim())).filter(Boolean)
  for (const pid of pids) {
    try { process.kill(pid); result.stopped.push({ kind: "chrome", pid }) } catch (error) { result.warnings.push("kill chrome " + pid + " failed: " + String(error)) }
  }
  if (pids.length === 0) result.skipped.push({ kind: "chrome", reason: "no-process-with-user-data-dir" })
}

console.log(JSON.stringify(result, null, 2))
