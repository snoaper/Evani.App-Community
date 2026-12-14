// What Disk clean-up removed, as it is written down and shown (the list itself: src/main/diskRemovedCore.ts; shown
// in Settings > Computer & browser > Disk clean-up as "Recently removed"). What goes is kept 2 days in a hold when its
// drive has room (src/main/diskHoldCore.ts; `heldUntil`), else deleted for good at once, so this list is the trace of
// what went: what it was, how big, which rule let it go, which job made it, when, and which moment removed it.

// Which moment removed it.
export type RemovedHow =
  | 'timer' // Evani.App's own timer ("Remove what can go by itself")
  | 'after-job' // the same, right after a project's jobs ended
  | 'press' // the owner's own press on "Check and remove what can go"
  | 'weekly' // the weekly automatic clean-up (narrower than his press: SAFE-52)
  | 'tick' // the owner ticked it in a Disk clean-up tab and confirmed
  | 'screenshots' // the screenshot clear-out
  | 'automatic' // Archived Versions' Automatic
  | 'task-copy' // a finished task's own copy, tidied once its work was all in the main version
  | 'job-end' // a finished job's own throwaway files, right when that job ended (diskCleanCore.ts jobEnded)
  | 'sweep' // the sweep: what a keep has run out on, and what crashed, stopped or abandoned jobs left (diskCleanCore.ts sweep)
  | 'tool' // a tool's own clean-up command (npm, Docker, Homebrew …), after the owner's preview and confirm

// The free space of the drive it was on, measured before and after the clean-up it was part of (shared/diskTools.ts).
export interface RemovedSpace {
  volume: string
  before: number
  after: number
}

export interface RemovedEntry {
  n: string // its own id in the list
  at: number // when it was removed (ms)
  what: string // its path from the project folder (its full path when it was somewhere else)
  path: string // its full path
  bytes: number // its size when it went
  atLeast?: boolean // too big to size whole: at least this much
  how: RemovedHow
  rule: string // the rule that let it go, in the check's own words
  kind?: 'dir' | 'file'
  cls?: string // its kind of thing (screenshots, temp files, a build, a working copy …)
  category?: string // what it is, from the record of what was made
  by?: string // who made it, from that record
  purpose?: string // what it was made for
  job?: string // the job that made it
  jobs?: string[] // every job that wrote there, when more than one did
  part?: boolean // only partly removed: the rest is still there
  note?: string // why only partly
  space?: RemovedSpace // its drive's free space before and after that clean-up (`bytes` is the estimate)
  heldUntil?: number // kept in the 2-day hold until then (ms), then deleted; none: deleted for good at once
  heldIn?: string // the hold folder it was moved into (h-<ms>-<rand>), so it can be shown or put back
}

// What became of it, in plain words (the list in Settings): held for a while, or deleted for good.
export const removedFateText = (e: Pick<RemovedEntry, 'heldUntil'>, dateText: (at: number) => string): string =>
  e.heldUntil && Number.isFinite(e.heldUntil) ? `Held until ${dateText(e.heldUntil)}, then deleted` : 'Deleted for good'

// What Settings is handed: the newest removals of every project together, newest first, each with where it was.
export interface RemovedList {
  entries: (RemovedEntry & { where: string })[]
  total: number // how many are written down in all
}

// What the 2-day hold keeps now (Settings' "Held for 2 days"; src/main/diskHoldCore.ts listHeld, putBack).
export interface HeldItem {
  id: string // its hold folder (the full path): what Show and Put back name
  name: string // the thing's own name
  from: string // where it was (and goes back to)
  at: number // when it was removed
  until: number // when it is deleted for good
  bytes: number
  kind: 'project' | 'work' | 'data' | 'drive' // ('drive': from outside those places, held on its own drive)
  root: string // the project (or Evani.App's work or data folder, or for 'drive' the drive) it was in
}
export type PutBackResult = { ok: true; to: string; left: number } | { ok: false; why: string }

// What a Put back did, in plain words.
export const putBackText = (r: PutBackResult): string =>
  r.ok ? (r.left ? `Put back, except ${r.left} thing${r.left === 1 ? '' : 's'} already there again (still held)` : 'Put back where it was') : `Not put back: ${r.why}`

// Why something a rule would let go stays: it could not be written down first.
export const NOT_NOTED_WHY = 'Couldn’t be written down in the list of what was removed, so it stays'

// The moment, in a few plain words (the list in Settings).
export const REMOVED_HOW_WORDS: Record<RemovedHow, string> = {
  timer: 'By itself, on the timer',
  'after-job': 'By itself, after a job ended',
  press: 'Your “Clean up now” press',
  weekly: 'The weekly clean-up, by itself',
  tick: 'You ticked it',
  screenshots: 'Old screenshots, by themselves',
  automatic: 'Older versions, Automatic',
  'task-copy': 'A finished task’s copy',
  'job-end': 'By itself, when its job finished',
  sweep: 'By itself: its keep had run out',
  tool: 'A tool’s own clean-up, after your preview'
}

export const removedHowWords = (how: string): string => REMOVED_HOW_WORDS[how as RemovedHow] ?? 'Removed'

// The last part of a path, for a short line (the whole path goes in its tooltip).
export const removedName = (what: string): string => what.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || what

// How many of the newest removals Settings shows at first, and after "Show more".
export const REMOVED_SHOWN = 8
export const REMOVED_SHOWN_MORE = 50
