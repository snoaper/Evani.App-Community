// Disk clean-up's background passes wait while Evani.Live is streaming (no Electron).
//
// Why (the owner's brief of 29 Nov 2026): the phone camera's pictures reach the stream through Evani.App's main
// process, and a clean-up pass shared it with them: on 24 Nov a two-hour stream froze 54 times. The passes hand the main
// process back as they go now (pacedCore.ts), and on top of that none starts while a stream is live: a pass that comes
// due then (the timers, a job's end) is remembered, once per kind, and runs RESUME_AFTER_MS after the stream ends.
// Only the background passes wait: the owner's own Check, his deletes and the tab's calls never do.
// Wired in diskClean.ts (liveProtectCore.ts says when a stream is live). Tests: tests/diskNoStall.test.mjs.

export const RESUME_AFTER_MS = 60_000

export interface LiveHoldDeps {
  live(): boolean
  // Calls `fn` whenever the stream's state changes (it started or ended).
  onChange(fn: () => void): void
  later?(fn: () => void, ms: number): void
  log?(line: string): void
}

export interface LiveHold {
  // Runs `fn` now, or (while a stream is live) after it ends. `key`: one waiting run per key (a second replaces it).
  run(key: string, fn: () => void): boolean
  waiting(): string[]
}

export function createLiveHold(d: LiveHoldDeps): LiveHold {
  const waiting = new Map<string, () => void>()
  const later = d.later ?? ((fn, ms) => void setTimeout(fn, ms).unref?.())
  let resuming = false
  const resume = (): void => {
    resuming = false
    if (d.live()) return // live again meanwhile: they keep waiting
    const runs = [...waiting.entries()]
    waiting.clear()
    if (runs.length) d.log?.(`disk clean-up: the stream ended; running what waited for it (${runs.map(([k]) => k).join(', ')})`)
    for (const [, fn] of runs) {
      try {
        fn()
      } catch (e) {
        d.log?.(`disk clean-up: ${(e as Error).message}`)
      }
    }
  }
  d.onChange(() => {
    if (d.live() || !waiting.size || resuming) return
    resuming = true
    later(resume, RESUME_AFTER_MS)
  })
  return {
    run(key, fn) {
      if (!d.live()) {
        fn()
        return true
      }
      if (!waiting.has(key)) d.log?.(`disk clean-up: ${key} waits until the live stream ends`)
      waiting.set(key, fn)
      return false
    },
    waiting: () => [...waiting.keys()]
  }
}
