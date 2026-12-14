// One status per working copy, and what each status means for clean-up (pure: no fs, no git).
//
// Adapted from gh-reaper (https://github.com/ai-ecoverse/gh-reaper, version 1.10.0, commit ea494312, 6 Nov 2026),
// licensed under the Apache License, Version 2.0: its text is beside this file (LICENSE-gh-reaper) and the credit is
// in THIRD_PARTY_NOTICES.md. Taken from its script `gh-reaper`:
//   - `inspect_marker`: one status label per worktree, assembled from independent facts (busy, dirty, unpushed,
//     locked, merged, orphan), in a fixed order, with "merged supersedes unpushed" and "clean" when nothing else holds;
//   - `is_risky` and `is_protected`: each tag maps to remove, remove only with --force, or never ("bb-live": its
//     thread is still open, and no flag reaps it);
//   - `prune_empty_parent`: a removed worktree's own holder folder goes too, only when it is empty (rmdir), never a
//     folder someone made on purpose (src/main/jobTeardownCore.ts emptyLeftovers).
// Changed for Evani.App: rewritten from Bash as pure TypeScript; the facts come from Evani.App's own look at each
// copy (src/main/diskCopiesCore.ts), which is stricter than gh-reaper's (it also looks for files git was told not to
// watch, ignored files that can't be made again and submodules); there is no --force, so a risky tag always keeps;
// "unpushed" is "unmerged" (Evani.App merges locally and never pushes: commits the main version doesn't have);
// new tags for stashed work, a merge in progress, a job on hold, a copy changed in the last day and what a copy
// holds that would go with it. "Last touched" stays Evani.App's own, stricter reading (any change in the copy
// counts, so nothing looks older than it is). Its `--check-prs` look at GitHub is left out.
//
// The owner's pick of 13 Nov 2026 (brief "Job artefact lifecycle and clean-up verdicts"): one status per work copy
// with an explicit "never". Tests: tests/copyStatus.test.mjs.

import type { Hold } from './diskCategories'

export type CopyTag =
  | 'in-use' // a running program names it, or a job that is not finished works in it (gh-reaper: busy)
  | 'unsaved' // changes that are not committed, or new files (gh-reaper: dirty)
  | 'unmerged' // commits the main version doesn't have (gh-reaper: unpushed)
  | 'stashed' // work put aside from its branch with git stash
  | 'merging' // a merge, rebase or cherry-pick is in progress in it
  | 'locked' // locked in git
  | 'job-open' // the job that made it is not finished (gh-reaper: bb-live, "its thread is still open")
  | 'job-held' // the job that made it is paused, on hold or was stopped
  | 'holds-results' // it holds what would go with it and can't be made again (ignored files, a submodule, results you asked for)
  | 'holds-notes' // it holds a job's notes or pictures in its own .evani folder
  | 'unwatched' // it holds tracked files git was told not to watch, so a change in them can't be seen
  | 'recent' // changed lately (six hours when its jobs are all finished, else a day)
  | 'fresh-scratch' // its temp files are still new by the temp-file rule (they would still be kept in the main folder)
  | 'keeps-notes' // it holds a job's notes or pictures, which are kept in the main folder before it goes
  | 'orphan' // git lists it, but its folder is empty or gone
  | 'unread' // git couldn't read it
  | 'not-looked' // not looked inside at this check (many copies)
  | 'own' // one of Evani.App's own task copies, which it clears itself
  | 'protected' // inside git's, Claude's or Evani.App's own folders, or reached through a link
  | 'merged' // every commit of it is in the main version
  | 'clean' // nothing in it is unsaved

// The facts a look gathers (each true when the look saw it; left out: not seen, or not asked).
export type CopyFacts = Partial<Record<'busy' | 'dirty' | 'unmerged' | 'stashed' | 'merging' | 'locked' | 'jobOpen' | 'jobHeld' | 'results' | 'notes' | 'rescue' | 'fresh' | 'unwatched' | 'recent' | 'orphan' | 'unread' | 'notLooked' | 'own' | 'protected' | 'merged' | 'clean', boolean>>

// One status from the facts, in gh-reaper's order (what stops a removal first, what allows it last). An orphan is
// only that; "merged" supersedes "unmerged"; "clean" stands only where nothing was seen that isn't saved.
export function copyStatus(f: CopyFacts): CopyTag[] {
  if (f.orphan) return ['orphan']
  const tags: CopyTag[] = []
  const add = (on: boolean | undefined, tag: CopyTag): void => {
    if (on) tags.push(tag)
  }
  add(f.busy, 'in-use')
  add(f.jobOpen, 'job-open')
  add(f.jobHeld, 'job-held')
  add(f.dirty, 'unsaved')
  add(f.unmerged && !f.merged, 'unmerged')
  add(f.stashed, 'stashed')
  add(f.merging, 'merging')
  add(f.locked, 'locked')
  add(f.unwatched, 'unwatched')
  add(f.results, 'holds-results')
  add(f.notes, 'holds-notes')
  add(f.recent, 'recent')
  add(f.fresh, 'fresh-scratch')
  add(f.rescue && !f.notes, 'keeps-notes')
  add(f.unread, 'unread')
  add(f.notLooked, 'not-looked')
  add(f.own, 'own')
  add(f.protected, 'protected')
  add(f.merged, 'merged')
  add(f.clean && !f.dirty, 'clean')
  return tags
}

// gh-reaper's `is_protected`: off limits, whatever is switched on (its job's thread is still open).
const PROTECTED: ReadonlySet<CopyTag> = new Set(['job-open', 'in-use'])
// gh-reaper's `is_risky`: removing it could lose something. gh-reaper removes these only with --force; Evani.App has
// no force, so they are kept.
const RISKY: ReadonlySet<CopyTag> = new Set(['unsaved', 'unmerged', 'stashed', 'merging', 'locked', 'unwatched', 'holds-results', 'job-held', 'unread', 'protected'])
// Kept for a while, with an end of their own: nothing would be lost, it is only too soon.
const WAITING: ReadonlySet<CopyTag> = new Set(['holds-notes', 'recent', 'fresh-scratch', 'not-looked', 'own'])

export const isProtected = (tags: readonly string[]): boolean => tags.some((t) => PROTECTED.has(t as CopyTag))
export const isRisky = (tags: readonly string[]): boolean => tags.some((t) => RISKY.has(t as CopyTag))

// What a status means: 'never' (off limits), 'keep' (it holds something, or it is too soon), 'remove' (merged and
// clean with nothing else: the folder can go, its branch stays; an orphan: only its empty folder goes).
export type CopyAction = 'remove' | 'keep' | 'never'
export function copyAction(tags: readonly string[]): CopyAction {
  if (isProtected(tags)) return 'never'
  if (isRisky(tags) || tags.some((t) => WAITING.has(t as CopyTag))) return 'keep'
  if (tags.includes('orphan')) return 'remove'
  return tags.includes('merged') && tags.includes('clean') ? 'remove' : 'keep'
}

// Each tag in a few plain words (the row's line, the rules page).
export const COPY_TAG_WORDS: Record<CopyTag, string> = {
  'in-use': 'in use',
  unsaved: 'has unsaved changes',
  unmerged: 'holds work that is not in the main version',
  stashed: 'has work put aside (stashed)',
  merging: 'a merge is in progress',
  locked: 'locked in git',
  'job-open': 'its job is not finished',
  'job-held': 'its job is paused or was stopped',
  'holds-results': 'holds files that can’t be made again',
  'holds-notes': 'holds a job’s notes or pictures',
  unwatched: 'holds files git was told not to watch',
  recent: 'changed lately',
  'fresh-scratch': 'its temp files are still new',
  'keeps-notes': 'its job’s notes and pictures are kept in the main folder first',
  orphan: 'an empty leftover folder',
  unread: 'git couldn’t read it',
  'not-looked': 'not looked inside yet',
  own: 'one of Evani.App’s own task copies',
  protected: 'inside git’s, Claude’s or Evani.App’s own folders',
  merged: 'all its work is in the main version',
  clean: 'nothing in it is unsaved'
}

export const statusText = (tags: readonly string[]): string => tags.map((t) => COPY_TAG_WORDS[t as CopyTag] ?? t).join(', ')

const DAY_MS = 86_400_000

// What keeps a copy with this status, and when that ends (null: nothing holds it). The first tag that keeps it
// decides, in the order copyStatus gives them. `names`: the files that can't be made again, a few of them.
// `notesDays`: how long a job's notes are kept after their last change. `newest`: the copy's newest change (ms).
export function copyHold(tags: readonly string[], o: { newest: number; notesDays: number; idleMs?: number; names?: string }): Hold | null {
  for (const t of tags as readonly CopyTag[]) {
    switch (t) {
      case 'in-use':
        return { why: 'A running program or a job that is not finished is using it', when: 'nothing is using it' }
      case 'job-open':
        return { why: 'The job that made it is not finished', when: 'its job is finished' }
      case 'job-held':
        return { why: 'The job that made it is paused, on hold or was stopped', when: 'its job is finished, or you archive or resolve its thread' }
      case 'unsaved':
        return { why: 'It has changes that are not saved (committed)', when: 'its changes are saved and in the main version' }
      case 'unmerged':
        return { why: 'It holds work that is not in the main version yet', when: 'its work is in the main version' }
      case 'stashed':
        return { why: 'Work was put aside (stashed) from its branch', when: 'that stash is applied or dropped' }
      case 'merging':
        return { why: 'A merge is in progress in it', when: 'the merge is finished' }
      case 'locked':
        return { why: 'It is locked in git', when: 'it is unlocked' }
      case 'unwatched':
        return { why: 'It holds files git was told not to watch, so a change in them can’t be seen', when: 'you remove it yourself' }
      case 'holds-results':
        return { why: `It holds files that can’t be made again${o.names ? ` (${o.names})` : ''}`, when: 'you move them out or remove it yourself' }
      case 'holds-notes':
        return { why: 'It holds a job’s notes or pictures in its own .evani folder', until: o.newest + o.notesDays * DAY_MS }
      case 'recent':
        return { why: (o.idleMs ?? DAY_MS) < DAY_MS ? 'It changed in the last few hours, so it may still be in use' : 'It changed in the last day, so it may still be in use', until: o.newest + (o.idleMs ?? DAY_MS) }
      case 'fresh-scratch':
        return { why: 'Its temp files are still new, so they would still be kept in the main folder', when: 'they are old enough to be cleared' }
      case 'unread':
        return { why: 'Git couldn’t read it', when: 'git can read it again' }
      case 'not-looked':
        return { why: 'It has not been looked inside yet (many copies)', when: 'the next check has looked inside it' }
      case 'own':
        return { why: 'One of Evani.App’s own task copies', when: 'its task is finished: Evani.App clears it itself' }
      case 'protected':
        return { why: 'It is inside git’s, Claude’s or Evani.App’s own folders, or reached through a shortcut' }
      default:
        break // orphan, merged, clean: nothing holds it
    }
  }
  return null
}
