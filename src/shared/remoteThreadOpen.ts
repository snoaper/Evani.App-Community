// Opening a thread on the phone (docs/remote.md, "Threads on the phone"). A tap on a thread in the phone's
// Threads pane opens the desktop's own thread view (ThreadView.tsx) over the list, drawn from the thread list
// the phone already has, and asks the PC for that thread afresh (`threads.detail`, view scope). What the answer
// means for the phone:
//   fresh   the PC sent it: the view shows the PC's latest
//   gone    the PC has no such thread any more: the view closes, with a message saying so
//   stale   the PC couldn't answer, but the phone has the thread: the view stays, with a message
//   failed  the PC couldn't answer and the phone has nothing to show: the view closes, with a message
// Plain code, no browser or Electron, so the tests can run it.

import type { AgentRun, ProjectActivity } from './types'

export type ThreadOpenResult =
  | { kind: 'fresh'; run: AgentRun }
  | { kind: 'gone' | 'stale' | 'failed'; message: string }

export const THREAD_GONE_TEXT = "This thread isn't on your PC any more, so it can't be opened. The list catches up in a moment."
export const threadFailedText = (why: string): string => `Couldn't open this thread: ${why || 'your PC did not answer'}. Try again in a moment.`
export const threadStaleText = (why: string): string => `Couldn't get the latest of this thread from your PC (${why || 'it did not answer'}). Showing what this phone last had.`

const whyOf = (e: unknown): string => {
  const text = e instanceof Error ? e.message : typeof e === 'string' ? e : ''
  return text.replace(/^Error:\s*/, '').replace(/[.\s]+$/, '').slice(0, 200)
}

export interface ThreadOpenDeps {
  call: (method: string, args: unknown[]) => Promise<unknown>
  known: (projectId: string, agentId: string) => boolean // whether the phone's own list has the thread
}

// Ask the PC for one thread; never throws.
export async function openThreadOnPhone(deps: ThreadOpenDeps, projectId: string, agentId: string): Promise<ThreadOpenResult> {
  let answer: unknown
  try {
    answer = await deps.call('threads.detail', [projectId, agentId])
  } catch (e) {
    const why = whyOf(e)
    return deps.known(projectId, agentId) ? { kind: 'stale', message: threadStaleText(why) } : { kind: 'failed', message: threadFailedText(why) }
  }
  const run = answer && typeof answer === 'object' ? (answer as { run?: unknown }).run : undefined
  if (run && typeof run === 'object' && (run as AgentRun).id === agentId && typeof (run as AgentRun).task === 'string') return { kind: 'fresh', run: run as AgentRun }
  return { kind: 'gone', message: THREAD_GONE_TEXT }
}

// The phone's list with the PC's fresh copy of one thread in place of the one it had.
export function withFreshRun(activities: Record<string, ProjectActivity>, projectId: string, run: AgentRun): Record<string, ProjectActivity> {
  const activity = activities[projectId]
  if (!activity || !activity.runs.some((r) => r.id === run.id)) return activities
  return { ...activities, [projectId]: { ...activity, runs: activity.runs.map((r) => (r.id === run.id ? run : r)) } }
}
