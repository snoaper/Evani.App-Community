import type { MilestonePlan, PlanView } from './milestones'
// A finished task that never saved any stages (an older or quick job): said plainly, never made up.
export { NO_STAGES } from './milestones'

// The timeline strip on a Threads row (ThreadsPanel.tsx, MilestoneBar.tsx): when it may show,
// and when its count pill reads "Task Completed" instead of "Plan 6/6" / "Prompt 5/5".

export const TASK_COMPLETED = 'Task Completed'

// A finished thread's plan bar waits for "where it stands" (the project's thread reviews, which read
// every transcript and the git history: slow on a big project) only where that answer can change
// it: a thread on its own drops its bar once committed, so it mustn't flash first. A task inside a
// batch (keep) and a request's own row (parent) show their bar whatever the review says, so they
// never wait: waiting left every finished batch task with an empty strip until the review landed,
// or for good when it failed.
export function planWaitsForReview(o: { parent: boolean; keep: boolean; ended: boolean; reviewsKnown: boolean }): boolean {
  return !o.parent && !o.keep && o.ended && !o.reviewsKnown
}

interface TaskLike {
  endedAt?: number
  end?: unknown // set when it was stopped or failed (blocked included): src/shared/workerEnd.ts
  paused?: boolean
  handedOver?: boolean
  plan?: Pick<MilestonePlan, 'outcome'>
}

const allClosed = (view: PlanView | null | undefined): boolean =>
  !!view && view.total > 0 && view.nodes.every((n) => n.look === 'done' || n.look === 'skipped')

// The task really finished: it ended by itself (its plan's outcome, set by Evani.App, never the
// agent), wasn't stopped, failed, blocked, paused or handed on, and every stage on its bar is
// closed. The stage counter alone never decides it: a task still working on its last step, or
// stopped at 5/5, keeps its count.
export function taskCompleted(run: TaskLike, view: PlanView | null | undefined, paused = !!run.paused): boolean {
  return !!run.endedAt && !run.end && !paused && !run.handedOver && run.plan?.outcome === 'done' && allClosed(view)
}

// A request's row (its batch): every task in it ended cleanly (none working, paused, stopped,
// failed or blocked; a task that shared no plan counts once it ended cleanly) and every node of the
// request's timeline, its delivery included, is closed.
export function groupCompleted(o: { view: PlanView | null | undefined; heads: TaskLike[]; working: boolean; paused: boolean; failed: boolean }): boolean {
  return !o.working && !o.paused && !o.failed && o.heads.length > 0 &&
    o.heads.every((h) => !!h.endedAt && !h.end && !h.paused && !h.handedOver) && allClosed(o.view)
}
