// The window's half of the tab usage counter (src/shared/tabUsage.ts): notes which tab is in
// front and whether the window is in use, and every 30 seconds hands whole-number counts to the
// main process (window.api.reportTabUsage), which sends them on. No tab name beyond its id, no
// content. Cheap: a few listeners and one timer; nothing waits on it, and a failure is ignored.
import { createTabUsageTracker, TAB_USAGE_FLUSH_EVERY_MS, type TabUsageTracker } from '../../shared/tabUsage'

let tracker: TabUsageTracker | null = null

function flush(): void {
  try {
    const rows = tracker?.drain() ?? []
    if (rows.length) window.api.reportTabUsage(rows)
  } catch {
    // Best effort.
  }
}

// The tab in front changed (or the first one at start). Safe to call before start.
export function noteTab(id: string): void {
  try {
    ensure().switchTo(id)
  } catch {
    // Best effort.
  }
}

function ensure(): TabUsageTracker {
  if (tracker) return tracker
  const t = (tracker = createTabUsageTracker({ now: () => Date.now() }))
  const present = () => document.visibilityState === 'visible' && document.hasFocus()
  t.setPresent(present())
  const sync = () => t.setPresent(present())
  document.addEventListener('visibilitychange', sync)
  window.addEventListener('focus', sync)
  window.addEventListener('blur', sync)
  // Activity: any pointer, key or scroll. Passive and cheap (the tracker only reads the clock).
  for (const ev of ['pointerdown', 'pointermove', 'keydown', 'wheel'] as const) window.addEventListener(ev, () => t.touch(), { passive: true, capture: true })
  setInterval(flush, TAB_USAGE_FLUSH_EVERY_MS)
  window.addEventListener('pagehide', flush)
  window.addEventListener('beforeunload', flush)
  return t
}
