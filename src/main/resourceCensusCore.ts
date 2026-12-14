// Which running programs are Evani.App's work, and how much of the PC they really use.
// Electron-free (tests/resource-guard.test.mjs).
//
// Why it exists. The process manager only lists programs that look "heavy" by name and size,
// one row each. A worker that started four plain node scripts, each running a math library on
// many threads (together 85-90% of the CPU), was not a warning-worthy row. So the guard looks at
// the whole process list, but only when the PC is already over its budget (a free check), and
// adds up what is really used by everything that is Evani.App's:
//   - started (at any depth) by Evani.App itself or by a Claude session (claude.exe),
//   - started by a shell (bash.exe, sh.exe...) under those, or
//   - running with a project folder in its command line.
// Evani.App's own windows are not counted as jobs; Claude sessions and shells count toward the
// total, but are never offered to be closed. One job is a program together with what it started.
//
// Helpers that run on the helper host (docs/helpers-survive-restarts.md) are outside the app's own tree by design (it
// outlives the app), and their program is a copy named claude-<size>-<mtime>. They count as sessions, the host too
// (procFamilyCore.ts), so what they started (python, MCP servers, builds) is counted. A program with no parent left
// that runs in Evani's work folders (a helper ended, its test or build didn't) is a 'folder' job. Windows Defender,
// search indexing and the like are never counted: they aren't Evani's.

export interface ProcRow {
  pid: number
  ppid: number
  name: string // "node.exe"
  cmd: string
  cpuCores: number // cores' worth of CPU it used over the look (1.5 = a core and a half)
  memBytes: number
  created?: string // when it started (Windows: FILETIME; elsewhere: ps's start time), to tell a reused id apart
}

export type WhyMine = 'app' | 'session' | 'shell' | 'folder'

export interface Job {
  rootPid: number
  rootName: string // as the PC lists it, to check it is still the same program before closing
  rootCmd: string
  label: string // plain words: "node run-shard.mjs"
  processes: number
  memBytes: number
  cpuCores: number
  why: WhyMine
  pids: number[]
  // Filled in by the wiring: the process manager's row for the same program, if it has one.
  projectId?: string
  itemId?: string
}

export interface EvaniLoad {
  processes: number
  memBytes: number
  cpuCores: number
  jobs: Job[] // closable jobs, heaviest first
  pids: number[] // every process counted (for the graphics card's per-process counters)
}

export const NO_LOAD: EvaniLoad = { processes: 0, memBytes: 0, cpuCores: 0, jobs: [], pids: [] }

export interface CensusContext {
  appPid: number
  appName: string // Evani.App's own program name (its windows are not jobs)
  projectPaths: string[]
  hosts?: readonly HostRecord[] // live helper hosts: they outlive the app, so they aren't always under appPid
  now?: number
}

import { createdMs, inEvaniWorkFolder, isHostedName, isOrphan, type FamProc, type HostRecord } from './procFamilyCore'

const base = (p: string): string => p.replace(/\\/g, '/').split('/').pop() ?? p
const lower = (s: string): string => s.toLowerCase()
export const noExt = (s: string): string => lower(s).replace(/\.(exe|cmd|bat|com)$/, '')

const SHELL_NAMES = new Set(['bash', 'sh', 'zsh', 'dash', 'fish', 'cmd', 'powershell', 'pwsh', 'git-bash', 'conhost', 'openconsole', 'wsl'])
// Programs that are never a job to offer closing, wherever they sit.
export const NEVER = new Set(['system', 'idle', 'smss', 'csrss', 'wininit', 'winlogon', 'services', 'lsass', 'svchost', 'explorer', 'dwm', 'registry'])

// claude.exe, a helper host's copy of it (evani-inference, as the host itself; on a host from an earlier build,
// claude-<size>-<mtime> and evani-node-<size>-<mtime>).
export const isSession = (name: string): boolean => noExt(name) === 'claude' || isHostedName(name)
export const isShell = (name: string): boolean => SHELL_NAMES.has(noExt(name))

const slashes = (p: string): string => lower(p.replace(/\\/g, '/')).replace(/\/+$/, '')

// A project folder named in a command line (either slash, any case), not just a longer name that starts the same.
export function inProjectFolder(cmd: string, projectPaths: readonly string[]): boolean {
  const text = lower(cmd.replace(/\\/g, '/'))
  return projectPaths.some((p) => {
    const folder = slashes(p)
    if (folder.length < 4) return false
    const at = text.indexOf(folder)
    if (at < 0) return false
    const next = text[at + folder.length]
    return next === undefined || next === '/' || next === ' ' || next === '"' || next === "'" || next === ';'
  })
}

// "node run-shard.mjs": the program and the first thing it was given that looks like a file.
export function jobLabel(row: Pick<ProcRow, 'name' | 'cmd'>): string {
  const program = noExt(row.name) || 'program'
  const words = row.cmd.match(/"[^"]*"|\S+/g) ?? []
  const arg = words.slice(1).map((w) => w.replace(/^"|"$/g, '')).find((w) => !w.startsWith('-') && /[.\\/]/.test(w))
  return arg ? `${program} ${base(arg).slice(0, 60)}` : program
}

// What is Evani.App's among these processes, and the jobs they make up.
export function attribute(rows: readonly ProcRow[], ctx: CensusContext): EvaniLoad {
  const byPid = new Map<number, ProcRow>()
  for (const r of rows) byPid.set(r.pid, r)
  const appName = noExt(ctx.appName)
  // The helper hosts (by their file, checked against the start time) and a lookup for "has no parent left".
  const hostPids = new Set<number>()
  const byFam = new Map<number, FamProc>()
  for (const r of rows) byFam.set(r.pid, { pid: r.pid, ppid: r.ppid, name: r.name, startMs: createdMs(r.created) })
  for (const h of ctx.hosts ?? []) {
    const r = byPid.get(h.pid)
    const at = r ? createdMs(r.created) : undefined
    if (r && (at === undefined || Math.abs(at - h.startedAt) <= 120_000 || isHostedName(r.name))) hostPids.add(h.pid)
  }

  // The chain above a process (nearest first), guarded against loops and reused pids.
  const chainOf = (r: ProcRow): ProcRow[] => {
    const out: ProcRow[] = []
    const seen = new Set<number>([r.pid])
    let cur = r
    for (let i = 0; i < 40; i++) {
      const up = byPid.get(cur.ppid)
      if (!up || seen.has(up.pid)) break
      seen.add(up.pid)
      out.push(up)
      cur = up
    }
    return out
  }

  interface Mine {
    row: ProcRow
    why: WhyMine
    chain: ProcRow[]
  }
  const mine = new Map<number, Mine>()
  for (const r of rows) {
    if (r.pid <= 4 || NEVER.has(noExt(r.name))) continue
    const chain = chainOf(r)
    const underApp = r.pid !== ctx.appPid && chain.some((c) => c.pid === ctx.appPid)
    // Evani.App's own windows (its program, all the way up to it) are not jobs.
    if (r.pid === ctx.appPid || (underApp && noExt(r.name) === appName && chain.slice(0, chain.findIndex((c) => c.pid === ctx.appPid)).every((c) => noExt(c.name) === appName))) continue
    let why: WhyMine | null = null
    if (isHostedName(r.name) || hostPids.has(r.pid) || chain.some((c) => isSession(c.name) || hostPids.has(c.pid)) || (underApp && isSession(r.name))) why = 'session'
    else if (underApp) why = 'app'
    else if (chain.some((c) => isShell(c.name))) why = 'shell'
    else if (inProjectFolder(r.cmd, ctx.projectPaths) || (inEvaniWorkFolder(r.cmd) && isOrphan(r, byFam))) why = 'folder'
    if (why) mine.set(r.pid, { row: r, why, chain })
  }

  // Sessions and shells count in the total, but are never a job to close.
  const plain = (m: Mine): boolean => !isSession(m.row.name) && !isShell(m.row.name) && !hostPids.has(m.row.pid)
  const rootOf = (m: Mine): Mine => {
    let cur = m
    for (const up of m.chain) {
      const u = mine.get(up.pid)
      if (!u || !plain(u)) break
      cur = u
    }
    return cur
  }
  const groups = new Map<number, Job>()
  for (const m of mine.values()) {
    if (!plain(m)) continue
    const root = rootOf(m)
    let job = groups.get(root.row.pid)
    if (!job) {
      job = { rootPid: root.row.pid, rootName: root.row.name, rootCmd: root.row.cmd, label: jobLabel(root.row), processes: 0, memBytes: 0, cpuCores: 0, why: root.why, pids: [] }
      groups.set(root.row.pid, job)
    }
    job.processes++
    job.memBytes += m.row.memBytes
    job.cpuCores += m.row.cpuCores
    job.pids.push(m.row.pid)
  }

  let memBytes = 0
  let cpuCores = 0
  for (const m of mine.values()) {
    memBytes += m.row.memBytes
    cpuCores += m.row.cpuCores
  }
  const jobs = [...groups.values()].sort((a, b) => b.cpuCores - a.cpuCores || b.memBytes - a.memBytes)
  return { processes: mine.size, memBytes, cpuCores, jobs, pids: [...mine.keys()] }
}

// ---- Reading the list ----

// Windows, one PowerShell call: the process list twice, a second apart (CPU is the difference).
// Prints "T|<ms between the two looks>", then "<pid>|<parent>|<cpu now>|<cpu before or ->|<memory>|<name>|<command>|<start>"
// (CPU in 100 ns units, kernel plus user; start: its FILETIME as Get-Process and the process helper give it,
// empty when Windows won't say). The command never holds a "|": they are turned into spaces.
export const CENSUS_SCRIPT =
  "$ErrorActionPreference='SilentlyContinue';$a=@{};Get-CimInstance Win32_Process|ForEach-Object{$a[[int]$_.ProcessId]=[int64]($_.KernelModeTime+$_.UserModeTime)};" +
  '$w=[Diagnostics.Stopwatch]::StartNew();Start-Sleep -Milliseconds 1000;' +
  "$p=Get-CimInstance Win32_Process;('T|'+$w.ElapsedMilliseconds);" +
  "$s=@{};Get-Process|ForEach-Object{try{$s[[int]$_.Id]=$_.StartTime.ToFileTimeUtc()}catch{}};" +
  "$p|ForEach-Object{$b='-';if($a.ContainsKey([int]$_.ProcessId)){$b=$a[[int]$_.ProcessId]};$c='';if($s.ContainsKey([int]$_.ProcessId)){$c=$s[[int]$_.ProcessId]};" +
  "('{0}|{1}|{2}|{3}|{4}|{5}|{6}|{7}' -f $_.ProcessId,$_.ParentProcessId,[int64]($_.KernelModeTime+$_.UserModeTime),$b,$_.WorkingSetSize,$_.Name,(([string]$_.CommandLine) -replace '[\\r\\n|]',' '),$c)}"

export function parseWindowsCensus(text: string): ProcRow[] | null {
  const lines = text.split(/\r?\n/)
  const t = lines.map((l) => /^T\|(\d+)$/.exec(l.trim())).find(Boolean)
  const elapsedMs = t ? Number(t[1]) : 0
  if (!(elapsedMs > 0)) return null
  const rows: ProcRow[] = []
  for (const line of lines) {
    const parts = line.split('|')
    if (parts.length < 7 || !/^\d+$/.test(parts[0])) continue
    const now = Number(parts[2])
    const before = parts[3] === '-' ? 0 : Number(parts[3])
    const cores = Number.isFinite(now) && Number.isFinite(before) ? Math.max(0, now - before) / (elapsedMs * 10_000) : 0
    // Eight parts: the last is its start time (empty when unknown; older seven-part lines have none).
    const eight = parts.length >= 8
    const created = eight && /^\d{6,20}$/.test(parts[parts.length - 1]) ? parts[parts.length - 1] : undefined
    rows.push({
      pid: Number(parts[0]),
      ppid: Number(parts[1]),
      cpuCores: Math.round(cores * 100) / 100,
      memBytes: Number(parts[4]) || 0,
      name: parts[5],
      cmd: (eight ? parts.slice(6, -1) : parts.slice(6)).join('|'),
      ...(created ? { created } : {})
    })
  }
  return rows.length ? rows : null
}

// macOS and Linux: ps -axo pid=,ppid=,pcpu=,rss=,command=  (pcpu is % of one core; on a Mac it is an average
// over the program's life, so this is the best available there).
export const PS_ARGS = ['-axo', 'pid=,ppid=,pcpu=,rss=,command=']

export function parsePsCensus(text: string): ProcRow[] | null {
  const rows: ProcRow[] = []
  for (const line of text.split(/\r?\n/)) {
    const m = /^\s*(\d+)\s+(\d+)\s+([\d.]+)\s+(\d+)\s+(.*)$/.exec(line)
    if (!m) continue
    const cmd = m[5]
    const program = cmd.match(/^"[^"]*"|^\S+/)?.[0].replace(/"/g, '') ?? ''
    rows.push({ pid: Number(m[1]), ppid: Number(m[2]), cpuCores: Number(m[3]) / 100, memBytes: Number(m[4]) * 1024, name: base(program), cmd })
  }
  return rows.length ? rows : null
}

// macOS and Linux start times: ps -axo pid=,lstart= ("412 Mon Oct 11 10:00:00 2026"), by pid,
// as whole seconds since 1970 (a number, like Windows' FILETIME, so ids look alike everywhere).
export const PS_START_ARGS = ['-axo', 'pid=,lstart=']

export function parsePsStarts(text: string): Map<number, string> {
  const out = new Map<number, string>()
  for (const line of text.split(/\r?\n/)) {
    const m = /^\s*(\d+)\s+(\S.*\S)\s*$/.exec(line)
    const ms = m ? Date.parse(m[2].replace(/\s+/g, ' ')) : NaN
    if (m && Number.isFinite(ms)) out.set(Number(m[1]), String(Math.round(ms / 1000)))
  }
  return out
}
