// Who holds a handed-over thread's work now, for everything addressed to it (src/shared/carriedOn.ts, done-when 4 of the
// 10 Nov hand-over fix): a restart or repair, a card's Try again, an agent message, the orchestrator's answer. It is the
// review fix's own answer (qqFixRouteCore.ts qqWorkHolder, used as it is), with the link a hand-over now records on the
// old run (AgentRun.carriedOnBy) counted as the carrier's link to it. Pure: tests/carriedOn.test.mjs.

import type { AgentRun } from '../shared/types'
import { carrierOf, handedOverRun, titleOf } from '../shared/carriedOn'
import { stopHolds } from '../shared/workerEnd'
import { fixRunOf, qqWorkHolder, type FixRun } from './qqFixRouteCore'

type HolderRun = Pick<AgentRun, 'id' | 'startedAt'> & Partial<Pick<AgentRun, 'task' | 'files' | 'endedAt' | 'archived' | 'handedOver' | 'continues' | 'carriedOnBy' | 'start' | 'end' | 'finishedElsewhere'>>

// The runs as qqWorkHolder reads them: a run named by another's carriedOnBy (with no link of its own) links to it, and a
// run that ended as a hand-over counts as handed over even when its flag was cleared.
export function holderRuns(runs: readonly HolderRun[]): FixRun[] {
  const carries = new Map<string, string>()
  for (const r of runs) if (r.carriedOnBy?.id && r.carriedOnBy.id !== r.id) carries.set(r.carriedOnBy.id, r.id)
  return runs.map((r) => {
    const fix = fixRunOf({ ...r, ...(!r.continues && carries.has(r.id) ? { continues: carries.get(r.id) } : {}) } as Parameters<typeof fixRunOf>[0])
    return r.endedAt !== undefined && !fix.handedOver && handedOverRun(r) ? { ...fix, handedOver: true } : fix
  })
}

// Who holds `id`'s work now: itself while it works or when nothing carries it on, else the run that carries it on (the
// newest of the chain still running first). Undefined: it handed over and nobody holds it yet.
export function workHolder(id: string, runs: readonly HolderRun[]): string | undefined {
  return qqWorkHolder(id, holderRuns(runs))
}

// A hand-over whose carrier was never recorded but is plain from the facts (a later run of the same task, or one
// carrying its thread on): that run's id, for thread_fix_state to record. Undefined: nothing to record.
export function unrecordedCarrier(run: HolderRun, runs: readonly HolderRun[]): string | undefined {
  if (run.archived || run.endedAt === undefined || !handedOverRun(run) || carrierOf(run, runs)) return undefined
  const holder = workHolder(run.id, runs)
  return holder && holder !== run.id ? holder : undefined
}

// The help card's Try again on a thread that handed over (workerResume.ts resumeTryAgain): it goes to the thread that holds
// the work now, never to the old helper. `go`: that holder failed too, so its own Try again runs (its checks as usual).
// `say`: the holder is working, finished or stopped, so nothing is started (a Stop holds: ORCH-30, stopHold.ts; a stopped
// holder is never woken from here, and its work is not handed back to the old helper either). Null: not handed over, or
// nobody carries it on, so the old thread's own Try again goes ahead as before.
export type TryAgainTarget = { go: string } | { say: string } | null
export function tryAgainTarget(run: HolderRun, runs: readonly HolderRun[]): TryAgainTarget {
  if (!handedOverRun(run)) return null
  const holder = workHolder(run.id, runs)
  if (holder === run.id) return null
  // A stopped carrier holds nothing for workHolder, but it is still the one that carried the work on.
  const h = holder ? runs.find((r) => r.id === holder) : carrierOf(run, runs)
  if (!h || h.id === run.id) return null
  if (h.end?.kind === 'failed') return { go: h.id }
  const by = `It handed over and is carried on by “${titleOf(h)}”`
  if (stopHolds(h)) return { say: `${by}, which was stopped on purpose, so Try again started nothing.` }
  if (h.endedAt !== undefined && !h.end) return { say: `${by}, which already finished its work, so nothing was started twice.` }
  return { say: `${by}, which holds its work now, so nothing was started twice.` }
}
