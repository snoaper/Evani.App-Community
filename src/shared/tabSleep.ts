// Hidden tabs sleep (owner's brief, 2026-11-08: "hidden tabs and background custom-tab copies throttle or unload when
// idle, wake on demand and keep their saved state"; default "A hidden tab sleeps after 5 minutes unused"; rule SAFE-20).
// Plain data, no DOM: tests/tabSleep.test.mjs; used by ProjectPanel.tsx.
//
// A project's tab page is loaded the first time it is opened and then kept, hidden, so it remembers where it was. Kept
// for hours, a hidden Viewer (three.js scenes), Website, Mail or custom tab holds its memory and its timers in the
// window for nothing. Now a tab hidden for TAB_SLEEP_MS is unloaded; opening it again loads it fresh, from its saved
// state (the main process's data, a custom tab's own storage). A custom tab with an open run is carried on by its
// background copy as soon as its page goes (tabKeepAlive.ts), as when you switch project.
//
// Never put to sleep: Threads (the project's home), EVANI AI's list, and the tabs whose page is the work itself while it
// runs (Evani.live, the Browser, Evani.dev's live game, Motion's exports and App Studio's review frames).

export const TAB_SLEEP_MS = 5 * 60_000
export const TAB_SLEEP_CHECK_MS = 60_000
export const NEVER_SLEEP: ReadonlySet<string> = new Set(['threads', 'every', 'live', 'browser', 'evanidev', 'motion', 'studio'])

/** The tabs to unload now: loaded, not the open one, never-sleep excluded, hidden for at least `sleepMs`. */
export function tabsToSleep(loaded: readonly string[], open: string, hiddenSince: Readonly<Record<string, number>>, now: number, sleepMs = TAB_SLEEP_MS): string[] {
  return loaded.filter((t) => t !== open && !NEVER_SLEEP.has(t) && typeof hiddenSince[t] === 'number' && now - hiddenSince[t] >= sleepMs)
}
