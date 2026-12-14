// The helpers running on the helper host right now (helperHost.ts), by run id: a leaf module, so the pause
// (pauseControl.ts) and the tool gate (toolGate.ts) can ask "does this helper keep running through a restart?"
// without importing the host's code. Restart & update leaves these running (they aren't paused, waited for or put
// in the resume plan); every other pause (Pause all and quit, the usage pause, yours) still holds them.

const hosted = new Map<string, { projectId: string; sid: string }>()

export function addHostedRun(runId: string, projectId: string, sid: string): void {
  hosted.set(runId, { projectId, sid })
}

export function removeHostedRun(runId: string, sid?: string): void {
  if (sid && hosted.get(runId)?.sid !== sid) return
  hosted.delete(runId)
}

export function hostedRunIds(projectId?: string): string[] {
  return [...hosted].filter(([, h]) => !projectId || h.projectId === projectId).map(([id]) => id)
}

export function isHostedRun(runId: string): boolean {
  return hosted.has(runId)
}

export function hostedSid(runId: string): string | undefined {
  return hosted.get(runId)?.sid
}
