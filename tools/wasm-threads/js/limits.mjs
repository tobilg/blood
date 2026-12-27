// Reads the memory import out of a wasm binary. The JS API reports that a module imports a memory
// but not its limits, and `new WebAssembly.Memory` has to be given matching ones.

const KIND = { func: 0, table: 1, memory: 2, global: 3, tag: 4 }
const IMPORT_SECTION = 2
const decoder = new TextDecoder('utf-8', { fatal: true })

class Reader {
  constructor(bytes, at, end) {
    this.bytes = bytes
    this.at = at
    this.end = end
  }
  byte() {
    if (this.at >= this.end) throw new Error('wasm binary ends in the middle of its import section')
    return this.bytes[this.at++]
  }
  // LEB128 of up to 64 bits. Multiplication, not shifts: limits of a memory64 import pass 2^32.
  uint() {
    let value = 0
    for (let scale = 1, n = 0; n < 10; n++, scale *= 128) {
      const b = this.byte()
      value += (b & 0x7f) * scale
      if (b < 0x80) return value
    }
    throw new Error('wasm binary has a malformed LEB128 integer')
  }
  text() {
    const len = this.uint()
    if (len > this.end - this.at) throw new Error('wasm binary has a name past the end of its section')
    const bytes = this.bytes.slice(this.at, this.at + len)
    this.at += len
    return decoder.decode(bytes)
  }
  limits() {
    const flags = this.uint()
    const initial = this.uint()
    const maximum = flags & 1 ? this.uint() : null
    if (flags & 8) this.uint() // log2 of a custom page size
    return { initial, maximum, shared: (flags & 2) !== 0, is64: (flags & 4) !== 0 }
  }
  valueType() {
    // 0x63 and 0x64 (`ref null ht`, `ref ht`) carry a heap type; every other type is one byte.
    const b = this.byte()
    if (b === 0x63 || b === 0x64) this.uint()
  }
}

/// `bytes` as a Uint8Array over the same storage.
export function asBytes(bytes) {
  if (bytes instanceof Uint8Array) return bytes
  if (ArrayBuffer.isView(bytes)) return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  return new Uint8Array(bytes)
}

/// The first memory import as `{ module, name, initial, maximum, shared, is64 }`, in pages, or
/// `null` when the module imports no memory. `maximum` is `null` when none is declared.
export function memoryImport(bytes) {
  const b = asBytes(bytes)
  if (b.length < 8 || b[0] !== 0 || b[1] !== 0x61 || b[2] !== 0x73 || b[3] !== 0x6d) {
    throw new Error('not a wasm binary: the \\0asm header is missing')
  }
  const file = new Reader(b, 8, b.length)
  while (file.at < file.end) {
    const id = file.byte()
    const size = file.uint()
    if (size > file.end - file.at) throw new Error(`wasm section ${id} runs past the end of the binary`)
    if (id !== IMPORT_SECTION) {
      file.at += size
      continue
    }
    const r = new Reader(b, file.at, file.at + size)
    for (let left = r.uint(); left > 0; left--) {
      const module = r.text()
      const name = r.text()
      const kind = r.byte()
      if (kind === KIND.memory) return { module, name, ...r.limits() }
      if (kind === KIND.func) r.uint()
      else if (kind === KIND.table) {
        r.valueType()
        r.limits()
      } else if (kind === KIND.global) {
        r.valueType()
        r.byte()
      } else if (kind === KIND.tag) {
        r.byte()
        r.uint()
      } else throw new Error(`wasm import ${module}.${name} has an unknown kind ${kind}`)
    }
    return null
  }
  return null
}
