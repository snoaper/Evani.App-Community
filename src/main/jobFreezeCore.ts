// Pausing jobs to bring the PC's load down: what may be frozen, the census an
// orchestrator gets, and the controller that freezes, times and resumes them.
// Wired up in jobFreeze.ts; Electron-free (tests/jobFreeze.test.mjs).
//
// How it goes. The computer-use card's "Yes please, pause to reduce load and restart
// later" sends each project causing the load one message with its census (its jobs,
// their CPU, RAM and GPU, and which worker started each). Its orchestrator calls
// pause_jobs with the ids it picks, minutes (1-120) and a reason. Those processes and
// what they started are frozen (Windows: NtSuspendProcess; macOS/Linux: SIGSTOP):
// they keep everything and carry on, exactly where they were, when the time is up,
// on resume_jobs, or on Resume now in the PC button's list.
//
// Safety, before anything is frozen:
//   - only a program a project's own Claude session started (under Evani.App) can
//     be paused, and only by that project; never Evani.App itself, a Claude session
//     (that would freeze the workers), a shell, Windows' own processes, or anything
//     you started yourself;
//   - an id is "<pid>:<start time>": the start time is checked on a fresh process
//     list, and again on the process itself right before it is frozen, so a reused
//     process id is never frozen;
//   - what is frozen is saved first, so it is all resumed when the time is up, when
//     Evani.App quits, and at the next start after a crash.

import { clampPauseMinutes, type PausedJobView } from '../shared/jobFreeze'
import { memoryWords } from '../shared/procs'
import { NEVER, attribute, inProjectFolder, isSession, isShell, jobLabel, noExt, type ProcRow } from './resourceCensusCore'
import { PAUSE_TELL_USER } from '../shared/bible/orchestration' // words: the Evani Bible

export interface ProcId {
  pid: number
  created: string
}

export const idOf = (p: ProcId): string => `${p.pid}:${p.created}`

// "1234:133712345678901234" -> { pid, created }; null when it isn't one.
export function parseId(id: unknown): ProcId | null {
  const m = /^\s*(\d{1,10}):(\d{1,20})\s*$/.exec(String(id ?? ''))
  if (!m) return null
  const pid = Number(m[1])
  return pid > 0 ? { pid, created: m[2] } : null
}

// A start time as ms since 1970: Windows' FILETIME (100 ns since 1601), or ps's whole seconds.
export function createdToMs(created: string | undefined): number {
  const n = Number(created)
  if (!created || !Number.isFinite(n) || n <= 0) return 0
  return n > 1e15 ? Math.round((n - 116444736000000000) / 10_000) : n * 1000
}

const big = (s: string | undefined): bigint | null => (s && /^\d{1,20}$/.test(s) ? BigInt(s) : null)

// Started no later than the one below it (when both are known): otherwise its id was reused.
function startedBefore(parent: ProcRow, child: ProcRow): boolean {
  const a = big(parent.created)
  const b = big(child.created)
  return a === null || b === null || a <= b
}

// The chain above a process (nearest first): loops, and parents whose id was reused, end it.
export function chainOf(row: ProcRow, byPid: ReadonlyMap<number, ProcRow>): ProcRow[] {
  const out: ProcRow[] = []
  const seen = new Set<number>([row.pid])
  let cur = row
  for (let i = 0; i < 40; i++) {
    const up = byPid.get(cur.ppid)
    if (!up || seen.has(up.pid) || !startedBefore(up, cur)) break
    seen.add(up.pid)
    out.push(up)
    cur = up
  }
  return out
}

// ---- What may be frozen ----

export interface FreezeContext {
  appPid: number
  appName: string // Evani.App's own program name: its windows and helpers are never frozen
  selfPids: readonly number[] // Evani.App's own processes
  projectOfSession(pid: number): string | null // the project a Claude session works for (the process helper knows)
  projectPaths: Readonly<Record<string, string>> // project id -> folder (when the helper can't say)
  paused: ReadonlySet<string> // "<pid>:<start>" of everything already frozen
}

const isApp = (row: ProcRow, ctx: FreezeContext): boolean =>
  row.pid <= 4 || row.pid === ctx.appPid || ctx.selfPids.includes(row.pid) || NEVER.has(noExt(row.name)) || noExt(row.name) === noExt(ctx.appName)

export interface RootVerdict {
  projectId?: string
  chain: ProcRow[]
  why?: string // plain words: why it can't be paused
}

// Can this process (with what it started) be paused, and for which project?
export function rootVerdict(row: ProcRow, byPid: ReadonlyMap<number, ProcRow>, ctx: FreezeContext): RootVerdict {
  const chain = chainOf(row, byPid)
  if (isApp(row, ctx)) return { chain, why: 'it is part of Windows or Evani.App itself, which is never paused' }
  if (isSession(row.name)) return { chain, why: 'it is a Claude session; pausing it would freeze the workers' }
  if (isShell(row.name)) return { chain, why: 'it is a shell; pause the program it runs instead' }
  if (!row.created) return { chain, why: 'Evani.App can’t confirm which program it is, so it is left alone' }
  const at = chain.findIndex((c) => isSession(c.name))
  if (at < 0) return { chain, why: 'no Claude session of a project started it (it may be yours), so it is left alone' }
  // Nothing of Evani.App's own between it and the session (its helpers and windows aren't jobs).
  if (chain.slice(0, at).some((c) => isApp(c, ctx))) return { chain, why: 'it is part of Evani.App itself, which is never paused' }
  const session = chain[at]
  const underApp = chain.slice(at).some((c) => c.pid === ctx.appPid)
  const known = ctx.projectOfSession(session.pid)
  if (!known && !underApp) return { chain, why: 'a Claude session outside Evani.App started it (perhaps yours), so it is left alone' }
  const projectId =
    known ??
    Object.entries(ctx.projectPaths).find(([, folder]) => [row, ...chain.slice(0, at)].some((r) => inProjectFolder(r.cmd, [folder])))?.[0]
  if (!projectId) return { chain, why: 'Evani.App can’t tell which project started it, so it is left alone' }
  return { chain, projectId }
}

export interface Target {
  id: string // its root: "<pid>:<start>"
  projectId: string
  label: string
  root: ProcRow
  chain: ProcRow[]
  procs: ProcId[] // it and what it started, root first
}

export interface Selection {
  targets: Target[]
  refused: { id: string; why: string }[]
}

// The jobs a project's orchestrator asked to pause, checked against a fresh process list.
export function selectTargets(ids: readonly unknown[], rows: readonly ProcRow[], projectId: string, ctx: FreezeContext): Selection {
  const byPid = new Map<number, ProcRow>()
  for (const r of rows) byPid.set(r.pid, r)
  const kids = new Map<number, ProcRow[]>()
  for (const r of rows) {
    if (r.ppid === r.pid) continue
    const list = kids.get(r.ppid) ?? []
    list.push(r)
    kids.set(r.ppid, list)
  }
  const out: Selection = { targets: [], refused: [] }
  const taken = new Set<number>()
  for (const raw of ids) {
    const text = String(raw ?? '').trim()
    const id = parseId(text)
    if (!id) {
      out.refused.push({ id: text || '(empty)', why: 'that isn’t a job id from the census (they look like 1234:133712345678901234)' })
      continue
    }
    const row = byPid.get(id.pid)
    if (!row) {
      out.refused.push({ id: text, why: 'it isn’t running any more' })
      continue
    }
    if (!row.created) {
      out.refused.push({ id: text, why: 'Evani.App can’t confirm which program it is, so it is left alone' })
      continue
    }
    if (row.created !== id.created) {
      out.refused.push({ id: text, why: 'that process id now belongs to a different program (the job has ended), so it is left alone' })
      continue
    }
    const v = rootVerdict(row, byPid, ctx)
    if (v.why) {
      out.refused.push({ id: text, why: v.why })
      continue
    }
    if (v.projectId !== projectId) {
      out.refused.push({ id: text, why: 'it is another project’s job; only its own orchestrator can pause it' })
      continue
    }
    if (ctx.paused.has(idOf({ pid: row.pid, created: row.created }))) {
      out.refused.push({ id: text, why: 'it is already paused' })
      continue
    }
    if (taken.has(row.pid)) continue // part of a job already picked
    // It and everything it started (started after it, so never a reused id), minus what is never frozen.
    const procs: ProcId[] = [{ pid: row.pid, created: row.created }]
    taken.add(row.pid)
    const queue = [row]
    while (queue.length) {
      const up = queue.shift()!
      for (const k of kids.get(up.pid) ?? []) {
        if (taken.has(k.pid) || !startedBefore(up, k)) continue
        queue.push(k)
        if (!k.created || isApp(k, ctx) || isSession(k.name) || ctx.paused.has(idOf({ pid: k.pid, created: k.created }))) continue
        taken.add(k.pid)
        procs.push({ pid: k.pid, created: k.created })
      }
    }
    out.targets.push({ id: idOf({ pid: row.pid, created: row.created }), projectId, label: jobLabel(row), root: row, chain: v.chain, procs })
  }
  return out
}

// ---- The census an orchestrator gets ----

export interface CensusJob {
  id: string | null // null: it can't be paused (why says so)
  projectId: string | null
  label: string
  processes: number
  memBytes: number
  cpuPercent: number // of the whole PC
  gpuPercent: number | null
  worker?: { agentId: string; title: string; sure: boolean }
  why?: string
  paused?: boolean
}

export interface CensusContext extends FreezeContext {
  cores: number
  gpuOf(pids: ReadonlySet<number>): number | null
  workerOf(projectId: string, root: ProcRow, chain: ProcRow[]): { agentId: string; title: string; sure: boolean } | null
}

// Evani.App's jobs on this list, heaviest first, each with its project, worker and whether it can be paused.
export function buildCensus(rows: readonly ProcRow[], ctx: CensusContext): CensusJob[] {
  const byPid = new Map<number, ProcRow>()
  for (const r of rows) byPid.set(r.pid, r)
  const load = attribute(rows, { appPid: ctx.appPid, appName: ctx.appName, projectPaths: Object.values(ctx.projectPaths) })
  const out: CensusJob[] = []
  for (const job of load.jobs) {
    const root = byPid.get(job.rootPid)
    if (!root) continue
    const v = rootVerdict(root, byPid, ctx)
    const folder = v.projectId ?? Object.entries(ctx.projectPaths).find(([, p]) => inProjectFolder(root.cmd, [p]))?.[0] ?? null
    const worker = v.projectId ? ctx.workerOf(v.projectId, root, v.chain) : null
    const id = root.created ? idOf({ pid: root.pid, created: root.created }) : null
    out.push({
      id: v.why ? null : id,
      projectId: folder,
      label: job.label,
      processes: job.processes,
      memBytes: job.memBytes,
      cpuPercent: Math.round((100 * job.cpuCores) / Math.max(1, ctx.cores)),
      gpuPercent: ctx.gpuOf(new Set(job.pids)),
      ...(worker ? { worker } : {}),
      ...(v.why ? { why: v.why } : {}),
      ...(id && ctx.paused.has(id) ? { paused: true } : {})
    })
  }
  return out.sort((a, b) => b.cpuPercent - a.cpuPercent || b.memBytes - a.memBytes)
}

// ---- Who is worth asking ----
// A project is asked only if its pausable jobs together use at least MIN_SHARE % of the PC's CPU or GPU
// (pausing frees CPU and GPU, never RAM), and not again for the same list inside ASK_COOLDOWN_MS unless
// that use has grown by GROWTH points. Load nobody here explains is the programs outside Evani.
export const MIN_SHARE = 5
export const GROWTH = 5
export const ASK_COOLDOWN_MS = 15 * 60_000
export const OUTSIDE_LOAD_NOTE =
  'The computer’s load comes from programs outside Evani.App (or from jobs too small to matter), so no project was asked to pause anything. Close a heavy program from the PC button in the top bar if you want it lighter.'

export interface AskRecord {
  at: number
  sig: string
  cpu: number
  gpu: number
}

export interface AskPick {
  projectId: string
  mine: CensusJob[]
  record: AskRecord
}

export function chooseAsks(byProject: ReadonlyMap<string, CensusJob[]>, last: ReadonlyMap<string, AskRecord>, now: number): { asked: AskPick[]; skipped: { projectId: string; why: 'quiet' | 'cool-down' | 'nothing to pause' }[] } {
  const asked: AskPick[] = []
  const skipped: { projectId: string; why: 'quiet' | 'cool-down' | 'nothing to pause' }[] = []
  for (const [projectId, mine] of byProject) {
    const pausable = mine.filter((j) => j.id && !j.paused)
    if (!pausable.length) {
      skipped.push({ projectId, why: 'nothing to pause' })
      continue
    }
    const cpu = pausable.reduce((a, j) => a + j.cpuPercent, 0)
    const gpu = pausable.reduce((a, j) => a + (j.gpuPercent ?? 0), 0)
    if (cpu < MIN_SHARE && gpu < MIN_SHARE) {
      skipped.push({ projectId, why: 'quiet' })
      continue
    }
    const sig = pausable.map((j) => j.id).sort().join(',')
    const prev = last.get(projectId)
    if (prev && prev.sig === sig && now - prev.at < ASK_COOLDOWN_MS && cpu < prev.cpu + GROWTH && gpu < prev.gpu + GROWTH) {
      skipped.push({ projectId, why: 'cool-down' })
      continue
    }
    asked.push({ projectId, mine, record: { at: now, sig, cpu, gpu } })
  }
  return { asked, skipped }
}

export const PAUSE_ASK_LABEL ='[Evani.App: pause jobs to reduce load]'

const jobLine = (j: CensusJob): string => {
  const size = [`CPU ${j.cpuPercent}% of the PC`, `RAM ${memoryWords(j.memBytes) || '0 MB'}`, `GPU ${j.gpuPercent === null ? 'not measured' : `${j.gpuPercent}%`}`, `${j.processes} process${j.processes === 1 ? '' : 'es'}`].join(', ')
  const who = j.worker ? ` — worker “${j.worker.title}” (${j.worker.agentId}${j.worker.sure ? '' : ', likely'})` : ' — worker not known'
  const id = j.paused ? `${j.id} (already paused)` : j.id ? j.id : `can't be paused: ${j.why ?? 'not one of this project’s jobs'}`
  return `- ${id} — ${j.label}${who} — ${size}`
}

// The one message a project's orchestrator gets when the user chose to pause jobs.
export function censusMessage(f: {
  budget: number
  over: { resource: string; percent: number }[]
  used: { RAM: number | null; CPU: number | null; GPU: number | null }
  mine: CensusJob[]
  others: { cpuPercent: number; memBytes: number; projects: number }
}): string {
  const pcs = (['RAM', 'CPU', 'GPU'] as const).map((r) => `${r} ${f.used[r] === null ? 'not measured' : `${f.used[r]}%`}`).join(', ')
  const over = f.over.length ? f.over.map((o) => `${o.resource} ${o.percent}%`).join(', ') : 'it'
  const lines = f.mine.length ? f.mine.map(jobLine).join('\n') : '- (none found running just now)'
  const others = f.others.projects
    ? `\nOther projects' jobs use about CPU ${f.others.cpuPercent}% and RAM ${memoryWords(f.others.memBytes) || '0 MB'}; their orchestrators get their own list.`
    : ''
  return (
    `${PAUSE_ASK_LABEL} The computer is over its computer-use budget of ${f.budget}% (${over}; now ${pcs}), and the user chose ` +
    `"Yes please, pause to reduce load and restart later". You decide which of this project's jobs to pause and for how long.\n\n` +
    `This project's running jobs, heaviest first (id — program — worker — use):\n${lines}${others}\n\n` +
    `Call pause_jobs with the ids you pick, minutes (1-120) and a one-line reason. Pause the fewest, heaviest jobs that bring the PC back under ${f.budget}%, ` +
    `for the shortest time that makes sense, and never one the user is looking at or waiting on (an app in App Studio, a page open in the Browser tab, a job they are watching). ` +
    `Pausing frees CPU and GPU straight away; the RAM stays held. Paused jobs keep all their progress and carry on by themselves when the time is up; resume_jobs resumes one sooner. ` +
    `Don't stop, restart or message the workers whose processes you pause: a step waiting on a paused process just waits. ` +
    `Then ${PAUSE_TELL_USER}. If nothing here is worth pausing, say so in one line.`
  )
}

export const censusShown = (n: number): string =>
  `Asked to pause jobs to bring the computer's load down (${n} job${n === 1 ? '' : 's'} listed).`

// ---- The tools' descriptions (jobFreezeTool.ts) ----

import { PAUSE_TOOL_DESCRIPTION } from '../shared/bible/orchestration' // words: the Evani Bible
export { PAUSE_TOOL_DESCRIPTION }

export const RESUME_TOOL_DESCRIPTION =
  'Resume jobs you paused with pause_jobs before their time is up (they carry on exactly where they were). ' +
  'ids: their job ids as pause_jobs gave them, or all: true for every paused job of this project. Paused jobs also resume by themselves when their time is up.'

// ---- Freezing on Windows: one PowerShell run per batch ----

// Opens each process, checks its start time on that same handle, then suspends or resumes it.
// Prints "F|<pid>:<start>|ok" (or gone, other, denied, failed) for each.
export const FREEZE_CSHARP = String.raw`
using System;
using System.Runtime.InteropServices;
public static class EvaniFreeze {
  [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr OpenProcess(uint access, bool inherit, int pid);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr h);
  [DllImport("kernel32.dll")] static extern bool GetProcessTimes(IntPtr h, out long created, out long exited, out long kernel, out long user);
  [DllImport("kernel32.dll")] static extern bool GetExitCodeProcess(IntPtr h, out uint code);
  [DllImport("ntdll.dll")] static extern int NtSuspendProcess(IntPtr h);
  [DllImport("ntdll.dll")] static extern int NtResumeProcess(IntPtr h);
  public static string Act(int pid, long created, bool suspend) {
    IntPtr h = OpenProcess(0x1800, false, pid);
    if (h == IntPtr.Zero) return Marshal.GetLastWin32Error() == 5 ? "denied" : "gone";
    try {
      long c, e, k, u; uint code;
      if (!GetProcessTimes(h, out c, out e, out k, out u)) return "failed";
      if (c != created) return "other";
      if (GetExitCodeProcess(h, out code) && code != 259) return "gone";
      int s = suspend ? NtSuspendProcess(h) : NtResumeProcess(h);
      return s == 0 ? "ok" : "failed";
    } finally { CloseHandle(h); }
  }
}
`

export const MAX_BATCH = 400

export function freezeScript(action: 'suspend' | 'resume', procs: readonly ProcId[]): string {
  const list = procs
    .filter((p) => Number.isInteger(p.pid) && p.pid > 4 && /^\d{1,20}$/.test(p.created))
    .slice(0, MAX_BATCH)
    .map((p) => `'${p.pid}:${p.created}'`)
    .join(',')
  return (
    "$ErrorActionPreference='Stop';$ProgressPreference='SilentlyContinue'\n" +
    `Add-Type -TypeDefinition @'\n${FREEZE_CSHARP}\n'@\n` +
    `foreach($t in @(${list})){$p=$t.Split(':');'F|'+$t+'|'+[EvaniFreeze]::Act([int]$p[0],[long]$p[1],$${action === 'suspend' ? 'true' : 'false'})}\n`
  )
}

export type ActStatus = 'ok' | 'gone' | 'other' | 'denied' | 'failed'

export function parseFreezeOutput(text: string): Map<string, ActStatus> {
  const out = new Map<string, ActStatus>()
  for (const line of text.split(/\r?\n/)) {
    const m = /^F\|(\d+:\d+)\|(ok|gone|other|denied|failed)\s*$/.exec(line.trim())
    if (m) out.set(m[1], m[2] as ActStatus)
  }
  return out
}

// ---- The controller ----

export interface FreezeRecord {
  id: string
  projectId: string
  label: string
  worker?: string
  agentId?: string
  procs: ProcId[]
  pausedAt: number
  until: number
  reason: string
  state: 'pausing' | 'paused'
}

export interface FreezeFile {
  version: 1
  jobs: FreezeRecord[]
}

export interface FreezerDeps {
  load(): FreezeFile | null
  save(file: FreezeFile): void
  now(): number
  rows(): Promise<ProcRow[] | null> // a fresh process list, with start times
  context(): Omit<FreezeContext, 'paused'>
  // Suspend or resume these, each checked by its start time right before; by "<pid>:<start>".
  act(action: 'suspend' | 'resume', procs: ProcId[]): Promise<Map<string, ActStatus>>
  workerOf?(projectId: string, root: ProcRow, chain: ProcRow[]): { agentId: string; title: string } | null
  projectName?(projectId: string): string | undefined
  after(ms: number, fn: () => void): () => void
  emit(views: PausedJobView[]): void
  notice?(projectId: string, text: string): void
  // A thread paused as a whole (thread_pause or the owner's Pause; jobPause.ts), which resume_jobs never lifts: its refusal
  // names thread_resume instead of saying it isn't paused (2026-11-18: the tools sent the orchestrator round in a circle).
  threadPaused?(projectId: string | null, id: string): boolean
  log?(line: string): void
}

export interface PauseInput {
  ids: unknown
  minutes?: unknown
  reason?: unknown
}

export interface PauseResult {
  text: string
  paused: PausedJobView[]
  refused: { id: string; why: string }[]
}

const oneLine = (s: unknown, max = 160): string => String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, max)

export function createFreezer(d: FreezerDeps) {
  const records = new Map<string, FreezeRecord>()
  let timer: (() => void) | null = null
  let chain: Promise<unknown> = Promise.resolve()
  // One change at a time, so nothing is ever frozen twice.
  const serial = <T>(fn: () => Promise<T>): Promise<T> => {
    const next = chain.then(fn, fn)
    chain = next.catch(() => {})
    return next
  }

  const view = (r: FreezeRecord, state: PausedJobView['state'] = 'paused'): PausedJobView => {
    const name = d.projectName?.(r.projectId)
    return {
      id: r.id,
      projectId: r.projectId,
      ...(name ? { projectName: name } : {}),
      label: r.label,
      ...(r.worker ? { worker: r.worker } : {}),
      processes: r.procs.length,
      pausedAt: r.pausedAt,
      until: r.until,
      reason: r.reason,
      state
    }
  }
  const views = (): PausedJobView[] => [...records.values()].filter((r) => r.state === 'paused').map((r) => view(r))
  const persist = () => {
    try {
      d.save({ version: 1, jobs: [...records.values()] })
    } catch (e) {
      d.log?.(`couldn't save the paused processes: ${(e as Error).message}`)
    }
  }
  const frozenIds = (): Set<string> => new Set([...records.values()].flatMap((r) => r.procs.map(idOf)))

  function schedule(): void {
    timer?.()
    timer = null
    const next = Math.min(...[...records.values()].filter((r) => r.state === 'paused').map((r) => r.until))
    if (!Number.isFinite(next)) return
    timer = d.after(Math.max(0, next - d.now()), () => {
      timer = null
      void resumeDue()
    })
  }

  async function thaw(list: FreezeRecord[]): Promise<void> {
    if (!list.length) return
    // What it started first, then the job itself.
    const procs = list.flatMap((r) => [...r.procs].reverse())
    const result = await d.act('resume', procs).catch((e) => {
      d.log?.(`resuming failed: ${(e as Error).message}`)
      return null
    })
    if (!result) throw new Error('Evani.App couldn’t resume them just now; it tries again shortly.')
  }

  async function resumeDue(): Promise<void> {
    await serial(async () => {
      const due = [...records.values()].filter((r) => r.state === 'paused' && r.until <= d.now())
      try {
        await thaw(due)
      } catch {
        // Try again in a minute: a frozen process is never left behind.
        timer?.()
        timer = d.after(60_000, () => void resumeDue())
        return
      }
      for (const r of due) {
        records.delete(r.id)
        d.notice?.(r.projectId, `Resumed ${r.label}: its pause was up. It carries on where it was.`)
      }
      persist()
      d.emit(views())
      schedule()
    })
  }

  return {
    // At start: anything still saved was frozen when Evani.App last stopped (or crashed): resume it all.
    start(): Promise<number> {
      return serial(async () => {
        const saved = (d.load()?.jobs ?? []).filter((r) => r && Array.isArray(r.procs) && r.projectId)
        if (!saved.length) return 0
        try {
          await thaw(saved)
        } catch {
          // Kept saved: the next start (or quit) tries again.
          for (const r of saved) records.set(r.id, { ...r, state: 'paused', until: d.now() })
          schedule()
          return 0
        }
        d.save({ version: 1, jobs: [] })
        d.log?.(`resumed ${saved.length} job(s) left paused from before`)
        return saved.length
      })
    },

    pause(projectId: string, input: PauseInput): Promise<PauseResult> {
      return serial(async () => {
        const ids = Array.isArray(input.ids) ? input.ids : typeof input.ids === 'string' ? [input.ids] : []
        const minutes = clampPauseMinutes(input.minutes)
        const reason = oneLine(input.reason) || 'To bring the computer’s load down'
        if (!ids.length) return { text: 'Give the ids of the jobs to pause (from the census, like 1234:133712345678901234).', paused: [], refused: [] }
        const rows = await d.rows()
        if (!rows) return { text: 'Evani.App couldn’t read the process list just now, so nothing was paused. Try again in a moment.', paused: [], refused: [] }
        const sel = selectTargets(ids, rows, projectId, { ...d.context(), paused: frozenIds() })
        const now = d.now()
        const fresh: FreezeRecord[] = sel.targets.map((t) => {
          const w = d.workerOf?.(projectId, t.root, t.chain)
          return { id: t.id, projectId, label: t.label, ...(w ? { worker: w.title, agentId: w.agentId } : {}), procs: t.procs, pausedAt: now, until: now + minutes * 60_000, reason, state: 'pausing' }
        })
        // Saved before anything is frozen: a crash from here on still resumes them at the next start.
        for (const r of fresh) records.set(r.id, r)
        persist()
        let result: Map<string, ActStatus> | null = null
        if (fresh.length) {
          result = await d.act('suspend', fresh.flatMap((r) => r.procs)).catch((e) => {
            d.log?.(`pausing failed: ${(e as Error).message}`)
            return null
          })
        }
        const paused: PausedJobView[] = []
        for (const r of fresh) {
          const ok = r.procs.filter((p) => result?.get(idOf(p)) === 'ok')
          if (!result || result.get(r.id) !== 'ok' || !ok.length) {
            // The job itself wasn't frozen: let go of anything of it that was.
            if (ok.length) await d.act('resume', [...ok].reverse()).catch(() => null)
            records.delete(r.id)
            const status = result?.get(r.id)
            sel.refused.push({ id: r.id, why: status === 'gone' || status === 'other' ? 'it ended just now' : status === 'denied' ? 'Windows didn’t allow it' : 'it couldn’t be paused' })
            continue
          }
          r.procs = ok
          r.state = 'paused'
          paused.push(view(r))
        }
        persist()
        d.emit(views())
        schedule()
        const lines: string[] = []
        if (paused.length)
          lines.push(
            `Paused ${paused.length} job${paused.length === 1 ? '' : 's'} for ${minutes} minute${minutes === 1 ? '' : 's'}: ` +
              paused.map((p) => `${p.label} (${p.id}, ${p.processes} process${p.processes === 1 ? '' : 'es'})`).join('; ') +
              '. They keep their progress and carry on by themselves when the time is up; resume_jobs resumes one sooner. The user sees them in the PC button’s list with Resume now.'
          )
        else lines.push('Nothing was paused.')
        if (sel.refused.length) lines.push(`Not paused: ${sel.refused.map((r) => `${r.id}: ${r.why}`).join('; ')}.`)
        for (const p of paused) d.notice?.(projectId, `Paused ${p.label} for ${minutes} min to bring the computer's load down: ${reason}`)
        return { text: lines.join('\n'), paused, refused: sel.refused }
      })
    },

    // ids: these (by their root id), or every paused job of the project ('all'); projectId null: any project's (the user's Resume now).
    resume(projectId: string | null, ids: readonly string[] | 'all', by: 'orchestrator' | 'user'): Promise<{ text: string; resumed: number }> {
      return serial(async () => {
        const want = [...records.values()].filter((r) => r.state === 'paused' && (projectId === null || r.projectId === projectId) && (ids === 'all' || ids.includes(r.id)))
        if (!want.length) {
          const threads = ids === 'all' ? [] : ids.filter((id) => d.threadPaused?.(projectId, id))
          if (threads.length) return { text: `${threads.join(', ')} ${threads.length === 1 ? 'is a thread' : 'are threads'} paused with thread_pause or the owner's Pause, not by pause_jobs, so resume_jobs doesn't carry ${threads.length === 1 ? 'it' : 'them'} on: thread_resume does, from where ${threads.length === 1 ? 'it was' : 'they were'} (one the owner paused needs his own words: owner_words).`, resumed: 0 }
          return { text: ids === 'all' ? 'Nothing of this project’s is paused.' : 'Those jobs aren’t paused (their time may be up already).', resumed: 0 }
        }
        await thaw(want)
        for (const r of want) {
          records.delete(r.id)
          if (by === 'user') d.notice?.(r.projectId, `Resumed ${r.label}: you pressed Resume now. It carries on where it was.`)
        }
        persist()
        d.emit(views())
        schedule()
        return { text: `Resumed ${want.map((r) => r.label).join(', ')}. ${want.length === 1 ? 'It carries' : 'They carry'} on where ${want.length === 1 ? 'it was' : 'they were'}.`, resumed: want.length }
      })
    },

    views,
    frozenIds,
    // Quitting: everything frozen, to resume before Evani.App goes (jobFreeze.ts does it there and then).
    allProcs: (): ProcId[] => [...records.values()].flatMap((r) => [...r.procs].reverse()),
    // After the quit-time resume worked.
    clear(): void {
      timer?.()
      timer = null
      records.clear()
      persist()
    },
    stop(): void {
      timer?.()
      timer = null
    }
  }
}

export type Freezer = ReturnType<typeof createFreezer>
