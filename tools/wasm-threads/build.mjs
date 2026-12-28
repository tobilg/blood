// Builds the module of programs/ or memory/ for one wasm target, with $BLOOD (default: blood).

import { spawnSync } from 'node:child_process'
import { cpSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = fileURLToPath(new URL('../..', import.meta.url))
// No member of this repository's workspace: the released compiler that builds the repository refuses
// `--max-memory` in a manifest, and with it the whole workspace. Make it one once that has changed.
const OUTSIDE = { 'thread-memory': 'tools/wasm-threads/memory' }

/// Builds package `pkg` for `target` into the file `out`: in this repository's workspace, or for a
/// package outside it in a temporary one with a copy of `std`. Throws when the compiler fails.
export function build(pkg, target, out) {
  const named = process.env.BLOOD || 'blood'
  const blood = named.includes('/') ? resolve(ROOT, named) : named
  const args = ['build', pkg, '--cdylib', '--target', target, '-o', resolve(out)]
  const run = (cwd) => {
    const { status, signal, error } = spawnSync(blood, args, { cwd, stdio: 'inherit' })
    if (status !== 0) throw new Error(`${blood} ${args.join(' ')}: ${error?.message ?? `exit ${status ?? signal}`}`)
  }
  if (!Object.hasOwn(OUTSIDE, pkg)) return run(ROOT)
  const workspace = mkdtempSync(join(tmpdir(), 'wasm-threads-workspace-'))
  try {
    cpSync(join(ROOT, 'std'), join(workspace, 'std'), { recursive: true })
    cpSync(join(ROOT, OUTSIDE[pkg]), join(workspace, 'package'), { recursive: true })
    writeFileSync(join(workspace, 'workspace.blood'), 'Workspace { members: ["std", "package"] }\n')
    run(workspace)
  } finally {
    rmSync(workspace, { recursive: true, force: true })
  }
}
