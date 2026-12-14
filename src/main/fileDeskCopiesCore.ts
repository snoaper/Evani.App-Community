// Copies made by Evani.App (Stage 5b, step C5: docs/refactor/stage5b-file-coordination.md 6, 7.1, 12.2; spec
// docs/spec/files.md FILES-040, FILES-044, FILES-106; WORKERS-013, WORKERS-035, WORKERS-036).
//
// Each helper task that changes files in a git folder gets ONE copy of its own (a git worktree on its task's branch,
// `evani/j12-t2-…`), made by Evani.App from the main version's last commit (a snapshot: never from anyone's unsaved
// edits), in Evani.App's own work folder outside the project (scripts/devWork.mjs's rule:
// %LOCALAPPDATA%\Evani.App-dev\<checkout>-<hash>\copies\J12-T2-…), so agents' searches of the project stay fast. Big
// ignored folders the project needs (node_modules; a project can name more in .vibedeck/copies.json) are linked, never
// copied. The copy is keyed by the task, so a helper picked back up after a pause, a restart or a crash (Stage 5 S4: a new
// agent for the same task) gets the very same copy, with everything it had done there.
//
// Its work joins the main version only through the acceptance desk (C4's files_submit). When its task ends with a
// report, Evani.App commits anything left uncommitted ("work in progress from J12·T2") and submits it itself (design 7.1);
// a submission that is sent back is told to the helper once, which carries the same task on in the same copy.
//
// Tidying (design 6.4), the owner's two rules: conserve space, and never delete a copy holding unsubmitted work. A copy
// is removed only when its task has ended AND everything in it is in the main version (nothing uncommitted, no new file,
// no merge in progress, its last commit part of the main branch); then its links are taken out first (never what they
// point at) and git removes the folder (`git worktree remove`, never forced). Anything else is KEPT ("held"), however
// long, and says why. Since the safety check of the clean-up rules (11 Nov 2026; docs/disk-cleanup.md, finding F11),
// what git ignores in a copy counts too: its job notes and its pictures are kept in the main folder before it goes
// (`.evani/tmp/copy-<name>`, `.evani/shots/copy-<name>`, on the record with their job), and since the second safety
// review of the aggressive clean-up (21 Nov 2026, M1) so are the pictures, films and results in its temp files, each
// read back byte for byte, and any commit only the copy's own history holds is kept on a hidden ref first
// (copyStrandedCore.ts; diskCopyRescueCore.ts rescueNotes: the same as Disk clean-up's copies); a copy holding other ignored
// files that can't be made again stays; and a task that was stopped or did not finish keeps its copy whole until the
// owner archives its thread himself or marks it resolved. Its branch stays until its job is archived (then only `git branch -d`, which refuses an unmerged one).
// Disk use stays bounded: at most COPIES_PER_FOLDER copies of one folder and COPIES_TOTAL in all, none when the disk is
// low; past that a helper works in place (its packet says so). Every step is recorded in the `copies` table first, so a
// crash in the middle is finished or undone when the record opens. Electron-free; the record hands its parts in.
// Tests: tests/fileCopies.test.mjs.

import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import type { StatementSync } from 'node:sqlite'
import {
  COPIES_PER_FOLDER, COPIES_TOTAL, COPY_FREE_MIN_BYTES, COPY_FREE_MIN_SHARE, COPY_MAKE_MS, COPY_WHY_WORDS, clip, updateWords,
  type CopyWhy, type Numbers, type Who
} from '../shared/fileDesk'
import { parseStatus, type GitRunner } from './fileDeskGitCore'
import { IGNORED_ARGS, UNWATCHED_ARGS, UNWATCHED_WHAT, freshScratch, ignoredFrom, ignoredResults, linkedScratch, namesOf, unwatchedFrom } from './copyKeepCore'
import { keepsakesIn, rescueNotes } from './diskCopyRescueCore'
import { RESCUE_FAIL_WHY, STRANDED_UNREAD_WHY, rescueStranded, strandedWork } from './copyStrandedCore'
import { COPY_CHANGED_WHY, adminDir, asideName, changedAside, copyInRecovery, dropEntry, guardCopyMove, returnAside, safeToPrune, type GitRun as StrandedGit } from './diskCopiesCore'
import { HOLD_PARTIAL, HOLD_UNMADE, removeNoFollow } from './diskScanCore'
import { holdPlanFor, takeHoldPlan } from './diskHoldCore'
import { COPY_TIDY_OFF_WHY, DISK_NEW_REMOVAL_READY, TEST_RUN_MARKER } from '../shared/diskRetention'
import { gitWorkIn } from './cloneKeepCore'
import { noteNotRemoved, noteRemoving, sizeOf } from './diskRemovedCore'
import type { SubmitInput, SubmitOutcome } from './fileDeskAcceptCore'

type Row = Record<string, any>
type SqlValue = string | number | bigint | null | Uint8Array
const nul = (v: unknown): SqlValue => (v === undefined ? null : (v as SqlValue))

export type CopyMode = 'off' | 'shadow' | 'on'
export type TaskEnding = 'done' | 'done-with-notes' | 'failed' | 'stopped'

export interface CopyRow {
  scope: number; task: string; job: string | null; agent: string | null; project: string | null; label: string
  folder: string; branch: string; base: string | null; head: string | null; state: 'making' | 'live' | 'held' | 'removed' | 'gone'
  why: string | null; links: string[]; bytes: number; madeAt: number; usedAt: number | null; endedAt: number | null; removedAt: number | null; submitted: string | null
}

// What a helper's start gets: its copy (made now or found again), or why it works in place.
export type CopyStart =
  | { kind: 'copy'; row: CopyRow; made: boolean; resumed: boolean; main: string }
  | { kind: 'in-place'; why: CopyWhy; text: string; workspaceBlocked?: true }
  | { kind: 'shadow'; would: 'made' | 'found' | 'in place'; why?: CopyWhy }

export interface CopyEvent { kind: 'copy.made' | 'copy.found' | 'copy.removed' | 'copy.held' | 'copy.submitted' | 'copy.gone'; row: CopyRow; why?: string; outcome?: SubmitOutcome; at: number }

export interface CopiesCtx {
  q(sql: string): StatementSync
  tx<T>(fn: () => T): T
  now(): number
  git: GitRunner
  log(line: string): void
  readOnly(): boolean
  scopeRoot(scope: number): { root: string; branch: string; kind: 'git' | 'folder' } | null
  // Evani.App's own work folder for a main folder (scripts/devWork.mjs's rule): copies go in
  // <it>/copies. Never inside the project, never inside the live app's folders.
  workRoot(mainRoot: string): string
  reserveWorkspace?(root: string, destination: string, bytes: number): Promise<string | { settle(): void }>
  taskEnding(taskId: string, copy: CopyRow): TaskEnding | null // null: not ended (Queued, Working, Waiting, Paused) or not known
  jobArchived?(jobId: string): boolean | null
  // The owner let go of a stopped or failed task's work (he archived its thread himself, or marked it resolved).
  letGo?(taskId: string, copy: CopyRow): boolean | null
  // Is the task's thread paused or on hold (Disk clean-up's own reading: diskJobsCore.ts threadHeld)? A task can end
  // with a report while its thread is held: its copy then stays. Null: its thread can't be found, so it stays too.
  onHold?(taskId: string, copy: CopyRow): boolean | null
  protection?(copy: CopyRow, root: string): string | null
  submit(inp: SubmitInput): Promise<SubmitOutcome> // the acceptance desk (C4)
  report?(row: CopyRow): { summary: string; effects?: string } | null // the task's report, for its automatic submission
  sendBack?(row: CopyRow, text: string): void // a sent-back automatic submission: told to the task's helper once
  numbers?(projectId: string): Numbers
  event?(e: CopyEvent): void
  shadow?(line: Record<string, unknown>): void
  freeBytes?(dir: string): { free: number; total: number } | null // tests: a full disk
  limits?: { perFolder?: number; total?: number; freeMin?: number; freeShare?: number }
  identity?: { name: string; email: string } // who Evani.App's own commits in a copy are by, when git has nobody set
  platform?: string
  faultPoint?(where: string): void // tests: a crash between two steps
  // Test hook: Disk clean-up's switch for removing by itself (default DISK_NEW_REMOVAL_READY in shared/diskRetention.ts:
  // off). While off, no copy is tidied by itself: a finished copy is kept, and says so.
  removalReady?: boolean
}

const LINK_DEFAULT = ['node_modules']
const SAFE_LINK = /^(?!.*(?:^|\/)\.\.(?:\/|$))[A-Za-z0-9._@+-][A-Za-z0-9._@+/ -]*$/

export type CopiesDesk = ReturnType<typeof createCopies>

export function createCopies(c: CopiesCtx) {
  const q = c.q
  const win = (c.platform ?? process.platform) === 'win32'
  const canon = (p: string): string => {
    let real = p
    try { real = fs.realpathSync.native(p) } catch { /* not there (yet, or any more) */ }
    const s = path.resolve(real).split(path.sep).join('/').replace(/\/+$/, '')
    return win ? s.toLowerCase() : s
  }
  const inside = (parent: string, child: string): boolean => {
    const a = canon(parent)
    const b = canon(child)
    return b === a || b.startsWith(`${a}/`)
  }
  const limits = { perFolder: c.limits?.perFolder ?? COPIES_PER_FOLDER, total: c.limits?.total ?? COPIES_TOTAL, freeMin: c.limits?.freeMin ?? COPY_FREE_MIN_BYTES, freeShare: c.limits?.freeShare ?? COPY_FREE_MIN_SHARE }

  const rowOut = (r: Row): CopyRow => ({
    scope: Number(r.scope), task: String(r.task), job: r.job ?? null, agent: r.agent ?? null, project: r.project ?? null, label: String(r.label ?? ''),
    folder: String(r.folder), branch: String(r.branch), base: r.base_commit ?? null, head: r.head ?? null, state: r.state, why: r.why ?? null,
    links: (() => { try { return JSON.parse(String(r.links ?? '[]')) as string[] } catch { return [] } })(), bytes: Number(r.bytes ?? 0),
    madeAt: Number(r.made_at), usedAt: r.used_at ?? null, endedAt: r.ended_at ?? null, removedAt: r.removed_at ?? null, submitted: r.submitted ?? null
  })
  const rowOf = (scope: number, task: string): CopyRow | null => {
    const r = q('SELECT * FROM copies WHERE scope = ? AND task = ?').get(scope, task) as Row | undefined
    return r ? rowOut(r) : null
  }
  const OPEN = "('making', 'live', 'held')"
  // The folders of copies that exist, for the step hooks' path lookups (copyAt): kept in memory, refreshed on change.
  let index: { folder: string; canon: string; row: CopyRow }[] | null = null
  const refreshIndex = (): void => {
    index = c.readOnly() ? [] : (q(`SELECT * FROM copies WHERE state IN ${OPEN}`).all() as Row[]).map(rowOut).map((row) => ({ folder: row.folder, canon: canon(row.folder), row }))
  }
  const idx = () => { if (!index) refreshIndex(); return index! }
  const save = (row: CopyRow): void => {
    c.tx(() => q(`INSERT INTO copies(scope, task, job, agent, folder, branch, base_commit, base_seq, state, made_at, project, label, head, links, why, bytes, used_at, ended_at, removed_at, submitted)
      VALUES(?,?,?,?,?,?,?,0,?,?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(scope, task) DO UPDATE SET job = excluded.job, agent = excluded.agent, folder = excluded.folder, branch = excluded.branch, base_commit = excluded.base_commit,
        state = excluded.state, made_at = excluded.made_at, project = excluded.project, label = excluded.label, head = excluded.head, links = excluded.links, why = excluded.why,
        bytes = excluded.bytes, used_at = excluded.used_at, ended_at = excluded.ended_at, removed_at = excluded.removed_at, submitted = excluded.submitted`).run(
      row.scope, row.task, nul(row.job), nul(row.agent), row.folder, row.branch, nul(row.base), row.state, row.madeAt, nul(row.project), row.label, nul(row.head), JSON.stringify(row.links),
      nul(row.why), row.bytes, nul(row.usedAt), nul(row.endedAt), nul(row.removedAt), nul(row.submitted)))
    index = null
  }

  // ---- git, small ----
  const rev = async (root: string, ref: string): Promise<string | null> => (await c.git(root, ['rev-parse', '--verify', '-q', `${ref}^{commit}`])).stdout.trim() || null
  const isAncestor = async (root: string, a: string, b: string): Promise<boolean> => (await c.git(root, ['merge-base', '--is-ancestor', a, b])).code === 0
  let ident: { name: string; email: string } | null = null
  async function identity(root: string): Promise<string[]> {
    if (!ident) {
      const name = (await c.git(root, ['config', 'user.name'])).stdout.trim()
      const email = (await c.git(root, ['config', 'user.email'])).stdout.trim()
      ident = { name: name || c.identity?.name || 'Evani.App', email: email || c.identity?.email || 'evani-app@localhost' }
    }
    return ['-c', `user.name=${ident.name}`, '-c', `user.email=${ident.email}`, '-c', 'commit.gpgsign=false']
  }
  const merging = (folder: string): boolean => {
    try {
      const gitFile = path.join(folder, '.git')
      const st = fs.statSync(gitFile)
      const gitDir = st.isFile() ? path.resolve(folder, fs.readFileSync(gitFile, 'utf8').replace(/^gitdir:\s*/i, '').trim()) : gitFile
      return ['MERGE_HEAD', 'rebase-merge', 'rebase-apply', 'CHERRY_PICK_HEAD', 'REVERT_HEAD'].some((n) => fs.existsSync(path.join(gitDir, n)))
    } catch {
      return false
    }
  }

  // Tidy git's list of working copies (`git worktree prune`: a copy whose folder went no longer holds its branch),
  // but only when every copy git can't see right now is one of Evani.App's own. Prune drops the entry of EVERY copy
  // whose folder is out of sight at that moment: with a drive that is not connected (or still locked), a working
  // copy on it lost its place in git, what was staged in it and its own history, though nothing of it was
  // Evani.App's (the second safety check's last look, 12 Nov 2026; the same as S8 in diskCopiesCore.ts dropEntry).
  // Not tidied then: a task picked back up whose own copy went works in place until the drive is back.
  async function pruneOwn(root: string): Promise<void> {
    const r = await c.git(root, ['worktree', 'list', '--porcelain'])
    if (r.code !== 0) return
    const copies = path.join(c.workRoot(root), 'copies')
    const plain = (p: string): string => { const s = path.resolve(p).split(path.sep).join('/').replace(/\/+$/, ''); return win ? s.toLowerCase() : s }
    const own = (p: string): boolean => inside(copies, p) || plain(p).startsWith(`${plain(copies)}/`)
    const missing = r.stdout.split(/\r?\n\r?\n+/).filter((b) => /^prunable\b/m.test(b)).map((b) => /^worktree (.+?)\r?$/m.exec(b)?.[1] ?? '')
    if (!missing.length || missing.some(p => !p || !safeToPrune(p))) return
    const strangers = missing.filter(p => !own(p))
    if (strangers.length) {
      c.log(`file record: git's list of working copies not tidied: ${strangers.length} that ${strangers.length === 1 ? 'is' : 'are'} not Evani.App's can't be seen right now (a drive that is not connected?)`)
      return
    }
    await c.git(root, ['worktree', 'prune'])
  }

  // Names: "J12-T2-3fa9c1" for the folder, "evani/j12-t2-3fa9c1" for the branch (the hash keeps two projects' J12·T2 apart).
  function namesFor(who: Who, label: string | null): { label: string; dir: string; branch: string } {
    const h = crypto.createHash('sha256').update(String(who.task)).digest('hex').slice(0, 6)
    const lab = (label || '').replace(/[·\s]+/g, '-').replace(/[^A-Za-z0-9-]+/g, '').replace(/^-+|-+$/g, '').slice(0, 24) || 'T'
    return { label: label || lab, dir: `${lab}-${h}`, branch: `evani/${lab.toLowerCase()}-${h}` }
  }
  const labelOf = (who: Who): string | null => (who.task && c.numbers?.(who.project).task?.(who.task)) || null

  // The project's folders to link into a copy: node_modules by default, plus .vibedeck/copies.json's "links"; only
  // folders that exist in the main folder and that git ignores (never anything git tracks, never outside the folder).
  async function linksFor(root: string): Promise<string[]> {
    let wanted = [...LINK_DEFAULT]
    try {
      const j = JSON.parse(fs.readFileSync(path.join(root, '.vibedeck', 'copies.json'), 'utf8')) as { links?: unknown }
      if (Array.isArray(j.links)) wanted = [...new Set([...wanted, ...j.links.filter((x): x is string => typeof x === 'string')])]
    } catch { /* no list: the default */ }
    const out: string[] = []
    for (const raw of wanted.slice(0, 20)) {
      const rel = raw.replace(/\\/g, '/').replace(/^\.\/|\/+$/g, '')
      if (!rel || !SAFE_LINK.test(rel) || path.isAbsolute(rel)) continue
      try { if (!fs.statSync(path.join(root, rel)).isDirectory()) continue } catch { continue }
      if ((await c.git(root, ['check-ignore', '-q', rel])).code !== 0) continue
      out.push(rel)
    }
    return out
  }
  function linkInto(folder: string, root: string, rel: string): boolean {
    const dest = path.join(folder, rel)
    if (fs.existsSync(dest)) return false
    fs.mkdirSync(path.dirname(dest), { recursive: true })
    fs.symlinkSync(path.join(root, rel), dest, win ? 'junction' : 'dir')
    return true
  }
  // Links out first, so removing the copy can never reach what they point at (docs/release.md's rule for copies).
  function unlinkAll(folder: string, links: readonly string[]): boolean {
    for (const rel of links) {
      const dest = path.join(folder, rel)
      let st: fs.Stats
      try { st = fs.lstatSync(dest) } catch { continue }
      if (!st.isSymbolicLink()) return false // something else is there now: left as it is (the copy is kept)
      try { fs.unlinkSync(dest) } catch { try { fs.rmdirSync(dest) } catch { return false } }
    }
    return true
  }

  // The bytes a copy of this commit takes (its tracked files; the links take none).
  async function sizeAt(root: string, commit: string): Promise<number> {
    const r = await c.git(root, ['ls-tree', '-r', '-l', '-z', commit])
    let n = 0
    for (const part of r.stdout.split('\0')) {
      const m = /^\d+ blob [0-9a-f]+\s+(\d+)\t/.exec(part)
      if (m) n += Number(m[1])
    }
    return n
  }
  function freeOf(dir: string): { free: number; total: number } | null {
    if (c.freeBytes) return c.freeBytes(dir)
    let d = path.resolve(dir)
    while (!fs.existsSync(d) && path.dirname(d) !== d) d = path.dirname(d)
    try {
      const s = fs.statfsSync(d)
      return { free: Number(s.bavail) * Number(s.bsize), total: Number(s.blocks) * Number(s.bsize) }
    } catch {
      return null
    }
  }

  // Whether a new copy fits (design 13 risk 2): the limits, then the disk.
  async function room(root: string, snapshot: string): Promise<{ ok: true; bytes: number } | { ok: false; why: CopyWhy; detail: string }> {
    const mine = Number((q(`SELECT COUNT(*) AS n FROM copies WHERE scope IN (SELECT id FROM scopes WHERE root = ?) AND state IN ${OPEN}`).get(root) as Row).n)
    if (mine >= limits.perFolder) return { ok: false, why: 'limit', detail: `${mine} copies of this folder (at most ${limits.perFolder})` }
    const all = Number((q(`SELECT COUNT(*) AS n FROM copies WHERE state IN ${OPEN}`).get() as Row).n)
    if (all >= limits.total) return { ok: false, why: 'limit', detail: `${all} copies in all (at most ${limits.total})` }
    const bytes = await sizeAt(root, snapshot)
    const disk = freeOf(c.workRoot(root))
    if (disk) {
      const keep = Math.max(limits.freeMin, limits.freeShare * disk.total)
      if (disk.free - bytes < keep) return { ok: false, why: 'disk', detail: `${Math.round(disk.free / 1024 ** 3)} GB free, a copy needs about ${Math.max(1, Math.round(bytes / 1024 ** 2))} MB and ${Math.round(keep / 1024 ** 3)} GB stays free` }
    }
    return { ok: true, bytes }
  }

  // ---- Making a copy (design 6.2), every step recorded first ----

  const making = new Map<string, Promise<CopyStart>>()
  const retiring = new Set<string>()
  async function make(who: Who, scope: number, sc: { root: string; branch: string }): Promise<CopyStart> {
    const at = c.now()
    const snapshot = await rev(sc.root, `refs/heads/${sc.branch}`)
    if (!snapshot) return inPlace('git', `the main branch ${sc.branch} has no commit`)
    const fits = await room(sc.root, snapshot)
    if (!fits.ok) return inPlace(fits.why, fits.detail)
    const names = namesFor(who, labelOf(who))
    const parent = path.join(c.workRoot(sc.root), 'copies')
    let folder = path.join(parent, names.dir)
    // A folder there already that isn't ours (a crash before its row, someone's own): never touched; another name.
    for (let i = 2; fs.existsSync(folder) && i < 50; i++) folder = path.join(parent, `${names.dir}-${i}`)
    const admission = await c.reserveWorkspace?.(sc.root, folder, fits.bytes)
    if (typeof admission === 'string') return { ...inPlace('limit', admission), workspaceBlocked: true }
    try {
      return await checkoutCopy(who, scope, sc, snapshot, folder, parent, names, fits.bytes, at)
    } finally {
      admission?.settle()
    }
  }

  async function checkoutCopy(who: Who, scope: number, sc: { root: string; branch: string }, snapshot: string, folder: string, parent: string, names: ReturnType<typeof namesFor>, bytes: number, at: number): Promise<CopyStart> {
    fs.mkdirSync(parent, { recursive: true })
    const row: CopyRow = {
      scope, task: who.task!, job: who.job ?? null, agent: who.agent, project: who.project || null, label: names.label, folder, branch: names.branch, base: snapshot, head: snapshot,
      state: 'making', why: null, links: [], bytes, madeAt: at, usedAt: at, endedAt: null, removedAt: null, submitted: null
    }
    save(row)
    c.faultPoint?.('copy-recorded')
    // Its branch: new from the snapshot; one kept from before (a task back after its copy was tidied) starts again from
    // the snapshot if everything on it is in the main version, else carries its own commits.
    await pruneOwn(sc.root) // a copy whose folder went no longer holds its branch
    const had = await rev(sc.root, `refs/heads/${names.branch}`)
    let add: string[]
    if (!had) add = ['worktree', 'add', '-q', '-b', names.branch, folder, snapshot]
    else {
      if (await isAncestor(sc.root, had, snapshot)) await c.git(sc.root, ['branch', '-f', names.branch, snapshot])
      add = ['worktree', 'add', '-q', folder, names.branch]
    }
    const r = await c.git(sc.root, add, { timeoutMs: COPY_MAKE_MS })
    if (r.code !== 0) {
      c.tx(() => q('DELETE FROM copies WHERE scope = ? AND task = ?').run(scope, row.task))
      index = null
      await pruneOwn(sc.root)
      c.log(`file record: no copy for ${row.label} (${clip(r.stderr || r.stdout, 160)})`)
      return inPlace('git', clip(r.stderr || r.stdout, 120))
    }
    c.faultPoint?.('copy-added')
    const links: string[] = []
    for (const rel of await linksFor(sc.root)) { try { if (linkInto(folder, sc.root, rel)) links.push(rel) } catch (e) { c.log(`file record: ${rel} not linked into ${row.label}'s copy (${clip(String(e), 100)})`) } }
    row.links = links
    row.head = (await rev(folder, 'HEAD')) ?? snapshot
    row.base = had && !(await isAncestor(sc.root, had, snapshot)) ? ((await c.git(sc.root, ['merge-base', snapshot, row.head])).stdout.trim() || snapshot) : snapshot
    row.state = 'live'
    save(row)
    c.event?.({ kind: 'copy.made', row, at: c.now() })
    c.log(`file record: copy made for ${row.label}: ${folder} (branch ${row.branch}, from ${snapshot.slice(0, 8)})`)
    return { kind: 'copy', row, made: true, resumed: !!had, main: sc.branch }
  }
  const inPlace = (why: CopyWhy, detail?: string): Extract<CopyStart, { kind: 'in-place' }> => ({ kind: 'in-place', why, text: detail ? `${COPY_WHY_WORDS[why]} (${detail})` : COPY_WHY_WORDS[why] })

  // A copy that is there for this task: still usable? (its folder there, git knowing it). A folder someone removed
  // comes back from its branch (its committed work is all there).
  async function usable(row: CopyRow, sc: { root: string; branch: string }): Promise<CopyRow | null> {
    if (fs.existsSync(row.folder)) {
      const top = await c.git(row.folder, ['rev-parse', '--show-toplevel'])
      if (top.code === 0 && canon(top.stdout.trim()) === canon(row.folder)) return row
      await c.git(sc.root, ['worktree', 'repair', row.folder])
      const again = await c.git(row.folder, ['rev-parse', '--show-toplevel'])
      return again.code === 0 && canon(again.stdout.trim()) === canon(row.folder) ? row : null
    }
    return null
  }

  // ---- Clean-up (design 6.4): the owner's two rules ----

  // What a copy holds that isn't in the main version: uncommitted changes, new files, a merge in progress, commits the
  // main branch doesn't have. Ignored files (build output, scratch) are not work.
  // `unwatched`: tracked files git was told not to watch ("assume unchanged", "skip worktree") that are there on
  // disk. Git's status never shows a change in them, and `git worktree remove` takes such a copy without a word, so
  // a copy holding one is never tidied (copyKeepCore.ts unwatchedFrom; the final look, 12 Nov 2026, F3).
  async function workIn(row: CopyRow, sc: { root: string; branch: string }): Promise<{ changed: string[]; merging: boolean; unjoined: boolean; head: string | null; unwatched: string[] } | null> {
    if (!fs.existsSync(row.folder)) return null
    const st = await c.git(row.folder, ['status', '--porcelain=v2', '-z', '--untracked-files=all'])
    if (st.code !== 0) return null
    const un = await c.git(row.folder, [...UNWATCHED_ARGS])
    if (un.code !== 0) return null
    const changed = parseStatus(st.stdout).map((s) => s.path).filter((p) => !row.links.includes(p.replace(/\/$/, '')))
    const head = await rev(row.folder, 'HEAD')
    const main = await rev(sc.root, `refs/heads/${sc.branch}`)
    const unjoined = !head || !main ? true : !(await isAncestor(sc.root, head, main))
    return { changed, merging: merging(row.folder), unjoined, head, unwatched: unwatchedFrom(row.folder, un.stdout) }
  }
  const unwatchedWhy = (w: { unwatched: string[] }): string | null => (w.unwatched.length ? `it holds ${UNWATCHED_WHAT} (${namesOf(w.unwatched)}), so a change in them can’t be seen: kept` : null)

  // Why a copy whose work is all in the main version still stays: it holds files git ignores that nothing can make
  // again (copyKeepCore.ts ignoredResults; its notes and pictures are not among them: those are kept in the main
  // folder when it goes). Null: it holds none.
  async function resultsWhy(row: CopyRow): Promise<string | null> {
    const r = await c.git(row.folder, [...IGNORED_ARGS])
    if (r.code !== 0) return 'what git ignores in it could not be listed'
    const results = ignoredResults(row.folder, ignoredFrom(r.stdout))
    return results.length ? `it holds files git ignores that can’t be made again (${namesOf(results)})` : null
  }

  // While Disk clean-up's switch for removing by itself is off (shared/diskRetention.ts DISK_NEW_REMOVAL_READY), no copy
  // is tidied by itself either: what a copy holds that can't be made again is still told by a folder's name here
  // (`out/`, `dist/`, `build/`: copyKeepCore.ts ignoredResults), and a finished film in `out/` would go with its copy.
  const tidyReady = c.removalReady ?? DISK_NEW_REMOVAL_READY

  // Why a copy stays for its thread's sake, whatever state its task is in (the second safety check, 11 Nov 2026, L9:
  // a task that ended with a report had its copy tidied at once, though its thread was paused or titled "on hold";
  // Disk clean-up holds everything such a job made until the owner archives or resolves its thread). A thread that
  // can't be found is not "not on hold". Null: its thread is not held, or the owner let go of it.
  function threadWhy(row: CopyRow): string | null {
    if (!c.onHold || c.letGo?.(row.task, row) === true) return null
    const held = c.onHold(row.task, row)
    if (held === true) return 'its thread is paused or on hold: kept until you archive or resolve its thread'
    if (held === false) return null
    return 'its thread is not in the list of threads any more, so nothing says whether it is on hold: kept'
  }

  function endingWhy(row: CopyRow, root: string, ending: TaskEnding): string | null {
    if (c.readOnly() || c.taskEnding(row.task, row) !== ending) return 'its task is no longer confirmed finished'
    if ((ending === 'stopped' || ending === 'failed') && c.letGo?.(row.task, row) !== true) {
      return `its task ${ending === 'stopped' ? 'was stopped' : 'did not finish'}: kept until you archive or resolve its thread`
    }
    return threadWhy(row) ?? c.protection?.(row, root) ?? null
  }

  // Why a copy stays for the temp files in it: a working copy of a git project among them, whatever its age (it may
  // hold work that is not committed; in the main folder such a folder never goes as a temp file either:
  // copyKeepCore.ts linkedScratch), and ones that are still new (freshScratch; the temp-file rule would keep them a
  // week in the main folder, a day when they are big). And a plain clone or a bare repository among them that holds
  // work of its own: something not committed, a stash, or a commit that no other place has (cloneKeepCore.ts; the
  // final look, 12 Nov 2026, F1: such a clone counted as bulk and went with the copy once it was a week old). In the
  // main folder that waits for the owner's tick; here it keeps the copy. A test run's own folder is the run's.
  // Null: it holds none.
  async function scratchWhy(row: CopyRow, sc: { root: string }): Promise<string | null> {
    const wc = linkedScratch(row.folder)
    if (wc.linked.length) return `it holds a working copy of a git project in its temp files (${namesOf(wc.linked)}), which may hold work that is not committed: kept`
    if (wc.unsure) return 'its temp files are too many to look through for a working copy of a git project: kept'
    const tmp = path.join(row.folder, '.evani', 'tmp')
    let entries: fs.Dirent[] = []
    try {
      entries = fs.readdirSync(tmp, { withFileTypes: true })
    } catch {
      // No temp files.
    }
    for (const e of entries) {
      if (!e.isDirectory() || e.isSymbolicLink()) continue
      const dir = path.join(tmp, e.name)
      if (fs.existsSync(path.join(dir, TEST_RUN_MARKER))) continue
      const held = await gitWorkIn(dir, { others: [sc.root] })
      if (!held) continue
      const rel = `.evani/tmp/${path.relative(tmp, held.at ?? dir).split(path.sep).join('/')}/`
      if (held.linked) return `it holds a working copy of a git project in its temp files (${rel}), which may hold work that is not committed: kept`
      return held.what ? `it holds a git project in its temp files (${rel}) with ${held.what}, which would go with it: kept` : 'its temp files hold a git project and are too many to look through for work that would go with it: kept'
    }
    const fresh = freshScratch(row.folder, c.now())
    if (fresh.length) return `it holds temp files that are still new (${namesOf(fresh)}): kept until they are old enough to be cleared`
    // More pictures, films or results in its temp files than are copied into the main folder first (the same caps as
    // Disk clean-up's own copies: diskCopyRescueCore.ts keepsakesIn): kept, never gone without being copied.
    const ks = keepsakesIn(row.folder)
    if (ks.over) return `it holds more pictures, films or results in its temp files than are copied into the main folder first (${ks.files.length} files or more): kept`
    return null
  }

  async function removeCopy(row: CopyRow, sc: { root: string; branch: string }, ending: TaskEnding): Promise<boolean> {
    if (!tidyReady) return false
    // (When the checks below began: anything in its `.evani` that changed or arrived after this keeps it. S1 below.)
    const checkedFrom = Date.now()
    // Once more, right before anything goes: nothing of the task's would be lost.
    const w = await workIn(row, sc)
    if (!w || w.changed.length || w.merging || w.unjoined || w.unwatched.length) return false
    if (!inside(path.join(c.workRoot(sc.root), 'copies'), row.folder)) return false // only Evani.App's own copies, ever
    // Its thread is paused or on hold, or can't be found: kept, like everything else such a job made.
    if (endingWhy(row, sc.root, ending)) return false
    // Files git ignores in it that nothing can make again (an export, a package, a setting) would go with it: kept.
    if (await resultsWhy(row)) return false
    // A working copy of a git project among its temp files, or temp files that are still new, would go with it: kept.
    if (await scratchWhy(row, sc)) return false
    // Commits only this copy's own history holds (made on no branch, or left when its branch was moved): `git worktree
    // remove` takes that history with the copy's entry, and git then prunes them for good (the second safety review,
    // 21 Nov 2026, M1; the same check as Disk clean-up's copies: copyStrandedCore.ts). Git can't say: kept.
    const sgit: StrandedGit = (cwd, args, timeoutMs) => c.git(cwd, args, timeoutMs ? { timeoutMs } : undefined)
    const base = (await rev(sc.root, `refs/heads/${row.branch}`)) ? `refs/heads/${row.branch}` : `refs/heads/${sc.branch}`
    const lost = w.head ? await strandedWork(row.folder, w.head, base, sgit) : null
    if (!lost) {
      c.log(`file record: ${row.label}'s copy kept: ${STRANDED_UNREAD_WHY}`)
      return false
    }
    // A job's notes in its copy (design notes, hand-overs, logs, results files, patches: later work reads them), its
    // screenshots and recordings (its report may name them), and the pictures, films, sounds, models, documents,
    // archives and big results in its temp files are kept in the main folder first, under a folder named after the
    // copy (`.evani/tmp/copy-<name>`, `.evani/shots/copy-<name>`), each read back and compared byte for byte, and
    // noted on the project's record with the job that made them, so Disk clean-up holds them for that job. Never over
    // a file already there (one that differs is kept beside it). The same keeping as Disk clean-up's copies
    // (diskCopyRescueCore.ts rescueNotes; the second safety review's M1). Anything that fails: the copy stays. Its
    // other scratch (test copies, build output) goes with the copy.
    const keptAs = `copy-${path.basename(row.folder)}`
    const job = row.project && row.agent?.startsWith(`${row.project}/`) ? row.agent.slice(row.project.length + 1) : undefined
    const by = row.label || 'A helper'
    const rescued = rescueNotes(row.folder, sc.root, { by, ...(job ? { job } : {}), under: keptAs, from: `${by}'s copy` })
    if (!rescued.ok) {
      c.log(`file record: ${row.label}'s copy kept: ${rescued.why}`)
      return false
    }
    // Its commits on no branch are kept in the main version first (hidden refs, listed under Disk clean-up's Rescued
    // work), read back, and the copy is asked again: nothing only it holds may be left.
    if (lost.tips.length || lost.covered.length) {
      const saved = await rescueStranded(sc.root, path.basename(row.folder), lost, sgit)
      const again = saved.ok ? await strandedWork(row.folder, w.head!, base, sgit) : null
      if (!saved.ok || !again || again.commits !== 0) {
        c.log(`file record: ${row.label}'s copy kept: ${saved.ok ? RESCUE_FAIL_WHY : saved.why}`)
        return false
      }
      c.log(`file record: kept the commits on no branch of ${row.label}'s copy in the main version: ${saved.branches.join(', ')}`)
    }
    if (!unlinkAll(row.folder, row.links)) { c.log(`file record: ${row.label}'s copy kept: a link in it is not Evani.App's`); return false }
    const relink = (): void => { for (const rel of row.links) { try { linkInto(row.folder, sc.root, rel) } catch { /* the next look */ } } }
    // Written down first, in the project's list of what was removed (diskRemovedCore.ts; removal is permanent): a
    // copy that can't be written down stays.
    const size = sizeOf(row.folder)
    const noted = noteRemoving({ root: sc.root }, {
      at: c.now(), what: row.folder, path: row.folder, bytes: size.bytes, ...(size.atLeast ? { atLeast: true } : {}), how: 'task-copy', kind: 'dir', cls: 'copy',
      rule: 'A finished task’s copy: its task ended and all its work is in the main version (its notes and pictures were kept in the main folder; its branch stays)',
      by, ...(job ? { job } : {})
    })
    if (!noted) {
      relink()
      c.log(`file record: ${row.label}'s copy kept: it could not be written down in the list of what was removed`)
      return false
    }
    // Kept after all: the links go back so the copy still works as it did, and the list says it was not removed.
    const keep = (why: string): false => {
      noteNotRemoved({ root: sc.root }, noted, { note: clip(why, 120) })
      relink()
      c.log(`file record: ${row.label}'s copy kept: ${why}`)
      return false
    }
    // Where git keeps this copy's own state (read before the folder moves). One git has locked stays, as `git worktree
    // remove` would have refused it.
    const admin = adminDir(row.folder)
    if (admin && fs.existsSync(path.join(admin, 'locked'))) return keep('git has it locked')
    c.faultPoint?.('copy-removing') // tests: something written into the copy in the moment after the checks
    const refused = 'its recovery folder could not be made safely'
    if (holdPlanFor(row.folder)?.blocked) {
      takeHoldPlan(row.folder)
      return keep(refused)
    }
    // Moved aside first, then asked once more (the third safety review, 21 Nov 2026, S1: the same last look as Disk
    // clean-up's copies, diskCopiesCore.ts removeCopies, S4). Until then nothing looked again between the checks
    // (with the keeping above, which can take a minute or more) and `git worktree remove`, which takes ignored files
    // and the copy's own history without a word: a film written then, or a commit made off any branch, went with it.
    // Windows refuses the move while any program is in the folder, so a copy in use stays whole (N6). The aside's name
    // says which run set it aside and when, so an interrupted one is found at the next check (recoverAsides).
    const aside = asideName(row.folder)
    const guard = await guardCopyMove(sc.root, row.folder, aside, sgit)
    if (!guard) return keep(refused)
    const resumed = endingWhy(row, sc.root, ending)
    if (resumed) {
      await guard.finish(false)
      return keep(resumed)
    }
    try {
      await fs.promises.rename(row.folder, aside)
    } catch (e) {
      await guard.finish(false)
      return keep(`it is in use (${(e as NodeJS.ErrnoException).code ?? 'error'})`)
    }
    // The same commit, nothing uncommitted, nothing git ignores that can't be made again, no commit only it holds,
    // nothing new in its `.evani` since the checks began. If anything changed it goes back where it was and stays.
    const restore = async (reason: string): Promise<false> => {
      if (await returnAside(sc.root, aside, row.folder, sgit)) {
        await guard.finish(false)
        return keep(reason)
      }
      await guard.finish(true)
      // Not put back (a new folder took its name): git is told where it is at once, so git lists it as a working copy
      // there (never "prunable", so no prune can drop its entry), and Disk clean-up's next check shows it, to go only
      // on the owner's tick (recoverAsides). Its links are not put back: its own name is not its own now.
      const why = `${reason}; it is whole in ${aside}, listed for you to look at`
      noteNotRemoved({ root: sc.root }, noted, { note: clip(why, 120) })
      c.log(`file record: ${row.label}'s copy kept: ${why}`)
      return false
    }
    const changed = await changedAside(aside, w.head!, base, checkedFrom, sgit, true)
    if (changed) return restore(`${COPY_CHANGED_WHY} (${changed})`)
    const main = await rev(sc.root, `refs/heads/${sc.branch}`)
    if (!main || !await isAncestor(sc.root, w.head!, main)) return restore('its work is no longer confirmed in the main version')
    const resumedAside = endingWhy(row, sc.root, ending)
    if (resumedAside) return restore(resumedAside)
    // The removal note and hold belong to the original path. Keep Git's entry until the hold accepts it.
    try {
      await removeNoFollow(row.folder, undefined, undefined, aside, guard.fence)
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === HOLD_UNMADE) return restore(refused)
      if ((e as NodeJS.ErrnoException).code === HOLD_PARTIAL) {
        const back = await returnAside(sc.root, aside, row.folder, sgit)
        await guard.finish(true)
        const why = `Recovery incomplete in ${back ? row.folder : aside}. ${(e as Error).message}`
        noteNotRemoved({ root: sc.root }, noted, { part: true, note: why })
        if (back) relink()
        c.log(`file record: ${why}`)
        return false
      }
      await dropEntry(sc.root, admin, row.folder, sgit, guard.fence)
      await guard.finish(true)
      noteNotRemoved({ root: sc.root }, noted, { part: true, note: `what is left is in ${aside}` })
      c.log(`file record: ${row.label}'s copy was only partly removed (${(e as NodeJS.ErrnoException).code ?? 'error'}); what is left is in ${aside}`)
      return false
    }
    await dropEntry(sc.root, admin, row.folder, sgit, guard.fence)
    await guard.finish(true)
    return true
  }

  // A task that ended with a report: what's left in its copy is committed and submitted by Evani.App (design 7.1).
  async function autoSubmit(row: CopyRow, sc: { root: string; branch: string }, w: { changed: string[]; merging: boolean }, mode: CopyMode, ending: TaskEnding): Promise<SubmitOutcome | null> {
    if (w.merging) return null // a clash being resolved: the helper's own to finish
    const label = row.label || row.task
    if (mode !== 'on') {
      c.shadow?.({ step: 'copy', today: 'nothing', would: 'submit', task: row.task, files: w.changed.length })
      return null
    }
    if (w.changed.length) {
      await c.git(row.folder, ['add', '-A'])
      const ci = await c.git(row.folder, [...(await identity(sc.root)), 'commit', '-q', '-m', `Work in progress from ${label}`, '-m', 'Committed by Evani.App when its task ended, so its work could join the main version.'])
      if (ci.code !== 0 && !/nothing to commit/i.test(ci.stdout + ci.stderr)) { c.log(`file record: ${label}'s work not committed (${clip(ci.stderr, 120)})`); return null }
    }
    const head = await rev(row.folder, 'HEAD')
    if (!head) return null
    const id = `sub-${row.task.replace(/[^\w.-]+/g, '_')}-${head.slice(0, 12)}`
    if (row.submitted === id) return null // this very work was submitted already: its answer stands
    const rep = c.report?.(row)
    const who: Who = { agent: row.agent ?? `${row.project ?? ''}/copy`, project: row.project ?? '', role: 'helper', ...(row.job ? { job: row.job } : {}), task: row.task }
    if (endingWhy(row, sc.root, ending)) return null
    const out = await c.submit({ who, scope: row.scope, copy: row.folder, id, summary: rep?.summary || `Work from ${label}`, effects: rep?.effects ?? null, numbers: row.project ? c.numbers?.(row.project) : undefined, final: true })
    row.head = head
    // A passing reason (someone else holds a file, the record busy, the main folder busy: that one carries on by itself)
    // is tried again at the next look; an answer that needs the helper (a newer version to bring in, a look at what it
    // relies on, a clash) is final for this work and told to it once.
    const passing = out.status === 'waiting' || out.code === 'file-reserved' || out.code === 'unavailable'
    if (!passing) row.submitted = id
    save(row)
    c.event?.({ kind: 'copy.submitted', row, outcome: out, at: c.now() })
    if (out.status === 'refused' && !passing) c.sendBack?.(row, `[Evani.App · files] Your task's work in your copy (${row.folder}) did not join the main version when your task ended:\n${out.text}\nCarry on in the same copy, then call files_submit.`)
    return out
  }

  // A copy that stays, and why (said once).
  function hold(row: CopyRow, why: string, ending: TaskEnding): void {
    if (row.state === 'held' && row.why === why) return
    row.state = 'held'
    row.why = why
    row.endedAt = row.endedAt ?? c.now()
    save(row)
    c.event?.({ kind: 'copy.held', row, why, at: c.now() })
    c.log(`file record: ${row.label}'s copy kept: ${why} (task ${ending})`)
  }

  // One look at every copy: in use (nothing to do), ended (submit what's left, then tidy or keep), gone, or a branch
  // whose job was archived. `mode`: the switch; tidying a copy whose work is all in the main version runs whatever it says.
  async function sweep(mode: CopyMode): Promise<{ removed: number; held: number; submitted: number; gone: number; branches: number }> {
    const out = { removed: 0, held: 0, submitted: 0, gone: 0, branches: 0 }
    if (c.readOnly()) return out
    for (const r of q("SELECT * FROM copies WHERE state IN ('live', 'held', 'removed', 'gone')").all() as Row[]) {
      const row = rowOut(r)
      const sc = c.scopeRoot(row.scope)
      const key = `${row.scope}|${row.task}`
      if (!sc || making.has(key) || retiring.has(key)) continue
      retiring.add(key)
      try {
        if (row.state === 'removed' || row.state === 'gone') {
          // The branch stays until its job is archived (design 6.4), and then only if it is merged (git branch -d).
          if (row.job && c.jobArchived?.(row.job) === true) {
            const b = await rev(sc.root, `refs/heads/${row.branch}`)
            const main = await rev(sc.root, `refs/heads/${sc.branch}`)
            if (!b || (main && (await isAncestor(sc.root, b, main)) && (await c.git(sc.root, ['branch', '-d', row.branch])).code === 0)) {
              c.tx(() => q('DELETE FROM copies WHERE scope = ? AND task = ?').run(row.scope, row.task))
              index = null
              out.branches++
            }
          }
          continue
        }
        if (copyInRecovery(row.folder)) {
          hold(row, 'Recovery is incomplete. The copy cannot be submitted or tidied.', 'done')
          out.held++
          continue
        }
        if (!fs.existsSync(row.folder)) {
          row.state = 'gone'
          row.why = 'its folder was removed outside Evani.App; its committed work is on its branch'
          save(row)
          c.event?.({ kind: 'copy.gone', row, at: c.now() })
          out.gone++
          continue
        }
        const ending = c.taskEnding(row.task, row)
        if (!ending) {
          if (row.state === 'held') { row.state = 'live'; row.why = null; save(row) } // picked back up: in use again
          continue
        }
        let w = await workIn(row, sc)
        if (!w) continue
        if ((w.changed.length || w.unjoined) && (ending === 'done' || ending === 'done-with-notes') && !endingWhy(row, sc.root, ending)) {
          const o = await autoSubmit(row, sc, w, mode, ending)
          if (o) out.submitted++
          w = (await workIn(row, sc)) ?? w
        }
        if (!w.changed.length && !w.merging && !w.unjoined) {
          // A task that was stopped or did not finish keeps its copy as it left it (its temp files and notes with
          // it) until the owner lets go of it: he archives its thread himself, or marks it resolved. And a copy
          // holding files git ignores that can't be made again stays, whoever's it is. So does the copy of a task
          // that ended with a report while its thread is paused or on hold (threadWhy), and one holding a working
          // copy of a git project in its temp files, or temp files that are still new (scratchWhy), and one holding
          // a file git was told not to watch (unwatchedWhy). While removing by itself is switched off (tidyReady),
          // every finished copy stays.
          const kept = endingWhy(row, sc.root, ending) ?? (!tidyReady ? COPY_TIDY_OFF_WHY : (unwatchedWhy(w) ?? (await resultsWhy(row)) ?? (await scratchWhy(row, sc))))
          if (kept) {
            hold(row, kept, ending)
            out.held++
            continue
          }
          if (await removeCopy(row, sc, ending)) {
            row.state = 'removed'
            row.removedAt = c.now()
            row.endedAt = row.endedAt ?? c.now()
            row.why = null
            save(row)
            c.event?.({ kind: 'copy.removed', row, at: c.now() })
            c.log(`file record: ${row.label}'s copy tidied (its work is in the main version; branch ${row.branch} kept)`)
            out.removed++
          }
          continue
        }
        // Work that isn't in the main version: kept, whatever else happens (the owner's rule).
        const why = w.merging ? 'a merge in its copy is not finished' : w.changed.length ? `${w.changed.length} change${w.changed.length === 1 ? '' : 's'} not committed or not joined` : 'commits that have not joined the main version'
        hold(row, why, ending)
        out.held++
      } catch (e) {
        c.log(`file record: copy ${row.label} not looked at (${clip(String((e as Error)?.message ?? e), 120)})`)
      } finally {
        retiring.delete(key)
      }
    }
    return out
  }

  // ---- Start-up: a copy a crash left half made is finished or undone; a copy whose folder went is marked ----

  async function recover(): Promise<number> {
    if (c.readOnly()) return 0
    let n = 0
    const roots = new Set<string>()
    for (const r of q("SELECT * FROM copies WHERE state IN ('making', 'live', 'held')").all() as Row[]) {
      const row = rowOut(r)
      const sc = c.scopeRoot(row.scope)
      if (!sc) continue
      if (copyInRecovery(row.folder)) continue
      roots.add(sc.root)
      if (row.state === 'making') {
        const ok = fs.existsSync(row.folder) ? await usable(row, sc) : null
        if (ok) {
          for (const rel of await linksFor(sc.root)) { try { if (linkInto(row.folder, sc.root, rel)) row.links.push(rel) } catch { /* the copy works without it */ } }
          row.state = 'live'
          row.head = (await rev(row.folder, 'HEAD')) ?? row.head
          save(row)
          c.log(`file record: ${row.label}'s copy, half made when Evani.App stopped, finished`)
        } else {
          // Never made (or not usable): the row goes; a folder git doesn't know is left as it is.
          c.tx(() => q('DELETE FROM copies WHERE scope = ? AND task = ?').run(row.scope, row.task))
          index = null
          c.log(`file record: ${row.label}'s copy, half made when Evani.App stopped, undone`)
        }
        n++
      } else if (!fs.existsSync(row.folder)) {
        row.state = 'gone'
        row.why = 'its folder was removed outside Evani.App; its committed work is on its branch'
        save(row)
        n++
      } else if (!(await usable(row, sc))) c.log(`file record: ${row.label}'s copy at ${row.folder} is not a working git copy now; kept as it is`)
    }
    for (const root of roots) await pruneOwn(root)
    index = null
    return n
  }

  return {
    // A helper's start (design 6.1): its task's copy, found again (a pause, a restart, a crash: the same copy) or made
    // now, or why it works in place. "shadow": decided and logged, nothing made.
    async ensure(who: Who, scope: number, mode: CopyMode): Promise<CopyStart | null> {
      if (mode === 'off') return null
      const sc = c.scopeRoot(scope)
      if (c.readOnly()) return mode === 'on' ? inPlace('unavailable') : { kind: 'shadow', would: 'in place', why: 'unavailable' }
      if (!sc) return null
      // The shadow's answer: what "on" would have done, logged (names and counts only); nothing is made.
      const decided = (s: CopyStart): CopyStart => {
        if (mode === 'on') return s
        const would = s.kind === 'shadow' ? s.would : s.kind === 'copy' ? (s.made ? 'made' : 'found') : 'in place'
        const why = s.kind === 'in-place' ? s.why : s.kind === 'shadow' ? s.why : undefined
        c.shadow?.({ step: 'copy', today: 'in place', would, ...(why ? { why } : {}), project: who.project, role: who.role, engine: who.engine ?? null })
        return { kind: 'shadow', would, ...(why ? { why } : {}) }
      }
      if (who.role === 'orchestrator') return decided(inPlace('orchestrator'))
      if (sc.kind !== 'git') return decided(inPlace('plain'))
      if (!who.task) return decided(inPlace('no-task'))
      const key = `${scope}|${who.task}`
      if (retiring.has(key)) return decided({ ...inPlace('unavailable', 'Evani is checking this task’s working copy. Retry to use the same workspace.'), workspaceBlocked: true })
      const was = making.get(key)
      if (was) return decided(await was)
      const p = (async (): Promise<CopyStart> => {
        const had = rowOf(scope, who.task!)
        if (had && copyInRecovery(had.folder)) return inPlace('git', 'Recovery of this copy is incomplete')
        if (had && (had.state === 'live' || had.state === 'held')) {
          const ok = await usable(had, sc)
          if (ok) {
            if (mode === 'on') { had.agent = who.agent; had.usedAt = c.now(); if (had.state === 'held') { had.state = 'live'; had.why = null } save(had); c.event?.({ kind: 'copy.found', row: had, at: c.now() }) }
            return { kind: 'copy', row: had, made: false, resumed: true, main: sc.branch }
          }
        }
        if (mode !== 'on') {
          const snapshot = await rev(sc.root, `refs/heads/${sc.branch}`)
          if (!snapshot) return inPlace('git', `the main branch ${sc.branch} has no commit`)
          const fits = await room(sc.root, snapshot)
          return fits.ok ? { kind: 'shadow', would: 'made' } : inPlace(fits.why, fits.detail)
        }
        return make(who, scope, sc)
      })().finally(() => making.delete(key))
      making.set(key, p)
      return decided(await p)
    },

    byTask(task: string, scope?: number): CopyRow | null {
      if (c.readOnly()) return null
      const r = (scope === undefined
        ? q(`SELECT * FROM copies WHERE task = ? AND state IN ${OPEN} ORDER BY made_at DESC LIMIT 1`).get(task)
        : q(`SELECT * FROM copies WHERE task = ? AND scope = ? AND state IN ${OPEN} LIMIT 1`).get(task, scope)) as Row | undefined
      return r && !copyInRecovery(String(r.folder)) ? rowOut(r) : null
    },
    row(scope: number, task: string) {
      const row = rowOf(scope, task)
      return row && !copyInRecovery(row.folder) ? row : null
    },

    // The copy a path is in (the step hooks map a copy's file to the main version's: design 5.2), from memory.
    at(abs: string): { row: CopyRow; rel: string } | null {
      const list = idx()
      if (!list.length) return null
      const a = canon(abs)
      for (const e of list) {
        if (a === e.canon) return { row: e.row, rel: '' }
        if (a.startsWith(`${e.canon}/`)) return { row: e.row, rel: a.slice(e.canon.length + 1) }
      }
      return null
    },
    // Is this folder an Evani.App copy (never a folder record of its own: its files are the main version's)?
    isCopyRoot(abs: string): boolean {
      const a = canon(abs)
      return idx().some((e) => e.canon === a)
    },
    list(scope?: number): CopyRow[] {
      if (c.readOnly()) return []
      return ((scope === undefined ? q('SELECT * FROM copies ORDER BY made_at').all() : q('SELECT * FROM copies WHERE scope = ? ORDER BY made_at').all(scope)) as Row[]).map(rowOut)
    },
    usage(): { copies: number; bytes: number } {
      if (c.readOnly()) return { copies: 0, bytes: 0 }
      const r = q(`SELECT COUNT(*) AS n, COALESCE(SUM(bytes), 0) AS b FROM copies WHERE state IN ${OPEN}`).get() as Row
      return { copies: Number(r.n), bytes: Number(r.b) }
    },

    // files_update (design 6.3): the main version merged into the copy by git. A clash stays in the copy for the helper.
    async update(who: Who, o: { abort?: boolean } = {}): Promise<{ status: 'updated' | 'current' | 'conflict' | 'aborted' | 'uncommitted' | 'merging' | 'no-copy'; text: string; files?: string[]; base?: string; folder?: string }> {
      const row = who.task ? this.byTask(who.task) : null
      const sc = row ? c.scopeRoot(row.scope) : null
      if (!row || !sc || !fs.existsSync(row.folder)) return { status: 'no-copy', text: updateWords({ status: 'no-copy', main: sc?.branch ?? 'main' }) }
      const say = (status: Parameters<typeof updateWords>[0]['status'], more: { files?: string[]; base?: string } = {}) => ({ status, text: updateWords({ status, main: sc.branch, ...more }), folder: row.folder, ...more })
      if (o.abort) {
        if (!merging(row.folder)) return say('current')
        await c.git(row.folder, ['merge', '--abort'])
        return say('aborted')
      }
      if (merging(row.folder)) return say('merging')
      const st = parseStatus((await c.git(row.folder, ['status', '--porcelain=v2', '-z', '--untracked-files=no'])).stdout).map((s) => s.path).filter((p) => !row.links.includes(p))
      if (st.length) return say('uncommitted', { files: st })
      const main = await rev(sc.root, `refs/heads/${sc.branch}`)
      if (!main) return say('current')
      const head = await rev(row.folder, 'HEAD')
      if (head && (await isAncestor(sc.root, main, head))) return say('current', { base: main })
      const m = await c.git(row.folder, [...(await identity(sc.root)), 'merge', '--no-edit', '-q', `refs/heads/${sc.branch}`])
      if (m.code !== 0) {
        const files = (await c.git(row.folder, ['diff', '--name-only', '--diff-filter=U'])).stdout.split('\n').map((l) => l.trim()).filter(Boolean)
        if (merging(row.folder)) return say('conflict', { files })
        return { status: 'uncommitted', text: `git could not bring the main version into your copy (${clip(m.stderr || m.stdout, 160)}). Nothing in the main version changed.`, folder: row.folder }
      }
      row.base = main
      row.head = await rev(row.folder, 'HEAD')
      row.usedAt = c.now()
      save(row)
      return say('updated', { base: main })
    },

    sweep,
    recover,
    // Tests and support.
    workIn: async (row: CopyRow) => { const sc = c.scopeRoot(row.scope); return sc ? workIn(row, sc) : null },
    forget(): void { index = null }
  }
}
