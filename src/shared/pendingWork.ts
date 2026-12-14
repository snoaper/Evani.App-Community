// Finished work that isn't in the Evani.App that's installed yet: ONE list, read by both
// the chat's "N changes are still waiting for Restart & update" line (restartFold.ts) and
// the Restart & update card's "What's in this update" box (updateSummary.ts).
//
// It is built from the workers' own records (the project's activity), not from ready cards or
// from git, so nothing depends on how a task was finished:
//   - A thread of several workers (handed over for a long memory, a pause, a switch of worker,
//     a follow-up in fresh hands) is ONE item, named by the thread's first task.
//   - A sub-agent's task is an item of its own (it has its own record).
//   - "Finished" means the thread's last worker ended on its own and the work was not handed
//     on to someone who is still going; stopped or failed runs aren't finished work.
//   - "Not in the installed build" means it ended after the running build was made. A failed
//     or rolled-back update never changes the running build, so it never counts as built in.
//   - Only work that changed something in the app (not checks, notes or tests) is listed.
//
// Pure: no Electron, no files (tests/pendingWork.test.mjs).

import { groupThreads, type ChainRun } from './threadChain'
import { whereOfFile } from './readyState'

// What a run needs (AgentRun has all of it).
export interface WorkRun extends ChainRun {
  files?: string[] // files it wrote or edited (full paths)
  end?: { kind: 'stopped' | 'failed'; restored?: boolean }
  finishedElsewhere?: unknown // handed over, and the job was finished some other way
}

export interface PendingWorkItem {
  key: string // projectId:rootId:endedAt: stays the same until the thread finishes again
  projectId: string
  rootId: string // the thread's first worker
  agentId: string // the thread's latest worker (what opens in Threads)
  title: string // the thread's original task title
  endedAt: number // when the thread last finished (ms)
  files: string[] // the app files it changed, relative to the app's folder
  cardIds: string[] // ready cards set to wait for Restart & update that belong to it
}

export interface PendingWorkContext {
  projectId: string
  root: string // the folder Evani.App is built from, to make the files relative
  updatePending?: boolean | null // Restart & update has something to install (false: nothing)
  runningBuiltAt?: number // when the running Evani.App was built (ms; unset: not known)
  now?: number
  dismissed?: ReadonlySet<string> // item keys you dismissed
  waitingCards?: readonly { id: string; agentId: string }[] // ready cards waiting for Restart & update
}

export interface PendingWorkReport {
  items: PendingWorkItem[] // newest first, dismissed ones left out
  claimed: Set<string> // every file (relative, lower case) that a finished-but-not-built or unfinished worker touched
}

// With no build time to go by, only recent work is listed (and not too much of it).
export const UNKNOWN_BUILD_WINDOW_MS = 3 * 24 * 3600_000
export const MAX_ITEMS = 40

const norm = (p: string) => p.replace(/\\/g, '/').replace(/^\.\//, '')

// A full path made relative to the app's folder; '' when it isn't inside it.
export function relativeTo(root: string, file: string): string {
  const base = norm(root).replace(/\/+$/, '').toLowerCase()
  const f = norm(file)
  const lower = f.toLowerCase()
  if (!base) return f
  if (lower === base) return ''
  return lower.startsWith(base + '/') ? f.slice(base.length + 1) : ''
}

// Did the thread end on its own, with nothing left to carry on?
function finished(head: WorkRun): boolean {
  if (!head.endedAt || head.paused) return false
  if (head.handedOver && !head.finishedElsewhere) return false
  if (head.end && !(head.end.kind === 'stopped' && head.end.restored)) return false
  return true
}

// Is the work in the running build? Nothing to install, or the build was made after it ended.
export function inRunningBuild(endedAt: number, ctx: Pick<PendingWorkContext, 'updatePending' | 'runningBuiltAt' | 'now'>): boolean {
  if (ctx.updatePending === false) return true
  if (ctx.runningBuiltAt) return endedAt <= ctx.runningBuiltAt
  return endedAt < (ctx.now ?? Date.now()) - UNKNOWN_BUILD_WINDOW_MS
}

export function pendingWork(runs: readonly WorkRun[], ctx: PendingWorkContext): PendingWorkReport {
  const items: PendingWorkItem[] = []
  const claimed = new Set<string>()
  const rel = (files: readonly string[]) => [...new Set(files.map((f) => relativeTo(ctx.root, f)).filter(Boolean))]
  for (const group of groupThreads(runs)) {
    const all = rel(group.segments.flatMap((s) => s.files ?? []))
    const head = group.head
    if (!finished(head)) {
      // Still being made, or stopped: its files aren't "other changes" either (the update card warns about it).
      for (const f of all) claimed.add(f.toLowerCase())
      continue
    }
    const endedAt = Math.max(...group.segments.map((s) => s.endedAt ?? 0))
    if (inRunningBuild(endedAt, ctx)) continue
    for (const f of all) claimed.add(f.toLowerCase())
    // Checks, notes and tests change nothing a person uses.
    const app = all.filter((f) => whereOfFile(f) === 'app')
    if (!app.length) continue
    const key = `${ctx.projectId}:${group.id}:${endedAt}`
    if (ctx.dismissed?.has(key)) continue
    const ids = new Set(group.segments.map((s) => s.id))
    items.push({
      key,
      projectId: ctx.projectId,
      rootId: group.id,
      agentId: head.id,
      title: group.segments[0].task.replace(/\s+/g, ' ').trim() || head.task,
      endedAt,
      files: app,
      cardIds: (ctx.waitingCards ?? []).filter((c) => ids.has(c.agentId)).map((c) => c.id)
    })
  }
  items.sort((a, b) => b.endedAt - a.endedAt)
  return { items: items.slice(0, MAX_ITEMS), claimed }
}

// The titles, once each (two threads can share a task name).
export const pendingTitles = (items: readonly Pick<PendingWorkItem, 'title'>[]): string[] => [...new Set(items.map((i) => i.title))]
