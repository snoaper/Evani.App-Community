// One name for every thread: the name its row in the Threads tab (the Agenda's Working list …) shows.
//
// Owner's report 2026-11-19: "why doesnt the @ in the chat and the actual title from the thread in working match".
// A job had two names on record: the task name the orchestrator gave its worker at start ("Add job handoff icon to
// Agenda") and its request's confirmed brief title ("Add job handoff icon to parent thread"). The tab's row for a request
// with one job reads the request's title (promptSmartTitle.ts displayTitle: a rename, else the brief's title, else the task
// name), while the "@" picker and list_threads (so the phone's chat and the other PC's list too) read the worker's task.
// Owner's choice: the name the Working list shows is the only truth, for every thread; everything else follows it.
//
// Worked out when shown, from the stored records as they are: nothing is rewritten or dropped (the worker's own task
// stays on its run and in get_thread's "task"), so threads whose names had already drifted apart read one name at once,
// and a rename (thread_edit title, which keeps the old task as recovery.originalTask) reaches every place with the next
// activity update.
//
//   rowThreadTitle(group, thread)  the name the tab's row shows for that thread
//   threadTitles(groups)           every worker id of every thread -> that name (any worker of a thread finds it)

import type { AgentRun } from './types'
import type { PromptGroup } from './promptGroups'
import type { ThreadGroup } from './threadChain'
import { displayTitle } from './promptSmartTitle'

const flat = (s: unknown): string => (typeof s === 'string' ? s.replace(/\s+/g, ' ').trim() : '')

type Group = Pick<PromptGroup, 'request' | 'submission' | 'threads'> & { topic?: string; split?: true }

// The tab draws a request with one job as one row headed by the request's title (PromptGroupRow.tsx, its job's own line
// drawn inline under it, with no name of its own); every other thread row (a job among several in a request or topic, a
// thread with no request) shows its own task name (ThreadsPanel.tsx runRow).
export function rowThreadTitle(group: Group, thread: ThreadGroup<AgentRun>): string {
  if (group.request && group.threads.length === 1 && group.threads[0] === thread) return displayTitle(group) || flat(thread.head.task)
  return flat(thread.head.task)
}

export function threadTitles(groups: readonly Group[]): Map<string, string> {
  const out = new Map<string, string>()
  for (const g of groups)
    for (const t of g.threads) {
      const title = rowThreadTitle(g, t)
      if (!title) continue
      for (const s of t.segments) out.set(s.id, title)
      out.set(t.head.id, title)
    }
  return out
}

// A thread's name from the map, else its own task name (a thread the map does not hold).
export const threadTitleOf = (titles: ReadonlyMap<string, string> | null | undefined, run: Pick<AgentRun, 'id' | 'task'>): string => titles?.get(run.id) ?? flat(run.task)
