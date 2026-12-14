// "Count this copy as in use" (Settings > App > Privacy): the tiny heartbeat that tells the Evani
// server this copy is open while you're signed in, so Evani Centre can show how many copies are
// live now, and daily and weekly; and the install check-in behind Evani Centre's installs roster
// (owner only), which links this copy to its Evani account. Main side: src/main/appHeartbeatCore.ts;
// server: platform/server/src/{presence,installs}.ts. On unless the setting is false.

export const appHeartbeatOn = (settings: { appHeartbeat?: boolean } | null | undefined): boolean => settings?.appHeartbeat !== false

export const HEARTBEAT_EVERY_MS = 5 * 60_000
// The install check-in: once soon after the app opens (or straight after signing in), then about
// every 6 hours while it runs. "Last active" in the roster is the last open or check-in.
export const CHECK_IN_FIRST_MS = 15_000
export const CHECK_IN_EVERY_MS = 6 * 60 * 60_000

// The Settings wording, kept in line with the crash-report and feedback privacy text.
export const HEARTBEAT_LABEL = 'Count this copy as in use'
export const HEARTBEAT_DESCRIPTION = 'While you’re signed in, tells the Evani server that this copy is open and when it was last used.'
export const HEARTBEAT_MORE =
  'Every 5 minutes it sends only a random number this copy made for itself, so the Evani team can count how many copies are open now, today and this week; ' +
  'for that count the server keeps only a scrambled form of the number, never linked to your account, and deletes it within 92 days. ' +
  'When the app opens, and about every 6 hours while it runs, it also checks in with that number, your computer’s system and the app version, ' +
  'so the Evani team can see which Evani accounts use Evani.App and when each copy was last used: that record is linked to your Evani account and its email address, ' +
  'only the Evani team can see it, and it is deleted a year after the copy was last used. Uninstalling Evani.App on Windows tells the server the copy was removed. ' +
  'It never sends your files, folder paths, keys or anything you do. Off: nothing is sent.'
