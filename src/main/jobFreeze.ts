// Pausing jobs to bring the load down, wired to the PC, the chats and the PC button's
// list (decisions: jobFreezeCore.ts). Started by the computer-use guard (resourceGuard.ts).
//
//   - The card's "Yes please, pause to reduce load and restart later": handOffLoad() reads
//     the process list once, and sends each project causing the load one message with its
//     census. Its orchestrator then calls pause_jobs (jobFreezeTool.ts).
//   - Freezing: Windows, evani-owner's `freeze` (procOwner.ts) when it runs, else one
//     PowerShell run per batch (NtSuspendProcess / NtResumeProcess, each process's
//     start time checked on its own handle first); macOS and Linux,
//     SIGSTOP / SIGCONT after checking ps's start time.
//   - Saved in paused-processes.json in Evani.App's data folder before anything is frozen.
//     Everything is resumed when its time is up, when Evani.App quits, and at the next start
//     (after a crash), so nothing is ever left frozen.
//   - freeze:resume   Resume now, from the PC button's list.

import { app, ipcMain } from 'electron'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import type { PausedJobView } from '../shared/jobFreeze'
import * as chat from './chat'
import { fromOwnWindow, NOT_OWN_WINDOW, registeredChannels } from './health'
import {
  MAX_BATCH,
  buildCensus,
  censusMessage,
  chooseAsks,
  OUTSIDE_LOAD_NOTE,
  type AskRecord,
  censusShown,
  createFreezer,
  createdToMs,
  freezeScript,
  idOf,
  parseFreezeOutput,
  type ActStatus,
  type CensusJob,
  type FreezeContext,
  type FreezeFile,
  type ProcId
} from './jobFreezeCore'
import { setFreezeDesk } from './jobFreezeTool'
import { jobOfProcess, procViewChanged, projectOfSession, setPausedJobs } from './procManager'
import { ownerFreeze } from './procOwner'
import { isSession, parsePsStarts, type ProcRow } from './resourceCensusCore'
import { gpuShareOf, usedPercents, type MachineSample, type Resource } from './resourceCheckCore'
import { powershellExe, readRows, run } from './resourceRows'
import { findProject, getState } from './store'
import { appExe } from './appExe'

const log = (line: string) => console.log(`[pause jobs] ${line}`)
const file = () => path.join(app.getPath('userData'), 'paused-processes.json')

function load(): FreezeFile | null {
  try {
    const saved = JSON.parse(fs.readFileSync(file(), 'utf8')) as FreezeFile
    return saved?.version === 1 && Array.isArray(saved.jobs) ? saved : null
  } catch {
    return null
  }
}

function save(data: FreezeFile): void {
  if (!data.jobs.length) {
    fs.rmSync(file(), { force: true })
    return
  }
  fs.mkdirSync(path.dirname(file()), { recursive: true })
  fs.writeFileSync(`${file()}.tmp`, JSON.stringify(data, null, 2))
  fs.renameSync(`${file()}.tmp`, file())
}

// ---- Freezing and thawing ----

const encoded = (script: string): string => Buffer.from(script, 'utf16le').toString('base64')
const psArgs = (script: string): string[] => ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded(script)]

async function actWindows(action: 'suspend' | 'resume', procs: ProcId[]): Promise<Map<string, ActStatus>> {
  // evani-owner does it straight away (each start time checked on its own handle,
  // as the PowerShell run does); without it, or with no answer, PowerShell.
  const owned = await ownerFreeze(action, procs).catch(() => null)
  if (owned) return owned as Map<string, ActStatus>
  const out = new Map<string, ActStatus>()
  for (let i = 0; i < procs.length; i += MAX_BATCH) {
    const text = await run(powershellExe(), psArgs(freezeScript(action, procs.slice(i, i + MAX_BATCH))), 30_000)
    if (text === null) throw new Error('the freeze helper did not run')
    for (const [k, v] of parseFreezeOutput(text)) out.set(k, v)
  }
  return out
}

async function actPosix(action: 'suspend' | 'resume', procs: ProcId[]): Promise<Map<string, ActStatus>> {
  const out = new Map<string, ActStatus>()
  if (!procs.length) return out
  const text = await run('ps', ['-o', 'pid=,lstart=', '-p', [...new Set(procs.map((p) => p.pid))].join(',')], 10_000)
  const starts = text ? parsePsStarts(text) : new Map<number, string>()
  for (const p of procs) {
    const at = starts.get(p.pid)
    // Freezing needs the same start time; continuing is harmless, so it goes ahead when ps can't say.
    if (action === 'suspend' && at === undefined) out.set(idOf(p), 'gone')
    else if (at !== undefined && at !== p.created) out.set(idOf(p), 'other')
    else {
      try {
        process.kill(p.pid, action === 'suspend' ? 'SIGSTOP' : 'SIGCONT')
        out.set(idOf(p), 'ok')
      } catch (e) {
        out.set(idOf(p), (e as NodeJS.ErrnoException).code === 'ESRCH' ? 'gone' : 'failed')
      }
    }
  }
  return out
}

const act = (action: 'suspend' | 'resume', procs: ProcId[]) => (process.platform === 'win32' ? actWindows(action, procs) : actPosix(action, procs))

// Test copies only (headless, VIBEDECK_PROCOWN_TEST=1): rust-shell/scripts/procown-shell-check.mjs
// pauses and resumes a stand-in session's processes as the pause tool does,
// through the process owner (`owner`, null when it isn't on) or the whole path
// (`act`: the owner, else PowerShell). Answers { "<pid>:<created>": status }.
if (process.env.VIBEDECK_HEADLESS === '1' && process.env.VIBEDECK_PROCOWN_TEST === '1') {
  ;(globalThis as any).__vibedeckFreezeTest = {
    owner: async (action: 'suspend' | 'resume', procs: ProcId[]) => {
      const m = await ownerFreeze(action, procs)
      return m ? Object.fromEntries(m) : null
    },
    act: async (action: 'suspend' | 'resume', procs: ProcId[]) => Object.fromEntries(await act(action, procs))
  }
}

// Quitting: resume everything there and then (the quit waits for it). Kept on
// PowerShell: it must finish before Evani.App's process ends, and the owner may
// already be stopping its sessions.
function resumeNowSync(procs: ProcId[]): void {
  if (process.platform === 'win32') {
    for (let i = 0; i < procs.length; i += MAX_BATCH) execFileSync(powershellExe(), psArgs(freezeScript('resume', procs.slice(i, i + MAX_BATCH))), { windowsHide: true, timeout: 20_000 })
    return
  }
  for (const p of procs) {
    try {
      process.kill(p.pid, 'SIGCONT')
    } catch {
      // Gone already.
    }
  }
}

// ---- Whose is what ----

const context = (): Omit<FreezeContext, 'paused'> => ({
  appPid: process.pid,
  appName: path.basename(appExe()),
  selfPids: [process.pid],
  projectOfSession,
  projectPaths: Object.fromEntries(getState().projects.map((p) => [p.id, p.path]))
})

function workerOf(projectId: string, root: ProcRow, chain: ProcRow[]): { agentId: string; title: string; sure: boolean } | null {
  const at = chain.findIndex((c) => isSession(c.name))
  const above = (at < 0 ? chain : chain.slice(0, at)).map((c) => c.cmd)
  const j = jobOfProcess(projectId, root.cmd, above, createdToMs(root.created))
  return j ? { agentId: j.agentId, title: j.title, sure: j.sure } : null
}

const projectName = (id: string): string | undefined => getState().projects.find((p) => p.id === id)?.name

const freezer = createFreezer({
  load,
  save,
  now: Date.now,
  rows: readRows,
  context,
  act,
  workerOf,
  projectName,
  after: (ms, fn) => {
    const t = setTimeout(fn, Math.min(ms, 2 ** 31 - 1))
    t.unref?.()
    return () => clearTimeout(t)
  },
  emit: () => procViewChanged(),
  threadPaused: (projectId, id) => threadPausedNow(projectId, id),
  notice: (projectId, text) => {
    try {
      chat.postNotice(projectId, text, 'info')
    } catch {
      // The project's chat isn't there: the PC button's list still shows it.
    }
  },
  log
})

let threadPausedNow: (projectId: string | null, id: string) => boolean = () => false

export const pausedJobViews = (): PausedJobView[] => freezer.views()

// ---- The card's "Yes please": each project causing the load gets its census ----

export interface HandOff {
  machine: MachineSample
  budget: number
  over: { resource: Resource; percent: number }[]
}

const lastAsked = new Map<string, AskRecord>()

export async function handOffLoad(f: HandOff): Promise<{ ok: boolean; projects: number; error?: string }> {
  const rows = await readRows()
  if (!rows) return { ok: false, projects: 0, error: 'Evani.App couldn’t read the list of running programs just now.' }
  const known = new Set(getState().projects.map((p) => p.id))
  const jobs = buildCensus(rows, {
    ...context(),
    paused: freezer.frozenIds(),
    cores: f.machine.cpu.cores,
    gpuOf: (pids) => gpuShareOf(f.machine.gpu, pids),
    workerOf
  })
  const byProject = new Map<string, CensusJob[]>()
  for (const j of jobs) if (j.projectId && known.has(j.projectId)) byProject.set(j.projectId, [...(byProject.get(j.projectId) ?? []), j])
  // Only projects whose pausable jobs use a meaningful share, and weren't just asked about the same list.
  const { asked: picks, skipped } = chooseAsks(byProject, lastAsked, Date.now())
  for (const s of skipped) log(`not asking ${s.projectId} to pause jobs: ${s.why}`)
  if (!picks.length) {
    if (skipped.some((s) => s.why === 'cool-down')) return { ok: true, projects: 0 } // already asked; waiting on them
    log('load is not explained by any project’s jobs: no orchestrator asked')
    return { ok: false, projects: 0, error: OUTSIDE_LOAD_NOTE }
  }
  const asked = picks.map((p) => [p.projectId, p.mine] as const)
  for (const p of picks) lastAsked.set(p.projectId, p.record)
  const used = usedPercents(f.machine)
  for (const [projectId, mine] of asked) {
    const rest = jobs.filter((j) => j.projectId !== projectId)
    const text = censusMessage({
      budget: f.budget,
      over: f.over,
      used,
      mine,
      others: { cpuPercent: rest.reduce((a, j) => a + j.cpuPercent, 0), memBytes: rest.reduce((a, j) => a + j.memBytes, 0), projects: new Set(rest.map((j) => j.projectId ?? '?')).size }
    })
    try {
      const project = findProject(projectId)
      if (!chat.chatStatus(projectId).connected) await chat.openChat(project)
      chat.sendMessage(project, text, [], { auto: true, shown: censusShown(mine.length) })
    } catch (e) {
      log(`couldn't ask ${projectId}: ${(e as Error).message}`)
    }
  }
  return { ok: true, projects: asked.length }
}

// ---- Evani.Live Stream: Evani.App's own heavy job paused while a broadcast is live ----
// The same freezing as above, for a process Evani.App started itself (a video clip made on this PC)
// and everything it started, never anyone else's. Saved in live-paused.json before anything is
// frozen; resumed when the stream ends, when Evani.App quits, and at the next start after a crash.

const liveFile = () => path.join(app.getPath('userData'), 'live-paused.json')

function liveLoad(): ProcId[] {
  try {
    const saved = JSON.parse(fs.readFileSync(liveFile(), 'utf8'))
    return Array.isArray(saved) ? saved.filter((p) => Number.isInteger(p?.pid) && p.pid > 0 && typeof p?.created === 'string').map((p) => ({ pid: p.pid, created: p.created })) : []
  } catch {
    return []
  }
}

function liveSave(procs: ProcId[]): void {
  const seen = new Set<string>()
  const list = procs.filter((p) => !seen.has(idOf(p)) && seen.add(idOf(p)))
  if (!list.length) {
    fs.rmSync(liveFile(), { force: true })
    return
  }
  fs.mkdirSync(path.dirname(liveFile()), { recursive: true })
  fs.writeFileSync(`${liveFile()}.tmp`, JSON.stringify(list))
  fs.renameSync(`${liveFile()}.tmp`, liveFile())
}

// Pauses each root and everything under it. Answers what was paused (to resume it later).
export async function pauseOwnTree(rootPids: number[], treeOf: (rows: ProcRow[], roots: number[]) => number[]): Promise<ProcId[]> {
  if (!rootPids.length) return []
  const rows = await readRows()
  if (!rows) return []
  const pids = new Set(treeOf(rows, rootPids))
  const procs = rows.filter((r) => pids.has(r.pid) && r.pid !== process.pid && r.created).map((r) => ({ pid: r.pid, created: String(r.created) }))
  if (!procs.length) return []
  liveSave([...liveLoad(), ...procs]) // saved before anything is frozen
  let status: Map<string, ActStatus>
  try {
    status = await act('suspend', procs)
  } catch (e) {
    log(`live stream: couldn't pause ${procs.length} process(es): ${(e as Error).message}`)
    status = new Map()
  }
  const paused = procs.filter((p) => status.get(idOf(p)) === 'ok')
  liveSave([...liveLoad().filter((p) => !procs.some((q) => idOf(q) === idOf(p))), ...paused])
  return paused
}

// Resumes what pauseOwnTree paused (or everything still listed). Answers how many.
export async function resumeOwn(procs?: ProcId[]): Promise<number> {
  const list = procs ?? liveLoad()
  if (!list.length) return 0
  try {
    await act('resume', list)
  } catch (e) {
    log(`live stream: couldn't resume ${list.length} process(es) (the next start does): ${(e as Error).message}`)
    return 0
  }
  const gone = new Set(list.map(idOf))
  liveSave(liveLoad().filter((p) => !gone.has(idOf(p))))
  return list.length
}

// ---- Start, quit, the tools and Resume now ----

let started = false

export function setupJobFreeze(): void {
  if (started) return
  started = true
  setPausedJobs(() => freezer.views())
  // Anything left frozen when Evani.App last stopped (or crashed) carries on now.
  void freezer.start().then((n) => {
    if (n) procViewChanged()
  })
  // A clip paused for a live stream when Evani.App last stopped (or crashed) carries on now.
  void resumeOwn()
  app.on('will-quit', () => {
    const live = liveLoad()
    if (live.length) {
      try {
        resumeNowSync(live)
        liveSave([])
      } catch (e) {
        log(`couldn't resume the live stream's paused clip at quit (the next start does): ${(e as Error).message}`)
      }
    }
    const procs = freezer.allProcs()
    if (!procs.length) return
    try {
      resumeNowSync(procs)
      freezer.clear()
    } catch (e) {
      log(`couldn't resume at quit (the next start does): ${(e as Error).message}`)
    }
  })
  setFreezeDesk({
    pause: async (projectId, args) => {
      const r = await freezer.pause(projectId, args)
      return { text: r.text, isError: !r.paused.length }
    },
    resume: async (projectId, ids) => {
      // Threads paused as a whole (jobPause.ts), read here (a lazy import: jobPause.ts loads the activity log) for its refusal.
      try {
        const paused = (await import('./jobPause')).jobPauses()
        threadPausedNow = (p, id) => paused.some((v) => v.agentId === id && (p === null || v.projectId === p))
      } catch {
        threadPausedNow = () => false
      }
      const r = await freezer.resume(projectId, ids, 'orchestrator')
      return { text: r.text, isError: false }
    }
  })
  ipcMain.handle('freeze:resume', async (event, id: unknown) => {
    if (!fromOwnWindow(event.sender)) throw new Error(NOT_OWN_WINDOW)
    const r = await freezer.resume(null, [String(id)], 'user')
    return { ok: r.resumed > 0, ...(r.resumed ? {} : { error: r.text }) }
  })
  registeredChannels.add('freeze:resume')
}
