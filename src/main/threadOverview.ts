// list_threads and get_thread, wired to the app's data (the rules: src/shared/threadOverview.ts;
// the tool definitions: threadOverviewTool.ts). Strictly read-only: it reads the activity store,
// the asks, the paused jobs, the sent messages and the newest cached review, and writes nothing.
// It never runs a review itself (that runs git and raises cards): it reads the one the Threads
// tab last made (threadReview.ts cachedThreadReviews). Secrets are stripped from the answer.

import type { AskRequest } from '../shared/askUser'
import type { SentMessageView } from '../shared/sentMessageEdits'
import { getThreadAnswer, listThreadsAnswer, type OverviewFacts } from '../shared/threadOverview'
import { peerGetAnswer, peerListAnswer } from '../shared/peerThreads'
import { directWorkActive } from './directProjectWorkCore'
import { getActivity } from './activity'
import { askRequests } from './askUserControl'
import { jobPauses } from './jobPause'
import { setMentionAsks, setMentionTitleFacts } from './mentionThreads'
import { scrub } from './remoteApiCore'
import { findProject, getNextSteps, getState, getThreadMarks } from './store'
import { cachedThreadReviews } from './threadReview'
import { computerPlaceOf } from './computerQueue'
import { setThreadOverviewDesk } from './threadOverviewTool'
import { storedCarryOnText } from './carryOnRef'

async function sentViews(projectId: string): Promise<SentMessageView[]> {
  try {
    return await (await import('./promptEngineer')).getSentMessageViews(projectId)
  } catch {
    return []
  }
}

// Also read by threadRepair.ts (orchestrator-first recovery and the repair tools).
export async function factsFor(projectId: string): Promise<OverviewFacts> {
  const project = findProject(projectId)
  const activity = getActivity(projectId)
  const cached = cachedThreadReviews(projectId)
  return {
    projectId,
    folder: project.path,
    now: Date.now(),
    runs: activity.runs,
    ...(activity.historyFrom !== undefined ? { historyFrom: activity.historyFrom } : {}),
    waiting: activity.waiting,
    asks: askRequests().filter((r: AskRequest) => r.projectId === projectId && !r.holding),
    reviews: cached?.reviews ?? null,
    ...(cached ? { reviewsCheckedAt: cached.checkedAt } : {}),
    pausedJobs: new Set(jobPauses().filter((v) => v.projectId === projectId && (v.phase === 'paused' || v.phase === 'resuming')).map((v) => v.agentId)),
    submissions: await sentViews(projectId),
    archives: project.promptArchives,
    marks: getThreadMarks(projectId),
    // The rows exactly as the Threads tab groups them (by topic unless switched back to by request).
    tabGrouping: getState().settings.threadGrouping === 'request' ? 'request' : 'topic',
    // Next steps sent since a thread started: what its report leaves for later is already on its way (a note, not
    // "partly delivered"), as Stage 5 S5's endings read it (jobEndings.ts nextStepsSent).
    nextStepsSent: (since) => {
      try { return getNextSteps(projectId).steps.filter((s) => s.status === 'sent' && (s.sentAt ?? 0) >= since).map((s) => s.title) } catch { return [] }
    },
    // A live helper whose heavy step waits in the computer queue: its place in line (workingTruth.ts computerSlotWords).
    computerPlace: (runId) => computerPlaceOf(projectId, runId)
  }
}

// Stage 5 S2: what list_threads, get_thread and the repair notices read: today's facts with the job record's views
// (jobReaders.ts; with jobs.readers on they answer from the record, the same words the Threads tab and the phone show).
// The record's own pass (jobShadow.ts) keeps reading factsFor: the record is fed from today's answers, never itself.
export async function viewFactsFor(projectId: string): Promise<OverviewFacts> {
  const f = await factsFor(projectId)
  try {
    return (await import('./jobReaders')).withRecords(f)
  } catch {
    return f
  }
}

const failed = (e: unknown) => ({ text: `Could not read the threads: ${e instanceof Error ? e.message : String(e)}`, isError: true })

// What this PC answers a PC this project is synced with that asks for its jobs (ORCH-38; projectSync.ts gives these to
// the sync engine): the same views as list_threads and get_thread here, scrubbed the same way, read-only.
export const peerThreadAnswers = {
  list: async (projectId: string, filter: string | undefined, maxBytes: number) => {
    try {
      return peerListAnswer(await viewFactsFor(projectId), filter, scrub, maxBytes, directWorkActive(projectId))
    } catch (e) {
      return failed(e)
    }
  },
  get: async (projectId: string, id: string, maxBytes: number) => {
    try {
      return peerGetAnswer(await viewFactsFor(projectId), id, scrub, maxBytes, directWorkActive(projectId))
    } catch (e) {
      return failed(e)
    }
  }
}

export function setupThreadOverview(): void {
  setMentionAsks((projectId) => askRequests().filter((r: AskRequest) => r.projectId === projectId && !r.holding))
  setMentionTitleFacts(() => getState().settings.threadGrouping, (projectId) => { try { return findProject(projectId).path } catch { return '' } })
  setThreadOverviewDesk({
    list: async (projectId, filter) => {
      try {
        return listThreadsAnswer(await viewFactsFor(projectId), filter, scrub)
      } catch (e) {
        return failed(e)
      }
    },
    get: async (projectId, id, part) => {
      try {
        // The full brief kept for a helper that handed over (ORCH-31): the notice only summarises it.
        if (part === 'handover') {
          const kept = storedCarryOnText(projectId, String(id ?? '').trim())
          return kept
            ? { text: scrub(kept), isError: false }
            : { text: `Evani.App keeps no hand-over brief for ${id}: it didn't hand over, or its brief is no longer kept. Leave out part for the thread's details.`, isError: true }
        }
        return getThreadAnswer(await viewFactsFor(projectId), id, scrub)
      } catch (e) {
        return failed(e)
      }
    }
  })
}
