// The phone's Clean Up tab (docs/remote.md, "Clean Up on the phone"; the owner, 2026-11-21: "also add that we can start
// a disk clean up from the phone and deleted files so add as another tab", and on his card: "Phone only: it starts right
// away"). Two calls over the existing phone link:
//   cleanup.status (any paired phone)          the last runs (newest first, at most CLEANUP_MAX_RUNS) and whether one is going
//   cleanup.start  (phones allowed to send)    start one run of the PC's own Disk Clean Up, as the PC tab's Check of every
//                                              project with "Remove what can go by itself" (diskClean.ts phoneCleanup)
// The start carries nothing at all: no paths, no rules, no options, no project and no PC (cleanupStartArgs is the empty
// tuple, and remoteApiCore.ts refuses any argument). So a phone can never widen what goes: what a run removes is exactly
// what the PC's own engine and its keep-or-remove rules let go (src/shared/diskRetention.ts, docs/disk-cleanup.md), on the
// PC the phone is paired with, never on a PC linked through Evani.Link. "Deleted files" is the run's report of what it
// removed, never a way to pick files on the phone.
// Pure: no Electron, no DOM. zod checks both directions (the PC before it sends, the phone when it reads).

import { z } from 'zod'
import { bytesText } from './diskRetention'

export const CLEANUP_MAX_RUNS = 10 // the owner's default (2026-11-21): the last 10 runs, newest first
export const CLEANUP_MAX_ITEMS = 500 // items listed per run; the rest are counted in `more`
export const CLEANUP_MAX_PATH = 1000

// The start message's arguments: none.
export const cleanupStartArgs = z.tuple([])

export const cleanupItemSchema = z.object({
  path: z.string().min(1).max(CLEANUP_MAX_PATH),
  bytes: z.number().int().nonnegative()
})
export type CleanupItem = z.infer<typeof cleanupItemSchema>

export const cleanupRunSchema = z.object({
  id: z.string().regex(/^[A-Za-z0-9_-]{8,64}$/),
  startedAt: z.number().int().nonnegative(),
  endedAt: z.number().int().nonnegative().optional(),
  state: z.enum(['running', 'done', 'failed']),
  // What it removed: each item's path and size (the first CLEANUP_MAX_ITEMS, biggest first), how many more, the total.
  items: z.array(cleanupItemSchema).max(CLEANUP_MAX_ITEMS),
  more: z.number().int().nonnegative(),
  count: z.number().int().nonnegative(),
  freed: z.number().int().nonnegative(),
  left: z.number().int().nonnegative(), // meant to go, but a delete-time check kept it (the PC's list says why)
  note: z.string().max(400).optional(), // a plain line, e.g. why nothing was removed
  error: z.string().max(400).optional() // a failed run: what went wrong, in plain words
})
export type CleanupRun = z.infer<typeof cleanupRunSchema>

export const cleanupViewSchema = z.object({
  busy: z.boolean(), // a clean-up or check of every project is going on the PC (this phone's, another's or the PC tab's)
  runs: z.array(cleanupRunSchema).max(CLEANUP_MAX_RUNS)
})
export type CleanupView = z.infer<typeof cleanupViewSchema>

export const parseCleanupView = (v: unknown): CleanupView | null => {
  const r = cleanupViewSchema.safeParse(v)
  return r.success ? r.data : null
}

export const CLEANUP_WORDS = {
  running: 'Not allowed: a clean-up is already running on your PC. Wait for it to finish.',
  pcBusy: 'Not allowed: your PC is already checking or cleaning up its disk. Wait for it to finish.',
  offline: 'Your PC isn’t connected right now, so a clean-up can’t start. It starts once the phone is back on your PC.',
  older: 'Update Evani.App on the PC to use Clean Up here.',
  notReady: 'Disk Clean Up isn’t ready on your PC yet. Try again in a moment.',
  stopped: 'The check was stopped before it finished, so nothing more was removed.',
  closed: 'Evani.App on your PC closed before this run finished. What it removed by then is in Recently removed on the PC.',
  offByItself: 'Removing by itself is switched off or paused on your PC, so this run only checked: nothing was removed. Tick what to remove in Disk clean-up on the PC.',
  nothing: 'Nothing was removed: nothing was marked Safe to delete.'
} as const

// What the PC's engine handed back for one run (diskClean.ts phoneCleanup.run): every item it removed, how many it kept
// at delete time, and whether removing by itself was on for it.
export interface CleanupOutcome {
  finished: boolean // false: the check was stopped (cancelled) before it finished
  removing: boolean // "Remove what can go by itself" was on (else the run only checked)
  gone: readonly { path: string; bytes: number }[]
  freed: number // the total the PC's own report shows (its tab's "Removed by itself … freed"), summed by its engine
  left: number
}

// The run's report from that outcome: the items biggest first (paths cut to fit), the count and the total freed.
export function cleanupReport(o: CleanupOutcome): Pick<CleanupRun, 'items' | 'more' | 'count' | 'freed' | 'left' | 'note'> {
  const gone = o.gone
    .filter((g) => typeof g.path === 'string' && g.path.length > 0)
    .map((g) => ({ path: g.path.length > CLEANUP_MAX_PATH ? `…${g.path.slice(-(CLEANUP_MAX_PATH - 1))}` : g.path, bytes: Number.isFinite(g.bytes) && g.bytes > 0 ? Math.round(g.bytes) : 0 }))
    .sort((a, b) => b.bytes - a.bytes || a.path.localeCompare(b.path))
  // (The engine's own total, so the phone says what the PC's tab says; the items' sum when it has none.)
  const freed = Number.isFinite(o.freed) && o.freed >= 0 ? Math.round(o.freed) : gone.reduce((n, g) => n + g.bytes, 0)
  const left = Math.max(0, Math.round(o.left) || 0)
  const note = !o.finished ? CLEANUP_WORDS.stopped : !o.removing ? CLEANUP_WORDS.offByItself : gone.length ? undefined : CLEANUP_WORDS.nothing
  return { items: gone.slice(0, CLEANUP_MAX_ITEMS), more: Math.max(0, gone.length - CLEANUP_MAX_ITEMS), count: gone.length, freed, left, ...(note ? { note } : {}) }
}

// The run's line on the phone, in the PC tab's words ("Removed by itself: 3 items, 1.2 GB freed.").
export function cleanupSummary(run: Pick<CleanupRun, 'state' | 'count' | 'freed' | 'left' | 'note' | 'error'>): string {
  if (run.state === 'running') return 'Running on your PC: checking every project, then removing everything marked Safe to delete…'
  if (run.state === 'failed') return `Didn’t finish: ${run.error || 'something went wrong on your PC.'}`
  const items = (n: number): string => `${n} item${n === 1 ? '' : 's'}`
  const stayed = run.left ? ` ${items(run.left)} stayed: your PC’s Disk clean-up says why.` : ''
  if (run.count) return `Removed ${items(run.count)}, ${bytesText(run.freed)} freed.${stayed}`
  return `${run.note || CLEANUP_WORDS.nothing}${stayed}`
}
export const cleanupSize = (bytes: number): string => bytesText(bytes)
