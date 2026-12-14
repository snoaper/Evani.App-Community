// Closing a thread whose helper is still working (the owner's answer, 10 Nov 2026: "Tell the helper to wrap up, then
// close: the helper saves what it has and stops, and the thread closes by itself"). Before, every archive path refused
// such a thread ("It's still working", "Stop it first, then archive") and forgot the request, so someone had to ask
// again by hand. Now an archive of a thread with a running helper is a pending close:
//
//   begin   every run of the thread (or of the whole request row) gets `closing` (saved with the runs, so a restart
//           keeps it), its row reads "Closing…", and each running helper is told to wrap up: save what it has, finish a
//           save or merge already under way, and end its turn (DeskDeps.signal: straight into its own session, else
//           at its next step; never the thread message queue, which could wake a helper that has ended)
//   check   on every change to the project's runs (a helper ended, a task stopped): once nothing of it runs, the
//           saved archive is applied (DeskDeps.archive) and `closing` is cleared. Zero tokens: no model call, no
//           message to the orchestrator, no polling
//   force   a helper still running CLOSE_GRACE_MS after the request is stopped (DeskDeps.stop: its process tree, on the
//           helper host or in this window: taskkill /T /F on Windows, its process group on macOS) and ended as stopped
//           by Evani.App, so nothing picks it back up by itself (ORCH-30's hold); then the thread archives
//   restart Evani.App started with closes still saved: each is checked at once (a helper that ended with the app is
//           not running, so its thread archives), a helper still on the helper host is told again and its deadline
//           kept; one already past it is stopped
//   cancel  Restore (or the owner's message) while it is closing: the close is dropped, nothing is archived
//
// Archiving stays non-destructive: nothing is deleted, the helper's saved or committed work stays, and Restore brings
// the thread back. Plain logic (no Electron): tests/closingArchive.test.mjs drives it with test doubles.

import type { AgentRun, ThreadArchive, ThreadClosing } from '../shared/types'

export const CLOSE_GRACE_MS = 30_000 // the owner's confirmed default: a helper gets 30 seconds to wrap up
export const FORCE_SETTLE_MS = 15_000 // after a forced stop, the longest a helper may still be listed as running
export const CLOSING_LABEL = 'Closing…'

// What a running helper is told (DeskDeps.signal).
export function wrapUpText(by: ThreadClosing['by'], graceMs = CLOSE_GRACE_MS): string {
  const who = by === 'owner' ? 'The user' : by === 'orchestrator' ? 'The orchestrator' : 'Evani.App'
  return (
    `[Evani.App: this thread is being closed] ${who} archived this thread. Wrap up now: save what you have (write or commit work in progress, ` +
    `and finish a save or merge already under way), start nothing new, and end your turn with a two-line note of what is saved and what is left. ` +
    `If you are still working in ${Math.round(graceMs / 1000)} seconds, Evani.App stops you; nothing you saved is lost and the thread can be restored.`
  )
}

// The tools' words for a close that is under way (never an error).
export function closingText(title: string, id: string, n = 1): string {
  return `Closing "${title.replace(/\s+/g, ' ').trim().slice(0, 120)}" (${id}): ${n === 1 ? 'the helper is' : `${n} helpers are`} wrapping up; it archives by itself once ${n === 1 ? 'it stops' : 'they stop'} (at most ${Math.round(CLOSE_GRACE_MS / 1000)} seconds, then Evani.App stops ${n === 1 ? 'it' : 'them'}). Nothing is deleted; thread_restore or the user's Restore brings it back.`
}

export function makeClosing(o: { now: number; archive: ThreadArchive; by: ThreadClosing['by']; key: string; row?: string; owner?: boolean; graceMs?: number }): ThreadClosing {
  return {
    at: o.now,
    deadline: o.now + (o.graceMs ?? CLOSE_GRACE_MS),
    key: o.key,
    by: o.by,
    archive: { ...o.archive },
    ...(o.row ? { row: o.row } : {}),
    ...(o.owner ? { owner: true as const } : {})
  }
}

// Is this run's helper still running? Listed among the running tasks, or not ended and not paused (a job paused for
// Resume does nothing: it archives as it is and stays paused there, as before).
export const running = (r: Pick<AgentRun, 'id' | 'endedAt' | 'paused'>, live: (id: string) => boolean): boolean => live(r.id) || (!r.endedAt && !r.paused)

export interface DeskDeps {
  now(): number
  runs(projectId: string): readonly AgentRun[]
  projects(): readonly string[]
  live(projectId: string, runId: string): boolean // listed among the running tasks (this window or the helper host)
  mark(projectId: string, runIds: readonly string[], closing: ThreadClosing | null): void // saves `closing` on the runs
  signal(projectId: string, runId: string, text: string): void // the wrap-up note
  stop(projectId: string, runId: string): Promise<void> | void // its process tree, and its end as stopped by Evani.App
  archive(projectId: string, closing: ThreadClosing, runIds: string[]): Promise<void> | void // the saved archive, applied
  later(at: number, fn: () => void): void // a timer (tests: a fake clock)
  log?(line: string): void
}

export interface ClosingDesk {
  begin(projectId: string, runIds: readonly string[], closing: ThreadClosing): { running: string[] }
  check(projectId: string): Promise<number> // how many closes completed
  resume(): Promise<number> // at start-up
  cancel(projectId: string, runId: string): boolean
}

export function createClosingDesk(d: DeskDeps): ClosingDesk {
  const forced = new Map<string, number>() // `${projectId}\n${key}`: when its helpers were stopped
  const finishing = new Set<string>()
  const timed = new Set<string>()
  const log = (l: string) => { try { d.log?.(l) } catch { /* only a log */ } }
  const k = (projectId: string, key: string) => `${projectId}\n${key}`

  // The runs of each pending close, by its key.
  function pending(projectId: string): Map<string, AgentRun[]> {
    const out = new Map<string, AgentRun[]>()
    for (const r of d.runs(projectId)) if (r.closing) out.set(r.closing.key, [...(out.get(r.closing.key) ?? []), r])
    return out
  }

  function arm(projectId: string, at: number): void {
    const t = `${projectId}\n${at}`
    if (timed.has(t)) return
    timed.add(t)
    d.later(at, () => {
      timed.delete(t)
      void check(projectId)
    })
  }

  async function check(projectId: string): Promise<number> {
    let done = 0
    const now = d.now()
    for (const [key, runs] of pending(projectId)) {
      const id = k(projectId, key)
      if (finishing.has(id)) continue
      const closing = runs[0].closing!
      const live = runs.filter((r) => running(r, (x) => d.live(projectId, x)))
      const stoppedAt = forced.get(id)
      // Stopped by Evani.App and still listed a while later: its end is recorded as stopped, so it archives anyway.
      const settled = stoppedAt !== undefined && now - stoppedAt >= FORCE_SETTLE_MS
      if (live.length && !settled) {
        if (now >= closing.deadline && stoppedAt === undefined) {
          forced.set(id, now)
          log(`${key}: ${live.length} helper(s) still running after the wrap-up time: stopping them`)
          for (const r of live) {
            try { await d.stop(projectId, r.id) } catch (e) { log(`${r.id}: stop failed: ${e instanceof Error ? e.message : String(e)}`) }
          }
          d.mark(projectId, runs.map((r) => r.id), { ...closing, forced: now })
          arm(projectId, now + FORCE_SETTLE_MS)
          // Its stop may have ended it already.
          if (runs.some((r) => running(r, (x) => d.live(projectId, x)))) continue
        } else {
          arm(projectId, stoppedAt === undefined ? closing.deadline : stoppedAt + FORCE_SETTLE_MS)
          continue
        }
      }
      finishing.add(id)
      try {
        const ids = runs.map((r) => r.id)
        await d.archive(projectId, closing, ids)
        d.mark(projectId, ids, null)
        forced.delete(id)
        done++
        log(`${key}: closed (archived) once nothing of it ran`)
      } catch (e) {
        log(`${key}: the archive failed: ${e instanceof Error ? e.message : String(e)}; tried again with the next change`)
      } finally {
        finishing.delete(id)
      }
    }
    return done
  }

  return {
    begin(projectId, runIds, closing) {
      const runs = d.runs(projectId).filter((r) => runIds.includes(r.id))
      d.mark(projectId, runs.map((r) => r.id), closing)
      const live = runs.filter((r) => running(r, (x) => d.live(projectId, x))).map((r) => r.id)
      for (const id of live) {
        try { d.signal(projectId, id, wrapUpText(closing.by, closing.deadline - closing.at)) } catch { /* the deadline still stops it */ }
      }
      arm(projectId, closing.deadline)
      void check(projectId)
      return { running: live }
    },
    check,
    async resume() {
      let n = 0
      const now = d.now()
      for (const projectId of d.projects()) {
        for (const [, runs] of pending(projectId)) {
          const closing = runs[0].closing!
          // Still on the helper host: told again (its mail may not have reached it before the restart).
          if (now < closing.deadline) for (const r of runs) if (running(r, (x) => d.live(projectId, x))) {
            try { d.signal(projectId, r.id, wrapUpText(closing.by, closing.deadline - now)) } catch { /* the deadline still stops it */ }
          }
          // A close that had already stopped its helpers before the restart counts its settle time from then.
          if (closing.forced !== undefined) forced.set(k(projectId, closing.key), closing.forced)
        }
        n += await check(projectId)
      }
      return n
    },
    cancel(projectId, runId) {
      const run = d.runs(projectId).find((r) => r.id === runId)
      if (!run?.closing) return false
      const key = run.closing.key
      const ids = d.runs(projectId).filter((r) => r.closing?.key === key).map((r) => r.id)
      d.mark(projectId, ids, null)
      forced.delete(k(projectId, key))
      return true
    }
  }
}
