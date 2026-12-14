// A research helper (the researcher worker) delivers one thing: its Prior art report, saved by
// Evani.App into .vibedeck/research/ (src/main/research.ts records AgentRun.researchReport). Once
// that is saved the thread is finished: no help notice, no "being checked" or "delivery
// unconfirmed", and the saved report is not an uncommitted change it left behind. Import-free.

export interface ResearchRunFacts {
  worker?: string
  endedAt?: number
  end?: { kind?: string }
  researchReport?: { file: string; at: number }
}

// Its report was saved (for its current end: a restart clears the record, src/main/activity.ts).
export const researchDelivered = (run: ResearchRunFacts): boolean => !!run.researchReport?.file?.trim()

// Finished for good: ended, not stopped by the user, and its report saved.
export const researchFinished = (run: ResearchRunFacts): boolean =>
  !!run.endedAt && run.end?.kind !== 'stopped' && researchDelivered(run)

// Its saved report lives in the research folder; those files are its delivery, not leftover changes.
export const RESEARCH_FOLDER = '.vibedeck/research/'
export const isResearchFile = (file: string): boolean =>
  file.replace(/\\/g, '/').replace(/^\.\//, '').toLowerCase().includes(RESEARCH_FOLDER)

// What someone sees when they message a helper that has already finished its job.
export const FINISHED_HELPER_NOTICE = 'This helper has finished. Start a fresh helper to follow up?'
