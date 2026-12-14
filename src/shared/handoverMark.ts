// Where on a thread's plan bar a fresh worker took over the job (src/shared/threadChain.ts
// links the workers; MilestoneBar.tsx draws the marker). When Evani.App links a worker to the
// one before it, it notes how far along the plan the job was at that moment: which milestone
// it was on, and how far along that milestone's connector (0 to 1). That is worked out with
// the same maths the bar itself uses (planView in milestones.ts), from what Evani.App already
// counts: no model calls, nothing for the worker to say. Stored on the fresh worker's run
// as `handoverAt`; older runs simply don't have it.
// Pure: no Electron, no files (tests/handoverMark.test.mjs).

import { milestonePhase, planView, type MilestonePlan, type PlanView } from './milestones'
import { continueFromChain } from './planCarry'
import { handoverWhy, type ChainRun, type ThreadGroup } from './threadChain'

export interface HandoverAt {
  milestone: number // the milestone it was on (0-based): the marker sits on the connector leaving it
  fraction: number // how far along that connector, 0 to 1
  at: number // when the fresh worker took over
  newPlan?: boolean // the fresh worker wrote a new plan: the marker moved with its milestone (planCarry.ts remapHandover)
}

// What a worker's step count looked like when its current milestone began (noted as the plan
// changes, so the fraction matches what its bar showed).
export interface PhaseMark {
  phase: string // milestonePhase(plan)
  steps: number
}

// The mark to keep after the plan changed: the same milestone as before keeps its mark.
export function phaseMarkFor(plan: MilestonePlan, steps: number, before: PhaseMark | undefined): PhaseMark {
  const phase = milestonePhase(plan)
  return before && before.phase === phase ? before : { phase, steps }
}

export interface HandoverPace {
  now: number // when the fresh worker took over
  steps: number // the worker before it: its tool calls
  startedAt: number
  mark?: PhaseMark // see PhaseMark
}

const round3 = (n: number) => Math.round(Math.min(1, Math.max(0, n)) * 1000) / 1000

// Where the plan stood when the worker before handed over, or undefined when it had no plan.
// `carried`: the thread's handshakes so far (that worker's own handoverAt and those before it).
// Its bar went on from them (continueFromChain), so its handover point does too: a worker that
// took over at 90% of a stretch and handed on a few steps later hands on past 90%, not at the
// little way its own few steps would reach (that put handshakes ahead of the fill).
export function handoverPoint(plan: MilestonePlan | undefined, pace: HandoverPace, carried: readonly (HandoverAt | undefined)[] = []): HandoverAt | undefined {
  if (!plan?.milestones?.length) return undefined
  const at = pace.mark && pace.mark.phase === milestonePhase(plan) ? pace.mark.steps : undefined
  const own = planView(plan, { ended: false, waitingOnUser: false, pace: { now: pace.now, steps: pace.steps, startedAt: pace.startedAt, stepsAtMilestoneStart: at } })
  const view = own && continueFromChain(own, carried)
  if (!view) return undefined
  const closed = (i: number) => view.nodes[i].look === 'done' || view.nodes[i].look === 'skipped'
  let milestone = view.current
  if (milestone < 0) {
    // Nothing is running (all closed, or the one it was on was blocked): the first open one, else the end.
    const open = view.nodes.findIndex((_, i) => !closed(i))
    milestone = open >= 0 ? open : view.nodes.length - 1
  }
  const fraction = milestone === view.current ? view.segments[milestone] : closed(milestone) ? 1 : 0
  return { milestone, fraction: round3(fraction), at: pace.now }
}

// The fresh worker submitting a plan of its own: src/shared/planCarry.ts (the marker moves with
// its milestone; it never jumps back to the start).

// ---- What the bar draws ----

export interface HandoverMarker {
  milestone: number
  fraction: number
  tip: string // "Opus · high took over here: its memory was very long"
  pending?: boolean // handing over: the fresh worker hasn't started yet (drawn faded)
  review?: boolean // a QQloop review submission (a review icon, never merged with a handover)
  partial?: boolean // a partial review (drawn dimmer)
}

export const handoverMarkText = (workerLabel: string, why: string, newPlan?: boolean): string =>
  `${workerLabel} took over here${why ? `: ${why}` : ''}${newPlan ? ' (and wrote a new plan)' : ''}`

// One marker per handover that has a position, for a thread's plan bar. `labelOf` names a worker
// the way the workers list does.
export function handoverMarkers<R extends ChainRun & { handoverAt?: HandoverAt }>(group: ThreadGroup<R>, labelOf: (run: R) => string, milestones: number): HandoverMarker[] {
  const out: HandoverMarker[] = []
  group.segments.forEach((s, i) => {
    const h = s.handoverAt
    if (i === 0 || !h || milestones < 1) return
    const milestone = Math.min(Math.max(0, Math.floor(h.milestone)), milestones - 1)
    const fraction = Math.min(1, Math.max(0, Number(h.fraction) || 0))
    out.push({ milestone, fraction, tip: handoverMarkText(labelOf(s), handoverWhy(group, i - 1), h.newPlan) })
  })
  return out
}

// Every handshake on or behind the bar's fill: a handover happened where the job had got to, so
// it is never drawn on the part of the bar not reached yet. One can only be ahead when the plan
// went back (a worker marked an earlier milestone active again) or in runs saved before
// handoverPoint carried on from the chain: those sit at the fill's edge, the furthest point the
// job is at now. Handshakes on the same spot become one, its hover text naming each in turn.
export function keepBehindFill(markers: readonly HandoverMarker[], view: Pick<PlanView, 'current' | 'segments'>): HandoverMarker[] {
  const n = view.segments.length
  if (!n) return []
  const part = (s: number | undefined) => Math.min(1, Math.max(0, Number(s) || 0))
  let edge = 0
  if (view.current >= 0) edge = view.current + part(view.segments[view.current])
  // Nothing running (all closed, or blocked): the end of the last filled stretch.
  else view.segments.forEach((s, i) => part(s) > 0 && (edge = Math.max(edge, i + part(s))))
  const out: HandoverMarker[] = []
  for (const m of markers) {
    let { milestone, fraction } = m
    if (milestone + fraction > edge + 1e-9) {
      const whole = Math.floor(edge)
      // On a node: the end of the stretch filled up to it (where the fill stops), not past it.
      ;[milestone, fraction] = whole >= n ? [n - 1, 1] : edge === whole && whole > 0 ? [whole - 1, 1] : [whole, Math.round((edge - whole) * 1000) / 1000]
    }
    const same = out.find((o) => o.milestone === milestone && Math.abs(o.fraction - fraction) < 0.0005 && !!o.pending === !!m.pending && !!o.review === !!m.review)
    if (same) same.tip = `${same.tip}; then ${m.tip}`
    else out.push({ ...m, milestone, fraction })
  }
  return out
}

// A thread whose worker handed over and whose fresh worker hasn't started (or been linked) yet:
// a faded handshake where the job stopped, so the bar still shows where it is being handed on.
// The normal marker replaces it once the fresh worker is linked (it becomes the thread's head).
export const PENDING_HANDOVER_TIP = 'Handing over to a fresh worker here…'
export function pendingHandoverMarker(
  head: { handedOver?: boolean; endedAt?: number; steps: number; startedAt: number; plan?: MilestonePlan; phaseMark?: PhaseMark; handoverAt?: HandoverAt },
  milestones: number,
  carried: readonly (HandoverAt | undefined)[] = [head.handoverAt] // the thread's handshakes (see handoverPoint)
): HandoverMarker | null {
  if (!head.handedOver || !head.endedAt || milestones < 1) return null
  const p = handoverPoint(head.plan, { now: head.endedAt, steps: head.steps, startedAt: head.startedAt, mark: head.phaseMark }, carried)
  if (!p) return null
  return { milestone: Math.min(p.milestone, milestones - 1), fraction: p.fraction, tip: PENDING_HANDOVER_TIP, pending: true }
}
