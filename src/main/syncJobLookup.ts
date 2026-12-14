// Project sync and the merge gate (docs/sync-with.md; review 4, SF-7): which of this PC's requests are jobs typed on
// the owner's other PC that run here in a work folder of their own. projectSync.ts sets the lookup; addinHooks.ts
// reads it before a helper's `git merge` (mergeGateCore.ts). A small file of its own, so the gate needn't load the
// sync wiring. Electron-free.
//
// The same for the owner's Stop (stopWork.ts; fresh review MF-1): his Stop in a synced project's chat stops the jobs
// typed here that run, or wait, on another PC too. And for CEO mode (askUserControl.ts; fresh review SF-4): a job typed
// in CEO mode on the owner's other PC runs under CEO mode's rules here.

export interface SyncJobHere {
  work: string // the job's own work folder on this PC
  branch: string // its branch there: evani-sync/<job id>
}

let lookup: (submissionId: string) => SyncJobHere | null = () => null

export function setSyncJobLookup(fn: (submissionId: string) => SyncJobHere | null): void {
  lookup = fn
}

// null: not such a job (or nothing is known: the gate's other rules still apply).
export function syncJobHere(submissionId: string | null | undefined): SyncJobHere | null {
  if (!submissionId) return null
  try {
    return lookup(submissionId)
  } catch {
    return null
  }
}

// ---- The data guard: a helper of such a job writes in that job's own work folder (dataGuardCore.ts) ----

export interface SyncWorkFolder {
  folder: string // <data folder>/project-sync/files/<sync id>/w/<job id>
  job: string // the job's whole id: the folder's own name
}

let workOf: (projectId: string, agentId: string) => SyncWorkFolder | null = () => null

export function setSyncWorkLookup(fn: (projectId: string, agentId: string) => SyncWorkFolder | null): void {
  workOf = fn
}

// The work folder a helper (by Claude Code's agent_id) may write in: the request it was filed under is a job placed here
// from the owner's other PC that still runs here. null: none (the chat's own turn, any other helper, or nothing known).
export function syncWorkOfHelper(projectId: string | undefined, agentId: unknown): SyncWorkFolder | null {
  if (!projectId || typeof agentId !== 'string' || !agentId || agentId === 'orchestrator') return null
  try {
    return workOf(projectId, agentId)
  } catch {
    return null
  }
}

// ---- The owner's Stop ----

let stopTyped: (projectId: string) => Promise<number> = async () => 0

export function setSyncStop(fn: (projectId: string) => Promise<number>): void {
  stopTyped = fn
}

// How many jobs of the project, typed on this PC, were with (or waited for) another PC and were stopped there.
export async function stopSyncedJobs(projectId: string): Promise<number> {
  try {
    return await stopTyped(projectId)
  } catch {
    return 0
  }
}

// ---- A job's own mode (OWN-13: a job keeps the mode it was requested in; re-review 4, SF-2) ----

let setMode: (submissionId: string, ceo: boolean) => Promise<boolean> = async () => false

export function setSyncJobModeHook(fn: (submissionId: string, ceo: boolean) => Promise<boolean>): void {
  setMode = fn
}

// The hook for CEO mode's per-job permission: the mode of ONE job typed on this PC changed (the owner set it for that
// job). When that job runs on another PC, that PC follows it (confirmed, sent again until it does). Switching CEO mode
// itself on or off must NOT call this for jobs already asked for: each keeps the mode it was requested in. false: not
// a job sync knows of here (it runs on this PC, or it has ended), so this PC's own record of its mode is all there is.
export async function syncSetJobMode(submissionId: string, ceo: boolean): Promise<boolean> {
  try {
    return await setMode(submissionId, ceo)
  } catch {
    return false
  }
}

// ---- CEO mode carried over from the PC a job was typed on ----

export interface SyncCeoLookup {
  job(submissionId: string): boolean // this request is such a job, still running here
  turn(projectId: string): boolean // the chat's own turn is such a job's now
}

let ceo: SyncCeoLookup = { job: () => false, turn: () => false }

export function setSyncCeoLookup(fn: SyncCeoLookup): void {
  ceo = fn
}

// CEO mode applies to this card because of a synced job: `agentId` 'orchestrator' (or none) is the chat's own turn,
// otherwise a helper, by the request it was started for. false when unknown: nothing is decided for the owner.
export function syncCeoFor(projectId: string, agentId: string | undefined, submissionOf: (agentId: string) => string | null | undefined): boolean {
  try {
    if (!agentId || agentId === 'orchestrator') return ceo.turn(projectId)
    const submissionId = submissionOf(agentId)
    return !!submissionId && ceo.job(submissionId)
  } catch {
    return false
  }
}
