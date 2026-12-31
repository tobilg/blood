// Runs a threaded wasm module: a thread is another instance of the same module, in another worker,
// over the same shared memory.
//
//   const program = await openThreads(bytes, { width: 4, slots: 8 })
//   await program.call('sum', 1000)
//   await program.terminate()
//
// Module ABI
//   imports  env.memory                 shared, with a maximum
//            wasi.thread-spawn          (start_arg: i32) -> i32: a positive thread id, or negative
//            blood.monotonic_ns         () -> i64
//            blood.wall_ns              () -> i64: since the Unix epoch
//            blood.cpus                 () -> i32: `width`
//            blood.threads_max          () -> i32: `slots`
//   exports  wasi_thread_start          (tid: i32, start_arg: i32), run on a fresh instance
//            __wasm_call_ctors          optional, run once, on the root instance
//            __blood_last_trap_ptr      optional, () -> i32: this thread's trap record
//
// Everything runs in workers, the root instance included: a thread blocks in
// `memory.atomic.wait32`, and a blocked main thread could not notice a worker that trapped. All
// workers exist before `openThreads` resolves, because creating one needs the event loop to turn
// and a spawning thread cannot wait for that. `thread-spawn` itself only touches shared memory.
//
// Extra imports: functions cannot be posted to a worker, so a caller names a module instead, and
// every worker imports it for itself:
//
//   imports: { wasi_snapshot_preview1: { specifier: new URL('./wasi.mjs', import.meta.url).href,
//                                        options: { args: ['a'] } } }
//
// The module exports `createImports({ module, memory, options, role, slot })`, which returns (or
// resolves to) the functions of that import module. It runs once per worker, and every instance
// that worker makes gets the same functions. `role` is 'root' or 'thread'; `slot` is -1 for the
// root. `options` is structured-cloned, so state shared by all threads goes in a SharedArrayBuffer.
// If such a function throws, that is fatal like a trap; a cloneable `detail` property on the error
// is copied to the rejection, which is how a `proc_exit` can carry its status out.

import { asBytes, memoryImport } from './limits.mjs'

const WORKER = new URL('./worker.mjs', import.meta.url)
const HOST_IMPORTS = {
  env: { memory: 'memory' },
  wasi: { 'thread-spawn': 'function' },
  blood: { monotonic_ns: 'function', wall_ns: 'function', cpus: 'function', threads_max: 'function' },
}
const MIN_SLOTS = 8
// Slots beyond `width` by default: Blood's pool keeps a carrier for a caller that waits and leaves
// two slots for dedicated threads and blocking workers, so `width` slots alone starve those.
const SPARE_SLOTS = 4
// Bun 1.4 cannot stop a worker whose wasm loops without calling an import or waiting, and its
// process does not end by itself after that. The outcome is still reported after this long, so the
// caller can call `process.exit`.
const TERMINATE_MS = 1000

/// A trap, or any other error that ended the program. `trap` is the decoded trap record or `null`,
/// `tid` the thread it happened on (0 for the root) and `detail` whatever the error carried.
export class ThreadsError extends Error {
  constructor(message, { trap = null, tid = 0, detail, stack } = {}) {
    super(message)
    this.name = 'ThreadsError'
    this.trap = trap
    this.tid = tid
    this.detail = detail
    if (stack) this.stack = `${this.stack}\n  in the worker: ${stack}`
  }
}

/// Starts the program: `{ call, memory, terminate }`.
///
/// `call(name, ...args)` runs an export on the root instance; calls queue. It rejects with a
/// `ThreadsError` once any thread has trapped, after every worker has ended. A trap while no call
/// is pending rejects the next one. `memory.buffer` must be read again after the module may have
/// grown its memory. `terminate()` ends every worker, blocked or not.
///
/// `width` is what `blood.cpus()` returns, by default the hardware concurrency. `slots` is how many
/// threads can be live at once besides the root, by default `max(width + 4, 8)`.
export async function openThreads(bytes, { width = hardwareThreads(), slots, imports = {} } = {}) {
  slots ??= Math.max(width + SPARE_SLOTS, MIN_SLOTS)
  if (!Number.isInteger(width) || width < 1) throw new RangeError(`width must be a positive integer, not ${width}`)
  if (!Number.isInteger(slots) || slots < 0) throw new RangeError(`slots must be a whole number, not ${slots}`)
  if (typeof SharedArrayBuffer === 'undefined') {
    throw new Error('shared memory is unavailable: a browser page must be cross-origin isolated (Cross-Origin-Opener-Policy: same-origin and Cross-Origin-Embedder-Policy: require-corp)')
  }
  const limits = sharedLimits(bytes)
  const module = await WebAssembly.compile(asBytes(bytes))
  const extras = checkedExtras(module, imports)
  const memory = new WebAssembly.Memory({ initial: limits.initial, maximum: limits.maximum, shared: true })
  const control = new SharedArrayBuffer(controlBytes(slots))
  const startWorker = await workerStarter()
  const callable = new Set(WebAssembly.Module.exports(module).filter((e) => e.kind === 'function').map((e) => e.name))

  const workers = []
  const pending = new Map()
  let nextCall = 0
  let failure = null
  let closed = null

  // Ends every worker, then rejects what is pending. The first reason wins.
  function close(reason) {
    if (closed) return closed
    failure = reason
    let timer
    const deadline = new Promise((done) => (timer = setTimeout(done, TERMINATE_MS)))
    closed = Promise.race([Promise.all(workers.map((w) => w.terminate())), deadline]).then(() => {
      clearTimeout(timer)
      for (const { reject } of pending.values()) reject(reason)
      pending.clear()
    })
    return closed
  }

  await new Promise((ready, failed) => {
    let starting = slots + 1
    const fail = (error) => close(error).then(() => failed(error))
    const onMessage = (message) => {
      if (closed) return
      if (message.type === 'ready') {
        if (--starting === 0) ready()
      } else if (message.type === 'result') {
        pending.get(message.id).resolve(message.value)
        pending.delete(message.id)
      } else fail(new ThreadsError(message.message, message))
    }
    const onError = (error) => {
      if (!closed) fail(new ThreadsError(`a worker failed: ${error?.message ?? error}`))
    }
    try {
      for (let slot = -1; slot < slots; slot++) {
        const worker = startWorker(WORKER, onMessage, onError)
        workers.push(worker)
        worker.post({ module, memory, control, slot, slots, width, extras, epoch: performance.timeOrigin })
      }
    } catch (error) {
      onError(error)
    }
  })

  return {
    memory,
    call(name, ...args) {
      if (failure) return closed.then(() => Promise.reject(failure))
      if (!callable.has(name)) return Promise.reject(new Error(`the module exports no function ${name}`))
      return new Promise((resolve, reject) => {
        const id = nextCall++
        pending.set(id, { resolve, reject })
        try {
          workers[0].post({ id, name, args })
        } catch (error) {
          pending.delete(id)
          reject(error)
        }
      })
    },
    async terminate() {
      await close(new Error('the program was terminated'))
    },
  }
}

// The control block, as i32 words (see worker.mjs): three header words, then three per slot.
function controlBytes(slots) {
  return 4 * (3 + 3 * slots)
}

function hardwareThreads() {
  return globalThis.navigator?.hardwareConcurrency || 1
}

function sharedLimits(bytes) {
  const found = memoryImport(bytes)
  const rebuild = 'build it for a threads target'
  if (!found) throw new Error(`the module imports no memory, so it cannot run threads; ${rebuild}`)
  if (found.module !== 'env' || found.name !== 'memory') {
    throw new Error(`the module imports its memory as ${found.module}.${found.name}, not env.memory`)
  }
  if (!found.shared) throw new Error(`the module's memory is not shared, so it cannot run threads; ${rebuild}`)
  if (found.maximum === null) throw new Error("the module's shared memory declares no maximum")
  if (found.is64) throw new Error('the module uses a 64-bit memory, which this host does not support')
  return found
}

// Refuses imports nobody provides, here and by name, before any worker starts. The functions of the
// extra modules are only known inside a worker, which checks them there.
function checkedExtras(module, imports) {
  const extras = Object.entries(imports).map(([name, { specifier, options }]) => {
    if (!specifier) throw new Error(`imports.${name} needs a module specifier: functions cannot be sent to a worker`)
    return { module: name, specifier: String(specifier), options }
  })
  const unknown = WebAssembly.Module.imports(module).filter(
    (i) => HOST_IMPORTS[i.module]?.[i.name] !== i.kind && !Object.hasOwn(imports, i.module),
  )
  if (unknown.length > 0) {
    throw new Error(`the module imports what this host does not provide: ${unknown.map((i) => `${i.module}.${i.name} (${i.kind})`).join(', ')}`)
  }
  const names = new Set(WebAssembly.Module.exports(module).map((e) => e.name))
  const spawns = WebAssembly.Module.imports(module).some((i) => i.module === 'wasi' && i.name === 'thread-spawn')
  if (spawns && !names.has('wasi_thread_start')) {
    throw new Error('the module imports wasi.thread-spawn but does not export wasi_thread_start')
  }
  return extras
}

// The only place that knows which kind of worker this runtime has.
async function workerStarter() {
  if (globalThis.process?.versions?.node) {
    const { Worker } = await import('node:worker_threads')
    return (url, onMessage, onError) => {
      const worker = new Worker(url)
      worker.on('message', onMessage)
      worker.on('error', onError)
      worker.on('exit', (code) => onError(new Error(`it exited early with code ${code}`)))
      return { post: (m) => worker.postMessage(m), terminate: () => worker.terminate() }
    }
  }
  return (url, onMessage, onError) => {
    const worker = new Worker(url, { type: 'module' })
    worker.onmessage = (event) => onMessage(event.data)
    worker.onerror = onError
    return { post: (m) => worker.postMessage(m), terminate: () => worker.terminate() }
  }
}
