# Threaded WebAssembly

A JavaScript host for Blood modules that use threads, under Node and Bun, and the programs that check it.

Experimental; tested with Node 22 and Bun 1.4. Two targets build such modules; their siblings without `-threads` stay single-threaded.

| Target | Short name | WASI |
| --- | --- | --- |
| `wasm32-unknown-unknown-threads` | `wasm32-unknown-threads` | no |
| `wasm32-wasip1-threads` | `wasm32-wasi-threads` | yes, with `js/wasi.mjs` |

```sh
blood build PKG --emit cdylib --target wasm32-unknown-unknown-threads -o app.wasm
```

```js
import { readFileSync } from 'node:fs'
import { openThreads } from './tools/wasm-threads/js/threads.mjs'

const program = await openThreads(readFileSync('app.wasm'), { width: 4 })
console.log(await program.call('my_export')) // an `@export` of PKG
await program.terminate()
```

An executable (`blood build app.main`, without `--emit cdylib`) has one export to call. For WASI that is `_start`, and the host needs `js/wasi.mjs`. For `wasm32-unknown-unknown-threads` it is `main`, which returns the exit status; printing does nothing there, because that target has no output.

| Path | What it is |
| --- | --- |
| `js/threads.mjs` | The host: `openThreads(bytes, { width, slots, imports })` |
| `js/wasi.mjs` | The WASI preview 1 functions the wasip1 targets import, with or without threads |
| `programs/` | Acceptance programs in Blood, with the result each must return |
| `memory/` | The same for a module whose memory may grow to 4 GiB |
| `expected.mjs` | What each program must return, also on a host with few slots |
| `run.mjs` | Builds one of these packages for a target, runs its programs and compares the results |
| `stress.mjs` | Runs a built module for longer and on many kinds of host |
| `bench.mjs` | Measures the speed-up at several widths |
| `ci.mjs` | What CI checks of all this, in one command |
| `build.mjs` | How these tools build the two packages |
| `browser/` | A page that runs the programs in a browser, and the server it needs |
| `selftest.mjs`, `fixture.c` | Test of the host alone, against a module written in C |
| `wasi-selftest.mjs` | The same for `js/wasi.mjs` |

## Run

```sh
node tools/wasm-threads/ci.mjs                                    # everything CI runs; takes about 10 minutes
node tools/wasm-threads/selftest.mjs                              # needs clang and wasm-ld; tests node and bun
node tools/wasm-threads/wasi-selftest.mjs
node tools/wasm-threads/run.mjs --target wasm32-unknown-unknown-threads   # the default
node tools/wasm-threads/run.mjs --target wasm32-wasip1-threads
node tools/wasm-threads/run.mjs --target wasm32-unknown-unknown           # single-threaded
node tools/wasm-threads/run.mjs --target wasm32-wasip1                    # single-threaded
node tools/wasm-threads/run.mjs --package thread-memory                   # memory up to 4 GiB; takes any target
node tools/wasm-threads/run.mjs --module app.wasm --only threads_trap
```

The programs of `memory/` reserve up to 4 GiB of address space each, and use less than 300 MiB of it. That package is not a member of the workspace, because Blood 0.0.27, which builds this repository, refuses `--max-memory` in a manifest; `run.mjs` builds it in a temporary one.

`run.mjs` also runs under `bun`, and takes only the full triples. It builds with `$BLOOD` (default `blood`), or takes a built module with `--module`. `--width`, `--slots` and `--timeout SECONDS` change the defaults; `--help` lists everything, targets included. A module that exports `_start`, or `main` and none of the programs, is an executable: it is run as a command instead, and has to exit with 0. A program that the module does not export counts as failed. Each program runs in a process of its own and is killed after 30 seconds. The exit code is 0 if every result was right, 1 if not, and 2 for a bad command line.

`stress.mjs` takes a module that is already built, and runs it under Node and Bun:

```sh
node tools/wasm-threads/stress.mjs matrix --module app.wasm                # every width and number of slots
node tools/wasm-threads/stress.mjs soak --module app.wasm --rounds 1000    # one host, many rounds
node tools/wasm-threads/stress.mjs hosts --module app.wasm --rounds 100    # many hosts, one after the other
```

It reports a result as `scarce` when it is right only because the host has few slots. A full matrix takes ten minutes or more: with few slots, some programs wait 5 to 15 seconds before they give up. `--only`, `--width`, `--slots`, `--runtime` and `--jobs` narrow it down or speed it up.

`ci.mjs` is what the job `wasm-threads` in `.github/workflows/ci.yml` runs. It builds `programs/` for the four targets and `memory/` for the two threads targets, once each, and runs under Node and Bun: both self-tests, every program with the default width and slots, one round of `stress.mjs matrix` at widths 2 and 4 with 0, 2 and 8 slots, and `bench.mjs` on a small size, for its results only. It goes on after a failure and ends with the result of every step. CI does not run `soak`, `hosts`, `--dev` builds or a browser.

To try a browser, start the server and open the address it prints:

```sh
node tools/wasm-threads/browser/serve.mjs                   # builds both threads targets with $BLOOD
node tools/wasm-threads/browser/serve.mjs --modules out/    # serves out/<target>.wasm as they are
```

The page runs every program in a host of its own and lists what each returned next to what `expected.mjs` accepts. The server sends the two headers that make the page cross-origin isolated; `--no-isolation` leaves them out. To start a run without a click, add `?run=1` to the address, with `target`, `width`, `slots`, `rounds` or `only` as needed; the page then leaves the outcome in `window.wasmThreads`.

## Speed-up

```sh
node tools/wasm-threads/bench.mjs                                  # builds both modules with $BLOOD
node tools/wasm-threads/bench.mjs --module threads.wasm --single single.wasm --widths 1,2,4 --runs 10
```

`bench.mjs` runs four workloads of `programs/` on a threads target at several widths, and on the single-threaded target for comparison. It checks every result, but no time. `compute` counts the iterations of a Mandelbrot set with `par_map_dynamic`: only arithmetic. `allocate` is `threads_churn`: eight tasks that build and free vectors and strings. In `small` and `large`, eight tasks do nothing but take blocks and free them again: 8,000,000 of 64 bytes, or 800,000 of 8 KiB. The median of 10 runs on a Linux machine with 4 cores and nothing else to do:

| Workload | Runtime | Single-threaded | Width 1 | Width 2 | Width 4 |
| --- | --- | ---: | ---: | ---: | ---: |
| `compute` | Node 22.24 | 293 ms | 295 ms | 150 ms (1.96x) | 75 ms (3.95x) |
| `compute` | Bun 1.4.5 | 294 ms | 300 ms | 152 ms (1.97x) | 77 ms (3.89x) |
| `allocate` | Node 22.24 | 14.7 ms | 15.9 ms | 9.2 ms (1.72x) | 6.6 ms (2.40x) |
| `allocate` | Bun 1.4.5 | 16.3 ms | 15.5 ms | 9.8 ms (1.59x) | 6.4 ms (2.44x) |
| `small` | Node 22.24 | 277 ms | 222 ms | 173 ms (1.28x) | 101 ms (2.19x) |
| `small` | Bun 1.4.5 | 179 ms | 159 ms | 139 ms (1.15x) | 79 ms (2.00x) |
| `large` | Node 22.24 | 24 ms | 40 ms | 139 ms (0.29x) | 99 ms (0.41x) |
| `large` | Bun 1.4.5 | 18 ms | 36 ms | 110 ms (0.33x) | 79 ms (0.46x) |

So arithmetic scales with the cores, and threads cost it nothing at width 1. Code that allocates gets faster with more threads too, as long as most of its blocks take 4 KiB or less: every thread keeps blocks of these sizes that it has freed, and takes them again without asking anybody. It does not scale as well as arithmetic, because larger blocks, and small ones a thread has none of, come from one heap behind one lock, and because small blocks of different threads can share a cache line. A loop that does nothing but take and free larger blocks gets slower with every thread that joins in. If that is your hot loop, reuse a buffer (`Vec.clear`) or size it once (`Vec.with_capacity`).

Before threads kept any blocks, every allocation and every free took that lock:

| Workload | Runtime | Width 1 | Width 2 | Width 4 |
| --- | --- | ---: | ---: | ---: |
| `allocate` | Node 22.24 | 15.7 ms | 30.2 ms (0.52x) | 33.8 ms (0.47x) |
| `allocate` | Bun 1.4.5 | 15.3 ms | 19.9 ms (0.77x) | 41.7 ms (0.37x) |
| `small` | Node 22.24 | 385 ms | 915 ms (0.42x) | 1099 ms (0.35x) |
| `small` | Bun 1.4.5 | 311 ms | 3869 ms (0.08x) | 4839 ms (0.06x) |
| `large` | Node 22.24 | 38 ms | 104 ms (0.37x) | 107 ms (0.36x) |
| `large` | Bun 1.4.5 | 32 ms | 432 ms (0.07x) | 345 ms (0.09x) |

## Module ABI

| Direction | Name | Type | Meaning |
| --- | --- | --- | --- |
| import | `env.memory` | shared memory with a maximum | One memory for all threads |
| import | `wasi.thread-spawn` | `(i32) -> i32` | Starts a thread; returns its id, or a negative number |
| import | `blood.monotonic_ns` | `() -> i64` | One clock for all threads |
| import | `blood.wall_ns` | `() -> i64` | Nanoseconds since the Unix epoch; only without WASI |
| import | `blood.cpus` | `() -> i32` | `width` |
| import | `blood.threads_max` | `() -> i32` | `slots` |
| export | `memory` | the imported memory | For code that reads it from an instance |
| export | `wasi_thread_start` | `(i32, i32)` | Runs a thread (id, argument) in a fresh instance |
| export | `__wasm_call_ctors` | `()` | Optional; called once, on the root instance |
| export | `__blood_last_trap_ptr` | `() -> i32` | Optional; the calling thread's trap record |

A single-threaded freestanding module imports nothing and needs no host.

A module imports only the functions it reaches. The runtime of `std.sys.Thread` and `PoolTasks` reaches all of them except `blood.wall_ns`, which is there only if the program reads the wall clock.

The wasip1 targets also import `wasi_snapshot_preview1`. Blood uses `fd_read`, `fd_write`, `proc_exit` and, to read the wall clock, `clock_time_get`; `js/wasi.mjs` has a few more for C code, and shows how to plug it in. Standard input is empty and there are no files. `proc_exit` ends the program: the pending call rejects, for status 0 too, with `detail.exit` as the status. A trap prints nothing and exits with 101, and the rejection's `trap` says what it was. For any other status `trap` is `null`; so it is for 101 if the program itself asked for that status.

## How threads run

- The root instance, which answers `call`, runs in a worker too, so it may block.
- `openThreads` starts a fixed pool of `slots` workers (default: `width + 4`, at least 8). A thread takes one until it ends. When none is free, `thread-spawn` waits up to 20 ms for one and then fails; the number of workers never grows.
- `width` only tells the module how many tasks to run at once. It defaults to the hardware threads.
- In Blood, `std.tasks.Tasks.width()` under `PoolTasks` is `width`. Pool workers and `std.sys.Thread` share the slots. The default `slots` leaves spare ones for `Thread.spawn`. When none is free, `Thread.spawn` returns an error, and the pool makes do with the workers it has.
- Mutexes, wait flags, latches, semaphores, channels and `Clock.sleep` block the calling thread and wake across threads.
- With `width` and `slots`, the pool has at most `max(min(slots, width), slots - 2)` workers besides the caller. `std.sys.Thread` can count on two slots only from `width + 2` slots up.
- A task that waits keeps its thread, and `Task.join` and the end of a scope run only the tasks they wait for. So tasks can outnumber the threads: all threads wait, and what they wait for is still queued. Then a waiting thread runs queued tasks on its own stack, the oldest first:
  - With at least one pool worker, once every thread of the program waits without a deadline for another. A thread that computes, sleeps, waits with a timeout or is in a host call may still end the wait of another, so nothing happens before it waits too.
  - Without any pool worker (`slots` is 0, or `std.sys.Thread`s hold them all), as soon as a thread waits. One that sleeps or waits with a timeout first runs the tasks it forked itself.
- So these end with any number of slots, 0 included, as they do natively: chains and trees of joins, tasks that all meet once at a latch or barrier, and tasks of one scope that wait for a flag, a permit or an item of another, as long as they are joined in the order of their forks and all wait for later tasks, or all for earlier ones. That order is kept for up to 1,000 queued tasks.
- What still needs more threads, because a wait goes on only once the task on top of it has ended:
  - Tasks that wait for each other in turns, such as the producer and the consumer of a channel that fills up or the parties of a barrier used twice, or a task that waits for an earlier one which itself waits for a later one. They may wait forever unless every task that waits at the same time has a thread.
  - Waits with a timeout. A thread in one runs nobody else's task, so with too few threads the time can run out where a native program would see what it waits for.
  - A task that waits while it holds a `Mutex`. If the task on top of it locks the same mutex, the program ends with trap kind 5 in `std.sync.mutex_trap_deadlock`.
- Tasks that run on top of each other share a stack, 1 MiB on a worker. Too many of them end the program with a stack overflow trap. 1500 tasks that meet at one latch still fit under Node; Bun, whose own call stack is smaller, runs 500 of them, but not 1500.
- A task that finds every worker blocked starts once one is free. If the pool could not start a worker for lack of a slot, it tries again after 10 ms, then at growing intervals of up to a second. A `std.sys.Thread` that ends cuts the interval short: a queued fork then starts within about 10 ms if any thread is waiting in `std`, except in `Task.join`, which does not look for free slots.
- Blood code cannot declare a thread-local. Those of `std` (say, `std.perf.heap_allocs`) and of C code are separate for every thread and start from their initial value.
- A trap on any thread ends the whole program: pending and later calls reject with a `ThreadsError` that carries the trap. `error.trap` has its `kind`, the expression `exprId` and the function (`fn` by name, or `fnWord` by number), and `error.tid` the thread, 0 for the root. The kinds are the same on both threads targets: the rows of `TRAPS` in `compiler/bir/types.blood`, counted from 1 (4 is `bounds_check`, 9 `assertion_failed`), and 254 for a stack overflow. If two threads trap at once, the error is that of the trap the host hears of first. For a host of your own: the instance that trapped refuses to be entered again (its exports trap at once, except `__blood_last_trap_ptr`), but those of other threads do not know, so end them all.

## Limits

- The shared memory can grow to 1 GiB, which the host reserves as address space. `ld_flags: ["--max-memory=<bytes>"]` in a package's `Link` changes that; the last one wins. The most is 4 GiB (4294967296): heap blocks, thread stacks and stack checks work up to the last page, under Node, Bun and Chromium alike. One block can take 2 GiB less 32 bytes, however large the memory is: Blood keeps every object within the signed range of the target's pointers, 2^31 bytes on wasm32 as 2^63 on 64-bit targets, because LLVM treats offsets within an object as signed. Both `malloc` (`push_freestanding_alloc_libc` in `compiler/llvm/runtime/freestanding.blood`) and the code that calls it (`RtAlloc` in `compiler/llvm/llvm_rt_glue.blood`) refuse more, on the single-threaded targets too, and the program ends as if it had run out of memory. Running out of memory ends the program with a trap, except that `Thread.spawn` returns an error (`ENOMEM`) when the stack does not fit.
- A thread keeps freed blocks of up to 4 KiB for its own next allocations, as on native targets: 230 KB at most, and a pool worker only while it runs tasks. It gives them back when it ends, and whenever it takes or frees a block of 1 MiB or more. Until then they serve no other thread, and nothing collects them when the memory is full: a program can run out of memory although every other thread still keeps that much.
- A thread gets a 1 MiB stack unless `Thread.Options` asks for another size, and all of it is committed at once. A thread that ends gives its memory back to the program. `blood build --wasm-stack-size` sets the stack of the root thread only, and has to stay below 2 GiB on these targets.
- Blood code that runs out of stack, on the root thread or any other, ends the program with trap kind 254, "stack overflow", before it writes to memory outside the stack. The last 16 KiB of a thread's stack are kept for code without this check: small functions that call no other, the compiler's own runtime functions, and C. C code that needs more than what is left overwrites other memory, and the trap that follows can mislead.
- The pool has no rescue thread and no preemption. A task keeps its worker until it ends or blocks in `std`, so a loop that waits for another task without blocking can hang.
- `wait_any` with a file descriptor in its list polls once and does not block.
- `Clock.now`, `Clock.wall` and `Clock.sleep` work on both threads targets. `Clock.zone_offset` fails there with an `IoError`, since no host tells the time zone; a program that wants UTC has to say so. The single-threaded targets differ: `Clock.now` and `Clock.wall` work on `wasm32-wasip1`, but a module for `wasm32-unknown-unknown` may import nothing, so one that reads a clock fails to link with `undefined symbol: __wasi_clock_time_get`. Neither has `Clock.sleep` (`undefined symbol: usleep`) or `Clock.zone_offset` (`localtime_r`), which need wasi-libc, and Blood links none. Provide a `std.sys.Clock` layer over a host import instead.
- Bun 1.4 cannot stop a worker whose wasm loops without waiting or calling an import, and the process then stays alive. Call `process.exit` after a failure or after `terminate()`.
- Bun gives its workers a smaller call stack than Node: a valid recursion can fail there with "Maximum call stack size exceeded" before it fills a thread's 1 MiB, from about 6,000 frames of 96 bytes.
- The memory of a program that ended is freed by the JavaScript garbage collector, which may let that of dozens of programs pile up first.
- Browsers: only headless Chromium 159 has been tried, by hand, with the page in `browser/`: the programs pass there on both threads targets, and a WASI executable prints to the console. No test runs a browser. The page must be cross-origin isolated (`Cross-Origin-Opener-Policy: same-origin`, `Cross-Origin-Embedder-Policy: require-corp`), or `openThreads` fails. The two programs that overflow a thread's stack end there with the stack overflow trap. As under Bun, a recursion with small frames can use up the worker's own call stack first and end with "Maximum call stack size exceeded": the same programs did, when their frames were 96 bytes.
- Wasmtime cannot run these modules: version 47 removed wasi-threads.
