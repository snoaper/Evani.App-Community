// The weekly automatic clean-up's timing (no Electron; wired in diskClean.ts). SAFE-52.
//
// With "Remove what can go by itself" on, Evani.App runs the weekly clean-up on its own: the check of every project and
// the removal of what it decides Remove, narrower than the owner's own press (diskCleanCore.ts removeFound `weekly`:
// never a project's screenshots, release builds, older versions or results, older engines). It runs on the 6-hourly
// timer once the last run that removed (the owner's press, or the weekly run) is 7 days old or more:
//   - never in a hidden test instance, never while a check or a removal runs, and never while Evani.Live is streaming
//     (a run that comes due then waits until a minute after the stream ends: diskLiveHoldCore.ts);
//   - the first one no sooner than a week after the update that brought it (seed: with no run on record, the week counts
//     from the first start; review of 10 Dec 2026, finding 3: until then the first tick, 15 minutes after start, ran the
//     whole backlog unwatched);
//   - a run that was stopped, cancelled or failed counts as a run: the next waits a week again, not 6 hours; it is
//     stamped when it starts, so one cut short by the app closing counts too.
// Tests: tests/diskWeekly.test.mjs.

import type { LiveHold } from './diskLiveHoldCore'

export const WEEKLY_CLEAN_MS = 7 * 86_400_000

export interface WeeklyDeps {
  now: () => number
  headless: boolean // a hidden test instance: never
  enabled: () => boolean // "Remove what can go by itself"
  busy: () => boolean // a check or a removal is running
  lastCleanAt: () => number | undefined
  // Stamp a run's time (diskAllCore.ts noteCleaned) and seed it at a first start (seedCleanAt).
  noteCleaned: (at: number) => void
  seedCleanAt: (at: number) => boolean
  // The weekly run itself: check every project and remove what is decided Remove, minus what only the owner's press
  // takes (diskClean.ts checkAllWith(true, { weekly: true })). Null: it was stopped before it finished.
  run: () => Promise<{ removed: number; freed: number } | null>
  log?: (line: string) => void
}

export type WeeklyTick = 'ran' | 'off' | 'not-due' | 'busy' | 'headless' | 'seeded'

export interface Weekly {
  seed(): boolean
  due(): boolean
  tick(): Promise<WeeklyTick>
}

export function createWeekly(d: WeeklyDeps): Weekly {
  let running = false
  const seed = (): boolean => {
    if (d.headless) return false
    const seeded = d.seedCleanAt(d.now())
    if (seeded) d.log?.('disk clean-up: no weekly clean-up on record yet: the first comes a week from now (the purple button works any time)')
    return seeded
  }
  const due = (): boolean => {
    if (d.headless || running || !d.enabled() || d.busy()) return false
    const last = d.lastCleanAt()
    return last !== undefined && d.now() - last >= WEEKLY_CLEAN_MS
  }
  return {
    seed,
    due,
    async tick(): Promise<WeeklyTick> {
      if (d.headless) return 'headless'
      if (!d.enabled()) return 'off'
      if (d.lastCleanAt() === undefined) {
        seed()
        return 'seeded'
      }
      if (running || d.busy()) return 'busy'
      if (!due()) return 'not-due'
      running = true
      const started = d.now()
      // Stamped as this week's run when it STARTS (REVIEW-2 of 10 Dec 2026, finding 2): a run cut short by Evani.App
      // closing (a crash, a kill, Restart & update) never reaches `finally`, and must not run again 15 minutes after the
      // next start; if the run itself made the app close, that would be a loop.
      d.noteCleaned(started)
      d.log?.('disk clean-up: the weekly clean-up runs (check every project, remove what is decided Remove; screenshots, release builds, older versions and results stay for your own press)')
      try {
        const r = await d.run()
        d.log?.(r ? `disk clean-up: the weekly clean-up removed ${r.removed} item(s), ${r.freed} bytes` : 'disk clean-up: the weekly clean-up was stopped before it finished; the next comes in a week')
      } catch (e) {
        d.log?.(`disk clean-up: the weekly clean-up failed (${(e as Error).message}); the next comes in a week`)
      } finally {
        running = false
        // (However it ended, it counts as this week's run.)
        const last = d.lastCleanAt()
        if (last === undefined || last <= started) d.noteCleaned(d.now())
      }
      return 'ran'
    }
  }
}

// What the 6-hourly timer calls: never while Evani.Live is streaming (it waits for the stream to end), then the weekly
// run when it is due, else `rest` (the timer's own removal of what is on the record: diskCleanCore.ts autoRemove).
export function weeklyTimer(live: LiveHold, weekly: Weekly, rest?: () => Promise<unknown>, log?: (line: string) => void,
  schedule: (key:string, task:()=>Promise<void>)=>void = (_, task) => { void task() }): () => void {
  return () =>
    void live.run('removing by itself', () =>
      schedule('removing by itself', async () => {
        try {
          if ((await weekly.tick()) === 'ran') return
          await rest?.()
        } catch (e) { log?.(`disk clean-up: removing by itself: ${(e as Error).message}`) }
      })
    )
}
