// What the Workflows tab shows about a workflow and its run (WorkflowsPanel.tsx), worked out from the recipe and the
// real run record (src/shared/workflow.ts WorkflowRun): each step's status, the run's state in words, the strip of step
// shapes on a list row. Pure: no React, no DOM.
//
// The seven step statuses are the milestone looks (src/shared/milestones.ts NODE_LOOKS), so a step reads the same here
// as on a helper's plan bar:
//   todo     Not started      not reached yet (or no run yet)
//   current  In progress      the step the helper is on
//   done     Done             the helper finished it
//   waiting  Waiting for you  the helper is on it and has a question or approval open with the owner
//   blocked  Blocked          the step where the helper reported a problem (workflow_report_problem)
//   stopped  Stopped          not reached because the run ended or failed before it got there
//   skipped  Skipped          a branch the helper's decisions did not take, or a step the helper passed over because it
//                             doesn't apply to the job (workflow_step skipped, with its reason)
// Nothing is guessed: with no run every step is "not started".

import type { NodeLook } from './milestones'
import { ACTIVE_STATES, backEdges, edgeKey, exitsOf, stepTypeOf, type Recipe, type StepType, type WorkflowRun } from './workflow'

// A run as the tab is sent it: the stored run, and two things only the app knows when it builds the view.
export interface RunShown extends WorkflowRun {
  waitingOnOwner?: boolean // the helper has a question or approval card open with the owner now
  helperEnded?: boolean // the helper is gone and nobody carried its thread on: shown as stopped
}

export type RunWord = 'Running' | 'Waiting for you' | 'Blocked' | 'Finished' | 'Finished after a fix' | 'Failed' | 'Stopped' | 'Not run yet'
export type RunTone = 'live' | 'wait' | 'ok' | 'fixed' | 'bad' | 'muted'

// The state a run is shown in: an active run whose helper has gone is "stopped".
export function shownState(run: RunShown): WorkflowRun['state'] {
  return ACTIVE_STATES.has(run.state) && run.helperEnded ? 'stopped' : run.state
}

export function runWord(run: RunShown | null | undefined): { text: RunWord; tone: RunTone } {
  if (!run) return { text: 'Not run yet', tone: 'muted' }
  switch (shownState(run)) {
    case 'running': return run.waitingOnOwner ? { text: 'Waiting for you', tone: 'wait' } : { text: 'Running', tone: 'live' }
    case 'fixing': return { text: 'Blocked', tone: 'bad' }
    case 'done': return { text: 'Finished', tone: 'ok' }
    case 'fixed': return { text: 'Finished after a fix', tone: 'fixed' }
    case 'failed': return { text: 'Failed', tone: 'bad' }
    default: return { text: 'Stopped', tone: 'muted' }
  }
}

// The run a workflow's chart shows: the newest one still going, else the newest.
export function runFor(runs: readonly RunShown[], recipeId: string): RunShown | null {
  const mine = runs.filter((r) => r.recipeId === recipeId).sort((a, b) => b.updatedAt - a.updatedAt)
  return mine.find((r) => ACTIVE_STATES.has(shownState(r))) ?? mine[0] ?? null
}

// Every box reachable from `from` (retries included), `from` left out.
function ahead(r: Pick<Recipe, 'edges'>, from: string): Set<string> {
  const seen = new Set<string>()
  const queue = [from]
  while (queue.length) for (const e of exitsOf(r, queue.shift()!)) if (!seen.has(e.to) && e.to !== from) { seen.add(e.to); queue.push(e.to) }
  return seen
}

export function stepLooks(r: Recipe, run: RunShown | null | undefined): Record<string, NodeLook> {
  const looks: Record<string, NodeLook> = Object.fromEntries(r.nodes.map((n) => [n.id, 'todo' as NodeLook]))
  if (!run) return looks
  const passed = new Set(run.events.filter((e) => e.kind === 'done' || e.kind === 'end').map((e) => e.node))
  // Passed over as not applying (its reason is in the run's events): shown as skipped, never as done.
  const skippedOver = new Set(run.events.filter((e) => e.kind === 'skipped').map((e) => e.node))
  for (const n of skippedOver) passed.delete(n)
  const state = shownState(run)
  if (state === 'running' || state === 'fixing') {
    const cur = run.current ?? ''
    const next = ahead(r, cur)
    for (const n of r.nodes) {
      if (n.id === cur) looks[n.id] = state === 'fixing' && run.problem?.node === cur ? 'blocked' : run.waitingOnOwner ? 'waiting' : 'current'
      else if (passed.has(n.id)) looks[n.id] = 'done'
      else if (skippedOver.has(n.id)) looks[n.id] = 'skipped'
      else looks[n.id] = next.has(n.id) ? 'todo' : 'skipped'
    }
    return looks
  }
  if (state === 'done' || state === 'fixed') {
    for (const n of r.nodes) looks[n.id] = passed.has(n.id) ? 'done' : 'skipped'
    return looks
  }
  // Failed, or stopped: where it was when it ended, and what it never got to.
  const at = state === 'failed' ? (run.problem?.node ?? run.current ?? '') : (run.current ?? [...run.events].reverse().find((e) => e.kind !== 'end')?.node ?? '')
  const next = ahead(r, at)
  for (const n of r.nodes) {
    if (n.id === at) looks[n.id] = state === 'failed' ? 'blocked' : 'stopped'
    else if (passed.has(n.id)) looks[n.id] = 'done'
    else if (skippedOver.has(n.id)) looks[n.id] = 'skipped'
    else looks[n.id] = next.has(n.id) ? 'stopped' : 'skipped'
  }
  return looks
}

// The strip of step shapes on a list row: each step type once, in the order a walk from the start first meets it.
export function typeStrip(r: Pick<Recipe, 'start' | 'nodes' | 'edges'>, max = 5): StepType[] {
  const back = backEdges(r)
  const seen = new Set<string>()
  const out: StepType[] = []
  const walk = (id: string) => {
    if (seen.has(id)) return
    seen.add(id)
    const n = r.nodes.find((x) => x.id === id)
    if (n && n.kind !== 'end' && !out.includes(stepTypeOf(n))) out.push(stepTypeOf(n))
    for (const e of exitsOf(r, id)) if (!back.has(edgeKey(e))) walk(e.to)
  }
  walk(r.start)
  for (const n of r.nodes) walk(n.id)
  return out.slice(0, max)
}

// Every step type a recipe uses (the filter's "step type").
export const typesUsed = (r: Pick<Recipe, 'nodes'>): StepType[] => [...new Set(r.nodes.filter((n) => n.kind !== 'end').map(stepTypeOf))]

// "32m ago", "2h ago", "1d ago".
export function ago(t: number, now: number): string {
  const s = Math.max(0, Math.round((now - t) / 1000))
  if (s < 60) return 'just now'
  if (s < 3600) return `${Math.floor(s / 60)}m ago`
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`
  return `${Math.floor(s / 86400)}d ago`
}

// The words of each step status, as the legend says them.
export const LOOK_LABEL: Record<NodeLook, string> = {
  todo: 'Not started',
  current: 'In progress',
  done: 'Done',
  waiting: 'Waiting for you',
  blocked: 'Blocked',
  stopped: 'Stopped',
  skipped: 'Skipped'
}

// A step type as a milestone type (the shape registry's word for "any other step" is "other").
export const milestoneTypeOf = (t: StepType) => (t === 'step' ? 'other' : t)
