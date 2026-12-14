// A side-by-side copy: the Evani.App Beta (the Rust shell, rust-shell/) run
// next to the main Evani.App on a copy of its data, with its own data folder
// (rust-shell config.rs OWN_DATA_FOLDER). Only the shell says so, through
// EVANI_SIDE_BY_SIDE=1 for the main code (rust-shell sidecar.rs).
//
// Such a copy starts no work by itself, so nothing runs twice while the main
// app keeps its own jobs going: no orchestrator or web chat at launch
// (index.ts), no resuming of workers that ended early at start-up or when
// usage frees up (workerResume.ts), no schedules or Windows scheduled task
// (scheduleControl.ts). Opening a chat only shows it: Claude starts when you
// send a message or choose Restart (chat.ts openChat, startsOnOpen). And a
// chat the main app is running doesn't start here at all (sessionGuard.ts).
// What you start in it yourself runs as usual. It never takes evani:// links
// (evaniLink.ts).
//
// The old Electron app, kept as a fallback after the switch-over to the Rust
// app, is one too: its Start Menu shortcut ("Evani.App (old Electron
// version)", rust-shell/scripts/switch-over.mjs) opens it on its archived
// data folder with --side-by-side.
//
// No Electron here (tests/sideBySide.test.mjs).

export const SIDE_BY_SIDE_ENV = 'EVANI_SIDE_BY_SIDE'
export const SIDE_BY_SIDE_ARG = '--side-by-side'

export function isSideBySide(env: Record<string, string | undefined> = process.env, argv: readonly string[] = process.argv): boolean {
  return env[SIDE_BY_SIDE_ENV] === '1' || argv.includes(SIDE_BY_SIDE_ARG)
}

// Whether opening a chat starts its Claude: always in the main app; in a
// side-by-side copy only when you asked for it (Restart, Try again).
export function startsOnOpen(sideBySide: boolean, asked: boolean): boolean {
  return asked || !sideBySide
}
