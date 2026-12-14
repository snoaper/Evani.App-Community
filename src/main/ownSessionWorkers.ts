// The workers running in a session of their own right now (a worker you put on another
// usage account than its orchestrator's: workerAccount.ts). A leaf module, so chat.ts can
// count them with the orchestrator's own workers and stop them, without an import cycle.

import { isShredding } from './shredGate'
import { helperBudget } from './helperBudget'

interface Live {
  projectId: string
  stop: () => void
  ended: Promise<void>
  resolve: () => void
}

const live = new Map<string, Live>() // run id -> its session

export function addOwnSessionWorker(runId: string, projectId: string, stop: () => void): void {
  let resolve!: () => void
  const ended = new Promise<void>((done) => { resolve = done })
  live.set(runId, { projectId, stop, ended, resolve })
  helperBudget?.watch(projectId, runId)
  kept.delete(runId)
  // Shred project (shredGate.ts): a session of a project being shredded that started anyway is ended at once.
  if (isShredding(projectId)) queueMicrotask(() => { stopOwnSessionWorker(runId) })
}

export function removeOwnSessionWorker(runId: string): void {
  helperBudget?.end(runId)
  live.get(runId)?.resolve()
  live.delete(runId)
}

export async function stopBoundOwnSessionWorker(projectId: string, runId: string): Promise<boolean> {
  const w = live.get(runId)
  if (!w) return false
  if (w.projectId !== projectId) throw Error('That worker belongs to another project.')
  w.stop()
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    await Promise.race([w.ended, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(Error('The original worker has not acknowledged its stop. No replacement was started.')), 15_000) })])
    return true
  } finally { clearTimeout(timer) }
}

// Helpers still running on the helper host after a restart that this window hasn't taken back yet (helperHost.ts
// noteKeptHelpers, then reattachHostedHelpers releases each one as it reaches it). They are working, so every "is it
// still running?" check below counts them: nothing ends, continues or restarts them in the minutes the take-back can need.
// (2026-11-03: the take-back took 6 minutes; meanwhile the restart's checks marked 8 live helpers failed, and restarting
// them gave each a second copy on the same conversation.) A safety limit lets go of one the take-back never reached.
export const KEPT_MAX_MS = 30 * 60_000
const kept = new Map<string, { projectId: string; until: number }>() // run id -> its project
export function keepOnHost(runId: string, projectId: string, now = Date.now()): void {
  if (!live.has(runId)) kept.set(runId, { projectId, until: now + KEPT_MAX_MS })
}
export function releaseKept(runId: string): void {
  kept.delete(runId)
}
export function keptOnHost(runId: string, now = Date.now()): boolean {
  const k = kept.get(runId)
  if (!k) return false
  if (now <= k.until) return true
  kept.delete(runId)
  return false
}
// A session of this window's own (not one still waiting on the host to be taken back).
export const hasOwnSession = (runId: string): boolean => live.has(runId)

// The run ids still working for a project: this window's sessions and the helpers on the host it hasn't taken back yet.
export function ownSessionWorkers(projectId: string): string[] {
  const out = [...live].filter(([, w]) => w.projectId === projectId).map(([id]) => id)
  for (const [id, k] of kept) if (k.projectId === projectId && !live.has(id) && keptOnHost(id)) out.push(id)
  return out
}

// A Stop that reaches the helper host (helperHost.ts, hostStopCore.ts): a helper still on the host and not taken back
// yet has no session here, so its Stop goes to the host, which is asked to end it and checked until it has (the
// review's C-R2). A session of this window's own that runs on the host is checked too, a little later (`own`).
type HostStopper = (runId: string, projectId: string, own: boolean) => void
let hostStopper: HostStopper | null = null
export function setHostStopper(fn: HostStopper | null): void {
  hostStopper = fn
}

// A helper whose engine runs on a helper host with no window of this one holding it (its project, or null): set by
// helperHost.ts. A Stop reaches it there even after the kept window above ran out (2026-11-19: helpers the restart's
// take-back never reached outlived KEPT_MAX_MS, and from then a Stop no longer reached their engines).
type HostedRunning = (runId: string) => string | null
let hostedRunning: HostedRunning | null = null
export function setHostedRunning(fn: HostedRunning | null): void {
  hostedRunning = fn
}

// Stop one (true: it was one of these).
export function stopOwnSessionWorker(runId: string): boolean {
  const w = live.get(runId)
  if (!w) {
    // Still on the helper host after a restart: kept (counted as working) until the host confirms it ended.
    const k = kept.get(runId)
    if (!k || !keptOnHost(runId)) {
      let projectId: string | null = null
      try {
        projectId = hostedRunning?.(runId) ?? null
      } catch {
        projectId = null
      }
      if (!projectId) return false
      try {
        hostStopper?.(runId, projectId, false)
      } catch {
        // The take-back refuses a stopped helper and ends it on the host.
      }
      return true
    }
    try {
      hostStopper?.(runId, k.projectId, false)
    } catch {
      // Tried again by the take-back, which refuses a stopped helper and ends it on the host.
    }
    return true
  }
  live.delete(runId)
  try {
    helperBudget?.end(runId)
    w.stop()
  } catch {
    // Already gone.
  }
  try {
    hostStopper?.(runId, w.projectId, true)
  } catch {
    // Only a check.
  }
  return true
}

// Stop every one of these projects' (all projects when left out), the helpers still on the helper host among them.
export function stopOwnSessionWorkers(projectIds?: readonly string[]): string[] {
  const ids = [...live].filter(([, w]) => !projectIds || projectIds.includes(w.projectId)).map(([id]) => id)
  for (const [id, k] of kept) if (!live.has(id) && (!projectIds || projectIds.includes(k.projectId)) && keptOnHost(id)) ids.push(id)
  for (const id of ids) stopOwnSessionWorker(id)
  return ids
}

// Helpers being prepared in this window (their row is written, their engine not started yet): not a ghost
// (ghostWorkerCore.ts), and not to be started twice. Set by threadDirect.ts around the start.
const preparing = new Set<string>() // `${projectId}:${runId}`
export function markHelperPreparing(projectId: string, runId: string, on: boolean): void {
  const k = `${projectId}:${runId}`
  if (on) preparing.add(k)
  else preparing.delete(k)
}
export const helperPreparing = (projectId: string, runId: string): boolean => preparing.has(`${projectId}:${runId}`)

// A helper working in a session of its own (on another account, an OpenAI or other model's helper, one on the helper
// host, or one this window runs or still has to take back): the orchestrator's session ending by itself doesn't end
// it, so it is never marked failed with it (the review's P1-R6: every running helper was, these too).
export function hasSessionOfItsOwn(
  projectId: string,
  run: { id: string; workerSessionId?: string; codexThreadId?: string; codexModel?: string; modelProvider?: unknown }
): boolean {
  return !!(run.workerSessionId || run.codexThreadId || run.codexModel || run.modelProvider) || ownSessionWorkers(projectId).includes(run.id) || keptOnHost(run.id)
}
