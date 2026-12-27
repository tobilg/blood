#!/usr/bin/env node
// Runs the programs of programs/ for longer and on more kinds of host than run.mjs does.
//
//   node tools/wasm-threads/stress.mjs matrix --module app.wasm --target wasm32-unknown-unknown-threads
//   node tools/wasm-threads/stress.mjs soak   --module app.wasm --width 4 --rounds 1000
//   node tools/wasm-threads/stress.mjs hosts  --module app.wasm --rounds 100
//
// `matrix` runs every program a few times for every width and number of slots, `soak` runs them many
// times in one host, and `hosts` opens, uses and ends many hosts in one process. Each combination
// has a process of its own, which is killed once it has been silent for `--timeout` seconds.

import { spawn } from 'node:child_process'
import { existsSync, readFileSync, writeSync } from 'node:fs'
import { resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { PROGRAMS, TRAPS, accepted } from './expected.mjs'
import { openThreads } from './js/threads.mjs'

const SELF = fileURLToPath(import.meta.url)
const WASI = { wasi_snapshot_preview1: { specifier: new URL('./js/wasi.mjs', import.meta.url).href } }
const TARGETS = { 'wasm32-unknown-unknown-threads': {}, 'wasm32-wasip1-threads': WASI }
const MODES = ['matrix', 'soak', 'hosts']
const ROUNDS = { matrix: 3, soak: 300, hosts: 100 }
const WIDTHS = [1, 2, 4, 8, 16]
const slotsFor = (width) => [...new Set([0, 1, 2, width, width + 1, width + 4, 32])].sort((a, b) => a - b)

const USAGE = `usage: stress.mjs ${MODES.join('|')} --module FILE [options]
  --target TRIPLE   ${Object.keys(TARGETS).join(', ')} (default: the first)
  --runtime LIST    commands to run it under (default: node,bun)
  --only LIST       programs to run (default: all)
  --width LIST      widths (default: ${WIDTHS} for matrix, else 4)
  --slots LIST      slots (default: 0, 1, 2, width, width + 1, width + 4 and 32 for matrix, else width + 4)
  --rounds N        rounds per combination (default: ${MODES.map((m) => `${ROUNDS[m]} for ${m}`).join(', ')})
  --jobs N          processes at once (default: 1)
  --timeout SECONDS how long a process may be silent (default: 30)
  --verbose         print a line for every program, not only for wrong ones`

// ── One combination, in its own process ─────────────────────────────────────────────────────────

const say = (event) => writeSync(1, `${JSON.stringify(event)}\n`)
const mb = (bytes) => Math.round(bytes / 1048576)

async function callOnce(program, name) {
  const start = performance.now()
  say({ start: name })
  try {
    const value = await program.call(name)
    return { name, ms: performance.now() - start, value: String(BigInt.asUintN(64, value)) }
  } catch (error) {
    return { name, ms: performance.now() - start, message: error.message, trap: error.trap?.kind, exit: error.detail?.exit }
  }
}

async function runCell({ mode, module, target, width, slots, rounds, names }) {
  const bytes = readFileSync(module)
  const calm = names.filter((name) => PROGRAMS[name].threads !== TRAPS)
  const traps = names.filter((name) => PROGRAMS[name].threads === TRAPS)
  const open = async () => {
    const start = performance.now()
    say({ start: 'openThreads' })
    const program = await openThreads(bytes, { width, slots, imports: TARGETS[target] })
    return [program, performance.now() - start]
  }
  // A program that fails ends its host, so what comes after it needs another one.
  const runIn = async (list) => {
    const [program, openMs] = await open()
    for (const name of list) {
      const outcome = await callOnce(program, name)
      say(outcome)
      if (outcome.message) break
    }
    const memory = program.memory.buffer.byteLength
    say({ start: 'terminate' })
    const start = performance.now()
    await program.terminate()
    return { openMs, endMs: performance.now() - start, memory }
  }
  const sample = (at, memory) => say({ at, memoryMb: mb(memory), rssMb: mb(process.memoryUsage.rss()) })
  if (mode === 'hosts') {
    let [openMs, endMs] = [0, 0]
    for (let round = 1; round <= rounds; round++) {
      const host = await runIn(calm)
      openMs = Math.max(openMs, host.openMs)
      endMs = Math.max(endMs, host.endMs)
      if (round === 1 || round === rounds || round % Math.ceil(rounds / 5) === 0) sample(round, host.memory)
    }
    say({ openMs, endMs })
  } else {
    const [program, openMs] = await open()
    let failed = false
    for (let round = 1; round <= rounds && !failed; round++) {
      for (const name of calm) {
        const outcome = await callOnce(program, name)
        say(outcome)
        if (outcome.message) failed = true
        if (failed) break
      }
      if (round === 1 || round === rounds || round % Math.ceil(rounds / 5) === 0) sample(round, program.memory.buffer.byteLength)
    }
    say({ start: 'terminate' })
    const start = performance.now()
    await program.terminate()
    say({ openMs, endMs: performance.now() - start })
    for (const name of traps) for (let round = 0; round < Math.min(rounds, 5); round++) await runIn([name])
  }
  // No `process.exit`: the process has to end by itself.
  say({ start: 'exit' })
}

// ── The parent ──────────────────────────────────────────────────────────────────────────────────

function runChild(job, runtime, timeoutMs) {
  return new Promise((done) => {
    const child = spawn(runtime, [SELF, '--cell', JSON.stringify(job)], { stdio: ['ignore', 'pipe', 'pipe'] })
    const cell = { outcomes: [], samples: [], hosts: {}, last: 'start-up', stderr: '' }
    let timer
    const alive = () => {
      clearTimeout(timer)
      timer = setTimeout(() => {
        cell.died = `silent for ${timeoutMs / 1000} s in ${cell.last}`
        child.kill('SIGKILL')
      }, timeoutMs)
    }
    alive()
    child.stderr.on('data', (chunk) => (cell.stderr = (cell.stderr + chunk).slice(-2000)))
    child.on('error', (error) => (cell.died = error.message))
    createInterface({ input: child.stdout }).on('line', (line) => {
      alive()
      let event
      try {
        event = JSON.parse(line)
      } catch {
        return
      }
      if (event.start) {
        cell.last = event.start
        cell.exiting = event.start === 'exit' ? performance.now() : undefined
      } else if (event.name) cell.outcomes.push(event)
      else if (event.at) cell.samples.push(event)
      else cell.hosts = event
    })
    child.on('close', (status, signal) => {
      clearTimeout(timer)
      if (!cell.died && (status !== 0 || cell.last !== 'exit')) cell.died = `ended with ${signal ?? status} in ${cell.last}`
      cell.exitMs = cell.exiting && performance.now() - cell.exiting
      done(cell)
    })
  })
}

// `right`, `scarce` (right only because the host has few slots) or `WRONG`.
function verdict(name, { value, trap, exit, ms }, { width, slots }) {
  const [usual, ...others] = accepted(name, { threads: true, width, slots })
  if (usual === TRAPS) return trap !== undefined || exit === 101 ? 'right' : 'WRONG'
  if (value === String(usual)) return ms < (PROGRAMS[name].threadsMinMs ?? 0) ? 'WRONG' : 'right'
  return others.some((other) => value === String(other)) ? 'scarce' : 'WRONG'
}

const quantile = (sorted, q) => sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))]

function report(cell, job, label, verbose) {
  let wrong = cell.died ? 1 : 0
  const lines = []
  for (const name of job.names) {
    const outcomes = cell.outcomes.filter((o) => o.name === name)
    if (outcomes.length === 0) continue
    const counts = { right: 0, scarce: 0, WRONG: 0 }
    const seen = new Set()
    for (const outcome of outcomes) {
      const judged = verdict(name, outcome, job)
      counts[judged]++
      if (judged !== 'right') seen.add(outcome.value ?? outcome.message)
    }
    wrong += counts.WRONG
    const ms = outcomes.map((o) => o.ms).sort((a, b) => a - b)
    if (!verbose && counts.right === outcomes.length) continue
    const tally = Object.entries(counts).filter(([, n]) => n > 0).map(([k, n]) => `${n} ${k}`).join(', ')
    lines.push(`    ${name.padEnd(24)} ${tally}; ms p50 ${quantile(ms, 0.5).toFixed(1)} p99 ${quantile(ms, 0.99).toFixed(1)} max ${ms.at(-1).toFixed(1)}${seen.size ? `; got ${[...seen].join(' | ')}` : ''}`)
  }
  const { openMs = 0, endMs = 0 } = cell.hosts
  const memory = cell.samples.map((s) => `${s.at}:${s.memoryMb}/${s.rssMb}`).join(' ')
  console.log(`${wrong ? 'FAIL' : 'ok  '} ${label}: open ${openMs.toFixed(0)} ms, end ${endMs.toFixed(0)} ms, exit ${(cell.exitMs ?? 0).toFixed(0)} ms; round:memory/RSS MB ${memory}${cell.died ? `; ${cell.died}` : ''}`)
  for (const line of lines) console.log(line)
  if (wrong && cell.stderr) console.log(cell.stderr.replace(/^/gm, '    | '))
  return wrong
}

async function main(argv) {
  const string = { type: 'string' }
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: { module: string, target: string, runtime: string, only: string, width: string, slots: string, rounds: string, jobs: string, timeout: string, verbose: { type: 'boolean' }, help: { type: 'boolean', short: 'h' } },
  })
  if (values.help) {
    console.log(USAGE)
    return 0
  }
  const [mode] = positionals
  const { module, target = Object.keys(TARGETS)[0] } = values
  const names = values.only?.split(',') ?? Object.keys(PROGRAMS)
  const list = (name) => {
    const found = values[name]?.split(',')
    if (found?.some((n) => !/^\d+$/.test(n))) throw new Error(`--${name} takes whole numbers, not ${values[name]}`)
    return found?.map(Number)
  }
  if (positionals.length !== 1 || !MODES.includes(mode)) throw new Error('name one mode')
  if (!module || !existsSync(module)) throw new Error('--module must name a built module')
  if (!Object.hasOwn(TARGETS, target)) throw new Error(`unknown target ${target}`)
  for (const name of names) if (!Object.hasOwn(PROGRAMS, name)) throw new Error(`unknown program ${name}`)
  const [rounds = ROUNDS[mode]] = list('rounds') ?? []
  const [jobs = 1] = list('jobs') ?? []
  const [timeout = 30] = list('timeout') ?? []
  const cells = []
  for (const runtime of (values.runtime ?? 'node,bun').split(',')) {
    for (const width of list('width') ?? (mode === 'matrix' ? WIDTHS : [4])) {
      for (const slots of list('slots') ?? (mode === 'matrix' ? slotsFor(width) : [width + 4])) {
        cells.push({ runtime, job: { mode, module: resolve(module), target, width, slots, rounds, names } })
      }
    }
  }
  let failed = 0
  const queue = [...cells]
  const next = async () => {
    for (let cell; (cell = queue.shift()); ) {
      const { runtime, job } = cell
      const result = await runChild(job, runtime, timeout * 1000)
      if (report(result, job, `${runtime} width ${job.width} slots ${job.slots}`, values.verbose) > 0) failed++
    }
  }
  await Promise.all(Array.from({ length: Math.max(1, jobs) }, next))
  console.log(`${cells.length - failed} of ${cells.length} combinations passed`)
  return failed === 0 ? 0 : 1
}

if (process.argv[2] === '--cell') await runCell(JSON.parse(process.argv[3]))
else {
  let code
  try {
    code = await main(process.argv.slice(2))
  } catch (error) {
    console.error(`${error.message}\n${USAGE}`)
    code = 2
  }
  process.exit(code)
}
