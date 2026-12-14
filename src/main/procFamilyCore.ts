// Which programs on the computer are Evani.App's: the app, the helper host that outlives it, every helper session
// and everything any of them started, plus leftovers (a test or build whose helper has already ended).
// Electron-free; used by the computer queue's live numbers (queueUsageCore.ts) and by resource_check's census
// (resourceCensusCore.ts). Tests: tests/procFamily.test.mjs.
//
// Why the parent chain alone isn't enough (2026-10-31, owner: "100% CPU must be related to things Evani started"):
//   - The helper host is started outside the app's job on purpose (breakaway, detached). After the app restarts its
//     parent is gone, so the host, its helper sessions and everything they run hang under nothing Evani.App owns.
//   - A helper's own program runs from a copy in the host's folder called evani-inference.exe (from a host of an earlier
//     build, "<program>-<size>-<mtime>", claude-290211488-1792614732652.exe), so it is no longer called "claude".
//   - A test or build whose helper has ended keeps running with a dead parent.
// So roots are: the app's own top program; every live helper host (its file in <data>/helper-host/hosts, or its
// distinctive copy name); any helper program copy; and a program with a dead parent that runs in an Evani work folder.
// Everything under a root is Evani's. Anything else (Windows Defender scanning Evani's files, the search indexer,
// your own programs) is NOT counted: it is "other".

export interface FamProc {
  pid: number
  ppid: number
  name: string // "node.exe"
  startMs?: number // when it started (ms since 1970), when known
  cmd?: string // when known
}

export interface HostRecord {
  pid: number
  startedAt: number // ms since 1970, when the host wrote its file
}

const lower = (s: string): string => s.toLowerCase()
export const noExtName = (s: string): string => lower(s).replace(/\.(exe|cmd|bat|com)$/, '')

// The copies the helper host runs: helperHostClientCore.stableProgram names them "<base>-<size>-<mtime ms>", and helpers
// and hosts of this build all run as plain "evani-inference" (inferenceCopiesCore.ts, docs/task-manager-names.md): the
// host, the small program above it and Claude Code or Codex alike, so the name alone doesn't say which of them it is.
// The older names stay: helpers on a host from an earlier build run under them until they end.
const INFERENCE = 'evani-inference'
const HOSTED = /^(claude|codex|evani-node|evani-inference)-\d+-\d+$/
/** A helper's program (or the host itself) as the helper host runs it from its own folder. */
export const isHostedName = (name: string): boolean => noExtName(name) === INFERENCE || HOSTED.test(noExtName(name))
/** The helper host's own programs (Evani.App's Node and the Evani Inference program above it, copied out of the install folder). */
export const isHostProgramName = (name: string): boolean => noExtName(name) === INFERENCE || /^(evani-node|evani-inference)-\d+-\d+$/.test(noExtName(name))
/** A Claude or OpenAI session's program, plain or as the host runs it. */
export const isSessionProgram = (name: string): boolean => {
  const n = noExtName(name)
  return n === 'claude' || n === 'codex' || n === INFERENCE || /^(claude|codex)-\d+-\d+$/.test(n)
}

const NEVER = new Set(['system', 'idle', 'smss', 'csrss', 'wininit', 'winlogon', 'services', 'lsass', 'svchost', 'explorer', 'dwm', 'registry', 'launchd', 'kernel_task', 'msmpeng', 'searchindexer'])
// Programs a developer's own tools run as: with a project's folder in their command line and no parent, they are a helper's leftover.
const DEV_TOOLS = new Set(['bash', 'sh', 'zsh', 'dash', 'cmd', 'powershell', 'pwsh', 'node', 'npm', 'npx', 'cargo', 'rustc', 'evani-xtask', 'trunk', 'python', 'python3', 'git', 'tsc', 'vite', 'esbuild', 'electron', 'evani-node'])

const slashed = (s: string): string => lower(s.replace(/\\/g, '/'))
// Folders only Evani.App's own work uses: the project's scratch (.evani/tmp, .evani/shots), the dev work folder,
// and the Rust build target agents use.
const WORK_MARK = /(^|[\s"'=/])(\.evani\/(tmp|shots)\b|[^\s"']*\/evani\.app-dev\/|[^\s"']*\/evani-target\b)/

/** A command line that names Evani.App's own work folders (not just any program of the same name). */
export function inEvaniWorkFolder(cmd: string): boolean {
  return WORK_MARK.test(slashed(cmd))
}

/** A project folder (or a worktree beside it) named in a command line, as a whole path. */
export function inProjectPath(cmd: string, paths: readonly string[]): boolean {
  const text = slashed(cmd)
  return paths.some((p) => {
    const folder = slashed(p).replace(/\/+$/, '')
    if (folder.length < 4) return false
    let at = text.indexOf(folder)
    while (at >= 0) {
      const next = text[at + folder.length]
      if (next === undefined || next === '/' || next === ' ' || next === '"' || next === "'" || next === ';') return true
      at = text.indexOf(folder, at + 1)
    }
    return false
  })
}

/** A program and everything under it (a reused id whose "parent" started later is not counted). */
export function treeOf(procs: readonly FamProc[], rootPid: number): Set<number> {
  const byPid = new Map<number, FamProc>()
  const kids = new Map<number, FamProc[]>()
  for (const p of procs) {
    byPid.set(p.pid, p)
    if (p.ppid === p.pid) continue
    const list = kids.get(p.ppid)
    if (list) list.push(p)
    else kids.set(p.ppid, [p])
  }
  const out = new Set<number>()
  const root = byPid.get(rootPid)
  if (!root) return out
  const stack = [root]
  while (stack.length) {
    const p = stack.pop()!
    if (out.has(p.pid)) continue
    out.add(p.pid)
    for (const k of kids.get(p.pid) ?? []) {
      if (p.startMs !== undefined && k.startMs !== undefined && k.startMs + 1000 < p.startMs) continue
      stack.push(k)
    }
  }
  return out
}

/** Its parent is gone (or is a reused id that started later, or is the init process): nothing owns it any more. */
export function isOrphan(p: FamProc, byPid: ReadonlyMap<number, FamProc>): boolean {
  if (p.ppid <= 1) return true
  const up = byPid.get(p.ppid)
  if (!up) return true
  return up.startMs !== undefined && p.startMs !== undefined && p.startMs + 1000 < up.startMs
}

export type RootWhy = 'app' | 'host' | 'helper' | 'leftover'

export interface Root {
  pid: number
  why: RootWhy
}

export interface FamilyInput {
  procs: readonly FamProc[]
  appRootPid: number
  hosts?: readonly HostRecord[]
  projectPaths?: readonly string[]
}

export interface Family {
  pids: Set<number>
  roots: Root[]
  /** Programs that run on without a parent in Evani.App's work folders (a helper ended, its test or build didn't). */
  leftovers: { pid: number; name: string; label: string }[]
}

const HOST_START_SLACK_MS = 120_000

/** "bash full.sh": the program and the first thing it was given that looks like a file. */
function labelOf(p: FamProc): string {
  const program = noExtName(p.name) || 'program'
  const words = (p.cmd ?? '').match(/"[^"]*"|\S+/g) ?? []
  const arg = words.slice(1).map((w) => w.replace(/^"|"$/g, '')).find((w) => !w.startsWith('-') && /[.\\/]/.test(w))
  return arg ? `${program} ${(arg.replace(/\\/g, '/').split('/').pop() ?? arg).slice(0, 60)}` : program
}

/** Every program that is Evani.App's, with the roots it was found from. */
export function evaniFamily(i: FamilyInput): Family {
  const byPid = new Map<number, FamProc>()
  for (const p of i.procs) byPid.set(p.pid, p)
  const roots: Root[] = []
  const seen = new Set<number>()
  const add = (pid: number, why: RootWhy) => {
    if (seen.has(pid)) return
    seen.add(pid)
    roots.push({ pid, why })
  }
  add(i.appRootPid, 'app')
  // The helper host: by its own file (checked against its start time, so a reused id isn't taken for it)...
  for (const h of i.hosts ?? []) {
    const p = byPid.get(h.pid)
    if (!p) continue
    if (p.startMs !== undefined && Math.abs(p.startMs - h.startedAt) > HOST_START_SLACK_MS && !isHostProgramName(p.name)) continue
    add(p.pid, 'host')
  }
  // ...and by the name only it and its helpers' programs have, wherever their parent went.
  for (const p of i.procs) if (isHostedName(p.name)) add(p.pid, isHostProgramName(p.name) ? 'host' : 'helper')
  // Leftovers: no parent, and running in Evani's own work folders (or, for a developer tool, in a project's folder).
  const inFamily = new Set<number>()
  for (const r of roots) for (const pid of treeOf(i.procs, r.pid)) inFamily.add(pid)
  const leftovers: Family['leftovers'] = []
  for (const p of i.procs) {
    if (inFamily.has(p.pid) || p.pid <= 4 || !p.cmd) continue
    const n = noExtName(p.name)
    if (NEVER.has(n) || !isOrphan(p, byPid)) continue
    if (inEvaniWorkFolder(p.cmd) || (DEV_TOOLS.has(n) && inProjectPath(p.cmd, i.projectPaths ?? []))) {
      add(p.pid, 'leftover')
      leftovers.push({ pid: p.pid, name: p.name, label: labelOf(p) })
    }
  }
  const pids = new Set<number>()
  for (const r of roots) for (const pid of treeOf(i.procs, r.pid)) pids.add(pid)
  return { pids, roots, leftovers }
}

/** A start time ("created") as the sampler or the census gives it, in ms since 1970: a Windows FILETIME or whole seconds. */
export function createdMs(created: string | undefined): number | undefined {
  const n = Number(created)
  if (!created || !Number.isFinite(n) || n <= 0) return undefined
  if (n > 1e16) return Math.round(n / 10_000 - 11_644_473_600_000)
  if (n > 1e9 && n < 1e11) return n * 1000
  return undefined
}
