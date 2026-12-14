// A request's shared review that used every round without passing (its stage is "capped") leaves problems open.
// Where they show (owner, 2026-11-03, on a row listing six of them while a task still worked: "why are all these
// notifications here this should not happen"; his answer: the leftover review problems go inside the thread, in
// the helpers' chat area, not on the Threads row, and they're still saved to Next steps):
// - while any task of the request still works or is paused, its row says nothing about them: that review ran before
//   the task, and its new work may well fix them (the "capped" mark stays until that work makes the review out of date);
// - once every task has finished, the list is inside the thread (ThreadView.tsx) and the row keeps one short line
//   saying so, beside the "+" by its rounds.
// Next steps has them either way: the review hands them over when it stops (promptStageReviewCore.ts toSteps).
// Electron-free: the row, the thread view and the tests read the same rule.
import type { PromptStageView } from './promptStages'
import { stillGoing } from './workerEnd'

type Stages = Pick<PromptStageView, 'qq' | 'openIssues' | 'rounds' | 'reviewLine'>
// A task of the request: its latest worker (a thread's head).
type Task = { endedAt?: number; paused?: boolean } & Parameters<typeof stillGoing>[0]

// Every task has finished: ended, not paused (a paused task carries on later) and not handing over or being picked
// back up (workerEnd.ts stillGoing: those stay under Working). `held`: the job pause's own word (PromptFacts.paused).
export const tasksAllFinished = <T extends Task>(tasks: readonly T[], held?: (t: T) => boolean): boolean =>
  tasks.length > 0 && tasks.every(t => !!t.endedAt && !t.paused && !stillGoing(t) && !held?.(t))

export interface CappedReview {
  rowLine: string // the row's one line, short enough to fit whole in the Threads part at a 13-inch laptop (about 420 px)
  head: string // the thread's heading over the list
  hint: string // and what you can do about them
  issues: string[]
}

// What a capped review with open problems shows, or nothing (not capped, nothing open, or a task still at work).
export function cappedReview<T extends Task>(stages: Stages | undefined, tasks: readonly T[], held?: (t: T) => boolean): CappedReview | undefined {
  if (stages?.qq !== 'capped' || !stages.openIssues?.length || !tasksAllFinished(tasks, held)) return undefined
  const visual = !!stages.reviewLine
  const cap = stages.rounds?.cap
  return {
    rowLine: visual
      ? 'QQloop visual review stopped with problems left: see the thread or its card.'
      : 'Review ended with problems left: see the thread or Next steps.',
    head: visual ? 'QQloop visual review stopped and left these open' : `Its review used all ${cap ?? 'its'} rounds and still found these`,
    hint: visual
      ? 'Its card has your choices. To review again after fixing them, press + by its rounds on its row in Threads.'
      : 'They are in Next steps too. To review again after fixing them, press + by its rounds on its row in Threads, or look at the work and decide.',
    issues: stages.openIssues
  }
}

// "Parent QQ is capped." in the row's summary only once every task has finished (the choice made for the owner's
// report): before that it is an old review's mark on work that is still changing.
export const capWordShown = <T extends Task>(blocker: string, tasks: readonly T[], held?: (t: T) => boolean): boolean =>
  blocker !== 'Parent QQ is capped.' || tasksAllFinished(tasks, held)
