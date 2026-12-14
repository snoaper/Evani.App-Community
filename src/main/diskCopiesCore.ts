// Disk clean-up's working copies (no Electron): a task's own copy of a project (a git worktree), listed as an item
// of its own kind ("Working copies") with a rule that is about need, never age alone, and removed safely.
//
// Why: each task makes its own copy and nothing ever released one (267 for this project on 11 Nov 2026, 251 of them
// already merged; docs/disk-cleanup.md, "5 Whys"). Git's own list for the project (`git worktree list`) says which
// folders are its working copies, wherever they are; nothing else is ever treated as one.
//
// A working copy is STILL NEEDED while any of this holds (the item says which):
//   - it holds work that is not in the main version: a commit the main branch doesn't have, a changed or new file
//     (what git ignores is not work), a merge or rebase in progress;
//   - a job that wrote in it (the record's jobs) is unfinished, paused, on hold or was stopped, however long ago;
//   - a job that is unfinished or on hold works in it (its own copy, or files it wrote there), record or no record;
//   - a running program names it; git has it locked; it changed in the last day;
//   - it holds results someone asked for (generated pictures, a tab's files, a kept folder);
//   - it is inside git's, Claude's or Evani.App's own folders, or is one of Evani.App's own task copies
//     (`<work>/copies/*`: fileDeskCopiesCore.ts clears those itself).
// It NEEDS A TICK (listed, never removed by itself) when it could go by all of that but: it holds a job's notes or
// pictures in its own `.evani`, or other files git ignores that can't be made again (copyKeepCore.ts); a job on its
// record can't be placed or left the list of threads unsettled; or nothing says whose it is and a job on hold may
// have been working in it (diskScanCore.ts sortItems).
// Otherwise it CAN GO: the folder is removed, its branch stays, so nothing committed is ever lost, and a helper that
// is resumed makes the same copy again from that branch (`git worktree add <folder> <branch>`).
//
// Removal (removeCopies) checks all of it again at that moment, then: the folder is renamed first (Windows refuses
// while a program is in it, so a copy in use is left whole), git's entry for it is pruned, and the renamed folder is
// deleted without ever entering a link (its node_modules junction is unlinked, the packages it points to are never
// touched). Tests: tests/diskCopies.test.mjs (temp repositories only).

import fs from 'node:fs'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { isReferencePath, protectedReason, reclaimable, OUTSIDE_WHY, REFERENCES_KEPT_WHY, type DeleteResult, type DiskItem, type DiskScan } from '../shared/diskRetention'
import { sizeKey, type DirSize } from './diskFastScanCore'
import { containRefusal } from './diskContainCore'
import { gitEnvironment } from './boundedRunCore'
import { heldBy, shallowNewest } from './diskPlacesCore'
import { fileStep, started, stopped, watched, type RemoveHooks } from './diskRemoveHooks'
import { HOLD_PARTIAL, HOLD_UNMADE, IN_USE_WHY, JOB_HELD_WHY, JOB_LEFT_WHY, JOB_UNKNOWN_WHY, JOB_USES_WHY, JOB_WHY, jobsState, jobsStateOf, removalLeft, removeNoFollow, sortItemsYielding, type JobAround, type JobSeen, type RemovalError } from './diskScanCore'
import { IGNORED_ARGS, UNWATCHED_ARGS, UNWATCHED_WHAT, evaniOwnOnly, holdsNotes, ignoredFrom, ignoredResults, namesOf, unwatchedFrom } from './copyKeepCore'
import { branchSavedRefusal } from './diskPolicyCore'
import { hasRescueLater, rescueNotes, scratchHold } from './diskCopyRescueCore'
import { RESCUE_FAIL_WHY, STRANDED_UNREAD_WHY, mergedMany, rescueStranded, strandedMany, strandedWhy, strandedWork, type Stranded, type StrandedCache, type StrandedLook } from './copyStrandedCore'
import { NOT_NOTED_WHY } from '../shared/diskRemoved'
import { copyStatus, type CopyFacts } from '../shared/copyStatus'
import { firmUp, pressGate } from './diskFirmCore'
import type { RemovalNotes } from './diskRemovedCore'
import { randomBytes } from 'node:crypto'
import { cancelIntactAside, confirmCopyFence, copyPlanSafe, copySpaceAvailable, endCopyHold, fenceMatches, fenceRecord, holdPlanFor, makeHoldDir, recoveryFile, recoveryIdentity, takeHoldPlan, type CopyFence } from './diskHoldCore'

export { holdsNotes }
import { forgetMade, type MadeEntry } from '../../scripts/fileRecord.mjs'
import { devWorkRoot } from '../../scripts/devWork.mjs'
import { SPARE_WHY, spareInCopy, spareInLeftover } from './diskRefSpareCore'

export const COPY_IDLE_MS = 86_400_000 // a day: a copy touched since then is still being worked in (no finished job on it)
// Six hours, when every job that made it or worked in it is finished (Fable's aggressive plan, the owner's yes of
// 20 Nov 2026: "be more aggressive"). A copy no job can be placed for keeps the full day.
export const COPY_IDLE_SETTLED_MS = 6 * 3_600_000
// How long a copy must be idle: six hours once its jobs are all finished, else a day.
export const copyIdleMs = (state: JobSeen | null): number => (state === 'ended' ? COPY_IDLE_SETTLED_MS : COPY_IDLE_MS)
const STATUS_BUDGET_MS = 60_000
// The background look (the timer's check, at low priority through the computer queue) may ask git about the copies
// for this long: with hundreds of copies newly able to go, a minute left most of them "not looked at this time".
export const STATUS_BUDGET_BACKGROUND_MS = 10 * 60_000
const STATUS_AT_ONCE = 4

export interface GitOut {
  code: number
  stdout: string
}
export type GitRun = (cwd: string, args: string[], timeoutMs?: number) => Promise<GitOut>

// git, never waiting for a prompt, never taking its optional locks (a look must not touch a copy's index), always with a
// time limit and with git.ts's own environment (gitEnvironment), so an inherited GIT_DIR or GIT_WORK_TREE can't point it
// at another repository. Always able to read paths longer than Windows' old 260-character limit (core.longpaths): a
// removal moves a copy aside under a name 35 characters longer, and git without it could no longer see the copy's
// deepest files there and called them deleted ("changes that are not committed"), so 132 clean copies were put back in
// the owner's ticked delete of 7 Dec 2026 (docs/disk-cleanup.md, "Put back though nothing changed"). Elsewhere the
// setting is ignored.
export const GIT_LOOK_ARGS = ['-c', 'core.quotepath=off', '-c', 'core.longpaths=true'] as const
export const runGit: GitRun = (cwd, args, timeoutMs = 20_000) =>
  new Promise((resolve) => {
    try {
      execFile('git', [...GIT_LOOK_ARGS, ...args], { cwd, timeout: timeoutMs, windowsHide: true, maxBuffer: 64 * 1024 * 1024, encoding: 'utf8', env: { ...gitEnvironment(process.env, true), GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0' } }, (err, out) => {
        const code = err ? (typeof (err as { code?: unknown }).code === 'number' ? ((err as { code: number }).code) : 1) : 0
        resolve({ code, stdout: String(out ?? '') })
      })
    } catch {
      resolve({ code: 1, stdout: '' })
    }
  })

export interface CopyInfo {
  path: string // the working copy's folder, as git lists it
  head: string // the commit it is on
  branch?: string // its branch (none: a detached copy)
  locked?: boolean
  prunable?: boolean // git says its folder is gone
}

// `git worktree list --porcelain`: every working copy with its commit, branch and lock. The first is the main folder.
export function parseWorktreeList(out: string): CopyInfo[] {
  const list: CopyInfo[] = []
  let cur: CopyInfo | null = null
  for (const line of String(out).split(/\r?\n/)) {
    if (line.startsWith('worktree ')) {
      cur = { path: path.resolve(line.slice('worktree '.length).trim()), head: '' }
      list.push(cur)
    } else if (!cur) continue
    else if (line.startsWith('HEAD ')) cur.head = line.slice(5).trim()
    else if (line.startsWith('branch ')) cur.branch = line.slice(7).trim().replace(/^refs\/heads\//, '')
    else if (line === 'locked' || line.startsWith('locked ')) cur.locked = true
    else if (line === 'prunable' || line.startsWith('prunable ')) cur.prunable = true
  }
  return list
}

export interface CopiesFound {
  main: CopyInfo | null // the project folder itself
  copies: CopyInfo[] // its working copies (the project folder left out)
}

export async function listCopies(realRoot: string, git: GitRun = runGit): Promise<CopiesFound> {
  const r = await git(realRoot, ['worktree', 'list', '--porcelain'])
  if (r.code !== 0) return { main: null, copies: [] }
  const all = parseWorktreeList(r.stdout)
  const rootKey = sizeKey(realRoot)
  const seen = new Set<string>()
  const copies = all.filter((c) => sizeKey(c.path) !== rootKey && !seen.has(sizeKey(c.path)) && !!seen.add(sizeKey(c.path)))
  return { main: all.find((c) => sizeKey(c.path) === rootKey) ?? all[0] ?? null, copies }
}

// ---- A copy left aside by a removal that didn't finish (the second safety review, 21 Nov 2026, S1) ----
//
// A removal renames the copy to `<name>.evani-removing-<pid>-<ms>` first (removeCopies). A crash right then, or a
// put-back refused because a new folder took its name, left it there out of sight: git listed the old name as
// "prunable", no look ever showed it, and the next `git worktree prune` (the owner's, or git's own housekeeping) would
// drop its entry, with what was staged in it and its own history. So at the next check (recoverAsides, before git's
// list is read; the first check after Evani.App starts is the first chance):
//   - one whose name is free again is put back where it was, and git is told (`git worktree repair`);
//   - one whose name is taken is kept where it is and git is told it is there (`git worktree repair <aside>`), so git
//     lists it as a working copy again: the check shows it like any other copy, marked as left aside, and it goes
//     only on the owner's own tick (ASIDE_WHY), never by itself;
//   - what git no longer has an entry for (a removal that took git's entry and then could not delete everything) is
//     listed, read only, so the owner sees it (LEFTOVER_WHY); nothing removes it.
// One a running removal may still be using (its process is alive, and it was set aside less than an hour ago) is left
// for that removal. Tests: tests/diskCopyStranded.test.mjs.

export const ASIDE_MARK = '.evani-removing-'
export const ASIDE_RE = /^(.+)\.evani-removing-(\d+)(?:-(\d+))?$/
const ASIDE_BUSY_MS = 3_600_000
export const asideName = (copyPath: string, pid = process.pid, at = Date.now()): string => `${copyPath}${ASIDE_MARK}${pid}-${at}`
const HOLD_REFUSED = 'The recovery folder is unsafe, so the copy stays'

// Keep a fence outside the copy (also visible when its .git file is in the hold).
// Git's own lock independently protects the index and reflog against prune on restart.
export function copyInRecovery(folder: string): boolean {
  try {
    fs.lstatSync(recoveryFile(folder))
    return true
  } catch (e) {
    return (e as NodeJS.ErrnoException).code !== 'ENOENT'
  }
}

// A pre-fence interruption may still have the whole copy under its temporary name.
export function safeToPrune(folder: string): boolean {
  if (!copySpaceAvailable(folder) || copyInRecovery(folder)) return false
  try {
    const prefix = (path.basename(folder) + ASIDE_MARK).toLowerCase()
    return !fs.readdirSync(path.dirname(folder)).some(name => name.toLowerCase().startsWith(prefix))
  } catch { return false }
}

export async function guardCopyMove(root: string, folder: string, aside: string, git: GitRun) {
  if (copyInRecovery(folder)) return null
  const plan = holdPlanFor(folder)
  if (!copyPlanSafe(folder, plan)) {
    takeHoldPlan(folder)
    return null
  }
  const admin = await ownEntry(root, folder, git)
  const adminId = admin && recoveryIdentity(admin)
  if (!admin || !adminId) return null
  const file = recoveryFile(folder)
  const reason = `Evani.App recovery ${path.basename(aside)} ${randomBytes(12).toString('hex')}`
  const initial: CopyFence = { folder, aside, admin, hold: plan?.dir ?? '', reason, adminId, markerId: '', lockId: '' }
  // An interruption before the first move must still leave a Put back record.
  if (plan && !await makeHoldDir(plan, folder, aside, initial)) return null
  const record = fenceRecord(initial)
  let markerId: string | null = null
  const clear = () => {
    try { if (markerId && recoveryIdentity(file, true) === markerId && fs.readFileSync(file, 'utf8') === record) fs.unlinkSync(file) } catch { /* leave fenced */ }
  }
  let confirmed = false
  let fence: CopyFence
  try {
    fs.writeFileSync(file, record, { flag: 'wx', flush: true })
    markerId = recoveryIdentity(file, true)
    if (!markerId) return null
    if ((await git(root, ['worktree', 'lock', '--reason', reason, folder])).code !== 0) {
      clear()
      return null
    }
    const lockId = recoveryIdentity(path.join(admin, 'locked'), true)
    if (!lockId) return null
    fence = { ...initial, markerId, lockId }
    if (!fenceMatches(fence) || adminDir(folder) !== admin || !confirmCopyFence(fence)) return null
    confirmed = true
  } catch { return null } finally {
    if (!confirmed) endCopyHold(initial, true)
  }
  return {
    fence,
    async finish(removed: boolean) {
      if (fence.hold) {
        endCopyHold(fence, !removed)
        return
      }
      try {
        if (!removed) {
          if (adminDir(folder) !== admin || !fenceMatches(fence)) return
          fs.unlinkSync(path.join(admin, 'locked'))
        } else {
          try { fs.lstatSync(admin); return } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') return }
        }
        clear()
      } catch { /* no verified completion: leave the recovery fence in place */ }
    }
  }
}

// Keep Git's entry until the hold has been made. On refusal restore the copy, or repair its
// registration under the temporary name if another folder already took the original name.
export async function returnAside(realRoot: string, aside: string, original: string, git: GitRun): Promise<boolean> {
  try {
    await fs.promises.lstat(original)
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') {
      try {
        await fs.promises.rename(aside, original)
        return true
      } catch { /* keep it registered where it is */ }
    }
  }
  await git(realRoot, ['worktree', 'repair', aside])
  return false
}
export const isAside = (p: string): boolean => ASIDE_RE.test(path.basename(p))
export const ASIDE_WHY = 'Left aside by a clean-up that was interrupted (another folder has its name now); it is whole: look in it, then tick it yourself to remove it'
export const LEFTOVER_WHY = 'What is left of a working copy whose removal didn’t finish; git no longer lists it, so Evani.App leaves it for you to look at (Show in folder)'

// ---- Reference pictures kept from a removed copy (SAFE-49; the owner's delete of 7 Dec 2026) ----
//
// The remover keeps every reference picture it finds inside a copy (diskScanCore.ts removeNoFollow); the rest of the
// copy goes. That used to leave the kept pictures in the half-removed `<name>.evani-removing-…` folder, read as "a
// removal that didn't finish" (71 of them on 7 Dec 2026, one ~73 KB picture each). Now a folder that holds nothing
// but kept reference pictures (and the folders around them) is renamed `<name>.evani-kept-references`, beside where
// the copy was: a clearly named place the next check lists as "Keep for good: reference picture" (REFERENCES_KEPT_WHY),
// never removed by itself. Its pictures sit at their own paths inside it, so where each came from stays plain.
// Never a half-removed copy: right after a removal (removeCopies), and for one an earlier run left (recoverAsides, at
// every check; renaming deletes nothing). A leftover holding anything else is left as it was (LEFTOVER_WHY).
export const KEPT_MARK = '.evani-kept-references'
export const KEPT_RE = /^(.+)\.evani-kept-references(?:-(\d+))?$/
export const isKeptPlace = (p: string): boolean => KEPT_RE.test(path.basename(p))
// A kept place whose every picture is proven a spare copy (diskRefSpareCore.ts; the owner's "Let duplicates go").
export const SPARE_KEPT_WHY = 'Only spare copies of reference pictures, each the same as the one saved in the project’s main version, so it can go'

// Every file under `dir`, when each one is a reference picture (or in a reference place) and nothing in it is a link;
// null when anything else is there, it holds no file at all, or it is too big to look through. Read only.
export function referencesOnly(dir: string, cap = 5_000): string[] | null {
  const files: string[] = []
  let left = cap
  const stack = [dir]
  while (stack.length) {
    const d = stack.pop()!
    let names: fs.Dirent[]
    try {
      names = fs.readdirSync(d, { withFileTypes: true })
    } catch {
      return null
    }
    for (const e of names) {
      if (--left < 0) return null
      const p = path.join(d, e.name)
      if (e.isSymbolicLink()) return null
      if (e.isDirectory()) {
        if (isReferencePath(p, true)) return null // a whole reference place: not a picture kept from a checkout
        stack.push(p)
      } else if (e.isFile() && isReferencePath(p)) files.push(p)
      else return null
    }
  }
  return files.length ? files : null
}

// Rename a folder holding only kept reference pictures to `<orig>.evani-kept-references` (a free name beside it). The
// new path, or null when it couldn't be renamed (it stays where it is; the next check tries again). Deletes nothing.
export async function keepReferencesAside(from: string, orig: string, now = Date.now()): Promise<string | null> {
  const first = `${orig}${KEPT_MARK}`
  const to = fs.existsSync(first) ? `${first}-${now}` : first
  if (fs.existsSync(to)) return null
  try {
    await fs.promises.rename(from, to)
    return to
  } catch {
    return null
  }
}

// The folders a project's copies live in: beside each copy git lists, and the checkout's own work folder (where its
// helpers' copies are made, scripts/devWork.mjs), so a place stays in sight after the last copy beside it went.
export function copyHomes(found: CopiesFound, realRoot: string, env: Record<string, string | undefined> = process.env): string[] {
  const dirs = new Map<string, string>()
  for (const c of found.copies) dirs.set(sizeKey(path.dirname(c.path)), path.dirname(c.path))
  try {
    const work = devWorkRoot(realRoot, env)
    if (fs.existsSync(work)) dirs.set(sizeKey(work), work)
  } catch {
    // No work folder for this checkout.
  }
  return [...dirs.values()]
}

// The kept-reference places in this project's copy folders (copyHomes). Read only.
export function keptBeside(homes: readonly string[]): string[] {
  const out: string[] = []
  for (const dir of homes) {
    let names: fs.Dirent[]
    try {
      names = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const e of names) if (KEPT_RE.test(e.name) && e.isDirectory() && !e.isSymbolicLink()) out.push(path.join(dir, e.name))
  }
  return out
}

export interface AsideSeen {
  aside: string
  orig: string
  what: 'put-back' | 'listed' | 'leftover' | 'busy' | 'unrepaired' | 'kept-references'
  kept?: string // 'kept-references': where its pictures are now
}

const pidAlive = (pid: number): boolean => {
  if (!Number.isFinite(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM'
  }
}

// The folders beside this project's copies (prunable ones too) whose names say a removal set them aside. Read only.
// `homes`: more folders to look in (copyHomes: the checkout's work folder, once no copy is left beside them).
export function asidesBeside(found: CopiesFound, now = Date.now(), homes: readonly string[] = []): { aside: string; orig: string; listed: boolean; busy: boolean }[] {
  const listed = new Set(found.copies.filter((c) => !c.prunable).map((c) => sizeKey(c.path)))
  const dirs = new Map<string, string>()
  for (const dir of [...found.copies.map((c) => path.dirname(c.path)), ...homes]) dirs.set(sizeKey(dir), dir)
  const out: { aside: string; orig: string; listed: boolean; busy: boolean }[] = []
  for (const dir of dirs.values()) {
    let names: fs.Dirent[]
    try {
      names = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const e of names) {
      const m = ASIDE_RE.exec(e.name)
      if (!m || !e.isDirectory() || e.isSymbolicLink()) continue
      const aside = path.join(dir, e.name)
      const at = m[3] ? Number(m[3]) : 0
      const pid = Number(m[2])
      // A name from before the time was added to it (`…-<pid>`) is never a live removal's now: only this run makes
      // names, with the time. Its process number may be some other program's by now (Windows reuses them), so it is
      // old, unless the number is this run's own (the third safety review, 21 Nov 2026, N1).
      const young = !at ? pid === process.pid : now - at < ASIDE_BUSY_MS
      out.push({ aside, orig: path.join(dir, m[1]), listed: listed.has(sizeKey(aside)), busy: young && (pid === process.pid || pidAlive(pid)) })
    }
  }
  return out
}

// Git's own entry folder for a copy, when it is this project's (in its `worktrees` folder) and still there.
async function ownEntry(realRoot: string, folder: string, git: GitRun): Promise<string | null> {
  const admin = adminDir(folder)
  if (!admin || !fs.existsSync(path.join(admin, 'HEAD'))) return null
  const common = (await git(realRoot, ['rev-parse', '--git-common-dir'])).stdout.trim()
  if (!common) return null
  return sizeKey(path.dirname(admin)) === sizeKey(path.join(path.resolve(realRoot, common), 'worktrees')) ? admin : null
}

// Put back, or make visible again, every copy a removal left aside (see above). Never deletes anything.
export async function recoverAsides(realRoot: string, git: GitRun = runGit, log?: (line: string) => void, env: Record<string, string | undefined> = process.env): Promise<AsideSeen[]> {
  const found = await listCopies(realRoot, git)
  const seen: AsideSeen[] = []
  for (const a of asidesBeside(found, Date.now(), copyHomes(found, realRoot, env))) {
    if (a.busy || copyInRecovery(a.orig)) {
      seen.push({ aside: a.aside, orig: a.orig, what: 'busy' })
      continue
    }
    if (a.listed && fs.existsSync(a.orig)) {
      seen.push({ aside: a.aside, orig: a.orig, what: 'listed' })
      continue
    }
    if (!(await ownEntry(realRoot, a.aside, git))) {
      // What a removal left that is nothing but kept reference pictures: moved to its clearly named place (above).
      const kept = referencesOnly(a.aside) ? await keepReferencesAside(a.aside, a.orig) : null
      if (kept) {
        seen.push({ aside: a.aside, orig: a.orig, what: 'kept-references', kept })
        log?.(`disk clean-up: the reference pictures an earlier removal of ${a.orig} kept are now in ${kept} (kept for good)`)
      } else seen.push({ aside: a.aside, orig: a.orig, what: 'leftover' })
      continue
    }
    let back = false
    if (!fs.existsSync(a.orig)) {
      try {
        await fs.promises.rename(a.aside, a.orig)
        back = true
      } catch {
        // Not now (in use, or the name was just taken): made visible where it is, below.
      }
    }
    const at = back ? a.orig : a.aside
    const r = await git(realRoot, ['worktree', 'repair', at])
    const ok = r.code === 0 && (await listCopies(realRoot, git)).copies.some((c) => !c.prunable && sizeKey(c.path) === sizeKey(at))
    seen.push({ aside: a.aside, orig: a.orig, what: !ok ? 'unrepaired' : back ? 'put-back' : 'listed' })
    log?.(back ? `disk clean-up: put the working copy ${a.orig} back where it was (an interrupted clean-up had left it as ${a.aside})` : `disk clean-up: the working copy left aside as ${a.aside} is listed again (its own name is taken); it goes only on your tick`)
  }
  return seen
}

// ---- What a copy holds ----

// Where git keeps a copy's own state (its HEAD, index and a merge in progress): the folder its `.git` file names.
export function adminDir(copy: string): string | null {
  try {
    const text = fs.readFileSync(path.join(copy, '.git'), 'utf8')
    const m = /^gitdir:\s*(.+)$/m.exec(text)
    return m ? path.resolve(copy, m[1].trim()) : null
  } catch {
    return null
  }
}

const MERGING = ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'rebase-merge', 'rebase-apply', 'BISECT_LOG']
const merging = (admin: string | null): boolean => !!admin && MERGING.some((n) => fs.existsSync(path.join(admin, n)))

// The newest thing git did in the copy (a commit, a checkout, an add), from its own state files.
//
// Not the file time of `logs/HEAD`: git's housekeeping (`git gc` runs `reflog expire --all`) rewrites that file in
// EVERY working copy of a project at once, so every copy read "changed in the last day" for good (the audit of
// 20 Nov 2026: 378 of 382 copies of this project at the same minute, all 78 of Evani.Dev's). What counts is the time
// git wrote INSIDE its last entry (`<old> <new> <who> <unix seconds> <zone>\t<what>`), which housekeeping keeps, and
// the file times of the state files only a real command touches (HEAD, the index, a merge or a pick in progress).
// A `logs/HEAD` that can't be read, or whose last entry carries no time, counts by its file time, as before.
const ACTIVITY_FILES = ['HEAD', 'index', 'ORIG_HEAD', 'MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'FETCH_HEAD']
const REFLOG_TAIL = 64 * 1024
export function reflogLastAt(file: string): number | null {
  let fd: number | null = null
  try {
    fd = fs.openSync(file, 'r')
    const size = fs.fstatSync(fd).size
    if (!size) return null
    const len = Math.min(size, REFLOG_TAIL)
    const buf = Buffer.alloc(len)
    fs.readSync(fd, buf, 0, len, size - len)
    const lines = buf.toString('utf8').split('\n').map((l) => l.trim()).filter(Boolean)
    const last = lines[lines.length - 1] ?? ''
    // (The name and e-mail may hold anything but `>`; the time follows the e-mail's closing `>`.)
    const m = />\s+(\d{6,12})\s+[+-]\d{4}(?:\t|$)/.exec(last)
    if (!m) return null
    const at = Number(m[1]) * 1000
    return Number.isFinite(at) && at > 0 ? at : null
  } catch {
    return null
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd)
      } catch {
        // Closed already.
      }
    }
  }
}
export function adminNewest(admin: string | null): number {
  let newest = 0
  if (!admin) return 0
  for (const n of ACTIVITY_FILES) {
    try {
      newest = Math.max(newest, fs.statSync(path.join(admin, n)).mtimeMs)
    } catch {
      // Not there.
    }
  }
  // `logs/HEAD`: the earlier of its file time and the time inside its last entry. Git writes an entry and the file
  // together, so the entry is never later than the file; housekeeping makes the file later than the entry.
  const log = path.join(admin, 'logs', 'HEAD')
  let fileAt: number | null = null
  try {
    fileAt = fs.statSync(log).mtimeMs
  } catch {
    // Not there.
  }
  const inside = reflogLastAt(log)
  const at = inside !== null && fileAt !== null ? Math.min(inside, fileAt) : (inside ?? fileAt)
  if (at !== null) newest = Math.max(newest, at)
  return newest
}

// Results someone asked for, kept in the copy (never thrown away with it): generated pictures, a custom tab's own
// files, reference pictures (SAFE-49: a block's own, the old tab's, the style picture copies), a folder marked to keep.
const KEPT_PLACES = [['generated-images'], ['.evani', 'tabs'], ['.evani', 'commons'], ['.evani', 'refs'], ['.evani', 'tmp', 'style-refs']]
function holdsKept(copy: string): boolean {
  const filled = (dir: string): boolean => {
    try {
      return fs.readdirSync(dir).some((n) => n !== '.gitignore' && n !== '.gitkeep')
    } catch {
      return false
    }
  }
  if (KEPT_PLACES.some((parts) => filled(path.join(copy, ...parts)))) return true
  try {
    return fs.readdirSync(copy).some((n) => n.toLowerCase().startsWith('.evani-keep-'))
  } catch {
    return false
  }
}

// Does the copy hold a git submodule that was brought in? Its own repository then lives in the copy's state folder
// (`<admin>/modules/<name>`; an older layout keeps a `.git` folder in the submodule itself), and goes with the copy:
// a commit made in the submodule there and pushed nowhere is in no other place, while `git status` in the copy is
// clean once the pointer to it is committed. Git itself refuses `git worktree remove` for such a copy. Found by the
// final look (12 Nov 2026, F4): such a copy went by itself once merged and idle. It waits for the owner's tick.
export function holdsSubmodules(copy: string): boolean {
  const filled = (dir: string): boolean => {
    try {
      return fs.readdirSync(dir).length > 0
    } catch {
      return false
    }
  }
  const admin = adminDir(copy)
  if (admin && filled(path.join(admin, 'modules'))) return true
  let text = ''
  try {
    text = fs.readFileSync(path.join(copy, '.gitmodules'), 'utf8')
  } catch {
    return false // no submodules are named
  }
  for (const m of text.matchAll(/^\s*path\s*=\s*(.+?)\s*$/gm)) {
    const at = path.resolve(copy, m[1])
    if ((at + path.sep).startsWith(path.resolve(copy) + path.sep) && fs.existsSync(path.join(at, '.git'))) return true
  }
  return false
}

// What `git status --porcelain=v2 -z` says is not committed: changed files, and new files that are not links
// (the junction to the project's packages that Evani.App puts in a copy is not work).
export function uncommitted(copy: string, statusOut: string): string[] {
  const out: string[] = []
  const tokens = statusOut.split('\0')
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i]
    if (!t) continue
    if (t.startsWith('? ')) {
      const rel = t.slice(2)
      try {
        if (fs.lstatSync(path.join(copy, rel.replace(/\/$/, ''))).isSymbolicLink()) continue
      } catch {
        // Gone meanwhile: nothing to lose.
        continue
      }
      // Evani.App's own notes folder, holding nothing but its own entries (copyKeepCore.ts evaniOwnOnly): not work.
      // Its notes and pictures are kept in the main folder before the copy goes (rescueNotes below).
      if (/^\.evani\/?$/i.test(rel) && evaniOwnOnly(copy)) continue
      out.push(rel)
    } else if (t.startsWith('1 ') || t.startsWith('u ')) out.push(t.split(' ').slice(t.startsWith('1 ') ? 8 : 10).join(' '))
    else if (t.startsWith('2 ')) {
      out.push(t.split(' ').slice(9).join(' '))
      i++ // the name it was renamed from
    }
  }
  return out
}

export interface CopyState {
  clean: boolean | null // nothing uncommitted (null: git couldn't say)
  merging: boolean
  changed: string[]
  // Files git ignores in it that can't be made again (copyKeepCore.ts ignoredResults): they would go with the copy.
  // Only looked for in a copy that is clean (the others stay anyway).
  results: string[]
  // Tracked files git was told not to watch ("assume unchanged", "skip worktree") that are there on disk: `git
  // status` never shows a change in them, so such a copy is not known to be clean (copyKeepCore.ts unwatchedFrom;
  // the final look, F3). Only looked for when git's status shows nothing.
  unwatched: string[]
}

export async function copyState(copy: string, git: GitRun = runGit): Promise<CopyState> {
  const admin = adminDir(copy)
  const r = await git(copy, ['status', '--porcelain=v2', '-z', '--untracked-files=normal'], 60_000)
  if (r.code !== 0) return { clean: null, merging: merging(admin), changed: [], results: [], unwatched: [] }
  const changed = uncommitted(copy, r.stdout)
  const state: CopyState = { clean: changed.length === 0, merging: merging(admin), changed, results: [], unwatched: [] }
  if (!state.clean || state.merging) return state
  const un = await git(copy, [...UNWATCHED_ARGS], 60_000)
  if (un.code !== 0) return { ...state, clean: null } // what git watches in it couldn't be listed: it stays
  state.unwatched = unwatchedFrom(copy, un.stdout)
  if (state.unwatched.length) return state
  const ig = await git(copy, [...IGNORED_ARGS], 60_000)
  if (ig.code !== 0) return { ...state, clean: null } // what it holds couldn't be listed: it stays
  state.results = ignoredResults(copy, ignoredFrom(ig.stdout))
  return state
}

// Is every commit of `head` already in `main`?
export async function mergedInto(realRoot: string, head: string, main: string, git: GitRun = runGit): Promise<boolean> {
  if (!head || !main) return false
  if (head === main) return true
  return (await git(realRoot, ['merge-base', '--is-ancestor', head, main])).code === 0
}

// The branches work was put aside from with `git stash` ("WIP on <branch>: …", "On <branch>: …"). A stash is kept by
// the project itself, not in a copy's folder, so removing a copy never loses one; but the work in it belongs to the
// copy on that branch, so that copy is kept until the stash is applied or dropped (the owner's rule of 13 Nov 2026:
// never by itself a copy with stashed work). A list that can't be read counts as none: nothing is lost either way.
export async function stashedBranches(realRoot: string, git: GitRun = runGit): Promise<Set<string>> {
  const out = new Set<string>()
  const r = await git(realRoot, ['stash', 'list', '--format=%gs'])
  if (r.code !== 0) return out
  for (const line of r.stdout.split(/\r?\n/)) {
    const m = /^(?:WIP on|On) ([^:]+):/.exec(line.trim())
    if (m && m[1].trim() !== '(no branch)') out.add(m[1].trim())
  }
  return out
}

// A real folder (never a link, never reached through one) with nothing at all in it: when it last changed. Null:
// anything else (it is gone, it is a file or a link, it holds something, or it can't be read).
export async function emptyFolderAt(abs: string): Promise<number | null> {
  try {
    const st = await fs.promises.lstat(abs)
    if (st.isSymbolicLink() || !st.isDirectory()) return null
    if (sizeKey(await fs.promises.realpath(abs)) !== sizeKey(abs)) return null
    if ((await fs.promises.readdir(abs)).length) return null
    return st.mtimeMs
  } catch {
    return null
  }
}

// ---- Deciding ----

export interface CopiesDeps {
  git?: GitRun
  now: number
  running: string[] | null // what running programs name (null: couldn't be read, so nothing is offered)
  sizes?: Map<string, DirSize> | null // from the check's walk; none: a light look (sizes are 0)
  made?: Map<string, MadeEntry> | null // the project's record of what was made
  env?: Record<string, string | undefined>
  allowed?: readonly string[] | null
  jobState?: (job: string, topic?: boolean) => JobSeen
  jobUses?: (abs: string) => boolean // a job that is unfinished or on hold works in this folder (its copy, or files it wrote there)
  jobAround?: (at: number, abs: string, until?: number) => JobAround // was such a job working at that moment (or from then to `until`)?
  ownCopies?: string | null // Evani.App's own task copies (`<work>/copies`): never offered here
  budgetMs?: number // how long the look may spend asking git what each copy holds (the rest: "check again")
  // Where what each look found is kept between checks (the app: a file in its data folder, copyLooksStore below, so
  // a restart doesn't forget it). None: kept while this process runs.
  looks?: CopyLooks
}

export const COPY_WHY = {
  unmerged: 'Holds work that is not in the main version yet',
  changed: 'Has changes that are not committed',
  merging: 'A merge is in progress in it',
  locked: 'Locked in git',
  job: 'A job that is not finished, or is on hold, works in it',
  jobOpen: 'The job that made it is not finished',
  jobHeld: 'The job that made it is paused, on hold or was stopped: it stays until you archive or resolve its thread',
  notes: 'Holds a job’s notes or pictures in its own .evani folder, which would go with it: tick it yourself to remove it',
  goneNotes: 'All its work is in the main version and nothing in it is unsaved; its job’s notes, pictures and results are kept in the main folder first; its branch stays',
  submodules: 'Holds a git submodule, whose own history is kept with this copy and may be in no other place: tick it yourself to remove it',
  stashed: 'Work was put aside (stashed) from its branch: it stays until that stash is applied or dropped',
  recent: 'Changed in the last day, so still in use',
  kept: 'Holds pictures or files you asked for',
  own: 'One of Evani.App’s own task copies: it clears those itself',
  unchecked: 'Not looked at this time (many copies): check again',
  unread: 'Git couldn’t read it, so it stays',
  gone: 'All its work is in the main version and nothing in it is unsaved; its branch stays',
  orphan: 'An empty folder left by a working copy that is gone: only the empty folder goes',
  orphanFull: 'It is not empty any more, so it stays',
  orphanBack: 'It is a working copy again, so it stays'
} as const
// A copy holding files git ignores that nothing can make again (an export, a package, a setting): it waits for a tick.
// A copy holding a tracked file git was told not to watch: a change in it is never shown, so it stays (F3).
export const COPY_UNWATCHED_WHY = `Holds ${UNWATCHED_WHAT}`
export const copyUnwatchedWhy = (rels: readonly string[]): string => `${COPY_UNWATCHED_WHY} (${namesOf(rels)}), so a change in them can’t be seen: it stays`
export const COPY_IGNORED_WHY = 'Holds files git ignores that can’t be made again'
export const copyIgnoredWhy = (rels: readonly string[]): string => `${COPY_IGNORED_WHY} (${namesOf(rels)}), which would go with it: tick it yourself to remove it`

// What the last look found in a copy, kept while Evani.App runs, so a project with hundreds of copies is not asked
// about every one each time: a copy on the same commit with no newer change holds what it held. Only what a check
// SHOWS comes from here; a removal always asks git again.
export interface CopyLook {
  key: string // the copy's commit and its newest change when it was looked at
  state: CopyState
  // Its commits on no branch, as the last look found them (copyStrandedCore.ts strandedMany), with their own key.
  stranded?: StrandedLook
  // The branches (and tags, rescue refs) holding its commit, as the retention policy last asked (diskPolicyCore.ts), keyed
  // by its commit and the project's refs as they stood (refsMark): any branch made, moved or removed asks again.
  branches?: { key: string; list: string[] }
}

// Each working copy's item and the key of its look (its commit and its newest change), so the retention policy can use the
// same remembered look instead of asking git the same questions again (8 Dec 2026: on the owner's PC the policy asked
// git about ~150 copies afresh at every check, 302 s of a 954 s check). Never kept: these items live for one check.
export const copyLookKey = new WeakMap<DiskItem, { key: string; head: string }>()
export interface CopyLooks {
  get(copy: string): CopyLook | undefined
  set(copy: string, look: CopyLook): void
  delete(copy: string): void
}
const LOOK_MAX = 5_000
const lastLook = new Map<string, CopyLook>()
const memoryLooks: CopyLooks = {
  get: (k) => lastLook.get(k),
  set(k, v) {
    if (lastLook.size >= LOOK_MAX) lastLook.clear()
    lastLook.set(k, v)
  },
  delete: (k) => void lastLook.delete(k)
}

// The same, kept in a file (Evani.App's data folder: `disk-copy-looks.json`). Why: a project with well over a
// hundred copies can't be asked about every one inside a check's time (each needs git's own look at every file), and
// what was learnt was lost at each restart, so most copies read "not looked at this time" for good (measured 13 Nov
// 2026: 182 copies, a look of 30 minutes did not get through them). Kept, each copy is asked once and again only
// when it changes. One that can't be read begins again; one that can't be saved is still used while Evani.App runs.
export function copyLooksStore(file: string, log?: (line: string) => void): CopyLooks & { flush(): void } {
  let all: Map<string, CopyLook> | null = null
  let timer: ReturnType<typeof setTimeout> | null = null
  const load = (): Map<string, CopyLook> => {
    if (all) return all
    all = new Map()
    try {
      const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as { looks?: Record<string, unknown> }
      for (const [k, v] of Object.entries(raw?.looks ?? {})) {
        const l = v as Partial<CopyLook> | null
        const st = l?.state as Partial<CopyState> | undefined
        const list = (x: unknown): x is string[] => Array.isArray(x) && x.every((y) => typeof y === 'string')
        // (Only a whole look is believed: anything else is asked again.)
        if (!l || typeof l.key !== 'string' || !st || typeof st.clean !== 'boolean' || typeof st.merging !== 'boolean' || !list(st.changed) || !list(st.results) || !list(st.unwatched)) continue
        const sw = l.stranded as Partial<StrandedLook> | undefined
        const stranded = sw && typeof sw.key === 'string' && typeof sw.commits === 'number' && list(sw.tips) && list(sw.covered) ? { stranded: { key: sw.key, commits: sw.commits, tips: sw.tips, covered: sw.covered } } : {}
        const bw = l.branches as Partial<{ key: string; list: string[] }> | undefined
        const branches = bw && typeof bw.key === 'string' && list(bw.list) ? { branches: { key: bw.key, list: bw.list } } : {}
        all.set(k, { key: l.key, state: { clean: st.clean, merging: st.merging, changed: st.changed, results: st.results, unwatched: st.unwatched }, ...stranded, ...branches })
      }
    } catch {
      // None yet, or not readable.
    }
    return all
  }
  const flush = (): void => {
    if (timer) clearTimeout(timer)
    timer = null
    if (!all) return
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true })
      const tmp = `${file}.tmp`
      fs.writeFileSync(tmp, JSON.stringify({ looks: Object.fromEntries(all) }))
      fs.renameSync(tmp, file)
    } catch (e) {
      log?.(`disk clean-up: couldn't save what it found in the working copies (${(e as Error).message})`)
    }
  }
  const later = (): void => {
    if (timer) return
    timer = setTimeout(flush, 2_000)
    timer.unref?.()
  }
  return {
    get: (k) => load().get(k),
    set(k, v) {
      const m = load()
      if (m.size >= LOOK_MAX) m.clear()
      m.set(k, v)
      later()
    },
    delete(k) {
      if (load().delete(k)) later()
    },
    flush
  }
}

async function eachLimited<T>(items: readonly T[], limit: number, job: (item: T) => Promise<void>): Promise<void> {
  let next = 0
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) await job(items[next++])
    })
  )
}

// The project's working copies as clean-up items (deletes nothing). `nested`: other listed items (a copy's build
// cache), so a copy's size never counts them twice.
export async function decideCopies(projectId: string, realRoot: string, found: CopiesFound, d: CopiesDeps, nested: readonly DiskItem[] = []): Promise<DiskItem[]> {
  void projectId
  const git = d.git ?? runGit
  const rootKey = sizeKey(realRoot)
  const sep = process.platform === 'win32' ? '\\' : '/'
  const under = (parentKey: string, key: string): boolean => key.startsWith(parentKey.endsWith(sep) ? parentKey : parentKey + sep)
  const mainHead = found.main?.head ?? ''
  const items: DiskItem[] = []
  const facts = new Map<DiskItem, CopyFacts>()
  const looks = d.looks ?? memoryLooks
  const stashed = found.copies.length ? await stashedBranches(realRoot, git) : new Set<string>()
  // Whether each copy's commit is in the main version: asked for them all together (copyStrandedCore.ts mergedMany, the
  // same answer as mergedInto one by one, which took ~0.5 s a copy here: 300 s for 594 copies, 27 Nov 2026).
  const merged = await mergedMany(realRoot, found.copies.filter((c) => !c.prunable).map((c) => c.head), mainHead, git)
  const toAsk: { it: DiskItem; copy: CopyInfo; key: string }[] = []
  for (const copy of found.copies) {
    if (copy.prunable) {
      // Git still lists it, but its own files are gone. Listed only when what is left is a real, completely empty
      // folder (an orphan: what a crashed, stopped or abandoned job's copy leaves behind); it then goes with `rmdir`
      // alone, which fails on anything that is not empty. Anything else git calls prunable is not looked at.
      const at = await emptyFolderAt(copy.path)
      if (at === null) continue
      const key = sizeKey(copy.path)
      const inside = under(rootKey, key)
      const rel = inside ? path.relative(realRoot, copy.path).replace(/\\/g, '/') : ''
      const it: DiskItem = { id: inside ? rel : copy.path, path: copy.path, cls: 'copy', source: 'copy', kind: 'dir', bytes: 0, files: 0, newest: at, expired: false, deletable: false, why: '', ...(inside ? {} : { outside: true, place: path.dirname(copy.path) }) }
      items.push(it)
      const prot = inside ? protectedReason(rel) : null
      if (prot) {
        it.why = prot
        facts.set(it, { protected: true })
      } else if (d.ownCopies && (key === sizeKey(d.ownCopies) || under(sizeKey(d.ownCopies), key))) {
        it.why = COPY_WHY.own
        facts.set(it, { own: true })
      } else if (d.jobUses?.(copy.path)) {
        it.why = COPY_WHY.job
        facts.set(it, { busy: true })
      } else {
        it.expired = true
        it.deletable = true
        it.why = COPY_WHY.orphan
        facts.set(it, { orphan: true })
      }
      continue
    }
    let st: fs.Stats
    try {
      st = await fs.promises.lstat(copy.path)
    } catch {
      continue // its folder is gone
    }
    const key = sizeKey(copy.path)
    const inside = under(rootKey, key)
    const rel = inside ? path.relative(realRoot, copy.path).replace(/\\/g, '/') : ''
    const dir = d.sizes?.get(key)
    const newest = Math.max(dir?.newest ?? 0, adminNewest(adminDir(copy.path)), dir ? 0 : await shallowNewest(copy.path))
    const it: DiskItem = {
      id: inside ? rel : copy.path,
      path: copy.path,
      cls: 'copy',
      source: 'copy',
      kind: 'dir',
      bytes: dir?.alloc ?? 0,
      files: dir?.files ?? 0,
      newest,
      expired: false,
      deletable: false,
      why: '',
      ...(inside ? {} : { outside: true, place: path.dirname(copy.path) }),
      ...(dir?.partial ? { partial: true } : {})
    }
    items.push(it)
    copyLookKey.set(it, { key: `${copy.head}|${Math.round(newest)}`, head: copy.head })
    // (Each reason with the facts the look saw for it: the copy's one status, shared/copyStatus.ts.)
    const stays = (why: string, f: CopyFacts) => {
      it.why = why
      facts.set(it, f)
    }
    const prot = inside ? protectedReason(rel) : null
    if (prot) stays(prot, { protected: true })
    else if (st.isSymbolicLink()) stays('A shortcut to another place (never followed)', { protected: true })
    else if (d.ownCopies && (key === sizeKey(d.ownCopies) || under(sizeKey(d.ownCopies), key))) stays(COPY_WHY.own, { own: true })
    else if (copy.locked) stays(COPY_WHY.locked, { locked: true })
    else if (!merged.get(copy.head)) stays(COPY_WHY.unmerged, { unmerged: true })
    else if (copy.branch && stashed.has(copy.branch)) stays(COPY_WHY.stashed, { stashed: true, merged: true })
    else if (!d.running) stays('Couldn’t check which programs are running', { merged: true })
    else if (heldBy(copy.path, d.running)) stays(IN_USE_WHY, { busy: true, merged: true })
    else if (d.jobUses?.(copy.path)) stays(COPY_WHY.job, { busy: true, merged: true })
    else if (d.now - newest < COPY_IDLE_SETTLED_MS) stays(COPY_WHY.recent, { recent: true, merged: true })
    else if (holdsKept(copy.path)) stays(COPY_WHY.kept, { results: true, merged: true })
    else toAsk.push({ it, copy, key: copyLookKey.get(it)!.key })
  }
  const homes = copyHomes(found, realRoot, d.env ?? process.env)
  // A copy an interrupted clean-up left aside that git no longer lists (recoverAsides could not make it visible again):
  // shown, read only, so it is never out of sight; nothing removes it.
  for (const a of asidesBeside(found, Date.now(), homes)) {
    if (a.listed || a.busy) continue
    const key = sizeKey(a.aside)
    const inside = under(rootKey, key)
    const rel = inside ? path.relative(realRoot, a.aside).replace(/\\/g, '/') : ''
    const dir = d.sizes?.get(key)
    const it: DiskItem = { id: inside ? rel : a.aside, path: a.aside, cls: 'copy', source: 'copy', kind: 'dir', bytes: dir?.alloc ?? 0, files: dir?.files ?? 0, newest: dir?.newest ?? 0, expired: false, deletable: false, why: LEFTOVER_WHY, ...(inside ? {} : { outside: true, place: path.dirname(a.aside) }) }
    items.push(it)
    facts.set(it, { protected: true })
  }
  // The reference pictures kept from removed copies (keepReferencesAside): listed, Keep for good, never removed by
  // itself; one whose every picture is now proven a spare copy (diskRefSpareCore.ts: the same bytes as the blob saved
  // at that path in the main version, and as the main folder's own file) is Safe to delete (removeCopies asks again).
  for (const kept of keptBeside(homes)) {
    const key = sizeKey(kept)
    const inside = under(rootKey, key)
    const rel = inside ? path.relative(realRoot, kept).replace(/\\/g, '/') : ''
    const dir = d.sizes?.get(key)
    const files = referencesOnly(kept)
    const look = files && mainHead && !inside ? await spareInLeftover(kept, files, realRoot, mainHead, git) : null
    const spare = !!files && !!look && !look.kept.size && look.spare.size === files.length
    const bytes = dir?.alloc ?? (files ?? []).reduce((n, f) => n + (fs.statSync(f, { throwIfNoEntry: false })?.size ?? 0), 0)
    const it: DiskItem = { id: inside ? rel : kept, path: kept, cls: 'copy', source: 'copy', kind: 'dir', bytes, files: dir?.files ?? files?.length ?? 0, newest: dir?.newest ?? 0, expired: spare, deletable: spare, why: spare ? SPARE_KEPT_WHY : REFERENCES_KEPT_WHY, ...(inside ? {} : { outside: true, place: path.dirname(kept) }) }
    items.push(it)
    facts.set(it, {})
  }
  // What each remaining copy holds, from git (the longest idle first; a few at a time; within the time allowed).
  toAsk.sort((a, b) => a.it.newest - b.it.newest)
  const deadline = Date.now() + (d.budgetMs ?? STATUS_BUDGET_MS)
  // The copies that can go so far, to be asked about commits on no branch once every copy's status is in (all together:
  // copyStrandedCore.ts strandedMany).
  const strandedAsks: { it: DiskItem; copy: CopyInfo; f: CopyFacts }[] = []
  await eachLimited(toAsk, STATUS_AT_ONCE, async ({ it, copy, key }) => {
    const k = sizeKey(copy.path)
    const kept = looks.get(k)
    let state = kept?.key === key ? kept.state : null
    if (!state) {
      if (Date.now() > deadline) {
        it.why = COPY_WHY.unchecked
        facts.set(it, { notLooked: true, merged: true })
        return
      }
      state = await copyState(copy.path, git)
      if (state.clean !== null) looks.set(k, { key, state, ...(kept?.stranded ? { stranded: kept.stranded } : {}), ...(kept?.branches ? { branches: kept.branches } : {}) })
    }
    const f: CopyFacts = { merged: true }
    facts.set(it, f)
    if (state.clean === null) {
      it.why = COPY_WHY.unread
      f.unread = true
    } else if (state.merging) {
      it.why = COPY_WHY.merging
      f.merging = true
    } else if (!state.clean) {
      it.why = COPY_WHY.changed
      f.dirty = true
    } else if (state.unwatched.length) {
      it.why = copyUnwatchedWhy(state.unwatched)
      f.unwatched = true
    } else {
      f.clean = true
      it.expired = true
      it.deletable = true
      it.why = COPY_WHY.gone
      // What its temp files hold that would go with it (diskCopyRescueCore.ts scratchHold); its notes and pictures
      // are kept in the main folder first, so they no longer keep it (rescueNotes at removal).
      const subs = holdsSubmodules(copy.path)
      const scratch = subs ? null : await scratchHold(copy.path, d.now, [realRoot])
      if (subs) {
        it.tickOnly = true
        it.why = COPY_WHY.submodules
        f.results = true
      } else if (scratch?.kind === 'linked') {
        it.deletable = false
        it.why = scratch.why
        f.results = true
      } else if (scratch?.kind === 'fresh') {
        it.deletable = false
        it.why = scratch.why
        f.fresh = true
      } else if (scratch) {
        it.tickOnly = true
        it.why = `${scratch.why}: tick it yourself to remove it`
        f.results = true
      } else if (state.results.length) {
        it.tickOnly = true
        it.why = copyIgnoredWhy(state.results)
        f.results = true
      } else if (holdsNotes(copy.path) && (await hasRescueLater(copy.path))) {
        it.why = COPY_WHY.goneNotes
        f.rescue = true
      }
      if (it.deletable) strandedAsks.push({ it, copy, f })
    }
  })
  // Commits on no branch (copyStrandedCore.ts, the safety review's M3): git can't say, it stays; found, they are
  // saved in the main version first at removal, and the copy never reads "all its work is in the main version".
  // (Every copy's answer is strandedWork's; strandedMany only asks fewer questions. A removal asks again in full.)
  if (strandedAsks.length) {
    const cache: StrandedCache = {
      get: (copy) => looks.get(sizeKey(copy))?.stranded,
      set(copy, s) {
        const k = sizeKey(copy)
        const l = looks.get(k)
        if (l) looks.set(k, { ...l, stranded: s })
      }
    }
    const lostBy = await strandedMany(realRoot, strandedAsks.map(({ copy }) => ({ copy: copy.path, admin: adminDir(copy.path), head: copy.head, base: copy.branch ? `refs/heads/${copy.branch}` : mainHead })), git, cache)
    for (const { it, copy, f } of strandedAsks) {
      const lost = lostBy.get(copy.path) ?? null
      if (!lost) {
        it.deletable = false
        delete it.tickOnly
        it.why = STRANDED_UNREAD_WHY
        delete f.clean
        f.unread = true
      } else if ((lost.tips.length || lost.covered.length) && (it.why === COPY_WHY.gone || it.why === COPY_WHY.goneNotes)) {
        it.why = strandedWhy(lost, it.why === COPY_WHY.goneNotes)
      }
    }
  }
  // A copy that can go takes what is listed inside it along (its full size); one that stays leaves those their own lines.
  for (const it of items) {
    const key = sizeKey(it.path)
    const inner = nested.filter((n) => under(key, sizeKey(n.path)))
    if (!(it.expired && it.deletable)) it.bytes = Math.max(0, it.bytes - inner.reduce((n, x) => n + x.bytes, 0))
  }
  await sortItemsYielding(items, { realRoot, made: d.made ?? null, now: d.now, allowed: d.allowed ?? null, jobState: d.jobState, jobUses: d.jobUses, jobAround: d.jobAround, env: d.env })
  // Six hours idle is enough only when every job on it is finished; else it keeps the full day.
  for (const it of items) {
    const f = facts.get(it) ?? {}
    if (f.orphan) continue
    const idle = copyIdleMs(jobsStateOf(it, d.jobState))
    it.idleMs = idle
    if (reclaimable(it) && d.now - it.newest < idle) {
      it.expired = false
      it.deletable = false
      delete it.tickOnly
      it.why = COPY_WHY.recent
      facts.set(it, { merged: f.merged, recent: true })
    }
  }
  // A copy listed again after an interrupted clean-up left it aside (recoverAsides): it says so, and it can go only on
  // the owner's own tick (removeCopies refuses it by itself).
  for (const it of items) {
    if (!isAside(it.path) || it.why === LEFTOVER_WHY) continue
    if (reclaimable(it)) it.tickOnly = true
    it.why = it.why ? `${ASIDE_WHY}. ${it.why}` : ASIDE_WHY
  }
  // Each copy's one status (what the look saw, and what its jobs say), then its firm verdict.
  for (const it of items) {
    const f = facts.get(it) ?? {}
    it.status = copyStatus({ ...f, jobOpen: it.why === JOB_WHY, jobHeld: it.why === JOB_HELD_WHY, busy: f.busy || it.why === JOB_USES_WHY })
  }
  firmUp(items, { now: d.now })
  pressGate(items, { jobState: d.jobState, jobUses: d.jobUses, jobAround: d.jobAround, now: d.now }, { now: d.now }) // (one rulebook with the press)
  return items
}

// The listed items a working copy that can go takes along (so they are not offered twice).
export function swallowedBy(copies: readonly DiskItem[], others: readonly DiskItem[]): Set<DiskItem> {
  const sep = process.platform === 'win32' ? '\\' : '/'
  const gone = copies.filter(reclaimable).map((c) => sizeKey(c.path))
  const out = new Set<DiskItem>()
  for (const o of others) {
    const k = sizeKey(o.path)
    if (gone.some((g) => k.startsWith(g + sep))) out.add(o)
  }
  return out
}

// ---- Removing (only copies a confirmed preview listed as able to go) ----

export interface RemoveCopiesDeps {
  currentCopy?: () => Promise<boolean> // automatic inventory checks current job, Keep and root again after Git
  // Progress and a stop between items (diskRemoveHooks.ts); never skips a check.
  hooks?: RemoveHooks
  git?: GitRun
  now?: () => number
  running?: () => Promise<string[] | null>
  allowed?: readonly string[] | null
  jobState?: (job: string, topic?: boolean) => JobSeen
  jobUses?: (abs: string) => boolean
  ownCopies?: string | null
  env?: Record<string, string | undefined>
  log?: (line: string) => void
  looks?: CopyLooks // where each look's finding is kept (a copy that goes is taken off it)
  // Removing without the owner's own tick (the timer, or his press on "Check and remove what can go"): a copy that
  // needs a tick is left, and one that gained notes or pictures since the check is left too.
  byItself?: boolean
  // The list of what was removed (diskRemovedCore.ts): each copy is written down right before it goes, and one that
  // can't be written down stays, unless the owner ticked it himself.
  notes?: RemovalNotes
  // The sweep (diskCleanCore.ts sweepHolds): a copy whose hold has run out, which the look gave the firm verdict
  // Safe to delete, goes without a tick: its job can no longer be found and it has not changed for HOLD_DAYS, or the
  // notes it holds are past their own days. One holding a submodule or files that can't be made again never does.
  waited?: boolean
  // The owner's press of "Check and remove what can go" (7 Dec 2026: everything Safe to delete goes, as if he had
  // ticked each): with `byItself`, a copy the check made Safe to delete does not wait for a tick, and one the retention
  // policy found saved on a branch gets the same fresh look (branchSavedRefusal) as on his tick, instead of staying as
  // not in the main version. Every other look of a removal by itself still runs (its jobs, submodules, temp files,
  // files git ignores that can't be made again).
  press?: boolean
}

export async function removeCopies(scan: DiskScan, ids: readonly string[], d: RemoveCopiesDeps = {}): Promise<DeleteResult> {
  const result: DeleteResult = watched({ deleted: [], skipped: [], freed: 0 }, d.hooks)
  const git = d.git ?? runGit
  const skipAll = (why: string): DeleteResult => {
    for (const id of ids) result.skipped.push({ id, why })
    return result
  }
  const running = await (d.running ?? (async () => null))().catch(() => null)
  if (!running) return skipAll('Couldn’t check which programs are running, so nothing was deleted')
  let realRoot: string
  try {
    realRoot = await fs.promises.realpath(scan.root)
  } catch {
    return skipAll('The project folder can’t be found')
  }
  // Git's list now, not the check's: only a folder git still lists as this project's working copy is ever removed.
  const found = await listCopies(realRoot, git)
  if (!found.main?.head) return skipAll('Git couldn’t be read, so nothing was deleted')
  const allowed = d.allowed ?? [realRoot, ...found.copies.map((c) => c.path)]
  const now = (d.now ?? Date.now)()
  const stashed = await stashedBranches(realRoot, git)
  for (const id of ids) {
    if (stopped(d.hooks)) break
    started(d.hooks, id)
    const it = scan.items.find((i) => i.id === id && i.cls === 'copy')
    if (it && d.byItself && isAside(it.path)) {
      result.skipped.push({ id, why: ASIDE_WHY })
      continue
    }
    if (!it || !reclaimable(it)) {
      result.skipped.push({ id, why: 'Not a working copy this check offered' })
      continue
    }
    if (it.status?.includes('orphan')) {
      // An empty leftover folder: asked again now, then `rmdir` alone (it fails on anything that is not empty, so a
      // file that arrived since the look keeps the folder). Git's entry for it goes the careful way (dropEntry).
      const copy = found.copies.find((c) => sizeKey(c.path) === sizeKey(it.path))
      const stay = await (async (): Promise<string | null> => {
        if (!copy) return 'Git no longer lists it as a working copy of this project'
        if (!copy.prunable) return COPY_WHY.orphanBack
        if (sizeKey(it.path) === sizeKey(realRoot)) return 'The project folder itself'
        if (containRefusal(it.path, allowed, {}, { self: true })) return OUTSIDE_WHY
        if (sizeKey(it.path).startsWith(sizeKey(realRoot) + path.sep)) {
          const prot = protectedReason(path.relative(realRoot, it.path).replace(/\\/g, '/'))
          if (prot) return prot
        }
        if (d.ownCopies && (sizeKey(it.path) === sizeKey(d.ownCopies) || sizeKey(it.path).startsWith(sizeKey(d.ownCopies) + path.sep))) return COPY_WHY.own
        if ((await emptyFolderAt(it.path)) === null) return fs.existsSync(it.path) ? COPY_WHY.orphanFull : 'Already gone'
        if (heldBy(it.path, running)) return IN_USE_WHY
        if (d.jobUses?.(it.path)) return COPY_WHY.job
        const job = jobsState(it.jobs ?? (it.job ? [it.job] : []), d.jobState, it.jobsMore)
        if (job === 'open') return COPY_WHY.jobOpen
        if (job === 'held') return COPY_WHY.jobHeld
        return null
      })()
      if (stay) {
        result.skipped.push({ id, why: stay })
        continue
      }
      if (d.notes && !d.notes.before(id, it.path, 0)) {
        result.skipped.push({ id, why: NOT_NOTED_WHY })
        continue
      }
      if (!copyPlanSafe(it.path, takeHoldPlan(it.path)) || !safeToPrune(it.path)) {
        d.notes?.failed(id, false, HOLD_REFUSED)
        result.skipped.push({ id, why: HOLD_REFUSED })
        continue
      }
      try {
        await fs.promises.rmdir(it.path)
      } catch (e) {
        const code = (e as NodeJS.ErrnoException).code ?? 'error'
        d.notes?.failed(id, false, `${COPY_WHY.orphanFull} (${code})`)
        result.skipped.push({ id, why: `${COPY_WHY.orphanFull} (${code})` })
        continue
      }
      await dropEntry(realRoot, null, it.path, git)
      result.deleted.push({ id, bytes: 0 })
      lastLook.delete(sizeKey(it.path))
      d.looks?.delete(sizeKey(it.path))
      forgetMade(realRoot, [it.path], { env: d.env ?? process.env })
      d.log?.(`disk clean-up: removed the empty folder ${it.path} that a working copy left behind`)
      continue
    }
    if (isKeptPlace(it.path)) {
      // Reference pictures kept from a removed copy: they go only if, asked again now, every one is a spare copy.
      const r1 = await removeKeptSpares(it, realRoot, found, running, git, d)
      if ('why' in r1) {
        result.skipped.push({ id, why: r1.why })
        continue
      }
      result.deleted.push({ id, bytes: it.bytes })
      result.freed += it.bytes
      continue
    }
    // (When the checks below began: anything in its `.evani` that changed or arrived after this keeps it. S4.)
    const checkedFrom = Date.now()
    const copy = found.copies.find((c) => sizeKey(c.path) === sizeKey(it.path))
    const base = copy?.branch ? `refs/heads/${copy.branch}` : found.main!.head
    let lost: Stranded | null = null
    const why = await (async (): Promise<string | null> => {
      if (!copy || copy.prunable) return 'Git no longer lists it as a working copy of this project'
      if (sizeKey(it.path) === sizeKey(realRoot)) return 'The project folder itself'
      // (A working copy is itself one of the folders that may be cleaned: git lists it for the project.)
      if (containRefusal(it.path, allowed, {}, { self: true })) return OUTSIDE_WHY
      const rootKey = sizeKey(realRoot)
      if (sizeKey(it.path).startsWith(rootKey + path.sep)) {
        const prot = protectedReason(path.relative(realRoot, it.path).replace(/\\/g, '/'))
        if (prot) return prot
      }
      const sep = process.platform === 'win32' ? '\\' : '/'
      if (d.ownCopies && (sizeKey(it.path) === sizeKey(d.ownCopies) || sizeKey(it.path).startsWith(sizeKey(d.ownCopies) + sep))) return COPY_WHY.own
      let st: fs.Stats
      try {
        st = await fs.promises.lstat(it.path)
      } catch {
        return 'Already gone'
      }
      if (st.isSymbolicLink()) return 'A shortcut to another place (never followed)'
      try {
        if (sizeKey(await fs.promises.realpath(it.path)) !== sizeKey(it.path)) return 'Reached through a shortcut to another place'
      } catch {
        return 'Can’t be read'
      }
      if (copy.locked) return COPY_WHY.locked
      // One an interrupted clean-up left aside goes only on the owner's own tick (recoverAsides).
      if (d.byItself && isAside(it.path)) return ASIDE_WHY
      if (!(await mergedInto(realRoot, copy.head, found.main!.head, git))) {
        // Not in the main version: only the owner (his tick or his press) may remove a copy the retention policy found saved on a branch (SAFE-47), after a fresh look.
        const refusal = (d.byItself && !d.press) || it.policy?.tier !== 'branch-saved' ? COPY_WHY.unmerged : await branchSavedRefusal(it, copy, realRoot, git)
        if (refusal) return refusal
      }
      if (copy.branch && stashed.has(copy.branch)) return COPY_WHY.stashed
      if (heldBy(it.path, running)) return IN_USE_WHY
      if (d.jobUses?.(it.path)) return COPY_WHY.job
      const admin = adminDir(it.path)
      // Every job that wrote in it, as they stand now.
      const job = jobsState(it.jobs ?? (it.job ? [it.job] : []), d.jobState, it.jobsMore)
      const settled = it.jobsEnded && !it.jobsMore && (job === 'left' || job === 'unknown') ? 'ended' : job
      if (now - Math.max(adminNewest(admin), await shallowNewest(it.path)) < copyIdleMs(settled)) return COPY_WHY.recent
      if (holdsKept(it.path)) return COPY_WHY.kept
      if (job === 'open') return COPY_WHY.jobOpen
      if (job === 'held') return COPY_WHY.jobHeld
      // (Its hold ran out: the look gave it the firm verdict Safe to delete, and this is the sweep.)
      // (The owner's press asks a copy whose hold ran out what the sweep asks: the check made it Safe to delete for that
      // reason, and the same answer here keeps the check and the delete in one rulebook: diskFirmCore.ts pressRefusal.)
      const waited = (d.waited === true || (d.press === true && it.waited === true)) && it.firm === 'safe'
      // (SAFE-52: a copy decided Remove by its age or its job's record, where nothing proved which job made it: a job that
      // left the list or can't be placed doesn't keep it. Whether a job that is paused, on hold or not finished was
      // working then is asked right before, by the press (diskCleanCore.ts heldNow, 'waited'). Every other look, its
      // work, its changes and what is in use, still runs.)
      const agedPress = d.press === true && it.aged === true && it.firm === 'safe'
      if (d.byItself && job === 'left' && !waited && !agedPress) return JOB_LEFT_WHY
      if (d.byItself && job === 'unknown' && !waited && !agedPress) return JOB_UNKNOWN_WHY
      if (d.byItself && holdsSubmodules(it.path)) return COPY_WHY.submodules
      // (The owner's press: a copy the check made Safe to delete is his word, as his tick is; every look above and below
      // still runs.)
      if (d.byItself && it.tickOnly && !waited && !(d.press && it.firm === 'safe')) return it.why || COPY_WHY.notes
      // What its temp files hold that would go with it: a working copy of a git project never goes this way; a
      // clone with work of its own, temp files too many to look through or still new wait for the owner's tick.
      const scratch = await scratchHold(it.path, now, [realRoot])
      if (scratch?.kind === 'linked') return scratch.why
      if (scratch && d.byItself) return scratch.why
      const state = await copyState(it.path, git)
      if (state.clean === null) return COPY_WHY.unread
      if (state.merging) return COPY_WHY.merging
      if (!state.clean) return COPY_WHY.changed
      if (state.unwatched.length) return copyUnwatchedWhy(state.unwatched)
      if (d.byItself && state.results.length) return copyIgnoredWhy(state.results)
      // Commits only this copy's own history holds (copyStrandedCore.ts): git can't say, it stays.
      lost = await strandedWork(it.path, copy.head, base, git)
      if (!lost) return STRANDED_UNREAD_WHY
      return null
    })()
    if (why) {
      result.skipped.push({ id, why })
      continue
    }
    // Its job's notes and pictures are kept in the main folder first, each read back and compared: if any can't be,
    // the copy stays (diskCopyRescueCore.ts rescueNotes). Whoever asked, ticked or not.
    const rescued = rescueNotes(it.path, realRoot, { by: it.creator, job: it.job, env: d.env })
    if (!rescued.ok) {
      result.skipped.push({ id, why: rescued.why })
      d.log?.(`disk clean-up: the working copy ${it.path} stays: ${rescued.why}`)
      continue
    }
    // Its commits on no branch are saved in the main version first, read back, and the copy is asked again: nothing
    // only it holds may be left. Whoever asked, ticked or not.
    const found1 = lost as Stranded | null
    if (found1 && (found1.tips.length || found1.covered.length)) {
      const saved = await rescueStranded(realRoot, path.basename(it.path), found1, git)
      const again = saved.ok ? await strandedWork(it.path, copy!.head, base, git) : null
      if (!saved.ok || !again || again.commits !== 0) {
        const why2 = saved.ok ? RESCUE_FAIL_WHY : saved.why
        result.skipped.push({ id, why: why2 })
        d.log?.(`disk clean-up: the working copy ${it.path} stays: ${why2}`)
        continue
      }
      d.log?.(`disk clean-up: kept the commits on no branch of ${it.path} in the main version: ${saved.branches.join(', ')}`)
    }
    // Written down first (removal is permanent): what can't be written down is not removed by itself.
    if (d.currentCopy && !await d.currentCopy().catch(()=>false)) {
      result.skipped.push({id,why:'The working copy or its job changed since the check'})
      continue
    }
    if (d.notes && !d.notes.before(id, it.path, it.bytes)) {
      result.skipped.push({ id, why: NOT_NOTED_WHY })
      continue
    }
    if (holdPlanFor(it.path)?.blocked) {
      takeHoldPlan(it.path)
      d.notes?.failed(id, false, HOLD_REFUSED)
      result.skipped.push({ id, why: HOLD_REFUSED })
      continue
    }
    // Renamed first: Windows refuses while any program is in the folder, so a copy in use is left whole.
    // (Its name says which run set it aside and when: an interrupted one is found at the next check, recoverAsides.)
    const aside = asideName(it.path)
    const admin = adminDir(it.path) // (read before the folder moves: where git keeps this copy's own state)
    const sourceIdentity = recoveryIdentity(it.path)
    const guard = await guardCopyMove(realRoot, it.path, aside, git)
    if (!guard) {
      d.notes?.failed(id, false, HOLD_REFUSED)
      result.skipped.push({ id, why: HOLD_REFUSED })
      continue
    }
    try {
      await fs.promises.rename(it.path, aside)
    } catch (e) {
      await guard.finish(false)
      const code = (e as NodeJS.ErrnoException).code ?? 'error'
      d.notes?.failed(id, false, `In use, so it stays (${code})`) // (nothing of it went)
      result.skipped.push({ id, why: `In use, so it stays (${code})` })
      continue
    }
    // Asked again now that it is moved aside, so nothing written in the moments since the checks is lost (the safety
    // review's S4): the same commit, nothing uncommitted, no commit only it holds, nothing new in its `.evani`. If
    // anything changed it goes back where it was and stays.
    const changed = await changedAside(aside, copy!.head, base, checkedFrom, git, d.byItself === true)
    if (changed) {
      const back = await returnAside(realRoot, aside, it.path, git)
      if (!back && sourceIdentity) cancelIntactAside(guard.fence, sourceIdentity)
      await guard.finish(!back)
      const why3 = back ? `${COPY_CHANGED_WHY} (${changed})` : `${COPY_CHANGED_WHY} (${changed}); it is whole in ${aside}, listed for you to look at`
      d.notes?.failed(id, false, why3)
      result.skipped.push({ id, why: why3 })
      d.log?.(`disk clean-up: the working copy ${it.path} stays: ${why3}`)
      continue
    }
    // The reference pictures git tracks in it: each proven a spare copy or not (diskRefSpareCore.ts; asked while its
    // `.git` file still names its entry). Spare ones go with it; any other stays (SAFE-49).
    const spares = await spareInCopy(aside, realRoot, found.main!.head, git)
    try {
      await removeNoFollow(it.path, fileStep(d.hooks), spares.spare, aside, guard.fence)
      await dropEntry(realRoot, admin, it.path, git, guard.fence).catch(() => d.log?.('Could not remove the working copy registration'))
      await guard.finish(true)
      if (spares.spare.size) d.log?.(`disk clean-up: ${spares.spare.size} reference picture(s) in ${it.path} went with it: spare copies, each the same as the one saved in the main version`)
      result.deleted.push({ id, bytes: it.bytes })
      result.freed += it.bytes
      lastLook.delete(sizeKey(it.path))
      d.looks?.delete(sizeKey(it.path))
      forgetMade(realRoot, [it.path], { env: d.env ?? process.env })
      d.log?.(`disk clean-up: removed the working copy ${it.path} (${it.bytes} bytes; its branch ${copy_branch(found, it.path)} stays)`)
    } catch (e) {
      if ((e as RemovalError).code === HOLD_PARTIAL) {
        const back = await returnAside(realRoot, aside, it.path, git)
        await guard.finish(true)
        const why = `Recovery incomplete in ${back ? it.path : aside}. ${(e as Error).message}`
        d.notes?.failed(id, true, why)
        result.skipped.push({ id, why })
        continue
      }
      if ((e as RemovalError).code === HOLD_UNMADE) {
        const back = await returnAside(realRoot, aside, it.path, git)
        await guard.finish(!back)
        const reason = back ? HOLD_REFUSED : `${HOLD_REFUSED} in ${aside}`
        d.notes?.failed(id, false, reason)
        result.skipped.push({ id, why: reason })
        continue
      }
      await dropEntry(realRoot, admin, it.path, git, guard.fence)
      await guard.finish(true)
      // (Its git entry is gone already: it is no longer a working copy. Reference pictures kept inside it (SAFE-49): the
      // rest went and is counted as freed, and it is left saying so, never as a failure.)
      const left = removalLeft(e, it.bytes, running)
      // Nothing left but its kept reference pictures: they go to their clearly named place (keepReferencesAside),
      // never left in a half-removed folder.
      const err = e as RemovalError
      const kept = !left.failed && referencesOnly(aside) ? await keepReferencesAside(aside, it.path) : null
      // (Each kept picture with why it isn't a spare copy: not tracked, changed, or no identical one in the main version.)
      const names = (err?.keptPaths ?? []).map((k) => {
        const rel = path.relative(aside, k).replace(/\\/g, '/')
        return `${rel} (${spares.kept.get(rel) ?? SPARE_WHY.untracked})`
      })
      const why = kept ? `${left.why}: ${namedFiles(names)}, kept for good in ${kept}` : `${left.why}; what is left is in ${aside}`
      d.notes?.failed(id, true, why)
      result.freed += left.freed
      result.skipped.push({ id, why, ...(left.freed ? { freed: left.freed } : {}) })
      if (!left.failed) {
        lastLook.delete(sizeKey(it.path))
        d.looks?.delete(sizeKey(it.path))
        forgetMade(realRoot, [it.path], { env: d.env ?? process.env })
      }
      d.log?.(kept ? `disk clean-up: removed the working copy ${it.path} but its reference pictures, kept for good in ${kept}` : `disk clean-up: the working copy ${it.path} was only partly removed; what is left is in ${aside}`)
    }
  }
  return result
}

export const COPY_CHANGED_WHY = 'It changed while it was being removed, so it was put back and stays'

// A kept-reference place offered as Safe to delete (decideCopies: every picture a spare copy), removed only after
// every look again: it is one of this project's kept places in one of its copy folders (never inside the project
// folder), no link, nothing in use, nothing but reference pictures, each still proven spare; written down first.
async function removeKeptSpares(it: DiskItem, realRoot: string, found: CopiesFound, running: readonly string[], git: GitRun, d: RemoveCopiesDeps): Promise<{ ok: true } | { why: string }> {
  const homes = copyHomes(found, realRoot, d.env ?? process.env).map(sizeKey)
  if (!homes.includes(sizeKey(path.dirname(it.path)))) return { why: 'Not in one of this project’s working-copy folders' }
  if (sizeKey(it.path).startsWith(sizeKey(realRoot) + path.sep)) return { why: REFERENCES_KEPT_WHY }
  try {
    const st = await fs.promises.lstat(it.path)
    if (st.isSymbolicLink() || !st.isDirectory()) return { why: 'A shortcut to another place (never followed)' }
    if (sizeKey(await fs.promises.realpath(it.path)) !== sizeKey(it.path)) return { why: 'Reached through a shortcut to another place' }
  } catch {
    return { why: 'Already gone' }
  }
  if (heldBy(it.path, running)) return { why: IN_USE_WHY }
  const files = referencesOnly(it.path)
  if (!files) return { why: REFERENCES_KEPT_WHY }
  const look = await spareInLeftover(it.path, files, realRoot, found.main?.head ?? '', git)
  if (look.kept.size || look.spare.size !== files.length) {
    const named = [...look.kept].map(([rel, why]) => `${rel} (${why})`)
    return { why: `${REFERENCES_KEPT_WHY}: ${namedFiles(named)}` }
  }
  if (d.notes && !d.notes.before(it.id, it.path, it.bytes)) return { why: NOT_NOTED_WHY }
  try {
    await removeNoFollow(it.path, fileStep(d.hooks), look.spare)
  } catch (e) {
    const left = removalLeft(e, it.bytes, running)
    d.notes?.failed(it.id, true, `${left.why}; what is left is in ${it.path}`)
    return { why: `${left.why}; what is left is in ${it.path}` }
  }
  d.log?.(`disk clean-up: removed ${it.path}: ${files.length} spare cop${files.length === 1 ? 'y' : 'ies'} of reference pictures, each the same as the one saved in the main version`)
  return { ok: true }
}

// The first few files git named, for a refusal's words: "src/a.ts, docs/b.md and 4 more".
export function namedFiles(files: readonly string[], shown = 3): string {
  const head = files.slice(0, shown).join(', ')
  return files.length > shown ? `${head} and ${files.length - shown} more` : head
}

// The newest change or arrival in a folder (never entering a link), up to `cap` entries; past it: Infinity.
function newestIn(dir: string, cap = 50_000): number {
  let newest = 0
  let left = cap
  const stack = [dir]
  while (stack.length) {
    const d = stack.pop()!
    let names: fs.Dirent[]
    try {
      names = fs.readdirSync(d, { withFileTypes: true })
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') continue
      return Infinity
    }
    for (const e of names) {
      if (--left < 0) return Infinity
      const p = path.join(d, e.name)
      try {
        const st = fs.lstatSync(p)
        newest = Math.max(newest, st.mtimeMs || 0, st.birthtimeMs || 0)
        if (st.isDirectory() && !st.isSymbolicLink()) stack.push(p)
      } catch {
        return Infinity
      }
    }
  }
  return newest
}

// The removal's last look, at the copy moved aside (S4): what changed since `since` (null: nothing). Git is asked in
// the moved folder (its `.git` file still names its entry); anything it can't say counts as a change.
export async function changedAside(aside: string, head: string, base: string, since: number, git: GitRun, byItself: boolean): Promise<string | null> {
  const now = await git(aside, ['rev-parse', 'HEAD'], 60_000)
  if (now.code !== 0) return 'git couldn’t read it again'
  if (now.stdout.trim().toLowerCase() !== head.toLowerCase()) return 'a new commit'
  const state = await copyState(aside, git)
  if (state.clean === null) return 'git couldn’t read it again'
  if (state.merging) return 'a merge began'
  // (The files git named go with it, so a refusal can be explained afterwards: 7 Dec 2026's 132 put back named none.)
  if (!state.clean) return `changes that are not committed: ${namedFiles(state.changed)}`
  if (state.unwatched.length) return `files git was told not to watch: ${namedFiles(state.unwatched)}`
  if (byItself && state.results.length) return 'files git ignores that can’t be made again'
  const lost = await strandedWork(aside, head, base, git)
  if (!lost) return 'git couldn’t read its history again'
  if (lost.commits) return 'commits on no branch'
  if (newestIn(path.join(aside, '.evani')) > since) return 'new files in its .evani folder'
  return null
}

// Take git's entry for ONE copy whose folder has just been moved away, and no other. Never `git worktree prune`:
// that drops the entry of every copy whose folder git can't see at that moment, so with a drive that is not connected
// (or still locked) every copy on it lost its place in git, what was staged in it and its own history (second safety
// check, 11 Nov 2026, S8). The entry is this copy's when it sits in the project's own `worktrees` folder and names
// this copy's folder. When that can't be told, git prunes only if no other copy is out of sight; else the entry stays.
export async function dropEntry(realRoot: string, admin: string | null, copyPath: string, git: GitRun, fence?: CopyFence): Promise<void> {
  // A recoverable copy needs its original Git index, HEAD and reflog. Keep
  // the registration locked until Put back or verified expiry of its payload.
  if (fence?.hold) return
  try {
    if (admin) {
      const common = (await git(realRoot, ['rev-parse', '--git-common-dir'])).stdout.trim()
      const names = fs.readFileSync(path.join(admin, 'gitdir'), 'utf8').trim()
      if (common && names && sizeKey(path.dirname(admin)) === sizeKey(path.join(path.resolve(realRoot, common), 'worktrees')) && sizeKey(path.resolve(names)) === sizeKey(path.join(copyPath, '.git'))) {
        // A refused removal must never fall through to Git's permanent prune.
        if (fence && (fence.admin !== admin || fence.folder !== copyPath || !fenceMatches(fence))) return
        if (!copyPlanSafe(admin, holdPlanFor(admin))) { takeHoldPlan(admin); return }
        await removeNoFollow(admin).catch(() => undefined)
        return
      }
    }
  } catch {
    // Not told for sure: the careful way below.
  }
  if (admin || fence) return
  const found = await listCopies(realRoot, git)
  const missing = found.copies.filter(c => c.prunable)
  if (found.main && missing.length === 1 && sizeKey(missing[0].path) === sizeKey(copyPath) && safeToPrune(copyPath)) await git(realRoot, ['worktree', 'prune'])
}

const copy_branch = (found: CopiesFound, p: string): string => found.copies.find((c) => sizeKey(c.path) === sizeKey(p))?.branch ?? '(none)'
