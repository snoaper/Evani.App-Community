// Next steps: the plain logic, with no Electron or Claude, so it runs in Node
// tests (tests/nextSteps.test.mjs). nextsteps.ts wires it to the store, the
// chat, the queue and Threads. Type-only imports.
//
// Sent steps. When a step goes to the orchestrator (the ↑ button, EVANI AI, a
// schedule's {next step}, or a message you send that names it) it leaves the
// open list at once: status "sent". The record is kept (not shown in the list)
// so actuals and the review's duplicate check still work.
//
//   queued     sent while everything was held or Claude was busy: it waits in
//              the message queue. Removing it from the queue puts the step back.
//   delivered  the orchestrator has it (deliveredAt). The first turn that ends
//              after that is remembered (firstTurn: ok, error or stopped).
//   settled    once the project is idle again, the work is judged:
//                - a thread started for it finished with a report: done, it stays out;
//                - otherwise, if the turn that took it errored or was stopped,
//                  or every thread started for it ended without a report
//                  (failed or stopped): it goes back in the list where it was,
//                  with a note;
//                - anything else (no threads, or ones cut off by a restart):
//                  it stays out. When unsure we leave it out: the work is in Threads.

import type { AgentRun, Effort, NextStep, NextStepsState, StepSize } from '../shared/types'
import type { WorkerModel } from '../shared/workers'

export type TurnOutcome = 'ok' | 'error' | 'stopped'

// The review's first-choice model: small and fast, so its own usage stays tiny. When it is off in
// Settings or can't be reached the shared picker runs the review on the next cheapest switched-on
// Claude model (REPO-30, src/shared/modelLadder.ts), and `noteFallback` records which one and why.
export const REVIEW_MODEL = 'haiku'

export function noteFallback(review: { fallback?: { used: string; because: string } }): (c: { used: string; because: string }) => void {
  return (c) => {
    review.fallback = { used: c.used, because: c.because }
  }
}

// ---- Matching titles ----

// Comparable form of a title, to spot a suggestion you've already seen.
export const norm = (text: string) => text.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()

export function similar(a: string, b: string): boolean {
  const x = norm(a)
  const y = norm(b)
  if (x === y || (Math.min(x.length, y.length) >= 12 && (x.includes(y) || y.includes(x)))) return true
  // "type-check" vs "typecheck", "out/" vs "out": the same words run together.
  const cx = x.replace(/ /g, '')
  const cy = y.replace(/ /g, '')
  return cx === cy || (Math.min(cx.length, cy.length) >= 12 && (cx.includes(cy) || cy.includes(cx)))
}

// Review findings for Next steps that aren't there yet: a re-check after later changes, or a review
// run again, often reports what an earlier round already put in the list. A step still open, sent or
// dismissed under a similar title stays as it is; one marked done may come back (it recurred).
// `archived`: titles of dismissed and sent steps in the archive (N1), treated the same.
export function unlistedSteps<T extends { title: string }>(state: Pick<NextStepsState, 'steps'> | undefined, items: T[], archived: readonly string[] = []): T[] {
  const listed = [...(state?.steps ?? []).filter((s) => s.status !== 'done').map((s) => s.title), ...archived]
  const out: T[] = []
  for (const i of items) if (![...listed, ...out.map((o) => o.title)].some((t) => similar(t, i.title))) out.push(i)
  return out
}

// Does this message name the step (its whole title, as words)?
export function mentionsStep(text: string, title: string): boolean {
  const t = norm(title)
  if (t.length < 8) return false
  return ` ${norm(text)} `.includes(` ${t} `)
}

// A message that hands a step over: it says "next step" and names it (the ↑
// button's text, "Put in chat box" once sent, a brief built from either).
export const isStepMessage = (text: string, title: string) => /next\s*step/i.test(text) && mentionsStep(text, title)

// ---- Sending ----

const openSteps = (state: NextStepsState) => state.steps.filter((s) => s.status === 'open')

// Take a step out of the open list as sent. `delivered`: the orchestrator has
// it now (false: it's waiting in the queue). Returns false if it wasn't open.
export function markStepSent(state: NextStepsState, stepId: string, now: number, delivered: boolean): boolean {
  const step = state.steps.find((s) => s.id === stepId)
  if (!step || step.status !== 'open') return false
  step.sentFrom = openSteps(state).indexOf(step)
  step.status = 'sent'
  step.sentAt = now
  step.deliveredAt = delivered ? now : undefined
  step.firstTurn = step.settledAt = step.returnedAt = step.doneAt = step.doneBy = undefined
  // Sent before its trigger started it (you sent it, or a message named it): the trigger has had its turn.
  const t = step.trigger
  if (t && t.state !== 'started') {
    t.state = 'started'
    t.startedBy = 'you'
    t.firedAt = now
    t.reason = t.note = t.heldSince = t.cascade = undefined
  }
  // Open first, then the closed ones (sent among them).
  state.steps = [...openSteps(state), ...state.steps.filter((s) => s.status !== 'open')]
  return true
}

// Put a sent step back where it was in the open list, with a note.
export function restoreStep(state: NextStepsState, stepId: string, now: number): boolean {
  const step = state.steps.find((s) => s.id === stepId)
  if (!step || step.status !== 'sent' || step.settledAt) return false
  const open = openSteps(state)
  const at = Math.max(0, Math.min(step.sentFrom ?? 0, open.length))
  step.status = 'open'
  step.returnedAt = now
  step.sentAt = step.deliveredAt = step.firstTurn = step.sentFrom = undefined
  open.splice(at, 0, step)
  state.steps = [...open, ...state.steps.filter((s) => s.status !== 'open')]
  return true
}

const waiting = (state: NextStepsState) => state.steps.filter((s) => s.status === 'sent' && !s.settledAt)

// A message went to the orchestrator (or into its queue, `delivered` false).
// Steps it hands over are marked sent; sent steps it names that were waiting
// in the queue are now delivered. Returns whether anything changed.
export function noteMessage(state: NextStepsState, text: string, now: number, delivered: boolean): boolean {
  let changed = false
  for (const step of openSteps(state)) if (isStepMessage(text, step.title)) changed = markStepSent(state, step.id, now, delivered) || changed
  if (delivered) {
    for (const step of waiting(state)) {
      if (step.deliveredAt || !mentionsStep(text, step.title)) continue
      step.deliveredAt = now
      changed = true
    }
  }
  return changed
}

// A queued message was removed before it went: the steps it named come back.
export function noteUnqueued(state: NextStepsState, text: string, now: number): boolean {
  let changed = false
  for (const step of waiting(state)) if (!step.deliveredAt && mentionsStep(text, step.title)) changed = restoreStep(state, step.id, now) || changed
  return changed
}

// An orchestrator turn ended: the first one after a step was delivered is the one that took it.
export function noteTurnEnd(state: NextStepsState, outcome: TurnOutcome, now: number): boolean {
  let changed = false
  for (const step of waiting(state)) {
    if (!step.deliveredAt || step.firstTurn || step.deliveredAt > now) continue
    step.firstTurn = outcome
    changed = true
  }
  return changed
}

// The agent runs that count towards a sent step: started after it reached the
// orchestrator, up to the next step you sent (or `until`).
export function runsForStep(state: NextStepsState, step: NextStep, runs: AgentRun[], until = Infinity): AgentRun[] {
  const from = step.deliveredAt ?? step.sentAt
  if (from === undefined) return []
  const nextSent = state.steps
    .filter((s) => s !== step && s.sentAt !== undefined && s.sentAt > step.sentAt!)
    .reduce((min, s) => Math.min(min, s.sentAt!), Infinity)
  const end = Math.min(nextSent, until)
  return runs.filter((r) => r.startedAt >= from && r.startedAt < end)
}

export type RunEnd = 'running' | 'ok' | 'failed' | 'unknown'

// How a thread ended: with a report (ok), without one (failed or stopped), or
// cut off when Evani.App closed (unknown: no SubagentStop, so no summary at all).
export function runEnd(run: AgentRun): RunEnd {
  if (!run.endedAt) return 'running'
  if (run.summary === undefined) return 'unknown'
  return run.summary.trim() ? 'ok' : 'failed'
}

export type Verdict = 'wait' | 'done' | 'restore'

export function judgeSent(state: NextStepsState, step: NextStep, runs: AgentRun[], idle: boolean): Verdict {
  if (step.status !== 'sent' || step.settledAt || !step.deliveredAt || !idle) return 'wait'
  const ends = runsForStep(state, step, runs).map(runEnd)
  if (ends.includes('running')) return 'wait'
  if (ends.includes('ok')) return 'done'
  if (step.firstTurn === 'error' || step.firstTurn === 'stopped') return 'restore'
  if (ends.length && ends.every((e) => e === 'failed')) return 'restore'
  return 'done'
}

// Judge every sent step whose work may have finished (only when the project is idle).
export function settleSent(state: NextStepsState, runs: AgentRun[], idle: boolean, now: number): { done: NextStep[]; restored: NextStep[] } {
  const done: NextStep[] = []
  const restored: NextStep[] = []
  for (const step of waiting(state)) {
    const verdict = judgeSent(state, step, runs, idle)
    if (verdict === 'done') {
      step.settledAt = now
      done.push(step)
    } else if (verdict === 'restore' && restoreStep(state, step.id, now)) restored.push(step)
  }
  return { done, restored }
}

// ---- Changes to the list (the panel, EVANI AI and the orchestrator's tools) ----
// One code path: nextsteps.ts and nextStepsToolCore.ts both call these.

export type ChangedBy = NonNullable<NextStep['doneBy']>

// Steps a trigger still waits for (stepTriggers.ts): never dropped, or the waiting step would see them as deleted.
export function waitedFor(steps: readonly NextStep[]): Set<string> {
  const ids = new Set<string>()
  for (const s of steps) if (s.status === 'open' && s.trigger?.kind === 'steps' && s.trigger.state !== 'started') for (const id of s.trigger.steps ?? []) ids.add(id)
  return ids
}

const closedWhen = (s: NextStep) => s.doneAt ?? s.sentAt ?? s.createdAt

// Open steps first (in order), then the closed ones, newest first, at most `maxClosed`
// (and any a trigger still waits for). With the keep-counts switch on (N1) `maxClosed` is
// Infinity here: nothing is dropped, and keepClosed() below moves old ones to the archive.
export function closedLast(steps: NextStep[], maxClosed: number): NextStep[] {
  const open = steps.filter((s) => s.status === 'open')
  const closed = steps.filter((s) => s.status !== 'open').sort((a, b) => closedWhen(b) - closedWhen(a))
  const keep = waitedFor(steps)
  return [...open, ...closed.filter((s, i) => i < maxClosed || keep.has(s.id))]
}

// ---- Keeping the counts (N1, docs/spec/next.md NEXT-002, NEXT-006, NEXT-008) ----
// Before: one cap of 60 for every closed step together, so many dismissals pushed out the done and
// sent ones, and the counts were worked out from what was left. Now each kind keeps its own newest
// CLOSED_PER_KIND in the list (what the tab shows); older ones move to the project's archive
// (nextStepsArchiveCore.ts), never deleted, still counted, still seen by the duplicate check, and
// reopened by id.

export type ClosedKind = 'done' | 'dismissed' | 'sent'
export const CLOSED_KINDS: readonly ClosedKind[] = ['done', 'dismissed', 'sent']
export type ClosedCounts = Record<ClosedKind, number>
export const CLOSED_PER_KIND = 200

// The list as it should be saved, and the closed steps that go to the archive. Kept whatever their
// age: steps a trigger waits for, and sent steps still waiting to be judged.
export function keepClosed(steps: NextStep[], perKind = CLOSED_PER_KIND): { keep: NextStep[]; overflow: NextStep[] } {
  const ordered = closedLast(steps, Infinity)
  const pinned = waitedFor(steps)
  const seen: ClosedCounts = { done: 0, dismissed: 0, sent: 0 }
  const keep: NextStep[] = []
  const overflow: NextStep[] = []
  for (const s of ordered) {
    if (s.status === 'open' || pinned.has(s.id) || (s.status === 'sent' && !s.settledAt)) keep.push(s)
    else if (seen[s.status as ClosedKind]++ < perKind) keep.push(s)
    else overflow.push(s)
  }
  return { keep, overflow }
}

// How many steps of each kind are closed in the list.
export function countClosed(steps: readonly NextStep[]): ClosedCounts {
  const n: ClosedCounts = { done: 0, dismissed: 0, sent: 0 }
  for (const s of steps) if (s.status !== 'open') n[s.status]++
  return n
}

// The true counts: the list plus the archive (`archived`, worked out live, never stored).
export function closedCounts(state: Pick<NextStepsState, 'steps' | 'archived'>): ClosedCounts {
  const n = countClosed(state.steps)
  for (const k of CLOSED_KINDS) n[k] += state.archived?.[k] ?? 0
  return n
}

export interface NewStep {
  title: string
  detail?: string
  size?: StepSize
  effort?: Effort
  model?: WorkerModel
  plan?: NextStep['plan'] // a saved prompt-engineer brief (src/shared/savedPlan.ts)
}

// A new step at the top of the list (or at `at` among the open steps).
export function addStepIn(state: NextStepsState, input: NewStep, d: { now: number; id: string; estimate(effort: Effort, size: StepSize, model?: WorkerModel): number | undefined; by?: 'claude'; at?: number }): NextStep {
  const title = input.title.trim()
  if (!title) throw new Error('Give the step a title.')
  const size = input.size ?? 'M'
  const effort = input.effort ?? 'medium'
  const step: NextStep = {
    id: d.id,
    title,
    detail: (input.detail ?? '').trim(),
    size,
    effort,
    ...(input.model ? { model: input.model } : {}),
    estimate: d.estimate(effort, size, input.model),
    status: 'open',
    source: 'you',
    createdAt: d.now,
    ...(input.plan ? { plan: input.plan } : {}),
    ...(d.by ? { addedBy: d.by } : {})
  }
  const open = openSteps(state)
  open.splice(Math.max(0, Math.min(d.at ?? 0, open.length)), 0, step)
  state.steps = [...open, ...state.steps.filter((s) => s.status !== 'open')]
  return step
}

// New wording (kept by later reviews), size or effort. Returns whether anything changed.
export function editStepIn(state: NextStepsState, stepId: string, changes: Partial<Pick<NextStep, 'title' | 'detail' | 'size' | 'effort' | 'model'>>, estimate: (effort: Effort, size: StepSize, model?: WorkerModel) => number | undefined): boolean {
  const step = state.steps.find((x) => x.id === stepId)
  if (!step) return false
  let changed = false
  if (changes.title !== undefined && changes.title.trim() && changes.title.trim() !== step.title) {
    step.title = changes.title.trim()
    step.edited = changed = true
  }
  if (changes.detail !== undefined && changes.detail.trim() !== step.detail) {
    step.detail = changes.detail.trim()
    step.edited = changed = true
  }
  if (changes.size || changes.effort || changes.model) {
    const was = { size: step.size, effort: step.effort, model: step.model ?? 'opus' }
    step.size = changes.size ?? step.size
    step.effort = changes.effort ?? step.effort
    if (changes.model) step.model = changes.model
    if (step.size !== was.size || step.effort !== was.effort || (step.model ?? 'opus') !== was.model) changed = true
    step.estimate = estimate(step.effort, step.size, step.model) ?? step.estimate
  }
  return changed
}

// Done, dismissed, or back to open. `by`: who did it (shown in the Done and
// Dismissed sections). `recordActual` runs for a step marked done.
export function setStatusIn(state: NextStepsState, stepId: string, status: NextStep['status'], d: { now: number; by: ChangedBy; recordActual?(step: NextStep): void; maxClosed: number }): boolean {
  const step = state.steps.find((x) => x.id === stepId)
  if (!step) return false
  step.status = status
  if (status === 'open') {
    step.doneAt = step.doneBy = undefined
  } else {
    step.doneAt = d.now
    step.doneBy = status === 'done' || d.by === 'claude' ? d.by : undefined
    if (status === 'done') d.recordActual?.(step)
  }
  state.steps = closedLast(state.steps, d.maxClosed)
  return true
}

// A new order for the open steps (ids top first; ones left out keep their place after them).
export function reorderIn(state: NextStepsState, ids: string[], now: number): void {
  const rank = new Map(ids.map((id, i) => [id, i]))
  const open = openSteps(state).sort((a, b) => (rank.get(a.id) ?? 1e9) - (rank.get(b.id) ?? 1e9))
  state.steps = [...open, ...state.steps.filter((x) => x.status !== 'open')]
  state.reorderedAt = now
}

// ---- The review's answer ----

export interface ReviewStep {
  id?: string | null
  title: string
  detail: string
  size: StepSize
  effort: Effort
  model?: WorkerModel // the review's suggested worker model (unset: kept, or Opus)
  estimate?: number | null
  status: 'open' | 'done'
}

export interface MergeDeps {
  now: number
  newId(): string
  estimate(o: ReviewStep): number | undefined
  recordActual(step: NextStep): void
  maxOpen: number
  known?: readonly string[] // titles of archived closed steps (N1): never suggested again either
}

// Steps you closed and steps you sent stay as they are; new suggestions that
// match any step already known (open, done, dismissed or sent, in the list or
// the archive) are dropped.
export function mergeReview(state: NextStepsState, out: ReviewStep[], d: MergeDeps): string {
  const byId = new Map(state.steps.map((s) => [s.id, s]))
  const seen = new Set<string>()
  const open: NextStep[] = []
  let done = 0
  let added = 0
  let dropped = 0

  for (const o of out) {
    const existing = o.id ? byId.get(o.id) : undefined
    if (existing) {
      if (seen.has(existing.id) || existing.status !== 'open') continue // what you closed or sent stays so
      seen.add(existing.id)
      existing.size = o.size
      existing.effort = o.effort
      if (o.model) existing.model = o.model
      existing.estimate = d.estimate({ ...o, model: o.model ?? existing.model }) ?? existing.estimate
      if (!existing.edited && existing.source !== 'you') {
        existing.title = o.title
        existing.detail = o.detail
      }
      if (o.status === 'done') {
        existing.status = 'done'
        existing.doneAt = d.now
        existing.doneBy = 'review'
        d.recordActual(existing)
        done++
      } else open.push(existing)
    } else {
      if (o.status === 'done') continue
      if (state.steps.some((s) => similar(s.title, o.title)) || open.some((s) => similar(s.title, o.title)) || d.known?.some((t) => similar(t, o.title))) continue
      open.push({
        id: d.newId(),
        title: o.title,
        detail: o.detail,
        size: o.size,
        effort: o.effort,
        ...(o.model ? { model: o.model } : {}),
        estimate: d.estimate(o),
        status: 'open',
        source: 'review',
        createdAt: d.now
      })
      added++
    }
  }
  // Open steps the review left out: yours (and ones sent before, or back from a send,
  // or with a start trigger or one a trigger waits for) stay; its own go.
  const linked = waitedFor(state.steps)
  const kept = (s: NextStep) => s.source === 'you' || !!s.edited || !!s.sentAt || !!s.returnedAt || !!s.trigger || linked.has(s.id)
  for (const s of state.steps) {
    if (s.status !== 'open' || seen.has(s.id)) continue
    if (kept(s)) open.push(s)
    else dropped++
  }
  // Too many: drop the review's lowest-ranked suggestions first.
  while (open.length > d.maxOpen) {
    const i = open.map((s) => s.source === 'review' && !kept(s)).lastIndexOf(true)
    if (i < 0) break
    open.splice(i, 1)
    dropped++
  }
  state.steps = [...open, ...state.steps.filter((s) => s.status !== 'open')]
  const parts = [done && `${done} done`, added && `${added} new`, dropped && `${dropped} dropped`].filter(Boolean)
  return parts.length ? parts.join(', ') : 'no changes'
}

// ---- When an automatic review may run ----
// Each finished piece of work used to start a review once the project had been
// quiet for a moment; reviews within a few minutes of each other mostly found
// nothing new (docs/deterministic-audit.md). So an automatic review waits until
// at least AUTO_REVIEW_GAP_MS after the last one: the work isn't lost, the next
// review sees everything since. Review now (manual) never waits.
export const AUTO_REVIEW_GAP_MS = 15 * 60_000

export function autoReviewWait(lastReviewAt: number, now: number, quietMs: number, gapMs = AUTO_REVIEW_GAP_MS): number {
  return Math.max(quietMs, lastReviewAt + gapMs - now)
}
