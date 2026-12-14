// Where a helper a custom tab started reports (src/main/tabAbilitiesCore.ts, TOOL-26): its turn's end goes to
// the tab, not to the orchestrator (no orchestrator in between), and its messages feed the tab's progress events
// and usage counter. The worker paths (workerAccount.ts runWorker and runCodexWorker, threadDirect.ts
// resumeClaudeHelper) call these; customTabs.ts sets the sink at start, before any helper can end (a helper
// that kept running through a restart still reports to its tab). No imports: safe from every module.

export interface TabAgentSink {
  // The helper is one a tab started (its record is kept across restarts).
  owns(projectId: string, runId: string): boolean
  // One message of its session (progress, and the usage Claude Code reports).
  message(projectId: string, runId: string, m: unknown): void
  // Its turn ended (its run's end is already recorded). True: it is a tab's helper, so no orchestrator report.
  finished(projectId: string, runId: string, outcome: string): boolean
  // Its turn ended while commands it started in the background still run (their short names), or it woke (null): the tab
  // is told it waits on a job, and agents.send queues for it (TOOL-26).
  background(projectId: string, runId: string, jobs: readonly string[] | null): void
}

let sink: TabAgentSink | null = null

export function setTabAgentSink(s: TabAgentSink | null): void {
  sink = s
}

export const tabOwnsAgent = (projectId: string, runId: string): boolean => {
  try {
    return !!sink?.owns(projectId, runId)
  } catch {
    return false
  }
}

export function tabAgentMessage(projectId: string, runId: string, m: unknown): void {
  try {
    sink?.message(projectId, runId, m)
  } catch {
    // progress is best effort
  }
}

export function tabAgentBackground(projectId: string, runId: string, jobs: readonly string[] | null): void {
  try {
    sink?.background(projectId, runId, jobs)
  } catch {
    // progress is best effort
  }
}

export function tabAgentFinished(projectId: string, runId: string, outcome: string): boolean {
  try {
    return !!sink?.finished(projectId, runId, outcome)
  } catch {
    return false
  }
}
