// The part of WASI preview 1 that Blood's wasip1 targets import (`fd_read`, `fd_write` and
// `proc_exit`), plus what a C library asks for at start-up: clocks, random bytes, arguments,
// environment and descriptor queries. Standard input is empty, and there are no files.
//
// For a threaded module, name this file as an extra import module (see threads.mjs):
//
//   openThreads(bytes, { imports: { wasi_snapshot_preview1: { specifier, options } } })
//
// For a single instance, call `createImports` yourself. The module exports its memory, which does
// not exist until the imports do, so pass an object that finds it later:
//
//   let instance
//   const memory = { get buffer() { return instance.exports.memory.buffer } }
//   const wasi_snapshot_preview1 = await createImports({ memory, options })
//   instance = new WebAssembly.Instance(module, { wasi_snapshot_preview1 })
//
// `options` is `{ args: ['program', 'argument'], env: { NAME: 'value' } }`; both are optional.
// `proc_exit` throws an error whose `detail` is `{ exit: status }`, for status 0 as well.

const OK = 0
const EBADF = 8
const EINVAL = 28
const EIO = 29
const EPIPE = 64
const ESPIPE = 70

const REALTIME = 0
const MONOTONIC = 1
const CHARACTER_DEVICE = 2
const RIGHT_READ = 1n << 1n
const RIGHT_WRITE = 1n << 6n
const RANDOM_CHUNK = 65536 // The most `crypto.getRandomValues` fills at once.

export async function createImports({ memory, options: { args = [], env = {} } = {} }) {
  const write = await fdWriter()
  const monotonic = clock()
  const argv = strings(args)
  const environ = strings(Object.entries(env).map(([name, value]) => `${name}=${value}`))

  // Views are made anew for every use: the buffer changes when memory grows. A pointer outside
  // memory throws a RangeError, which ends the program.
  const view = () => new DataView(memory.buffer)
  const bytes = (at, length) => new Uint8Array(memory.buffer, at >>> 0, length >>> 0)
  const setU32 = (at, value) => view().setUint32(at >>> 0, value, true)
  const isStdio = (fd) => fd >= 0 && fd <= 2

  const putSizes = (list, count, size) => {
    setU32(count, list.length)
    setU32(size, list.reduce((sum, s) => sum + s.length, 0))
    return OK
  }
  const putStrings = (list, pointers, buffer) => {
    list.forEach((s, i) => {
      setU32((pointers >>> 0) + 4 * i, buffer)
      bytes(buffer, s.length).set(s)
      buffer += s.length
    })
    return OK
  }

  return {
    fd_write(fd, iovs, count, written) {
      if (fd !== 1 && fd !== 2) return EBADF
      const parts = []
      for (let i = 0; i < count; i++) {
        const at = (iovs >>> 0) + 8 * i
        // `slice` copies: neither a file write nor a TextDecoder takes a view of shared memory.
        parts.push(bytes(view().getUint32(at, true), view().getUint32(at + 4, true)).slice())
      }
      const result = write(fd, parts.length === 1 ? parts[0] : concat(parts))
      if (result < 0) return -result
      setU32(written, result)
      return OK
    },
    fd_read(fd, iovs, count, read) {
      if (fd !== 0) return EBADF
      setU32(read, 0) // End of input.
      return OK
    },
    fd_close: (fd) => (isStdio(fd) ? OK : EBADF),
    fd_seek: (fd) => (isStdio(fd) ? ESPIPE : EBADF),
    fd_fdstat_get(fd, stat) {
      if (!isStdio(fd)) return EBADF
      bytes(stat, 24).fill(0)
      view().setUint8(stat >>> 0, CHARACTER_DEVICE)
      view().setBigUint64((stat >>> 0) + 8, fd === 0 ? RIGHT_READ : RIGHT_WRITE, true)
      return OK
    },
    fd_prestat_get: () => EBADF, // No directory is open.
    clock_time_get(id, _precision, time) {
      if (id !== REALTIME && id !== MONOTONIC) return EINVAL
      view().setBigUint64(time >>> 0, id === REALTIME ? BigInt(Date.now()) * 1_000_000n : monotonic(), true)
      return OK
    },
    random_get(at, length) {
      const target = bytes(at, length)
      for (let done = 0; done < target.length; done += RANDOM_CHUNK) {
        target.set(crypto.getRandomValues(new Uint8Array(Math.min(RANDOM_CHUNK, target.length - done))), done)
      }
      return OK
    },
    args_sizes_get: (count, size) => putSizes(argv, count, size),
    args_get: (pointers, buffer) => putStrings(argv, pointers, buffer),
    environ_sizes_get: (count, size) => putSizes(environ, count, size),
    environ_get: (pointers, buffer) => putStrings(environ, pointers, buffer),
    proc_exit(status) {
      throw Object.assign(new Error(`proc_exit(${status >>> 0})`), { detail: { exit: status >>> 0 } })
    },
  }
}

function strings(list) {
  const encoder = new TextEncoder()
  return list.map((s) => encoder.encode(`${s}\0`))
}

function concat(parts) {
  const all = new Uint8Array(parts.reduce((sum, p) => sum + p.length, 0))
  let at = 0
  for (const p of parts) {
    all.set(p, at)
    at += p.length
  }
  return all
}

// `(fd, bytes) => count written, or a negated WASI error`. It has to be done when it returns: a
// worker that blocks in wasm never gets to send what it queued. So it writes to the descriptor
// itself, or to the console where there are none.
async function fdWriter() {
  if (!globalThis.process?.versions?.node) {
    const decoder = new TextDecoder()
    return (fd, bytes) => {
      const text = decoder.decode(bytes).replace(/\n$/, '')
      if (fd === 1) console.log(text)
      else console.error(text)
      return bytes.length
    }
  }
  const { writeSync } = await import('node:fs')
  const pause = new Int32Array(new SharedArrayBuffer(4))
  return (fd, bytes) => {
    for (;;) {
      try {
        return writeSync(fd, bytes)
      } catch (error) {
        if (error.code !== 'EAGAIN') return -({ EPIPE, EBADF }[error.code] ?? EIO)
        Atomics.wait(pause, 0, 0, 1) // A full pipe that somebody made non-blocking.
      }
    }
  }
}

// Nanoseconds on one clock for all threads, like `clock` in worker.mjs. This one counts from the
// Unix epoch where `performance.now()` starts at zero in every worker.
function clock() {
  const node = globalThis.process?.versions
  if (node?.node && !node.bun) return () => process.hrtime.bigint()
  const origin = BigInt(Math.round(performance.timeOrigin * 1000)) * 1000n
  return () => origin + BigInt(Math.round(performance.now() * 1e6))
}
