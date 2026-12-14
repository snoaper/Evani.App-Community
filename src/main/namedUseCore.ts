// Who is using this PC's processor, memory and graphics card, by plain name (the owner's rule of 2026-11-17: SAFE-32 in
// src/shared/bible/safety.ts).
// Electron-free and pure: tests/namedUse.test.mjs drives it with made-up process tables.
//
// Why. On 2026-11-17 the computer queue let one job run while 19 waited because the whole PC was over the owner's 60%
// budget, yet all helper work used about a quarter of one core; only a look-only census by hand
// (.evani/tmp/cpu-census/CENSUS.md) could say who used the rest: the virus scanner, the graphics driver's container, the
// search indexer, Evani.App's own background program and ~2.8 cores of programs too short-lived to be seen.
//
// What. From the one look the footprint already takes (procRegistry.ts freshFootprint: the census at most a minute old,
// so no new listing and no faster polling), every program on the PC is put in one "user" with a plain name:
//   - programs of Windows, its security and the drivers: the KNOWN_PROGRAMS table below gives each its plain name and
//     the setting only the owner can change about it;
//   - Evani.App itself (its window, its background program, the helper host, the built-in Evani.Link agent);
//   - each helper by its job ("helper: <job title>", another project's as "<project>: <job title>"), with its programs,
//     and whether that job still runs;
//   - leftovers a finished helper left (recorded by the process register, SAFE-19);
//   - everything else as "another program: <name>".
// Short-lived programs: a look sees only programs alive at both reads. The processor time the whole PC spent that no
// program alive at both looks accounts for is shown as its own line ("short-lived programs"), never dropped; where a
// session's Windows job object reports its total (every program that ever ran in it, ended ones included), that total
// goes to its helper instead (`jobTotals`).

import { isHostedName } from './procFamilyCore'
import { isSession, keyOf, liveTree, type RegEntry } from './procRegistryCore'
import type { FootProc, GpuProcUse } from './footprintCore'
import type { NamedUse, UseKind, UseUser } from '../shared/namedUse'
export * from '../shared/namedUse'

/** A helper or chat session as Evani.App knows it (from the helper host's records and the activity log). */
export interface SessionFact {
  pid: number
  title: string // the job's title, or a chat's project name
  project?: string // its project's name
  projectId?: string
  running: boolean | null // its job or turn still runs (null: unknown)
  chat?: boolean // a project chat, not a helper
  cpuTotalMs?: number // its Windows job object's total processor time so far (ended programs included), when known
}

export interface UseContext {
  appPid: number
  shellPid?: number
  hostPids: readonly number[]
  register?: readonly RegEntry[]
  sessions?: readonly SessionFact[]
  thisProjectId?: string // the project the readout is shown for: its jobs read "helper: <title>", others "<project>: <title>"
  before?: { at: number; cpuMs: ReadonlyMap<string, number> } | null
  sessionCpuBefore?: ReadonlyMap<number, number> // each session's job total at the look before (pid → ms)
  now: number
  cores: number
  busyPercent?: number | null // the whole PC's processor busy over the same window (os.cpus, 0-100)
  perThreadBusy?: readonly number[] | null // each logical processor's busy percent over the same window (os.cpus)
  gpu?: GpuProcUse | null
}

const lower = (n: string): string => n.toLowerCase().replace(/\.exe$/, '')

interface Known {
  name: string
  kind: UseKind
  who: string
  ownerOnly?: string
}

// Programs Windows, its security and the drivers run, by their program name. Never Evani.App's, never closed by it.
const DEFENDER: Known = { name: 'Windows virus scanner', kind: 'security', who: 'Windows', ownerOnly: 'Windows Security (exclusions for build and test folders)' }
const INDEXER: Known = { name: 'Windows search indexer', kind: 'windows', who: 'Windows', ownerOnly: 'Windows Indexing Options (which folders are indexed)' }
const GRAPHICS: Known = { name: 'graphics driver', kind: 'driver', who: 'the graphics card’s maker', ownerOnly: 'the graphics driver’s own app (overlay, recording, telemetry)' }
const UPDATE: Known = { name: 'Windows Update', kind: 'windows', who: 'Windows', ownerOnly: 'Windows Update settings' }
export const KNOWN_PROGRAMS: Readonly<Record<string, Known>> = {
  msmpeng: DEFENDER,
  mpdefendercoreservice: DEFENDER,
  nissrv: DEFENDER,
  mpcopyaccelerator: DEFENDER,
  smartscreen: { name: 'Windows SmartScreen', kind: 'security', who: 'Windows', ownerOnly: 'Windows Security' },
  searchindexer: INDEXER,
  searchprotocolhost: INDEXER,
  searchfilterhost: INDEXER,
  'nvdisplay.container': GRAPHICS,
  nvcontainer: GRAPHICS,
  'nvidia web helper': GRAPHICS,
  nvsphelper64: GRAPHICS,
  'nvidia share': GRAPHICS,
  'nvidia overlay': GRAPHICS,
  'nvidia app': GRAPHICS,
  amdrsserv: GRAPHICS,
  radeonsoftware: GRAPHICS,
  igfxem: GRAPHICS,
  igfxcuiservice: GRAPHICS,
  dwm: { name: 'Windows desktop (drawing the windows)', kind: 'windows', who: 'Windows' },
  system: { name: 'Windows itself (drivers and file system)', kind: 'windows', who: 'Windows' },
  registry: { name: 'Windows itself (drivers and file system)', kind: 'windows', who: 'Windows' },
  'memory compression': { name: 'Windows memory compression', kind: 'windows', who: 'Windows' },
  'secure system': { name: 'Windows itself (drivers and file system)', kind: 'windows', who: 'Windows' },
  wmiprvse: { name: 'Windows management service (answers programs’ questions about the PC)', kind: 'windows', who: 'Windows' },
  svchost: { name: 'Windows services', kind: 'windows', who: 'Windows' },
  tiworker: UPDATE,
  trustedinstaller: UPDATE,
  usocoreworker: UPDATE,
  mousocoreworker: UPDATE,
  wuauclt: UPDATE,
  compattelrunner: { name: 'Windows telemetry', kind: 'windows', who: 'Windows', ownerOnly: 'Windows Privacy settings (diagnostic data)' },
  explorer: { name: 'File Explorer and the taskbar', kind: 'windows', who: 'Windows' },
  audiodg: { name: 'Windows audio', kind: 'windows', who: 'Windows' },
  csrss: { name: 'Windows itself (drivers and file system)', kind: 'windows', who: 'Windows' },
  lsass: { name: 'Windows sign-in and security', kind: 'windows', who: 'Windows' },
  services: { name: 'Windows services', kind: 'windows', who: 'Windows' },
  wininit: { name: 'Windows itself (drivers and file system)', kind: 'windows', who: 'Windows' },
  winlogon: { name: 'Windows sign-in and security', kind: 'windows', who: 'Windows' },
  smss: { name: 'Windows itself (drivers and file system)', kind: 'windows', who: 'Windows' },
  fontdrvhost: { name: 'Windows itself (drivers and file system)', kind: 'windows', who: 'Windows' },
  sihost: { name: 'Windows desktop (drawing the windows)', kind: 'windows', who: 'Windows' },
  ctfmon: { name: 'Windows typing and language', kind: 'windows', who: 'Windows' },
  runtimebroker: { name: 'Windows services', kind: 'windows', who: 'Windows' },
  taskhostw: { name: 'Windows services', kind: 'windows', who: 'Windows' },
  spoolsv: { name: 'Windows printing', kind: 'windows', who: 'Windows' }
}

const LINK_AGENT = /^evani-link-agent$/

/** The plain name for a program that isn't Evani.App's: a known Windows or driver program, or "another program: <name>". */
export function plainOutsideName(name: string, cmd = ''): Known {
  const n = lower(name)
  const known = KNOWN_PROGRAMS[n]
  if (known) return known
  // A script runner says which script: "another program: node (codex runtime)".
  if (/^(node|python|pythonw|py|deno|bun)$/.test(n)) {
    const m = /(?:codex-runtimes|\.codex)/i.test(cmd) ? 'OpenAI Codex' : undefined
    if (m) return { name: `another program: ${n} (${m})`, kind: 'other', who: 'you or another app' }
  }
  return { name: `another program: ${n || 'unknown'}`, kind: 'other', who: 'you or another app' }
}

/** A logical processor this busy over the window counts as fully busy. */
export const FULL_THREAD = 90

const round2 = (n: number): number => Math.round(n * 100) / 100

/** Everyone using this PC, by plain name, from one look at the process list. */
export function namedUseOf(procs: readonly FootProc[], ctx: UseContext): NamedUse {
  const byPid = new Map(procs.map((p) => [p.pid, p] as const))
  const secs = ctx.before && ctx.now - ctx.before.at >= 5_000 ? (ctx.now - ctx.before.at) / 1000 : 0
  const coreCap = ctx.cores > 0 ? ctx.cores : Infinity
  const coresOf = (p: FootProc): number | null => {
    if (!secs) return null
    const was = ctx.before!.cpuMs.get(keyOf(p))
    // New since the look before: its whole life falls in the window (it started after it).
    const used = was === undefined ? p.cpuMs : p.cpuMs - was
    return Math.min(coreCap, Math.max(0, used) / 1000 / secs)
  }
  const sessionByPid = new Map((ctx.sessions ?? []).map((s) => [s.pid, s] as const))

  const userOf = new Map<number, string>() // pid → user key
  const users = new Map<string, UseUser & { pidList: number[] }>()
  const make = (key: string, base: Omit<UseUser, 'key' | 'programs' | 'processes' | 'cores' | 'memMb'>): void => {
    if (!users.has(key)) users.set(key, { key, ...base, programs: [], processes: 0, cores: secs ? 0 : null, memMb: 0, pidList: [] })
  }
  const put = (pid: number, key: string): void => {
    if (!userOf.has(pid)) userOf.set(pid, key)
  }

  // Evani.App itself: its window's shell, the background program and everything under them that isn't a session's.
  make('evani', { name: 'Evani.App itself', kind: 'evani', who: 'Evani.App' })
  const sessionUser = (p: FootProc, underHost: boolean): string => {
    const s = sessionByPid.get(p.pid)
    // Sessions in the app's own window Evani.App can't tie to a project (the orchestrators, project chats): one line.
    if (!s && !underHost) {
      make('chats', { name: 'project chats and orchestrators', kind: 'chat', who: 'Evani.App' })
      return 'chats'
    }
    const key = `session:${keyOf(p)}`
    const other = s?.projectId && ctx.thisProjectId && s.projectId !== ctx.thisProjectId
    const title = s?.title?.trim() || (underHost ? 'a helper Evani.App can’t name yet' : 'a chat')
    const name = s?.chat || (!underHost && !s)
      ? `chat: ${s?.project ?? title}`
      : other
        ? `${s!.project ?? 'another project'}: ${title}`
        : `helper: ${title}`
    make(key, {
      name,
      kind: s?.chat || (!underHost && !s) ? 'chat' : 'helper',
      who: other ? (s!.project ?? 'another project') : s?.project ? `this project (${s.project})` : 'Evani.App',
      job: { title, ...(s?.project ? { project: s.project } : {}), running: s ? s.running : null }
    })
    return key
  }
  const walk = (rootPid: number, underHost: boolean, rootKey: string): void => {
    const root = byPid.get(rootPid)
    if (!root) return
    const tree = liveTree(procs, root) as FootProc[]
    for (const p of tree) {
      if (!isSession(p) || userOf.has(p.pid)) continue
      const key = sessionUser(p, underHost)
      for (const c of liveTree(procs, p) as FootProc[]) put(c.pid, key)
    }
    for (const p of tree) put(p.pid, rootKey)
  }
  if (ctx.shellPid) walk(ctx.shellPid, false, 'evani')
  walk(ctx.appPid, false, 'evani')
  if (ctx.hostPids.length) make('host', { name: 'Evani.App helper host', kind: 'evani', who: 'Evani.App' })
  for (const h of ctx.hostPids) {
    const hp = byPid.get(h)
    const up = hp ? byPid.get(hp.ppid) : undefined
    if (up && isHostedName(up.name) && !isSession(up)) put(up.pid, 'host')
    walk(h, true, 'host')
  }
  // Recorded programs that lost their parent: their session's while it runs, else a leftover (SAFE-19).
  const reg = new Map((ctx.register ?? []).map((e) => [e.key, e] as const))
  const procByKey = new Map(procs.map((p) => [keyOf(p), p] as const))
  for (const p of procs) {
    if (userOf.has(p.pid)) continue
    const e = reg.get(keyOf(p))
    if (!e) continue
    const sess = e.session ? procByKey.get(e.session) : undefined
    const key = sess && userOf.has(sess.pid) ? userOf.get(sess.pid)! : 'leftover'
    if (key === 'leftover') make('leftover', { name: 'leftovers of finished helpers', kind: 'leftover', who: 'Evani.App' })
    for (const c of liveTree(procs, p) as FootProc[]) put(c.pid, key)
  }
  // Everything else: Windows, drivers, the built-in Evani.Link agent and other programs, by plain name.
  for (const p of procs) {
    if (userOf.has(p.pid) || p.pid === 0) continue
    const n = lower(p.name)
    if (LINK_AGENT.test(n)) {
      make('link', { name: 'Evani.Link (built in)', kind: 'evani', who: 'Evani.App' })
      put(p.pid, 'link')
      continue
    }
    if (n === 'idle' || n === 'system idle process') continue
    const k = plainOutsideName(p.name, p.cmd)
    const key = `outside:${k.name}`
    make(key, { name: k.name, kind: k.kind, who: k.who, ...(k.ownerOnly ? { ownerOnly: k.ownerOnly } : {}) })
    put(p.pid, key)
  }

  // Add up, per user.
  const cpuOfPid = new Map<number, number>()
  for (const p of procs) {
    const key = userOf.get(p.pid)
    if (!key) continue
    const u = users.get(key)!
    const c = coresOf(p)
    if (c !== null) cpuOfPid.set(p.pid, c)
    u.processes++
    u.pidList.push(p.pid)
    u.memMb += p.privMb && p.privMb > 0 ? p.privMb : p.mb
    if (u.cores !== null && c !== null) u.cores += c
    if (p.created > 0 && (u.sinceMs === undefined || p.created < u.sinceMs)) u.sinceMs = p.created
  }
  // A session's job object total (ended programs included) replaces the sum of what is alive, when it is larger.
  if (secs && ctx.sessionCpuBefore) {
    for (const s of ctx.sessions ?? []) {
      const was = ctx.sessionCpuBefore.get(s.pid)
      const p = byPid.get(s.pid)
      if (s.cpuTotalMs === undefined || was === undefined || !p) continue
      const u = users.get(`session:${keyOf(p)}`)
      if (!u || u.cores === null) continue
      const total = Math.max(0, s.cpuTotalMs - was) / 1000 / secs
      if (total > u.cores) u.cores = Math.min(coreCap, total)
    }
  }
  // The graphics card, per user.
  if (ctx.gpu) {
    for (const u of users.values()) {
      const pids = new Set(u.pidList)
      const byEngine = new Map<string, number>()
      for (const e of ctx.gpu.engines) if (pids.has(e.pid)) byEngine.set(e.engine, (byEngine.get(e.engine) ?? 0) + e.percent)
      let mem = 0
      for (const m of ctx.gpu.mem) if (pids.has(m.pid)) mem += m.mb
      const pct = Math.min(100, Math.round(Math.max(0, ...byEngine.values())))
      if (pct > 0) u.gpuPercent = pct
      if (mem > 0) u.gpuMemMb = Math.round(mem)
    }
  }
  // Its busiest programs' names.
  for (const u of users.values()) {
    const names = new Map<string, number>()
    for (const pid of u.pidList) {
      const p = byPid.get(pid)!
      names.set(lower(p.name), (names.get(lower(p.name)) ?? 0) + (cpuOfPid.get(pid) ?? 0) + p.mb / 1e6)
    }
    u.programs = [...names].sort((a, b) => b[1] - a[1]).slice(0, 4).map(([n]) => n)
  }

  // What no program alive at both looks accounts for: programs that started and ended in between.
  const busyCores = typeof ctx.busyPercent === 'number' && Number.isFinite(ctx.busyPercent) ? (ctx.busyPercent / 100) * ctx.cores : null
  const list = [...users.values()].filter((u) => u.processes > 0)
  if (secs && busyCores !== null) {
    const named = list.reduce((a, u) => a + (u.cores ?? 0), 0)
    const rest = busyCores - named
    if (rest >= 0.1)
      list.push({ key: 'short-lived', name: 'short-lived programs (started and ended between two looks)', kind: 'short-lived', who: 'not known: they ended before Evani.App could look', programs: [], processes: 0, cores: rest, memMb: 0, pidList: [] })
  }
  const clean = (u: UseUser & { pidList: number[] }): UseUser => {
    const { pidList: _p, ...rest } = u
    return { ...rest, cores: rest.cores === null ? null : round2(Math.min(coreCap, rest.cores)), memMb: Math.round(rest.memMb) }
  }
  const out = list.map(clean).sort((a, b) => (b.cores ?? 0) - (a.cores ?? 0) || b.memMb - a.memMb)
  const TOP = 6
  return {
    at: ctx.now,
    sinceMs: secs ? Math.round(secs * 1000) : null,
    cores: ctx.cores,
    busyCores: busyCores === null ? null : round2(busyCores),
    ...(ctx.perThreadBusy?.length ? { threads: { busy: ctx.perThreadBusy.map((b) => Math.round(b)), full: ctx.perThreadBusy.flatMap((b, i) => (b >= FULL_THREAD ? [i] : [])) } } : {}),
    users: out,
    top: {
      cpu: out.filter((u) => (u.cores ?? 0) >= 0.05).slice(0, TOP),
      memory: [...out].filter((u) => u.memMb > 0).sort((a, b) => b.memMb - a.memMb).slice(0, TOP),
      gpu: [...out].filter((u) => (u.gpuPercent ?? 0) > 0 || (u.gpuMemMb ?? 0) > 0).sort((a, b) => (b.gpuPercent ?? 0) - (a.gpuPercent ?? 0) || (b.gpuMemMb ?? 0) - (a.gpuMemMb ?? 0)).slice(0, TOP)
    }
  }
}
