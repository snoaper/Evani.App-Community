// Disk clean-up's folder sizes, fast (no Electron). One "size job" names folders to walk (roots)
// and folders inside them whose own totals are wanted (marks); the answer is a total per folder.
//
// Two engines, the same job and the same answer:
//   - fast: the Rust scanner in the shell (`evani-shell.exe --disk-scan`, rust-shell/procown/src/
//     diskscan.rs), started as a child so a crash can't take Evani.App down. Many threads,
//     NtQueryDirectoryFile, background priority, allocated sizes, links never followed, cloud-only
//     files as 0, hard links once. It reads the job as one JSON line on stdin and writes JSON lines
//     (start, progress every ~150 ms, dir, done). Cancel: a `cancel` line, then its PID is killed.
//   - node: the fallback here (a dev copy, an older shell, or the scanner failed to start). The same
//     rules where Node can see them (links never followed, hard links once); sizes are file sizes.
// Read-only: nothing here deletes, opens a file or follows a link.
// Tests: tests/diskFastScan.test.mjs (temp folders, a fake scanner, the real one when it's built).

import fs from 'node:fs'
import path from 'node:path'
import { spawn } from 'node:child_process'

// A bare repository has no `.git` entry: git's own files (HEAD, objects, refs) sit at its top. A folder holding all
// three counts as "a git project inside" as well (the final look, 12 Nov 2026, F1d: one holding commits found
// nowhere else went as bulk). The Rust scanner must say the same (rust-shell/procown/src/diskscan.rs).
export const bareShape = (names: readonly string[]): boolean => names.includes('HEAD') && names.includes('objects') && names.includes('refs')

export interface SizeJob {
  roots: string[]
  marks?: string[]
  depth?: number // report every folder this deep under a root (default 1)
  repoDepth?: number // report folders holding their own .git this deep (default 3)
  threads?: number // 0: the scanner picks (CPU count minus 2, at most 8)
  intervalMs?: number // progress every so often (default 150)
  // How gently the fast scanner runs: 'background' (the default: Windows background mode, very low disk priority) or
  // 'low' (normal disk priority, below-normal CPU): the check of every project, which the owner waits for (8 Dec 2026:
  // the same walk took 220 s in background mode on his busy PC). An older scanner ignores it and stays in background mode.
  priority?: 'background' | 'low'
}

export interface DirSize {
  path: string
  root: number // which of the job's roots it is under
  depth: number
  bytes: number // file sizes
  alloc: number // space taken on disk (the node engine: the same as bytes)
  files: number
  dirs: number
  newest: number // the newest change inside, itself included (ms)
  git: boolean // a .git somewhere inside
  repo: boolean // holds its own .git
  partial: boolean // something inside couldn't be read (or the scan was stopped)
  mark: boolean
  link: boolean // the root itself is a link: never entered
  missing: boolean
}

export interface SizeTotals {
  files: number
  dirs: number
  bytes: number
  alloc: number
  links: number
  cloud: number
  hardlinks: number
  errors: number
}

export interface SizeProgress extends SizeTotals {
  ms: number
  roots: [number, number, number][] // per root: files, space on disk, bytes so far
}

export interface SizeResult {
  engine: 'fast' | 'node'
  dirs: DirSize[]
  totals: SizeTotals
  ms: number
  cancelled: boolean
  threads?: number
  background?: boolean
}

export interface SizeRun {
  result: Promise<SizeResult>
  cancel: () => void
  pid?: number
}

export type OnProgress = (p: SizeProgress) => void

const ZERO: SizeTotals = { files: 0, dirs: 0, bytes: 0, alloc: 0, links: 0, cloud: 0, hardlinks: 0, errors: 0 }
const KILL_AFTER_MS = 3_000

// A folder's key: the same spelling for the scanner, Node and git.
// Read once: process.platform is a getter, and sizeKey runs for every file of every job (jobLinks).
const ON_WINDOWS = process.platform === 'win32'
export function sizeKey(p: string): string {
  let s = String(p).replace(/\//g, '\\')
  while (s.length > 3 && s.endsWith('\\')) s = s.slice(0, -1)
  return ON_WINDOWS ? s.toLowerCase() : s.replace(/\\/g, '/')
}

export function sizeMap(r: SizeResult): Map<string, DirSize> {
  return new Map(r.dirs.map((d) => [sizeKey(d.path), d]))
}

// Where the fast scanner is: EVANI_DISK_SCAN_EXE (tests, timings) first, else the installed shell
// when it says it has scan mode (an older shell doesn't: started with the switch it would open
// a second Evani.App, so it is never started without EVANI_SHELL_DISK_SCAN=1).
export function helperCommand(env: NodeJS.ProcessEnv = process.env): { cmd: string; args: string[] } | null {
  const own = env.EVANI_DISK_SCAN_EXE
  if (own && fs.existsSync(own)) return { cmd: own, args: ['--disk-scan'] }
  const shell = env.EVANI_SHELL_EXE
  if (env.EVANI_SHELL_DISK_SCAN === '1' && shell && fs.existsSync(shell)) return { cmd: shell, args: ['--disk-scan'] }
  return null
}

// Splits a byte stream into JSON lines; bad lines are skipped.
export function lineReader(onLine: (v: any) => void): (chunk: Buffer | string) => void {
  let rest = ''
  return (chunk) => {
    rest += String(chunk)
    let i: number
    while ((i = rest.indexOf('\n')) >= 0) {
      const line = rest.slice(0, i).trim()
      rest = rest.slice(i + 1)
      if (!line) continue
      try {
        onLine(JSON.parse(line))
      } catch {
        // Not JSON: ignore it.
      }
    }
  }
}

const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0)

function dirFrom(v: any): DirSize {
  return {
    path: String(v.path ?? ''),
    root: num(v.root),
    depth: num(v.depth),
    bytes: num(v.bytes),
    alloc: num(v.alloc),
    files: num(v.files),
    dirs: num(v.dirs),
    newest: num(v.newest),
    git: !!v.git,
    repo: !!v.repo,
    partial: !!v.partial,
    mark: !!v.mark,
    link: !!v.link,
    missing: !!v.missing
  }
}

const totalsFrom = (v: any): SizeTotals => ({
  files: num(v.files),
  dirs: num(v.dirs),
  bytes: num(v.bytes),
  alloc: num(v.alloc),
  links: num(v.links),
  cloud: num(v.cloud),
  hardlinks: num(v.hardlinks),
  errors: num(v.errors)
})

const jobLine = (job: SizeJob): string =>
  JSON.stringify({ roots: job.roots, marks: job.marks ?? [], depth: job.depth ?? 1, repo_depth: job.repoDepth ?? 3, threads: job.threads ?? 0, interval_ms: job.intervalMs ?? 150, ...(job.priority ? { priority: job.priority } : {}) }) + '\n'

// The fast scanner as a child process. Rejects when it couldn't start or stopped without an answer.
export function runHelper(cmd: string, args: string[], job: SizeJob, onProgress?: OnProgress): SizeRun {
  const started = Date.now()
  const child = spawn(cmd, args, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
  const dirs: DirSize[] = []
  let done: any = null
  let start: any = null
  let killTimer: NodeJS.Timeout | null = null
  let stopped = false
  const result = new Promise<SizeResult>((resolve, reject) => {
    child.on('error', (e) => reject(e))
    child.stdout!.on(
      'data',
      lineReader((v) => {
        if (v?.t === 'start') start = v
        else if (v?.t === 'progress') onProgress?.({ ...totalsFrom(v), ms: num(v.ms), roots: Array.isArray(v.roots) ? v.roots.map((r: any) => [num(r?.[0]), num(r?.[1]), num(r?.[2])]) : [] })
        else if (v?.t === 'dir') dirs.push(dirFrom(v))
        else if (v?.t === 'done') {
          done = v
          try {
            child.stdin!.end() // the scanner may go now
          } catch {
            // Already closed.
          }
        }
      })
    )
    child.stderr!.on('data', () => {})
    child.on('close', (code) => {
      if (killTimer) clearTimeout(killTimer)
      if (done) return resolve({ engine: 'fast', dirs, totals: totalsFrom(done), ms: num(done.ms) || Date.now() - started, cancelled: !!done.cancelled, threads: num(start?.threads), background: !!start?.background })
      if (stopped) return resolve({ engine: 'fast', dirs: [], totals: { ...ZERO }, ms: Date.now() - started, cancelled: true })
      reject(new Error(`the disk scanner stopped without an answer (exit ${code ?? 'signal'})`))
    })
    child.stdin!.on('error', () => {})
    child.stdin!.write(jobLine(job))
  })
  return {
    result,
    pid: child.pid,
    cancel: () => {
      if (stopped || done) return
      stopped = true
      try {
        child.stdin!.write('cancel\n')
      } catch {
        // It's gone already.
      }
      // The hard stop: this child, by its PID, if it hasn't ended by itself.
      killTimer = setTimeout(() => {
        if (child.exitCode === null && child.pid) {
          try {
            process.kill(child.pid)
          } catch {
            // Ended meanwhile.
          }
        }
      }, KILL_AFTER_MS)
      killTimer.unref?.()
    }
  }
}

// ---- The Node fallback ----

interface WalkNode {
  parent: number
  root: number
  depth: number
  path: string
  bytes: number
  files: number
  dirs: number
  newest: number
  git: boolean
  repo: boolean
  partial: boolean
  mark: boolean
}

const CONCURRENCY = 12

export function walkNode(job: SizeJob, onProgress?: OnProgress): SizeRun {
  let cancel = false
  const started = Date.now()
  const depth = job.depth ?? 1
  const repoDepth = job.repoDepth ?? 3
  const marks = new Set((job.marks ?? []).map(sizeKey))
  const count: SizeTotals = { ...ZERO }
  const perRoot: [number, number, number][] = job.roots.map(() => [0, 0, 0])
  const seen = new Set<string>()
  const nodes: WalkNode[] = []
  const flags: { link: boolean; missing: boolean }[] = []

  const result = (async (): Promise<SizeResult> => {
    const queue: number[] = []
    for (let i = 0; i < job.roots.length; i++) {
      const p = job.roots[i]
      let st: fs.Stats | null = null
      try {
        st = await fs.promises.lstat(p)
      } catch {
        // Missing.
      }
      const link = !!st?.isSymbolicLink()
      const missing = !st || (!st.isDirectory() && !link)
      flags.push({ link, missing })
      nodes.push({ parent: -1, root: i, depth: 0, path: p, bytes: 0, files: 0, dirs: 0, newest: st?.mtimeMs ?? 0, git: false, repo: false, partial: false, mark: false })
      if (!link && !missing) queue.push(i)
    }
    const timer = onProgress ? setInterval(() => onProgress({ ...count, ms: Date.now() - started, roots: perRoot.map((r) => [...r] as [number, number, number]) }), job.intervalMs ?? 150) : null
    const visit = async (idx: number): Promise<void> => {
      const n = nodes[idx]
      let entries: fs.Dirent[]
      try {
        entries = await fs.promises.readdir(n.path, { withFileTypes: true })
      } catch {
        n.partial = true
        count.errors++
        return
      }
      if (bareShape(entries.map((e) => e.name))) n.git = true
      for (const e of entries) {
        if (cancel) return
        const p = path.join(n.path, e.name)
        if (e.name.toLowerCase() === '.git') n.git = n.repo = true
        let s: fs.BigIntStats
        try {
          s = await fs.promises.lstat(p, { bigint: true })
        } catch {
          n.partial = true
          continue
        }
        const mtime = Number(s.mtimeMs)
        if (mtime > n.newest) n.newest = mtime
        if (s.isSymbolicLink()) {
          count.links++
          continue
        }
        if (s.isDirectory()) {
          n.dirs++
          count.dirs++
          nodes.push({ parent: idx, root: n.root, depth: n.depth + 1, path: p, bytes: 0, files: 0, dirs: 0, newest: mtime, git: false, repo: false, partial: false, mark: marks.has(sizeKey(p)) })
          queue.push(nodes.length - 1)
          continue
        }
        n.files++
        count.files++
        perRoot[n.root][0]++
        if (s.nlink > 1n) {
          const id = `${s.dev}:${s.ino}`
          if (seen.has(id)) {
            count.hardlinks++
            continue
          }
          seen.add(id)
        }
        const size = Number(s.size)
        n.bytes += size
        count.bytes += size
        count.alloc += size
        perRoot[n.root][1] += size
        perRoot[n.root][2] += size
      }
    }
    try {
      let active = 0
      await new Promise<void>((resolve) => {
        const pump = () => {
          if (cancel && active === 0) return resolve()
          while (!cancel && active < CONCURRENCY && queue.length) {
            const idx = queue.pop()!
            active++
            visit(idx).finally(() => {
              active--
              pump()
            })
          }
          if (active === 0 && (!queue.length || cancel)) resolve()
        }
        pump()
      })
    } finally {
      if (timer) clearInterval(timer)
    }
    onProgress?.({ ...count, ms: Date.now() - started, roots: perRoot.map((r) => [...r] as [number, number, number]) })
    // Children come after their parent: add up from the end.
    const sum = nodes.map((n) => ({ ...n }))
    for (let i = sum.length - 1; i >= 0; i--) {
      const p = sum[i].parent
      if (p < 0) continue
      const t = sum[p]
      t.bytes += sum[i].bytes
      t.files += sum[i].files
      t.dirs += sum[i].dirs
      t.newest = Math.max(t.newest, sum[i].newest)
      t.git ||= sum[i].git
      t.partial ||= sum[i].partial
    }
    const dirs: DirSize[] = []
    sum.forEach((t, i) => {
      const n = nodes[i]
      if (!(n.depth <= depth || n.mark || (n.repo && n.depth <= repoDepth))) return
      const f = n.parent < 0 ? flags[n.root] : { link: false, missing: false }
      dirs.push({ path: n.path, root: n.root, depth: n.depth, bytes: t.bytes, alloc: t.bytes, files: t.files, dirs: t.dirs, newest: t.newest, git: t.git, repo: n.repo, partial: t.partial || (cancel && !f.link && !f.missing), mark: n.mark, link: f.link, missing: f.missing })
    })
    return { engine: 'node', dirs, totals: { ...count }, ms: Date.now() - started, cancelled: cancel }
  })()
  return {
    result,
    cancel: () => {
      cancel = true
    }
  }
}

// The outermost of these paths (the rest are inside one of them), for a job's roots.
export function outermost(paths: readonly string[]): string[] {
  const keys = [...new Set(paths.map(sizeKey))].sort((a, b) => a.length - b.length)
  const byKey = new Map(paths.map((p) => [sizeKey(p), p]))
  const kept = new Set<string>()
  const out: string[] = []
  for (const k of keys) {
    const parts = k.split(/[\\/]/)
    let inside = false
    for (let i = 1; i < parts.length && !inside; i++) inside = kept.has(sizeKey(parts.slice(0, i).join('\\')))
    if (inside) continue
    kept.add(k)
    out.push(byKey.get(k)!)
  }
  return out
}

// Sizes of a few folders (one project's candidates): each outermost one walked, the rest marked.
export async function sizesOf(dirs: readonly string[], o: { helper?: { cmd: string; args: string[] } | null; log?: (line: string) => void } = {}): Promise<Map<string, DirSize>> {
  if (!dirs.length) return new Map()
  const r = await runSizes({ roots: outermost(dirs), marks: [...dirs], depth: 0, repoDepth: 0 }, undefined, o).result
  return sizeMap(r)
}

// The fast scanner when there is one, else (or when it can't start or answer) the Node walk.
export function runSizes(job: SizeJob, onProgress?: OnProgress, o: { helper?: { cmd: string; args: string[] } | null; log?: (line: string) => void } = {}): SizeRun {
  const helper = o.helper === undefined ? helperCommand() : o.helper
  if (!helper) return walkNode(job, onProgress)
  let current: SizeRun
  let cancelled = false
  try {
    current = runHelper(helper.cmd, helper.args, job, onProgress)
  } catch (e) {
    o.log?.(`disk clean-up: the fast scanner couldn't start (${(e as Error).message}); using the slower one`)
    return walkNode(job, onProgress)
  }
  const first = current
  const result = first.result.catch((e) => {
    if (cancelled) return { engine: 'fast' as const, dirs: [], totals: { ...ZERO }, ms: 0, cancelled: true }
    o.log?.(`disk clean-up: the fast scanner failed (${(e as Error).message}); using the slower one`)
    current = walkNode(job, onProgress)
    return current.result
  })
  return {
    result,
    pid: first.pid,
    cancel: () => {
      cancelled = true
      current.cancel()
    }
  }
}
