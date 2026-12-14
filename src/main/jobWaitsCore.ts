// Stage 5 S1: the wait desk (docs/refactor/stage5-job-core.md 2.4, 2.5, 10.4 S1). Pure apart from what it is given
// (no Electron, no files): src/main/jobWaits.ts wires it; tests/jobWaits.test.mjs drives it with stand-ins.
//
// Each wait is recorded by the part of Evani.App that made the helper wait, read from that part's own record when it
// changes (never from a label or a reason line):
//   a card of yours         the card desk's list (ask_user, permission, held write, publish, key, sign-in, paid model …)
//                           raised by the helper; or the orchestrator's decision card for the helper's request when its
//                           blocked step says it waits for your decision (the owner's live example: the helper told
//                           the orchestrator, which raised one card for the job)
//   a permission prompt     activity.waiting (a permission or a held write with no card yet)
//   a blocked step          plan_update's own words, when they name something to wait for (jobWaits.ts waitFromWords)
//   other work              the dependency wait (AgentRun.waitingFor) while what it names is unfinished
//   usage                   its end waiting for usage, or the usage pause holding its project
//   the update              Restart & update / Pause all and quit holding it (the update gate)
//   a review                its QQ review sent and not yet started
// Each ends by its own resolver (jobCore RESOLVER), read from the same records: the card answered (or your message to
// the thread), the work finished, usage back, Evani.App started again, the review started or came back, the connection
// back, the device's queue left. A blocked step whose wait ended is lifted (blocked → active), as a dependency wait's is.
//
// Carrying on (with the switch on, when its helper's session ended while it waited), by the path that already exists
// for that kind, so nothing is started twice:
//   own-card    your answer reaches the helper as today (in its call, or as a message to its thread)
//   other-card  the orchestrator who raised the card has your answer and carries it on
//   arrived     a blocked step's wait ended (usage, the update, a review, the internet, a device): Evani.App carries it
//               on itself, "Resumed after …", with no try counted (workerEndCore.ts waitEnded)
//   native      a dependency, usage end, update gate or review wait: its own path carries it on, as today
//
// One wait at a time per helper, the first that holds in the order above; a change of what it waits for replaces the
// wait in place (never an "ended" in between, so nothing resumes by mistake). Only a thread's latest helper waits.

import type { AgentRun } from '../shared/types'
import type { AskRequest } from '../shared/askUser'
import type { WaitFor } from '../shared/jobCore'
import { groupThreads } from '../shared/threadChain'
import { blockedStep } from '../shared/stepBlock'
import { createWaitIndex, waitTitle } from '../shared/dependencyWait'
import { researchFinished } from '../shared/researchDelivered'
import { asToday, cardAbout, heldWait, waitEndedWords, waitFromWords, waitLine, type RunWait, type WaitEndedMark, type WaitMode, type WaitSource } from '../shared/jobWaits'

export type DeskMode = 'off' | WaitMode
export type EndHow = 'own-card' | 'other-card' | 'arrived' | 'native'

export interface WaitDeskFacts {
  runs: readonly AgentRun[]
  asks: readonly AskRequest[] // the project's cards (any state)
  waiting: readonly { agentId: string; kind?: string; text?: string }[] // activity.waiting: permission prompts, held writes
  usage: { account?: string; label?: string; resetsAt?: number; phase?: string } | null // the usage pause holding the project
  updateHeld(runId: string): boolean // Restart & update (or Pause all and quit, or a step refused while an update waits) holds it
  startedAt: number // when this Evani.App started (an update wait from before has ended: it started again)
  online?: boolean // the PC can reach the internet (unknown: treated as online)
  ownerSaid?(runId: string, since: number): boolean // you wrote to this helper's thread since then (your typed answer)
  reviewPending?(run: AgentRun): boolean // its request's shared review, or its own, is still due
  deviceQueued?: boolean // its project waits in a test device's queue
  // Stage 5 S4 (S2's carry-over): the device this helper waits for in its project's queue (its request_device answered
  // "queued"), or null; it ends when the project is granted the device (src/main/deviceQueueHook.ts).
  deviceWaitOf?(runId: string): string | null
  // Stage 5b C2: a shared file it waits for (its files_reserve call waiting, or its task's turn in the file's queue
  // after its session ended); null: none.
  fileWait?(run: AgentRun): WaitFor | null
}

export interface Wanted { for: WaitFor; by: WaitSource; since?: number }

const clip = (s: unknown, n: number): string => {
  const t = String(s ?? '').replace(/\s+/g, ' ').trim()
  return t.length > n ? `${t.slice(0, n - 1).trimEnd()}…` : t
}
const pendingCard = (a: AskRequest): boolean => a.state === 'pending' && !a.fyi && !a.holding && cardAbout(a.source) !== null
const QUESTION_SOURCES = new Set<string | undefined>(['ask', 'question', undefined])

// The orchestrator's open decision card for this helper's request (the owner's live example: the helper told the
// orchestrator, which raised one card for the job). The oldest, so several helpers waiting on one decision share it.
export function requestCardFor(run: Pick<AgentRun, 'submittedRequest' | 'start'>, asks: readonly AskRequest[]): AskRequest | undefined {
  const sid = (run.start?.mode === 'on' ? run.start.request?.submissionId : undefined) ?? run.submittedRequest?.submissionId
  if (!sid) return undefined
  return asks
    .filter((a) => pendingCard(a) && a.agentId === 'orchestrator' && QUESTION_SOURCES.has(a.source) && (a.submittedRequest?.submissionId === sid || a.promptStage?.request.submissionId === sid))
    .sort((x, y) => x.createdAt - y.createdAt)[0]
}

// A blocked step's wait (what planControl.ts records at once), with the request's decision card linked for a wait for you.
export function stepWait(run: Pick<AgentRun, 'submittedRequest' | 'start'>, why: string | undefined, asks: readonly AskRequest[]): WaitFor | null {
  const w = waitFromWords(why)
  if (!w) return null
  if (w.kind === 'you') {
    const card = requestCardFor(run, asks)
    if (card) return { kind: 'you', about: w.about, question: clip(card.question || w.question, 300), cardId: card.id }
  }
  return w
}

// A blocked step's own words (or, for an older saved end, its blocked end's reason).
export const stepWhy = (run: Pick<AgentRun, 'plan' | 'end'>): string => blockedStep(run.plan)?.why || (run.end?.failure === 'blocked' ? run.end.reason : '')

// Has a blocked step's wait ended by its own resolver (jobCore RESOLVER)? `have`: the wait as recorded.
function stepWaitEnded(w: WaitFor, have: RunWait | undefined, run: AgentRun, f: WaitDeskFacts): boolean {
  const since = have?.since ?? Infinity
  const stepAt = run.plan?.updatedAt
  switch (w.kind) {
    case 'you': {
      // The card it was linked to was answered (or settled), a card of its own was answered since it began waiting, or
      // you wrote to its thread since then.
      const cardId = w.cardId ?? (have?.for.kind === 'you' ? have.for.cardId : undefined)
      const card = cardId ? f.asks.find((a) => a.id === cardId) : undefined
      if (card && card.state !== 'pending') return true
      if (f.asks.some((a) => a.agentId === run.id && a.state !== 'pending' && cardAbout(a.source) !== null && (a.answeredAt ?? a.updatedAt ?? 0) >= since)) return true
      return !!have && !!f.ownerSaid?.(run.id, since)
    }
    case 'usage': return !f.usage
    case 'update': return (have?.since ?? stepAt ?? Infinity) < f.startedAt
    case 'review': return f.reviewPending ? !f.reviewPending(run) : false
    case 'internet': return f.online !== false
    case 'device': return !f.deviceQueued
    default: return false
  }
}

interface Ctx { heads: ReadonlySet<string>; deps: ReturnType<typeof createWaitIndex> }
function context(runs: readonly AgentRun[]): Ctx {
  const groups = groupThreads([...runs])
  // The dependency index on the runs as today's code sees them (no recorded wait read), so a recorded wait never
  // stands in for the other work it names.
  return { heads: new Set(groups.map((g) => g.head.id)), deps: createWaitIndex(runs.map(asToday)) }
}

// What this helper waits for now, from each producer's own record; null: nothing (it works, or it is finished).
export function wantedWait(run: AgentRun, f: WaitDeskFacts, ctx: Ctx = context(f.runs)): Wanted | null {
  if (run.archived || run.resolved || (run.end?.kind === 'stopped' && !run.end.restored)) return null
  if (!ctx.heads.has(run.id) || researchFinished(run)) return null
  // A card of its own waiting on you (its oldest).
  const own = f.asks.filter((a) => pendingCard(a) && a.agentId === run.id).sort((x, y) => x.createdAt - y.createdAt)[0]
  if (own) return { for: { kind: 'you', about: cardAbout(own.source) ?? 'choice', question: clip(own.question || own.original?.question, 300), cardId: own.id }, by: 'card', since: own.createdAt }
  // A permission prompt or a held write with no card yet.
  const prompt = f.waiting.find((w) => w.agentId === run.id)
  if (prompt) return { for: { kind: 'you', about: prompt.kind === 'blocked' ? 'folder-write' : 'permission', question: clip(prompt.text || 'a permission it asked for', 300) }, by: 'card' }
  // Other work it named (or that was matched) as what it waits for, while that is unfinished: before its words, which
  // may read like something else ("waiting for the login API" reads like a sign-in).
  if (run.waitingFor) {
    const on = ctx.deps.targetsOf(run)
    if (on.length) return { for: { kind: 'task', taskId: on[0].id, title: waitTitle(on[0]), ...(on.length > 1 ? { more: on.length - 1 } : {}) }, by: 'dependency', since: run.waitingFor.since }
  }
  // A shared file another task holds (files_reserve with wait: the file record's own queue, Stage 5b C2).
  const file = f.fileWait?.(run)
  if (file) return { for: file, by: 'slot', since: run.wait?.for.kind === 'slot' ? run.wait.since : undefined }
  // A blocked step whose own words name what it waits for, until that wait's resolver fires.
  // (A step whose wait was matched to other work is that wait: its words aren't read again as something else.)
  const step = run.waitingFor?.by === 'step' ? null : blockedStep(run.plan)
  if (step) {
    const w = stepWait(run, stepWhy(run), f.asks)
    const have = w && run.wait?.for.kind === w.kind ? run.wait : undefined
    // A wait for you keeps the card it was linked to (its answer is what ends it), even once the card is answered.
    const linked = w?.kind === 'you' && !w.cardId && have?.for.kind === 'you' && have.for.cardId ? { ...w, cardId: have.for.cardId, question: have.for.question } : w
    // Its wait already ended since the step was last marked (the step is lifted with the switch on; in the shadow it
    // stays as today's code left it): one wait per marking, never begun again.
    const endedSince = !!w && run.waitEnded?.kind === w.kind && run.waitEnded.at >= (run.plan?.updatedAt ?? 0)
    if (linked && !endedSince && !stepWaitEnded(linked, have, run, f)) return { for: linked, by: 'step', since: have?.since ?? run.plan?.updatedAt }
  }
  // A test device's queue: its project asked for a device and waits for its turn.
  const device = f.deviceWaitOf?.(run.id)
  if (device) return { for: { kind: 'device', device }, by: 'device', since: run.wait?.for.kind === 'device' ? run.wait.since : undefined }
  // Usage: its end waits for usage, or the usage pause holds its project while its work is stopped there.
  if (run.end?.kind === 'failed' && run.end.phase === 'waitingUsage') return { for: { kind: 'usage', ...(run.account ? { account: run.account } : {}), ...(run.end.until ? { resetsAt: run.end.until } : {}) }, by: 'usage' }
  if (f.usage && f.usage.phase === 'paused' && (!run.endedAt || run.end?.kind === 'failed')) return { for: { kind: 'usage', ...(f.usage.label || f.usage.account ? { account: f.usage.label || f.usage.account } : {}), ...(f.usage.resetsAt ? { resetsAt: f.usage.resetsAt } : {}) }, by: 'usage' }
  // The update holds it: work still going, paused or cut off for it, or already waiting for it as its turn ended; never
  // work that had finished before the update came (Stage 5 S8's readiness review, 2026-10-29: the 15:04 pause for
  // Restart & update read 600-odd finished jobs, today's "review", as "Waiting for the update").
  const held = !run.endedAt || !!run.paused || run.endedHow === 'interrupted' || run.endedHow === 'closed' || run.wait?.for.kind === 'update'
  if (held && f.updateHeld(run.id)) return { for: { kind: 'update', why: 'update' }, by: 'update' }
  // Its review was sent and hasn't started.
  if (run.qq?.stage === 'sent') return { for: { kind: 'review', why: 'its review is queued' }, by: 'review', since: run.qq.since }
  return null
}

const sameDetails = (a: WaitFor, b: WaitFor): boolean => JSON.stringify(a) === JSON.stringify(b)

export interface WaitDeskDeps {
  now(): number
  mode(): DeskMode
  facts(projectId: string): WaitDeskFacts | null
  // Save the run's wait (undefined: none) and, when a wait ended, what arrived.
  setWait(projectId: string, runId: string, change: { wait?: RunWait; waitEnded?: WaitEndedMark }): void
  // The job record's events (wait.began / wait.ended), in plain words.
  record?(projectId: string, run: AgentRun, kind: 'began' | 'ended', w: RunWait, text: string): void
  // A blocked step's wait ended: its step goes back to active (as a dependency wait's does).
  liftStep?(projectId: string, runId: string): void
  // A wait ended, the switch is on and its helper's session ended while it waited: carry it on (the resume runner).
  ended?(projectId: string, run: AgentRun, w: RunWait, how: EndHow, words: string): void
  // The step's own invariant broke (a waiting task was counted as a try, a check-in or a repair): trip the switch.
  trip?(why: string): void
  log?(line: string): void
}

export interface ReconcileResult { began: number; ended: number; changed: number }

// How a wait's end reaches the helper (see the top of this file).
export function howEnded(run: Pick<AgentRun, 'id'>, w: RunWait, asks: readonly AskRequest[]): EndHow {
  if (w.for.kind === 'you') {
    const card = w.for.cardId ? asks.find((a) => a.id === (w.for as { cardId?: string }).cardId) : undefined
    return card && card.agentId !== run.id ? 'other-card' : 'own-card'
  }
  // A blocked step's wait, or a device's queue (S4), or a shared file's queue (C2): Evani.App carries it on itself when it ends.
  return w.by === 'step' || w.by === 'device' || fileSlot(w) ? 'arrived' : 'native'
}

// A wait for a shared file (Stage 5b C2): when it ends, the file is held for the task, and Evani.App carries the task on
// itself (a helper whose session ended while it waited is picked back up: "Resumed: the slot is free").
const fileSlot = (w: RunWait): boolean => w.by === 'slot' && w.for.kind === 'slot' && w.for.what === 'file'

// A waiting task counted as a try, a check-in or a repair since its wait began (design 10.1's example watch).
export function counted(run: AgentRun, w: RunWait): string | null {
  const rec = run.recovery
  // (The orchestrator's own thread_edit cant_fix is its choice, not a count: only the desk's automatic ask is.)
  if (rec && rec.state === 'trying' && (rec.askedAt ?? 0) > w.since) return 'the repair desk took a waiting task on'
  const e = run.end
  if (e?.kind === 'failed' && !e.afterWait && !e.heldFor && (e.phase === 'resuming' || e.phase === 'scheduled') && (e.sentAt ?? e.nextAt ?? 0) > w.since && w.for.kind === 'you') return 'a task waiting for you was given a try'
  return null
}

export function createWaitDesk(d: WaitDeskDeps) {
  function reconcile(projectId: string): ReconcileResult {
    const out: ReconcileResult = { began: 0, ended: 0, changed: 0 }
    const mode = d.mode()
    const f = d.facts(projectId)
    if (!f) return out
    if (mode === 'off') {
      // Off: today's screens only. Waits recorded before are cleared without a word (nothing resumes for it).
      for (const r of f.runs) if (r.wait) { d.setWait(projectId, r.id, {}); out.changed++ }
      return out
    }
    const now = d.now()
    const ctx = context(f.runs)
    for (const run of f.runs) {
      const want = wantedWait(run, f, ctx)
      const have = run.wait
      if (!want && !have) continue
      if (want && have && want.for.kind === have.for.kind && want.by === have.by) {
        // The same wait: its details (a card raised later, a reset time), its mode or its helper's end refreshed in
        // place. Never an end in between.
        const sessionEnded = have.sessionEnded ?? (run.endedAt && run.endedAt >= have.since ? run.endedAt : undefined)
        if (!sameDetails(want.for, have.for) || have.mode !== mode || sessionEnded !== have.sessionEnded) {
          d.setWait(projectId, run.id, { wait: { ...have, for: want.for, mode, ...(sessionEnded ? { sessionEnded } : {}) } })
          out.changed++
        }
        if (mode === 'on' && have.mode === 'on') {
          const broke = counted(run, have)
          if (broke) d.trip?.(`${broke} (${run.id})`)
        }
        continue
      }
      if (have) {
        const words = waitEndedWords(have.for)
        if (want) {
          // It now waits for something else: replaced in place (two timeline entries, no resume).
          const next: RunWait = { for: want.for, since: Math.min(want.since ?? now, now), by: want.by, mode, ...(run.endedAt ? { sessionEnded: run.endedAt } : {}) }
          d.setWait(projectId, run.id, { wait: next })
          d.record?.(projectId, run, 'ended', have, 'It now waits for something else')
          d.record?.(projectId, run, 'began', next, waitLine(next.for))
          out.changed++
          continue
        }
        d.setWait(projectId, run.id, { waitEnded: { at: now, kind: have.for.kind, words, mode: have.mode } })
        d.record?.(projectId, run, 'ended', have, words)
        d.log?.(`${run.id}: ${words}`)
        out.ended++
        // The blocked step this wait stood for is lifted (switch on), so nothing reads it as blocked afterwards.
        if (mode === 'on' && blockedStep(run.plan) && waitFromWords(stepWhy(run))?.kind === have.for.kind) d.liftStep?.(projectId, run.id)
        if (have.mode === 'on' && mode === 'on' && run.endedAt) d.ended?.(projectId, { ...run, wait: undefined }, have, howEnded(run, have, f.asks), words)
        continue
      }
      const w: RunWait = { for: want!.for, since: Math.min(want!.since ?? now, now), by: want!.by, mode, ...(run.endedAt ? { sessionEnded: run.endedAt } : {}) }
      d.setWait(projectId, run.id, { wait: w })
      d.record?.(projectId, run, 'began', w, waitLine(w.for))
      d.log?.(`${run.id}: ${waitLine(w.for)}`)
      out.began++
    }
    return out
  }
  return { reconcile }
}
export type WaitDesk = ReturnType<typeof createWaitDesk>

// What holds an ended run in the resume runner (workerEndCore.ts heldWait): a wait for you, or what a blocked step
// names, in its own words. Other waits have their own carry-on paths (usage and other work in the runner, the update's
// own resume plan, the review loop), so they never hold it here.
export function runnerHoldWords(run: Pick<AgentRun, 'wait' | 'archived' | 'resolved' | 'end'>): string | null {
  const w = heldWait(run)
  return w && (w.for.kind === 'you' || w.by === 'step' || w.by === 'device' || fileSlot(w)) ? waitLine(w.for) : null
}
