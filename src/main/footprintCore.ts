// Evani.App's whole footprint on this PC, from one look at the process list (owner's brief, 2026-11-08: "resource_check
// shows Evani.App's full footprint (windows, tabs, sessions, children) plus the top 5 processes on the system").
// Electron-free: tests/footprint.test.mjs.
//
// Why. resource_check used to say "Evani.App's own tracked jobs: 3.2 GB" while the app and its work really held about
// 23 GB: it added up only the process list's heavy rows, looked at the whole list only when the PC was already over
// its budget, and even then left out the app's own window, its background program and every Claude session. Here
// everything under Evani.App's roots counts (the window's shell, the app, each helper host), in plain groups, with the
// recorded leftovers that lost their parent (procRegistryCore.ts) on top.

import { isHostedName } from './procFamilyCore'
import { isSession, keyOf, liveTree, type RegEntry, type RegProc } from './procRegistryCore'

export interface FootProc extends RegProc {
  mb: number // working set (what Task Manager's Memory column is closest to), MB
  privMb?: number // private bytes (committed), MB, when the census reads them
  cpuMs: number // CPU time so far
}

export type GroupKey = 'window' | 'app' | 'chats' | 'helpers' | 'host' | 'work' | 'leftovers'

export const GROUP_WORDS: Record<GroupKey, string> = {
  window: 'window and tabs',
  app: 'the app itself',
  chats: 'chat sessions',
  helpers: 'helper sessions',
  host: 'helper host',
  work: 'their programs (builds, tests, servers, tools)',
  leftovers: 'leftovers that lost their parent'
}

/** One graphics-card figure: the busiest engine's load these programs add up to, and their dedicated card memory. */
export interface GpuFigure {
  percent: number
  memMb: number
}

/** Per-program card use from the Windows counters (parseGpuProcUse): engine loads, and dedicated memory in MB. */
export interface GpuProcUse {
  engines: { pid: number; engine: string; percent: number }[]
  mem: { pid: number; mb: number }[]
}

export interface Group {
  key: GroupKey
  n: number // processes
  pids?: number[] // its programs, so the card's use can be added up per group (withGpu)
  gpu?: GpuFigure
  sessions?: number // chat or helper sessions in it
  mb: number
  privMb: number
  cores: number | null // since the look before (null: no earlier look)
}

export interface Footprint {
  at: number
  sinceMs: number | null // the CPU figures cover this long
  total: { n: number; mb: number; privMb: number; cores: number | null; gpu?: GpuFigure }
  groups: Group[]
  top: { pid: number; name: string; mb: number; privMb: number; cores: number | null; evani: boolean; gpu?: GpuFigure }[]
  pcProcs: number
}

export interface FootContext {
  appPid: number // Evani.App's main program (the background program in the Rust shell)
  shellPid?: number // the window's shell above it (evani-shell), when there is one
  hostPids: readonly number[]
  register?: readonly RegEntry[]
  before?: { at: number; cpuMs: ReadonlyMap<string, number> } | null
  now: number // when this look was TAKEN (the census's start), never when its answer arrived
  cores?: number // the PC's logical CPUs: no program, group or total can use more
}

// CPU per program is (CPU time between two looks) / (time between them). Both looks must be stamped with when they were
// taken: the census can take 5-20 s on a busy PC, and two callers (the 3-minute census and resource_check's own look)
// shared one "look before". Stamped with when an answer arrived, a slow look followed by a quick one divided a minute of
// CPU time by a few seconds: "Evani.App's full footprint … 230.4 cores" and "SearchIndexer.exe 53.4 cores" on a 16-core
// PC (2026-11-13). Now: looks are stamped when taken, an older look arriving late never replaces a newer base
// (nextCpuBase), a window shorter than MIN_CPU_WINDOW_MS gives no figure, and no figure goes over the PC's cores.
export const MIN_CPU_WINDOW_MS = 5_000

/** The base for the next CPU figures: this look, unless the one kept is newer (an older look arrived late). */
export function nextCpuBase(
  kept: { at: number; cpuMs: Map<string, number> } | null,
  takenAt: number,
  procs: readonly { pid: number; created: number; cpuMs: number }[]
): { at: number; cpuMs: Map<string, number> } {
  if (kept && kept.at >= takenAt) return kept
  return { at: takenAt, cpuMs: new Map(procs.map((p) => [keyOf(p), p.cpuMs] as const)) }
}

const lower = (n: string) => n.toLowerCase().replace(/\.exe$/, '')
const WINDOW = new Set(['msedgewebview2', 'webkitwebprocess', 'webkitnetworkprocess'])
const isWindowProc = (p: RegProc) => WINDOW.has(lower(p.name)) || (lower(p.name) === 'electron' && /--type=/.test(p.cmd))

/** Evani.App's footprint and the PC's 5 biggest programs. */
export function footprintOf(procs: readonly FootProc[], ctx: FootContext): Footprint {
  const byPid = new Map(procs.map((p) => [p.pid, p] as const))
  const secs = ctx.before && ctx.now - ctx.before.at >= MIN_CPU_WINDOW_MS ? (ctx.now - ctx.before.at) / 1000 : 0
  const coreCap = ctx.cores && Number.isFinite(ctx.cores) && ctx.cores > 0 ? ctx.cores : Infinity
  const coresOf = (p: FootProc): number | null => {
    if (!secs) return null
    const was = ctx.before!.cpuMs.get(keyOf(p))
    return was === undefined ? 0 : Math.min(coreCap, Math.max(0, p.cpuMs - was) / 1000 / secs)
  }
  const groupOf = new Map<number, GroupKey>()
  const put = (p: FootProc, g: GroupKey) => {
    if (!groupOf.has(p.pid)) groupOf.set(p.pid, g)
  }
  // Walk a root's tree: sessions and what they started apart from the app's own programs.
  const walk = (rootPid: number, kind: 'app' | 'host') => {
    const root = byPid.get(rootPid)
    if (!root) return
    const tree = liveTree(procs, root) as FootProc[]
    const underSession = new Set<number>()
    for (const p of tree) {
      if (!isSession(p) || groupOf.has(p.pid)) continue
      put(p, kind === 'host' ? 'helpers' : 'chats')
      for (const c of liveTree(procs, p) as FootProc[]) if (c.pid !== p.pid) underSession.add(c.pid)
    }
    for (const p of tree) {
      if (groupOf.has(p.pid)) continue
      if (underSession.has(p.pid)) put(p, 'work')
      else if (kind === 'host') put(p, isHostedName(p.name) ? 'host' : 'work')
      else put(p, isWindowProc(p) ? 'window' : 'app')
    }
  }
  if (ctx.shellPid) walk(ctx.shellPid, 'app')
  walk(ctx.appPid, 'app')
  // The helper host's launcher sits above it (its own parent may be gone): it counts as the host.
  for (const h of ctx.hostPids) {
    const hp = byPid.get(h)
    const up = hp ? byPid.get(hp.ppid) : undefined
    if (up && isHostedName(up.name) && !isSession(up)) put(up, 'host')
    walk(h, 'host')
  }
  // Recorded programs that lost their parent and so hang under none of the roots. One whose session still runs is that
  // session's work, not a leftover: a step run in the background, or a test browser's minder, outlives the shell that
  // started it while its helper goes on using it (2026-11-15: 2.5 GB of "leftovers" were eleven running helpers' tests).
  const reg = new Map((ctx.register ?? []).map((e) => [e.key, e] as const))
  const running = new Set(procs.map(keyOf))
  for (const p of procs) {
    if (groupOf.has(p.pid)) continue
    const e = reg.get(keyOf(p))
    if (!e) continue
    const g: GroupKey = e.session && running.has(e.session) ? 'work' : 'leftovers'
    for (const c of liveTree(procs, p) as FootProc[]) put(c, g)
  }

  const order: GroupKey[] = ['window', 'app', 'chats', 'helpers', 'host', 'work', 'leftovers']
  const groups = new Map<GroupKey, Group>(order.map((k) => [k, { key: k, n: 0, mb: 0, privMb: 0, cores: secs ? 0 : null }]))
  const total = { n: 0, mb: 0, privMb: 0, cores: secs ? 0 : (null as number | null) }
  for (const p of procs) {
    const k = groupOf.get(p.pid)
    if (!k) continue
    const g = groups.get(k)!
    const c = coresOf(p)
    g.n++
    ;(g.pids ??= []).push(p.pid)
    g.mb += p.mb
    g.privMb += p.privMb ?? 0
    if (g.cores !== null && c !== null) g.cores += c
    if ((k === 'chats' || k === 'helpers') && isSession(p)) g.sessions = (g.sessions ?? 0) + 1
    total.n++
    total.mb += p.mb
    total.privMb += p.privMb ?? 0
    if (total.cores !== null && c !== null) total.cores += c
  }
  const round = (n: number | null) => (n === null ? null : Math.round(n * 100) / 100)
  const top = [...procs]
    .filter((p) => p.pid > 4)
    .sort((a, b) => (b.privMb ?? b.mb) - (a.privMb ?? a.mb))
    .slice(0, 5)
    .map((p) => ({ pid: p.pid, name: p.name, mb: p.mb, privMb: p.privMb ?? 0, cores: round(coresOf(p)), evani: groupOf.has(p.pid) }))
  return {
    at: ctx.now,
    sinceMs: secs ? Math.round(secs * 1000) : null,
    total: { ...total, cores: round(total.cores === null ? null : Math.min(coreCap, total.cores)) },
    groups: order.map((k) => groups.get(k)!).filter((g) => g.n > 0).map((g) => ({ ...g, cores: round(g.cores === null ? null : Math.min(coreCap, g.cores)) })),
    top,
    pcProcs: procs.length
  }
}

// ---- The graphics card (resource_check, 2026-11-15) ----
// The machine reading says how busy the whole card is; this says how much of it is Evani.App's: each program's load on
// the card's busiest engine (what Task Manager adds up) and its dedicated card memory, from the same Windows counters
// (resourceCheckCore.ts GPU_COUNTERS_SCRIPT and GPU_PROC_MEMORY_SCRIPT). Not found on a PC without them: no figure, never 0.

/** The counters' text: "<pid>|<engine>|<percent>" per busy engine, "m|<pid>|<MB>" per program's card memory, or "none". */
export function parseGpuProcUse(text: string): GpuProcUse | null {
  const engines: GpuProcUse['engines'] = []
  const memBy = new Map<number, number>()
  let none = false
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim()
    if (line === 'none') {
      none = true
      continue
    }
    const e = /^(\d+)\|([^|]+)\|([\d.]+)$/.exec(line)
    if (e) {
      const percent = Number(e[3])
      if (Number.isFinite(percent) && percent > 0) engines.push({ pid: Number(e[1]), engine: e[2], percent })
      continue
    }
    const m = /^m\|(\d+)\|([\d.]+)$/.exec(line)
    if (m) {
      const mb = Number(m[2])
      // One program can hold memory on several cards or segments: they add up.
      if (Number.isFinite(mb) && mb > 0) memBy.set(Number(m[1]), (memBy.get(Number(m[1])) ?? 0) + mb)
    }
  }
  if (!engines.length && !memBy.size && !none) return null
  return { engines: engines.slice(0, 2000), mem: [...memBy].map(([pid, mb]) => ({ pid, mb })) }
}

/** What these programs use of the card: their load on the busiest engine they use, and their card memory. */
export function gpuFigureOf(use: GpuProcUse, pids: ReadonlySet<number>): GpuFigure {
  const byEngine = new Map<string, number>()
  for (const e of use.engines) if (pids.has(e.pid)) byEngine.set(e.engine, (byEngine.get(e.engine) ?? 0) + e.percent)
  let memMb = 0
  for (const m of use.mem) if (pids.has(m.pid)) memMb += m.mb
  return { percent: Math.min(100, Math.round(Math.max(0, ...byEngine.values()))), memMb: Math.round(memMb) }
}

/** The footprint with the card's use added to every group, the total and the top programs (null `use`: unchanged). */
export function withGpu(f: Footprint, use: GpuProcUse | null): Footprint {
  if (!use) return f
  const all = new Set<number>()
  const groups = f.groups.map((g) => {
    const pids = new Set(g.pids ?? [])
    for (const p of pids) all.add(p)
    return { ...g, gpu: gpuFigureOf(use, pids) }
  })
  return { ...f, groups, total: { ...f.total, gpu: gpuFigureOf(use, all) }, top: f.top.map((t) => ({ ...t, gpu: gpuFigureOf(use, new Set([t.pid])) })) }
}

const GB = 1024
const size = (mb: number): string => (mb >= GB ? `${(mb / GB).toFixed(1)} GB` : `${Math.round(mb)} MB`)
const gpuText = (g: GpuFigure | undefined): string => (g && (g.percent > 0 || g.memMb > 0) ? `, graphics card ${g.percent}%${g.memMb > 0 ? ` and ${size(g.memMb)}` : ''}` : '')
const coresText = (c: number | null): string => (c === null ? '' : `, ${c < 0.05 ? 'under 0.1' : c.toFixed(1)} ${c >= 0.95 && c < 1.05 ? 'core' : 'cores'}`)

/** resource_check's lines for the footprint. `totalMb`: the PC's memory, for the share. `ageMs`: how old the look is. */
export function footprintLines(f: Footprint, totalMb: number, ageMs: number): string[] {
  const memOf = (g: { mb: number; privMb: number }) => (g.privMb > 0 ? g.privMb : g.mb)
  const age = ageMs < 90_000 ? `${Math.max(1, Math.round(ageMs / 1000))} s ago` : `${Math.round(ageMs / 60_000)} min ago`
  const share = totalMb > 0 ? ` (${Math.round((100 * memOf(f.total)) / totalMb)}% of the PC)` : ''
  const cpuNote = f.sinceMs ? ` CPU is the average over the ${Math.round(f.sinceMs / 60_000) || 1} min before.` : ''
  const lines = [
    `Evani.App's full footprint (looked ${age}): ${f.total.n} processes use ${size(memOf(f.total))} of memory${share}${coresText(f.total.cores)}.${cpuNote}`
  ]
  if (f.total.gpu) {
    const g = f.total.gpu
    lines.push(
      g.percent > 0 || g.memMb > 0
        ? `Evani.App's graphics card use: ${g.percent}% of its busiest engine and ${size(g.memMb)} of the card's memory.`
        : `Evani.App's graphics card use: none right now.`
    )
  }
  const parts = f.groups.map((g) => {
    const n = g.sessions ? `${g.sessions} ${GROUP_WORDS[g.key]}` : GROUP_WORDS[g.key]
    return `${n} ${size(memOf(g))}${coresText(g.cores)}${gpuText(g.gpu)}`
  })
  if (parts.length) lines.push(`  ${parts.join('; ')}.`)
  if (f.top.length) {
    lines.push(
      `Top 5 programs on this PC by memory: ${f.top.map((t) => `${t.name} ${size(t.privMb || t.mb)}${t.cores !== null && t.cores >= 0.1 ? coresText(t.cores) : ''}${gpuText(t.gpu)}${t.evani ? ' (Evani.App)' : ''}`).join('; ')}.`
    )
  }
  return lines
}
