import { app } from 'electron'
import fs from 'node:fs'
import path from 'node:path'
import { dataGuardHook } from './dataGuard'
import { keyDecisionFor, keyDecisionForAsync } from './keyFolderGate'
import { findProject } from './store'
import { createFileDigestCache } from './fileDigestCacheCore'
import { worktreesOf, worktreesOfAsync } from './workFolders'
import { worktreeHomes } from './worktreeHomesCore'
import { mergedCheck } from './mergedCommitCore'
import { createMergedMemo } from './promptStageMergedCore'
import type { AgentRun } from '../shared/types'

// A file's scope and permission checks, and where it really is, are remembered for
// CHECK_MS: the prompt stage views ask for the same files many times over each time
// they're rebuilt (lag fix, 2026-10-22). Its content is always checked afresh: an
// unchanged file isn't read and hashed again (fileDigestCacheCore.ts).
// 30 s, not 2 s: the views are rebuilt every few seconds while agents work (each activity change),
// so a 2 s memory had always run out by the next rebuild, and every rebuild ran the scope, data and
// keys-folder checks again for every file (about 1,200 checks, ~0.4 s of the main process for the
// Evani.App project alone, on every rebuild; lag fix, 2026-10-23). Only the fingerprint is taken
// under it, from the real path checked then: a file's content is still checked on every call.
export const CHECK_MS = 30_000
// Not all at once (lag fix, 2026-10-24: the owner's "short freeze every 20 seconds"). Every file of a
// rebuild was checked in the same moment, so every answer ran out in the same moment too, and the next
// rebuild after that checked them all again in one go: 600-1,500 files at ~1-2 ms each (the keys-folder
// check finds the keys folder on disk each time), a 1-3 s stall of the main process every ~32 s
// (health.log, 0.2.10 on). Now each answer lives CHECK_MS plus a random share of CHECK_SPREAD_MS, so
// they run out spread over that stretch; at most RECHECKS_PER_TURN known files are checked again in one
// turn of the event loop (one rebuild), the rest keep their last answer and are checked a share per turn
// right after (drainRechecks); and no
// answer is kept past STALE_LIMIT_MS whatever the budget. A file never checked before is always checked.
export const CHECK_SPREAD_MS = 30_000
export const RECHECKS_PER_TURN = 16
export const STALE_LIMIT_MS = 10 * 60_000
// A refusal (outside the folder, a protected file, a file since deleted) is remembered the same way:
// old threads list many such files, and checking them again (a throw each) on every view rebuild
// was most of the views' cost (lag fix, 2026-10-22). Refused again, the same way, within CHECK_MS.
// `recorded`: a file of a removed worktree, read as its merged copy `real` in the project folder (worktreeHomesCore.ts);
// its artifact keeps the path its run recorded and says where it is read (PromptStageArtifact.at).
type Checked = { at: number; due: number } & ({ real: string; recorded?: string } | { refused: Error })
const checked = new Map<string, Checked>()
const digests = createFileDigestCache()
// Room for every project's files (lag fix, 2026-10-26): at 5,000 the owner's 13 projects' files pushed
// each other out, and "a file never checked before is always checked" then checked a whole project
// again in one rebuild.
export const CHECKED_MAX = 50_000
// The bounded evidence size (promptArtifact): bigger files are refused, never read.
export const MAX_EVIDENCE_BYTES = 16 * 1024 * 1024

// Re-checks left in this turn of the event loop (refilled on the next turn).
let rechecks = 0
let refillQueued = false
function mayRecheck(): boolean {
  if (rechecks >= RECHECKS_PER_TURN) return false
  rechecks++
  if (!refillQueued) {
    refillQueued = true
    setImmediate(() => {
      rechecks = 0
      refillQueued = false
    })
  }
  return true
}

// The project's own git worktrees (workFolders.ts worktreesOf), read at most every WORKTREES_MS per project and only
// for a file outside the project folder. A helper works in its own worktree outside the project folder
// (%LOCALAPPDATA%\Evani.App-dev\<checkout>\wt-…): its changed files were refused here, so they had no fingerprint, and
// Evani.App's own re-run of its check (gate_recheck) read as "its files changed while it ran" every time
// (the lean-memory job, 2026-11-09; tests/promptStagesRuntime.test.mjs). They get the same scope and permission checks,
// against their worktree.
// Timed from when the read ends, not when it began (lag fix, 2026-11-17): with 225 worktrees a read is 225 file reads and
// ~450 real-path lookups, ~50 ms on a quiet disk but many seconds on a saturated one; timed from its start, a read slower
// than WORKTREES_MS was out of date the moment it ended, so the very next file of the same view read the list again, and
// again (health.log 2026-11-16 22:52Z: the main process held 84 s inside checkedPath, worktreesOf and realpathSync).
// Once a list is known it is refreshed off the main thread (PC freezes, 2026-11-18): the kept list answers meanwhile,
// so only a project's very first read blocks (a list older than WORKTREES_MS is at most one refresh out of date).
const WORKTREES_MS = 30_000
const trees = new Map<string, { at: number; roots: string[]; refreshing?: boolean }>()
function worktreeRoots(projectPath: string): string[] {
  const hit = trees.get(projectPath)
  if (hit && Date.now() - hit.at < WORKTREES_MS) return hit.roots
  if (hit) {
    if (!hit.refreshing) {
      hit.refreshing = true
      void worktreesOfAsync(projectPath)
        .then((list) => Promise.all(list.map((t) => fs.promises.realpath(t).catch(() => null))))
        .then((real) => { trees.set(projectPath, { at: Date.now(), roots: real.filter((r): r is string => !!r) }) })
        .catch(() => { hit.refreshing = false })
    }
    return hit.roots
  }
  const roots: string[] = []
  for (const t of worktreesOf(projectPath)) {
    try { roots.push(fs.realpathSync(t)) } catch { /* gone: not a root */ }
  }
  trees.set(projectPath, { at: Date.now(), roots })
  return roots
}
const within = (root: string, name: string) => { const rel = path.relative(root, name); return !!rel && !rel.startsWith('..') && !path.isAbsolute(rel) }

// The kept worktree list is up to WORKTREES_MS old: a worktree removed since (by its helper after its merge, or by Disk
// clean-up, which removes many at once) still read as there, every read of its files failed, and each one was named as
// "can't be read now … removed after its merge" (2026-12-10: seven finished, merged jobs flagged "delivery blocked" while
// Disk clean-up removed old work folders). So the one listed worktree that holds a file is looked for on disk (at most
// every ROOT_LOOK_MS each), and one that is gone is taken for removed at once.
export const ROOT_LOOK_MS = 5000
const ROOT_LOOKS_MAX = 2000
const rootLooks = new Map<string, { at: number; there: boolean }>()
function rootThere(root: string): boolean {
  const now = Date.now(), hit = rootLooks.get(root)
  if (hit && now - hit.at < ROOT_LOOK_MS) return hit.there
  const there = fs.existsSync(root)
  if (rootLooks.size >= ROOT_LOOKS_MAX) rootLooks.clear()
  rootLooks.set(root, { at: now, there })
  return there
}
// Index each worktree snapshot once. Review views can resolve thousands of journal paths, and
// comparing every path with every listed worktree blocks the main process on a large project.
const rootsByPath = new WeakMap<string[], Map<string, string>>()
const rootKey = (name: string): string => path.sep === '\\' ? name.toLowerCase() : name
function presentFor(roots: string[], file: string): string[] {
  let index = rootsByPath.get(roots)
  if (!index) {
    index = new Map(roots.map((root) => [rootKey(path.resolve(root)), root]))
    rootsByPath.set(roots, index)
  }
  const present: string[] = []
  for (let folder = path.dirname(file);;) {
    const root = index.get(rootKey(folder))
    if (root && within(root, file) && rootThere(root)) present.push(root)
    const parent = path.dirname(folder)
    if (folder === parent) return present
    folder = parent
  }
}

// Kept between starts: the project worktrees Evani.App saw git list (worktreeHomesCore.ts), so a removed one's files are
// still found as their merged copies after a restart.
const homesFile = (): string | null => {
  try {
    return path.join(app.getPath('userData'), 'worktree-homes.json')
  } catch {
    return null
  }
}
if (homesFile()) {
  worktreeHomes.useStore({
    load: () => { const f = homesFile(); return f ? JSON.parse(fs.readFileSync(f, 'utf8')) : undefined },
    save: (data) => {
      const f = homesFile()
      if (!f) return
      const temp = `${f}.${process.pid}.tmp`
      void fs.promises.writeFile(temp, JSON.stringify(data)).then(() => fs.promises.rename(temp, f)).catch(() => fs.promises.rm(temp, { force: true }).catch(() => {}))
    }
  })
}

// The project folder's real path, looked up at most every WORKTREES_MS (worktreeFileHome runs per journal entry).
// Refreshed off the main thread once known, like the worktree list.
const projectReal = new Map<string, { at: number; real: string; refreshing?: boolean }>()
function realProject(projectId: string): string {
  const hit = projectReal.get(projectId)
  if (hit && Date.now() - hit.at < WORKTREES_MS) return hit.real
  if (hit) {
    if (!hit.refreshing) {
      hit.refreshing = true
      void fs.promises.realpath(findProject(projectId).path)
        .then((real) => { projectReal.set(projectId, { at: Date.now(), real }) })
        .catch(() => { projectReal.delete(projectId) })
    }
    return hit.real
  }
  const real = fs.realpathSync(findProject(projectId).path)
  projectReal.set(projectId, { at: Date.now(), real })
  return real
}

// A file in one of the project's worktrees, there now or removed since (worktreeHomesCore.ts): the same file in the project
// folder, its merged copy. Undefined for a file of the project folder itself or of no worktree of this project. Used to
// tell a project's missing file from an unrelated one, and to see writes to a worktree's copy as writes to that file.
// Kept per project while nothing it depends on has changed: the project's real path, its worktree list (the array itself,
// replaced at each refresh, at most every WORKTREES_MS), the worktrees Evani.App remembers (worktreeHomes.version) and a
// time limit of WORKTREES_MS (a removed worktree's folder is looked for on disk, worktreeHomesCore.ts). A request's review
// view asks this once per edit-journal entry since the review began, thousands of times, on every refresh. Working each out
// again kept Evani.App's main process busy 5-25 s at a time (2026-11-22, during a live stream: its phone camera froze each
// time, and the stream's encoder was stopped four times as if it had hung). A file whose answer is 'none' is kept too.
export const HOME_MEMO_MAX = 20_000
interface HomeMemo { project: string; roots: string[]; version: number; at: number; homes: Map<string, string | undefined> }
const homeMemo = new Map<string, HomeMemo>()
export function worktreeFileHome(projectId: string, file: string): string | undefined {
  try {
    const project = realProject(projectId)
    const roots = worktreeRoots(project)
    const version = worktreeHomes.version
    const now = Date.now()
    let memo = homeMemo.get(projectId)
    if (!memo || memo.project !== project || memo.roots !== roots || memo.version !== version || now - memo.at >= WORKTREES_MS) {
      memo = { project, roots, version, at: now, homes: new Map() }
      homeMemo.set(projectId, memo)
    }
    if (memo.homes.has(file)) return memo.homes.get(file)
    const asked = path.resolve(project, file)
    const home = within(project, asked) ? undefined : worktreeHomes.homeOf(project, asked, presentFor(roots, asked))?.home
    if (memo.homes.size >= HOME_MEMO_MAX) memo.homes.clear() // full: started again, never grown past the cap
    memo.homes.set(file, home)
    return home
  } catch {
    return undefined
  }
}

// The same, with the worktree that held it and whether it is still there (gate_recheck's branch basis,
// orchestratorUnstickCore.ts committedBasis, names the removed side copy and looks for the merge that carried it).
export function worktreeFileOrigin(projectId: string, file: string): { home: string; root: string; live: boolean } | undefined {
  try {
    const project = realProject(projectId)
    const asked = path.resolve(project, file)
    if (within(project, asked)) return undefined
    const h = worktreeHomes.homeOf(project, asked, presentFor(worktreeRoots(project), asked))
    return h ? { home: h.home, root: h.root, live: h.live } : undefined
  } catch {
    return undefined
  }
}

// A file of one of the project's worktrees that is really gone (promptStagesRuntimeCore.ts d.lost): its worktree isn't on
// disk any more and its merged copy isn't in the project folder. One whose worktree is still there, or whose copy is,
// failed to read only for a moment (an answer remembered from before a removal) or for another reason, never "lost".
export function worktreeFileLost(projectId: string, file: string): boolean {
  try {
    const project = realProject(projectId)
    const asked = path.resolve(project, file)
    if (within(project, asked)) return false
    const h = worktreeHomes.homeOf(project, asked, presentFor(worktreeRoots(project), asked))
    return !!h && !h.live && !rootThere(h.root) && !fs.existsSync(h.home)
  } catch {
    return false
  }
}

// The project folder's real path is the remembered one (realProject), not a lookup on disk per file.
// Where `file` is read from and the checks it must pass; `allowed` throws for a name it may not read, given the
// keys-folder answer (keyAsk: the step would need a card).
function placeOf(projectId: string, file: string): { folder: string; target: string; moved?: { home: string; recorded: string } } {
  const project = realProject(projectId)
  const asked = path.resolve(project, file)
  // The project folder, or (a file outside it) the project's own worktree that holds it, the deepest one.
  // (A listed worktree that holds it but is gone from disk counts as removed: presentFor.)
  const inProject = within(project, asked)
  const roots = inProject ? [] : presentFor(worktreeRoots(project), asked)
  const live = roots[0]
  // Outside both: a file of one of its worktrees that was removed (its work merged) is read as its merged copy in the
  // project folder, with the project folder's own checks below. Any other path stays refused.
  const gone = !inProject && !live ? worktreeHomes.homeOf(project, asked, roots) : undefined
  const moved = gone && !gone.live ? gone : undefined
  const folder = live ?? project
  const target = moved ? moved.home : path.resolve(folder, file)
  return { folder, target, ...(moved ? { moved: { home: moved.home, recorded: moved.recorded } } : {}) }
}
// The scope and data checks (no disk look for a read), then whether the keys-folder rule would ask (keyAsk).
function scopeAllowed(projectId: string, folder: string, name: string): { file_path: string } {
  const rel = path.relative(folder, name)
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel) || /(?:^|[\\/])(?:\.env(?:\..*)?|\.codex|\.git|id_rsa|id_ed25519|\.npmrc|\.netrc)(?:[\\/]|$)|\.(?:key|pem|pfx|p12|p8)$/i.test(rel)) throw Error('Artifact is outside the permitted source scope.')
  const input = { file_path: name }
  const guard = dataGuardHook(projectId, { hook_event_name: 'PreToolUse', tool_name: 'Read', tool_input: input, cwd: folder }, folder) as any
  if (guard.hookSpecificOutput?.permissionDecision) throw Error('Artifact read requires an existing permission.')
  return input
}
const NEEDS_PERMISSION = 'Artifact read requires an existing permission.'
function checkedPath(projectId: string, file: string): { real: string; recorded?: string } {
  const { folder, target, moved } = placeOf(projectId, file)
  const allowed = (name: string) => {
    if (keyDecisionFor(projectId, 'Read', scopeAllowed(projectId, folder, name), folder).ask) throw Error(NEEDS_PERMISSION)
  }
  allowed(target)
  const real = fs.realpathSync(target)
  // The same path again (no link on the way, the usual case) gets the same answer: checked once.
  if (real !== target) allowed(real)
  return moved ? { real, recorded: moved.recorded } : { real }
}
// The same answer with its disk looks off the main thread (the real path, and the keys-folder rule's own looks:
// keyDecisionForAsync). The background rechecks and the warm-up use it (21 Nov 2026, scripts/load-stall-check.mjs:
// their sync looks were a share of every stall over 0.5 s while the drive was busy).
async function checkedPathAsync(projectId: string, file: string): Promise<{ real: string; recorded?: string }> {
  const { folder, target, moved } = placeOf(projectId, file)
  const allowed = async (name: string) => {
    if ((await keyDecisionForAsync(projectId, 'Read', scopeAllowed(projectId, folder, name), folder)).ask) throw Error(NEEDS_PERMISSION)
  }
  await allowed(target)
  const real = await fs.promises.realpath(target)
  if (real !== target) await allowed(real)
  return moved ? { real, recorded: moved.recorded } : { real }
}

function keep(key: string, hit: Checked, now: number): Checked {
  checked.delete(key)
  checked.set(key, hit)
  if (checked.size > CHECKED_MAX) for (const [k, v] of checked) if (now >= v.due || checked.size > CHECKED_MAX) checked.delete(k)
  return hit
}
const refusalOf = (e: unknown): Error => (e instanceof Error ? e : Error(String(e)))
function recheck(key: string, projectId: string, file: string): Checked {
  const now = Date.now(), due = now + CHECK_MS + Math.floor(Math.random() * CHECK_SPREAD_MS)
  let hit: Checked
  try {
    hit = { at: now, due, ...checkedPath(projectId, file) }
  } catch (e) {
    hit = { at: now, due, refused: refusalOf(e) }
  }
  return keep(key, hit, now)
}
// recheck off the main thread. An answer a sync check gave while this one ran (a newer one) is kept, not replaced.
async function recheckAsync(key: string, projectId: string, file: string): Promise<Checked> {
  const began = Date.now()
  let found: { real: string; recorded?: string } | { refused: Error }
  try {
    found = await checkedPathAsync(projectId, file)
  } catch (e) {
    found = { refused: refusalOf(e) }
  }
  const newer = checked.get(key)
  if (newer && newer.at > began) return newer
  const now = Date.now()
  return keep(key, { at: now, due: now + CHECK_MS + Math.floor(Math.random() * CHECK_SPREAD_MS), ...found } as Checked, now)
}

// Due answers a rebuild had no share left for are checked between other work (lag fix, 2026-10-24): left for later
// rebuilds alone, a project whose views are rebuilt only every few seconds fell behind (600-1,500 files coming due
// every ~45 s, 16 a rebuild), until the answers passed STALE_LIMIT_MS together and one rebuild checked them all again:
// the same 1-2 s stall, every ~10 min. Checked off the main thread, RECHECK_LOOKS at a time (recheckAsync).
export const RECHECK_LOOKS = 4
const pending = new Map<string, { projectId: string; file: string }>()
let draining = 0
function queueRecheck(key: string, projectId: string, file: string): void {
  pending.set(key, { projectId, file })
  while (draining < RECHECK_LOOKS && pending.size > draining) { draining++; void drainRechecks() }
}
async function drainRechecks(): Promise<void> {
  try {
    for (;;) {
      const next = pending.entries().next()
      if (next.done) return
      const [key, { projectId, file }] = next.value
      pending.delete(key)
      const hit = checked.get(key)
      // Checked meanwhile (a rebuild's own share, past the limit) or forgotten: nothing to do.
      if (!hit || Date.now() < hit.due) continue
      await recheckAsync(key, projectId, file)
    }
  } catch {
    // A check's own failure is its refusal (recheckAsync); nothing else here throws.
  } finally {
    draining--
  }
}
// Tests: resolves once no background recheck is waiting or running.
export async function rechecksSettled(): Promise<void> {
  while (pending.size || draining) await new Promise<void>((resolve) => setImmediate(resolve))
}

// A checked answer read in one of the project's worktrees (not the project folder, not a removed one's merged copy): when
// it can't be found there any more, its worktree may have been removed since. Checked again once: the new answer is its
// merged copy, or a refusal that is remembered (so a file truly gone costs one look, not one per call).
function movedAway(projectId: string, hit: { real: string; recorded?: string }): boolean {
  if (hit.recorded) return false
  try {
    return !within(realProject(projectId), hit.real)
  } catch {
    return false
  }
}

// Whether a finished task's work is merged into the project folder's branch (promptStageMergedCore.ts): looked up off the
// main thread, made on first use; once it is known the project's lists are built again (onViewFilesChanged).
let mergedMemo: ReturnType<typeof createMergedMemo> | undefined
export function worktreeFileMerged(projectId: string, run: AgentRun, report: string): boolean | undefined {
  mergedMemo ??= createMergedMemo({
    proof: (folder, text, startedAt) => mergedCheck.proof(folder, text, startedAt),
    folder: (p) => findProject(p).path,
    changed: (p) => { for (const fn of viewListeners) { try { fn([p]) } catch { /* a listener's own problem */ } } }
  })
  return mergedMemo(projectId, run, report)
}

// Metadata collection for a worker's submitted scope. It confers no read grant.
export function promptArtifact(projectId: string, file: string) {
  const key = `${projectId}\0${file}`, now = Date.now()
  let hit = checked.get(key)
  if (!hit || (now >= hit.due && (now - hit.at > STALE_LIMIT_MS || mayRecheck()))) hit = recheck(key, projectId, file)
  else if (now >= hit.due) queueRecheck(key, projectId, file)
  if ('refused' in hit) throw hit.refused
  let stat: fs.Stats
  try {
    stat = fs.statSync(hit.real)
  } catch (e) {
    // Remembered where its worktree was, and that worktree is gone now (removed after its merge): looked for again at
    // once, so it is read as its merged copy, instead of failing until the remembered answer runs out.
    if (!movedAway(projectId, hit)) throw e
    for (const root of rootLooks.keys()) if (within(root, hit.real)) rootLooks.delete(root) // looked for on disk again
    hit = recheck(key, projectId, file)
    if ('refused' in hit) throw hit.refused
    stat = fs.statSync(hit.real)
  }
  if (!stat.isFile() || stat.size > MAX_EVIDENCE_BYTES) throw Error('Artifact exceeds the bounded evidence size.')
  // A removed worktree's file keeps the path its run recorded; `at` is where it is read (its merged copy).
  return { path: hit.recorded ?? hit.real, digest: digests.digest(hit.real, stat), ...(hit.recorded ? { at: hit.real } : {}) }
}

// ---- A list of views reads no file on the main thread (PC freezes, 2026-11-18) ----
// promptArtifact stats every file on each call and reads a changed one there and then. The sent-message list calls it
// for every file of every kept task (thousands for a busy project), rebuilt on every tool call of every helper: on a
// saturated disk one view held the main process for seconds (the owner's reports, 15-17 Nov: "sent-message views"
// 2.6-5.6 s, several times a minute). For a list, the answer is the file's last checked place and its last verified
// fingerprint; the file is verified off the main thread (a stat, a read only when it changed), at most once every
// VIEW_VERIFY_MS, and a fingerprint that moved (or a file gone or grown too big) tells the projects that use it
// (onViewFilesChanged), which build their list again with the new answer. A file never checked or fingerprinted yet
// (rare: warmPromptArtifacts does them before a build) goes the full way, as before. Reviews, checks and every
// other caller keep promptArtifact itself: they decide on the file as it is now.
export const VIEW_VERIFY_MS = 1000
export const VIEW_VERIFY_READS = 4
const viewUsers = new Map<string, Set<string>>() // real path -> projects whose lists use it, waiting to be verified
const viewVerified = new Map<string, number>() // real path -> when it was last verified
const VIEW_VERIFIED_MAX = 50_000
const viewListeners = new Set<(projectIds: string[]) => void>()
let viewVerifying = 0
export function onViewFilesChanged(fn: (projectIds: string[]) => void): () => void {
  viewListeners.add(fn)
  return () => viewListeners.delete(fn)
}
function queueViewVerify(real: string, projectId: string): void {
  const users = viewUsers.get(real)
  if (users) { users.add(projectId); return }
  if (Date.now() - (viewVerified.get(real) ?? -Infinity) < VIEW_VERIFY_MS) return
  viewUsers.set(real, new Set([projectId]))
  while (viewVerifying < VIEW_VERIFY_READS) { viewVerifying++; void verifyViewFiles() }
}
async function verifyViewFiles(): Promise<void> {
  try {
    for (;;) {
      const next = viewUsers.keys().next()
      if (next.done) return
      const real = next.value
      const projects = viewUsers.get(real)!
      const before = digests.peek(real)
      const after = await digests.digestAsync(real, MAX_EVIDENCE_BYTES)
      viewUsers.delete(real)
      viewVerified.delete(real)
      viewVerified.set(real, Date.now())
      if (viewVerified.size > VIEW_VERIFIED_MAX) viewVerified.delete(viewVerified.keys().next().value!)
      // Readable again: a list's remembered refusal (promptArtifactForView) gives way to the full answer.
      if (after !== undefined) viewRefused.delete(real)
      if (after === before) continue
      // Gone, too big, or changed while it was read: forgotten, so the next answer is taken in full (and refused, if so).
      if (after === undefined) digests.forget(real)
      const ids = [...projects]
      for (const fn of viewListeners) { try { fn(ids) } catch { /* a listener's own problem */ } }
    }
  } finally {
    viewVerifying--
  }
}
// A checked file with no fingerprint (gone since, or grown over MAX_EVIDENCE_BYTES: verifyViewFiles forgets those) went
// the full way on every list build, a stat on the main thread each time, for as long as its check stood (19 Nov 2026:
// "sent-message views" ~450-660 ms each on a busy disk). The list's answer is now remembered with the reason the full
// way gave, and the file is verified off the main thread like any other; once it can be fingerprinted again, its
// projects' lists are built again (onViewFilesChanged) and the remembered answer is dropped.
const viewRefused = new Map<string, Error>() // real path -> why the list's last full answer for it was refused
export function promptArtifactForView(projectId: string, file: string) {
  const key = `${projectId}\0${file}`
  const hit = checked.get(key)
  if (!hit) return promptArtifact(projectId, file)
  // Due again: checked between other work, never here (drainRechecks).
  if (Date.now() >= hit.due) queueRecheck(key, projectId, file)
  if ('refused' in hit) throw hit.refused
  const digest = digests.peek(hit.real)
  if (digest === undefined) {
    const known = viewRefused.get(hit.real)
    // (One read in a worktree goes the full way instead: removed since, it is found as its merged copy: movedAway.)
    if (known && !movedAway(projectId, hit)) { queueViewVerify(hit.real, projectId); throw known }
    try {
      return promptArtifact(projectId, file)
    } catch (e) {
      viewRefused.set(hit.real, e instanceof Error ? e : Error(String(e)))
      if (viewRefused.size > VIEW_VERIFIED_MAX) viewRefused.delete(viewRefused.keys().next().value!)
      throw e
    }
  }
  queueViewVerify(hit.real, projectId)
  return { path: hit.recorded ?? hit.real, digest, ...(hit.recorded ? { at: hit.real } : {}) }
}

// ---- Ready before a list build (lag fix, 2026-10-26) ----
// The sent-message list asks promptArtifact for every file every kept task touched (thousands for a busy
// project). Right after a start nothing is checked or fingerprinted yet, so its first build per project
// checked and read them all in one go on the main process: 5-7 s freezes in the owner's first quarter hour
// (health.log), 14-18 s on a test copy with the same amount of data (scripts/startup-stall-check.mjs).
// This does the same work first, without holding anything up: the scope, data and keys-folder checks a few
// milliseconds at a time with a turn of the event loop in between, and the files never fingerprinted yet
// read off the main thread, WARM_READS at a time. The build then finds them checked and known (a file
// that changed since is still read again by promptArtifact, as before: one at a time, as they change).
// Nothing is decided here: an answer is the same one promptArtifact would have come to.
export const WARM_SLICE_MS = 8
export const WARM_READS = 4
export const WARM_CHECKS = 8
const warming = new Map<string, Promise<void>>()
const nextTurn = () => new Promise<void>((resolve) => setImmediate(resolve))

export function warmPromptArtifacts(projectId: string, files: Iterable<string>): Promise<void> {
  const running = warming.get(projectId)
  if (running) return running
  const job = warm(projectId, [...new Set(files)]).finally(() => warming.delete(projectId))
  warming.set(projectId, job)
  return job
}

// The fingerprints, kept between starts (userData/file-digests.json; fileDigestCacheCore.ts entries and
// restore): after a start or an update the warm-up then only checks the files and reads those that
// changed, instead of reading every file of every project again. Read once, before the first warm-up;
// written off the main thread DIGESTS_SAVE_MS after a warm-up brought something new, and once more as
// Evani.App exits. Best effort: a file that can't be read or written just means fingerprints are taken again.
export const DIGESTS_SAVE_MS = 5000
const digestFile = (): string | null => {
  try {
    return path.join(app.getPath('userData'), 'file-digests.json')
  } catch {
    return null
  }
}
let digestsLoaded: Promise<void> | null = null
function loadDigests(): Promise<void> {
  const file = digestFile()
  digestsLoaded ??= file
    ? fs.promises.readFile(file, 'utf8').then((text) => {
        const saved = JSON.parse(text)
        if (saved?.version === 1) digests.restore(saved.entries)
      }).catch(() => {})
    : Promise.resolve()
  return digestsLoaded
}
let savedChanges = 0
let saveTimer: ReturnType<typeof setTimeout> | undefined
function saveDigestsSoon(): void {
  if (saveTimer || digests.changes() === savedChanges || !digestFile()) return
  saveTimer = setTimeout(() => {
    saveTimer = undefined
    const file = digestFile()
    if (!file) return
    const changes = digests.changes()
    const text = JSON.stringify({ version: 1, entries: digests.entries() })
    const temp = `${file}.${process.pid}.tmp`
    void fs.promises.writeFile(temp, text)
      .then(() => fs.promises.rename(temp, file))
      .then(() => { savedChanges = changes })
      .catch(() => fs.promises.rm(temp, { force: true }).catch(() => {}))
  }, DIGESTS_SAVE_MS)
  saveTimer.unref?.()
}
// As Evani.App exits: whatever is new since the last save (a few MB at most, written once).
function saveDigestsNow(): void {
  const file = digestFile()
  if (!file || !digestsLoaded || digests.changes() === savedChanges) return
  try {
    fs.writeFileSync(`${file}.${process.pid}.tmp`, JSON.stringify({ version: 1, entries: digests.entries() }))
    fs.renameSync(`${file}.${process.pid}.tmp`, file)
  } catch {
    // Taken again next time.
  }
}
if (typeof process !== 'undefined' && typeof process.on === 'function') process.on('exit', saveDigestsNow)

// Projects whose remembered fingerprints were confirmed in this run (a stat each, off the main thread):
// the first warm-up of a project after a start looks at every file, a later one only at new files
// (one that changes later is read again by promptArtifact itself, as before).
const confirmed = new Set<string>()

async function warm(projectId: string, files: string[]): Promise<void> {
  await loadDigests()
  const confirm = !confirmed.has(projectId)
  const unread: string[] = []
  let sliceFrom = Date.now()
  let at = 0
  // Missing or due: checked now, so the build doesn't (its own budget then has nothing to do). Off the main thread
  // (recheckAsync), WARM_CHECKS at a time; the in-memory work between still yields every WARM_SLICE_MS.
  const checker = async (): Promise<void> => {
    while (at < files.length) {
      const file = files[at++]
      const key = `${projectId}\0${file}`
      let hit = checked.get(key)
      if (!hit || Date.now() >= hit.due) hit = await recheckAsync(key, projectId, file)
      if (!('refused' in hit) && (confirm || !digests.has(hit.real))) unread.push(hit.real)
      if (Date.now() - sliceFrom >= WARM_SLICE_MS) {
        await nextTurn()
        sliceFrom = Date.now()
      }
    }
  }
  await Promise.all(Array.from({ length: WARM_CHECKS }, checker))
  const queue = [...new Set(unread)]
  let next = 0
  const reader = async () => {
    while (next < queue.length) await digests.digestAsync(queue[next++], MAX_EVIDENCE_BYTES)
  }
  await Promise.all(Array.from({ length: WARM_READS }, reader))
  confirmed.add(projectId)
  saveDigestsSoon()
}
