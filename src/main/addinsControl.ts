// The add-ins' side that needs the chat (addinHooks.ts stays light so
// orchestrator.ts can use it): when a long worker hands over ("Keep workers
// lean", leanCore.ts), its orchestrator is asked to start a fresh worker of the
// same type from the note, the way a paused job is carried on (jobPause.ts); and
// the hooks learn which workers are waiting on the user ("needs you" requests),
// so none is asked to hand over while it waits.

import { sourceOf } from '../shared/askUser'
import * as chat from './chat'
import { getActivity } from './activity'
import { askRequests } from './askUserControl'
import { onAddinEvent, setWaitingCheck } from './addinHooks'
import { HANDOVER_LABEL, handoverMessage, handoverRefMessage, handoverShown } from './leanCore'
import { tabHandoverMessage } from '../shared/carriedOn'
import { tabMayWake } from '../shared/tabHelper'
import { withCarriedPlan } from '../shared/planCarry'
import { keepCarryOnText } from './carryOnRef'
import { noteOfBrief } from '../shared/carryOnRef'
import { noteHandoverNotice } from '../shared/handoverNotice'

const log = (line: string) => console.log(`[add-ins] ${line}`)

onAddinEvent((e) => {
  if (e.kind !== 'handover') return
  // Its notice waits in the orchestrator's outbox (kept on disk) until it is read, even while the orchestrator
  // isn't running, through a stop, a restart or a move to another account: its thread reads "handed on" only
  // then (workerEndCore.ts, shared/handoverNotice.ts). Said before it is sent, so the resume runner (its
  // listener comes after this one) never mistakes it for one that couldn't go.
  noteHandoverNotice(e.project.id, e.agentId, 'waiting')
  try {
    const run = getActivity(e.project.id).runs.find((r) => r.id === e.agentId)
    // Kept first (worker-resume.json), the orchestrator carries it on by reference (ORCH-31): a short notice, and
    // Evani.App builds the fresh worker's brief, plan note included, when it starts it (carryOnRef.ts). Not kept:
    // the full notice with the brief in its <continue> block, as before. The fresh worker's bar carries over
    // either way: it is told so, with the step numbers (planCarry.ts).
    const kept = keepCarryOnText(e.project.id, e.agentId, e.prompt)
    // A custom tab's helper whose tab may still wake it: the tab starts its replacement itself, so the orchestrator is
    // told, not invited to carry it on (10 Nov 2026: both started one, two authors in one column).
    const byTab = tabMayWake(run)
    const text = byTab
      ? tabHandoverMessage(HANDOVER_LABEL, { agentId: e.agentId, worker: e.worker, task: e.task })
      : kept
      ? handoverRefMessage({ agentId: e.agentId, worker: e.worker, task: e.task, note: noteOfBrief(e.prompt), noted: e.noted, next: e.next })
      : handoverMessage({ agentId: e.agentId, worker: e.worker, task: e.task, prompt: withCarriedPlan(e.prompt, run?.plan), noted: e.noted, next: e.next })
    chat.sendMessage(e.project, text, [], {
      auto: true,
      workerModelJob: run?.workerModelJob,
      qqTaskId: run?.qqTaskId,
      continueWorkerModelJob: true,
      recoveryOf: e.agentId,
      handoverOf: e.agentId,
      shown: handoverShown(e.task)
    })
    log(`${e.project.name}: ${e.agentId} (${e.worker}) handed over${e.noted ? ' with a note' : ' without a note'}${byTab ? ', its tab restarts it' : ''}${e.next ? `, routine rest: carries on with ${e.next}` : ''}`)
  } catch (err) {
    noteHandoverNotice(e.project.id, e.agentId, 'lost', (err as Error).message)
    log(`couldn't tell the orchestrator about ${e.agentId}'s handover: ${(err as Error).message}`)
  }
})

// A worker waits on the user while a question or permission request of its is open.
setWaitingCheck(
  (projectId, agentId) =>
    getActivity(projectId).waiting.some((w) => w.agentId === agentId && w.kind === 'notice') ||
    askRequests().some((r) => r.projectId === projectId && r.agentId === agentId && r.state === 'pending' && ['ask', 'permission'].includes(sourceOf(r)))
)
