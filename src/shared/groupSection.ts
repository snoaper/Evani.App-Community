// Where a thread group (a parent prompt plus its child tasks) sits in the Threads list, taking the
// parent's own shared stages into account. Display only: it never changes saved state.
//
// The holistic rule: a group is under Ready for review (or Verified, Committed, Resolved) only when
// every part of it is finished, its child tasks and the parent's own pipeline alike. When the
// children are all done but a parent step is still open:
//   - Working  the step is running, or starts by itself (the parent QQ review is under way, or the
//              orchestrator is checking the combined delivery after a delivery block);
//   - Working  also while the orchestrator gets a shared QQ review going that nothing runs by itself
//              (never started, stale, or its issues still open: promptStages.ts qqNotRunBlocker);
//   - Needs help  that same review once the orchestrator gave up on it (its help card says why):
//              nothing it could wait for is running, so it is never filed under Waiting;
//   - Waiting  anything else: a decision of yours with no open card yet, a paused review, delivery
//              evidence still missing.
// A QQ loop that is over without passing (capped, stopped, ended, skipped) holds nothing open: its
// outcome is yours to look at, under Ready for review as before. So does a stopped job (stages.stopped).
// Needs help, Waiting on you, Working and Waiting decided from the children keep their precedence:
// this only ever moves a group out of the finished sections, never into or out of the others.
// Used by promptGroups.ts promptProgress, which the Threads tab, the phone, the orchestrator's
// list_threads/get_thread and the parent timeline all read.

import type { PromptSection } from './promptGroups'
import { qqNotRunBlocker, stageBlockerKind, type PromptStageView } from './promptStages'

export const FINISHED_SECTIONS: readonly PromptSection[] = ['review', 'verified', 'committed', 'resolved']

// QQ states whose loop is over: nothing more runs for it, so it doesn't hold the group open.
const QQ_SETTLED = new Set<PromptStageView['qq']>(['off', 'passed', 'capped', 'accepted', 'stopped', 'ended', 'skipped'])

// Has the parent's own pipeline a step still open, and is it moving by itself?
// 'working': running or starting by itself; 'awaiting': open, but nothing will start it by itself;
// 'review': unfinished on paper, but nothing left to run (a QQ loop over without passing);
// 'failed': a shared review that never ran, once the orchestrator gave up on getting it going;
// null: complete (or no shared stages at all).
export function parentStepState(stages: PromptStageView | undefined, hasChildren: boolean, checking: boolean): 'working' | 'awaiting' | 'failed' | 'review' | null {
  if (!stages || stages.complete) return null
  // Stopped (you or its orchestrator), nothing of it running: nothing more runs for its own steps either
  // (src/shared/jobStop.ts). Its outcome is yours to look at; tasks that didn't deliver still put it under Needs help.
  if (stages.stopped) return 'review'
  // Same scope as before: a parent with shared stages that matter (children, or a stage of its own).
  if (!(hasChildren || stages.qq !== 'off' || stages.concept === 'pending' || stages.concept === 'rejected' || stages.research === 'pending')) return null
  if (stages.qq === 'reviewing') return 'working'
  const qqOpen = !QQ_SETTLED.has(stages.qq)
  const open = stages.blockers.filter(b => !QQ_BLOCKER.test(b))
  const userOpen = open.some(b => stageBlockerKind(b) === 'user')
  // A finished QQ loop and nothing else listed: the parent has nothing left to run; its outcome is yours to look at.
  if (!qqOpen && !open.length) return 'review'
  // The shared review is on but only a worker's request_review runs it: the orchestrator is getting it
  // going (threadRecoveryCore.ts "shared review not run"), or it gave up and the help card is up.
  // Evani.App starting it by itself, or retrying (qqAutoReviewCore.ts), is working too.
  if (!userOpen && stages.blockers.some(qqNotRunBlocker)) return checking || stages.qqAuto === 'retrying' ? 'working' : 'failed'
  // Only delivery evidence left, and it's being checked (threadRecovery.ts deliveryCheckOpen: until the orchestrator gives up).
  if (!qqOpen && !userOpen && checking) return 'working'
  return 'awaiting'
}
const QQ_BLOCKER = /^Parent QQ is /

// The group's section from the section its children give (`base`) and the parent's own stages.
export function groupSection(base: PromptSection, stages: PromptStageView | undefined, hasChildren: boolean, checking = false): PromptSection {
  if (!FINISHED_SECTIONS.includes(base)) return base
  return parentStepState(stages, hasChildren, checking) ?? base
}
