#!/usr/bin/env node
// Builds programs/ or memory/ for a wasm target, runs every program under the current runtime (Node or
// Bun) and compares what each returns with expected.mjs.
//
//   node tools/wasm-threads/run.mjs --target wasm32-unknown-unknown
//   node tools/wasm-threads/run.mjs --package thread-memory
//   bun  tools/wasm-threads/run.mjs --module app.wasm --only threads_churn
//
// Every program runs in a process of its own. That gives it a fresh module instance, and lets a
// watchdog end it even while wasm spins on the main thread or in a worker Bun cannot stop.
//
// A `--module` that is an executable runs as a command and has to exit with 0. It exports `_start` on
// the WASI targets and `main`, which returns the status, on the freestanding ones.

import { spawnSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { decodeTrap, formatTrap } from '../../pkg/ui/web/js/trap.js'
import { MEMORY_PROGRAMS, PROGRAMS, accepted, matches, show } from './expected.mjs'
import { openThreads } from './js/threads.mjs'

const SELF = fileURLToPath(import.meta.url)
const ROOT = fileURLToPath(new URL('../..', import.meta.url))
const RUNTIME = process.versions.bun ? `bun ${process.versions.bun}` : `node ${process.versions.node}`

// `imports` are extra import modules, in the form `openThreads` takes them.
const WASI = { wasi_snapshot_preview1: { specifier: new URL('./js/wasi.mjs', import.meta.url).href } }
const TARGETS = {
  'wasm32-unknown-unknown-threads': { threads: true, imports: {} },
  'wasm32-unknown-unknown': { threads: false, imports: {} },
  'wasm32-wasip1-threads': { threads: true, imports: WASI },
  'wasm32-wasip1': { threads: false, imports: WASI },
}

const PACKAGES = { 'thread-programs': PROGRAMS, 'thread-memory': MEMORY_PROGRAMS }
// No member of this repository's workspace: the released compiler that builds the repository refuses
// `--max-memory` in a manifest, and with it the whole workspace. Make it one once that has changed.
const OUTSIDE = { 'thread-memory': 'tools/wasm-threads/memory' }

const START = '_start'
const MAIN = 'main'
const COMMANDS = [START, MAIN]
const WORKERS_END_MS = 2000

const USAGE = `usage: run.mjs [options]
  --target TRIPLE   ${Object.keys(TARGETS).join(', ')} (default: the first)
  --package NAME    whose programs to run: ${Object.keys(PACKAGES).join(', ')} (default: the first)
  --module FILE     run this module instead of building one with $BLOOD (default: blood)
  --only NAME       run one program: ${Object.values(PACKAGES).flatMap(Object.keys).join(', ')}
  --width N         what blood.cpus() returns (default: the hardware threads, at least 2)
  --slots N         how many threads can be live besides the root (default: max(width + 4, 8))
  --timeout SECONDS how long one program may take (default: 30)`

class UsageError extends Error {}

function options(argv) {
  let values
  try {
    const string = { type: 'string' }
    values = parseArgs({
      args: argv,
      options: { target: string, package: string, module: string, only: string, width: string, slots: string, timeout: string, help: { type: 'boolean', short: 'h' } },
    }).values
  } catch (error) {
    throw new UsageError(error.message)
  }
  const number = (name, least, fallback) => {
    if (values[name] === undefined) return fallback
    const n = Number(values[name])
    if (!/^\d+$/.test(values[name]) || n < least) throw new UsageError(`--${name} must be a whole number of at least ${least}, not ${values[name]}`)
    return n
  }
  const { target = Object.keys(TARGETS)[0], package: pkg = Object.keys(PACKAGES)[0], module, only, help } = values
  if (!Object.hasOwn(TARGETS, target)) throw new UsageError(`unknown target ${target}`)
  if (!Object.hasOwn(PACKAGES, pkg)) throw new UsageError(`unknown package ${pkg}`)
  const programs = PACKAGES[pkg]
  if (only !== undefined && !Object.hasOwn(programs, only)) throw new UsageError(`${pkg} has no program ${only}`)
  if (module !== undefined && !existsSync(module)) throw new UsageError(`${module} does not exist`)
  return {
    target,
    pkg,
    module: module && resolve(module),
    names: only ? [only] : Object.keys(programs),
    width: number('width', 2, Math.max(2, navigator.hardwareConcurrency)),
    slots: number('slots', 0, undefined),
    timeoutMs: number('timeout', 1, 30) * 1000,
    help,
  }
}

// Builds in this repository's workspace, or for a package outside it in one with a copy of `std`.
function build(pkg, target, out, dir) {
  const named = process.env.BLOOD || 'blood'
  const blood = named.includes('/') ? resolve(ROOT, named) : named
  let cwd = ROOT
  if (Object.hasOwn(OUTSIDE, pkg)) {
    cwd = join(dir, 'workspace')
    mkdirSync(cwd)
    cpSync(join(ROOT, 'std'), join(cwd, 'std'), { recursive: true })
    cpSync(join(ROOT, OUTSIDE[pkg]), join(cwd, 'package'), { recursive: true })
    writeFileSync(join(cwd, 'workspace.blood'), 'Workspace { members: ["std", "package"] }\n')
  }
  const args = ['build', pkg, '--cdylib', '--target', target, '-o', out]
  const { status, signal, error } = spawnSync(blood, args, { cwd, stdio: 'inherit' })
  if (status !== 0) throw new Error(`${blood} ${args.join(' ')}: ${error?.message ?? `exit ${status ?? signal}`}`)
}

function exportedFunctions(module) {
  const exports = WebAssembly.Module.exports(new WebAssembly.Module(readFileSync(module)))
  return new Set(exports.filter((e) => e.kind === 'function').map((e) => e.name))
}

// The export that runs a module as a command, or undefined for a library.
function commandOf(exported, pkg) {
  if (exported.has(START)) return START
  return exported.has(MAIN) && !Object.keys(PACKAGES[pkg]).some((name) => exported.has(name)) ? MAIN : undefined
}

// ── One program, in its own process ─────────────────────────────────────────────────────────────

// Runs `job.name` and leaves the outcome in `job.report`: `{ ms, value }`, or `{ ms, message, trap,
// exit, tid }` when it did not return, plus `leaked` when workers outlived a failure.
async function runJob(job) {
  const { threads, imports } = TARGETS[job.target]
  const report = (outcome) => writeFileSync(job.report, JSON.stringify(outcome))
  let start = performance.now()
  let outcome
  try {
    const bytes = readFileSync(job.module)
    const program = await (threads ? openThreads(bytes, { width: job.width, slots: job.slots, imports }) : openSingle(bytes, imports))
    start = performance.now()
    const value = await program.call(job.name)
    if (job.name === START) outcome = { exit: 0 }
    else if (job.name === MAIN) outcome = { exit: Number(value) }
    else outcome = { value: typeof value === 'bigint' ? String(BigInt.asUintN(64, value)) : `${value} (${typeof value})` }
  } catch (error) {
    outcome = { message: error.message, trap: error.trap, exit: error.detail?.exit, tid: error.tid }
  }
  outcome.ms = performance.now() - start
  report(outcome)
  // After a trap or an exit the host has ended its workers, so this process has to end by itself.
  // The timer does not keep it alive; if it fires at all, a worker did.
  if (!threads || !outcome.message) process.exit()
  setTimeout(() => {
    report({ ...outcome, leaked: true })
    process.exit()
  }, WORKERS_END_MS).unref()
}

// A module without threads, instantiated right here, behind the interface `openThreads` returns.
async function openSingle(bytes, imports) {
  const module = await WebAssembly.compile(bytes)
  let instance = null
  const memory = {
    get buffer() {
      return instance.exports.memory.buffer
    },
  }
  const table = {}
  for (const [name, { specifier, options }] of Object.entries(imports)) {
    const { createImports } = await import(specifier)
    table[name] = await createImports({ module: name, memory, options, role: 'root', slot: -1 })
  }
  const missing = WebAssembly.Module.imports(module).filter((i) => table[i.module]?.[i.name] === undefined)
  if (missing.length > 0) {
    throw new Error(`the module imports what a single-threaded target does not provide: ${missing.map((i) => `${i.module}.${i.name} (${i.kind})`).join(', ')}`)
  }
  instance = new WebAssembly.Instance(module, table)
  instance.exports.__wasm_call_ctors?.()
  return {
    async call(name) {
      if (typeof instance.exports[name] !== 'function') throw new Error(`the module exports no function ${name}`)
      try {
        return instance.exports[name]()
      } catch (error) {
        if (!(error instanceof WebAssembly.RuntimeError)) throw error
        throw Object.assign(formatTrap(instance.exports, error), { trap: decodeTrap(instance.exports) })
      }
    },
  }
}

// ── The parent: runs the jobs and judges them ───────────────────────────────────────────────────

function runProgram(name, module, dir, { target, width, slots, timeoutMs }) {
  const job = { name, target, module, width, slots, report: join(dir, `${name}.json`) }
  const child = spawnSync(process.execPath, [SELF, '--job', JSON.stringify(job)], {
    stdio: ['ignore', 'inherit', 'inherit'],
    timeout: timeoutMs,
    killSignal: 'SIGKILL',
  })
  const outcome = existsSync(job.report) ? JSON.parse(readFileSync(job.report, 'utf8')) : {}
  if (child.error?.code === 'ETIMEDOUT') return { ...outcome, died: `still running after ${timeoutMs / 1000} s` }
  if (outcome.ms === undefined) return { died: `the process ended without a result (${child.error?.message ?? `exit ${child.status ?? child.signal}`})` }
  return outcome
}

// `{ want, got, ok, note }`: what to print; the note says what a correct result still lacks.
function judge(name, opts, outcome) {
  const { target, pkg, width } = opts
  const { threads } = TARGETS[target]
  const { value, message, trap, exit, tid, ms, died, leaked } = outcome
  const got = [died, value ?? message ?? (exit === undefined ? undefined : `exit ${exit}`)].filter((s) => s !== undefined).join('; ')
  const note = leaked ? 'workers still run after it' : ''
  const ended = !died && !leaked
  if (COMMANDS.includes(name)) return { want: 'exit 0', got, ok: ended && exit === 0, note }
  const { slots = Math.max(width + 4, 8) } = opts
  const right = accepted(name, { threads, width, slots })
  const want = right.map(show).join(' or ')
  const outcomeRight = right.some((expected) => matches(expected, { value, trap: trap?.kind, exit, tid }))
  const least = threads ? PACKAGES[pkg][name].threadsMinMs ?? 0 : 0
  const early = outcomeRight && ms < least
  return { want, got, ok: ended && outcomeRight && !early, note: early ? `it took less than ${least} ms` : note }
}

function main(argv) {
  const opts = options(argv)
  if (opts.help) {
    console.log(USAGE)
    return 0
  }
  const dir = mkdtempSync(join(tmpdir(), 'wasm-threads-'))
  try {
    const module = opts.module ?? join(dir, 'programs.wasm')
    if (!opts.module) build(opts.pkg, opts.target, module, dir)
    const host = TARGETS[opts.target].threads ? `, width ${opts.width}, slots ${opts.slots ?? 'default'}` : ''
    console.log(`${opts.target} on ${RUNTIME}${host}`)
    const exported = exportedFunctions(module)
    const command = commandOf(exported, opts.pkg)
    const names = command ? [command] : opts.names
    let failed = 0
    for (const name of names) {
      const outcome = exported.has(name) ? runProgram(name, module, dir, opts) : { died: `nothing: the module exports no function ${name}` }
      const { want, got, ok, note } = judge(name, opts, outcome)
      if (!ok) failed++
      const ms = outcome.ms === undefined ? '' : ` (${outcome.ms.toFixed(1)} ms)`
      console.log(`${ok ? 'ok  ' : 'FAIL'} ${name.padEnd(21)} expected ${want}, got ${got}${ms}${note && `: ${note}`}`)
    }
    console.log(`${names.length - failed} of ${names.length} passed`)
    return failed === 0 ? 0 : 1
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

if (process.argv[2] === '--job') await runJob(JSON.parse(process.argv[3]))
else {
  let code
  try {
    code = main(process.argv.slice(2))
  } catch (error) {
    console.error(error instanceof UsageError ? `${error.message}\n${USAGE}` : `error: ${error.message}`)
    code = error instanceof UsageError ? 2 : 1
  }
  process.exit(code)
}
