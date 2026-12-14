// Project Cost Tracker, the Electron side: starts the per-project ledgers
// (projectCostsCore.ts), serves the Costs tab, and takes usage from helper
// calls that leave no transcript. No model calls, no polling of its own: the
// ledgers are filled by the shared transcript scan (transcriptFeed.ts), which
// the usage readers already run, and the open panel is told when one changes.

import path from 'node:path'
import { randomUUID } from 'node:crypto'
import type { WebContents } from 'electron'
import type { Project } from '../shared/types'
import type { CostReport } from '../shared/projectCosts'
import { getActivity } from './activity'
import { threadRoots } from '../shared/threadChain'
import { accountOf, knownAccounts, projectsDirFor } from './accountDirs'
import { ProjectCostTracker } from './projectCostsCore'
import { getState } from './store'
import { feedFor } from './transcriptFeed'
import { timeHelperRun } from './timeSplit'
import { workerModelPill } from '../shared/workerRuntime'

const SHARED_SCAN_MAX_AGE = 15 * 1000 // the panel reuses a scan this recent

let tracker: ProjectCostTracker | null = null
let ui: WebContents | null = null
const attached = new Set<string>()
const reporting = new Map<string, Promise<CostReport>>()

export function setCostsUi(webContents: WebContents): void {
  ui = webContents
}

function attach(account: string): void {
  if (!tracker || attached.has(account)) return
  attached.add(account)
  feedFor(account).listen(
    tracker.listener(projectsDirFor(account), () =>
      getState()
        .projects.filter((p) => accountOf(p) === account)
        .map((p) => ({ id: p.id, path: p.path }))
    )
  )
}

// dir: where the ledgers live (userData/project-costs). Every account's transcripts are
// handed to them from the next shared scan on (agentUsage and usageHistory run those).
export function startProjectCosts(dir: string | null): void {
  if (tracker) return
  tracker = new ProjectCostTracker({
    dir: dir && path.join(dir, 'project-costs'),
    onChange: (projectId) => {
      if (ui && !ui.isDestroyed()) ui.send('costs:update', projectId)
    }
  })
  for (const account of knownAccounts()) attach(account)
}

export function flushProjectCosts(): void {
  tracker?.flush()
}

// The Project Cost Tracker's figures, after bringing the ledger up to date from
// the transcripts (a scan made in the last few seconds is reused).
export function getProjectCosts(project: Project): Promise<CostReport> {
  const key = JSON.stringify([project.id, accountOf(project), project.sessionId])
  const current = reporting.get(key)
  if (current) return current
  const report = collectProjectCosts(project).finally(() => reporting.delete(key))
  reporting.set(key, report)
  return report
}

async function collectProjectCosts(project: Project): Promise<CostReport> {
  if (!tracker) startProjectCosts(null)
  const t = tracker!
  const account = accountOf(project)
  attach(account)
  // What Evani.App calls each worker and App Studio conversation.
  const agents: Record<string, [string, string]> = {}
  const studio: string[] = []
  const runs = getActivity(project.id).runs
  for (const run of runs) {
    if (run.worker === 'app-studio') {
      if (run.sessionId) studio.push(run.sessionId)
    } else if (run.id && run.worker) agents[run.id] = [run.model ? workerModelPill(run).text : run.worker, run.task || '']
  }
  t.noteNames(project.id, { agents, studio, threads: threadRoots(runs) })
  await feedFor(account).scan(SHARED_SCAN_MAX_AGE)
  return t.reportPaced(project.id, { sessionId: project.sessionId })
}

// A helper call that ran without leaving a transcript (a next-steps review, the prompt
// engineer, the project map) reports its tokens in the result's modelUsage: count them.
export function recordHelperUsage(projectId: string, kind: string, result: { modelUsage?: Record<string, unknown> } | null | undefined): void {
  // "Where time goes" (timeSplit.ts): its time, model time and cache use, as a helper job.
  timeHelperRun(projectId, kind, result)
  if (!tracker || !result?.modelUsage) return
  // A project on a model of its own (ownModel.ts): its helpers ran there, not on Claude, so they
  // aren't counted at Claude prices.
  const project = getState().projects.find((p) => p.id === projectId)
  if (project?.chatProvider || project?.chatAccount) return
  tracker.recordHelper(projectId, kind, result.modelUsage, randomUUID())
}
