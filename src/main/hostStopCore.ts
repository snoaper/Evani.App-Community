// A Stop that reaches a helper still running on the helper host (the review's C-R2, C-T1 and B7-R6): after a restart, a
// helper the host kept running is "kept" until this window takes it back (ownSessionWorkers.ts keepOnHost). Its Stop
// used to look only at this window's own sessions, so nothing reached the host: the row said "stopped" while the helper
// kept working, and spending, on the host. Now its Stop asks the host to end it (the host's existing `kill`, so the
// host's protocol is unchanged) and checks that it really ended; until then the row says so plainly (stopHold.ts
// STOP_UNCONFIRMED_*), and it keeps trying while the engine runs.
//
// A Stop holds (stopHold.ts; the Evani Bible's JOBS rule): once the run is no longer held by a stop (the owner started
// it again), or the engine was started after the Stop, nothing here touches it.
//
// Plain logic (no Electron, no sockets), so tests/hostStop.test.mjs runs it with a stub host.

import { STOP_UNCONFIRMED_SENDING, STOP_UNCONFIRMED_UNREACHABLE } from '../shared/stopHold'

export interface HostStopRecord {
  sid: string // the host's session id
  pid: number // the engine's process
  hostPid: number // the host's process
  startedAt?: number // when the engine started (ms)
  exited?: boolean // the host's record says it has ended
}

export interface HostStopDeps {
  // The host's saved records of this run (any state).
  records(runId: string): HostStopRecord[]
  alive(pid: number): boolean
  // Ask the host to end it: 'sent' once the host answered (it ended it, or doesn't have it), 'unreachable' when it
  // couldn't be reached.
  kill(hostPid: number, sid: string): Promise<'sent' | 'unreachable'>
  // Is the run still held by a stop? (stopHold.ts heldByStop on its fresh record.) False: started again, so left alone.
  stopped(projectId: string, runId: string): boolean
  // The row's words while it isn't confirmed (null: confirmed, back to the stopped end's own words).
  mark(projectId: string, runId: string, words: string | null): void
  // Confirmed ended on the host (helperHost.ts: no longer counted as kept).
  confirmed(projectId: string, runId: string): void
  // Evani.App is leaving for a restart: nothing is ended now (the next start's take-back refuses a stopped run).
  leaving?(): boolean
  after(ms: number, fn: () => void): void
  now(): number
  log(line: string): void
}

export const HOST_STOP_FIRST_MS = 5_000 // the first check after the Stop was sent
export const HOST_STOP_MAX_MS = 60_000 // later tries back off to once a minute

interface Pending {
  projectId: string
  since: number // when Stop was pressed: engines started later belong to a new start
  tries: number
  marked: boolean
}

export function createHostStop(d: HostStopDeps) {
  const pending = new Map<string, Pending>() // by run id

  const running = (runId: string, since: number) =>
    d.records(runId).filter((r) => !r.exited && (r.startedAt ?? 0) <= since && d.alive(r.pid))

  async function attempt(runId: string): Promise<void> {
    const e = pending.get(runId)
    if (!e) return
    // Started again since (the owner's word): its new engine is his.
    if (!d.stopped(e.projectId, runId)) {
      pending.delete(runId)
      if (e.marked) d.mark(e.projectId, runId, null)
      return
    }
    if (d.leaving?.()) {
      pending.delete(runId)
      return
    }
    const left = running(runId, e.since)
    if (!left.length) {
      pending.delete(runId)
      if (e.marked) d.mark(e.projectId, runId, null)
      d.confirmed(e.projectId, runId)
      if (e.tries) d.log(`${runId}: stop confirmed, it has ended on the helper host`)
      return
    }
    const answers = await Promise.all(
      left.map((r) => (d.alive(r.hostPid) ? d.kill(r.hostPid, r.sid).catch(() => 'unreachable' as const) : Promise.resolve('unreachable' as const)))
    )
    if (!pending.has(runId)) return
    const reached = answers.every((a) => a === 'sent')
    e.tries++
    e.marked = true
    d.mark(e.projectId, runId, reached ? STOP_UNCONFIRMED_SENDING : STOP_UNCONFIRMED_UNREACHABLE)
    if (e.tries === 1 || !reached) d.log(`${runId}: ${reached ? 'asked the helper host to end it' : 'could not reach the helper host to end it'} (try ${e.tries}); checking again`)
    d.after(Math.min(HOST_STOP_FIRST_MS * 2 ** (e.tries - 1), HOST_STOP_MAX_MS), () => void attempt(runId).catch((x) => d.log(`${runId}: ${(x as Error).message}`)))
  }

  return {
    // Stop pressed on a helper the host may still run. `delayMs`: wait before the first look (a session of this window's
    // own was just told to stop, which ends its engine by itself).
    stop(projectId: string, runId: string, delayMs = 0): void {
      if (pending.has(runId)) return
      pending.set(runId, { projectId, since: d.now(), tries: 0, marked: false })
      d.after(delayMs, () => void attempt(runId).catch((x) => d.log(`${runId}: ${(x as Error).message}`)))
    },
    pending: (runId: string): boolean => pending.has(runId)
  }
}

export type HostStop = ReturnType<typeof createHostStop>
