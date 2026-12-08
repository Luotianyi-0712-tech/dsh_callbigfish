#!/usr/bin/env node
// Run every plugin test file in its own Node process, in filename order.
// Exists because `node --test test/*.test.mjs` also picks up plain scripts and
// because `npm test` used to run only p6-contract. Fail fast, print a summary.
import { readdirSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const testDir = path.resolve(here, '..', 'test')
const files = readdirSync(testDir).filter(name => name.endsWith('.test.mjs')).sort()
let failed = 0
const started = Date.now()
for (const file of files) {
  const at = Date.now()
  const result = spawnSync(process.execPath, [path.join(testDir, file)], { stdio: 'inherit' })
  const ms = Date.now() - at
  if (result.status !== 0) {
    failed += 1
    console.error(`FAIL ${file} (${ms} ms)`)
  } else {
    console.log(`ok   ${file} (${ms} ms)`)
  }
}
console.log(`\n${files.length - failed}/${files.length} test files passed in ${Date.now() - started} ms`)
process.exit(failed ? 1 : 0)
