// One plan bar for a whole thread, across handovers (src/shared/threadChain.ts links the
// workers; handoverMark.ts places the handshake). A fresh worker starts with the plan of the
// worker before it (planCore.ts carriedPlan), so the bar keeps every milestone already done.
//   - It is told its plan carries over (carriedPlanNote, in its carry-on brief) and to use
//     plan_update with the same step numbers.
//   - If it still sends a plan of its own: the same milestones (same labels, same count) change
//     nothing. A different plan is remapped by label (mergeCarriedPlan): milestones it repeats
//     keep their state, done ones it left out stay in front of it, and the handshakes move with
//     their milestones (remapHandover). Its own step numbers are then shifted past those kept in
//     front (planStepOffset on its run), so its plan_update calls still land on the right node.
//   - The connector the handover happened on keeps the progress it had reached and grows on
//     from there (continueFromHandover), so the fill never drops back behind the handshake.
// Pure: no Electron, no React (tests/planCarry.test.mjs). No model calls: hook events only.

import { FILL_CAP, PLAN_STORED_MAX, type Milestone, type MilestonePlan, type PlanView } from './milestones'
import type { HandoverAt } from './handoverMark'

// "Browser tab lock guards" and "browser-tab lock guard" are the same milestone.
export function labelKey(label: string): string {
  return String(label ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .split(' ')
    .map((w) => (w.length > 3 && w.endsWith('s') && !w.endsWith('ss') ? w.slice(0, -1) : w))
    .join(' ')
}

// The same plan: as many milestones, with the same labels in the same order.
export function samePlan(a: MilestonePlan | undefined, b: MilestonePlan | undefined): boolean {
  if (!a?.milestones?.length || !b?.milestones?.length || a.milestones.length !== b.milestones.length) return false
  return a.milestones.every((m, i) => labelKey(m.label) === labelKey(b.milestones[i].label))
}

const closed = (m: Milestone) => m.state === 'done' || m.state === 'skipped'

export interface CarriedMerge {
  plan: MilestonePlan // what the bar shows from now on
  same: boolean // the plan didn't change: `plan` is the carried one, untouched
  offset: number // milestones kept in front of the worker's own: its step n is step n + offset
  map: number[] // carried milestone i -> its place in `plan` (-1: dropped)
}

// A carrying-on worker sent `submitted` while its bar showed `carried`.
export function mergeCarriedPlan(carried: MilestonePlan | undefined, submitted: MilestonePlan): CarriedMerge {
  if (!carried?.milestones?.length) return { plan: submitted, same: false, offset: 0, map: [] }
  if (samePlan(carried, submitted)) return { plan: carried, same: true, offset: 0, map: carried.milestones.map((_, i) => i) }
  const used = new Set<number>()
  const matchOf = submitted.milestones.map((m) => {
    const key = labelKey(m.label)
    const i = carried.milestones.findIndex((c, k) => !used.has(k) && labelKey(c.label) === key)
    if (i >= 0) used.add(i)
    return i
  })
  // Done (or skipped) milestones the new plan leaves out: they happened, so they stay, in front.
  let front = carried.milestones.map((m, i) => ({ m, i })).filter(({ m, i }) => closed(m) && !used.has(i))
  if (front.length + submitted.milestones.length > PLAN_STORED_MAX) front = front.slice(front.length + submitted.milestones.length - PLAN_STORED_MAX)
  const body: Milestone[] = submitted.milestones.map((m, j) => {
    const before = matchOf[j] >= 0 ? carried.milestones[matchOf[j]] : undefined
    const state = before && (closed(before) || before.state === 'active' || before.state === 'blocked') ? before.state : 'todo'
    return { type: m.type, label: m.label, state }
  })
  const milestones = [...front.map(({ m }) => ({ ...m })), ...body]
  if (!milestones.some((m) => m.state === 'active')) {
    const first = milestones.findIndex((m) => m.state === 'todo')
    if (first >= 0) milestones[first].state = 'active'
  }
  const map = carried.milestones.map(() => -1)
  front.forEach(({ i }, k) => (map[i] = k))
  matchOf.forEach((i, j) => i >= 0 && (map[i] = front.length + j))
  return { plan: { milestones, at: carried.at || submitted.at, updatedAt: submitted.updatedAt }, same: false, offset: front.length, map }
}

// A handshake after the plan was remapped: it moves with the milestone it sat on. If that
// milestone was dropped, it sits just before the first milestone still open (everything done
// stays on its left). `ownNewPlan`: this worker wrote the new plan (its hover text says so).
export function remapHandover(mark: HandoverAt, merge: CarriedMerge, ownNewPlan = false): HandoverAt {
  if (merge.same) return mark
  const to = merge.map[Math.floor(mark.milestone)] ?? -1
  const tag = ownNewPlan || mark.newPlan ? { newPlan: true as const } : {}
  if (to >= 0) return { ...mark, milestone: to, ...tag }
  const open = merge.plan.milestones.findIndex((m) => !closed(m))
  const at = open < 0 ? { milestone: merge.plan.milestones.length - 1, fraction: 1 } : open === 0 ? { milestone: 0, fraction: 0 } : { milestone: open - 1, fraction: 1 }
  return { ...mark, ...at, ...tag }
}

// plan_update's step from a worker whose own plan sits after `offset` kept milestones.
export function shiftStep(args: unknown, offset: number | undefined, length: number): unknown {
  const step = Number((args as { step?: unknown } | null)?.step)
  if (!offset || !Number.isInteger(step) || step < 1 || step + offset > length) return args
  return { ...(args as object), step: step + offset }
}

// The connector the job was handed over on: the fill starts where the worker before left it
// (the handshake) and grows on from there, still never reaching the cap before it's done.
export function continueFromHandover(view: PlanView, mark: Pick<HandoverAt, 'milestone' | 'fraction'> | undefined): PlanView {
  if (!mark || view.current < 0 || view.current !== mark.milestone) return view
  const i = view.current
  const node = view.nodes[i]
  if (!node || node.look === 'done' || node.look === 'skipped') return view
  const f = Math.min(1, Math.max(0, Number(mark.fraction) || 0))
  const own = view.segments[i] ?? 0
  const fill = f >= FILL_CAP ? Math.max(own, f) : f + ((FILL_CAP - f) * Math.min(own, FILL_CAP)) / FILL_CAP
  if (fill <= own) return view
  const segments = view.segments.map((s, k) => (k === i ? Math.round(fill * 1000) / 1000 : s))
  return { ...view, segments, percent: Math.round((segments.reduce((a, b) => a + b, 0) / segments.length) * 100) }
}

// The same, from every handshake in the thread: the furthest one on the connector the bar is on
// now. A worker's handover point is where its bar stood, and its bar went on from the handshake
// before it, so the fill never drops behind an earlier handshake on that stretch (runs saved
// before handoverPoint carried on like this can hold a later handshake behind an earlier one).
export function continueFromChain(view: PlanView, marks: readonly (Pick<HandoverAt, 'milestone' | 'fraction'> | undefined)[]): PlanView {
  let best: number | undefined
  for (const m of marks) if (m && Math.floor(m.milestone) === view.current) best = Math.max(best ?? 0, Math.min(1, Math.max(0, Number(m.fraction) || 0)))
  return best === undefined ? view : continueFromHandover(view, { milestone: view.current, fraction: best })
}

// One short paragraph for a fresh worker's carry-on brief: its bar carries over.
export function carriedPlanNote(plan: MilestonePlan | undefined): string {
  if (!plan?.milestones?.length) return ''
  const words = (m: Milestone) => (m.state === 'done' ? ' (done)' : m.state === 'skipped' ? ' (skipped)' : m.state === 'active' ? ' (in progress)' : m.state === 'blocked' ? ' (blocked)' : '')
  const list = plan.milestones.map((m, i) => `${i + 1}. ${m.label}${words(m)}`).join('; ')
  return (
    `Your progress bar carries over from the worker before you: ${list}. ` +
    "Don't call submit_plan unless the plan really has to change; mark milestones with plan_update using these step numbers."
  )
}

// A carry-on brief with that paragraph at its end (unchanged when the worker before had no plan).
export const withCarriedPlan = (prompt: string, plan: MilestonePlan | undefined): string => {
  const note = carriedPlanNote(plan)
  return note ? `${prompt}\n\n${note}` : prompt
}
