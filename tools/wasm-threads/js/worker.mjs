// One worker of a threaded wasm program (see threads.mjs). Slot -1 holds the root instance and
// answers calls; every other slot runs one spawned thread at a time and blocks while it has none.

// The control block, as i32 words: a header, then `SLOT_WORDS` per slot.
const ROOT_READY = 0 // 1 once the root instance exists
const STOPPED = 1 // 1 once a thread has failed; nothing may be spawned after that
const RELEASES = 2 // counts slots given back; a spawner that found none free waits on it
const HEADER_WORDS = 3
const SLOT_WORDS = 3
const STATE = 0
const STARTS = 1 // how many threads this slot has run
const ARG = 2

const FREE = 0
const CLAIMED = 1 // a spawner owns the slot and is still filling it in
const START = 2 // its worker must run it, or is running it

// Ids stay below 2^29, the limit wasi-threads sets.
const TID_LIMIT = 2 ** 29 - 1
// A joined thread is done for the module slightly before its worker gives the slot back. A spawn
// that finds no free slot waits this long for one, so join-then-spawn does not fail at random.
const GRACE_MS = 20
const TRAP_RECORD_BYTES = 16
const STACK_OVERFLOW = 254 // as in pkg/ui/web/js/trap.js
const TRAP_STATUS = 101 // what a trap exits with on WASI

// The first message starts this worker; the root's worker gets its calls after that.
let onMessage = run
const post = await connect((message) => onMessage(message))

async function run(init) {
  const { module, memory, slot, slots, extras } = init
  const control = new Int32Array(init.control)
  let tid = 0
  let instance = null

  const spawn = (arg) => {
    const taken = claimSlot(control, slots)
    if (taken < 0) return -1
    const at = HEADER_WORDS + taken * SLOT_WORDS
    const id = threadId(Atomics.add(control, at + STARTS, 1), taken, slots)
    Atomics.store(control, at + ARG, arg)
    Atomics.store(control, at + STATE, START)
    Atomics.notify(control, at + STATE)
    return id
  }

  const fail = (error) => {
    Atomics.store(control, STOPPED, 1)
    post({ type: 'failed', ...describe(error, instance, memory, tid) })
  }

  try {
    const table = await importTable(module, extras, {
      env: { memory },
      wasi: { 'thread-spawn': spawn },
      blood: { monotonic_ns: clock(init.epoch), wall_ns: () => BigInt(Date.now()) * 1_000_000n, cpus: () => init.width, threads_max: () => slots },
    }, { memory, role: slot < 0 ? 'root' : 'thread', slot })
    const instantiate = () => new WebAssembly.Instance(module, table)

    if (slot < 0) {
      // The root instance comes first: the instance that initialises the data segments is also the
      // one wasm-ld points at the static copy of the thread-local variables.
      instance = instantiate()
      Atomics.store(control, ROOT_READY, 1)
      Atomics.notify(control, ROOT_READY)
      instance.exports.__wasm_call_ctors?.()
      onMessage = ({ id, name, args }) => {
        try {
          post({ type: 'result', id, value: instance.exports[name](...args) })
        } catch (error) {
          fail(error)
        }
      }
      post({ type: 'ready' })
      return
    }

    Atomics.wait(control, ROOT_READY, 0)
    // The next instance is made while the slot is idle, so a spawn does not pay for it.
    instance = instantiate()
    post({ type: 'ready' })
    const at = HEADER_WORDS + slot * SLOT_WORDS
    for (;;) {
      for (let state; (state = Atomics.load(control, at + STATE)) !== START; ) Atomics.wait(control, at + STATE, state)
      tid = threadId(Atomics.load(control, at + STARTS) - 1, slot, slots)
      instance.exports.wasi_thread_start(tid, Atomics.load(control, at + ARG))
      Atomics.store(control, at + STATE, FREE)
      Atomics.add(control, RELEASES, 1)
      Atomics.notify(control, RELEASES)
      instance = instantiate()
    }
  } catch (error) {
    fail(error)
  }
}

// Unique among live threads without a search, because the slot is part of the id.
function threadId(start, slot, slots) {
  return ((start >>> 0) % Math.floor(TID_LIMIT / slots)) * slots + slot + 1
}

// Takes a free slot, or returns -1. It never lets the event loop turn.
function claimSlot(control, slots) {
  const deadline = performance.now() + GRACE_MS
  for (;;) {
    const releases = Atomics.load(control, RELEASES)
    if (Atomics.load(control, STOPPED) !== 0) return -1
    for (let slot = 0; slot < slots; slot++) {
      const state = HEADER_WORDS + slot * SLOT_WORDS + STATE
      if (Atomics.compareExchange(control, state, FREE, CLAIMED) === FREE) return slot
    }
    const left = deadline - performance.now()
    if (left <= 0) return -1
    Atomics.wait(control, RELEASES, releases, left)
  }
}

// The host's own imports plus the caller's extra modules, with every function the module needs.
async function importTable(module, extras, table, context) {
  for (const { module: name, specifier, options } of extras) {
    const { createImports } = await import(specifier)
    if (typeof createImports !== 'function') throw new Error(`${specifier} does not export createImports`)
    // The host's functions win over an extra module that reuses one of its names.
    table[name] = { ...(await createImports({ ...context, module: name, options })), ...table[name] }
  }
  const missing = WebAssembly.Module.imports(module).filter((i) => i.kind === 'function' && typeof table[i.module]?.[i.name] !== 'function')
  if (missing.length > 0) throw new Error(`no import provides ${missing.map((i) => `${i.module}.${i.name}`).join(', ')}`)
  return table
}

// Nanoseconds on one clock for all threads. Node's `hrtime` is one; in Bun it starts at zero in each
// worker, as `performance.now()` does in browsers and Bun. There the main thread's time origin is
// the common start, which leaves two threads less than a microsecond apart.
function clock(epoch) {
  const node = globalThis.process?.versions
  if (node?.node && !node.bun) return () => process.hrtime.bigint()
  const offset = performance.timeOrigin - epoch
  return () => BigInt(Math.round((performance.now() + offset) * 1e6))
}

function describe(error, instance, memory, tid) {
  // On WASI a trap is a `proc_exit`. A program that exits with a status of its own did not trap, and
  // neither did an import that threw, whatever this thread's record holds.
  const trapped = error instanceof WebAssembly.RuntimeError || error?.detail?.exit === TRAP_STATUS
  const trap = trapped ? trapRecord(instance, memory) : null
  const cause = error instanceof Error ? error.message : String(error)
  const where = tid === 0 ? 'the root thread' : `thread ${tid}`
  let message = `${cause} (on ${where})`
  if (trap) {
    const fn = trap.fn ? ` in ${trap.fn}` : trap.fnWord ? ` (fn #${trap.fnWord})` : ''
    const name = trap.kind === STACK_OVERFLOW ? ' (stack overflow)' : ''
    message = `Blood Wasm trap kind=${trap.kind}${name} expr=${trap.exprId}${fn}: ${message}`
  }
  return { message, trap, tid, detail: cloneable(error?.detail), stack: error?.stack }
}

// The record `{ i32 kind, i32 expr_id, ptr fn_name_or_id, i32 fn_len }`, or null when there is none.
// The same layout as pkg/ui/web/js/trap.js reads, copied out first: a TextDecoder refuses a view of
// shared memory.
function trapRecord(instance, memory) {
  try {
    const at = instance?.exports.__blood_last_trap_ptr?.() >>> 0
    const bytes = new Uint8Array(memory.buffer)
    if (at === 0 || at + TRAP_RECORD_BYTES > bytes.length) return null
    const view = new DataView(bytes.slice(at, at + TRAP_RECORD_BYTES).buffer)
    const [kind, exprId, fnWord, fnLen] = [0, 4, 8, 12].map((offset) => view.getUint32(offset, true))
    if (!kind && !exprId && !fnWord && !fnLen) return null
    const named = fnLen > 0 && fnWord + fnLen <= bytes.length
    return { kind, exprId, fnWord, fnLen, fn: named ? new TextDecoder().decode(bytes.slice(fnWord, fnWord + fnLen)) : '' }
  } catch {
    return null // The trap itself is still reported.
  }
}

function cloneable(value) {
  try {
    return structuredClone(value)
  } catch {
    return String(value)
  }
}

// The only place that knows how this runtime talks to the thread that made the worker. Listens with
// `handler` and returns the function that posts back.
async function connect(handler) {
  if (globalThis.process?.versions?.node) {
    const { parentPort } = await import('node:worker_threads')
    parentPort.on('message', handler)
    return (message) => parentPort.postMessage(message)
  }
  globalThis.addEventListener('message', (event) => handler(event.data))
  return (message) => globalThis.postMessage(message)
}
