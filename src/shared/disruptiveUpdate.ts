// A disruptive update: the one-off exception to "updates never pause or wait for work" (REPO-16 in the Bible,
// docs/helpers-survive-restarts.md "Disruptive updates").
//
// A normal Restart & update doesn't stop hosted helpers (see REPO-16). A release whose helper host can't take back
// the running helpers (its protocol changed, or a change we tested before the release breaks them) is marked by hand, when we publish it, in src/shared/disruptiveUpdate.json:
//   { "id": "<a new id, e.g. 0.3.5-host>", "why": "<one plain line>" }
// Nothing sets it automatically. The release check (scripts/release/disruptiveCheck.mjs) only warns, loudly, when the
// helper host's protocol changed and the id wasn't renewed.
//
// The id is built into each version (this file is bundled), so a running Evani.App knows which flag it shipped with.
// Restart & update reads the folder's flag (a downloaded release doesn't carry it yet; the owner chose this file as
// the switch's home, 2026-11-01): only a NEW id makes the update disruptive,
// so once that version runs, the same id never triggers again. Then, and only then, the restart window says this
// update needs work to pause and uses the old pause-at-safe-point path (hosted helpers paused too, "Restart when jobs
// finish" offered and recommended).
//
// Plain data: the main process, the window, the phone and the tests use it.

export interface DisruptiveFlag {
  id: string
  why: string
}

// Where the switch lives (relative to the repo).
export const DISRUPTIVE_FILE = 'src/shared/disruptiveUpdate.json'

// What the window and the card say when an update needs work to pause (its own reason follows).
export const DISRUPTIVE_TITLE = 'This update needs work to pause'
export const DISRUPTIVE_LINE =
  'This one-off update changes how helpers are kept running, so they can’t carry on through it: running work pauses at a safe point (or finishes first, if you choose) and picks up after the restart.'

// A flag file's contents, or null when it is off, empty or not well-formed.
export function parseDisruptive(v: unknown): DisruptiveFlag | null {
  let o: unknown = v
  if (typeof v === 'string') {
    try {
      o = JSON.parse(v)
    } catch {
      return null
    }
  }
  if (!o || typeof o !== 'object') return null
  const { id, why } = o as { id?: unknown; why?: unknown }
  if (typeof id !== 'string' || !id.trim()) return null
  const reason = typeof why === 'string' && why.trim() ? why.replace(/\s+/g, ' ').trim().slice(0, 300) : DISRUPTIVE_LINE
  return { id: id.trim().slice(0, 100), why: reason }
}

// Is the update disruptive? Only when the incoming version carries a flag whose id the running one didn't ship with.
export function disruptiveFor(incoming: DisruptiveFlag | null, runningId: string | null | undefined): DisruptiveFlag | null {
  if (!incoming) return null
  return incoming.id === (runningId ?? null) ? null : incoming
}
