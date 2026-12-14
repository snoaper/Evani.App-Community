// Evani Workflow's wiring in the running app (docs/evani-workflow.md): the desk (workflowCore.ts) with its data
// folder, Evani's certified recipes from resources/workflows, the projects' own workflows (each project's
// .vibedeck/workflows, added to Custom once, logged), the plan-bar hint, the two failure paths and the Workflows tab.
//
//   workflows:view           the tab's list: Evani certified and Custom workflows and their recent runs (with "waiting
//                            for you" from the helper's open question or approval, and "stopped" when its helper is gone)
//   workflows:recipe         one listed workflow, for its chart
//   workflows:duplicate      the owner's Duplicate: a copy of a listed workflow by id (a certified one's copy is then used
//                            in its place); the window never sends a definition: only the AI's checked tools decide what
//                            a workflow says
//   workflows:use-certified  "Use the certified one again": a certified workflow switched off by a copy is used again
//   workflows:update         sent to the window when a recipe or a run changes
//
// A failed certified workflow files a report through the app's error reports (crashReport.ts recordCrash, kind
// 'workflow-failed'): it waits for the owner's Send, or goes by itself only when he switched "Send crash reports" on,
// as every report does. A failed custom workflow puts one plain notice in the project's chat (no buttons).

import path from 'node:path'
import { app, type WebContents } from 'electron'
import { createWorkflowDesk, type WorkflowDesk } from './workflowCore'
import { getState } from './store'
import { setWorkflowDesk } from './workflowTool'
import { getActivity, setStepHint } from './activity'
import { rootBriefOf } from './taskBriefs'
import { threadOf } from '../shared/threadChain'
import { milestonePhase } from '../shared/milestones'
import { recordCrash } from './crashReport'
import { isWaitingOnUser } from './addinHooks'

let ui: WebContents | null = null
let desk: WorkflowDesk | null = null
let pushTimer: ReturnType<typeof setTimeout> | null = null

export function setWorkflowsUi(w: WebContents): void {
  ui = w
}

function push(): void {
  if (pushTimer) return
  pushTimer = setTimeout(() => {
    pushTimer = null
    try {
      if (ui && !ui.isDestroyed() && desk) ui.send('workflows:update', desk.view())
    } catch {
      // the window is going
    }
  }, 150)
}

// Notice in a project's chat (chat.ts postNotice), loaded late so this file stays clear of the chat's imports.
let notice: ((projectId: string, text: string) => void) | null = null
export function setWorkflowNotice(fn: (projectId: string, text: string) => void): void {
  notice = fn
}

export function startWorkflows(): WorkflowDesk {
  if (desk) return desk
  desk = createWorkflowDesk({
    dir: path.join(app.getPath('userData'), 'workflows'),
    builtinDirs: [path.join(app.getAppPath(), 'resources', 'workflows'), path.join(__dirname, '..', '..', 'resources', 'workflows')],
    // Each project's own workflows (the owner's eleven live in Evani.App's own project): added to Custom once each.
    projectWorkflowDirs: () => (getState().projects ?? []).filter((p) => p.path && !p.quickChat).map((p) => path.join(p.path, '.vibedeck', 'workflows')),
    log: (l) => console.log(l),
    changed: push,
    briefOf: (projectId, runId) => {
      const run = getActivity(projectId).runs.find((r) => r.id === runId)
      return rootBriefOf(projectId, run) ?? null
    },
    threadRuns: (projectId, runId) => {
      const runs = getActivity(projectId).runs
      const segs = threadOf(runs, runId)?.segments ?? []
      return segs.filter((s) => s.id !== runId).map((s) => s.id).reverse()
    },
    helperTitle: (projectId, runId) => getActivity(projectId).runs.find((r) => r.id === runId)?.task,
    waitingOnOwner: (projectId, runId) => isWaitingOnUser(projectId, runId),
    // Gone: it ended, and no later helper on its thread is still going (one carrying on takes the workflow over).
    helperEnded: (projectId, runId) => {
      const runs = getActivity(projectId).runs
      const run = runs.find((r) => r.id === runId)
      if (!run?.endedAt) return false
      const segs = threadOf(runs, runId)?.segments ?? []
      return !segs.some((seg) => seg.id !== runId && !runs.find((r) => r.id === seg.id)?.endedAt)
    },
    showStep: (projectId, runId, step) => {
      const run = getActivity(projectId).runs.find((r) => r.id === runId)
      if (!run) return
      setStepHint(projectId, runId, step ? { ...step, phase: run.plan ? milestonePhase(run.plan) : '' } : undefined)
    },
    supportReport: ({ recipe, run, why }) => {
      const step = run.current ? recipe.nodes.find((n) => n.id === run.current)?.front.title : undefined
      return !!recordCrash('workflow-failed', { message: `Evani workflow "${recipe.title}" (v${recipe.version}) failed at "${step ?? run.current}": ${why}` })
    },
    notifyOwner: (projectId, text) => notice?.(projectId, text)
  })
  setWorkflowDesk(desk)
  return desk
}

export function registerWorkflows(handle: (channel: string, fn: (...args: any[]) => unknown) => void): void {
  handle('workflows:view', () => startWorkflows().view())
  handle('workflows:recipe', (id: string) => startWorkflows().viewRecipe(String(id ?? '')))
  handle('workflows:duplicate', (id: string) => startWorkflows().duplicate(String(id ?? '')))
  handle('workflows:use-certified', (id: string) => startWorkflows().useCertified(String(id ?? '')))
}
