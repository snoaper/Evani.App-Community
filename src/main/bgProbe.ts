// One look at the programs of the background commands a worker waits for (sessionLifeCore.ts reads
// it): their whole process tree's processor time so far (finished programs included), how many
// programs it has had, the size of their output file and changes in their working folder. Windows:
// one PowerShell listing plus what Evani.App's process owner hears as it happens; macOS and Linux: ps.
// Read-only: it never stops or changes anything. No model call. (Why: bgTreeCore.ts.)
//
// Its own cost: the listing runs only while a worker waits on a background command, once every
// PROBE_EVERY_MS (one PowerShell, ~0.5–1 s of one core every 4 minutes); the owner's start and exit
// lines are kept in a map as they arrive (no polling); a folder watch is one Windows change
// notification that closes at the first change and re-arms a minute later, so a build writing
// thousands of files costs one callback a minute.

import fs from 'node:fs'
import path from 'node:path'
import { CPU_SCRIPT, PROBE_EVERY_MS, parseCpuRows, type CpuRow, type ProbeSample } from './sessionLifeCore'
import { ProcActivity, TreeLedger, commandTree, shellTreeUnder } from './bgTreeCore'
import { powershellExe, run } from './resourceRows'
import { onWorkJobLine } from './processJob'

// "[[dd-]hh:]mm:ss" (ps's cumulative time) in ms.
function psTimeMs(t: string): number {
  const m = /^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+(?:\.\d+)?)$/.exec(t.trim())
  if (!m) return 0
  return ((Number(m[1] ?? 0) * 24 + Number(m[2] ?? 0)) * 3600 + Number(m[3]) * 60 + Number(m[4])) * 1000
}

async function cpuRows(): Promise<CpuRow[] | null> {
  if (process.platform === 'win32') {
    const out = await run(powershellExe(), ['-NoProfile', '-NonInteractive', '-Command', CPU_SCRIPT], 20_000)
    return out ? parseCpuRows(out) : null
  }
  const out = await run('ps', ['-axo', 'pid=,ppid=,time=,command='], 10_000)
  if (!out) return null
  return out
    .split(/\r?\n/)
    .map((l) => /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/.exec(l))
    .filter((m): m is RegExpExecArray => !!m)
    .map((m) => ({ pid: Number(m[1]), ppid: Number(m[2]), cpuMs: psTimeMs(m[3]), cmd: m[4] }))
}

const sizeOf = (file?: string): number | null => {
  if (!file) return null
  try {
    return fs.statSync(file).size
  } catch {
    return null
  }
}

// Every program that joins or leaves a worker's session job, as the owner says it (both helpers).
const activity = new ProcActivity()
onWorkJobLine((l) => {
  if (l.kind === 'proc') activity.started(l.pid, l.parent, l.created, Date.now())
  else if (l.kind === 'gone') activity.ended(l.pid, l.created, l.cpuMs, Date.now())
})

// ---- Its working folder ----

const REARM_MS = 60_000

// The folder a command works in: a leading `cd <folder> &&` (Git Bash or Windows form), else the job's.
export function folderOf(command: string, cwd?: string): string | null {
  const m = /^\s*cd\s+(?:"([^"]+)"|'([^']+)'|([^\s;&|]+))\s*(?:&&|;)/.exec(command)
  let dir = m ? (m[1] ?? m[2] ?? m[3]) : ''
  if (dir) {
    dir = dir.replace(/^\/([a-zA-Z])(?=\/|$)/, (_s, d: string) => `${d.toUpperCase()}:`)
    if (!path.isAbsolute(dir) && cwd) dir = path.resolve(cwd, dir)
  }
  for (const d of [dir, cwd ?? '']) {
    if (!d) continue
    try {
      if (fs.statSync(d).isDirectory()) return d
    } catch {
      // Not there: the next one.
    }
  }
  return null
}

// Changes under a folder, counted cheaply: the watch closes at the first change and re-arms later.
class FolderWatch {
  changes = 0
  private w: fs.FSWatcher | null = null
  private timer: NodeJS.Timeout | null = null
  private closed = false
  private dir: string
  ok = false

  constructor(dir: string) {
    this.dir = dir
    this.arm()
  }

  private arm(): void {
    this.timer = null
    if (this.closed) return
    try {
      this.w = fs.watch(this.dir, { recursive: true, persistent: false }, (_e, name) => {
        // Git's own bookkeeping (another job's status or commit) isn't this command's work.
        if (name && /^\.git(?:[\\/]|$)/.test(String(name))) return
        this.changes++
        this.pause()
      })
      this.w.on('error', () => this.pause())
      this.ok = true
    } catch {
      this.w = null
    }
  }

  private pause(): void {
    try {
      this.w?.close()
    } catch {
      // Already closed.
    }
    this.w = null
    if (this.closed || this.timer) return
    this.timer = setTimeout(() => this.arm(), REARM_MS)
    this.timer.unref?.()
  }

  close(): void {
    this.closed = true
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
    this.pause()
  }
}

// ---- Per command ----

interface Watched {
  ledger: TreeLedger
  watch: FolderWatch | null
  seenAt: number
}

const watched = new Map<string, Watched>()
// A command not looked at for this long isn't waited on any more: its ledger and watch go.
const FORGET_MS = 3 * PROBE_EVERY_MS + 60_000

export function forgetCommand(id: string): void {
  watched.get(id)?.watch?.close()
  watched.delete(id)
}

function stateOf(c: { id: string; command: string; cwd?: string }, at: number): Watched {
  let w = watched.get(c.id)
  if (!w) {
    // Folder watches: Windows (one change notification) and macOS (FSEvents); Linux's recursive
    // watch walks the whole tree, so not there.
    const dir = process.platform === 'win32' || process.platform === 'darwin' ? folderOf(c.command, c.cwd) : null
    const watch = dir ? new FolderWatch(dir) : null
    w = { ledger: new TreeLedger(), watch: watch?.ok ? watch : null, seenAt: at }
    watched.set(c.id, w)
  }
  w.seenAt = at
  return w
}

/**
 * Whether each command still has programs running (its process tree, found by its command line: commandTree). One
 * listing for the whole list. null: the process list couldn't be read (nothing is concluded then). The computer queue's
 * look for slots whose programs are gone (computerQueue.ts).
 */
export async function commandsAlive(list: readonly { id: string; command: string }[]): Promise<Map<string, boolean> | null> {
  if (!list.length) return new Map()
  const rows = await cpuRows()
  if (!rows) return null
  return new Map(list.map((c) => [c.id, !!commandTree(rows, c)] as const))
}

/**
 * Each command's process tree in one listing: its whole CPU time so far and its programs' ids, or null when none of its
 * programs runs. The computer queue's look (computerQueue.ts): a running job's programs, and a helper's unqueued
 * command that may turn out heavy. null for the whole map: the process list couldn't be read.
 */
// `under`: the helper's engine program; its programs are its PowerShell and cmd shells found by ancestry (shellTreeUnder),
// not by the command line.
export async function commandsCpu(list: readonly { id: string; command: string; under?: number }[]): Promise<Map<string, { cpuMs: number; pids: number[] } | null> | null> {
  if (!list.length) return new Map()
  const rows = await cpuRows()
  if (!rows) return null
  return new Map(
    list.map((c) => {
      const tree = c.under ? shellTreeUnder(rows, c.under) : commandTree(rows, c)
      return [c.id, tree ? { cpuMs: tree.members.reduce((t, r) => t + r.cpuMs, 0), pids: tree.members.map((r) => r.pid) } : null] as const
    })
  )
}

/** One listing of the computer's programs (id, parent, CPU time, command line); null: it couldn't be read. */
export const processRows = (): Promise<CpuRow[] | null> => cpuRows()

// One sample per command, at `at`. null: the process list couldn't be read (nothing is concluded then).
export async function sampleCommands(list: readonly { id: string; command: string; outputFile?: string; cwd?: string }[], at = Date.now()): Promise<{ id: string; sample: ProbeSample }[] | null> {
  for (const [id, w] of watched) if (at - w.seenAt > FORGET_MS) forgetCommand(id)
  activity.prune(at)
  if (!list.length) return []
  const states = list.map((c) => ({ c, w: stateOf(c, at) }))
  const rows = await cpuRows()
  if (!rows) return null
  return states.map(({ c, w }) => {
    const tree = commandTree(rows, c)
    if (tree) w.ledger.note(tree.members, process.platform === 'win32' ? activity : undefined)
    return {
      id: c.id,
      sample: {
        at,
        cpuMs: tree ? w.ledger.cpuMs : null,
        procs: tree ? w.ledger.procs : null,
        outBytes: sizeOf(c.outputFile),
        files: w.watch ? w.watch.changes : null
      }
    }
  })
}
