// Shred project, before its "still running" check (no Electron): what Evani.App itself left running from the
// project's files is closed, and anything else is named plainly. Why (2026-12-07): the owner pressed Shred on
// Broadside3D and got "A program is still running from its files (powershell.exe)". He wasn't running anything. It was
// the project's game server, started by a Windows scheduled task a helper had made (it runs again every 5 minutes and
// at each sign-in), so it was outside every Evani.App session the shred stops. The rule is the Evani Bible's SAFE-28;
// the wiring is shred.ts (shredClear.ts), the decisions docs/shred-project.md.
//
// Evani.App's own, closed by its id (each checked against its start time by the caller):
//   - a program Evani.App's register recorded starting (procRegistry.ts: by id and start time), or one with such a
//     program, Evani.App itself, its window or a helper host above it: its sessions' shells, background commands,
//     previews and watchers, also when the session that started them has ended (an orphan);
//   - the servers of the project's own Windows scheduled tasks (an action, its arguments or its working folder inside
//     the project's folder, as Pause holds them: projectOsTasksCore.ts): the process tree Task Scheduler started for
//     that task. The task itself is switched off first (never deleted), so it can't start them again.
// Never: Evani.App, its window or a helper host themselves, nor a Claude or Codex session (the project's own were
// stopped before this; another project's never is). Everything else is someone else's: left alone and named (the
// program, its window title, who started it, when).
// Tests: tests/shredClear.test.mjs.

import { fullName, pointsInto, type OsTask } from './projectOsTasksCore'
import { isHostedName, isSessionProgram } from './procFamilyCore'

export interface LiveProc {
  pid: number
  ppid: number
  name: string
  exe: string
  cmd: string
  created: number // ms since 1970; 0: Windows didn't say
  title: string // its main window's title, '' when it shows none
}

export interface ClearSnapshot {
  procs: LiveProc[]
  tasks: OsTask[] // every task outside \Microsoft\
  schedulePid: number // Task Scheduler's own process (0: not known)
}

export interface ClearFacts {
  registered: ReadonlySet<string> // "<pid>:<created>" of each program Evani.App's register recorded starting
  roots: ReadonlySet<number> // Evani.App itself, its window and each live helper host
}

// Someone else's program still running from the project's files, as the dialog names it.
export interface ShredHolder {
  pid: number
  path: string // the shred's item it runs from
  program: string // like "powershell.exe"
  title: string // its window's title, or ''
  whose: string // who started it, in plain words
  started: number // ms since 1970; 0: not known
}

export interface ClearPlan {
  disable: OsTask[] // the project's scheduled tasks still switched on
  close: { proc: LiveProc; why: string }[] // Evani.App's own: the top of each line (closing it closes what runs under it)
  others: ShredHolder[]
}

const EVANI_NAMES = /^(evani-shell|evani-node|evani-launch|evani\.app)(\.exe)?$/i
const TERMINALS = /^(windowsterminal|wt|cmd|powershell|pwsh|conhost|openconsole|bash|mintty|alacritty|wezterm-gui|hyper)(\.exe)?$/i
const key = (p: { pid: number; created: number }) => `${p.pid}:${p.created}`
const lower = (s: string) => s.toLowerCase().replace(/\.exe$/, '')

// The path of the item this program runs from (its program file or command line names it), or null.
export function runsFrom(p: LiveProc, paths: readonly string[]): string | null {
  for (const at of paths) if (pointsInto(p.exe, at) || pointsInto(p.cmd, at)) return at
  return null
}

// Its live parents, nearest first (a parent started after it is another program that reused the id: the line ends).
export function ancestors(p: LiveProc, byPid: ReadonlyMap<number, LiveProc>): LiveProc[] {
  const out: LiveProc[] = []
  const seen = new Set<number>([p.pid])
  let cur = p
  for (;;) {
    const up = byPid.get(cur.ppid)
    if (!up || seen.has(up.pid) || (up.created && cur.created && up.created > cur.created)) return out
    out.push(up)
    seen.add(up.pid)
    cur = up
  }
}

// The task whose action started this process directly under Task Scheduler, or null.
function taskOf(root: LiveProc, tasks: readonly OsTask[]): OsTask | null {
  const squash = (s: string) => s.replace(/\//g, '\\').toLowerCase().replace(/"/g, '').replace(/\s+/g, ' ').trim()
  const base = (s: string) => {
    const b = squash(s).split('\\').pop() ?? ''
    return b.endsWith('.exe') ? b : `${b}.exe`
  }
  return (
    tasks.find((t) =>
      t.actions.some((a) => {
        if (base(root.exe || root.name) !== base(a.execute)) return false
        const args = squash(a.arguments)
        return !args || squash(root.cmd).includes(args)
      })
    ) ?? null
  )
}

// The project's scheduled tasks (as Pause finds them, switched-off ones too: their servers may still run).
export function tasksOf(tasks: readonly OsTask[], folder: string): OsTask[] {
  const n = (s: string) => s.replace(/\//g, '\\').toLowerCase()
  return tasks.filter(
    (t) =>
      !/^\\(vibedeck|evani\.app)\\scheduled start$/.test(n(fullName(t))) &&
      !n(t.path).startsWith('\\microsoft\\') &&
      t.actions.some((a) => pointsInto(a.execute, folder) || pointsInto(a.arguments, folder) || pointsInto(a.workingDirectory, folder))
  )
}

// Who started it, in plain words (only for a program that isn't Evani.App's).
export function whoseIs(p: LiveProc, line: readonly LiveProc[], snap: ClearSnapshot): string {
  if (snap.schedulePid && line.some((a) => a.pid === snap.schedulePid)) {
    const top = [p, ...line].find((a) => a.ppid === snap.schedulePid)
    const t = top ? taskOf(top, snap.tasks) : null
    return t ? `the Windows scheduled task “${t.name}”` : 'a Windows scheduled task'
  }
  const names = line.map((a) => lower(a.name))
  if (names.includes('code')) return 'Visual Studio Code'
  const term = line.find((a) => TERMINALS.test(a.name))
  if (term) return 'a terminal window'
  if (names.includes('explorer')) return 'you, from Windows'
  if (!line.length) return 'a program that has since closed'
  return line[line.length - 1].name
}

export function planClear(snap: ClearSnapshot, folder: string, paths: readonly string[], facts: ClearFacts): ClearPlan {
  const byPid = new Map(snap.procs.map((p) => [p.pid, p] as const))
  const mine = tasksOf(snap.tasks, folder)
  const plan: ClearPlan = { disable: mine.filter((t) => t.state !== 'Disabled'), close: [], others: [] }
  const evaniProgram = (n: string) => EVANI_NAMES.test(n) || isHostedName(n)
  const never = (p: LiveProc) => facts.roots.has(p.pid) || evaniProgram(p.name) || isSessionProgram(p.name)
  const evaniWhy = (p: LiveProc, line: readonly LiveProc[]): string | null => {
    if (facts.registered.has(key(p))) return 'Evani.App started it'
    for (const a of line) {
      if (facts.roots.has(a.pid) || evaniProgram(a.name)) return 'Evani.App started it'
      if (facts.registered.has(key(a))) return 'Evani.App started it'
    }
    if (snap.schedulePid && line.some((a) => a.pid === snap.schedulePid)) {
      const top = [p, ...line].find((a) => a.ppid === snap.schedulePid)
      const t = top ? taskOf(top, mine) : null
      if (t) return `the project’s scheduled task “${t.name}” started it`
    }
    return null
  }
  const closing = new Set<number>()
  const found: { p: LiveProc; line: LiveProc[]; at: string; why: string | null; own: boolean }[] = []
  for (const p of snap.procs) {
    const at = runsFrom(p, paths)
    if (!at) continue
    const line = ancestors(p, byPid)
    const evani = evaniWhy(p, line)
    // Evani.App itself, a helper host or a session is never closed here (the project's own sessions were stopped
    // before this, by their recorded ids); one still there is named as Evani.App's.
    const why = never(p) ? null : evani
    found.push({ p, line, at, why, own: !!evani || never(p) })
    if (why) closing.add(p.pid)
  }
  for (const f of found) {
    if (f.why) {
      // Its top only: a closing program above it takes it with it.
      if (!f.line.some((a) => closing.has(a.pid))) plan.close.push({ proc: f.p, why: f.why })
      continue
    }
    // Under something being closed: it goes with it.
    if (f.line.some((a) => closing.has(a.pid))) continue
    plan.others.push({ pid: f.p.pid, path: f.at, program: f.p.name || 'a program', title: f.p.title, whose: f.own ? 'Evani.App (it is still ending)' : whoseIs(f.p, f.line, snap), started: f.p.created })
  }
  return plan
}

// ---- PowerShell (run hidden by the caller: SAFE-16) ----

// Every program (id, parent, name, file, command line, start time in ms) with its window's title, every task outside
// \Microsoft\, and Task Scheduler's own process, as JSON.
export const CLEAR_SNAPSHOT_SCRIPT = [
  "$ErrorActionPreference = 'SilentlyContinue'",
  '$titles = @{}; Get-Process | Where-Object { $_.MainWindowTitle } | ForEach-Object { $titles[[int]$_.Id] = [string]$_.MainWindowTitle }',
  '$procs = @(Get-CimInstance Win32_Process | ForEach-Object { [pscustomobject]@{ pid = [int]$_.ProcessId; ppid = [int]$_.ParentProcessId; name = [string]$_.Name; exe = [string]$_.ExecutablePath; cmd = [string]$_.CommandLine; created = $(if ($_.CreationDate) { ([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds() } else { 0 }); title = $(if ($titles.ContainsKey([int]$_.ProcessId)) { $titles[[int]$_.ProcessId] } else { "" }) } })',
  '$tasks = @(Get-ScheduledTask | Where-Object { $_.TaskPath -notlike "\\Microsoft\\*" } | ForEach-Object { [pscustomobject]@{ path = [string]$_.TaskPath; name = [string]$_.TaskName; state = [string]$_.State; actions = @($_.Actions | Where-Object { $_.CimClass.CimClassName -eq "MSFT_TaskExecAction" } | ForEach-Object { [pscustomobject]@{ execute = [string]$_.Execute; arguments = [string]$_.Arguments; workingDirectory = [string]$_.WorkingDirectory } }) } })',
  '$sch = [int](Get-CimInstance Win32_Service -Filter "Name=\'Schedule\'").ProcessId',
  '[Console]::Out.Write(([pscustomobject]@{ procs = $procs; tasks = $tasks; schedulePid = $sch } | ConvertTo-Json -Compress -Depth 6))'
].join('\n')

export function parseClearSnapshot(json: string): ClearSnapshot {
  const raw = JSON.parse(String(json || '{}').replace(/^\uFEFF/, ''))
  const list = <T>(v: unknown): T[] => (Array.isArray(v) ? v : v ? [v] : []) as T[]
  return {
    procs: list<any>(raw.procs)
      .map((p) => ({ pid: Number(p.pid), ppid: Number(p.ppid) || 0, name: String(p.name ?? ''), exe: String(p.exe ?? ''), cmd: String(p.cmd ?? ''), created: Number(p.created) || 0, title: String(p.title ?? '') }))
      .filter((p) => Number.isInteger(p.pid) && p.pid > 0),
    tasks: list<any>(raw.tasks).map((t) => ({
      path: String(t.path ?? '\\'),
      name: String(t.name ?? ''),
      state: String(t.state ?? ''),
      actions: list<any>(t.actions).map((a) => ({ execute: String(a.execute ?? ''), arguments: String(a.arguments ?? ''), workingDirectory: String(a.workingDirectory ?? '') }))
    })),
    schedulePid: Number(raw.schedulePid) || 0
  }
}

// ---- Carrying it out ----

export interface ClearDeps {
  snapshot: () => Promise<ClearSnapshot | null> // null: couldn't look
  facts: () => ClearFacts
  disable: (tasks: OsTask[]) => Promise<Set<string>> // the full names (lower case) switched off
  close: (p: LiveProc) => Promise<boolean> // by its id, only while it is still the program that started then
  log?: (line: string) => void
}

export interface ClearOutcome {
  closed: string[] // "<program> <id>"
  disabled: string[] // scheduled tasks switched off
  others: ShredHolder[]
}

export async function clearForShred(folder: string, paths: readonly string[], d: ClearDeps): Promise<ClearOutcome | null> {
  const log = d.log ?? (() => {})
  const snap = await d.snapshot().catch(() => null)
  if (!snap) return null
  const plan = planClear(snap, folder, paths, d.facts())
  const disabled: string[] = []
  if (plan.disable.length) {
    const ok = await d.disable(plan.disable).catch(() => new Set<string>())
    for (const t of plan.disable) {
      if (ok.has(fullName(t).toLowerCase())) disabled.push(fullName(t))
      else log(`[shred] couldn’t switch off the scheduled task ${fullName(t)}`)
    }
    if (disabled.length) log(`[shred] switched off its scheduled task${disabled.length === 1 ? '' : 's'}: ${disabled.join(', ')}`)
  }
  const closed: string[] = []
  for (const c of plan.close) {
    if (await d.close(c.proc).catch(() => false)) {
      closed.push(`${c.proc.name} ${c.proc.pid}`)
      log(`[shred] closed ${c.proc.name} ${c.proc.pid} (${c.why}), running from its files`)
    }
  }
  for (const o of plan.others) log(`[shred] left running (not Evani.App’s): ${o.program} ${o.pid}, started by ${o.whose}`)
  return { closed, disabled, others: plan.others }
}
