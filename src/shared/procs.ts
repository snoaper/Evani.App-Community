// The process manager's picture, as the window gets it (src/main/procManager.ts):
// the heavy things each project left running (emulators, VMs, dev servers,
// build daemons, video encoders, Docker, test browsers, big scripts), anything
// left from before a restart, and heavy programs running outside Evani.App's own
// tracking: tied to a project when Evani.App can tell whose they are, otherwise
// shown under "Other heavy programs on this PC" (view only).

import type { PausedJobView } from './jobFreeze'

export type ProcKind = 'emulator' | 'vm' | 'server' | 'build' | 'media' | 'container' | 'tool' | 'browser'

export interface ProcItem {
  id: string // "<pid>:<start time>": the same process, never a reused id
  pid: number
  name: string // the program, e.g. "qemu-system-x86_64.exe"
  label: string // plain words, e.g. "Android emulator (Pixel_7)"
  kind: ProcKind
  detail: string // its command line, shortened
  startedAt: number // ms since 1970
  helpers: number // processes it started (closed with it)
  ports: number[]
  fromBefore?: boolean // left running from before Evani.App restarted
  closing?: boolean
  memory?: number // bytes (private memory, as Task Manager shows it), it and what it started
  cpu?: number // % of the whole PC, it and what it started
  disk?: number // bytes a second
  outside?: boolean // found running outside Evani.App's own tracking of the project's sessions
  viewOnly?: boolean // not tied to a project: shown, never closed from Evani.App
  why?: string // plain words: how Evani.App knows whose it is (or why it isn't anyone's)
  command?: string // its whole command line (the row's tooltip)
  job?: ProcJob // the thread (or the orchestrator) that started it, when Evani.App can tell
  startedOutside?: boolean // tied to the project only by its folder or command line: nothing shows an Evani.App session started it
}

// The job behind a row (src/main/procAttrCore.ts): its thread in Threads, or the orchestrator.
export interface ProcJob {
  agentId: string // 'orchestrator', or the worker whose thread opens from the row
  key: string // its thread (a job handed to a fresh worker keeps one key): rows group by it
  title: string // e.g. "Train EVANI AI wake word across accents", or "Orchestrator"
  sure: boolean // false: "Likely" (its command matches a step the job ran, nothing proves it)
  running: boolean // the job is still working: closing its process may break it
}

// A project's rows in order, with several rows from one job together under that job (at its first row's place).
export function jobSections(items: ProcItem[]): { job?: ProcJob; items: ProcItem[] }[] {
  const count = new Map<string, number>()
  for (const i of items) if (i.job) count.set(i.job.key, (count.get(i.job.key) ?? 0) + 1)
  const out: { job?: ProcJob; items: ProcItem[] }[] = []
  const byJob = new Map<string, { job: ProcJob; items: ProcItem[] }>()
  for (const i of items) {
    if (!i.job || (count.get(i.job.key) ?? 0) < 2) {
      out.push({ items: [i] })
      continue
    }
    const sec = byJob.get(i.job.key)
    if (sec) sec.items.push(i)
    else {
      const fresh = { job: i.job, items: [i] }
      byJob.set(i.job.key, fresh)
      out.push(fresh)
    }
  }
  // Sure on any row: the heading is sure; running if any row's job still works.
  for (const sec of byJob.values()) sec.job = { ...sec.job, sure: sec.items.some((i) => i.job?.sure), running: sec.items.some((i) => i.job?.running) }
  return out
}

// "Python script — synth.py" for "Python script (synth.py)": the script's name, not a cut-off path.
export function rowTitle(label: string): string {
  const m = /^(.+\b(?:script|tool|program)) \(([^()]+)\)$/.exec(label)
  return m ? `${m[1]} — ${m[2]}` : label
}

export interface ProcProject {
  projectId: string
  name?: string // the project's name (filled in by procManager.ts)
  items: ProcItem[]
}

export interface ProcView {
  projects: ProcProject[]
  total: number
  available: boolean // false: the process helper isn't running (it can't close anything)
  others?: ProcItem[] // heavy programs Evani.App can't tie to a project (view only, not in total)
  paused?: PausedJobView[] // jobs frozen to bring the load down (src/main/jobFreeze.ts), with Resume now
  sessions?: ProcSession[] // the provider sessions Evani.App owns (src/main/procOwner.ts), with Stop
  ended?: ProcSession[] // sessions that have ended (newest first, a week at most), for their Log
  safety?: ProcSafety
}

// Whether every session runs in Evani.App's own jobs (evani-owner), or why not.
export interface ProcSafety {
  full: boolean
  note?: string // plain words, e.g. "Process safety is limited: the helper is missing, so …"
}

// One provider CLI session (rust-shell/DECISIONS.md E3): Claude Code or Codex, as it really runs.
export interface ProcSession {
  id: string
  name: string // e.g. "Evani.App · orchestrator"
  provider: 'claude' | 'codex'
  account: string // the signed-in account, as Settings shows it
  projectId?: string
  kind: string // orchestrator, chat, assistant, studio, prompt, login
  bypass: boolean // the project's Bypass permissions choice, when it started
  pid?: number // the CLI's own process
  parent: string // "Evani.App (its session job)"
  state: 'starting' | 'running' | 'paused' | 'stopping' | 'stopped' | 'exited'
  startedAt: number // ms since 1970
  lastOutputAt: number
  waiting: boolean // waiting for you (an answer, a permission, your next message)
  possiblyStuck: boolean // no output for a long time, not waiting for you, a program of its own still running; never stopped by itself
  processes: number // it and everything it started, now
  children: number // programs of its own (not its MCP servers)
  memory: number // bytes
  cpu: number // % of the whole PC
  kept: boolean // ended; a dev server of a page you have open is kept running
  endedAt?: number // an ended session (ProcView.ended): when Evani.App saw it end
}

// "Claude Code · you@example.com · Evani.App · orchestrator": who runs it, on which account, for what.
export function sessionTitle(s: Pick<ProcSession, 'provider' | 'account' | 'name'>): string {
  return [s.provider === 'codex' ? 'Codex' : 'Claude Code', s.account, s.name].filter(Boolean).join(' · ')
}

export interface ProcCloseResult {
  ok: boolean
  error?: string
}

export const EMPTY_PROC_VIEW: ProcView = { projects: [], total: 0, available: false }

// "620 MB", "1.4 GB", "12 GB" (empty when unknown).
export function memoryWords(bytes: number | undefined): string {
  if (!bytes || bytes < 0) return ''
  const mb = bytes / (1024 * 1024)
  if (mb >= 1024) return `${(mb / 1024).toFixed(mb >= 10 * 1024 ? 0 : 1)} GB`
  return `${Math.max(1, Math.round(mb))} MB`
}
