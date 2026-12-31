#!/usr/bin/env node
// Tests the thread host in js/ against fixture.c, under Node and Bun. Needs clang and wasm-ld with
// wasm32 support ($CC and $WASM_LD override them).
//
//   node tools/wasm-threads/selftest.mjs            # both runtimes
//   node tools/wasm-threads/selftest.mjs bun        # one of them
//
// Every case runs in a process of its own that has to end by itself: a worker left running, or a
// thread nobody can wake, shows up as a timeout.

import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isMainThread } from 'node:worker_threads'
import { memoryImport } from './js/limits.mjs'
import { openThreads } from './js/threads.mjs'

const SELF = fileURLToPath(import.meta.url)
const HERE = fileURLToPath(new URL('.', import.meta.url))
const TIMEOUT_MS = 20_000
const MAX_PAGES = 1024

// The workers import this file for the fixture's `extra` module.
export async function createImports({ module, options, memory, role, slot }) {
  if (module !== 'extra' || !(memory.buffer instanceof SharedArrayBuffer)) throw new Error('wrong context')
  if ((role === 'root') !== (slot === -1)) throw new Error(`role ${role} in slot ${slot}`)
  return {
    scale(value) {
      if (value === 13) throw Object.assign(new Error('unlucky'), { detail: { status: 13 } })
      return value * options.factor
    },
  }
}

const extra = { extra: { specifier: import.meta.url, options: { factor: 3 } } }
const open = (bytes, options) => openThreads(bytes, { imports: extra, ...options })

function equal(actual, expected, what) {
  if (!Object.is(actual, expected)) throw new Error(`${what}: got ${actual}, want ${expected}`)
}

function check(condition, what) {
  if (!condition) throw new Error(what)
}

async function rejection(promise, what) {
  try {
    await promise
  } catch (error) {
    return error
  }
  throw new Error(`${what} did not reject`)
}

async function terminatedWhileHung(bytes, spinning) {
  const p = await open(bytes, { slots: 4 })
  const hung = rejection(p.call('hang', spinning), 'the hung call')
  await new Promise((done) => setTimeout(done, 100))
  await p.terminate()
  check((await hung).message.includes('terminated'), 'the hung call has the wrong reason')
  check((await rejection(p.call('cpus'), 'a later call')).message.includes('terminated'), 'a later call has the wrong reason')
  await p.terminate()
}

// Runs `body` with a program that is terminated afterwards, whatever happens.
async function using(bytes, options, body) {
  const program = await open(bytes, options)
  try {
    await body(program)
  } finally {
    await program.terminate()
  }
}

const section = (id, body) => [id, body.length, ...body]
const wasm = (...sections) => new Uint8Array([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0, ...sections.flat()])
const text = (s) => [s.length, ...Buffer.from(s)]

const CASES = {
  'shared counter: 8 threads x 20000 adds, 5 rounds': (bytes) =>
    using(bytes, { width: 4, slots: 8 }, async (p) => {
      equal(await p.call('sum', 8, 20000, 5), 800000, 'sum')
      equal(await p.call('ctor_runs'), 1, 'constructor runs')
    }),

  'thread-locals: a copy per thread, the root keeps its own': (bytes) =>
    using(bytes, { slots: 8 }, async (p) => {
      equal(await p.call('tls', 8), 0, 'first pass')
      equal(await p.call('tls', 8), 0, 'second pass')
    }),

  'rendezvous of two threads': (bytes) =>
    using(bytes, { slots: 2 }, async (p) => {
      equal(await p.call('rendezvous'), 1, 'rendezvous')
    }),

  'a thread spawns while the root is blocked': (bytes) =>
    using(bytes, { slots: 2 }, async (p) => {
      equal(await p.call('nested', 500), 500, 'nested')
    }),

  'slots: extras are refused, finished threads give theirs back': (bytes) =>
    using(bytes, { slots: 4 }, async (p) => {
      equal(await p.call('exhaust', 7), 3, 'refused of 7')
      equal(await p.call('exhaust', 4), 0, 'refused of 4')
      equal(await p.call('sum', 4, 10, 200), 8000, '200 rounds on full slots')
    }),

  'no slots: every spawn is refused': (bytes) =>
    using(bytes, { slots: 0 }, async (p) => {
      equal(await p.call('exhaust', 2), 2, 'refused of 2')
    }),

  'a trap in a thread rejects the call and ends the program': async (bytes) => {
    const p = await open(bytes, { slots: 4 })
    const [error, queued] = await Promise.all([
      rejection(p.call('trap_in_thread'), 'the call'),
      rejection(p.call('cpus'), 'the call queued behind it'),
    ])
    equal(error.name, 'ThreadsError', 'error name')
    equal(error.trap?.kind, 3, 'trap kind')
    equal(error.trap?.exprId, 41, 'trap expression')
    equal(error.trap?.fn, 'fixture.boom', 'trap function')
    check(error.tid > 0, `the trap is blamed on thread ${error.tid}`)
    check(error.message.startsWith('Blood Wasm trap kind=3 expr=41 in fixture.boom'), error.message)
    equal(queued, error, 'the queued call fails for the same reason')
    equal(await rejection(p.call('cpus'), 'a later call'), error, 'a later call fails for the same reason')
    // No terminate(): the trap alone must let the process end.
  },

  'a trap in the root rejects the call and ends the program': async (bytes) => {
    const p = await open(bytes, { slots: 2 })
    const error = await rejection(p.call('trap_in_root'), 'the call')
    equal(error.trap?.exprId, 42, 'trap record')
    equal(error.tid, 0, 'thread')
  },

  'clocks: monotonic, one clock for all threads, the wall clock, 20 ms wait': (bytes) =>
    using(bytes, { width: 3, slots: 5 }, async (p) => {
      equal(await p.call('cpus'), 3, 'cpus')
      equal(await p.call('threads_max'), 5, 'threads_max')
      equal(await p.call('monotonic', 20000), 1, 'monotonic')
      for (let i = 0; i < 50; i++) equal(await p.call('one_clock'), 1, 'a reading on another thread')
      const before = Date.now()
      const wall = Number((await p.call('wall')) / 1_000_000n)
      check(wall >= before && wall <= Date.now(), `the wall clock says ${wall} at ${before}`)
      const waited = Number(await p.call('timed_wait', 20_000_000n)) / 1e6
      check(waited >= 19 && waited < 500, `a 20 ms wait took ${waited} ms`)
    }),

  'memory grown by a thread is visible everywhere': (bytes) =>
    using(bytes, { slots: 1 }, async (p) => {
      const before = p.memory.buffer.byteLength
      const at = await p.call('grow_in_thread', 3)
      check(at > 0, 'the root does not see the new pages')
      equal(p.memory.buffer.byteLength, before + 3 * 65536, 'byteLength in JS')
      equal(new DataView(p.memory.buffer).getInt32(at, true), 0x600d, 'value in JS')
    }),

  'terminate() ends blocked threads': (bytes) => terminatedWhileHung(bytes, 0),

  'terminate() returns when a thread never stops running': async (bytes) => {
    await terminatedWhileHung(bytes, 1)
    if (process.versions.bun) process.exit() // See TERMINATE_MS in js/threads.mjs.
  },

  'extra imports reach every worker': async (bytes) => {
    await using(bytes, { slots: 1 }, async (p) => {
      equal(await p.call('scale_twice', 5), 45, 'scale')
      const error = await rejection(p.call('scale_twice', 13), 'a throwing import')
      equal(error.detail?.status, 13, 'detail')
      equal(error.trap, null, 'trap record')
    })
  },

  'modules that do not fit are refused with a reason': async (bytes) => {
    const limits = memoryImport(bytes)
    equal(limits.maximum, MAX_PAGES, 'maximum')
    equal(limits.shared, true, 'shared')
    const refused = async (module, reason, options) => {
      const error = await rejection(open(module, options), reason)
      check(error.message.includes(reason), `want "${reason}", got "${error.message}"`)
    }
    const memory = (...parts) => wasm(section(2, [1, ...text('env'), ...text('memory'), 2, ...parts]))
    await refused(new Uint8Array(3), 'not a wasm binary')
    await refused(wasm(), 'imports no memory')
    await refused(memory(0, 1), 'not shared')
    await refused(memory(1, 1, 2), 'not shared')
    await refused(wasm(section(2, [1, ...text('x'), ...text('m'), 2, 3, 1, 1])), 'x.m, not env.memory')
    await refused(bytes, 'extra.scale (function)', { imports: {} })
    await refused(bytes, 'needs a module specifier', { imports: { extra: { scale() {} } } })
    await refused(bytes, 'does not export createImports', { imports: { extra: { specifier: new URL('./js/limits.mjs', import.meta.url) } } })
    await refused(bytes, 'width must be', { width: 0 })
    // Limits behind every other kind of import, with a two-byte LEB128 maximum.
    const last = wasm(section(2, [5, ...text('a'), ...text('f'), 0, 0, ...text('a'), ...text('t'), 1, 0x70, 1, 0, 9, ...text('a'), ...text('g'), 3, 0x7f, 1, ...text('a'), ...text('e'), 4, 0, 0, ...text('env'), ...text('memory'), 2, 3, 17, 0x80, 0x08]))
    equal(JSON.stringify(memoryImport(last)), JSON.stringify({ module: 'env', name: 'memory', initial: 17, maximum: 1024, shared: true, is64: false }), 'limits')
  },
}

function buildFixture(dir) {
  const object = join(dir, 'fixture.o')
  const module = join(dir, 'fixture.wasm')
  const run = (command, args) => execFileSync(command, args, { stdio: 'inherit' })
  run(process.env.CC || 'clang', ['--target=wasm32-unknown-unknown', '-matomics', '-mbulk-memory', '-O1', '-nostdlib', '-Wall', '-Werror', '-c', join(HERE, 'fixture.c'), '-o', object])
  run(process.env.WASM_LD || 'wasm-ld', ['--no-entry', '--shared-memory', '--import-memory', '--export-memory', `--max-memory=${MAX_PAGES * 65536}`, '-z', 'stack-size=65536', '--export=__wasm_call_ctors', object, '-o', module])
  return module
}

function runAll(runtimes) {
  const dir = mkdtempSync(join(tmpdir(), 'wasm-threads-'))
  let failed = 0
  try {
    const module = buildFixture(dir)
    for (const runtime of runtimes) {
      for (const name of Object.keys(CASES)) {
        const start = performance.now()
        const child = spawnSync(runtime, [SELF, '--case', name, module], { encoding: 'utf8', timeout: TIMEOUT_MS, killSignal: 'SIGKILL' })
        const ms = Math.round(performance.now() - start)
        const why = child.error?.code === 'ETIMEDOUT' ? `still running after ${TIMEOUT_MS} ms` : child.error?.message ?? (child.status === 0 ? null : `exit ${child.status ?? child.signal}`)
        console.log(`${why ? 'FAIL' : 'ok  '} ${runtime} ${name} (${ms} ms)${why ? `: ${why}` : ''}`)
        if (why) {
          failed++
          process.stdout.write(child.stdout + child.stderr)
        }
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
  const total = runtimes.length * Object.keys(CASES).length
  console.log(`${total - failed} of ${total} passed`)
  process.exitCode = failed === 0 ? 0 : 1
}

if (isMainThread) {
  const args = process.argv.slice(2)
  if (args[0] === '--case') {
    // A failure sets the exit code and nothing more, so that a leaked worker still shows.
    await CASES[args[1]](readFileSync(args[2])).catch((error) => {
      console.error(error)
      process.exitCode = 1
    })
  } else runAll(args.length > 0 ? args : ['node', 'bun'])
}
