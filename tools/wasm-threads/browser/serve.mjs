#!/usr/bin/env node
// Serves the browser check of the programs in ../programs/: a cross-origin isolated page that runs
// every program on the thread host in ../js/ and shows what each returned.
//
//   node tools/wasm-threads/browser/serve.mjs                    # builds both threads targets with $BLOOD
//   node tools/wasm-threads/browser/serve.mjs --modules out/     # serves out/<target>.wasm as they are
//
// Then open the address it prints. A browser gives a page shared memory only when the page is
// cross-origin isolated, so every answer carries the two headers that make it so; `--no-isolation`
// leaves them out, to see how the host says what is missing.
//
// It serves this directory's parent (the host, the expected results and this page) and the modules,
// to this machine only.

import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { extname, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'

const ROOT = fileURLToPath(new URL('../../..', import.meta.url))
const HOST = fileURLToPath(new URL('..', import.meta.url))
const TARGETS = ['wasm32-unknown-unknown-threads', 'wasm32-wasip1-threads']
const TYPES = { '.html': 'text/html; charset=utf-8', '.mjs': 'text/javascript', '.js': 'text/javascript', '.wasm': 'application/wasm' }
const ISOLATION = {
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Embedder-Policy': 'require-corp',
  'Cross-Origin-Resource-Policy': 'same-origin',
}

const USAGE = `usage: serve.mjs [options]
  --modules DIR    serve DIR/<target>.wasm instead of building them with $BLOOD (default: blood)
                   targets: ${TARGETS.join(', ')}
  --port N         the port to listen on (default: 8787)
  --no-isolation   leave out the cross-origin isolation headers`

function options(argv) {
  const { values } = parseArgs({
    args: argv,
    options: { modules: { type: 'string' }, port: { type: 'string' }, 'no-isolation': { type: 'boolean' }, help: { type: 'boolean', short: 'h' } },
  })
  const port = values.port === undefined ? 8787 : Number(values.port)
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error(`--port takes a number from 0 to 65535, not ${values.port}`)
  return { modules: values.modules, port, isolated: !values['no-isolation'], help: values.help }
}

function build(target, out) {
  const blood = process.env.BLOOD || 'blood'
  const args = ['build', 'thread-programs', '--cdylib', '--target', target, '-o', out]
  const { status, signal, error } = spawnSync(blood, args, { cwd: ROOT, stdio: 'inherit' })
  if (status !== 0) throw new Error(`${blood} ${args.join(' ')}: ${error?.message ?? `exit ${status ?? signal}`}`)
}

// The file a request path names, or undefined: only files under one of the served directories.
function fileFor(path, modules) {
  const under = (dir, rest) => {
    const file = resolve(dir, rest)
    return file.startsWith(resolve(dir) + sep) ? file : undefined
  }
  if (path === '/browser/') return join(HOST, 'browser', 'index.html')
  if (path.startsWith('/modules/')) return under(modules, path.slice('/modules/'.length))
  return under(HOST, path.slice(1))
}

function main() {
  let opts
  try {
    opts = options(process.argv.slice(2))
  } catch (error) {
    console.error(`${error.message}\n${USAGE}`)
    process.exit(2)
  }
  if (opts.help) {
    console.log(USAGE)
    return
  }
  let modules = opts.modules && resolve(opts.modules)
  let built = null
  if (modules === undefined) {
    built = mkdtempSync(join(tmpdir(), 'wasm-threads-browser-'))
    modules = built
    for (const target of TARGETS) build(target, join(built, `${target}.wasm`))
  }
  const missing = TARGETS.filter((target) => !existsSync(join(modules, `${target}.wasm`)))
  if (missing.length === TARGETS.length) {
    console.error(`${modules} has none of: ${TARGETS.map((t) => `${t}.wasm`).join(', ')}`)
    process.exit(1)
  }

  const server = createServer(async (request, response) => {
    const headers = { 'Cache-Control': 'no-store', ...(opts.isolated ? ISOLATION : {}) }
    let path = ''
    let search = ''
    try {
      const url = new URL(request.url, 'http://localhost')
      path = decodeURIComponent(url.pathname)
      search = url.search
    } catch {
      // Answered below as not found.
    }
    if (path === '/' || path === '/browser') {
      response.writeHead(302, { ...headers, Location: `/browser/${search}` }).end()
      return
    }
    const file = fileFor(path, modules)
    try {
      if (file === undefined) throw new Error('not served')
      const body = await readFile(file)
      response.writeHead(200, { ...headers, 'Content-Type': TYPES[extname(file)] ?? 'application/octet-stream' }).end(body)
    } catch {
      response.writeHead(404, { ...headers, 'Content-Type': 'text/plain' }).end('not found\n')
    }
  })
  const close = () => {
    if (built) rmSync(built, { recursive: true, force: true })
    process.exit()
  }
  process.on('SIGINT', close)
  process.on('SIGTERM', close)
  server.listen(opts.port, '127.0.0.1', () => {
    const { port } = server.address()
    console.log(`open http://127.0.0.1:${port}/browser/ (${opts.isolated ? 'cross-origin isolated' : 'NOT isolated'}); modules from ${modules}`)
    if (missing.length > 0) console.log(`not there, so not offered: ${missing.join(', ')}`)
  })
}

main()
