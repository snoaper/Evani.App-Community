// A Browser tab page keeps running while its tab is hidden, but only while a helper
// uses it (docs/spec/platform.md PLATFORM-011).
//
// Why: a hidden page is shown to WebView2 as not visible (IsVisible false). Its page
// then counts as hidden (document.visibilityState "hidden") and the browser may slow
// its timers, lower its process and, after a while, stop running its script at all:
// on 15 Nov a helper's browser_eval, page tree and reload all timed out for 25 minutes
// on a hidden tab, and the first call after the owner showed the tab answered at once.
// While a helper uses the page it is parked instead (the Rust shell's wv2.rs parked_at,
// Electron's backgroundThrottling off): left of the window, clipped away, never seen,
// never focused, silent (shared/hiddenAudio.ts still mutes a page that isn't shown),
// but still a visible page to the browser, so it answers straight away.
//
// The hold: from a helper's browser call (open, read, act, eval, screenshot) until
// HELPER_HOLD_MS after its last one, or while Monitor watches the page. Nothing holds
// a page nobody uses: an idle hidden tab stays as cheap as before.

export const HELPER_HOLD_MS = 10 * 60_000 // the same quiet spell that ends a helper's watching (browserAgent.ts IDLE_MS)

export interface KeepRunningState {
  monitor: boolean // Monitor is watching the page
  heldUntil: number // a helper's hold ends then (0: no hold)
  now: number
}

// Whether the page should keep running while hidden right now.
export function keepRunningWanted(s: KeepRunningState): boolean {
  return s.monitor || s.heldUntil > s.now
}

// The time-out a helper gets, in words that say why when the tab isn't showing.
//   shown        the Browser tab shows this page now
//   keptRunning  it's hidden but held running (above)
export function pageTimeoutText(method: string, s: { shown: boolean; keptRunning: boolean }): string {
  const base = `The page didn’t answer in time (${method}).`
  if (s.shown) return base
  if (!s.keptRunning) return `The Browser tab’s page is paused while hidden, so it didn’t answer in time (${method}). Try the call again: a helper’s call keeps the page running while the tab is hidden.`
  return `${base} The Browser tab isn’t showing, but its page is kept running for helpers, so the page itself is busy or stuck: wait a moment and try again, or reload it (browser_act reload).`
}
