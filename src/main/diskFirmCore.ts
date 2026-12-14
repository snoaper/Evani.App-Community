// Disk clean-up's firm verdicts (no Electron): every item a check lists is given one of three answers, and what is
// kept says what keeps it and when that ends (shared/diskVerdict.ts has the words; docs/artefact-lifecycle.md the
// rule of each kind). Called at the end of every look, after the keep-or-remove rules have run (diskScanCore.ts
// finishProject, diskCopiesCore.ts decideCopies, diskExternalCore.ts, diskAllCore.ts), so it reads what those rules
// decided and never decides for them:
//
//   - nothing proves Evani.App made it (no record, not in one of its own folders, not a working copy git lists; or
//     it is outside the folders it may clean): Not Evani's, left alone. It is listed with its size and can never be
//     ticked or removed here.
//   - its rule lets it go and nothing holds it: Safe to delete.
//   - its rule lets it go but Evani.App can't tie it to a finished job ("needed a tick" before 13 Nov 2026): Keep,
//     with an end. When the job that made it can no longer be found, the end is a date: HOLD_DAYS after its own last
//     change, after which it is Safe to delete. When a job that can still be finished may need it, the end is that
//     job finishing. What holds something nothing can make again is kept until the owner removes it himself.
//   - something still needs it: Keep, with the reason the rule gave and the end that goes with it.
//
// The older fields stay as they were (`expired`, `deletable`, `tickOnly`, `verdict`): `tickOnly` still means "no proof,
// only a rule about time", and the paths that remove by themselves still leave such items out (diskRetention.ts
// autoRemovable, ownerCheckRemovable, autoExpires, archiveAutoRemovable). Only the sweep, once the owner has switched
// it on, takes what a hold has run out on (shared/diskVerdict.ts sweepRemovable).
//
// The owner's brief "Job artefact lifecycle and clean-up verdicts", 13 Nov 2026 (SAFE-30). Tests: tests/diskFirm.test.mjs.

import { DAY_MS, DISK_DEFAULTS, NOTE_KEEP_DAYS, EXTERNAL_TMP_DAYS, REFERENCES_KEPT_HOLD, REFERENCES_KEPT_WHY, lifetimeMs, provenOrigin, reclaimable, type DiskItem, type DiskSettings } from '../shared/diskRetention'
import { FIRM_GROUP, type Hold } from '../shared/diskCategories'
import { JOB_END_QUIET_MS, untracedHoldDays } from '../shared/diskVerdict'
import { copyHold } from '../shared/copyStatus'
import { EXT_TICK } from '../shared/diskExternal'
import {
  CHANGED_SINCE_WHY,
  IN_USE_WHY,
  JOBS_EARLY_WHY,
  JOBS_UNREAD_WHY,
  JOB_AROUND_LEFT_WHY,
  JOB_AROUND_NOTED_WHY,
  JOB_AROUND_WHY,
  JOB_END_SOON_WHY,
  JOB_HELD_WHY,
  JOB_LEFT_WHY,
  JOB_TOPIC_WHY,
  JOB_UNKNOWN_WHY,
  JOB_USES_WHY,
  JOB_WHY,
  JOBS_CANT_ASK_WHY,
  LINKED_COPY_WHY,
  NOTES_TICK_WHY,
  OTHER_ROOT_WHY,
  TEST_TMP_DIR,
  WALLPAPER_WHY,
  jobsRefusal,
  jobsState,
  type SortContext
} from './diskScanCore'
import { COPY_IDLE_MS, COPY_IGNORED_WHY, COPY_UNWATCHED_WHY, COPY_WHY } from './diskCopiesCore'
import { CLONE_UNSURE_WHY, LINKED_INSIDE_WHY } from './cloneKeepCore'

export interface FirmContext {
  now: number
  settings?: DiskSettings
}

// "…: tick it yourself to remove it" and "…, so it never goes by itself": what the older words ended on.
const TICK_TAIL = /(,? so (it|they|nothing) never goes? by (itself|themselves))?:? ?tick (it|them) yourself to remove (it|them)\.?$/i
const core = (s: string): string => s.replace(TICK_TAIL, '').replace(/, so (it|nothing) (never )?goes by itself$/i, '').trim()
// A check's words without the older "tick it yourself" sentences.
const plain = (why: string): string =>
  why
    .split(/(?<=[^.]\.) (?=[A-Z])/)
    .map((part) => core(part.replace(/\.$/, '')))
    .filter(Boolean)
    .join('. ')

const YOURSELF = 'you remove it yourself'
// "Needs your OK" (8 Dec 2026): what ends it.
const YOUR_OK = 'you tick it yourself'
// What the outside remover says when a job that can still be settled may have worked in something (diskExternalCore.ts).
export const EXT_AROUND_WHY = 'A job that is not finished, or is on hold, may have been working in it'

// Why Evani.App can't tell which job made something, or that the job is settled: an attribution gap, not something a
// known job still needs. Such an item is "Needs your OK" (firm 'review'), never Keep and never Safe to delete, until
// its wait has run out (SAFE-30) or the owner ticks it.
const GAP_WORDS = (): string[] => [JOB_AROUND_WHY, JOB_AROUND_NOTED_WHY, JOB_AROUND_LEFT_WHY, JOB_UNKNOWN_WHY, JOB_LEFT_WHY, JOBS_EARLY_WHY, EXT_AROUND_WHY]
export const attributionGap = (why: string): boolean => GAP_WORDS().some((w) => why.includes(core(w)))
// The plain reason a "Needs your OK" item shows, and what ends it.
export function gapHold(why: string): Hold {
  const has = (w: string): boolean => why.includes(core(w))
  if (has(JOB_AROUND_WHY) || has(JOB_AROUND_NOTED_WHY) || has(EXT_AROUND_WHY))
    return { why: 'Nothing says which job made it, and a job that is not finished or is on hold was working then, so it may be that job’s', when: `${YOUR_OK}, or that job is finished` }
  if (has(JOB_AROUND_LEFT_WHY)) return { why: 'Nothing says which job made it, and a job whose thread left the list before it was finished was working then', when: YOUR_OK }
  if (has(JOBS_EARLY_WHY)) return { why: 'It is older than Evani.App’s note of this project’s jobs, so the job that made it can’t be found', when: YOUR_OK }
  return { why: 'The job that made it can no longer be found', when: YOUR_OK }
}

// What a tick-only item waits for (null: its hold has run out, so it is Safe to delete; `why` then says so).
function tickHold(it: DiskItem, c: FirmContext): { hold: Hold | null; why?: string; review?: boolean; waited?: boolean } {
  const w = it.why
  const has = (s: string): boolean => w.includes(core(s))
  const copy = it.cls === 'copy'
  // -- held until the owner removes it himself: something in it can't be made again --
  if (copy && has(COPY_WHY.submodules)) return { hold: { why: 'It holds a git submodule, whose own history may be in no other place', when: YOURSELF } }
  if (copy && w.includes(COPY_IGNORED_WHY)) {
    const names = /\(([^)]+)\)/.exec(w)?.[1]
    return { hold: { why: `It holds files that can’t be made again${names ? ` (${names})` : ''}`, when: 'you move them out or remove it yourself' } }
  }
  if (has(CLONE_UNSURE_WHY)) return { hold: { why: 'It holds a git project that is too big to look through for work that would go with it', when: YOURSELF } }
  const clone = /It holds a git project with ([^,]+), which would go with it/.exec(w)
  if (clone) return { hold: { why: `It holds a git project with ${clone[1]}`, when: 'that work is saved somewhere else, or you remove it yourself' } }
  if (has(EXT_TICK.result)) return { hold: { why: 'A folder, render, download or copy that nothing makes again', when: YOURSELF } }
  if (has(EXT_TICK.git)) return { hold: { why: 'It holds a git project, which may hold work saved nowhere else', when: YOURSELF } }
  // -- held until something that can still happen has happened --
  if (has(JOBS_UNREAD_WHY)) return { hold: { why: 'Evani.App couldn’t read this project’s jobs', when: 'its jobs can be read again' } }
  if (has(JOB_AROUND_WHY) || has(JOB_AROUND_NOTED_WHY)) return { hold: gapHold(w), review: true }
  if (/nothing marks which (build|engine) is live/.test(w)) return { hold: { why: 'Nothing marks which build is live', when: 'one build is marked live' } }
  // -- held for a set time: the job that made it can no longer be found --
  if (has(JOB_UNKNOWN_WHY) || has(JOB_LEFT_WHY) || has(JOB_AROUND_LEFT_WHY) || has(JOBS_EARLY_WHY)) {
    // (Shorter for what can be made again: shared/diskVerdict.ts untracedHoldDays.)
    const days = untracedHoldDays(it)
    const until = it.newest + days * DAY_MS
    if (c.now >= until) return { hold: null, waited: true, why: `The job that made it can no longer be found, and it has not changed for over ${days} day${days === 1 ? '' : 's'}` }
    // (Needs your OK until then: the owner's tick removes it now; once the wait is over it is Safe to delete, SAFE-30.)
    return { hold: { why: gapHold(w).why, until }, review: true }
  }
  // -- a working copy that holds a job's notes or pictures: they have their own days --
  if (copy && has(COPY_WHY.notes)) {
    const until = it.newest + NOTE_KEEP_DAYS * DAY_MS
    if (c.now >= until) return { hold: null, why: `All its work is in the main version, and the notes it holds have not changed for over ${NOTE_KEEP_DAYS} days` }
    return { hold: { why: 'It holds a job’s notes or pictures in its own .evani folder', until } }
  }
  // -- a job's notes whose days are over, with no job on their topic open --
  if (has(NOTES_TICK_WHY)) return { hold: null, why: `A job’s notes, logs or results, not changed for over ${NOTE_KEEP_DAYS} days, and no job on their topic is open` }
  // -- anything else that needed a tick: kept, since nothing here can say it is safe --
  return { hold: { why: plain(w) || 'Evani.App can’t tell that nothing needs it', when: YOURSELF } }
}

// How long an item's own kind keeps it after its last change (0: its kind has no such time).
function lifeOf(it: DiskItem, c: FirmContext): number {
  const s = c.settings ?? DISK_DEFAULTS
  if (it.category === 'job-notes') return NOTE_KEEP_DAYS * DAY_MS
  if (it.source === 'work' && it.id.toLowerCase().startsWith(`${TEST_TMP_DIR}/`)) return DAY_MS
  if (it.cls === 'external') return it.again ? lifetimeMs('tmp', s, it.bytes) : EXTERNAL_TMP_DAYS * DAY_MS
  const life = lifetimeMs(it.cls, s, it.bytes, it.id)
  return Number.isFinite(life) ? life : 0
}

// What keeps an item that may not go now, and when that ends.
function keepHold(it: DiskItem, c: FirmContext): Hold {
  const w = it.why
  const has = (s: string): boolean => w.includes(core(s))
  // Reference pictures kept from a removed copy (diskCopiesCore.ts keepReferencesAside): nothing ends this keep.
  if (w === REFERENCES_KEPT_WHY) return { why: REFERENCES_KEPT_HOLD }
  if (it.cls === 'copy' && it.status?.length) {
    const names = /\(([^)]+)\)/.exec(w)?.[1]
    const h = copyHold(it.status, { newest: it.newest, notesDays: NOTE_KEEP_DAYS, idleMs: it.idleMs ?? COPY_IDLE_MS, names })
    if (h) return h
  }
  if (it.cls === 'keep' || w === 'Marked to keep') return { why: 'Marked to keep' }
  if (w === IN_USE_WHY) return { why: 'A running program is using it', when: 'that program has closed' }
  if (w === WALLPAPER_WHY) return { why: 'It is your desktop background', when: 'you change the background' }
  if (has(JOB_END_SOON_WHY)) return { why: 'Its job has only just finished, and something it started may still be writing', until: it.newest + JOB_END_QUIET_MS }
  if (w === JOB_WHY || w === COPY_WHY.jobOpen) return { why: 'The job that made it is not finished', when: 'its job is finished' }
  if (w === JOB_HELD_WHY || w === COPY_WHY.jobHeld) return { why: 'The job that made it is paused, on hold or was stopped', when: 'its job is finished, or you archive or resolve its thread' }
  if (w === JOB_TOPIC_WHY) return { why: 'Another job on the same topic is not finished, and later work may read it', when: 'every job on its topic is finished' }
  if (w === JOB_USES_WHY || w === COPY_WHY.job) return { why: 'A job that is not finished, or is on hold, works in it', when: 'that job is finished' }
  if (has(JOBS_UNREAD_WHY)) return { why: 'Evani.App couldn’t read this project’s jobs', when: 'its jobs can be read again' }
  if (has(JOB_AROUND_WHY) || has(JOB_AROUND_NOTED_WHY)) return { why: 'A job that is not finished, or is on hold, was working when it was made, and may need it', when: 'that job is finished' }
  if (w === OTHER_ROOT_WHY || w === LINKED_COPY_WHY || w === LINKED_INSIDE_WHY) return { why: 'It is, holds or sits in a working copy or another project’s folder, which has its own check', when: 'that copy or project is cleared by its own check' }
  if (w === 'Holds a separate git project') return { why: 'It holds a separate git project', when: YOURSELF }
  if (w === 'The newest Monitor report') return { why: 'The newest Monitor report', when: 'a newer report replaces it' }
  if (/^Too big to measure/.test(w)) return { why: 'It is too big to measure in one go', when: 'the next check has measured it' }
  if (w === CHANGED_SINCE_WHY) return { why: 'It changed since the check', when: 'the next check' }
  if (/shortcut to another place/.test(w)) return { why: 'A shortcut to another place, which Evani.App never follows' }
  if (/^(Part of |A project or settings file|Saved in git|Outside the places)/.test(w)) return { why: w }
  if (/couldn’t be read|Can’t be read|Couldn’t check which programs/i.test(w)) return { why: plain(w), when: 'the next check can read it' }
  // A working copy read by its words alone (a list from before copies carried a status).
  if (w === COPY_WHY.unmerged) return { why: 'It holds work that is not in the main version yet', when: 'its work is in the main version' }
  if (w === COPY_WHY.changed) return { why: 'It has changes that are not saved (committed)', when: 'its changes are saved and in the main version' }
  if (w === COPY_WHY.stashed) return { why: 'Work was put aside (stashed) from its branch', when: 'that stash is applied or dropped' }
  if (w === COPY_WHY.merging) return { why: 'A merge is in progress in it', when: 'the merge is finished' }
  if (w === COPY_WHY.locked) return { why: 'It is locked in git', when: 'it is unlocked' }
  if (w === COPY_WHY.kept) return { why: 'It holds pictures or files you asked for', when: 'you move them out or remove it yourself' }
  if (w === COPY_WHY.own) return { why: 'One of Evani.App’s own task copies', when: 'its task is finished: Evani.App clears it itself' }
  if (w === COPY_WHY.unchecked) return { why: 'It has not been looked inside yet (many copies)', when: 'the next check has looked inside it' }
  if (w === COPY_WHY.unread) return { why: 'Git couldn’t read it', when: 'git can read it again' }
  if (w.includes(COPY_UNWATCHED_WHY)) return { why: 'It holds files git was told not to watch, so a change in them can’t be seen', when: YOURSELF }
  if (w === COPY_WHY.recent || /^Changed in the last day/.test(w)) return { why: 'It changed in the last day, so it may still be in use', until: it.newest + DAY_MS }
  // Builds, engines and older versions: the newest stay.
  if (/^The (live build|engine in use now)$/.test(w)) return { why: w, when: it.category === 'engine' ? 'a newer engine is in use' : 'another build is marked live' }
  if (w === 'A game still uses this engine') return { why: w, when: 'no game uses it' }
  if (/^One of the (newest \d+|\d+ newest) /.test(w)) return { why: w, when: 'newer ones have replaced it' }
  if (/^The current one/.test(w)) return { why: 'The current version', when: 'a newer version replaces it' }
  // Not old enough yet by its own kind's time: it ends on a date.
  if (!it.expired && it.deletable !== false) {
    const life = lifeOf(it, c)
    if (life > 0 && it.newest > 0) {
      const words =
        it.category === 'job-notes'
          ? 'A job’s notes, logs or results'
          : it.category === 'progress-shot'
            ? 'Progress screenshots, shown in the Viewer'
            : it.cls === 'shot'
              ? 'A screenshot or recording from a check'
              : it.cls === 'cache'
                ? 'A cache that was used lately'
                : 'It was used lately, so it may still be in use'
      return { why: words, until: it.newest + life }
    }
  }
  return { why: plain(w) || 'Something still needs it', when: 'the next check finds that nothing needs it' }
}

// Give one item its firm verdict (and its hold, when it is kept). Run again at any time: it starts from the older
// fields each time.
// Outside Evani.App's own folders, where a place under its name is not proof: nothing on record shows a step made
// it, or it was changed outside the time its note covers (src/main/diskExternalCore.ts). Before firm verdicts such a
// thing waited for a tick; now it is what it is: not shown to be Evani.App's.
const unproven = (it: DiskItem): boolean => !!it.byGuard && (it.why.includes(core(EXT_TICK.noProof)) || it.why.includes(core(EXT_TICK.changed)))

export function firmOne(it: DiskItem, c: FirmContext): void {
  delete it.firm
  delete it.hold
  delete it.firmWhy
  delete it.waited
  if (it.listOnly || !provenOrigin(it.origin) || unproven(it)) {
    // Nothing proves Evani.App made it: it is never offered, whatever its name and age say.
    it.firm = 'not-ours'
    if (!it.listOnly) {
      it.deletable = false
      delete it.tickOnly
    }
    return
  }
  if (!reclaimable(it)) {
    // (Kept only because nothing says which job made it: Needs your OK, when nothing else protects it.)
    if (it.deletable === false && it.expired && !it.partial && attributionGap(it.why)) {
      it.firm = 'review'
      it.hold = gapHold(it.why)
      // (Its rule lets it go; only the owner's own tick may: diskRetention.ts needsOk, confirmedIds.)
      it.deletable = true
      it.tickOnly = true
      return
    }
    it.firm = 'keep'
    it.hold = keepHold(it, c)
    return
  }
  if (!it.tickOnly) {
    it.firm = 'safe'
    return
  }
  const t = tickHold(it, c)
  if (t.hold) {
    it.firm = t.review ? 'review' : 'keep'
    it.hold = t.hold
    return
  }
  if (t.waited) {
    // Its job can no longer be found and its wait is over (SAFE-30): still Needs your OK on the screen and to the press,
    // which keeps what a job it can't place made (SAFE-25); only the sweep the owner switched on may take it now
    // (diskVerdict.ts sweepRemovable), and his own tick.
    it.firm = 'review'
    it.waited = true
    it.hold = { why: t.why ?? 'The job that made it can no longer be found', when: YOUR_OK }
    return
  }
  it.firm = 'safe'
  if (t.why) it.firmWhy = t.why // (`why` stays as the rules wrote it)
}

// ---- One rulebook for the check and the delete (brief "Disk clean-up totals and list", 8 Dec 2026) ----
//
// The owner's press of "Check all and remove what can go" asks every item about its jobs again right before it goes
// (diskCleanCore.ts removePicked: plain items and working copies through diskScanCore.ts jobsRefusal, things outside
// the project through diskExternalCore.ts deleteExternal). Until 8 Dec the check could call an item Safe to delete that
// this very question refuses (the retention policy let go of a job's holds; a hold that ran out was asked as if it had
// not), so a press removed nothing of 280 GB the screen called safe. pressRefusal is that question, as the press asks
// it; pressGate asks it of everything a check calls Safe to delete, at the end of the check, so what the screen counts
// as safe is what one press removes, unless something really changes in between.
export type JobAsk = Pick<SortContext, 'jobState' | 'jobUses' | 'jobAround'> & { now?: number }
export const canAskJobs = (a: JobAsk | null | undefined): a is JobAsk => !!(a?.jobState && a.jobUses && a.jobAround)

// Why the press would keep this item now (null: as far as its jobs go, it would go). Older versions are not asked
// about jobs by the press (diskPlacesCore.ts deleteVersions), so not here either.
export function pressRefusal(it: DiskItem, a: JobAsk): string | null {
  if (it.cls === 'archive') return null
  if (it.cls === 'external') {
    // (As diskExternalCore.ts deleteExternal asks it, for a removal by itself.)
    const state = jobsState(it.jobs ?? (it.job ? [it.job] : []), a.jobState, it.jobsMore)
    if (state === 'open') return JOB_WHY
    if (state === 'held') return JOB_HELD_WHY
    if (a.jobUses?.(it.path)) return JOB_USES_WHY
    if (state === 'left') return JOB_LEFT_WHY
    if (state === 'unknown') return JOB_UNKNOWN_WHY
    if (!canAskJobs(a)) return JOBS_CANT_ASK_WHY
    const around = [a.jobAround!(it.newest, it.path), a.jobAround!(it.made ?? 0, it.path, it.newest)]
    if (around.includes('unknown')) return JOBS_UNREAD_WHY
    return around.some((x) => x !== 'none') ? EXT_AROUND_WHY : null
  }
  return jobsRefusal(it, a, it.waited ? 'waited' : false)
}

// Everything a check calls Safe to delete, asked what the press will ask (above): one it would keep gets the verdict
// that goes with why: Keep when a known job needs it, Needs your OK when nothing says whose it is. Only where the jobs
// can be asked (where they can't, the press removes nothing at all). Returns how many it moved.
export function pressGate(items: readonly DiskItem[], a: JobAsk | null | undefined, c: FirmContext): number {
  if (!canAskJobs(a)) return 0
  let moved = 0
  for (const it of items) {
    if (it.firm !== 'safe' || it.listOnly || it.keptByYou) continue
    const why = pressRefusal(it, { ...a, now: a.now ?? c.now })
    if (!why) continue
    it.deletable = false
    it.why = why
    delete it.tickOnly
    firmOne(it, c)
    it.verdict = FIRM_GROUP[it.firm ?? 'keep']
    moved++
  }
  return moved
}

export function firmUp(items: readonly DiskItem[], c: FirmContext): void {
  for (const it of items) firmOne(it, c)
}
