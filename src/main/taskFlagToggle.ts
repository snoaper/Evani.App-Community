// Wires the task card's Research / QQ switches (taskFlagToggleCore.ts) to the real queue, QQ
// consent, saved prompts and researcher hooks. The IPC channels are registered with index.ts's
// handle(), which answers Evani.App's own window only (ownWindowOnly): no web page, phone or agent
// tool reaches them, and the notices they send never carry the owner-message header.
//
//   taskFlags:prepare   the switch was clicked: a one-shot ticket for its dialog
//   taskFlags:confirm   the dialog's Confirm (uses the ticket once)
//   taskFlags:cancel    the dialog's Cancel (the ticket goes; nothing is sent)

import { randomUUID } from 'node:crypto'
import { createTaskFlagToggles, type PriorArtLanded } from './taskFlagToggleCore'
import { promptStagesRuntime } from './promptStagesBridge'
import { issueQQTask, qqTaskOf } from './qqConsent'
import { findProject, getState, updateState } from './store'
import { queue } from './queueControl'
import { workerFileById } from './transcript'
import { readOriginalBrief } from './pausedWorkersCore'
import { qqRoundsFromBrief, qqRoundsOf } from '../shared/qqLoop'

// Test instances only (headless, VIBEDECK_FLAG_TEST=1, scripts/task-flag-toggle-check.mjs): the
// notices are recorded instead of sent, so no Claude session is ever started or resumed.
const TEST = process.env.VIBEDECK_HEADLESS === '1' && process.env.VIBEDECK_FLAG_TEST === '1'
const sent: { to: 'worker' | 'orchestrator'; projectId: string; agentId?: string; text: string; mode?: string }[] = []

const log = (line: string) => console.log(`[task flags] ${line}`)

const toggles = createTaskFlagToggles({
  runtime: () => promptStagesRuntime(),
  request: (projectId, key) => promptStagesRuntime()?.requestOf(projectId, key),
  issueQQ: (projectId, cardId, original) => issueQQTask(projectId, cardId, true, original),
  qqTask: (projectId, id) => qqTaskOf(findProject(projectId), id),
  defaultCap: () => qqRoundsOf(getState().settings.qqRounds),
  briefCap: (text) => qqRoundsFromBrief(text),
  followQQ: (projectId, job, id) => {
    const project = findProject(projectId)
    if (job && project.activeWorkerModelJob === job && project.activeQQTaskId !== id) updateState(() => { project.activeQQTaskId = id })
  },
  toWorker: async (projectId, agentId, text) => {
    if (TEST) { sent.push({ to: 'worker', projectId, agentId, text, mode: 'steer' }); return }
    // Evani.App's own notice (not byYou, no owner header): a pause still holds it, a running worker
    // gets it at its next step. Never a kill or a restart.
    return queue.sendToThread(projectId, agentId, text, 'steer')
  },
  toOrchestrator: (projectId, text, o) => {
    if (TEST) { sent.push({ to: 'orchestrator', projectId, text, mode: o.mode }); return }
    queue.send(projectId, text, [], o.mode, { as: { auto: true, shown: o.shown, ...(o.job ? { workerModelJob: o.job } : {}), continueWorkerModelJob: true, continueQQTask: true } })
  },
  brief: (projectId, agentId) => {
    try {
      const file = workerFileById(findProject(projectId), agentId)?.file
      return file ? readOriginalBrief(file) : null
    } catch {
      return null
    }
  },
  now: Date.now,
  newId: randomUUID,
  log
})

type Handle = (channel: string, fn: (...args: any[]) => unknown) => void

export function registerTaskFlags(handle: Handle): void {
  handle('taskFlags:prepare', (id: string, key: string, flag: string) => toggles.prepare(findProject(id).id, key, flag))
  handle('taskFlags:confirm', (id: string, ticket: string) => toggles.confirm(findProject(id).id, ticket))
  handle('taskFlags:cancel', (ticket: string) => { toggles.cancel(ticket); return true })
}

// research.ts: the orchestrator's researcher call for a switch (closes its Prior art card from the start).
export const researchCallerFor = (projectId: string, prompt: string): string | undefined => toggles.callerFor(projectId, prompt)

// research.ts: a researcher finished; its report goes to the task that asked for it, if any.
export function researchLandedFor(projectId: string, researcherId: string, report: PriorArtLanded | null, raw: string): void {
  void toggles.landed(projectId, researcherId, report, raw).catch((e) => log(`report hand-on failed: ${(e as Error).message}`))
}

if (TEST) (globalThis as any).__vibedeckFlagTest = { sent, tickets: () => toggles.pendingTickets() }
