# Threaded WebAssembly

A JavaScript host for Blood modules that use threads, under Node and Bun, and the programs that check it.

| Path | What it is |
| --- | --- |
| `js/threads.mjs` | The host: `openThreads(bytes, { width, slots, imports })` |
| `js/wasi.mjs` | The WASI preview 1 functions the wasip1 targets import, with or without threads |
| `programs/` | Acceptance programs in Blood, with the result each must return |
| `run.mjs` | Builds the programs for a target, runs them and compares the results |
| `selftest.mjs`, `fixture.c` | Test of the host alone, against a module written in C |
| `wasi-selftest.mjs` | The same for `js/wasi.mjs` |

## Run

```sh
node tools/wasm-threads/selftest.mjs                              # needs clang and wasm-ld; tests node and bun
node tools/wasm-threads/wasi-selftest.mjs
node tools/wasm-threads/run.mjs                                   # wasm32-unknown-unknown-threads
bun  tools/wasm-threads/run.mjs --target wasm32-unknown-unknown   # single-threaded
node tools/wasm-threads/run.mjs --module app.wasm --only threads_trap
```

`run.mjs` builds with `$BLOOD` (default `blood`), or takes a built module with `--module`. `--width`, `--slots` and `--timeout SECONDS` change the defaults; `--help` lists everything, targets included. A module that exports `_start` is run as a command instead, and has to exit with 0. Each program runs in a process of its own and is killed after 30 seconds. The exit code is 0 if every result was right, 1 if not, and 2 for a bad command line.

## Module ABI

| Direction | Name | Type | Meaning |
| --- | --- | --- | --- |
| import | `env.memory` | shared memory with a maximum | One memory for all threads |
| import | `wasi.thread-spawn` | `(i32) -> i32` | Starts a thread; returns its id, or a negative number |
| import | `blood.monotonic_ns` | `() -> i64` | One clock for all threads |
| import | `blood.cpus` | `() -> i32` | `width` |
| import | `blood.threads_max` | `() -> i32` | `slots` |
| export | `wasi_thread_start` | `(i32, i32)` | Runs a thread (id, argument) in a fresh instance |
| export | `__wasm_call_ctors` | `()` | Optional; called once, on the root instance |
| export | `__blood_last_trap_ptr` | `() -> i32` | Optional; the calling thread's trap record |

A single-threaded freestanding module imports nothing and needs no host.

The wasip1 targets also import `wasi_snapshot_preview1`. Blood uses `fd_read`, `fd_write` and `proc_exit`; `js/wasi.mjs` has a few more for C code, and shows how to plug it in. Standard input is empty and there are no files. `proc_exit` ends the program: the pending call rejects, for status 0 too, with `detail.exit` as the status. A trap exits with 101.

## How threads run

- The root instance, which answers `call`, runs in a worker too, so it may block.
- `openThreads` starts a fixed pool of `slots` workers (default: `width`, at least 8). A thread takes one until it ends. When none is free, `thread-spawn` fails; the pool never grows.
- `width` only tells the module how many tasks to run at once. It defaults to the hardware threads.
- A trap on any thread ends the whole program: pending and later calls reject with a `ThreadsError` that carries the trap.

## Limits

- Bun 1.4 cannot stop a worker whose wasm loops without waiting or calling an import, and the process then stays alive. Call `process.exit` after a failure or after `terminate()`.
- Browsers are untested. Shared memory there needs a cross-origin isolated page.
- Wasmtime cannot run these modules: version 47 removed wasi-threads.
