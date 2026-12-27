// What each program in programs/ must return: the table at the top of programs/programs.blood, for
// run.mjs and stress.mjs.

/// Fails an assertion.
export const TRAPS = Symbol('traps')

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
  threads_rendezvous: { threads: 3n, single: 2n, scarce: (width, slots) => (slots < 1 ? [2n] : []) },
  threads_mutex_counter: both(80000n),
  threads_dedicated: { threads: 42n, single: 1001n, scarce: (width, slots) => (slots < carriers(width, slots) ? [1001n] : []) },
  threads_timed_wait: { ...both(1n), threadsMinMs: 20 },
  threads_trap: both(TRAPS),
  threads_churn: both(1322461213518045577n),
}

/// The results that are right for `name` on a host with `width` and `slots`; the first is the one a
/// host with enough slots gives.
export function accepted(name, { threads, width, slots }) {
  const { threads: many, single, scarce } = PROGRAMS[name]
  if (!threads) return [single]
  return [typeof many === 'function' ? many({ width, slots }) : many, ...(scarce?.(width, slots) ?? [])]
}
