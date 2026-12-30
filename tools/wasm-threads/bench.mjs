#!/usr/bin/env node
// Measures how much faster work gets with more threads, at several widths of the pool and next to the
// same work built for the single-threaded target:
//
//   compute    `threads_bench` of programs/bench.blood: only arithmetic, nothing shared
//   allocate   `threads_churn` of programs/programs.blood: eight tasks that build and free vectors and strings
//   small      `threads_bench_blocks` of programs/bench.blood: eight tasks that only take and free blocks of
//              64 bytes, which each thread keeps some of
//   large      the same with blocks of 8 KiB, which no thread keeps: every step takes the lock of the heap
//
//   node tools/wasm-threads/bench.mjs                                       # builds both modules
//   node tools/wasm-threads/bench.mjs --module threads.wasm --single single.wasm --widths 1,2,4
//
// It checks the result of every run, but no time: a slow machine is not a failure. Every row has a
// process of its own. Its first run is left out, because the runtime still optimizes the code then.

import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { build } from './build.mjs'
import { PROGRAMS } from './expected.mjs'
import { openThreads } from './js/threads.mjs'

const SELF = fileURLToPath(import.meta.url)
const THREADS = 'wasm32-unknown-unknown-threads'
const SINGLE = 'wasm32-unknown-unknown'
// What `threads_bench` returns for this size; for another one, all rows have to agree.
const DEFAULT_SIZE = 1000
const DEFAULT_RESULT = 126716348n
// `count` blocks of `bytes` bytes, 8 of which `std` adds itself.
const blocks = (bytes, count) => ({ name: 'threads_bench_blocks', args: [bytes - 8, count], want: (BigInt(count) * BigInt(count - 1)) / 2n })
const WORKLOADS = {
  compute: ({ size }) => ({ name: 'threads_bench', args: [size], want: size === DEFAULT_SIZE ? DEFAULT_RESULT : undefined }),
  allocate: () => ({ name: 'threads_churn', args: [], want: PROGRAMS.threads_churn.threads }),
  small: () => blocks(64, 8_000_000),
  large: () => blocks(8192, 800_000),
}

const CORES = navigator.hardwareConcurrency
const USAGE = `usage: bench.mjs [options]
  --module FILE    a build of thread-programs for ${THREADS} (default: build it with $BLOOD)
  --single FILE    a build of it for ${SINGLE} (default: build it with $BLOOD)
  --workload LIST  what to run: ${Object.keys(WORKLOADS).join(', ')} (default: all)
  --runtime LIST   commands to run it under (default: node,bun)
  --widths LIST    widths of the pool (default: 1, 2, 4 and the hardware threads if there are more)
  --runs N         measured runs per row (default: 10)
  --size N         points per side of the square that \`compute\` works on (default: ${DEFAULT_SIZE})`

// ── One row, in its own process ─────────────────────────────────────────────────────────────────

async function runRow({ module, name, args, width, runs }) {
  const bytes = readFileSync(module)
  let call
  if (width === 0) {
    const { instance } = await WebAssembly.instantiate(bytes, {})
    instance.exports.__wasm_call_ctors?.()
    call = async () => instance.exports[name](...args)
  } else {
    const program = await openThreads(bytes, { width })
    call = () => program.call(name, ...args)
  }
  const times = []
  const results = new Set()
  for (let run = 0; run <= runs; run++) {
    const start = performance.now()
    results.add(String(BigInt.asUintN(64, await call())))
    if (run > 0) times.push(performance.now() - start)
  }
  console.log(JSON.stringify({ times, results: [...results] }))
  process.exit()
}

// ── The parent ──────────────────────────────────────────────────────────────────────────────────

function measure(runtime, job) {
  const child = spawnSync(runtime, [SELF, '--row', JSON.stringify(job)], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] })
  if (child.status !== 0) throw new Error(`${runtime} at width ${job.width}: ${child.error?.message ?? `exit ${child.status ?? child.signal}`}`)
  const { times, results } = JSON.parse(child.stdout)
  times.sort((a, b) => a - b)
  const middle = times.length >> 1
  const median = times.length % 2 ? times[middle] : (times[middle - 1] + times[middle]) / 2
  return { best: times[0], median, results }
}

function options(argv) {
  const string = { type: 'string' }
  const { values } = parseArgs({
    args: argv,
    options: { module: string, single: string, workload: string, runtime: string, widths: string, runs: string, size: string, help: { type: 'boolean', short: 'h' } },
  })
  const numbers = (name, fallback) => {
    if (values[name] === undefined) return fallback
    const list = values[name].split(',')
    if (list.some((n) => !/^[1-9]\d{0,8}$/.test(n))) throw new Error(`--${name} takes whole numbers above 0, not ${values[name]}`)
    return list.map(Number)
  }
  for (const name of ['module', 'single']) {
    if (values[name] !== undefined && !existsSync(values[name])) throw new Error(`${values[name]} does not exist`)
  }
  const workloads = values.workload?.split(',') ?? Object.keys(WORKLOADS)
  for (const name of workloads) if (!Object.hasOwn(WORKLOADS, name)) throw new Error(`unknown workload ${name}`)
  return {
    module: values.module && resolve(values.module),
    single: values.single && resolve(values.single),
    workloads,
    runtimes: (values.runtime ?? 'node,bun').split(','),
    widths: numbers('widths', [...new Set([1, 2, 4, Math.max(4, CORES)])]),
    runs: numbers('runs', [10])[0],
    size: numbers('size', [DEFAULT_SIZE])[0],
    help: values.help,
  }
}

// Prints the table of one workload and returns how many of its rows had a wrong result.
function table(workload, { module, single, runtimes, widths, runs, size }) {
  const { name, args, want: known } = WORKLOADS[workload]({ size })
  console.log(`\n${workload}: ${name}(${args.join(', ')})\n`)
  console.log('| Runtime | Module | Width | Best ms | Median ms | Speed-up (best) | Speed-up (median) |')
  console.log('| --- | --- | ---: | ---: | ---: | ---: | ---: |')
  let want = known?.toString()
  let wrong = 0
  for (const runtime of runtimes) {
    let base = null
    // Width 0 stands for the module without threads.
    for (const width of [0, ...widths]) {
      const { best, median, results } = measure(runtime, { module: width === 0 ? single : module, name, args, width, runs })
      want ??= results[0]
      if (results.some((result) => result !== want)) {
        wrong++
        console.log(`WRONG: ${runtime} at width ${width} returned ${results.join(', ')}, not ${want}`)
      }
      if (width === 1) base = { best, median }
      const ratio = (key, value) => (base && width > 0 ? `${(base[key] / value).toFixed(2)}x` : '')
      const kind = width === 0 ? 'single-threaded' : 'threads'
      console.log(`| ${runtime} | ${kind} | ${width || ''} | ${best.toFixed(1)} | ${median.toFixed(1)} | ${ratio('best', best)} | ${ratio('median', median)} |`)
    }
  }
  console.log(wrong ? `\n${wrong} rows with a wrong result` : `\nevery run returned ${want}`)
  return wrong
}

function main(opts) {
  const dir = mkdtempSync(join(tmpdir(), 'wasm-threads-bench-'))
  try {
    const module = opts.module ?? join(dir, 'threads.wasm')
    const single = opts.single ?? join(dir, 'single.wasm')
    if (!opts.module) build('thread-programs', THREADS, module)
    if (!opts.single) build('thread-programs', SINGLE, single)
    console.log(`${opts.runs} runs per row, ${CORES} hardware threads`)
    let wrong = 0
    for (const workload of opts.workloads) wrong += table(workload, { ...opts, module, single })
    return wrong ? 1 : 0
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

if (process.argv[2] === '--row') await runRow(JSON.parse(process.argv[3]))
else {
  let opts
  try {
    opts = options(process.argv.slice(2))
  } catch (error) {
    console.error(`${error.message}\n${USAGE}`)
    process.exit(2)
  }
  if (opts.help) console.log(USAGE)
  else {
    try {
      process.exitCode = main(opts)
    } catch (error) {
      console.error(`error: ${error.message}`)
      process.exitCode = 1
    }
  }
}
