// What each program in programs/ must return: the table at the top of programs/programs.blood, for
// run.mjs and stress.mjs.

/// Fails an assertion.
export const TRAPS = Symbol('an assertion trap')
/// Ends the program in any way but with a result, because a thread ran far out of its stack. The
/// stack check then ends the program with trap kind 4, unless the thread or another one has already
/// failed on the memory it overwrote.
export const OVERFLOWS = Symbol('an end without a result')

// The kind of a failed assertion in the trap record, which counts from 1. The WASI targets have no
// record; there any trap ends with TRAP_STATUS.
const ASSERTION_FAILED = 9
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
  threads_trap_thread: both(TRAPS),
  threads_trap_busy: both(TRAPS),
  threads_overflow_thread: { threads: OVERFLOWS, single: 1001n, scarce: (width, slots) => (slots < carriers(width, slots) ? [1001n] : []) },
  threads_overflow_task: { threads: OVERFLOWS, single: 1001n, scarce: (width, slots) => (width === 1 || slots === 0 ? [1001n] : []) },
}

/// The results that are right for `name` on a host with `width` and `slots`; the first is the one a
/// host with enough slots gives.
export function accepted(name, { threads, width, slots }) {
  const { threads: many, single, scarce } = PROGRAMS[name]
  if (!threads) return [single]
  return [typeof many === 'function' ? many({ width, slots }) : many, ...(scarce?.(width, slots) ?? [])]
}

/// Whether `name` ends its host, so that nothing can run after it.
export const ends = (name) => typeof PROGRAMS[name].threads === 'symbol'

/// Whether an outcome `{ value, trap, exit }`, with the value as unsigned decimal digits and `trap`
/// the kind in the trap record, is the `expected` one.
export function matches(expected, { value, trap, exit }) {
  if (expected === OVERFLOWS) return value === undefined
  if (expected === TRAPS) return trap === ASSERTION_FAILED || exit === TRAP_STATUS
  return value === String(expected)
}

/// How to print an expected result.
export const show = (expected) => (typeof expected === 'symbol' ? expected.description : String(expected))
