// What each program in programs/ and memory/ must return: the tables at the top of their sources, for
// run.mjs, stress.mjs and the page in browser/.

// A program that must end in a trap: one of `kinds`, as the trap record counts them, on the root thread
// or on another one if `on` says so. The numbers are the rows of `TRAPS` in compiler/bir/types.blood,
// from 1, and its `WASM_TRAP_STACK_OVERFLOW`.
const trap = (description, kinds, on) => ({ description, kinds, on })
const ROOT = 'the root thread'
const THREAD = 'a thread'

const TRAPS = trap('an assertion trap', [9])
const TRAPS_ON_THREAD = trap('an assertion trap on a thread', [9], THREAD)
const OVERFLOWS = trap('a stack overflow trap on a thread', [254], THREAD)
const EXHAUSTS = trap('an out of memory trap', [7])

// How every trap ends on the WASI targets.
const TRAP_STATUS = 101

const both = (outcome) => ({ threads: outcome, single: outcome })

/// How many carriers Blood's pool may have for a host with `slots` places for threads, the root
/// included: `pool_cap_on` in std/rt/sync.blood.
export function carriers(width, slots) {
  const budget = slots + 1
  return Math.max(Math.min(budget, width + 1), budget - 2)
}

// `threads` is the result on a threads target whose host has enough slots, or a function of the
// host's `{ width, slots }`; `single` the result on a single-threaded target. `scarce(width, slots)`
// lists what else is right on a host with those few slots.
export const PROGRAMS = {
  threads_width: {
    threads: ({ width, slots }) => BigInt(Math.min(width, carriers(width, slots))),
    single: 1n,
  },
  threads_parallel_sum: both(22898104320n),
  // Joining a task runs only that task, so once a carrier has taken the first, the second needs another.
  threads_rendezvous: { threads: 3n, single: 2n, scarce: (width, slots) => (carriers(width, slots) < 3 ? [2n] : []) },
  threads_mutex_counter: both(80000n),
  threads_dedicated: { threads: 42n, single: 1001n, scarce: (width, slots) => (slots < carriers(width, slots) ? [1001n] : []) },
  threads_timed_wait: { ...both(1n), threadsMinMs: 20 },
  threads_trap: both(TRAPS),
  threads_churn: both(1322461213518045577n),
  threads_channel_bounded: { threads: 200010000n, single: 1001n, scarce: (width, slots) => (carriers(width, slots) < 5 ? [1001n] : []) },
  threads_channel_unbounded: both(100010000n),
  threads_semaphore: both(400n),
  threads_latch: both(100n),
  threads_meet3: { threads: 7n, single: 4n, scarce: (width, slots) => (carriers(width, slots) < 4 ? [6n, 5n, 4n, 3n, 2n, 1n] : []) },
  threads_meet3_no_join: { threads: 7n, single: 4n, scarce: (width, slots) => (carriers(width, slots) < 3 ? [6n, 5n, 4n, 3n, 2n, 1n] : []) },
  threads_sleep: { threads: 1n, single: 1001n, scarce: (width, slots) => (carriers(width, slots) < 5 ? [2n] : []) },
  threads_nested_scopes: both(85344n),
  threads_race: { threads: 7n, single: 1001n, scarce: (width, slots) => (width === 1 || slots === 0 ? [1001n] : []) },
  threads_timeout: { threads: 1n, single: 1001n, scarce: (width, slots) => (width === 1 || slots === 0 ? [1001n] : []) },
  threads_big_map: both(17631210n),
  threads_many: { threads: 2560000n, single: 1001n, scarce: (width, slots) => (slots < carriers(width, slots) ? [1001n] : []) },
  threads_run_workers: { threads: 1008n, single: 8n, scarce: (width, slots) => (slots === 0 ? [8n] : []) },
  threads_map_dynamic: { threads: 1256n, single: 256n, scarce: (width, slots) => (width === 1 || slots === 0 ? [256n] : []) },
  threads_channel_cancel: { threads: 127n, single: 75n, scarce: (width, slots) => (width === 1 || slots === 0 ? [79n] : []) },
  // Bits 0 to 2 take a slot the pool leaves free, bit 4 four carriers.
  threads_locals: {
    threads: 31n,
    single: 8n,
    scarce: (width, slots) => {
      const [crowded, few] = [slots < carriers(width, slots), carriers(width, slots) < 4]
      return [...(crowded ? [24n] : []), ...(few ? [15n] : []), ...(crowded && few ? [8n] : [])]
    },
  },
  threads_trap_thread: { threads: TRAPS_ON_THREAD, single: TRAPS, scarce: (width, slots) => (slots < carriers(width, slots) ? [TRAPS] : []) },
  threads_trap_busy: both(TRAPS),
  threads_overflow_thread: { threads: OVERFLOWS, single: 1001n, scarce: (width, slots) => (slots < carriers(width, slots) ? [1001n] : []) },
  threads_clock: { threads: 31n, single: 1001n, scarce: (width, slots) => (slots < carriers(width, slots) ? [27n] : []) },
  threads_overflow_task: { threads: OVERFLOWS, single: 1001n, scarce: (width, slots) => (width === 1 || slots === 0 ? [1001n] : []) },
  // Tasks that wait for later ones: right at every width and number of slots.
  threads_join_chain: { threads: 60n, single: 1001n },
  threads_join_tree: { threads: 1023n, single: 1001n },
  threads_join_ahead: { threads: 1024n, single: 1001n },
  threads_join_behind: { threads: 1024n, single: 1001n },
  threads_join_gather: { threads: 24n, single: 1001n },
  threads_join_round: { threads: 1n, single: 1001n },
  threads_join_late: { threads: 36n, single: 1001n },
  threads_join_locked: { threads: 64n, single: 1001n },
  threads_join_permits: { threads: 8n, single: 1001n },
  threads_join_feed: { threads: 200010000n, single: 1001n },
  threads_join_poll: { threads: 1n, single: 1001n },
  threads_join_parked: { threads: 124n, single: 1001n },
  threads_trap_index: both(trap('a bounds trap on the root thread', [4], ROOT)),
  threads_trap_add: { threads: trap('an integer overflow trap on a thread', [1], THREAD), single: 1001n, scarce: (width, slots) => (width === 1 || slots === 0 ? [1001n] : []) },
  threads_trap_relock: { threads: trap('a contract trap on a thread', [5], THREAD), single: 1001n, scarce: (width, slots) => (slots < carriers(width, slots) ? [1001n] : []) },
  threads_trap_self_join: { threads: trap('a deadlock trap on a thread', [21], THREAD), single: 1001n, scarce: (width, slots) => (slots < carriers(width, slots) ? [1001n] : []) },
  threads_trap_pair: { threads: trap('a division or bounds trap', [2, 4]), single: 1001n, scarce: (width, slots) => (carriers(width, slots) < 3 ? [1001n] : []) },
  threads_join_thread: { threads: 24n, single: 1001n },
  threads_alloc_handover: { threads: 3n, single: 1n, scarce: (width, slots) => (slots < carriers(width, slots) ? [1n] : []) },
  threads_alloc_rounds: { threads: 3n, single: 1001n, scarce: (width, slots) => (slots < carriers(width, slots) ? [1001n] : []) },
  threads_alloc_boxes: { threads: 3n, single: 1001n, scarce: (width, slots) => (slots < carriers(width, slots) ? [1001n] : []) },
}

/// The programs of memory/, in the same form, for hosts with enough slots.
export const MEMORY_PROGRAMS = {
  memory_blocks: { threads: 31n, single: 15n },
  memory_stacks: { threads: 63n, single: 4n },
  memory_from_thread: { threads: 7n, single: 1001n },
  memory_top: { threads: 3n, single: 1001n },
  memory_refused: { threads: 7n, single: 1001n },
  memory_overflow_high: { threads: OVERFLOWS, single: 1001n },
  memory_overflow_across: { threads: OVERFLOWS, single: 1001n },
  memory_exhausted: both(EXHAUSTS),
  memory_exhausted_task: both(EXHAUSTS),
  memory_exhausted_cached: both(EXHAUSTS),
  memory_reuse: { threads: 3n, single: 1001n },
  memory_largest: both(7n),
  memory_too_large: both(EXHAUSTS),
  memory_too_large_wrap: both(EXHAUSTS),
}

const ALL = { ...PROGRAMS, ...MEMORY_PROGRAMS }

/// The results that are right for `name` on a host with `width` and `slots`; the first is the one a
/// host with enough slots gives.
export function accepted(name, { threads, width, slots }) {
  const { threads: many, single, scarce } = ALL[name]
  if (!threads) return [single]
  return [typeof many === 'function' ? many({ width, slots }) : many, ...(scarce?.(width, slots) ?? [])]
}

/// Whether `name` ends its host, so that nothing can run after it.
export const ends = (name) => ALL[name].threads.kinds !== undefined

/// Whether an outcome `{ value, trap, exit, tid }`, with the value as unsigned decimal digits, `trap`
/// the kind in the trap record and `tid` the thread that failed, is the `expected` one. Only a host of
/// threads says which thread failed, and `wasm32-wasip1`, which has none, is the only target without a
/// trap record: its exit status has to do.
export function matches(expected, { value, trap, exit, tid }) {
  if (expected.kinds === undefined) return value === String(expected)
  if (trap === undefined && tid === undefined) return exit === TRAP_STATUS
  if (exit !== undefined && exit !== TRAP_STATUS) return false
  const where = tid > 0 ? THREAD : ROOT
  return expected.kinds.includes(trap) && (expected.on === undefined || expected.on === where)
}

/// How to print an expected result.
export const show = (expected) => expected.description ?? String(expected)
