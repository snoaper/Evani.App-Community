import type { EditAssignment } from '../shared/sentMessageEdits'
import type { SentRecord } from './sentMessageEditsCore'
import { userRoster, workerByName, workerPolicyOf, workerRunOf } from '../shared/workers'
import { modelAllowed, requireModelAllowed } from '../shared/modelToggles'
import { findProject } from './store'
import { getProviderModelGroups } from './providerModelSettings'
import { getActivity, endRuns, updateExternalRun } from './activity'
import { ownSessionWorkers, stopBoundOwnSessionWorker } from './ownSessionWorkers'
import { pauseGate } from './pauseGateCore'
import { usagePauses } from './usagePauseControl'
import { toolGate } from './toolGate'
import * as chat from './chat'
import { accountOf } from './accountDirs'
import { clearSentWorkerUpdate } from './sentMessageBridge'
import type { ImageAttachment } from '../shared/types'

export function editAssignments(r: SentRecord): EditAssignment[] {
  const roster = userRoster(workerPolicyOf(findProject(r.projectId)))
  return getProviderModelGroups().filter((g) => g.eligible !== false && (g.engine === 'claude' || g.engine === 'openai')).flatMap((g) =>
    roster.flatMap((w) => g.models.filter((m) => modelAllowed(m.id, true) && (g.engine === 'openai' || m.id === workerRunOf(w).model)).map((m) => ({ worker: w.name, account: g.id, model: m.id }))))
}
export async function validateEditAssignment(r: SentRecord, a: EditAssignment): Promise<void> {
  const p = findProject(r.projectId)
  const owner = JSON.stringify([p.id, p.path, p.chatAccount ? 'codex' : p.chatProvider ? 'own' : 'claude', p.chatAccount || p.chatProvider || accountOf(p)])
  if (r.owner !== owner) throw Error('The conversation account changed. No replacement was started.')
  const why = pauseGate.blocked(a.account.startsWith('oai-') ? 'codex' : 'worker', r.projectId)
  if (why) throw Error(why)
  if (usagePauses().some((v) => v.account === a.account)) throw Error('That account is paused. Your original worker is still running.')
  if (!editAssignments(r).some((x) => x.worker === a.worker && x.account === a.account && x.model === a.model)) throw Error('That agent, model or account is no longer available.')
  requireModelAllowed(a.model, true)
}
export async function stopEditWorker(r: SentRecord, id: string): Promise<void> {
  const run = getActivity(r.projectId).runs.find((x) => x.id === id && x.workerModelJob === r.job && !x.endedAt)
  if (!run || !chat.liveAgentTasks(r.projectId).includes(id)) throw Error('The bound worker finished before replacement. No other worker was stopped.')
  const model = run.codexModel || run.model || (workerByName(run.worker) ? workerRunOf(workerByName(run.worker)!).model : '')
  if (r.assignment && (r.assignment.worker !== run.worker || r.assignment.account !== (run.account || accountOf(findProject(r.projectId))) || r.assignment.model !== model)) throw Error('The bound worker’s assignment changed before its stop. No worker was stopped.')
  r.checkpoint = [run.now, run.summary].filter(Boolean).join('\n')
  clearSentWorkerUpdate(r.projectId, id)
  // Gate this one worker while its stop settles. Never call project/thread-wide stop.
  toolGate.setJobPaused(r.projectId, id, true)
  updateExternalRun(r.projectId, id, { editReplaced: true })
  if (!ownSessionWorkers(r.projectId).includes(id) || !await stopBoundOwnSessionWorker(r.projectId, id)) {
    await chat.stopBoundAgentTask(r.projectId, id)
  }
  endRuns(r.projectId, [id], 'Replaced after the user saved a revised request.', 'stopped', 'user')
}
export async function startEditWorker(r: SentRecord, oldId: string, text: string, a: EditAssignment, qqTaskId = r.qqTaskId, images: ImageAttachment[] = r.images): Promise<string> {
  const { startEditedWorker } = await import('./workerAccount')
  return startEditedWorker(r, oldId, text, a, qqTaskId, images)
}
