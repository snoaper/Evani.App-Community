// The live elapsed time on running Threads rows, from ONE shared clock (src/shared/sharedClock.ts):
// one interval for all rows, and each tick re-draws only these small labels, not the rows.

import { memo, useSyncExternalStore } from 'react'
import { createSharedClock } from '../../shared/sharedClock'
import { durationText } from '../../shared/threadRowModel'

const clock = createSharedClock({
  now: Date.now,
  every: (ms, fn) => setInterval(fn, ms),
  stop: (h) => clearInterval(h as ReturnType<typeof setInterval>),
  hidden: () => document.hidden
})
// Shown again after being hidden: catch up at once.
document.addEventListener('visibilitychange', () => clock.tick())

export function useNow(): number {
  return useSyncExternalStore(clock.subscribe, clock.now)
}

// "8m 7s" since `since`, ticking every second.
export const LiveElapsed = memo(function LiveElapsed({ since, title }: { since: number; title?: string }) {
  const now = useNow()
  return (
    <span className="thread-time" data-row-item="elapsed" data-test="row-elapsed" title={title}>
      {durationText(now - since)}
    </span>
  )
})
