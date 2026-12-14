// Switch the worker on a running job, from its Threads row (src/shared/workerSwitch.ts
// has the decisions; addinHooks.ts asks the worker for its note and notices its stop).
// This side needs the chat:
//
//   worker:switch / worker:switchCancel   the row's dropdown and its Cancel
//   the 'switch' add-in event             the old worker handed over: its orchestrator
//                                          is told to carry the job on with the worker
//                                          you chose, "(chosen by the user)"
//
// The switch itself is kept on the old worker's run (AgentRun.switchTo), so the
// window sees it with the thread, and a restart's pause calls it off (addinHooks.ts).

import type { Project } from '../shared/types'
import { cancelSwitch, requestSwitch, switchMessage, switchShown, NO_ORCHESTRATOR_NOTE, type SwitchResult } from '../shared/workerSwitch'
import { codexChoiceTargets, codexSwitchChoices, parseCodexTarget } from '../shared/codexWorkerChoices'
import { codexModelsFor } from './providerAccounts'
import { userRoster, workerByName, workerRunOf, workerPolicyOf } from '../shared/workers'
import { withCarriedPlan } from '../shared/planCarry'
import * as chat from './chat'
import { getActivity, updateExternalRun } from './activity'
import { onAddinEvent } from './addinHooks'
import { findProject } from './store'
import { issueWorkerModelJob } from './workerModelJobs'
import { toolGate } from './toolGate'
import { pauseState } from './pauseControl'
import { workPauseOf } from './workPause'
import { usagePauseOf } from './usagePauseControl'

const log = (line: string) => console.log(`[worker switch] ${line}`)

// Test copies only (headless, VIBEDECK_CHAT_TEST=1): there's no real orchestrator, so the
// message it would get is kept for the check (scripts/worker-switch-ui-check.mjs).
const testMode = process.env.VIBEDECK_HEADLESS === '1' && process.env.VIBEDECK_CHAT_TEST === '1'
const sentForTest: { projectId: string; text: string; shown: string }[] = []

// Why Evani.App is pausing this project's work right now, or null: no switch then.
function pausingWhy(projectId: string): string | null {
  if (pauseState().phase !== 'none') return 'Evani.App is pausing all work (for an update or to close), so it can\'t switch workers now.'
  if (workPauseOf(projectId)) return "This project's work is paused, so it can't switch workers now."
  if (usagePauseOf(projectId)) return "This project is paused until the plan usage limit resets, so it can't switch workers now."
  if (toolGate.isClosedFor(projectId)) return "Evani.App is pausing this project's work, so it can't switch workers now."
  return null
}

const connected = (projectId: string): boolean => testMode || chat.chatStatus(projectId).connected

export function switchWorker(projectId: string, agentId: string, to: string): SwitchResult {
  const project = findProject(projectId)
  const run = getActivity(projectId).runs.find((r) => r.id === agentId)
  // A Codex job switches among its own OpenAI account's models and efforts (codexWorkerChoices.ts).
  const codexChoices = run?.codexModel && run.account ? codexChoiceTargets(codexSwitchChoices(codexModelsFor(run.account), { model: run.codexModel, effort: run.effort })) : undefined
  const result = requestSwitch({
    run,
    to,
    roster: userRoster(workerPolicyOf(project)),
    ...(codexChoices ? { codexChoices } : {}),
    pausing: pausingWhy(projectId),
    jobPaused: toolGate.jobPaused(agentId),
    connected: connected(projectId),
    now: Date.now()
  })
  if (result.ok && result.next !== undefined) {
    const w = workerByName(to)
    const codex = parseCodexTarget(to)
    if (codex && run && result.next) {
      // The model you picked for this job, on the account it runs on: your own choice (a Manual model may run),
      // and the fresh worker starts on that same OpenAI account (never moved to another provider).
      const previous = run.workerModelJob ? project.workerModelJobs?.[run.workerModelJob] ?? [] : []
      const previousAccounts = run.workerModelJob ? project.workerAccountJobs?.[run.workerModelJob] ?? [] : []
      const account = run.account || project.workerAccount || 'default'
      const workerModelJob = issueWorkerModelJob(projectId, [...previous, { worker: run.worker, model: codex.model, account }], [...previousAccounts, { worker: run.worker, account }])
      updateExternalRun(projectId, agentId, { workerModelJob })
    } else if (w && result.next) {
      const previous = run?.workerModelJob ? project.workerModelJobs?.[run.workerModelJob] ?? [] : []
      const model = run?.codexModel || (run?.workerSessionId && run.account?.startsWith('mp-') ? run.model : undefined) || workerRunOf(w).model
      const workerModelJob = issueWorkerModelJob(projectId, [...previous, { worker: to, model, account: run?.account || project.accountId || 'default' }])
      updateExternalRun(projectId, agentId, { workerModelJob })
    }
    updateExternalRun(projectId, agentId, { switchTo: result.next ?? undefined, switchNote: undefined })
    log(`${project.name}: ${agentId} ${result.next ? `switching ${result.next.from} -> ${result.next.to}` : 'stays on its worker'}`)
  }
  return result
}

export function cancelWorkerSwitch(projectId: string, agentId: string): SwitchResult {
  const run = getActivity(projectId).runs.find((r) => r.id === agentId)
  const result = cancelSwitch(run?.switchTo)
  if (result.ok && result.next === null) {
    updateExternalRun(projectId, agentId, { switchTo: undefined })
    log(`${agentId}: switch called off`)
  }
  return result
}

// The old worker handed over: the orchestrator starts the worker you chose.
onAddinEvent((e) => {
  if (e.kind !== 'switch') return
  // The fresh worker's bar carries over: it is told so, with the step numbers (src/shared/planCarry.ts).
  const old = getActivity(e.project.id).runs.find((r) => r.id === e.agentId)
  const plan = old?.plan
  const text = switchMessage({ agentId: e.agentId, from: e.from, to: e.to, task: e.task, prompt: withCarriedPlan(e.prompt, plan), noted: e.noted, ...(old?.worker ? { worker: old.worker } : {}) })
  const shown = switchShown(e.task, e.to)
  try {
    if (testMode) {
      sentForTest.push({ projectId: e.project.id, text, shown })
      return
    }
    if (!chat.chatStatus(e.project.id).connected) {
      updateExternalRun(e.project.id, e.agentId, { switchTo: undefined, switchNote: { text: NO_ORCHESTRATOR_NOTE, at: Date.now() } })
      log(`${e.project.name}: ${e.agentId} handed over to ${e.to}, but its orchestrator isn't running`)
      return
    }
    const workerModelJob = getActivity(e.project.id).runs.find((r) => r.id === e.agentId)?.workerModelJob
    const qqTaskId = getActivity(e.project.id).runs.find((r) => r.id === e.agentId)?.qqTaskId
    chat.sendMessage(e.project, text, [], { auto: true, shown, workerModelJob, continueWorkerModelJob: true, qqTaskId })
    log(`${e.project.name}: ${e.agentId} handed over to ${e.to}${e.noted ? ' with a note' : ' without a note'}`)
  } catch (err) {
    log(`couldn't tell the orchestrator about ${e.agentId}'s switch: ${(err as Error).message}`)
  }
})

type Handle = (channel: string, fn: (...args: any[]) => unknown) => void

export function registerWorkerSwitch(handle: Handle): void {
  handle('worker:switch', (projectId: string, agentId: string, to: string) => switchWorker(String(projectId), String(agentId), String(to)))
  handle('worker:switchCancel', (projectId: string, agentId: string) => cancelWorkerSwitch(String(projectId), String(agentId)))
}

// ---- Test copies only: the orchestrator's real hooks, and what it was told ----
if (testMode) {
  const hooksFor = new Map<string, Record<string, { matcher?: string; hooks: ((...a: any[]) => Promise<unknown>)[] }[]>>()
  ;(globalThis as any).__vibedeckSwitchTest = {
    sent: () => sentForTest.map((m) => ({ ...m })),
    // One hook event through every hook the orchestrator's session gets (orchestrator.ts), in order.
    async hook(projectId: string, input: Record<string, unknown>): Promise<unknown[]> {
      const project: Project = findProject(projectId)
      if (!hooksFor.has(projectId)) {
        const { orchestratorOptions } = await import('./orchestrator')
        hooksFor.set(projectId, orchestratorOptions(project, (async () => ({ behavior: 'allow', updatedInput: {} })) as any).hooks as any)
      }
      const list = hooksFor.get(projectId)![String(input.hook_event_name)] ?? []
      const replies: unknown[] = []
      for (const m of list) {
        if (m.matcher && !new RegExp(`^(?:${m.matcher})$`).test(String(input.tool_name ?? ''))) continue
        for (const fn of m.hooks) replies.push(await fn({ cwd: project.path, ...input }, input.tool_use_id, { signal: new AbortController().signal }))
      }
      return replies
    }
  }
}
