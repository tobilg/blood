#!/usr/bin/env node
// Tests js/wasi.mjs against a module written in C, under Node and Bun: once as a single instance
// and once in the thread host. Needs the same tools as selftest.mjs.
//
//   node tools/wasm-threads/wasi-selftest.mjs            # both runtimes
//   node tools/wasm-threads/wasi-selftest.mjs bun        # one of them

import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { openThreads } from './js/threads.mjs'
import { createImports } from './js/wasi.mjs'

const SELF = fileURLToPath(import.meta.url)
const HERE = fileURLToPath(new URL('.', import.meta.url))
const options = { args: ['app', 'é'], env: { HOME: '/' } }

// `check` returns the line of the first check that fails, or 0. With THREADS, the exports run on
// spawned threads, which come from the other fixture.
const SOURCE = String.raw`
#ifdef THREADS
#include "fixture.c"
#else
typedef int i32;
typedef unsigned u32;
typedef long long i64;
typedef unsigned char u8;
#define IMPORT(module, name) __attribute__((import_module(module), import_name(name)))
#define EXPORT(name) __attribute__((export_name(name)))
#endif
#define WASI(name) IMPORT("wasi_snapshot_preview1", #name) i32 name
typedef struct { const void *at; u32 len; } Iov;
WASI(fd_write)(i32 fd, const Iov *iovs, u32 count, u32 *written);
WASI(fd_read)(i32 fd, const Iov *iovs, u32 count, u32 *read);
WASI(fd_close)(i32 fd);
WASI(fd_seek)(i32 fd, i64 offset, i32 whence, i64 *at);
WASI(fd_fdstat_get)(i32 fd, u8 *stat);
WASI(fd_prestat_get)(i32 fd, void *prestat);
WASI(clock_time_get)(i32 id, i64 precision, i64 *time);
WASI(random_get)(void *at, u32 len);
WASI(args_sizes_get)(u32 *count, u32 *size);
WASI(args_get)(u8 **argv, u8 *buffer);
WASI(environ_sizes_get)(u32 *count, u32 *size);
WASI(environ_get)(u8 **environ, u8 *buffer);
IMPORT("wasi_snapshot_preview1", "proc_exit") _Noreturn void proc_exit(i32 status);

static i32 same(const u8 *a, const char *b, u32 len) {
  while (len--) if (*a++ != (u8)*b++) return 0;
  return 1;
}

static u8 noise[70000];
#define CHECK(ok) if (!(ok)) return __LINE__

static i32 check(void) {
  u32 n = 9, size = 0;
  Iov two[2] = {{"one ", 4}, {"two\n", 4}};
  CHECK(fd_write(1, two, 2, &n) == 0 && n == 8);
  CHECK(fd_write(2, two, 1, &n) == 0 && n == 4);
  CHECK(fd_write(3, two, 1, &n) == 8);
  CHECK(fd_read(0, two, 1, &n) == 0 && n == 0);
  CHECK(fd_read(1, two, 1, &n) == 8);

  // The bytes and the count are in a page the module did not have when the shim was made.
  u8 *page = (u8 *)(__builtin_wasm_memory_grow(0, 1) * 65536);
  page[0] = '3';
  page[1] = '\n';
  Iov grown = {page, 2};
  CHECK(fd_write(1, &grown, 1, (u32 *)(page + 4)) == 0 && page[4] == 2);

  i64 wall, before, after;
  CHECK(clock_time_get(0, 1, &wall) == 0 && wall > 1700000000000000000ll);
  CHECK(clock_time_get(1, 1, &before) == 0 && clock_time_get(1, 1, &after) == 0 && before > 0 && after >= before);
  CHECK(clock_time_get(9, 1, &after) == 28);

  CHECK(random_get(noise, sizeof noise) == 0);
  u32 sum = 0;
  for (u32 i = sizeof noise - 100; i < sizeof noise; i++) sum += noise[i];
  CHECK(sum != 0);

  u8 *list[2], buffer[16];
  CHECK(args_sizes_get(&n, &size) == 0 && n == 2 && size == 7);
  CHECK(args_get(list, buffer) == 0 && same(list[0], "app", 4) && same(list[1], "\xc3\xa9", 3));
  CHECK(environ_sizes_get(&n, &size) == 0 && n == 1 && size == 7);
  CHECK(environ_get(list, buffer) == 0 && same(list[0], "HOME=/", 7));

  u8 stat[24];
  CHECK(fd_fdstat_get(1, stat) == 0 && stat[0] == 2 && stat[8] == 64);
  CHECK(fd_seek(1, 0, 0, &wall) == 70);
  CHECK(fd_prestat_get(3, buffer) == 8);
  CHECK(fd_close(1) == 0 && fd_close(3) == 8);
  return 0;
}

#ifdef THREADS
static i32 line;
static void check_here(i32 unused) { line = check(); }
EXPORT("check") i32 check_there(void) { join(spawn(0, check_here, 0)); return line; }
// Ends as a trap of Blood does for TRAP_STATUS. For any other status the record is a stale one.
static void exit_here(i32 status) {
  last_trap.kind = 254;
  proc_exit(status);
}
EXPORT("leave") void leave(i32 status) { join(spawn(0, exit_here, status)); }
#else
EXPORT("check") i32 check_here(void) { return check(); }
EXPORT("leave") void leave(i32 status) { proc_exit(status); }
#endif
`

function build(dir, name, compile, link) {
  const object = join(dir, `${name}.o`)
  const module = join(dir, `${name}.wasm`)
  execFileSync(process.env.CC || 'clang', ['--target=wasm32-unknown-unknown', '-O1', '-nostdlib', '-Wall', '-Werror', `-I${HERE}`, ...compile, '-x', 'c', '-c', '-', '-o', object], { input: SOURCE, stdio: ['pipe', 'inherit', 'inherit'] })
  execFileSync(process.env.WASM_LD || 'wasm-ld', ['--no-entry', '-z', 'stack-size=65536', ...link, object, '-o', module], { stdio: 'inherit' })
  return module
}

const OPEN = {
  async single(bytes) {
    let instance
    const memory = {
      get buffer() {
        return instance.exports.memory.buffer
      },
    }
    const wasi_snapshot_preview1 = await createImports({ memory, options })
    instance = (await WebAssembly.instantiate(bytes, { wasi_snapshot_preview1 })).instance
    return { call: async (name, ...args) => instance.exports[name](...args) }
  },
  threads: (bytes) =>
    openThreads(bytes, {
      slots: 1,
      imports: {
        wasi_snapshot_preview1: { specifier: new URL('./js/wasi.mjs', import.meta.url).href, options },
        extra: { specifier: new URL('./selftest.mjs', import.meta.url).href, options: { factor: 1 } },
      },
    }),
}

// A trap exits with 101 and, in a module with threads, leaves a trap record (see `exit_here`).
const TRAP_STATUS = 101
const STACK_OVERFLOW = 254

// In a process of its own: exits with the status `proc_exit` got, or with 99 if a check failed.
async function runCase(path, module, status) {
  const program = await OPEN[path](readFileSync(module))
  const line = await program.call('check')
  if (line !== 0) {
    console.error(`check failed in line ${line} of SOURCE`)
    process.exit(99)
  }
  const error = await program.call('leave', status).then(() => null, (e) => e)
  const kind = path === 'threads' && status === TRAP_STATUS ? STACK_OVERFLOW : undefined
  if (error?.trap?.kind !== kind || error.message.includes('stack overflow') !== (kind !== undefined)) {
    console.error(`the trap record says ${error?.trap?.kind}, not ${kind}: ${error?.message}`)
    process.exit(99)
  }
  process.exit(error.detail?.exit ?? 99)
}

function runAll(runtimes) {
  const dir = mkdtempSync(join(tmpdir(), 'wasm-wasi-'))
  let failed = 0
  let total = 0
  try {
    const modules = {
      single: build(dir, 'single', [], []),
      threads: build(dir, 'threads', ['-DTHREADS', '-matomics', '-mbulk-memory'], ['--shared-memory', '--import-memory', '--max-memory=67108864', '--export=__wasm_call_ctors']),
    }
    for (const runtime of runtimes) {
      for (const [path, module] of Object.entries(modules)) {
        for (const status of [0, TRAP_STATUS]) {
          const child = spawnSync(runtime, [SELF, '--case', path, module, String(status)], { encoding: 'utf8', timeout: 20_000, killSignal: 'SIGKILL' })
          const ok = child.status === status && child.stdout === 'one two\n3\n' && child.stderr === 'one '
          total++
          if (!ok) failed++
          console.log(`${ok ? 'ok  ' : 'FAIL'} ${runtime} ${path}: every call, then proc_exit(${status})`)
          if (!ok) console.log(`exit ${child.status ?? child.signal}, stdout ${JSON.stringify(child.stdout)}, stderr ${JSON.stringify(child.stderr)}`)
        }
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
  console.log(`${total - failed} of ${total} passed`)
  process.exitCode = failed === 0 ? 0 : 1
}

const args = process.argv.slice(2)
if (args[0] === '--case') await runCase(args[1], args[2], Number(args[3]))
else runAll(args.length > 0 ? args : ['node', 'bun'])
