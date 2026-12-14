// A hand-over is a state, not an ending (the 9–10 Nov 2026 false alarms, review cause 1: B-R13, B-R6, P1-R37, B4-R1,
// B4-R13, B4-R14, P2-R45, P2-R46, CT-R1). When a helper's memory fills it hands over and a fresh worker carries its task
// on. The fresh run names the old one (`continues`, which folds both into one thread: threadChain.ts groupThreads), and
// the old run records who carries it on (`carriedOnBy`, written by activity.ts recordCarriedOn whenever a link is made).
// With either, the old thread reads "Carried on by …": never stuck, unfinished, failed or needing help, no thread-check
// or needs-help notice, no help card, no "resume". Without one yet it reads "waiting to be carried on" for
// HANDOVER_SETTLE_MS (the hand-over notice reached the orchestrator 7–25 minutes late on 10 Nov), and only after that is
// it judged as before (the orchestrator is asked, then the owner after the repair ladder).
// Pure: no Electron, no files (tests/carriedOn.test.mjs).

import type { AgentRun } from './types'
import { linkIds } from './threadChain'
import { tabMayWake } from './tabHelper'

export type CarriedOnHow = 'start' | 'relink' | 'orchestrator' | 'tab' | 'app'
export interface CarriedOnBy {
  id: string // the run that carries its work on
  at: number // when the link was recorded
  how: CarriedOnHow // who linked it: a start that named it, a relink, the orchestrator by hand, a tab, Evani.App itself
}

// How long a hand-over with no continuation waits, calm, before it is looked at as unfinished. 30 minutes: on 10 Nov the
// hand-over notice reached the orchestrator 10–25 minutes after the helper handed over.
export const HANDOVER_SETTLE_MS = 30 * 60_000

// The labels childProgress gives (src/shared/promptGroups.ts), and their place in the job record (jobCore.ts LEGACY_LABELS).
export const CARRIED_ON_LABEL = 'carried on'
export const WAITING_CARRY_LABEL = 'waiting to be carried on'

type HandRun = Pick<AgentRun, 'id' | 'startedAt'> & Partial<Pick<AgentRun, 'task' | 'endedAt' | 'handedOver' | 'continues' | 'carriedOnBy' | 'end' | 'finishedElsewhere' | 'archived'>>

// It handed its job over (its memory filled, a pause, a switch): flagged, ended as an unfinished hand-over, or handed on
// to the orchestrator.
export const handedOverRun = (r: Partial<Pick<AgentRun, 'handedOver' | 'end' | 'finishedElsewhere'>>): boolean =>
  !!r.handedOver || (r.end?.kind === 'failed' && r.end.failure === 'unfinished_handover') || r.finishedElsewhere?.by === 'handedOn'

// When it handed over, as best known: the hand-on, its hand-over end, else its end.
export const handedOverAt = (r: Partial<Pick<AgentRun, 'endedAt' | 'end' | 'finishedElsewhere' | 'startedAt'>>): number =>
  r.finishedElsewhere?.by === 'handedOn' ? r.finishedElsewhere.at : r.end?.failure === 'unfinished_handover' ? r.end.at || r.endedAt || 0 : r.endedAt ?? r.startedAt ?? 0

// Build once for a single overview. Keep the same first-match and newest-start
// tie rules as a direct lookup. A later refresh always gets fresh links.
export function carryIndex<R extends HandRun>(runs: readonly R[]) {
  const byId = new Map<string, R>()
  const next = new Map<string, R>()
  const prior = new Map<string, R>()
  for (const r of runs) {
    if (!byId.has(r.id)) byId.set(r.id, r)
    const to = r.carriedOnBy?.id
    if (to && to !== r.id && !prior.has(to)) prior.set(to, r)
    if (!r.continues || r.id === r.continues) continue
    const last = next.get(r.continues)
    if (!last || r.startedAt > last.startedAt) next.set(r.continues, r)
  }
  return { byId, next, prior }
}
type CarryIndex<R extends HandRun> = ReturnType<typeof carryIndex<R>>

// The run that carries this one on: the one its own record names, else the newest run whose link names it. A run
// working again itself (woken or resumed on purpose) carries itself: undefined.
export function carrierOf<R extends HandRun>(run: R, runs: readonly R[], index?: CarryIndex<R>): R | undefined {
  if (run.endedAt === undefined && !run.handedOver) return undefined
  if (index) {
    const id = run.carriedOnBy?.id
    return (id && id !== run.id ? index.byId.get(id) : undefined) ?? index.next.get(run.id)
  }
  const named = run.carriedOnBy?.id && run.carriedOnBy.id !== run.id ? runs.find((r) => r.id === run.carriedOnBy!.id) : undefined
  if (named) return named
  return runs.filter((r) => r.id !== run.id && r.continues === run.id).sort((a, b) => b.startedAt - a.startedAt)[0]
}

// Replaced: a worker started after this one's own (last) start carries its job on (it `continues` this one, or this one
// names it as its carrier), whatever this one's own record says, ended or not. A run woken or resumed on purpose after
// its carrier started (SubagentStart moves its start and drops carriedOnBy) carries itself again: not replaced. The
// newest such carrier, or undefined. 2026-11-13 (ChimpDuty): a fresh restart's old worker lost its end record after an
// app restart and, with nothing else saying it was replaced, read as running and raised the stall alarm for hours; every
// "is it running?" judge (the stall watch, thread_edit healthy, thread_fix_state, the restart's take-back) asks this.
export function replacedBy<R extends HandRun>(run: R, runs: readonly R[]): R | undefined {
  const later = runs.filter((r) => r.id !== run.id && r.startedAt >= run.startedAt && (r.continues === run.id || run.carriedOnBy?.id === r.id))
  return later.sort((a, b) => b.startedAt - a.startedAt)[0]
}

// The chain's latest worker, following each carrier on from `run` (itself when nothing carries it on).
export function chainLatest<R extends HandRun>(run: R, runs: readonly R[], index?: CarryIndex<R>): R {
  let at = run
  const seen = new Set([run.id])
  for (let next = carrierOf(at, runs, index); next && !seen.has(next.id) && seen.size < 50; next = carrierOf(at, runs, index)) {
    seen.add(next.id)
    at = next
  }
  return at
}

// A worker that has finished for good: ended, not handed over itself, not failed or stopped.
const finished = (r: HandRun): boolean => r.endedAt !== undefined && !handedOverRun(r) && r.end?.kind !== 'failed' && r.end?.kind !== 'stopped'

export interface CarriedFact { id: string; title: string; done: boolean; latest: string }

// What childProgress and the thread tools read: who carries an ended run on (its title), and whether the chain's last
// worker has finished. Undefined: nobody carries it on (or it works again itself).
export function carriedFact<R extends HandRun>(run: R, runs: readonly R[], index?: CarryIndex<R>): CarriedFact | undefined {
  const by = carrierOf(run, runs, index)
  if (!by) return undefined
  const latest = chainLatest(run, runs, index)
  return { id: by.id, title: titleOf(by), done: finished(latest), latest: latest.id }
}

// A hand-over that nobody carries on yet, still inside its settle time: calm, "waiting to be carried on". A hand-over
// that never reached its orchestrator waits for you as before (workerEndCore.ts undelivered), so it never settles here.
export function settlingHandover(run: HandRun, now: number, undeliveredWhy?: string): boolean {
  if (run.endedAt === undefined && !run.handedOver) return false
  if (!handedOverRun(run) || run.end?.kind === 'stopped') return false
  if (undeliveredWhy && run.end?.reason === undeliveredWhy) return false
  return now - handedOverAt(run) < HANDOVER_SETTLE_MS
}

// An old hand-over that is history, not work running now (the 6 and 10 Nov 2026 idle-project wakes, ORCH-32): it raises
// no stuck alarm and opens no orchestrator turn. Without this an ended hand-over that nobody linked (no `end`, no
// `finishedElsewhere`) counted as working for ever (workerEnd.ts awaitingCarryOn), so its row read Stuck and the stuck
// sweep woke an idle project's orchestrator about leftovers of a job the owner had stopped. Why, or null (still live):
//   carried: a later run carries it on (its link, or one that `continues` it);
//   stopped: a run of the same task or job was stopped after it handed over (the owner or orchestrator stopped the work);
//   replaced: a later run took the same task (same task id or the same words);
//   old: LEFTOVER_AFTER_MS have passed since it handed over and nothing carried it on.
// Only for an ended run that handed over; a run that works again (woken, resumed) is never one.
export const LEFTOVER_AFTER_MS = 3 * 60 * 60_000 // threadCheckCore.ts NO_REPORT_WINDOW_MS: older is history
export type LeftoverWhy = 'carried' | 'stopped' | 'replaced' | 'old'
type LeftRun = HandRun & Partial<Pick<AgentRun, 'workerModelJob' | 'qqTaskId' | 'start'>>
const words = (s: string | undefined): string => String(s ?? '').replace(/\s+/g, ' ').trim().toLowerCase()

export function handoverLeftover<R extends LeftRun>(run: R, runs: readonly R[], now: number): LeftoverWhy | null {
  if (run.endedAt === undefined || !handedOverRun(run)) return null
  if (carrierOf(run, runs)) return 'carried'
  const at = handedOverAt(run)
  const task = words(run.task)
  const sameTask = (r: R): boolean =>
    r.id !== run.id && ((!!run.start?.taskId && r.start?.taskId === run.start.taskId) || (!!run.qqTaskId && r.qqTaskId === run.qqTaskId) || (!!task && words(r.task) === task))
  const sameJob = (r: R): boolean => sameTask(r) || (!!run.workerModelJob && r.id !== run.id && r.workerModelJob === run.workerModelJob)
  if (runs.some((r) => sameJob(r) && r.end?.kind === 'stopped' && (r.end.at || r.endedAt || 0) >= at)) return 'stopped'
  if (runs.some((r) => sameTask(r) && r.startedAt > at)) return 'replaced'
  return now - at >= LEFTOVER_AFTER_MS ? 'old' : null
}

const clip = (s: string, n: number): string => (s.length > n ? `${s.slice(0, n - 1)}…` : s)
export const titleOf = (r: Partial<Pick<AgentRun, 'task' | 'id'>>): string => clip(String(r.task ?? r.id ?? 'a fresh worker').replace(/\s+/g, ' ').trim() || 'a fresh worker', 80)

// In plain words, for its row, list_threads and get_thread: "carried on by “Fix the login page”", and once the chain's
// last worker finished "finished: carried on by “…”".
export const carriedOnWords = (f: Pick<CarriedFact, 'title' | 'done'>): string => `${f.done ? 'finished: ' : ''}carried on by “${f.title}”`
export const carriesOnWords = (title: string): string => `carries on “${clip(title, 80)}”`
export const WAITING_CARRY_WORDS = 'It handed over; waiting for a fresh worker to carry it on.'

// A start's brief that names the exact id of a run in the project that handed over and nobody carries on yet: the run
// it carries on (the newest such run named). The orchestrator's carry-on often only names the old helper in its words
// ("carry on a1b2c3…'s task"), with no tag or link line (P1-R37): that names it all the same, but only when it is the one
// worker of the project the brief names. A brief naming several workers' ids describes them (a fault, a review, a
// sibling job: 11 Nov 2026) and carries none of them on; it is a new job of its own.
export function namedHandover<R extends HandRun>(prompt: string | null | undefined, runs: readonly R[], newId: string): R | undefined {
  const text = String(prompt ?? '')
  if (!text) return undefined
  const mentioned = runs.filter((r) => r.id !== newId && r.id.length >= 8 && named(text, r.id))
  if (mentioned.length !== 1) return undefined
  const taken = new Set(runs.flatMap((r) => (r.continues && r.id !== newId ? [r.continues] : [])))
  return mentioned.find((r) => !r.archived && !taken.has(r.id) && !r.carriedOnBy && handedOverRun(r))
}
const named = (text: string, id: string): boolean => new RegExp(`(?:^|[^A-Za-z0-9_-])${id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![A-Za-z0-9_-])`).test(text)

// A brief that reads as a carry-on: it says it carries on, takes over or continues another worker's task, or names an
// old helper. When such a start links to nothing, its start reply says so (unlinkedCarryOnNote).
export const CARRY_ON_WORDS = /\b(?:carr(?:y|ies|ying) on|tak(?:e|es|ing) over|continu(?:e|es|ing)) (?:the |its |a |this )?(?:task|job|work|thread|helper|worker)\b|\bhand(?:ed)?[- ]?over\b|\bprevious (?:helper|worker)\b/i
export const unlinkedCarryOnNote = (task: string): string =>
  `Evani.App could not tell which thread the worker you just started ("${clip(task, 80)}") carries on, so it is a new thread of its own. ` +
  'If it carries on a helper that handed over, record it with thread_edit on the old thread (id: the old thread, carried_on: the new worker\'s id), so the old one reads "carried on" and raises no alarms.'

// ---- One carrier at a time (10 Nov 2026, Evani.Dev columns 68, 69, 71) ----
// A tab's column author handed over and two fresh workers started for it minutes apart: the orchestrator's carry-on
// (task: <old id>) and the tab's own restart. Neither start could see the other, and the later one, linked onto the
// first while it still ran, took that one's messages (agentHubCore.ts heads). Every start that carries a run on asks
// first whether a worker already carries it on now; a second is refused, whichever comes first.

type LiveRun = HandRun & Partial<Pick<AgentRun, 'paused' | 'tabHelper' | 'endedHow'>>

// Working now, or about to again by itself: not ended, paused, or waiting out a usage limit Evani.App will resume. A run
// that handed over is never live (its carrier is).
export const liveRun = (r: LiveRun): boolean =>
  !r.archived && !handedOverRun(r) && (r.endedAt === undefined || !!r.paused || (r.end?.kind === 'failed' && r.end.failure === 'usage' && r.end.phase !== 'gaveUp'))

// The live worker that carries `targetId` on now: the newest live run reached from it through the runs that continue it
// and its recorded carriers (never the target itself). Undefined: nobody carries it on now.
export function liveCarrierOf<R extends LiveRun>(targetId: string, runs: readonly R[]): R | undefined {
  const seen = new Set<string>([targetId])
  const live: R[] = []
  let edge = [targetId]
  for (let depth = 0; edge.length && depth < 20; depth++) {
    const next: string[] = []
    for (const id of edge) {
      const at = runs.find((r) => r.id === id)
      const kids = runs.filter((r) => r.continues === id || (!!at?.carriedOnBy && r.id === at.carriedOnBy.id))
      for (const k of kids) {
        if (seen.has(k.id)) continue
        seen.add(k.id)
        if (liveRun(k)) live.push(k)
        next.push(k.id)
      }
    }
    edge = next
  }
  return live.sort((a, b) => b.startedAt - a.startedAt)[0]
}

// ---- A custom tab's helper, carried on (11 Nov 2026, Evani.Dev Evani.commons columns 68 and 76) ----
// A tab keeps the id of the helper it started. Whatever path carries that helper's thread on (the tab's own wake, a memory
// hand-over, a usage-limit move, a restart pick-up, the orchestrator's carry-on), Threads records the link: the new run's
// `continues`, or the old run's `carriedOnBy`. These two read it both ways, so a tab follows its helper through any of them
// (src/main/tabAbilitiesCore.ts followCarrier and recOf). Before, the tab learned a carrier only from its own wake's answer,
// so a carrier any other path started was never heard: ten quiet minutes on the old id, then the tab's watchdog stopped it.

// The runs `runId` carries on, nearest first: the run it continues and any run that names it as its carrier, followed back
// (A carried on by B, then by C: read from C gives [B, A]).
export function carriedFromOf<R extends HandRun>(runId: string, runs: readonly R[]): string[] {
  const out: string[] = []
  const seen = new Set<string>([runId])
  let edge = [runId]
  for (let depth = 0; edge.length && depth < 20; depth++) {
    const next: string[] = []
    for (const id of edge) {
      const at = runs.find((r) => r.id === id)
      const back = [...(at?.continues ? [at.continues] : []), ...runs.filter((r) => r.carriedOnBy?.id === id).map((r) => r.id)]
      for (const b of back) {
        if (seen.has(b)) continue
        seen.add(b)
        out.push(b)
        next.push(b)
      }
    }
    edge = next
  }
  return out
}

// The worker carrying `runId` on now, when another one does: the newest live carrier (liveCarrierOf), else the chain's last
// worker (it has ended too). Undefined: nobody carries it on, or the run works again itself (woken in its own conversation).
export function currentCarrierOf<R extends LiveRun>(runId: string, runs: readonly R[]): R | undefined {
  const run = runs.find((r) => r.id === runId)
  if (!run) return undefined
  if (run.endedAt === undefined && liveRun(run)) return undefined
  const live = liveCarrierOf(runId, runs)
  if (live) return live
  const latest = chainLatest(run, runs)
  return latest.id !== run.id ? latest : undefined
}

// A tab's helper that handed over and that its tab restarts itself (its tab may still wake it), inside the settle time:
// the orchestrator does not carry it on, or two authors would work one column. After HANDOVER_SETTLE_MS with nobody
// carrying it on, a carry-on is allowed (the tab may have gone quiet).
export function tabRestartsIt<R extends LiveRun>(run: R, runs: readonly R[], now: number): boolean {
  if (!tabMayWake(run as Parameters<typeof tabMayWake>[0]) || carrierOf(run, runs)) return false
  if (run.endedAt === undefined && !run.handedOver) return true // still in its turn: its tab drives it
  return now - handedOverAt(run) < HANDOVER_SETTLE_MS
}

// The hand-over notice for a tab's helper (addinsControl.ts): its tab restarts it, so the orchestrator is not invited
// to carry it on (a carry-on is refused inside the settle time: secondStartRefusal).
export const tabHandoverMessage = (label: string, o: { agentId: string; worker: string; task: string }): string =>
  `${label} The worker ${o.agentId} ("${titleOf({ task: o.task })}", ${o.worker}) is a helper of a custom tab; its memory was very long, so it handed over. ` +
  'Its tab starts its replacement itself: do not carry it on (a carry-on is refused, so two authors never work one column). ' +
  `Only if nothing has carried it on ${Math.round(HANDOVER_SETTLE_MS / 60_000)} minutes after it handed over is a carry-on allowed. Nothing to do now.`

const short = (id: string): string => (id.length > 12 ? `${id.slice(0, 12)}…` : id)
export const carriedNowRefusal = (target: Pick<AgentRun, 'id'>, by: Pick<AgentRun, 'id'> & Partial<Pick<AgentRun, 'task'>>): string =>
  `Nothing was started: ${by.id} (“${titleOf(by)}”) already carries on ${short(target.id)}'s work and is still at it (running, paused or waiting out a usage limit). ` +
  `Message it (ask_orchestrator with to: "${by.id}") or wait for its report; one worker carries a thread on at a time.`
export const tabRestartsRefusal = (target: Pick<AgentRun, 'id'> & Partial<Pick<AgentRun, 'task'>>): string =>
  `Nothing was started: ${target.id} (“${titleOf(target)}”) is a helper of a custom tab, and its tab starts its replacement itself. ` +
  `Leave it to the tab; if nothing has carried it on ${Math.round(HANDOVER_SETTLE_MS / 60_000)} minutes after it handed over, a carry-on is allowed.`

// The run a start carries on, and only that one (11 Nov 2026: two disk clean-up helpers of one request handed over at
// once, and each carry-on was refused naming the OTHER job's carrier; then a brand-new job was refused the same way).
// Cause: this used to add every handed-over run whose id appeared anywhere in a brief that merely sounded like a
// carry-on ("handed over", "carry on"), so a brief that mentioned another task's worker, quoted a hand-over note naming
// a sibling, or described a fault with worker ids in it was checked against that other task's chain. Only an explicit
// carry-on counts now: a tab's replacement (`continues`), the start's `task` naming a run, or its link (the
// `<continue previous_id>` reference, `previousId`, else the brief's outermost link line, the same one activity.ts
// linkFor links). An id in the brief's prose never does; such a start is a new job (activity.ts may still link a
// brief that unmistakably carries on one helper: namedHandover). Each target is checked along its own chain only.
export function carryTargets<R extends HandRun>(o: { prompt?: string | null; task?: string | null; continues?: string | null; previousId?: string | null }, runs: readonly R[]): string[] {
  const known = (id: string | null | undefined): id is string => !!id && runs.some((r) => r.id === id)
  if (o.continues) return [o.continues]
  const ids = new Set<string>()
  const task = String(o.task ?? '').trim()
  if (known(task)) ids.add(task)
  const link = [o.previousId ?? undefined, ...linkIds(o.prompt)].find(known)
  if (link) ids.add(link)
  return [...ids]
}

// Why this start must not run, or null: a worker already carries its target on and still runs (whichever start came
// first), the target itself still works (a tab's replacement), or a tab restarts its own helper (the orchestrator's).
export function secondStartRefusal<R extends LiveRun>(o: { prompt?: string | null; task?: string | null; continues?: string | null; previousId?: string | null }, runs: readonly R[], now: number): string | null {
  for (const id of carryTargets(o, runs)) {
    const target = runs.find((r) => r.id === id)!
    if (o.continues && liveRun(target) && target.endedAt === undefined) return `Nothing was started: ${target.id} (“${titleOf(target)}”) is still running. Wake it or wait for it; one worker carries a thread on at a time.`
    const by = liveCarrierOf(id, runs)
    if (by) return carriedNowRefusal(target, by)
    if (!o.continues && tabRestartsIt(target, runs, now)) return tabRestartsRefusal(target)
  }
  return null
}
