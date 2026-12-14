// The register of every program Evani.App started, and the leftover sweep (owner's brief, 2026-11-08, "Lean memory,
// CPU and GPU use"; rule SAFE-19 in src/shared/bible/safety.ts). Electron-free: tests/procRegistry.test.mjs and
// scripts/job-cancel-orphans-check.mjs drive it with made-up and real process lists.
//
// Why it exists. The health census (freezeWatch.ts) used to remember only what Claude sessions inside the app's own
// window started. Helpers moved to the helper host, which outlives the app, so nothing they started was remembered: a
// headless browser whose test script ended, a release check's Edge, a page-keeper left by a finished helper ran on for
// hours, and nothing could tell they were Evani.App's (2026-11-08: 742 MB of Edge from a release check, parent gone).
// And stopping a job with taskkill /T reaches only what is still linked to it: a browser whose script already ended
// has a dead parent, so it is missed.
//
// So every look at the process list (each census, every SWEEP_EVERY_MS, and before a job is cancelled) records each
// program under one of Evani.App's roots (the app, the window's shell, each helper host) by its id AND its start time,
// with the line it came down (its parent's key and its session's key). The record outlives the parent: a program
// whose parent has ended can still be traced to its job, its session and Evani.App.
//
// The sweep closes a recorded program only when all of these hold:
//   - it is still the same program (same id, same start time), and not Evani.App, its window, a helper host or a session;
//   - it has had no parent for at least ORPHAN_GRACE_MS (one sweep);
//   - its session has ended (its work is over: a helper finished, a chat closed, or the app went with its chats), or it
//     is a headless test browser that has had no parent for BROWSER_ORPHAN_MS (nothing can drive it). Programs the app
//     started with no session (the updater, the helper host and its launcher) are never closed: they outlive it on purpose;
//   - nothing uses it: no page in the Browser tab or App Studio is on its port, and no program outside what is being
//     closed is connected to it (helperLeftoversCore.shutdownPlan, the same check finished helpers get).
// Each close is logged. Programs Evani.App never recorded are never closed, by name or otherwise.

import { shutdownPlan, type PortFacts, type LeftProc } from './helperLeftoversCore'
import { isHostedName, isSessionProgram } from './procFamilyCore'

/** One program as a process list gives it (freezeWatchCore.Proc carries these and more). */
export interface RegProc {
  pid: number
  ppid: number
  name: string
  created: number // ms since 1970; 0: Windows didn't say
  cmd: string
  mb?: number
}

export type RootKind = 'app' | 'shell' | 'host'

/** Where a recorded program came from. */
export interface RegRoot {
  pid: number
  created?: number // checked when given (a reused id is not the root)
  kind: RootKind
}

export interface RegEntry {
  key: string // "<pid>:<created>"
  pid: number
  created: number
  name: string
  cmd: string // the first 200 characters, for the log
  parent: string | null // its parent's key when it was first seen
  session: string | null // the nearest Claude/Codex session above it (its job's owner), or null: the app's own
  root: string // the root it was found under
  rootKind: RootKind
  firstSeen: number
  orphanSince?: number // when it was first seen with no parent
  goneAt?: number // ended: kept a while only so the line through it can still be followed
}

export const SWEEP_EVERY_MS = 180_000 // owner's default, 2026-11-08: "The leftover sweep runs every 180 seconds"
export const ORPHAN_GRACE_MS = SWEEP_EVERY_MS // at least one sweep with no parent before anything is closed
export const BROWSER_ORPHAN_MS = 60 * 60_000 // a headless browser nothing can drive (as freezeWatchCore.ORPHAN_BROWSER_MS)
export const GONE_KEEP_MS = 6 * 60 * 60_000 // ended programs stay this long, for the line through them
export const MAX_ENTRIES = 4000 // the register's size cap (bounded memory)

export const keyOf = (p: { pid: number; created: number }): string => `${p.pid}:${p.created}`

/**
 * Which programs are really running: Windows keeps listing a program that has ended, or is still ending, while
 * something holds it open, and the census (Win32_Process) shows it; Get-Process by id does not (2026-11-09: after job
 * closes, 248 of 298 programs the census still listed had ended, and the next job's close tried them again). One
 * PowerShell look prints "<id> <start ms>" for each that runs; `parseRunning` keeps those still the same program.
 */
export function runningScript(pids: readonly number[]): string {
  const ids = [...new Set(pids.filter((n) => Number.isInteger(n) && n > 0))].join(',')
  return `Get-Process -Id ${ids || '0'} -ErrorAction SilentlyContinue | ForEach-Object { try { [Console]::Out.WriteLine([string]$_.Id + ' ' + ([DateTimeOffset]$_.StartTime).ToUnixTimeMilliseconds()) } catch {} }`
}
export function parseRunning(text: string, procs: readonly { pid: number; created: number }[]): Set<string> {
  const started = new Map<number, number>()
  for (const line of text.split(/\r?\n/)) {
    const m = /^(\d+) (\d+)$/.exec(line.trim())
    if (m) started.set(Number(m[1]), Number(m[2]))
  }
  const out = new Set<string>()
  for (const p of procs) {
    const ms = started.get(p.pid)
    // The same program: its start time as the census read it (a reused id is another program). No start time known:
    // its id alone.
    if (ms !== undefined && (!p.created || Math.abs(ms - p.created) < 1500)) out.add(keyOf(p))
  }
  return out
}
const lower = (n: string) => n.toLowerCase().replace(/\.exe$/, '')

/** A browser started for automation (no --type=, headless or remote-driven), never your own (freezeWatchCore.isHeadlessBrowser). */
export function isAutomationBrowser(p: { name: string; cmd: string }): boolean {
  const n = lower(p.name)
  if (n === 'chrome-headless-shell') return !/--type=/.test(p.cmd)
  if (!['chrome', 'msedge', 'chromium', 'brave'].includes(n)) return false
  if (/--type=/.test(p.cmd)) return false
  return /--headless\b/.test(p.cmd) || /--remote-debugging-(port|pipe)\b/.test(p.cmd)
}

/**
 * A program the owner may be using himself: a desktop browser that is no automation one (and not one of its helper
 * processes), File Explorer, or a terminal window. A helper may open one for him (`start msedge <page>` when Edge wasn't
 * running, `explorer .`); once that helper ended, the sweep took it for its leftover and closed it with his tabs
 * (lean-memory review, 2026-11-09). The sweep and a job's own end never close these; only Stop on that job does.
 */
export function isUserFacing(p: { name: string; cmd: string }): boolean {
  const n = lower(p.name)
  if (['chrome', 'msedge', 'chromium', 'brave', 'firefox', 'opera', 'vivaldi', 'safari'].includes(n)) return !isAutomationBrowser(p) && !/--type=|-contentproc\b/.test(p.cmd)
  return ['explorer', 'windowsterminal', 'wt', 'code', 'notepad', 'finder', 'terminal'].includes(n)
}

/**
 * A closing job's programs to keep because the owner may be using them (a job that ended by itself): a user-facing
 * program, anything showing a window, everything when the window look failed (`shown` null), each with what started
 * it. A hidden test browser and its page processes are never his, so they are never kept here, not even when the
 * look failed: on a busy PC (2026-11-17: ~37 hidden Chrome processes, ~4.5 cores) the look timed out and every one of
 * them was kept as "the owner may be using it". Returns the pids to keep.
 */
export function keptForOwner(list: readonly RegProc[], procs: readonly RegProc[], shown: ReadonlySet<number> | null): Set<number> {
  const kids = childrenMap(procs)
  const test = new Set<number>()
  for (const p of list) if (isAutomationBrowser(p) || isTestPageProcess(p)) for (const x of liveTree(procs, p, kids)) test.add(x.pid)
  const users = list.filter((p) => !test.has(p.pid) && (isUserFacing(p) || !shown || shown.has(p.pid)))
  const keep = new Set<number>()
  for (const p of list) if (!test.has(p.pid) && liveTree(procs, p, kids).some((x) => users.some((u) => u.pid === x.pid))) keep.add(p.pid)
  return keep
}

/** A page or GPU process of a headless browser (its parent may have gone already). */
export function isTestPageProcess(p: { name: string; cmd: string }): boolean {
  return ['chrome', 'msedge', 'chromium', 'brave', 'chrome-headless-shell'].includes(lower(p.name)) && /--type=/.test(p.cmd) && /--headless\b/.test(p.cmd)
}

/** Which of these programs show a window now (Windows: Get-Process's MainWindowHandle, a visible top-level window). */
export function windowedScript(pids: readonly number[]): string {
  const ids = [...new Set(pids.filter((n) => Number.isInteger(n) && n > 0))].join(',')
  return `Get-Process -Id ${ids || '0'} -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 } | ForEach-Object { [Console]::Out.WriteLine([string]$_.Id) }`
}
export function parseWindowed(text: string): Set<number> {
  return new Set(text.split(/\r?\n/).map((l) => l.trim()).filter((l) => /^\d+$/.test(l)).map(Number))
}

/** A Claude or Codex session (plain, or as the helper host runs it), not the host program itself. */
export function isSession(p: { name: string; cmd: string }): boolean {
  if (!isSessionProgram(p.name)) return false
  // The host and the small program above it run as evani-inference too: a session reads stream-json (or is Codex's app-server).
  if (lower(p.name) === 'evani-inference' || isHostedName(p.name)) return /stream-json|app-server|\bexec\b/.test(p.cmd)
  return true
}

/** The parent of `p` in this list, or undefined when it has gone (a reused id that started later is not its parent). */
export function liveParent(p: RegProc, byPid: ReadonlyMap<number, RegProc>): RegProc | undefined {
  if (p.ppid <= 0 || p.ppid === p.pid) return undefined
  const up = byPid.get(p.ppid)
  if (!up) return undefined
  if (up.created && p.created && up.created > p.created + 1000) return undefined
  return up
}

/**
 * Evani.App's own program: its live line up reaches the app, its window's shell or a helper host (`rootPids`) without
 * passing a Claude or Codex session. The window's WebView2, the engine, a chat's launcher and the process owner are
 * such; a job's programs always sit under a session (or have lost their parent). A job's close never touches these.
 * Why (2026-11-09): a job's leftover cleanup was handed the app's own programs (a reused process id put them in the
 * job's list) and closed the window's WebView2: the window went blank. Guarding only the roots' own ids missed
 * everything under them.
 */
export function ownedByApp(p: RegProc, byPid: ReadonlyMap<number, RegProc>, rootPids: ReadonlySet<number>): boolean {
  let cur: RegProc | undefined = p
  const seen = new Set<number>()
  while (cur && !seen.has(cur.pid)) {
    seen.add(cur.pid)
    if (rootPids.has(cur.pid)) return true
    if (isSession(cur)) return false
    const up = liveParent(cur, byPid)
    // A root missing from this list is still running (its id can't have been reused): what it started is the app's.
    if (!up && rootPids.has(cur.ppid) && !byPid.has(cur.ppid)) return true
    cur = up
  }
  return false
}

/** How long before a queue job asked (or started) one of its programs may have started: a helper's shell can be a little older. */
export const JOB_START_SLACK_MS = 2 * 60_000

/**
 * The earliest start time a queue job's own programs can have (ms since 1970): a little before it was queued or started,
 * whichever came first (an adopted program's job is queued when its helper's command was first seen). A program that
 * started before this is not the job's, whatever the look said. undefined: no time known (nothing is ruled out).
 */
export function jobNotBefore(j: { queuedAt?: number; startedAt?: number }): number | undefined {
  const t = [j.queuedAt, j.startedAt].filter((n): n is number => typeof n === 'number' && Number.isFinite(n) && n > 0)
  return t.length ? Math.min(...t) - JOB_START_SLACK_MS : undefined
}

function childrenMap(procs: readonly RegProc[]): Map<number, RegProc[]> {
  const kids = new Map<number, RegProc[]>()
  for (const p of procs) {
    if (p.ppid === p.pid) continue
    const list = kids.get(p.ppid)
    if (list) list.push(p)
    else kids.set(p.ppid, [p])
  }
  return kids
}

/** A start time from a Windows FILETIME (100 ns since 1601) as whole ms, truncated as the census's CreationDate is. */
export function createdFromFileTime(ft: string | number): number {
  const n = Number(ft)
  return Number.isFinite(n) && n > 0 ? Math.floor(n / 10_000) - 11_644_473_600_000 : 0
}

/** A program and what it started, now (a child older than its parent is a reused id, not its child). */
export function liveTree(procs: readonly RegProc[], root: RegProc, kids = childrenMap(procs)): RegProc[] {
  const out: RegProc[] = []
  const seen = new Set<number>()
  const stack = [root]
  while (stack.length) {
    const p = stack.pop()!
    if (seen.has(p.pid)) continue
    seen.add(p.pid)
    out.push(p)
    for (const k of kids.get(p.pid) ?? []) if (!(p.created && k.created && k.created + 1000 < p.created)) stack.push(k)
  }
  return out
}

/**
 * One look: records every program under each root (new ones with the line they came down), marks programs that have
 * lost their parent, and lets ended programs go once nothing still alive came down through them (or after GONE_KEEP_MS).
 * Returns the new register (the old one is not changed).
 */
export function observe(entries: readonly RegEntry[], procs: readonly RegProc[], roots: readonly RegRoot[], now: number): RegEntry[] {
  const byPid = new Map<number, RegProc>()
  for (const p of procs) byPid.set(p.pid, p)
  const alive = new Set(procs.map(keyOf))
  const reg = new Map<string, RegEntry>()
  for (const e of entries) reg.set(e.key, { ...e })
  const kids = childrenMap(procs)

  // A light look (the 2-second sampler) has no command lines: a program already recorded keeps the one it had.
  const withCmd = (p: RegProc): RegProc => (p.cmd ? p : { ...p, cmd: reg.get(keyOf(p))?.cmd ?? '' })
  for (const r of roots) {
    const rp = byPid.get(r.pid)
    if (!rp || (r.created && rp.created && Math.abs(rp.created - r.created) > 120_000)) continue
    const rootKey = keyOf(rp)
    // Walk down from the root, carrying the nearest session above each program.
    const stack: { p: RegProc; parent: string | null; session: string | null }[] = [{ p: rp, parent: null, session: null }]
    const seen = new Set<number>()
    while (stack.length) {
      const top = stack.pop()!
      const { parent, session } = top
      const p = withCmd(top.p)
      if (seen.has(p.pid)) continue
      seen.add(p.pid)
      const k = keyOf(p)
      const mine = isSession(p) ? k : session
      const had = reg.get(k)
      if (p !== rp && !had) {
        reg.set(k, { key: k, pid: p.pid, created: p.created, name: p.name, cmd: p.cmd.slice(0, 200), parent, session, root: rootKey, rootKind: r.kind, firstSeen: now })
      } else if (had) {
        // First seen by a light look (no command line): a session then wasn't known as one, so it and everything its
        // helper started were recorded with no session (2026-11-15: 271 of 300 entries, a running helper's tests counted
        // as "leftovers that lost their parent" and a finished helper's never swept). A full look fills both in.
        if (!had.cmd && p.cmd) had.cmd = p.cmd.slice(0, 200)
        if (!had.session && session && had.parent === parent) had.session = session
      }
      for (const c of kids.get(p.pid) ?? []) if (!(p.created && c.created && c.created + 1000 < p.created)) stack.push({ p: c, parent: k, session: mine })
    }
  }

  // Orphans and ended programs.
  for (const e of reg.values()) {
    if (!alive.has(e.key)) {
      e.goneAt ??= now
      delete e.orphanSince
      continue
    }
    delete e.goneAt
    const p = byPid.get(e.pid)!
    if (liveParent(p, byPid)) delete e.orphanSince
    else e.orphanSince ??= now
  }
  // Ended programs are kept only while something alive came down through them (and not past GONE_KEEP_MS).
  const needed = new Set<string>()
  for (const e of reg.values()) {
    if (e.goneAt !== undefined) continue
    let up = e.parent
    for (let i = 0; up && i < 64 && !needed.has(up); i++) {
      needed.add(up)
      up = reg.get(up)?.parent ?? null
    }
  }
  const out = [...reg.values()].filter((e) => e.goneAt === undefined || (needed.has(e.key) && now - e.goneAt < GONE_KEEP_MS))
  // The size cap: ended programs go first, then the oldest.
  if (out.length > MAX_ENTRIES) {
    out.sort((a, b) => Number(a.goneAt !== undefined) - Number(b.goneAt !== undefined) || b.firstSeen - a.firstSeen)
    out.length = MAX_ENTRIES
  }
  return out
}

/** Every recorded program still running that came down from `key` (through ended programs too), plus what runs under them now. */
export function lineage(entries: readonly RegEntry[], procs: readonly RegProc[], key: string): RegProc[] {
  const reg = new Map(entries.map((e) => [e.key, e] as const))
  // Only from a program the register recorded (id and start time): a live program it never saw under Evani.App (an id
  // reused by another app, or a made-up one) has no line here, so nothing of it is ever closed (SAFE-19).
  if (!reg.has(key)) return []
  const byKey = new Map(procs.map((p) => [keyOf(p), p] as const))
  const from = (e: RegEntry): boolean => {
    let up: string | null = e.key
    for (let i = 0; up && i < 64; i++) {
      if (up === key) return true
      up = reg.get(up)?.parent ?? null
    }
    return false
  }
  const kids = childrenMap(procs)
  const out = new Map<string, RegProc>()
  const top = byKey.get(key)
  const starts: RegProc[] = top ? [top] : []
  for (const e of entries) {
    const p = byKey.get(e.key)
    if (p && e.key !== key && from(e)) starts.push(p)
  }
  for (const s of starts) for (const p of liveTree(procs, s, kids)) out.set(keyOf(p), p)
  return [...out.values()]
}

/** The tops of a set of programs: those whose parent is not in the set (closing a top with its tree closes the rest). */
export function topsOf(list: readonly RegProc[]): RegProc[] {
  const pids = new Map(list.map((p) => [p.pid, p] as const))
  return list.filter((p) => {
    const up = pids.get(p.ppid)
    return !up || up.pid === p.pid || (up.created && p.created && up.created > p.created + 1000)
  })
}

export interface SweepItem {
  proc: RegProc
  entry: RegEntry
  why: string
}

export interface SweepPlan {
  stop: SweepItem[]
  kept: { proc: RegProc; why: string }[]
}

export const WHY_SESSION_ENDED = 'its helper or chat session has ended'
export const WHY_BROWSER = 'a headless test browser with nothing left to drive it'

/**
 * What the sweep closes now. `liveSessions` and `liveRoots`: keys of sessions and roots running now (a recorded session
 * or root not running has ended). `protect`: ids never touched (Evani.App, its window, the helper hosts). `facts` and
 * `keepPorts`: who listens and who is connected (null: not looked at; then only what nothing could be using is closed:
 * headless browsers).
 */
export function sweepPlan(
  entries: readonly RegEntry[],
  procs: readonly RegProc[],
  now: number,
  o: { protect?: ReadonlySet<number>; facts?: PortFacts | null; keepPorts?: readonly number[]; graceMs?: number; browserMs?: number }
): SweepPlan {
  const grace = o.graceMs ?? ORPHAN_GRACE_MS
  const browserMs = o.browserMs ?? BROWSER_ORPHAN_MS
  const protect = o.protect ?? new Set<number>()
  const byKey = new Map(procs.map((p) => [keyOf(p), p] as const))
  const running = (k: string | null): boolean => !!k && byKey.has(k)
  const kids = childrenMap(procs)
  // Never anything that has Evani.App, its window, a helper host or a session under it (closing it with its tree
  // would end them): the helper host's launcher sits above the host, for one.
  // Nor a program the owner may be using himself (isUserFacing), nor one with such a program under it; and never a
  // program whose start time is unknown (its id alone can't tell it from another program that reused it).
  const guarded = (p: RegProc): boolean => !p.created || liveTree(procs, p, kids).some((x) => protect.has(x.pid) || isSession(x) || isHostedName(x.name) || isUserFacing(x))
  const candidates: SweepItem[] = []
  for (const e of entries) {
    const p = byKey.get(e.key)
    if (!p || e.orphanSince === undefined || now - e.orphanSince < grace) continue
    let why: string | null = null
    // The work of a session that has ended (a helper finished, a chat closed, or Evani.App went with its chats).
    if (e.session && !running(e.session)) why = WHY_SESSION_ENDED
    // A test browser whose script is gone: nothing drives it any more. (Programs Evani.App itself started with no
    // session, such as the updater or the helper host, are never closed here: they may outlive the app on purpose.)
    else if (isAutomationBrowser(p) && now - e.orphanSince >= browserMs) why = WHY_BROWSER
    if (why && !guarded(p)) candidates.push({ proc: p, entry: e, why })
  }
  if (!candidates.length) return { stop: [], kept: [] }
  // Only the tops: a top closed with its tree takes the rest along.
  const tops = topsOf(candidates.map((c) => c.proc))
  const topKeys = new Set(tops.map(keyOf))
  const items = candidates.filter((c) => topKeys.has(keyOf(c.proc)))
  // Without a look at who is connected, only browsers are closed (nothing outside can be using one whose driver is
  // gone); servers wait for the look.
  if (!o.facts) {
    const stop = items.filter((c) => isAutomationBrowser(c.proc))
    return { stop, kept: items.filter((c) => !stop.includes(c)).map((c) => ({ proc: c.proc, why: 'not checked for use yet' })) }
  }
  // In use? Each top with everything under it, as helperLeftoversCore.shutdownPlan sees it.
  const left: LeftProc[] = []
  const seen = new Set<number>()
  for (const c of items) for (const p of liveTree(procs, c.proc, kids)) if (!seen.has(p.pid)) { seen.add(p.pid); left.push({ pid: p.pid, ppid: p.ppid, startMs: p.created || undefined, cmd: p.cmd }) }
  const plan = shutdownPlan(left, o.facts, o.keepPorts ?? [])
  const keptWhy = new Map(plan.kept.map((k) => [k.proc.pid, k.why] as const))
  const stop: SweepItem[] = []
  const kept: SweepPlan['kept'] = []
  for (const c of items) {
    const tree = liveTree(procs, c.proc, kids)
    const busy = tree.map((p) => keptWhy.get(p.pid)).find(Boolean)
    if (busy) kept.push({ proc: c.proc, why: busy })
    else stop.push(c)
  }
  return { stop, kept }
}

/** The register as saved (bounded), and read back (anything malformed dropped). */
export function readRegister(raw: unknown): RegEntry[] {
  if (!Array.isArray(raw)) return []
  const ok = (e: any): e is RegEntry =>
    !!e && typeof e === 'object' && Number.isInteger(e.pid) && e.pid > 0 && Number.isFinite(e.created) && typeof e.key === 'string' && e.key === `${e.pid}:${e.created}` && typeof e.root === 'string' && typeof e.name === 'string'
  return raw.filter(ok).slice(0, MAX_ENTRIES).map((e) => ({ ...e, cmd: String(e.cmd ?? '').slice(0, 200), parent: typeof e.parent === 'string' ? e.parent : null, session: typeof e.session === 'string' ? e.session : null }))
}

/** One line for the health log per close. */
export function closeLine(item: SweepItem, now: number): Record<string, unknown> {
  return {
    pid: item.proc.pid,
    created: item.proc.created,
    name: item.proc.name,
    why: item.why,
    orphanMin: item.entry.orphanSince !== undefined ? Math.round((now - item.entry.orphanSince) / 60_000) : null,
    session: item.entry.session,
    root: item.entry.root,
    mb: item.proc.mb ?? null,
    cmd: item.proc.cmd.slice(0, 160)
  }
}
