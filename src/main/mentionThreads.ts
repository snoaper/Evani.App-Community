// The project's threads for "@" mentions, read in the main process (src/shared/mentions.ts): used when a sent
// message is edited and goes out again, so a thread mentioned in it still carries its id, status and report.
// The open "needs you" cards come in through setMentionAsks (threadOverview.ts, at start-up), so this file stays
// light enough for promptEngineer.ts to import.
// Each thread is named as its row in the Threads tab names it (src/shared/threadTitle.ts), the same as the window's
// picker, so the labels it wrote are found here too: from the project's latest request list (promptEngineer.ts
// getSentMessageViews hands each one it builds to rememberSentViews) and the tab's grouping setting.

import { buildMentionThreads, type MentionThread } from '../shared/mentions'
import type { SentMessageView } from '../shared/sentMessageEdits'
import type { Settings } from '../shared/types'
import type { CardLike } from '../shared/waitingOnYou'
import { shownPromptGroups } from '../shared/threadTopics'
import { threadTitles } from '../shared/threadTitle'
import { activityForViews } from './activity'

let asksOf: (projectId: string) => CardLike[] = () => []
let groupingOf: () => Settings['threadGrouping'] = () => undefined
let folderOf: (projectId: string) => string = () => ''
const sentViews = new Map<string, readonly SentMessageView[]>()

export function setMentionAsks(fn: (projectId: string) => CardLike[]): void {
  asksOf = fn
}
// The tab's grouping setting and a project's folder (threadOverview.ts, at start-up, with setMentionAsks).
export function setMentionTitleFacts(grouping: () => Settings['threadGrouping'], folder: (projectId: string) => string): void {
  groupingOf = grouping
  folderOf = folder
}
export function rememberSentViews(projectId: string, list: readonly SentMessageView[]): void {
  sentViews.set(projectId, list)
}

export function mentionThreadsFor(projectId: string): MentionThread[] {
  try {
    // Stage 5 S2: with the job record's views (jobs.readers on: the note gives the record's status words).
    const a = activityForViews(projectId)
    let titles: Map<string, string> | null = null
    try {
      titles = threadTitles(shownPromptGroups(a.runs, [...(sentViews.get(projectId) ?? [])], projectId, folderOf(projectId), groupingOf(), Date.now()))
    } catch {
      titles = null
    }
    return buildMentionThreads(a.runs, asksOf(projectId), projectId, Date.now(), a.jobs, titles)
  } catch {
    return []
  }
}
