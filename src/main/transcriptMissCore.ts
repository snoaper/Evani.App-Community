// Finished workers whose transcript isn't anywhere (an old task's, or another account's that's gone),
// remembered so a thread review doesn't look for it again on every pass (threadReview.ts scanRun;
// lag fix, 2026-10-26). Each look lists every account's Claude Code project and session folders
// without yielding (transcript.ts agentFile): ~140 disk calls a task with three accounts, and a review
// pass looked again for every such task, a 0.9 s stall of the main process on a test copy with one
// account's folders and several seconds on the owner's (health.log's unlabelled 5-7 s stalls).
// Looked for again after `ttlMs`, or as soon as the task changes; a running worker's absence is never
// remembered (its file can appear any moment). No Electron: tests/startupStalls.test.mjs.

export interface MissRun {
  endedAt?: number
  lastAt?: number
}

export function createMissMemory(o: { ttlMs: number; max: number; now?: () => number }) {
  const now = o.now ?? Date.now
  const misses = new Map<string, { at: number; endedAt: number; lastAt?: number }>()
  return {
    // True while this task's transcript is known to be missing (skip the look).
    known(key: string, run: MissRun): boolean {
      const m = misses.get(key)
      if (!m) return false
      if (m.endedAt === run.endedAt && m.lastAt === run.lastAt && now() - m.at < o.ttlMs) return true
      misses.delete(key)
      return false
    },
    // The look found nothing.
    note(key: string, run: MissRun): void {
      if (!run.endedAt) return
      misses.delete(key)
      misses.set(key, { at: now(), endedAt: run.endedAt, lastAt: run.lastAt })
      if (misses.size > o.max) misses.delete(misses.keys().next().value!)
    },
    // The look found it.
    found(key: string): void {
      misses.delete(key)
    },
    size: () => misses.size
  }
}
