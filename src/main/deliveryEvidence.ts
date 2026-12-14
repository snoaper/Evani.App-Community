// How the files a worker's report lists stand in git, for the zero-token delivery check
// (deliveryEvidenceCore.ts decides; threadRepair.ts wires it). Read-only: `git rev-parse`,
// `git status` and `git log` on just those files, hidden, with a timeout. Never a model call.

import { execFile } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import type { FileState } from './deliveryEvidenceCore'

const TIMEOUT_MS = 10_000

function git(cwd: string, args: string[]): Promise<string | null> {
  return new Promise((resolve) => {
    try {
      execFile('git', ['--no-optional-locks', '-c', 'core.quotepath=off', ...args], { cwd, windowsHide: true, timeout: TIMEOUT_MS, maxBuffer: 4 << 20 }, (err, out) => resolve(err ? null : String(out)))
    } catch {
      resolve(null)
    }
  })
}

// The real path (long names, real case), through the nearest part that exists: a report may write
// a path differently from git (8.3 short names, other case, a file since deleted).
function canon(p: string, depth = 0): string {
  const full = path.resolve(p)
  try {
    return fs.realpathSync.native(full)
  } catch {
    const parent = path.dirname(full)
    return parent === full || depth > 40 ? full : path.join(canon(parent, depth + 1), path.basename(full))
  }
}

const isDir = (p: string): boolean => {
  try { return fs.statSync(p).isDirectory() } catch { return false }
}

const key = (p: string): string => {
  const k = p.replace(/\\/g, '/').replace(/\/+$/, '')
  return process.platform === 'win32' ? k.toLowerCase() : k
}

// Each file's state; null when the folder isn't a git repository or git couldn't be read.
export async function gitFileStates(folder: string, files: string[], since?: number): Promise<{ file: string; state: FileState }[] | null> {
  if (!files.length) return []
  const top = (await git(folder, ['rev-parse', '--show-toplevel']))?.trim()
  if (!top) return null
  const root = canon(top)
  const rel = new Map<string, string>() // file -> path relative to the repository (forward slashes)
  for (const f of files) {
    const r = path.relative(root, canon(f))
    if (r && !r.startsWith('..') && !path.isAbsolute(r)) rel.set(f, r.replace(/\\/g, '/'))
  }
  const inside = [...rel.values()]
  const status = new Map<string, string>()
  const committed = new Set<string>()
  if (inside.length) {
    const out = await git(root, ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--ignored', '--', ...inside])
    if (out === null) return null
    const parts = out.split('\0')
    for (let i = 0; i < parts.length; i++) {
      const e = parts[i]
      if (e.length < 4) continue
      const code = e.slice(0, 2)
      status.set(key(e.slice(3)), code)
      if (code[0] === 'R' || code[0] === 'C') i++ // a rename's source path follows
    }
    if (since) {
      const log = await git(root, ['log', `--since=${new Date(since).toISOString()}`, '--name-only', '--format=', '--', ...inside])
      for (const line of (log ?? '').split(/\r?\n/)) if (line.trim()) committed.add(key(line.trim()))
    }
  }
  return files.map((file) => {
    const r = rel.get(file)
    const exists = fs.existsSync(file)
    if (!r) return { file, state: exists ? 'outside' : 'outside-absent' }
    const k = key(r)
    // An ignored folder shows as one entry ("dir/", read here without its slash): a file under it is ignored too.
    const code = status.get(k) ?? [...status].find(([p, c]) => c === '!!' && k.startsWith(`${p}/`))?.[1]
    if (code === '!!') return { file, state: exists ? 'ignored' : 'absent' }
    if (code) return { file, state: 'changed' }
    if (committed.has(k)) return { file, state: 'committed' }
    // A folder its report names (its pictures, its notes): what changed inside it, else that it is there.
    if (exists && isDir(file)) {
      const under = (p: string) => p.startsWith(`${k}/`)
      if ([...status].some(([p, c]) => under(p) && c !== '!!')) return { file, state: 'changed' }
      if ([...committed].some(under)) return { file, state: 'committed' }
      if ([...status].some(([p, c]) => under(p) && c === '!!')) return { file, state: 'ignored' }
      return { file, state: 'folder' }
    }
    return { file, state: exists ? 'unchanged' : 'absent' }
  })
}
