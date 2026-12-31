// The browser check: runs the programs of ../programs/ on the thread host, one fresh host per
// program, and fills the table in index.html.
//
// The address can preset the form and start a run, for a driver that opens the page by itself:
//   ?target=wasm32-wasip1-threads&width=4&slots=8&rounds=1&only=threads_churn&run=1
// When a run is over, `window.wasmThreads` is `{ done: true, passed, total, results, ... }`.

import { openThreads } from '../js/threads.mjs'
import { PROGRAMS, accepted, matches, show } from '../expected.mjs'

const TIMEOUT_MS = 30000
const WASI = { wasi_snapshot_preview1: { specifier: new URL('../js/wasi.mjs', import.meta.url).href, options: {} } }

const form = document.getElementById('form')
const status = document.getElementById('status')
const facts = document.getElementById('facts')
const rows = document.getElementById('rows')
const field = (id) => document.getElementById(id)

for (const name of Object.keys(PROGRAMS)) {
  field('only').append(new Option(name, name))
}

function say(text, kind = '') {
  status.textContent = text
  status.className = kind
}

function late(promise, ms, what) {
  let timer
  const limit = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} gave no answer in ${ms / 1000} s`)), ms)
  })
  return Promise.race([promise, limit]).finally(() => clearTimeout(timer))
}

// One program in a host of its own: `{ name, ok, expected, got, ms, openMs }`.
async function runOne(bytes, name, { target, width, slots }) {
  const row = { name, value: undefined, trap: undefined, exit: undefined, message: undefined, tid: undefined, ms: 0, openMs: 0 }
  let program = null
  try {
    const opened = performance.now()
    program = await late(openThreads(bytes, { width, slots, imports: target.includes('wasip1') ? WASI : {} }), TIMEOUT_MS, 'the host')
    row.openMs = performance.now() - opened
    const start = performance.now()
    try {
      const value = await late(program.call(name), TIMEOUT_MS, name)
      row.value = typeof value === 'bigint' ? String(BigInt.asUintN(64, value)) : `${value} (${typeof value})`
    } catch (error) {
      row.message = error.message
      row.trap = error.trap?.kind
      row.tid = error.tid
      row.exit = error.detail?.exit
    }
    row.ms = performance.now() - start
  } catch (error) {
    row.message = error.message
  }
  try {
    if (program) await late(program.terminate(), 5000, 'terminate')
  } catch (error) {
    row.message = `${row.message ?? row.value}; ${error.message}`
    row.value = undefined
  }
  const right = accepted(name, { threads: true, width, slots })
  row.expected = right.map(show).join(' or ')
  row.ok = right.some((expected) => matches(expected, row))
  const least = PROGRAMS[name].threadsMinMs
  if (row.ok && least !== undefined && row.ms < least) {
    row.ok = false
    row.message = `${row.value} after ${row.ms.toFixed(1)} ms, sooner than ${least} ms`
    row.value = undefined
  }
  row.got = row.value ?? row.message
  return row
}

function addRow(row) {
  const tr = document.createElement('tr')
  if (!row.ok) tr.className = 'fail'
  const cell = (text, className) => {
    const td = document.createElement('td')
    td.textContent = text
    if (className) td.className = className
    tr.append(td)
  }
  cell(row.ok ? 'ok' : 'FAIL', `mark ${row.ok ? 'ok' : 'bad'}`)
  cell(row.name)
  cell(row.expected)
  cell(row.got, 'got')
  cell(`${row.ms.toFixed(1)} ms`, 'num')
  cell(`${row.openMs.toFixed(0)} ms`, 'num')
  rows.append(tr)
}

async function run() {
  const target = field('target').value
  const width = Number(field('width').value)
  const slots = field('slots').value === '' ? Math.max(width + 4, 8) : Number(field('slots').value)
  const rounds = Number(field('rounds').value)
  const only = field('only').value
  const out = { done: false, target, width, slots, rounds, isolated: self.crossOriginIsolated, agent: navigator.userAgent, passed: 0, total: 0, results: [], error: null }
  window.wasmThreads = out
  rows.replaceChildren()
  field('run').disabled = true
  facts.textContent = `${self.crossOriginIsolated ? 'Cross-origin isolated' : 'NOT cross-origin isolated'} · ${navigator.hardwareConcurrency} hardware threads · width ${width}, ${slots} slots · ${navigator.userAgent}`
  try {
    say(`Fetching ${target}.wasm …`)
    const response = await fetch(new URL(`/modules/${target}.wasm`, location.href))
    if (!response.ok) throw new Error(`/modules/${target}.wasm: ${response.status} ${response.statusText}`)
    const bytes = new Uint8Array(await response.arrayBuffer())
    const names = Object.keys(PROGRAMS).filter((name) => only === '' || name === only)
    for (let round = 1; round <= rounds; round++) {
      for (const name of names) {
        say(`Running ${name}${rounds > 1 ? ` (round ${round} of ${rounds})` : ''} …`)
        const row = await runOne(bytes, name, { target, width, slots })
        out.results.push(row)
        out.total++
        if (row.ok) out.passed++
        if (rounds === 1 || !row.ok) addRow(row)
      }
    }
    const all = out.passed === out.total
    say(`${out.passed} of ${out.total} passed on ${target}${rounds > 1 ? `, ${rounds} rounds (only failures are listed)` : ''}`, all ? 'ok' : 'bad')
  } catch (error) {
    out.error = error.message
    say(`Could not run: ${error.message}`, 'bad')
  }
  out.done = true
  field('run').disabled = false
}

form.addEventListener('submit', (event) => {
  event.preventDefault()
  run()
})

const preset = new URLSearchParams(location.search)
for (const id of ['target', 'width', 'slots', 'rounds', 'only']) {
  if (preset.has(id)) field(id).value = preset.get(id)
}
if (!self.crossOriginIsolated) {
  say('This page is not cross-origin isolated, so the browser gives it no shared memory. Serve it with serve.mjs.', 'bad')
}
if (preset.get('run') === '1') run()
