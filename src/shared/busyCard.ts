// The busy-computer card ("Evani's jobs are using a lot of your computer ... Would you like to pause any of them?",
// src/main/resourceGuardCore.ts): the owner's limits on it (2026-11-20, SAFE-43).
//   - It shows at most once every 12 hours on this computer. The 12 hours start when the card is shown,
//     whatever happens next (Dismiss, either button, an "I'm away" auto-pick), and survive restarts and
//     updates: the time is kept in the settings file (settings.busyCardShownAt).
//   - Settings > Computer & browser > "Ask me to pause jobs when the computer is very busy" turns it off
//     completely (settings.busyCardOff). Held back or off, no pausing and no automatic answer happens;
//     the guard keeps watching.
// Plain data and small helpers, no imports: shared by the main process and the Settings window.

export const BUSY_CARD_GAP_MS = 12 * 60 * 60_000

// On unless the owner turned it off (a setting from an older build is simply on).
export const busyCardOn = (s: { busyCardOff?: unknown } | null | undefined): boolean => s?.busyCardOff !== true

// When the card was last shown (ms since 1970); 0 when never, or when the saved value is not a usable time.
export function busyCardShownAtOf(s: { busyCardShownAt?: unknown } | null | undefined): number {
  const n = s?.busyCardShownAt
  return typeof n === 'number' && Number.isFinite(n) && n > 0 ? Math.floor(n) : 0
}

// Is the card held back now? A time in the future (the clock was moved back) counts as long past, so
// a bad clock can never hold the card for days.
export function busyCardHeld(shownAt: number, now: number): boolean {
  if (!(shownAt > 0)) return false
  const since = now - shownAt
  return since >= 0 && since < BUSY_CARD_GAP_MS
}
