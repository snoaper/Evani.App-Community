// Shred project: the shapes and the plain words the window and the main process share (no Node, no Electron).
// The rule is the Evani Bible's SAFE-28; how it works: docs/shred-project.md; the work: src/main/shredCore.ts.

export type ShredKind = 'folder' | 'copy' | 'work' | 'made' | 'data' | 'session'

export interface ShredItem {
  path: string
  kind: ShredKind
  label: string // plain words: what it is
  bytes: number // its size (at least this much when `partial`)
  partial?: boolean
  bin: boolean // to the Recycle Bin / Trash (true) or deleted for good (false)
}

export interface ShredLocal {
  git: boolean // the folder is a git project
  remote: boolean // it has a remote it could have been sent to
  unpushed: number // commits on its branches that no remote has
  uncommitted: number // changed files not committed
  untracked: number // new files git doesn't track
  copiesWithWork: number // working copies holding commits or changes that are nowhere else
}

export interface ShredBin {
  name: string // "Recycle Bin" or "Trash"
  all: boolean // everything fits: it all goes there
  folder: boolean // the project's folder goes there (false: it doesn't fit, or the drive has no bin)
  why?: string // why something can't go there, in plain words
}

// The project's work when the dialog opened: the shred stops all of it first (the owner, 2026-11-28; see SAFE-28).
export interface ShredWork {
  paused: boolean // its work, or one of its jobs, is paused
  running: boolean // a helper still works on it, or its chat is still replying
  helpers: number // helpers that will be stopped (paused and running)
}

// A shred that stopped part way (a helper that wouldn't stop, a file still in use): what happened, so the dialog can
// say it and Try again can carry on from there (shred-progress.json in the data folder, shredCore.ts).
export interface ShredProgressView {
  started: boolean // something was already removed
  stopped: number // helpers it stopped
  removed: { path: string; to: 'bin' | 'gone' }[]
  left: { path: string; why: string }[] // still there, and why, in plain words
  why: string // what stopped it, in plain words
  later?: string[] // reference pictures kept for now, removed at the next start (SAFE-61)
}

export interface ShredPlan {
  projectId: string
  name: string
  folder: string
  folderThere: boolean
  refusal: string | null // why this project can't be shredded at all (an unsafe folder)
  blockers: string[] // what must be dealt with first (none today: its work no longer blocks, see `work`)
  work?: ShredWork // its paused or running work, which the shred stops first
  resume?: ShredProgressView // a shred of it that stopped part way: Try again carries it on
  items: ShredItem[] // the project's folder first
  records: number // Evani.App's own records of it (threads, sessions, settings) besides the items
  local: ShredLocal
  bin: ShredBin
  totals: { bin: number; permanent: number; partial: boolean }
  token: string // this plan; Shred carries it out only while it still holds
  at: number
  // The instant question (the owner, 2026-12-08, SAFE-61): nothing was looked at or measured yet; what goes, and
  // where, is worked out in the background after he confirms, by the same rules (SAFE-28).
  ask?: boolean
}

export interface ShredResult {
  ok: boolean
  why?: string // nothing was removed, or it stopped part way: in plain words
  binned: string[]
  deleted: string[]
  left: { path: string; why: string }[] // what couldn't be removed, and why
  removedFromList: boolean
  stopped?: number // helpers the shred stopped
  partial?: ShredProgressView // it stopped part way: Try again or Leave it
  changes?: string[] // what really changed since the list he saw, in plain words (with `fresh`)
  fresh?: ShredPlan & { kept?: { path: string; why: string }[] } // the list as it is now: the dialog shows it, keeps the typed name, and Shred carries it out
  later?: string[] // reference pictures kept for now, removed the next time Evani.App starts (SAFE-61)
  started?: boolean // it was confirmed and runs in the background now (the result comes as a notice)
}

// ---- Shred in the background (see SAFE-50): the job's progress for the project's row, its result for the notice ----

export type ShredPhase = 'stopping' | 'looking' | 'removing' | 'finishing' | 'done' | 'stopped'

export interface ShredJobView {
  projectId: string
  name: string
  phase: ShredPhase
  done: number // parts removed so far
  total: number // parts to remove (0 until it has looked)
  at: number // when he confirmed
  result?: ShredResult // when it is done or stopped
  seen?: boolean // he closed its notice
}

// The question (SAFE-50): at once, nothing measured or listed first. What it removes and where it goes, said plainly.
export const SHRED_ASK = {
  sure: (name: string) => `Are you sure? This removes ${name} and everything Evani.App made for it from this computer: its files, its working copies, its threads, chats and settings. Anything that isn’t backed up is lost. Nothing online is touched: what you pushed to GitHub or uploaded anywhere stays there.`,
  where: (bin: string) => `Its folder goes to the ${bin} when it fits there; anything too big for the ${bin} is deleted for good. Evani.App’s own records of it are deleted for good.`,
  background: 'It runs in the background: you can carry on working, and a short notice says when it is done.'
} as const

export const SHRED_JOB = {
  mark: 'Shredding',
  markTitle: 'This project is being shredded in the background. Nothing new starts for it.',
  stopping: 'Stopping its work…',
  looking: 'Looking at what goes…',
  removing: (done: number, total: number) => (total > 0 ? `Removing ${Math.min(done, total)} of ${total}…` : 'Removing…'),
  finishing: 'Finishing…',
  started: (name: string) => `${name} is being shredded in the background. You can carry on working.`
} as const

export function jobNote(j: Pick<ShredJobView, 'phase' | 'done' | 'total'>): string {
  if (j.phase === 'stopping') return SHRED_JOB.stopping
  if (j.phase === 'looking') return SHRED_JOB.looking
  if (j.phase === 'removing') return SHRED_JOB.removing(j.done, j.total)
  if (j.phase === 'finishing') return SHRED_JOB.finishing
  return ''
}

// Reference pictures a shred keeps for now (see SAFE-50), in plain words.
export function laterWords(n: number): string {
  if (n <= 0) return ''
  return n === 1
    ? '1 reference picture is kept for now and will be removed the next time Evani.App starts.'
    : `${n} reference pictures are kept for now and will be removed the next time Evani.App starts.`
}

// The finished notice's line.
export function doneWords(name: string, r: Pick<ShredResult, 'binned' | 'deleted' | 'stopped' | 'removedFromList'>, bin = 'Recycle Bin', leftIt = false): string {
  const parts: string[] = []
  if (r.binned.length) parts.push(`${r.binned.length} went to the ${bin}`)
  parts.push(`${r.deleted.length} deleted for good`)
  const stopped = r.stopped ? ` ${r.stopped} helper${r.stopped === 1 ? ' was' : 's were'} stopped first.` : ''
  return `${name} ${leftIt ? 'left the list' : 'is shredded'}: ${parts.join(', ')}.${stopped}`
}

export const SHRED_LABEL = 'Shred project'
export const SHRED_MENU_TITLE = 'Remove this project and everything Evani.App made for it from this computer. Nothing online is touched.'

export const SHRED_WHY = {
  assistant: 'EVANI AI’s own project can’t be shredded.',
  unknown: 'That project isn’t in the list any more.',
  notFull: 'Its folder’s path can’t be checked safely.',
  link: 'Its folder is a link to another place, so it can’t be shredded safely.',
  notFolder: 'Its path is a file, not a folder.',
  top: 'Its folder is the top of a drive.',
  home: 'Its folder is your home folder, or holds it.',
  yours: 'Its folder is one of your own folders (Desktop, Documents, Downloads and the like), or holds one.',
  projectsRoot: 'Its folder is your projects folder, or holds it.',
  system: 'Its folder is a system folder, or inside one.',
  evani: (what: string) => `Its folder is Evani.App’s own ${what}, or holds it or sits inside it.`,
  source: 'Its folder is Evani.App’s own source code.',
  holdsProject: (name: string) => `Its folder holds another project’s folder (${name}). Remove that project from the list or move it first.`,
  sameFolder: (name: string) => `Another project (${name}) uses the same folder.`
} as const

// What stops a confirmed shred before anything is removed (its work no longer does: the shred stops that itself).
export const SHRED_BLOCK = {
  inUse: (what: string) => `A program is still running from its files (${what}), so nothing was removed. Close it, then press Try again.`,
  // Something Evani.App didn't start (what it started itself is closed first: shredClearCore.ts), named plainly.
  inUseBy: (h: ShredHolderView) =>
    `${h.program}${h.title ? ` (the window “${h.title}”)` : ''} is still running from its files. Evani.App didn’t start it, so it was left alone. Close it, then press Try again.`,
  cantCheck: 'Couldn’t check which programs are running, so nothing was removed.'
} as const

// A program still running from the project's files that Evani.App didn't start (shredClearCore.ts ShredHolder).
export interface ShredHolderView {
  program: string
  title: string
  whose: string // who started it, in plain words
  started: number // ms since 1970; 0: not known
}

const two = (n: number) => String(n).padStart(2, '0')
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
export function startedWhen(ms: number, now = Date.now()): string {
  if (!ms) return ''
  const t = new Date(ms)
  const n = new Date(now)
  const clock = `${two(t.getHours())}:${two(t.getMinutes())}`
  return t.toDateString() === n.toDateString() ? `today at ${clock}` : `${t.getDate()} ${MONTHS[t.getMonth()]} at ${clock}`
}

// Its "Still there" line: what it is, who started it and when.
export function holderWhy(h: ShredHolderView, now = Date.now()): string {
  const when = startedWhen(h.started, now)
  return `${h.program}${h.title ? ` (the window “${h.title}”)` : ''} is still running from it, started ${when ? `${when} ` : ''}by ${h.whose}`
}

// The notice in the dialog about its work (the owner's confirmed wording, 2026-11-28): not a block, the shred stops it.
export const SHRED_WORK = {
  paused: 'Its work is paused. Shredding stops that work and removes it too.',
  running: 'Its work is still running. Shredding stops that work and removes it too.',
  both: 'Some of its work is paused and some is still running. Shredding stops all of it and removes it too.'
} as const

export function workNotice(w: ShredWork | undefined): string | null {
  if (!w || (!w.paused && !w.running)) return null
  const line = w.paused && w.running ? SHRED_WORK.both : w.paused ? SHRED_WORK.paused : SHRED_WORK.running
  return w.helpers > 0 ? `${line} ${w.helpers} helper${w.helpers === 1 ? '' : 's'} will be stopped.` : line
}

// A shred that stopped part way, in plain words.
export const SHRED_PARTIAL = {
  wontStop: (n: number) => `${n} helper${n === 1 ? '' : 's'} of it wouldn’t stop, so nothing was removed.`,
  locked: (what: string) => `It is still in use (${what}), so it couldn’t be removed. The shred stopped here.`,
  // Not held by a program (Windows refused it, a path too long): said as it is, never as "in use".
  failed: (what: string) => `It couldn’t be removed (${what}). The shred stopped here.`,
  nothingYet: 'Nothing was removed. Its work is stopped.',
  interrupted: 'Evani.App closed while it was shredding this project, so the shred stopped there.',
  notNoted: 'What the shred does couldn’t be written down first, so nothing was removed.',
  tryAgain: 'Try again carries on from where it stopped; nothing already removed is touched again.',
  leaveBefore: 'Leave it keeps the project as it is, with its work stopped.',
  leaveStarted: 'Leave it takes the project off the list and leaves what is still there where it is.',
  mark: 'Partly shredded',
  markTitle: 'Its shred stopped part way. Open Shred project to try again or leave it.'
} as const

export const SHRED_STOPPED = {
  typed: 'Type the project’s name exactly to shred it.',
  changed: 'Something changed since this list was made. Look again.',
  changedShown: 'Something changed since this list was made. The list below is up to date now: press Shred project again to go ahead.',
  stale: 'This list is out of date. Look again.',
  folderFailed: (bin: string, why: string) => `Its folder couldn’t go to the ${bin}, so nothing was removed and the project stays in the list. ${why}`
} as const

// The name typed into the confirmation must be the project's own, as shown (spaces at the ends don't count).
export function nameMatches(typed: string, name: string): boolean {
  return typed.trim() !== '' && typed.trim() === name.trim()
}

const UNITS = ['bytes', 'KB', 'MB', 'GB', 'TB']
export function sizeWords(bytes: number, partial = false): string {
  let n = Math.max(0, bytes)
  let u = 0
  while (n >= 1024 && u < UNITS.length - 1) {
    n /= 1024
    u++
  }
  const s = u === 0 ? `${Math.round(n)} ${UNITS[u]}` : `${n >= 100 ? Math.round(n) : n.toFixed(1)} ${UNITS[u]}`
  return partial ? `at least ${s}` : s
}

// The lines of the warning about work that exists only on this computer.
export function localWarnings(l: ShredLocal): string[] {
  const out: string[] = []
  if (!l.git) out.push('It isn’t a git project, so nothing of it has been sent anywhere by git.')
  else if (!l.remote) out.push('It has no remote: none of its commits have been sent anywhere.')
  else if (l.unpushed > 0) out.push(`${l.unpushed} commit${l.unpushed === 1 ? ' has' : 's have'} never been pushed.`)
  if (l.uncommitted > 0) out.push(`${l.uncommitted} changed file${l.uncommitted === 1 ? ' isn’t' : 's aren’t'} committed.`)
  if (l.untracked > 0) out.push(`${l.untracked} new file${l.untracked === 1 ? '' : 's'} or folder${l.untracked === 1 ? '' : 's'} git doesn’t track.`)
  if (l.copiesWithWork > 0) out.push(`${l.copiesWithWork} working cop${l.copiesWithWork === 1 ? 'y holds' : 'ies hold'} work that is nowhere else.`)
  return out
}

// One line on where things go: what the Recycle Bin gets and what is deleted for good.
export function binWords(p: Pick<ShredPlan, 'bin' | 'totals' | 'folderThere'>): string {
  const b = p.bin
  if (!p.folderThere) return `Its folder is already gone. Everything else is deleted for good.`
  if (b.all) return `Everything goes to the ${b.name}, so you can still get it back from there until it is emptied.`
  if (b.folder) return `Its folder goes to the ${b.name}, so you can get that back until it is emptied. The rest is too big for the ${b.name} and is deleted for good.`
  return `Its folder can’t go to the ${b.name}${b.why ? ` (${b.why})` : ''}, so everything is deleted for good.`
}
