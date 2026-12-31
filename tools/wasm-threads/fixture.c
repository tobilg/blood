// A freestanding module with the thread ABI of js/threads.mjs, written by hand, so the host can be
// tested without a compiler that produces threaded modules. selftest.mjs builds and runs it.
//
// Each thread gets one static block: its `Thread` record, its thread-local variables, then its
// stack, which grows down from the end.

typedef int i32;
typedef unsigned u32;
typedef long long i64;
typedef unsigned char u8;

#define IMPORT(module, name) __attribute__((import_module(module), import_name(name)))
#define EXPORT(name) __attribute__((export_name(name)))
#define FOREVER (-1ll)

IMPORT("wasi", "thread-spawn") i32 host_spawn(void *start);
IMPORT("blood", "monotonic_ns") i64 host_monotonic_ns(void);
IMPORT("blood", "wall_ns") i64 host_wall_ns(void);
IMPORT("blood", "cpus") i32 host_cpus(void);
IMPORT("blood", "threads_max") i32 host_threads_max(void);
IMPORT("extra", "scale") i32 extra_scale(i32 value);

enum { MAX_THREADS = 64, STACK_BYTES = 16384, BLOCK_BYTES = STACK_BYTES + 1024 };

typedef struct Thread {
  void *stack_top; // read by the entry stub at offset 0
  void *tls;
  void (*run)(i32 arg);
  i32 arg;
  i32 tid;
  i32 done; // 0 until the thread has finished; joiners wait on it
} Thread;

_Alignas(16) static u8 blocks[MAX_THREADS][BLOCK_BYTES];

static void wait_while(i32 *at, i32 value) {
  while (__atomic_load_n(at, __ATOMIC_SEQ_CST) == value) __builtin_wasm_memory_atomic_wait32(at, value, FOREVER);
}

static void set(i32 *at, i32 value) {
  __atomic_store_n(at, value, __ATOMIC_SEQ_CST);
  __builtin_wasm_memory_atomic_notify(at, 0xffffffffu);
}

// ── Thread start ────────────────────────────────────────────────────────────────────────────────

void __wasm_init_tls(void *base);

// A fresh instance starts with the root's stack pointer and no thread-local storage, so nothing
// that uses either may run before this stub has set the stack pointer.
__attribute__((naked, export_name("wasi_thread_start"))) void wasi_thread_start(i32 tid, void *start) {
  __asm__(
      "local.get 1\n"
      "i32.load 0\n"
      "global.set __stack_pointer\n"
      "local.get 0\n"
      "local.get 1\n"
      "call thread_main\n"
      "return\n");
}

__attribute__((used)) void thread_main(i32 tid, Thread *t) {
  __wasm_init_tls(t->tls);
  t->tid = tid;
  t->run(t->arg);
  set(&t->done, 1); // The joiner may reuse the block from here on, so nothing below may use the stack.
}

// Starts `run(arg)` in block `slot`; null when the host has no thread to give.
static Thread *spawn(u32 slot, void (*run)(i32), i32 arg) {
  u8 *block = blocks[slot];
  Thread *t = (Thread *)block;
  u32 align = __builtin_wasm_tls_align();
  u32 tls = ((u32)block + sizeof(Thread) + align - 1) & -align;
  *t = (Thread){.stack_top = block + BLOCK_BYTES, .tls = (void *)tls, .run = run, .arg = arg};
  return host_spawn(t) > 0 ? t : 0;
}

static void join(Thread *t) { wait_while(&t->done, 0); }

// ── Trap record and thread-local storage ────────────────────────────────────────────────────────

static _Thread_local struct { i32 kind, expr; const char *fn; u32 fn_len; } last_trap;

EXPORT("__blood_last_trap_ptr") void *last_trap_ptr(void) { return &last_trap; }

static void trap_as(i32 kind, i32 expr) {
  last_trap.kind = kind;
  last_trap.expr = expr;
  last_trap.fn = "fixture.boom";
  last_trap.fn_len = 12;
  __builtin_trap();
}

static _Thread_local i32 own = 7;
static i32 wrong;

static void check_own(i32 n) {
  for (i32 i = 0; i < 1000; i++) own += n;
  if (own != 7 + 1000 * n) __atomic_fetch_add(&wrong, 1, __ATOMIC_SEQ_CST);
}

// How many threads saw a thread-local variable another thread wrote; -1 if the root's own changed.
EXPORT("tls") i32 tls(i32 threads) {
  Thread *t[MAX_THREADS];
  for (i32 i = 0; i < threads; i++) t[i] = spawn(i, check_own, i + 1);
  for (i32 i = 0; i < threads; i++) join(t[i]);
  return own == 7 ? wrong : -1;
}

// ── Cases ───────────────────────────────────────────────────────────────────────────────────────

static i32 ctor_runs;
__attribute__((constructor)) static void count_ctor(void) { __atomic_fetch_add(&ctor_runs, 1, __ATOMIC_SEQ_CST); }
EXPORT("ctor_runs") i32 get_ctor_runs(void) { return ctor_runs; }

static i32 counter;

static void add(i32 n) {
  for (i32 i = 0; i < n; i++) __atomic_fetch_add(&counter, 1, __ATOMIC_SEQ_CST);
}

// `rounds` times `threads` threads that each add `n`; the total, or -1 on a failed spawn, or -2 on
// thread ids that are not positive and distinct.
EXPORT("sum") i32 sum(i32 threads, i32 n, i32 rounds) {
  counter = 0;
  for (i32 r = 0; r < rounds; r++) {
    Thread *t[MAX_THREADS];
    for (i32 i = 0; i < threads; i++)
      if (!(t[i] = spawn(i, add, n))) return -1;
    i32 tids[MAX_THREADS];
    for (i32 i = 0; i < threads; i++) {
      join(t[i]);
      tids[i] = t[i]->tid;
      for (i32 j = 0; j < i; j++)
        if (tids[i] <= 0 || tids[i] == tids[j]) return -2;
    }
  }
  return counter;
}

static i32 flags[2];

static void meet(i32 me) {
  set(&flags[me], 1);
  wait_while(&flags[1 - me], 0);
}

EXPORT("rendezvous") i32 rendezvous(void) {
  Thread *a = spawn(0, meet, 0), *b = spawn(1, meet, 1);
  if (!a || !b) return 0;
  join(a);
  join(b);
  return 1;
}

static void spawn_and_join(i32 n) {
  Thread *t = spawn(1, add, n);
  if (t) join(t);
}

// A thread spawns a thread while the root is blocked.
EXPORT("nested") i32 nested(i32 n) {
  counter = 0;
  join(spawn(0, spawn_and_join, n));
  return counter;
}

static i32 gate;
static void wait_at_gate(i32 unused) { wait_while(&gate, 0); }

// Tries to hold `tries` threads at once and returns how many the host refused.
EXPORT("exhaust") i32 exhaust(i32 tries) {
  Thread *t[MAX_THREADS];
  i32 refused = 0;
  gate = 0;
  for (i32 i = 0; i < tries; i++)
    if (!(t[i] = spawn(i, wait_at_gate, 0))) refused++;
  set(&gate, 1);
  for (i32 i = 0; i < tries; i++)
    if (t[i]) join(t[i]);
  return refused;
}

static void boom(i32 expr) { trap_as(3, expr); }

EXPORT("trap_in_thread") i32 trap_in_thread(void) {
  spawn(0, wait_at_gate, 0);
  join(spawn(1, boom, 41));
  return 0;
}

EXPORT("trap_in_root") i32 trap_in_root(void) {
  spawn(0, wait_at_gate, 0);
  trap_as(4, 42);
  return 0;
}

static void spin(i32 unused) {
  for (;;) __atomic_fetch_add(&counter, 1, __ATOMIC_SEQ_CST);
}

// Blocks the root and two threads; with `spinning`, one of the threads runs forever instead.
EXPORT("hang") i32 hang(i32 spinning) {
  spawn(0, wait_at_gate, 0);
  spawn(1, spinning ? spin : wait_at_gate, 0);
  wait_at_gate(0);
  return 0;
}

EXPORT("timed_wait") i64 timed_wait(i64 ns) {
  i32 never = 0;
  i64 start = host_monotonic_ns();
  __builtin_wasm_memory_atomic_wait32(&never, 0, ns);
  return host_monotonic_ns() - start;
}

static i64 clock_seen;
static void read_clock(i32 unused) { clock_seen = host_monotonic_ns(); }

// 1 when a clock reading on another thread lies between two on the root.
EXPORT("one_clock") i32 one_clock(void) {
  i64 before = host_monotonic_ns();
  join(spawn(0, read_clock, 0));
  return before <= clock_seen && clock_seen <= host_monotonic_ns();
}

EXPORT("monotonic") i32 monotonic(i32 reads) {
  i64 last = host_monotonic_ns();
  while (reads-- > 0) {
    i64 now = host_monotonic_ns();
    if (now < last) return 0;
    last = now;
  }
  return 1;
}

static i64 wall_seen;
static void read_wall(i32 unused) { wall_seen = host_wall_ns(); }

// The wall clock as another thread reads it.
EXPORT("wall") i64 wall(void) {
  join(spawn(0, read_wall, 0));
  return wall_seen;
}

EXPORT("cpus") i32 cpus(void) { return host_cpus(); }
EXPORT("threads_max") i32 threads_max(void) { return host_threads_max(); }

static void grow(i32 pages) {
  u32 old = __builtin_wasm_memory_grow(0, pages);
  *(i32 *)(old * 65536) = 0x600d;
}

// A thread grows memory and writes to the first new page. The address the root reads the value at,
// or 0 when it does not see it. The root's own `memory.size` is not checked: under Node it can
// briefly report the old size right after another thread grew the memory, while loads from the
// new page already work.
EXPORT("grow_in_thread") u32 grow_in_thread(i32 pages) {
  u32 old = __builtin_wasm_memory_size(0);
  join(spawn(0, grow, pages));
  return *(i32 *)(old * 65536) == 0x600d ? old * 65536 : 0;
}

static i32 scaled;
static void scale(i32 value) { scaled = extra_scale(value); }

// `value` through the extra import, on a thread and then on the root.
EXPORT("scale_twice") i32 scale_twice(i32 value) {
  join(spawn(0, scale, value));
  return extra_scale(scaled);
}
