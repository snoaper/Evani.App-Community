// The agent route that carries the owner's own model decision for one task (shared/ownerModel.ts): thread_restart with
// owner_card, or run_worker_on_account with owner_card and task (the waiting thread). Evani.App reads the card itself;
// an agent's words never count. The choice is recorded on the task's saved helper and its ONE pick-up carries on in the
// same thread (same job, task and QQloop) on that model: nothing new is started, so there is never a second copy.
import type { AgentRun } from '../shared/types'
import { ownerCardBacks, modelFamily, type OwnerCardFacts, type OwnerModelChoice } from '../shared/ownerModel'
import { groupThreads } from '../shared/threadChain'
import { isFableModel } from '../shared/modelFallback'

export interface OwnerSwitchDeps {
  runs(projectId: string): readonly AgentRun[]
  card(id: string): OwnerCardFacts | undefined
  record(projectId: string, runId: string, choice: OwnerModelChoice): void
  // Evani.App's own pick-up of a usage wait, now (workerResume.ts carryOnUsageNow): true when it was sent.
  carryOnNow(projectId: string, runId: string): boolean
  // Measured room for a model on some account now (modelFallbackNow.ts modelMeasuredRoomNow): a switch away from Fable holds only while Fable has none.
  ownRoomNow?(model: string): boolean
  log?(line: string): void
  now(): number
}
export interface OwnerSwitchAnswer { text: string; isError: boolean; runId?: string; choice?: OwnerModelChoice; carried?: boolean }

const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1)
const name = (m: string) => cap(modelFamily(m) ?? m)

// The saved helper of this thread that Evani.App would pick back up (failed, not given up, not archived or closing).
export function waitingSegment(runs: readonly AgentRun[], id: string): { run?: AgentRun; why?: string } {
  const group = groupThreads([...runs]).find((g) => g.segments.some((s) => s.id === id))
  if (!group) return { why: `There is no thread with the id "${id}" in this project.` }
  if (group.segments.some((s) => !s.endedAt && !s.archived)) return { why: 'A helper of this thread is running now: nothing waits to be switched. Send it a message instead.' }
  const run = [...group.segments].reverse().find((s) => s.endedAt && s.end?.kind === 'failed' && s.end.phase !== 'gaveUp' && !s.archived && !s.closing)
  if (!run) return { why: 'Nothing of this thread is waiting to be picked back up (it finished, was stopped, given up or archived). Start a new worker for it instead.' }
  if (run.modelProvider || run.codexThreadId || run.codexModel || !run.model) return { why: 'This thread runs on another provider, not a Claude model: its model can\'t be switched this way.' }
  return { run }
}

export function ownerModelSwitchWith(d: OwnerSwitchDeps, projectId: string, threadId: string, cardId: string, want?: string, effort?: string): OwnerSwitchAnswer {
  const seg = waitingSegment(d.runs(projectId), threadId)
  if (!seg.run) return { text: `Nothing was changed: ${seg.why}`, isError: true }
  const run = seg.run
  const check = ownerCardBacks(d.card(cardId), { projectId, runModel: run.model!, ...(want ? { want } : {}), ...(effort ? { effort } : {}), now: d.now() })
  if (!check.ok) return { text: `Nothing was changed: ${check.why}`, isError: true }
  const choice = check.choice
  d.record(projectId, run.id, choice)
  d.log?.(`${run.id}: the owner's card ${cardId} ${choice.keep ? `keeps it on ${run.model}` : `moves it to ${choice.model} (${choice.effort})`}`)
  if (choice.keep) return { text: `Recorded the owner's choice (card ${cardId}): "${run.task}" (${run.id}) stays on ${name(run.model!)} and keeps waiting for its room; it is not moved to another model by itself. Nothing new was started.`, isError: false, runId: run.id, choice }
  const toName = name(choice.model)
  if (isFableModel(run.model) && d.ownRoomNow?.(run.model!)) return { text: `Recorded the owner's choice (card ${cardId}) for "${run.task}" (${run.id}), but Fable has room on an account now, so it carries on on Fable: the switch to ${toName} applies only while Fable has no room on any account. Nothing new was started.`, isError: false, runId: run.id, choice, carried: false }
  const waitsForUsage = run.end?.failure === 'usage' && run.end.phase === 'waitingUsage'
  const carried = waitsForUsage && d.carryOnNow(projectId, run.id)
  const to = `${name(choice.model)} at ${choice.effort === 'xhigh' ? 'extra-high' : choice.effort} effort`
  if (carried) return { text: `Carrying "${run.task}" (${run.id}) on now on ${to}, as the owner chose on his card (${cardId}): the same thread, task and job, its own conversation, QQloop still attached. No copy was started; its report comes to you as usual.`, isError: false, runId: run.id, choice, carried }
  return { text: `Recorded the owner's choice (card ${cardId}): "${run.task}" (${run.id}) carries on on ${to} at its next pick-up, in the same thread (no copy). ${waitsForUsage ? `${name(choice.model)} has no room on any account just now, so it starts as soon as one has.` : 'Evani.App picks it back up by itself.'}`, isError: false, runId: run.id, choice, carried: false }
}

// The app's wiring (loaded on a call only, so the tools' modules stay light).
export async function ownerModelSwitch(projectId: string, threadId: string, cardId: string, want?: string, effort?: string): Promise<OwnerSwitchAnswer> {
  const [{ getActivity, updateExternalRun }, { askRequests }, { carryOnUsageNow }] = await Promise.all([import('./activity'), import('./askUserControl'), import('./workerResume')])
  const { modelMeasuredRoomNow } = await import('./modelFallbackNow')
  return ownerModelSwitchWith({
    runs: (p) => getActivity(p).runs,
    card: (id) => askRequests().find((r) => r.id === id),
    record: (p, id, choice) => updateExternalRun(p, id, { ownerModel: choice }),
    carryOnNow: carryOnUsageNow,
    ownRoomNow: modelMeasuredRoomNow,
    log: (line) => console.log(`[owner-model] ${line}`),
    now: Date.now
  }, projectId, threadId, cardId, want, effort)
}
