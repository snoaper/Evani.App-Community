// The confirmation pass: a thread that ended, but with no final report or no passing check
// recorded (promptGroups.ts childProgress "delivery unconfirmed"), is confirmed by Evani.App
// itself where its own facts decide it, and only otherwise left to the orchestrator.
//
//   confirm  its turn ended normally with a final report, and its transcript shows a check
//            passed after its last change (or it changed nothing that needs a check): recorded
//            as delivered (AgentRun.deliveryConfirmed), no help card.
//   rerun    no final report, or its last check failed: it is asked once to finish (or fix and
//            re-run its checks) and report (AgentRun.deliveryRerun).
//   failing  its checks still fail after it was asked: your help card, at once.
//   judge    nothing Evani.App can decide (no check ran, it handed over, its steps can't be
//            read): the orchestrator is asked to look, and records a confirmed delivery with
//            thread_edit delivered when the work checks out.
//
// It never weakens the delivery gate: a confirmation only stands in for a missing report or
// check, never for open plan steps, unmet acceptance ticks, a send-back or a failed review.
// Pure: no files, no model calls (threadRepair.ts wires it; tests/deliveryConfirm.test.mjs).

import type { AgentRun } from '../shared/types'
import type { RunCheck } from '../shared/doneCheck'
import { checkStillRunning, doneGateDecision, type CheckFacts } from './doneGateCore'

export interface ConfirmInput {
  run: Pick<AgentRun, 'endedAt' | 'check' | 'finishedElsewhere' | 'handedOver' | 'deliveryRerun' | 'tabHelper'>
  report: string | null | undefined // its final report (the thread's own last words)
  facts: CheckFacts | null // its steps from its transcript; null: couldn't be read
  handoverNote: boolean // its last words are a handoff note (leanCore.ts isHandoverNote)
}

export type ConfirmDecision =
  | { kind: 'confirm'; why: string; check?: RunCheck; clearHandover?: boolean }
  | { kind: 'rerun'; text: string; check?: RunCheck; clearHandover?: boolean }
  | { kind: 'failing'; check?: RunCheck; clearHandover?: boolean }
  | { kind: 'judge'; why: string; check?: RunCheck; clearHandover?: boolean }
  | { kind: 'skip' }

export const RERUN_REPORT =
  'Evani.App: your work ended without a final report, so nothing confirms it is done. ' +
  'Finish what is left, run the check that exercises your change, then write your final report as your brief asks.'
export const RERUN_FAILING =
  'Evani.App: your last check after your latest change failed, so your work is not confirmed as done. ' +
  'Fix it and re-run your checks, then write your final report. If it can’t pass, say which check fails and why.'

// A handover that no longer describes it: it was resumed and finished itself after it was marked
// handed on (its own later end, with a report that isn't another handoff note).
export function staleHandover(i: Pick<ConfirmInput, 'run' | 'handoverNote'>): boolean {
  const f = i.run.finishedElsewhere
  return !!f && f.by !== 'commit' && !!i.run.endedAt && i.run.endedAt > f.at && !i.handoverNote
}

export function confirmDelivery(i: ConfirmInput): ConfirmDecision {
  const run = i.run
  if (!run.endedAt) return { kind: 'skip' }
  // A tab's helper has no delivery to confirm: the tab drives it and takes its output (tabHelper.ts).
  if (run.tabHelper) return { kind: 'skip' }
  const stale = staleHandover(i)
  const clearHandover = stale || undefined
  // It handed over and its job was finished some other way: only the orchestrator knows how.
  if (run.finishedElsewhere && run.finishedElsewhere.by !== 'commit' && !stale) return { kind: 'judge', why: 'it handed over and its job was finished some other way' }
  if (i.handoverNote) return { kind: 'judge', why: 'its last words are a handoff note, not a final report' }
  // Worked out from its transcript when the hooks didn't record it (add-ins off, its own session),
  // or when the saved one only says its check was still running in the background when it stopped:
  // the transcript has the result once the check's notification came in (doneGateCore.ts
  // resolveBackground). Still running there too: the saved one stands.
  // An old green check must not cover an edit made later in the same worker's transcript.
  const recheck = !run.check || checkStillRunning(run.check) ||
    (i.facts?.changed.length && (run.check.state === 'passed' || run.check.state === 'none'))
  const fresh = recheck ? doneGateDecision({ enabled: false, facts: i.facts, stopHookActive: false }).check ?? undefined : undefined
  const computed = fresh && (!run.check || !checkStillRunning(run.check) || !checkStillRunning(fresh)) ? fresh : undefined
  const check = computed ?? run.check
  const extra = { ...(computed ? { check: computed } : {}), ...(clearHandover ? { clearHandover } : {}) }
  const asked = run.deliveryRerun !== undefined
  if (!String(i.report ?? '').trim()) return asked ? { kind: 'judge', why: 'it still wrote no final report after it was asked', ...extra } : { kind: 'rerun', text: RERUN_REPORT, ...extra }
  if (!check) return { kind: 'judge', why: 'its steps could not be read', ...extra }
  if (check.state === 'passed') return { kind: 'confirm', why: 'Its turn ended with a final report, and a check passed after its last change.', ...extra }
  if (check.state === 'none') return { kind: 'confirm', why: 'Its turn ended with a final report, and it changed nothing that needed a check.', ...extra }
  if (check.state === 'failing') return asked ? { kind: 'failing', ...extra } : { kind: 'rerun', text: RERUN_FAILING, ...extra }
  return { kind: 'judge', why: check.state === 'others' ? 'its check fails in files it didn’t change' : 'no check ran after its last change', ...extra }
}
