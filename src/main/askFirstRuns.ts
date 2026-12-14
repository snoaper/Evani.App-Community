// Which jobs are in ask-first mode (src/shared/askFirst.ts; the Evani Bible's SAFE-29), read from the project's own run
// records (Evani.App's storage: never Claude Code's settings files). A leaf module (activity.ts only), so chat.ts, the
// worker starts and the thread starts can all ask it without an import cycle.

import { getActivity } from './activity'
import { askFirstCarried, askFirstOf, GEMINI_ASK_FIRST_WORDS, type AskFirstMark } from '../shared/askFirst'

// The Gemini helpers running now (geminiWorker.ts adds each before its first step and drops it when it ends). Their steps
// are ask-first even when the run's record can't be found (trimmed, removed, unreadable): fail closed (review 6 N7).
const liveGemini = new Map<string, number>()
export function markGeminiRun(runId: string): void {
  liveGemini.set(runId, Date.now())
}
export function unmarkGeminiRun(runId: string): void {
  liveGemini.delete(runId)
}

/** The job's ask-first mark: the run's own, or the one of a run it carries on. Never for the orchestrator itself. */
export function askFirstMark(projectId: string, runId: string | undefined | null): AskFirstMark | undefined {
  if (!runId || runId === 'orchestrator') return undefined
  const gemini = liveGemini.get(runId)
  if (gemini !== undefined) return { at: gemini, blocked: GEMINI_ASK_FIRST_WORDS }
  try {
    return askFirstOf(getActivity(projectId).runs, runId)
  } catch {
    return undefined
  }
}

export const askFirstRun = (projectId: string, runId: string | undefined | null): boolean => !!askFirstMark(projectId, runId)

/** A start whose brief carries on an ask-first job (its thread link names it): the new helper is in that mode too. */
export function askFirstCarriedBy(projectId: string, prompt: string | null | undefined): AskFirstMark | undefined {
  try {
    return askFirstCarried(getActivity(projectId).runs, prompt)
  } catch {
    return undefined
  }
}
