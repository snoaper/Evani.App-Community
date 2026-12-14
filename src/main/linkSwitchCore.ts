// The built-in Evani.Link's on/off switch at start-up (src/main/linkAgent.ts enabledNow; docs/evani-link-built-in.md,
// "Off by default"). Pure: no Electron, no file access (tests/linkRelease.test.mjs).
//
// The owner's decision (2026-11-17): the release ships Evani.Link off by default for new users, labelled Preview, and
// it stays on wherever it is already on. So, read once at start-up from <data>\evani-link:
//   - settings.json names the switch            -> that (the user's own choice, either way)
//   - no setting, but took-over.json is there   -> on (it took over from a copy installed by hand)
//   - no setting, but bin\installed.json is there, or our agent's heartbeat is fresh
//                                                -> on (the built-in one has run here: it was on, since before this
//                                                   release a missing setting meant on)
//   - none of these                             -> off (a new user: nothing is started, no firewall rule, no prompt,
//                                                   no network contact until they switch it on in Settings)
// A decided default is written back to settings.json, so the next start reads the same answer from the switch itself.

export type LinkSwitchWhy = 'saved' | 'took-over' | 'already-ran' | 'new'

export interface LinkSwitchFacts {
  settings: string | null // settings.json's text (null: no file)
  tookOver: boolean // took-over.json exists
  installed: boolean // bin\installed.json exists (the built-in one was put in place, which only happens to start it)
  oursRunning: boolean // a fresh heartbeat from our own agent's program
}

export interface LinkSwitchDecision {
  enabled: boolean
  why: LinkSwitchWhy
  write: { enabled: boolean; decided: LinkSwitchWhy; at: string } | null // what to save to settings.json (null: nothing)
}

// The saved switch, or null when there is none (no file, unreadable, or no true/false in it).
export function savedSwitch(text: string | null): boolean | null {
  if (text == null) return null
  try {
    const j = JSON.parse(text)
    return typeof j?.enabled === 'boolean' ? j.enabled : null
  } catch {
    return null
  }
}

export function decideLinkSwitch(f: LinkSwitchFacts, now: () => Date = () => new Date()): LinkSwitchDecision {
  const saved = savedSwitch(f.settings)
  if (saved !== null) return { enabled: saved, why: 'saved', write: null }
  const why: LinkSwitchWhy = f.tookOver ? 'took-over' : f.installed || f.oursRunning ? 'already-ran' : 'new'
  const enabled = why !== 'new'
  return { enabled, why, write: { enabled, decided: why, at: now().toISOString() } }
}

// "Set up on this PC": the quick switch at the top of the sidebar (components/Sidebar.tsx) shows only once Evani.Link has
// been put to use here, and then stays, even while it is off (so it can be switched on again). Set up means the
// settings.json says so: the owner switched it on (setUp), it was already on from before this release (enabled, or
// decided took-over / already-ran). A new PC, off and never switched on, is not set up: nothing shows in the sidebar.
export function linkSetUp(text: string | null): boolean {
  if (text == null) return false
  try {
    const j = JSON.parse(text)
    return j?.setUp === true || j?.enabled === true || j?.decided === 'took-over' || j?.decided === 'already-ran'
  } catch {
    return false
  }
}

// What the owner's switch writes to settings.json: the same `enabled` as always, and `setUp` kept (set by switching it
// on, never cleared by switching it off). Other fields in the file (decided, at) are kept as they were.
export function switchRecord(prev: string | null, on: boolean): { enabled: boolean; setUp: boolean; [k: string]: unknown } {
  let old: Record<string, unknown> = {}
  try {
    const j = prev == null ? null : JSON.parse(prev)
    if (j && typeof j === 'object' && !Array.isArray(j)) old = j
  } catch {}
  return { ...old, enabled: on, setUp: on || linkSetUp(prev) }
}
