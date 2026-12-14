// The end of a job, for what it made (no Electron; diskCleanCore.ts jobEnded and sweep call it).
//
// The owner's brief of 13 Nov 2026, "Job artefact lifecycle and clean-up verdicts": his words and the rule are
// SAFE-30 in the Evani Bible; docs/artefact-lifecycle.md has the rule of each kind.
//
// A job's list of what it made is the record of what was made (scripts/fileRecord.mjs manifestOf: one store, not a
// second one). When a job ends, each thing on its list that is still there is given one of these, by the fixed rule of
// its kind (shared/diskCategories.ts CATEGORY_LIFE):
//
//   remove   a finished job's throwaway (temp files, test copies, work-folder builds): nothing needs it any more.
//   hold     it stays, and the record says why and until when: a date (a job's notes: 30 days after their last change;
//            a throwaway that was written in the last hour: an hour after that) or a condition (a paused job: until its
//            thread is archived or resolved; a working copy: until its work is in the main version).
//   leave    shared, kept for good, or cleared by a sweep of its own: a job's end never touches it.
//   wait     another job the record names for it is not finished: nothing is written, that job's end decides.
//
// This file only PLANS and WRITES THE RECORD. It never deletes: what is planned as `remove` goes through Disk
// clean-up's own check and delete (diskCleanCore.ts), which looks at it again at that moment (is it inside a folder
// Evani.App may clean, does a job need it, is a program using it, did it change, is it a link) and writes it down in
// "Recently removed" first; and that only once the owner has switched removal by itself on (DISK_NEW_REMOVAL_READY).
// With the switch off the stamps and holds are still written, so each thing says what keeps it, and nothing goes.
//
// Never followed: a link or a junction on the list is never looked through (its target is not this job's).
// Tests: tests/jobTeardown.test.mjs (temp folders only).

import fs from 'node:fs'
import path from 'node:path'
import { CACHE_DAYS, DAY_MS, DISK_DEFAULTS, NOTE_KEEP_DAYS, EXTERNAL_TMP_DAYS, TMP_DAYS, lifetimeMs, type DiskSettings } from '../shared/diskRetention'
import { CATEGORY_LIFE, isCategoryId, type Hold, type Life } from '../shared/diskCategories'
import { HOLD_DAYS, JOB_END_QUIET_MS, untracedHoldDays } from '../shared/diskVerdict'
import { manifestOf, readMade, resolveKey, stampEnd, type MadeEnd, type MadeEntry } from '../../scripts/fileRecord.mjs'
import { jobsState, type JobSeen } from './diskScanCore'

export type TeardownDo = 'remove' | 'hold' | 'leave' | 'wait' | 'gone'

export interface TeardownLine {
  key: string // its path as the record has it
  abs: string
  category: string
  life: Life | null
  do: TeardownDo
  newest: number // its last change (0: it is gone, or a link that was not looked through)
  end?: MadeEnd // what the record is told about its jobs (none: nothing is written)
  hold?: Hold // what keeps it from now on
  was?: Pick<MadeEntry, 'end' | 'hold'> // what the record said before
}

export interface TeardownAsk {
  now: number
  // Is a job unfinished, on hold or settled, as the jobs stand now (`topic`: the least settled job on its topic)?
  // Not given: nobody can be asked, so every line waits and nothing is written.
  jobState?: (job: string, topic?: boolean) => JobSeen
  settings?: DiskSettings
  env?: Record<string, string | undefined>
}

// The words a hold is written with (the same a row in Disk clean-up shows: src/main/diskFirmCore.ts).
export const TEARDOWN_WHY = {
  quiet: 'Its job has only just finished, and something it started may still be writing',
  stopped: 'The job that made it is paused, on hold or was stopped',
  stoppedWhen: 'its job is finished, or you archive or resolve its thread',
  gone: 'The job that made it can no longer be found',
  topic: 'Another job on the same topic is not finished, and later work may read it',
  topicWhen: 'every job on its topic is finished',
  notes: 'A job’s notes, logs or results',
  shot: 'A screenshot or recording from a check',
  progress: 'Progress screenshots, shown in the Viewer',
  copy: 'A working copy: it goes by what it holds',
  copyWhen: 'all its work is in the main version, nothing in it is unsaved and it has been idle for a day',
  newest: 'One of the newest builds or versions',
  newestWhen: 'newer ones have replaced it',
  shared: 'A shared cache, kept once so that jobs don’t do the same work again',
  sharedWhen: 'newer builds have replaced it and nothing has used it for a day',
  cache: 'A cache that was used lately',
  forGood: 'Kept for good',
  result: 'A render, download, export or copy that nothing makes again',
  yourself: 'you remove it yourself',
  own: 'Cleared by its own sweep',
  link: 'A shortcut to another place, which Evani.App never follows'
} as const

const WALK_MAX = 4_000 // entries looked at for one thing's last change; past it the thing counts as just changed
const PLAN_WALK_MAX = 40_000 // and for one whole plan (a look never holds Evani.App up: the rest count as just changed)

export interface WalkBudget {
  left: number
}

// The last change of a file or of anything in a folder (never through a link). A folder too big to look through in
// one go, or one that can't be read, counts as changed now: it is then held longer, which is the safe way round.
// (Every step waits on the disk, so Evani.App's main process is never held while a big folder is looked through.)
export async function newestIn(abs: string, now: number, budget: WalkBudget = { left: PLAN_WALK_MAX }): Promise<{ newest: number; link: boolean; gone: boolean }> {
  let st: fs.Stats
  try {
    st = await fs.promises.lstat(abs)
  } catch {
    return { newest: 0, link: false, gone: true }
  }
  if (st.isSymbolicLink()) return { newest: 0, link: true, gone: false }
  let newest = st.mtimeMs
  if (!st.isDirectory()) return { newest, link: false, gone: false }
  let left = WALK_MAX
  const stack = [abs]
  while (stack.length) {
    const dir = stack.pop()!
    let names: string[]
    try {
      names = await fs.promises.readdir(dir)
    } catch {
      return { newest: now, link: false, gone: false }
    }
    for (const name of names) {
      if (--left < 0 || --budget.left < 0) return { newest: now, link: false, gone: false }
      const full = path.join(dir, name)
      let s: fs.Stats
      try {
        s = await fs.promises.lstat(full)
      } catch {
        continue
      }
      if (s.isSymbolicLink()) continue // never followed, and its own date says nothing about this job's files
      if (s.mtimeMs > newest) newest = s.mtimeMs
      if (s.isDirectory()) stack.push(full)
    }
  }
  return { newest, link: false, gone: false }
}
const until = (at: number, now: number): number | null => (at > now ? at : null)

// What the rule of its kind says about one thing whose jobs have all finished.
function byKind(e: MadeEntry, life: Life | null, newest: number, a: TeardownAsk): Pick<TeardownLine, 'do' | 'hold'> {
  const s = a.settings ?? DISK_DEFAULTS
  const W = TEARDOWN_WHY
  const dated = (why: string, ms: number): Pick<TeardownLine, 'do' | 'hold'> => {
    const end = until(newest + ms, a.now)
    return end ? { do: 'hold', hold: { why, until: end } } : { do: 'remove' }
  }
  switch (life) {
    case 'job-end':
      // A killed test run's own folder: a day; what a step made outside Evani.App's folders: the temp-file days; the
      // rest: an hour of quiet (something the job started may still be writing).
      if (e.category === 'test-scratch') return dated(W.quiet, DAY_MS)
      if (e.category === 'external-temp') return dated(W.quiet, EXTERNAL_TMP_DAYS * DAY_MS)
      return dated(W.quiet, JOB_END_QUIET_MS)
    case 'hold':
      if (e.category === 'job-notes') return dated(W.notes, NOTE_KEEP_DAYS * DAY_MS)
      return dated(e.category === 'progress-shot' ? W.progress : W.shot, lifetimeMs('shot', s, 0, e.path))
    case 'status':
      return { do: 'hold', hold: { why: W.copy, when: W.copyWhen } }
    case 'newest':
      return { do: 'leave', hold: { why: W.newest, when: W.newestWhen } }
    case 'shared':
      return { do: 'leave', hold: { why: W.shared, when: W.sharedWhen } }
    case 'own':
      return { do: 'leave', hold: { why: W.own } }
    case 'never':
      return { do: 'leave', hold: e.category === 'external-result' ? { why: W.result, when: W.yourself } : { why: W.forGood } }
    default: {
      // A tool's cache on the record goes by its own days; anything else known by its name or place only is left.
      if (e.category === 'cache') {
        const end = until(newest + CACHE_DAYS * DAY_MS, a.now)
        return end ? { do: 'leave', hold: { why: W.cache, until: end } } : { do: 'leave' }
      }
      return { do: 'leave' }
    }
  }
}

async function planOne(e: MadeEntry & { abs: string }, a: TeardownAsk, budget: WalkBudget): Promise<TeardownLine> {
  const life = isCategoryId(e.category) ? CATEGORY_LIFE[e.category].life : null
  const line: TeardownLine = { key: e.path, abs: e.abs, category: e.category, life, do: 'wait', newest: 0, ...(e.end || e.hold ? { was: { ...(e.end ? { end: e.end } : {}), ...(e.hold ? { hold: e.hold } : {}) } } : {}) }
  const seen = await newestIn(e.abs, a.now, budget)
  if (seen.gone) return { ...line, do: 'gone' }
  line.newest = seen.newest
  const jobs = e.jobs?.length ? e.jobs : e.job ? [e.job] : []
  const state = jobsState(jobs, a.jobState, e.more === true)
  if (!state || state === 'open') return line // nobody to ask, no job named, or a job is still at work: nothing is written
  if (seen.link) return { ...line, do: 'leave', end: { at: a.now, how: state === 'ended' ? 'finished' : state === 'held' ? 'stopped' : 'gone' }, hold: { why: TEARDOWN_WHY.link } }
  if (state === 'held') return { ...line, do: 'hold', end: { at: a.now, how: 'stopped' }, hold: { why: TEARDOWN_WHY.stopped, when: TEARDOWN_WHY.stoppedWhen } }
  if (state === 'left' || state === 'unknown') {
    // Its job can no longer be found: held for HOLD_DAYS after its own last change (shorter for what can be made
    // again: shared/diskVerdict.ts untracedHoldDays), then its kind's rule.
    const days = isCategoryId(e.category) && !e.category.startsWith('external') ? untracedHoldDays({ cls: 'tmp', category: e.category }) : HOLD_DAYS
    const end = until(seen.newest + days * DAY_MS, a.now)
    if (end) return { ...line, do: 'hold', end: { at: a.now, how: 'gone' }, hold: { why: TEARDOWN_WHY.gone, until: end } }
    return { ...line, end: { at: a.now, how: 'gone' }, ...byKind(e, life, seen.newest, a) }
  }
  // Every job it names is finished. A job's notes are still read by later work on their topic.
  if (e.category === 'job-notes') {
    const topic = jobsState(jobs, a.jobState, false, true)
    if (topic && topic !== 'ended') return { ...line, do: 'hold', end: { at: a.now, how: 'finished' }, hold: { why: TEARDOWN_WHY.topic, when: TEARDOWN_WHY.topicWhen } }
  }
  return { ...line, end: { at: a.now, how: 'finished' }, ...byKind(e, life, seen.newest, a) }
}

// What the end of `job` means for each thing on its list (nothing is written or removed here).
export async function planTeardown(root: string, job: string, a: TeardownAsk): Promise<TeardownLine[]> {
  const budget: WalkBudget = { left: PLAN_WALK_MAX }
  const out: TeardownLine[] = []
  for (const e of manifestOf(root, job, a.env ? { env: a.env } : {})) out.push(await planOne(e, a, budget))
  return out
}

// The same for everything on a project's record that has no end written yet: what jobs that crashed, were stopped or
// were abandoned left behind, and what jobs made before ends were written (the sweep's look). A thing no job is named
// for is not a job's: it keeps the rule of its kind and is left out.
export async function planLeftBehind(root: string, a: TeardownAsk): Promise<TeardownLine[]> {
  const budget: WalkBudget = { left: PLAN_WALK_MAX }
  const out: TeardownLine[] = []
  try {
    const env = a.env ?? process.env
    for (const e of readMade(root).values()) {
      if (e.end || !(e.job || e.jobs?.length)) continue
      const abs = resolveKey(root, e.path, env)
      if (!abs) continue
      const line = await planOne({ ...e, abs }, a, budget)
      if (line.do !== 'wait') out.push(line)
    }
  } catch {
    // Nothing on record.
  }
  return out
}

const sameHold = (a: Hold | undefined, b: Hold | undefined): boolean => (a?.why ?? '') === (b?.why ?? '') && (a?.until ?? 0) === (b?.until ?? 0) && (a?.when ?? '') === (b?.when ?? '')

export interface TeardownWritten {
  stamped: number // entries whose end was written (or written again with a new hold)
  held: number // of those, how many are kept by a hold
  due: number // a finished job's throwaway files that nothing needs any more
}

// Write the plan in the record: each line's end and its hold. An entry that already says the same is left as it is
// (so a second look writes nothing). Never throws; nothing is removed.
export function writeTeardown(root: string, lines: readonly TeardownLine[], o: { env?: Record<string, string | undefined> } = {}): TeardownWritten {
  const out: TeardownWritten = { stamped: 0, held: 0, due: 0 }
  for (const l of lines) {
    if (l.do === 'remove') out.due++
    if (!l.end) continue
    if (l.hold) out.held++
    if (l.was?.end?.how === l.end.how && sameHold(l.was.hold, l.hold)) continue
    if (stampEnd(root, l.abs, l.end, l.hold ?? null, o.env ? { env: o.env } : {})) out.stamped++
  }
  return out
}
