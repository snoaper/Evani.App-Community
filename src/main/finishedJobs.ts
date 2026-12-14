// Any finished job's 3D result in the orchestrator chat (src/shared/finishedModels.ts FinishedJobResult): the adapters that
// hand each kind of job's end to the one hook, finishedModelsCore.ts reportFinishedJob (through reportJobResult below).
//
//   worker      a helper, worker or session Evani.App ran (activity.ts): its SubagentStop, or its end through endRuns with
//               its own report (onRunEnded, how null). Looked at a few seconds later (its last files written, a tab's mark
//               on its run in place), and only when it is the head of its thread and finished (finishedJobsCore jobStateOf).
//   tab-helper  a helper a custom tab started, once its tab settled it (customTabs.ts syncHelper calls tabHelperSettled);
//               Evani.commons's own helpers never: their column's end is the card (takeBoard).
//   generator   a local generator's job that is done with a model file as its output (localGenerators.ts calls
//               generatorJobsChanged on each change; today's generators make video, so this waits for a 3D one).
//
// How a future job type plugs in: at its terminal state, call reportJobResult({ projectId, jobId, kind, state: 'finished',
// title, models: [the model files it wrote] }) (or crates: [a code-built Evani.dev item's folder]); add its kind to
// FinishedJobKind. The hook does the rest: only a finished state counts, each result once, cards close together stack, the
// chat's viewer shows it. Never in a side-by-side copy of Evani.App; a listener's problem never reaches the job.

import { getActivity, onHookEvent, onRunEnded } from './activity'
import { getState } from './store'
import { isSideBySide } from './sideBySide'
import { finishedModels } from './finishedModels'
import type { JobResult } from './finishedModelsCore'
import { jobModels, jobStateOf, type JobRun } from './finishedJobsCore'
import { threadOf } from '../shared/threadChain'
import { isModelFile } from '../shared/finishedModels'
import { COMMONS_TAB_ID } from '../shared/commons'
import type { AgentRun } from '../shared/types'

// How long after a job's end it is looked at: its last writes land, and a tab's helper mark is set before it counts as a worker.
export const LOOK_AFTER_MS = 4_000

const log = (line: string) => console.log(`[finished-jobs] ${line}`)
const projectPath = (projectId: string): string | null => getState().projects.find((p) => p.id === projectId)?.path || null

// The one way in for every adapter (and any future job type). Never throws.
export function reportJobResult(r: JobResult): string[] {
  if (isSideBySide()) return []
  try {
    return finishedModels().reportFinishedJob(r)
  } catch (e) {
    log(`${r.kind} ${r.jobId}: ${(e as Error).message}`)
    return []
  }
}

// A run's end, looked at: its 3D result, if its job finished with one. A worker's end counts only on the head of its thread
// (a run another carries on isn't the job's end; the head's look takes the whole chain's files). A tab's helper: the
// thread the tab names (its first run, or any of it), settled by its tab.
export async function lookAtRunEnd(projectId: string, runId: string, kind: 'worker' | 'tab-helper' = 'worker'): Promise<string[]> {
  const root = projectPath(projectId)
  if (!root) return []
  const runs = getActivity(projectId).runs
  const run = runs.find((r) => r.id === runId)
  if (!run) return []
  const chain = threadOf(runs, runId)?.segments ?? [run]
  const head = chain[chain.length - 1]
  if (kind === 'worker' && (head.id !== runId || chain.some((r) => r.tabHelper?.tabId))) return [] // a tab's: its tab settles it
  const mark = run.tabHelper ?? head.tabHelper
  const state = jobStateOf((kind === 'tab-helper' ? { ...head, tabHelper: mark } : head) as JobRun)
  if (state !== 'finished') return []
  const endedAt = head.endedAt
  const settledAt = mark?.settledAt
  const found = await jobModels({ projectRoot: root, chain: chain as JobRun[], others: runs.filter((r) => !chain.includes(r)) as JobRun[], now: Date.now() })
  if (!found.models.length && !found.crates.length) return []
  // A resume, handover or project change during the walk invalidates this finish.
  if (projectPath(projectId) !== root) return []
  const current = getActivity(projectId).runs
  const latest = current.find(r => r.id === runId)
  if (!latest) return []
  const freshChain = threadOf(current, runId)?.segments ?? [latest]
  const last = freshChain[freshChain.length - 1]
  const currentMark = latest.tabHelper ?? last.tabHelper
  if (last.id !== head.id || last.endedAt !== endedAt || currentMark?.settledAt !== settledAt ||
      (kind === 'worker' && freshChain.some(r => r.tabHelper?.tabId)) ||
      jobStateOf((kind === 'tab-helper' ? { ...last, tabHelper: currentMark } : last) as JobRun) !== 'finished') return []
  return reportJobResult({ projectId, jobId: chain[0].id, kind, state, title: head.task || run.task || '', models: found.models, crates: found.crates, root: found.root })
}

const pending = new Map<string, ReturnType<typeof setTimeout>>()
function lookSoon(projectId: string, runId: string): void {
  const key = `${projectId}|${runId}`
  const had = pending.get(key)
  if (had) clearTimeout(had)
  const t = setTimeout(() => {
    pending.delete(key)
    void lookAtRunEnd(projectId, runId).catch(e => log(`${runId}: ${(e as Error).message}`))
  }, LOOK_AFTER_MS)
  t.unref?.()
  pending.set(key, t)
}

// A custom tab settled one of its helpers (customTabs.ts syncHelper, the moment it changes to settled). Not Evani.commons's.
export function tabHelperSettled(projectId: string, runId: string, tabId: string): void {
  if (tabId === COMMONS_TAB_ID) return
  setTimeout(() => {
    void lookAtRunEnd(projectId, runId, 'tab-helper').catch(e => log(`${runId}: ${(e as Error).message}`))
  }, LOOK_AFTER_MS).unref?.()
}

// The local generators' jobs (localGenerators.ts): a done job whose output is a model file.
export function generatorJobsChanged(jobs: readonly { id: string; projectId: string; state: string; output: string; purpose?: string; generatorName?: string }[]): void {
  for (const j of jobs) {
    if (j.state !== 'done' || !isModelFile(j.output)) continue
    reportJobResult({ projectId: j.projectId, jobId: j.id, kind: 'generator', state: 'finished', title: j.purpose || j.generatorName || 'A generator', models: [j.output] })
  }
}

// Hidden test copies only (VIBEDECK_HEADLESS=1 and VIBEDECK_CHAT_TEST=1; scripts/finished-jobs-live.mjs): a worker's hook
// events as Claude Code sends them, so a check can run made-up jobs through the real activity path, and their runs to look at.
if (process.env.VIBEDECK_HEADLESS === '1' && process.env.VIBEDECK_CHAT_TEST === '1') {
  ;(globalThis as any).__vibedeckFinishedJobsTest = {
    hook: async (projectId: string, input: Record<string, unknown>) => {
      const project = getState().projects.find((p) => p.id === projectId)
      if (!project) return null
      return (await import('./activity')).handleHook(project, input)
    },
    runs: (projectId: string) => getActivity(projectId).runs.map((r) => ({ id: r.id, task: r.task, endedAt: r.endedAt ?? null, files: r.files ?? [], end: r.end?.kind ?? null })),
    report: (r: JobResult) => reportJobResult(r)
  }
}

let started = false
export function setupFinishedJobs(): void {
  if (started || isSideBySide()) return
  started = true
  onHookEvent((project, event, _activity, input) => {
    if (event === 'SubagentStop' && input?.agent_id) lookSoon(project.id, String(input.agent_id))
  })
  // An end with its own report that came another way (a session Evani.App ran, a run whose agent went without a last event).
  onRunEnded((projectId, runId, how) => {
    if (how === null) lookSoon(projectId, runId)
  })
}
