#!/usr/bin/env node
// Everything CI checks of this directory, in one command that does the same on a developer's machine:
//
//   BLOOD=/path/to/blood node tools/wasm-threads/ci.mjs
//
// It builds every module once, with $BLOOD (default: blood), and runs both self-tests, all programs of
// programs/ and memory/, a short stress run and the workloads of bench.mjs, each under Node and Bun.
// A failure stops nothing: the last lines give the result of every step, and the exit code is 1 if one
// failed. Needs `node` and `bun` on the PATH, and clang and wasm-ld as selftest.mjs does.

import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from './build.mjs'

const SINGLE = ['wasm32-unknown-unknown', 'wasm32-wasip1']
const THREADS = ['wasm32-unknown-unknown-threads', 'wasm32-wasip1-threads']
// The packages, and the targets each is built and run for.
const PACKAGES = { 'thread-programs': [...SINGLE, ...THREADS], 'thread-memory': THREADS }
// Hosts without threads, with fewer than a program wants, and with enough.
const STRESS = ['--width', '2,4', '--slots', '0,2,8', '--rounds', '1', '--jobs', '4']
// All widths have to give the same result; no time is a failure.
const BENCH = ['--runs', '1', '--size', '200']
// Longer than any step should take on a slow machine. The tools stop a program that hangs themselves.
const STEP_TIMEOUT_MS = 10 * 60_000

const results = []

// Runs `body`, which throws when the step fails, and notes how it went.
function step(name, body) {
  console.log(`\n== ${name}`)
  const start = performance.now()
  let error
  try {
    body()
  } catch (thrown) {
    error = thrown.message
    console.log(error)
  }
  results.push({ name, error, seconds: (performance.now() - start) / 1000 })
}

// A step that runs one of this directory's tools under `runtime`.
function run(name, runtime, tool, ...args) {
  step(name, () => {
    const command = [fileURLToPath(new URL(tool, import.meta.url)), ...args]
    const { status, signal, error } = spawnSync(runtime, command, { stdio: 'inherit', timeout: STEP_TIMEOUT_MS, killSignal: 'SIGKILL' })
    if (status !== 0) throw new Error(error?.message ?? `exit ${status ?? signal}`)
  })
}

const dir = mkdtempSync(join(tmpdir(), 'wasm-threads-ci-'))
const moduleOf = (pkg, target) => join(dir, `${pkg}-${target}.wasm`)
try {
  run('selftest', 'node', 'selftest.mjs')
  run('wasi-selftest', 'node', 'wasi-selftest.mjs')
  for (const [pkg, targets] of Object.entries(PACKAGES)) {
    for (const target of targets) {
      const module = moduleOf(pkg, target)
      step(`build ${pkg} for ${target}`, () => build(pkg, target, module))
      for (const runtime of ['node', 'bun']) run(`run ${pkg} for ${target} under ${runtime}`, runtime, 'run.mjs', '--package', pkg, '--target', target, '--module', module)
    }
  }
  for (const target of THREADS) run(`stress ${target}`, 'node', 'stress.mjs', 'matrix', '--target', target, '--module', moduleOf('thread-programs', target), ...STRESS)
  const [threads, single] = [THREADS[0], SINGLE[0]].map((target) => moduleOf('thread-programs', target))
  run('bench, for its results only', 'node', 'bench.mjs', '--module', threads, '--single', single, ...BENCH)
} finally {
  rmSync(dir, { recursive: true, force: true })
}

console.log('\n== summary')
for (const { name, error, seconds } of results) console.log(`${error ? 'FAIL' : 'ok  '} ${seconds.toFixed(0).padStart(4)} s  ${name}${error ? `: ${error}` : ''}`)
const failed = results.filter(({ error }) => error).length
console.log(`${results.length - failed} of ${results.length} steps passed`)
process.exit(failed === 0 ? 0 : 1)
