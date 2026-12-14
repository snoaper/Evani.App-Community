// "Busy build, or a real hang?" The whole process tree of a background command a worker waits for,
// counted so that work done in short-lived programs isn't lost (sessionLifeCore.ts reads it).
//
// Why (2026-10-27, Evani.Dev worktrees and our own npm test runs): the stuck-command alarm stopped
// builds that were busy. It summed the processor time of the command's programs that were still
// running at each look, every 4 minutes. A build or test suite works through many short-lived children
// (rustc, test binaries, node, Chrome); once one exits its time drops out of that sum, so a tree that
// kept a core busy read as "no processor time" (measured: 3.6 s, then 0.7 s, 12 s apart, while one core
// stayed busy). And `cargo xtask check --full` prints nothing for 8–11 minutes per step.
//
// What it does now:
//   - a ledger per command, keyed by process id + start time (ids are reused): the most processor time
//     each of its programs was ever seen with stays counted after the program exits, so the tree's total
//     only grows;
//   - Evani.App's process owner already hears every program that joins or leaves a worker's session job,
//     as it happens (processJob.ts "proc"/"gone"); ProcActivity keeps those, so a child that started and
//     ended between two looks is still seen (and, from an owner that reports it, its final processor time);
//   - how many programs the tree has had (new programs starting is progress).
// Folder changes are bgProbe.ts's (a file watch); output growth is sessionLifeCore.ts's.
//
// Pure: no Electron, no I/O (tests/bgTree.test.mjs).

import { carriesCommand, normCommand } from './procAttrCore'

export interface CpuRow {
  pid: number
  ppid: number
  cpuMs: number // processor time since it started (kernel + user)
  cmd: string
  created?: string // its start time (Windows file time, 100 ns), when the listing gives it
}

// A process's identity for good: its id and its start time to the millisecond. The process list and
// the owner read the start time at different precisions (1 µs and 100 ns); whole milliseconds agree.
export function procKey(pid: number, created?: string | number): string {
  const c = created === undefined || created === '' ? '' : String(created)
  if (!/^\d+$/.test(c)) return `${pid}:`
  return `${pid}:${c.length > 4 ? c.slice(0, -4) : '0'}`
}

// A row's start time in whole ms of Windows file time; 0 when the listing didn't give it.
const startMs = (created?: string): number => (created && /^\d{5,}$/.test(created) ? Number(created.slice(0, -4)) : 0)

// Windows reuses process ids: a row whose parent id names a program that started after it is not that program's
// child (its real parent has ended and the id went to someone else). 2026-11-09: a helper's shell got the reused id of
// the window shell's long-gone parent, so the walk below took in the whole of Evani.App (its window's WebView2, its
// engine, its chat launchers) as the job's programs, and the job's leftover cleanup closed them: the window went blank.
// A second of slack, as procRegistryCore.liveTree allows (the listing reads start times at 1 µs, the owner at 100 ns).
export function startedBeforeParent(child: CpuRow, parent: CpuRow): boolean {
  const c = startMs(child.created)
  const p = startMs(parent.created)
  return c > 0 && p > 0 && c + 1000 < p
}

// The outermost process whose command line carries the command (Git Bash's "eval '<command>'") or its
// output file (the PowerShell tool's cmd.exe), and everything it started. null: none of it is running.
export function commandTree(rows: readonly CpuRow[], c: { command: string; outputFile?: string }): { roots: CpuRow[]; members: CpuRow[] } | null {
  const needle = normCommand(c.command).slice(0, 200)
  const file = c.outputFile ? normCommand(c.outputFile) : ''
  if (needle.length < 8 && !file) return null
  // The shell that runs it says "eval '<command>'": a program that only mentions the command (a search
  // for it, another step quoting it) isn't it, and neither is a longer command that only starts the same way (another
  // project's `run-low.mjs cargo xtask check --full --app-dir …` is not this job's `… check --full`, 2026-12-11).
  const hit = (r: CpuRow) => {
    const cmd = normCommand(r.cmd)
    return (needle.length >= 8 && carriesCommand(cmd, `eval ${c.command}`)) || (!!file && cmd.includes(file))
  }
  const byPid = new Map(rows.map((r) => [r.pid, r] as const))
  const roots = rows.filter((r) => hit(r) && !(byPid.has(r.ppid) && hit(byPid.get(r.ppid)!) && !startedBeforeParent(r, byPid.get(r.ppid)!)))
  if (!roots.length) return null
  const kids = new Map<number, CpuRow[]>()
  for (const r of rows) kids.set(r.ppid, [...(kids.get(r.ppid) ?? []), r])
  const members: CpuRow[] = []
  const seen = new Set<number>()
  const walk = (r: CpuRow) => {
    if (seen.has(r.pid)) return
    seen.add(r.pid)
    members.push(r)
    for (const k of kids.get(r.pid) ?? []) if (k.pid !== r.pid && !startedBeforeParent(k, r)) walk(k)
  }
  roots.forEach(walk)
  return { roots, members }
}

// A helper's PowerShell and cmd shells, found by ancestry (2026-10-31): the PowerShell tool's command line doesn't carry
// the command (no "eval '<command>'"), so a PowerShell command that skipped the computer queue was never found and never
// counted on its helper's row. In a session of its own (the helper host) every shell the engine starts is that helper's:
// the engine's direct shell children and everything they started. The engine itself (the model's stream) and its tool
// servers are never counted; Git Bash shells neither (commandTree finds those by their command line). null: none runs.
const SHELL_EXE = /(?:^|[\\/\s"'])(?:powershell|pwsh|cmd)(?:\.exe)?(?=["'\s]|$)/i
export function shellTreeUnder(rows: readonly CpuRow[], enginePid: number): { roots: CpuRow[]; members: CpuRow[] } | null {
  if (!Number.isInteger(enginePid) || enginePid <= 0) return null
  const engine = rows.find((r) => r.pid === enginePid)
  const roots = rows.filter((r) => r.ppid === enginePid && r.pid !== enginePid && SHELL_EXE.test(String(r.cmd ?? '').slice(0, 300)) && !(engine && startedBeforeParent(r, engine)))
  if (!roots.length) return null
  const kids = new Map<number, CpuRow[]>()
  for (const r of rows) kids.set(r.ppid, [...(kids.get(r.ppid) ?? []), r])
  const members: CpuRow[] = []
  const seen = new Set<number>([enginePid])
  const walk = (r: CpuRow) => {
    if (seen.has(r.pid)) return
    seen.add(r.pid)
    members.push(r)
    for (const k of kids.get(r.pid) ?? []) if (!startedBeforeParent(k, r)) walk(k)
  }
  roots.forEach(walk)
  return { roots, members }
}

// ---- What the process owner heard ----

export interface ActivityRec {
  pid: number
  parent: number
  key: string
  createdMs: number // start time, ms of Windows file time (only compared, never shown)
  startedAt: number // when it was heard (Date.now())
  endedAt?: number
  cpuMs?: number // its final processor time, when the owner reports it at exit
}

// Records of programs that ended this long ago are dropped: the ledgers have counted them by then
// (they are looked at every few minutes).
export const ACTIVITY_KEEP_MS = 30 * 60_000
const ACTIVITY_MAX = 50_000

const msOf = (created: string): number => startMs(created)

export class ProcActivity {
  private recs = new Map<string, ActivityRec>()
  private byPid = new Map<number, ActivityRec[]>()

  // "proc <session> <pid> <parent> <created> …": a program joined a session's job.
  started(pid: number, parent: number, created: string, now: number): void {
    const key = procKey(pid, created)
    if (this.recs.has(key)) return
    const rec: ActivityRec = { pid, parent, key, createdMs: msOf(created), startedAt: now }
    this.recs.set(key, rec)
    this.byPid.set(pid, [...(this.byPid.get(pid) ?? []).filter((r) => this.recs.get(r.key) === r), rec])
    if (this.recs.size > ACTIVITY_MAX) this.prune(now, true)
  }

  // "gone <pid> <created> [<cpu in 100 ns>]": it exited.
  ended(pid: number, created: string, cpuMs: number | undefined, now: number): void {
    const rec = created ? this.recs.get(procKey(pid, created)) : [...(this.byPid.get(pid) ?? [])].reverse().find((r) => r.endedAt === undefined)
    if (!rec) return
    rec.endedAt = now
    if (cpuMs !== undefined && Number.isFinite(cpuMs) && cpuMs >= 0) rec.cpuMs = cpuMs
  }

  prune(now: number, hard = false): void {
    for (const [k, r] of this.recs) {
      const old = r.endedAt !== undefined ? now - r.endedAt > ACTIVITY_KEEP_MS : now - r.startedAt > 24 * 60 * 60_000
      if (old || (hard && r.endedAt !== undefined && now - r.endedAt > ACTIVITY_KEEP_MS / 6)) this.recs.delete(k)
    }
    for (const [pid, list] of this.byPid) {
      const left = list.filter((r) => this.recs.get(r.key) === r)
      if (left.length) this.byPid.set(pid, left)
      else this.byPid.delete(pid)
    }
  }

  get size(): number {
    return this.recs.size
  }

  // Every program it heard of whose chain of parents reaches one of `members` (by id + start time):
  // the tree's programs, including those that started and ended between two looks.
  descendants(members: ReadonlySet<string>): ActivityRec[] {
    const verdict = new Map<string, boolean>()
    // Members by id, for a parent the owner didn't report (Evani.App restarted mid-build, say).
    const memberStarts = new Map<number, number[]>()
    for (const k of members) {
      const m = /^(\d+):(\d*)$/.exec(k)
      if (m && m[2]) memberStarts.set(Number(m[1]), [...(memberStarts.get(Number(m[1])) ?? []), Number(m[2])])
    }
    const memberParent = (r: ActivityRec) => (memberStarts.get(r.parent) ?? []).some((ms) => ms <= r.createdMs)
    const parentOf = (r: ActivityRec): ActivityRec | undefined => {
      // Its parent: the latest program with that id that started no later than it did.
      let best: ActivityRec | undefined
      for (const p of this.byPid.get(r.parent) ?? []) if (p !== r && p.createdMs <= r.createdMs && (!best || p.createdMs > best.createdMs)) best = p
      return best
    }
    const isIn = (r: ActivityRec): boolean => {
      const chain: ActivityRec[] = []
      let cur: ActivityRec | undefined = r
      let found = false
      for (let i = 0; cur && i < 64; i++) {
        const known = verdict.get(cur.key)
        if (known !== undefined) {
          found = known
          break
        }
        if (members.has(cur.key)) {
          found = true
          break
        }
        chain.push(cur)
        const up = parentOf(cur)
        if (!up && memberParent(cur)) {
          found = true
          break
        }
        cur = up
      }
      for (const c of chain) verdict.set(c.key, found)
      return found
    }
    const out: ActivityRec[] = []
    for (const r of this.recs.values()) if (!members.has(r.key) && isIn(r)) out.push(r)
    return out
  }
}

// ---- One command's running totals ----

export class TreeLedger {
  private cpu = new Map<string, number>()
  private known = new Set<string>() // every program of the tree ever seen (by id + start time)

  // One look: the tree's running programs (from the process list) and what the owner heard of since.
  note(members: readonly CpuRow[], activity?: ProcActivity): void {
    const live = new Set<string>()
    for (const r of members) {
      const k = procKey(r.pid, r.created)
      live.add(k)
      this.add(k, r.cpuMs)
    }
    if (!activity) return
    // Programs the tree had before (they may have exited) count as its members too: their children are its.
    const anchors = new Set([...live, ...this.known])
    for (const r of activity.descendants(anchors)) this.add(r.key, r.cpuMs ?? 0)
  }

  private add(key: string, cpuMs: number): void {
    this.known.add(key)
    this.cpu.set(key, Math.max(this.cpu.get(key) ?? 0, Number.isFinite(cpuMs) ? cpuMs : 0))
  }

  // Processor time of the whole tree so far, finished programs included: it only grows.
  get cpuMs(): number {
    let t = 0
    for (const v of this.cpu.values()) t += v
    return t
  }

  // How many programs the tree has had: it grows when a new one starts.
  get procs(): number {
    return this.known.size
  }
}
