// A hand-over in a request's delivery stage is judged by the end of its carry-on chain (10 Nov 2026, the promo-video
// request: "delivery blocked … Child aa848926c7b1c35f3 is failed" for a helper that handed over at 00:58 and whose
// carrier had delivered). Before this the stage (src/main/promptStagesRuntimeCore.ts work) read any run with a hand-over
// mark as a failure of its own, and only a carrier filed in the same request row (and not archived) took it off the
// roster (promptGroups.ts replacedThreads), so a carrier filed elsewhere or tidied away left a false "failed".
//   delivered there: delivered here (the carrier's own report and check deliver the work);
//   still running there (or the hand-over still inside its settle time with nobody linked yet): waiting, never failed;
//   the carrier failed, was stopped or ended without delivering: the stage stays blocked, as before.
// Never marks anything delivered the facts don't show: `delivered` is the card's own rule, asked of the chain's last run.
// Pure: no Electron, no files (tests/handoverDelivery.test.mjs).

import type { AgentRun } from './types'
import { carriedFact, carriedOnWords, carrierOf, handedOverRun, settlingHandover, titleOf, type CarriedFact } from './carriedOn'

export type HandoverVerdict =
  | { state: 'delivered'; fact: CarriedFact; latest: AgentRun }
  | { state: 'running'; fact?: CarriedFact; latest?: AgentRun }
  | { state: 'failed' | 'cancelled'; fact: CarriedFact; latest: AgentRun }

// Still at it, or about to be again by itself: not ended, paused, or waiting out a usage limit Evani.App resumes.
const going = (r: AgentRun): boolean =>
  r.endedAt === undefined || !!r.paused || (r.end?.kind === 'failed' && r.end.failure === 'usage' && r.end.phase !== 'gaveUp')

// Undefined: not a hand-over, or one nobody carries on past its settle time (judged as before: it delivered nothing).
export function handoverVerdict(run: AgentRun, runs: readonly AgentRun[], now: number, delivered: (latest: AgentRun) => boolean): HandoverVerdict | undefined {
  if (!handedOverRun(run) || run.end?.kind === 'stopped') return undefined
  const fact = carriedFact(run, runs)
  if (!fact) return settlingHandover(run, now) ? { state: 'running' } : undefined
  const latest = runs.find((r) => r.id === fact.latest)
  if (!latest) return undefined
  if (going(latest)) return { state: 'running', fact, latest }
  // The chain's last run handed over too, and nobody carries that on yet: waiting while it settles, else not delivered.
  if (handedOverRun(latest)) return settlingHandover(latest, now) ? { state: 'running', fact, latest } : { state: 'failed', fact, latest }
  if (latest.end?.kind === 'stopped') return { state: 'cancelled', fact, latest }
  return fact.done && delivered(latest) ? { state: 'delivered', fact, latest } : { state: 'failed', fact, latest }
}

// ---- thread_fix_state (src/main/threadRepair.ts fixState; the decision: orchestratorUnstickCore.ts decideFixState) ----

// A helper that handed over but whose run never recorded its end, so it still reads "working", while another run carries
// its work on: the run its record or a `continues` link names, else a later run of the very same task (its start's task
// id). Only when that run started after the old one's last step (it has not moved since). Null: none of that holds.
export function handedToOf(run: AgentRun, runs: readonly AgentRun[]): { id: string; title: string; recorded: boolean } | null {
  if (run.endedAt !== undefined || !run.handedOver || run.archived) return null
  const task = run.start?.taskId
  const c = carrierOf(run, runs) ??
    runs.filter((r) => r.id !== run.id && !!task && r.start?.taskId === task && r.startedAt > run.startedAt).sort((a, b) => b.startedAt - a.startedAt)[0]
  if (!c || c.startedAt < Math.max(run.lastAt ?? 0, run.startedAt)) return null
  return { id: c.id, title: titleOf(c), recorded: run.carriedOnBy?.id === c.id || c.continues === run.id }
}

// Why an ended hand-over needs no repair: its carry-on chain delivered, so its request's delivery counts it as delivered.
export function settledHandover(run: AgentRun, runs: readonly AgentRun[], now: number, delivered: (latest: AgentRun) => boolean): string | null {
  if (run.endedAt === undefined) return null
  const v = handoverVerdict(run, runs, now, delivered)
  return v?.state === 'delivered'
    ? `it handed over and is ${carriedOnWords(v.fact)} (${v.latest.id}), which delivered, so its request's delivery counts it as delivered (it is not failed)`
    : null
}
