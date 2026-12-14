// The orchestrator's two unstick tools (ORCH-29): gate_recheck and thread_fix_state. Pure: every decision and
// every word of the answers and the thread's log is worked out here from the facts passed in
// (tests/orchestratorUnstick.test.mjs); orchestratorUnstick.ts runs the check and applies the changes.
//
//   gate_recheck      Evani.App itself re-runs the project's own check in the worker's folder (never a command the
//                     orchestrator names: ORCH-01 stands), at low priority in the computer queue. A pass on the exact
//                     files the worker changed clears a stale failure at the shared review's local-check gate, so the
//                     worker may call request_review again; a fail names the failing checks. It never passes or skips a
//                     review: request_review still has to run and pass.
//   thread_fix_state  Re-derives a thread's state from the facts (its processes, its transcript, its recorded ends)
//                     and records only what they show: an entry that never started is ended, a turn that ended unseen
//                     gets its end, a pick-up that will never start is let go. Nothing else is settable. Its job's
//                     shared QQloop review is read again too (promptStageReviewCore.ts sharedReviewCheck): a leftover
//                     in-progress mark is taken off and the next request_review's outcome said; never a pass.
// Both are logged on the thread (who, why, the evidence, the result), where its timeline shows them.

import path from 'node:path'
import type { AgentRun } from '../shared/types'
import { FAIL_RE, failureFiles, isCheckCommand, scratchIn } from './doneGateCore'
import type { PickUpState } from './orchestratorDirectCore'
import { unfinishedPlan } from '../shared/workerEnd'
import { looksLikeClosingReport } from '../shared/finalReport'

export const UNSTICK_TOOL_NAMES = { recheck: 'gate_recheck', fixState: 'thread_fix_state' } as const
export const UNSTICK_TOOL_FULL_NAMES = Object.values(UNSTICK_TOOL_NAMES).map((n) => `mcp__vibedeck__${n}`)

// Words: the rule is ORCH-29 in the Evani Bible (src/shared/bible/orchestration.ts); these only say what each tool does.
export const GATE_RECHECK_DESCRIPTION =
  'Ask Evani.App to run this project’s check for one worker (its test:quick script, cargo xtask, or the check its docs name) inside that worker’s folder, ' +
  'queued at the worker’s priority with reduced CPU priority, when the shared review keeps refusing it on a failure you can see is stale. The queue checks capacity and reports the result automatically. Give the thread id and a one-line reason. ' +
  'If it passes on the files as they are now, the old failure stops blocking and the worker may retry request_review; if it fails, you get the failing checks. ' +
  'It never passes or skips a review and you never choose the command. Logged on the thread (ORCH-29).'
export const THREAD_FIX_STATE_DESCRIPTION =
  'Repair a thread whose state in Evani.App is plainly wrong (a helper that finished, was stopped or handed over but reads Working, a row for a helper that has no process, ' +
  'a pick-up that will never start). Give the thread id and a one-line reason. Evani.App looks again at its processes, transcripts and saved ends and writes down ' +
  'only what those show; it sets nothing you name, never touches a pause, an owner’s card or an OpenAI choice, and says when there is nothing to repair. ' +
  'A QQloop visual review refused because “the last fix looked worse” is looked at too: if the owner already answered its card “Keep this version”, the review is released from that answer; ' +
  'if its card is no longer open, the owner is shown it again (only his answer decides). ' +
  'For a job with QQloop on, its shared review is checked against today’s files: a stuck “review in progress” flag with no review behind it is removed, ' +
  'and you are told whether a request_review from the thread’s newest worker would start (and which round) or be refused, with the reason. Nothing is passed. Logged on the thread (ORCH-29).'

export const RECHECK_TIMEOUT_MS = 30 * 60_000
export const RECHECK_OUTPUT_KEEP = 64 * 1024

const clip = (s: unknown, n: number): string => {
  const t = String(s ?? '').replace(/\s+/g, ' ').trim()
  return t.length > n ? `${t.slice(0, n - 1)}…` : t
}
const norm = (p: string) => path.resolve(p).replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
const inside = (file: string, folder: string) => {
  const f = norm(file), d = norm(folder)
  return f === d || f.startsWith(`${d}/`)
}

// ---- Which check: the project's own, never one the orchestrator names ----

export interface ProjectCheck {
  command: string // as it reads in the log and the gate (a check command by doneGateCore's own rule)
  argv: string[] // what Evani.App runs
  why: string // where it came from, in plain words
}
export interface FolderLook {
  exists(rel: string): boolean
  read(rel: string): string | undefined
}
const scriptsOf = (look: FolderLook): Record<string, string> => {
  try {
    const pkg = JSON.parse(look.read('package.json') ?? 'null')
    return pkg && typeof pkg.scripts === 'object' && pkg.scripts ? pkg.scripts : {}
  } catch {
    return {}
  }
}
const PLACEHOLDER_TEST = /no test specified/i
const pick = (command: string, why: string): ProjectCheck => ({ command, argv: command.split(' '), why })

/** The project's own check in this folder, in order: its merge gate, its documented runner, its usual test command. */
export function projectCheckFor(look: FolderLook): ProjectCheck | null {
  const scripts = scriptsOf(look)
  if (scripts['test:quick']) return pick('npm run test:quick', 'its package.json test:quick (the merge gate)')
  const cargo = look.exists('Cargo.toml')
  const xtask = cargo && (look.exists('xtask') || /\bxtask\b/.test(look.read('.cargo/config.toml') ?? look.read('.cargo/config') ?? ''))
  if (xtask) {
    // Use the same quick gate a worker is told to use. Never execute arbitrary text from a project file.
    const documented = documentedCheck(look)
    if (documented?.command === 'cargo xtask check --quick') return pick('cargo xtask check --quick', documented.why)
    return pick('cargo xtask check', 'its cargo xtask runner (cargo xtask check)')
  }
  if (scripts.check) return pick('npm run check', 'its package.json check script')
  if (scripts.test && !PLACEHOLDER_TEST.test(scripts.test)) return pick('npm test', 'its package.json test script')
  if (scripts.typecheck) return pick('npm run typecheck', 'its package.json typecheck script')
  if (cargo) return pick('cargo test', 'its Cargo.toml (cargo test)')
  if (look.exists('go.mod')) return pick('go test ./...', 'its go.mod (go test)')
  if (look.exists('pyproject.toml') || look.exists('pytest.ini') || look.exists('setup.cfg')) return pick('python -m pytest', 'its Python project files (pytest)')
  return null
}

// ---- The check a project's own instructions name: the merge gate's refusal says it ----

const INSTRUCTION_FILES = ['AGENTS.md', 'CLAUDE.md', '.vibedeck/PROJECT_MAP.md']
const RUNNER = /^(?:cargo|npm|pnpm|yarn|bun|go|python3?|pytest|make|dotnet|flutter|dart|mvn|\.?\/?gradlew)\s/
const QUICK = /(?:^|\s)--quick\b|\btest:quick\b/

/**
 * The check command the project's own instructions name (AGENTS.md, CLAUDE.md, its project map), in backticks: the
 * quick one where they name one (`cargo xtask check --quick`, "while you work"), else the first. Only a real check
 * command (doneGateCore.ts isCheckCommand), never one with a placeholder (`cargo test -p <crate>`).
 */
export function documentedCheck(look: FolderLook): ProjectCheck | null {
  for (const file of INSTRUCTION_FILES) {
    const text = look.read(file)
    if (!text) continue
    const named = [...text.matchAll(/`([^`\n]{3,120})`/g)].map((m) => m[1].trim()).filter((c) => RUNNER.test(c) && !/[<>{}]/.test(c) && isCheckCommand(c))
    const chosen = named.find((c) => QUICK.test(c)) ?? named[0]
    if (chosen) return pick(chosen, `its ${file}`)
  }
  return null
}

/** The check a merge refusal names: test:quick where the project has it, else the one its instructions name, else its usual one. */
export function mergeCheckFor(look: FolderLook): ProjectCheck | null {
  if (scriptsOf(look)['test:quick']) return pick('npm run test:quick', 'its package.json test:quick (the merge gate)')
  return documentedCheck(look) ?? projectCheckFor(look)
}

// ---- Where: the worker's own folder, inside this project only ----

/** `git worktree list --porcelain`'s folders. */
export function worktreesFrom(porcelain: string): string[] {
  return String(porcelain ?? '')
    .split(porcelain?.includes('\0') ? '\0' : /\r?\n/)
    .filter((l) => l.startsWith('worktree '))
    .map((l) => l.slice('worktree '.length))
    .filter(Boolean)
}

export type RecheckPhase = 'before queueing' | 'before the check' | 'after the check'
type CheckoutRead = 'git worktree list' | 'working folder path' | 'git rev-parse (project)' | 'git rev-parse (checkout)' | 'git status' | 'git log'

// Only report fixed labels. Git errors can include private paths, command arguments or repository data.
function readFailure(phase: RecheckPhase, operation: CheckoutRead): Error {
  return new Error(`Could not verify the working copy ${phase} (${operation}). No pass was recorded.`)
}

// A failed listing must never look like the worker's copy was removed or its files belong to the main folder.
export async function recheckWorktrees(phase: RecheckPhase, git: GitRun): Promise<string> {
  const failure = () => readFailure(phase, 'git worktree list')
  let list: string
  try { list = await git(['worktree', 'list', '--porcelain', '-z']) } catch { throw failure() }
  if (!list.endsWith('\0\0') || !worktreesFrom(list).length) throw failure()
  return list
}

// Only the deepest registered root decides whether a file is scratch. The checkout
// itself may sit under the parent project's .evani/tmp or .evani/worktrees.
function workRoot(file: string, roots: readonly string[]): string | undefined {
  const root = roots.find(d => inside(file, d))
  return root && !scratchIn(file, root) ? root : undefined
}

type RecheckOwner = Pick<AgentRun, 'id' | 'files' | 'copy' | 'mergeLine' | 'start' | 'submittedRequest'>

// A nested checkout must have one live Git registration and one unambiguous owner.
// The NUL-delimited listing keeps paths (including spaces) separate from Git metadata.
export function nestedBinding(list: string, folder: string, run: RecheckOwner, segments: readonly RecheckOwner[], runs: readonly RecheckOwner[]) {
  const entries = list.split('\0\0').map(row => row.split('\0'))
    .filter(([line]) => line.startsWith('worktree ') && norm(line.slice('worktree '.length)) === norm(folder))
  if (entries.length !== 1 || entries[0].some(l => /^(?:bare|prunable)(?: |$)/.test(l))) return
  const heads = entries[0].filter(l => l.startsWith('HEAD '))
  const refs = entries[0].filter(l => l.startsWith('branch refs/heads/'))
  const head = heads[0]?.slice(5), branch = refs[0]?.slice('branch refs/heads/'.length)
  if (heads.length !== 1 || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(head) || refs.length !== 1 || !branch) return
  const roots = worktreesFrom(list).sort((a, b) => b.length - a.length)
  const registered = entries[0][0].slice('worktree '.length)
  const prefix = norm(folder) + '/'
  const belongs = (f: string) => norm(f).startsWith(prefix) && workRoot(f, roots) === registered
  const files = run.files?.filter(belongs).map(f => relOf(f, folder))
  if (!runs.some(r => r.id === run.id) || !files?.length || run.submittedRequest === null) return
  const ids = new Set(segments.map(s => s.id))
  const jobs = new Set(segments.map(s => s.start?.jobId).filter(Boolean))
  if (!ids.has(run.id) || jobs.size > 1) return
  for (const r of runs) {
    const same = ids.has(r.id) || (r.start && jobs.has(r.start.jobId) && r.start.taskId === run.start?.taskId)
    const copy = r.copy && norm(r.copy.folder) === norm(folder)
    if (!copy && r.mergeLine?.branch !== branch && !r.files?.some(belongs)) continue
    if (!same || r.submittedRequest === null || (r.copy && (!copy || r.copy.branch !== branch || (r.copy.head && r.copy.head !== head))) ||
        (r.mergeLine && (r.mergeLine.branch !== branch || r.mergeLine.head !== head))) return
  }
  return { head, branch, files, owner: run.start?.jobId ?? run.id }
}

// For a manually created worktree there may be no saved copy.head. Require the exact
// tip to have changed one of the recorded files, even when no review stage was saved.
export async function checkoutMatches(git: GitRun, expected: { head: string; files: string[] }): Promise<boolean> {
  if (await git(['status', '--porcelain=v1', '-z', '--untracked-files=normal'])) return false
  for (const part of chunks(expected.files, PATHS_PER_CALL)) {
    const tip = await git(['--literal-pathspecs', 'log', '-1', '--format=%H', 'HEAD', '--', ...part])
    if (tip.trim() === expected.head) return true
  }
  return false
}

// A stale worktree directory can resolve to its parent, or even to another repository.
// Keep a successful read showing a mismatch distinct from a read that never finished.
export async function verifyRecheckCheckout(
  phase: RecheckPhase, project: string, folder: string, expected: { head: string; branch: string; files: string[] },
  realpath: (dir: string) => Promise<string>, git: (dir: string, args: string[]) => Promise<string>
): Promise<boolean> {
  let operation: CheckoutRead = 'working folder path'
  try {
    if (path.relative(folder, await realpath(folder))) return false
    operation = 'git rev-parse (project)'
    const common = await git(project, ['rev-parse', '--path-format=absolute', '--git-common-dir'])
    if (!common.trimEnd()) throw readFailure(phase, operation)
    operation = 'git rev-parse (checkout)'
    const actual = await git(folder, ['rev-parse', '--show-toplevel', '--path-format=absolute', '--git-common-dir', 'HEAD', '--symbolic-full-name', 'HEAD'])
    const [top, dir, head, ref] = actual.trimEnd().split(/\r?\n/)
    if (!top || !dir || !head || !ref) throw readFailure(phase, operation)
    return path.relative(folder, top) === '' && path.relative(common.trimEnd(), dir) === '' &&
      head === expected.head && ref === 'refs/heads/' + expected.branch &&
      await checkoutMatches(args => {
        operation = args[0] === 'status' ? 'git status' : 'git log'
        return git(folder, args)
      }, expected)
  } catch { throw readFailure(phase, operation) }
}

/**
 * The folder to re-run its check in: one unambiguous worktree holding the changes, ignoring scratch relative to
 * the deepest root. Only this project's own folders (the project and its git worktrees, or
 * the copy Evani.App made for the task) are ever used. `merged`: a file of one of the project's worktrees that was removed
 * since, its merged copy in the project folder (worktreeHomesCore.ts): its work merged, so its check runs in the project.
 */
export function recheckFolder(run: Pick<AgentRun, 'copy' | 'files'>, projectPath: string, worktrees: readonly string[], merged?: (file: string) => string | undefined): { folder: string } | { why: string } {
  const own = [projectPath, ...worktrees].filter(Boolean).sort((a, b) => norm(b).length - norm(a).length)
  const copy = run.copy?.folder
  if (copy && !inside(copy, projectPath)) return { folder: copy }
  // Notes and scratch files (.evani/tmp, .evani/shots) say nothing about where its work is: a worker of a worktree on
  // another drive whose last files were its notes in the project's .evani/tmp was re-checked in the project folder,
  // where none of its work was (Evani.Dev worker a1dbd8a3c947a5030, 2026-11-23: "nothing to check its work against").
  const files = run.files ?? []
  const found = new Map<string, string>()
  for (const f of files) {
    const root = workRoot(f, own)
    if (root) found.set(norm(root), root)
    else if (!own.some(d => inside(f, d))) {
      const home = merged?.(f)
      if (home && inside(home, projectPath) && !scratchIn(home, projectPath)) found.set(norm(projectPath), projectPath)
    }
  }
  if (found.size > 1 || (copy && !found.has(norm(copy)))) return { why: 'the changes do not identify one working copy for this job' }
  for (const folder of found.values()) return { folder }
  if (!files.length || files.every(f => inside(f, projectPath) && scratchIn(f, projectPath))) return { folder: projectPath }
  return { why: 'the files it changed are outside this project and its worktrees, so Evani.App has no folder of this project to check them in' }
}

// ---- A finished thread whose side copy was merged and removed: its work as its branch holds it ----
//
// Evani.Dev, 2026-11-17 (thread abb9be33aece4902f, "Parent QQ is stale"): gate_recheck passed `cargo xtask check` twice
// and both runs were voided as "its files changed while it ran", though no worker of the thread had run for two days.
// Its 28 files sat in a side copy (E:\evani-wt\commons-render-mismatch) merged as a625f3ad and then removed, so the
// gate read them as their live copies in the project's main folder, the one folder the owner and every other job edit,
// and the check itself writes there too. Whatever touched those working copies while the check ran voided it, and a
// thread with none of its files readable read as "changed" whatever happened. For a finished thread whose side copy is
// gone, its work is what the project's branch holds: the commits that carry it are found first (none: there is nothing
// to check, said plainly), and only its own files' committed content is compared before and after the run. Files
// missing on both sides are unchanged. tests/gateRecheckMerged.test.mjs.

/** One of its files, by its path inside the project (forward slashes), and the path its run recorded. */
export interface ThreadFile { recorded: string; rel: string }

/** Where a file of a removed worktree lives in the project folder (worktreeHomesCore.ts homeOf), and that worktree. */
export type WorktreeOrigin = (file: string) => { home: string; root: string; live: boolean } | undefined

const relOf = (file: string, folder: string): string => path.relative(path.resolve(folder), path.resolve(file)).replace(/\\/g, '/')

/**
 * The branch basis for a re-check, or null for the ordinary one (its files as they are in the folder the check runs
 * in). It applies only to a finished thread (no worker of it can still be editing) whose files sit in a side copy of
 * this project that is gone, and none in one that is still there. Its files: those in the removed copy by their merged
 * place, and any it wrote in the project folder itself; scratch files and paths outside the project left out.
 */
export function committedBasis(o: { files: readonly string[]; projectPath: string; worktrees: readonly string[]; finished: boolean; origin: WorktreeOrigin; scratch: (projectFile: string) => boolean }): { files: ThreadFile[]; roots: string[] } | null {
  if (!o.finished) return null
  const others = o.worktrees.filter((w) => norm(w) !== norm(o.projectPath))
  const files = new Map<string, ThreadFile>(), roots = new Map<string, string>()
  for (const f of o.files) {
    if (!f) continue
    let home: string
    if (inside(f, o.projectPath) && !others.some((w) => inside(f, w))) home = f
    else if (others.some((w) => inside(f, w))) return null // a side copy that is still there: its own check decides
    else {
      const h = o.origin(f)
      if (!h || h.live || !inside(h.home, o.projectPath)) continue
      home = h.home
      roots.set(norm(h.root), h.root)
    }
    if (o.scratch(home)) continue
    const rel = relOf(home, o.projectPath)
    if (rel && !rel.startsWith('..') && !files.has(rel.toLowerCase())) files.set(rel.toLowerCase(), { recorded: f, rel })
  }
  return roots.size ? { files: [...files.values()], roots: [...roots.values()] } : null
}

/** `git ls-tree -r -z <commit> -- <paths>`: each listed file's blob id, by its path. */
export function treeBlobs(lsTree: string): Map<string, string> {
  const out = new Map<string, string>()
  for (const entry of String(lsTree ?? '').split('\0')) {
    const m = /^\d+ (\w+) ([0-9a-f]+)\t(.+)$/s.exec(entry)
    if (m && m[1] === 'blob') out.set(m[3], m[2])
  }
  return out
}

/** Its files whose committed content differs before and after the run (one missing on both sides is unchanged). */
export function committedChanges(files: readonly ThreadFile[], before: ReadonlyMap<string, string>, after: ReadonlyMap<string, string>): string[] {
  return files.filter((f) => (before.get(f.rel) ?? '') !== (after.get(f.rel) ?? '')).map((f) => f.rel)
}

export interface CommitLine { sha: string; at: number; parents: string[]; subject: string }
/** `git log --format=%H%x09%at%x09%P%x09%s` lines (author time, in ms). */
export function commitLines(text: string): CommitLine[] {
  return String(text ?? '').split(/\r?\n/).map((l) => l.split('\t')).filter((p) => /^[0-9a-f]{7,}$/.test(p[0] ?? '')).map(([sha, at, parents, ...subject]) => ({ sha, at: Number(at) * 1000, parents: (parents ?? '').split(' ').filter(Boolean), subject: subject.join('\t') }))
}

// Commits a little outside its own time still count (a commit made just before its record began, a clock a minute out).
export const CARRY_SLACK_MS = 2 * 3600_000
const word = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/**
 * The commits on the branch that carry its work, newest first: commits that changed its own files and were written
 * while it ran (author time, which a rebase keeps), and merges whose message names its removed side copy (the usual
 * "Merge <name>" or "Join <name> into …", with the side copy's folder name). Empty: none of its work is on the branch.
 */
export function carryingCommits(o: { touching: readonly CommitLine[]; merges: readonly CommitLine[]; roots: readonly string[]; from: number; to: number }): string[] {
  const own = o.touching.filter((c) => c.parents.length < 2 && c.at >= o.from - CARRY_SLACK_MS && c.at <= o.to + CARRY_SLACK_MS)
  const names = o.roots.map((r) => path.basename(r.replace(/[\\/]+$/, ''))).filter((n) => n.length >= 3)
  const named = o.merges.filter((c) => c.parents.length >= 2 && names.some((n) => new RegExp(`(?:^|[\\s/:'"\`(])${word(n)}(?:$|[\\s:'"\`),.;])`, 'i').test(c.subject)))
  return [...new Set([...named, ...own].sort((a, b) => b.at - a.at).map((c) => c.sha))]
}

/** Runs git in the project folder and gives its output (orchestratorUnstick.ts: the bounded runner; tests: a real git). */
export type GitRun = (args: string[]) => Promise<string>
// Paths per git call (a Windows command line holds about 32,000 characters).
const PATHS_PER_CALL = 150
const chunks = <T>(list: readonly T[], n: number): T[][] => Array.from({ length: Math.ceil(list.length / n) }, (_, i) => list.slice(i * n, i * n + n))

export interface BranchSnapshot { head: string; branch: string; blobs: Map<string, string> }
/** The branch the project folder is on, its tip, and its committed content of these files (by blob id). */
export async function branchSnapshot(git: GitRun, files: readonly ThreadFile[]): Promise<BranchSnapshot> {
  const head = (await git(['rev-parse', 'HEAD'])).trim()
  const name = (await git(['rev-parse', '--abbrev-ref', 'HEAD']).catch(() => '')).trim()
  const blobs = new Map<string, string>()
  for (const part of chunks(files.map((f) => f.rel), PATHS_PER_CALL)) {
    for (const [rel, blob] of treeBlobs(await git(['--literal-pathspecs', 'ls-tree', '-r', '-z', head, '--', ...part]))) blobs.set(rel, blob)
  }
  return { head, branch: name && name !== 'HEAD' ? name : `the commit ${short(head)}`, blobs }
}

/** The commits on the project's branch that carry its work (carryingCommits), read from git. */
export async function branchCarry(git: GitRun, o: { files: readonly ThreadFile[]; roots: readonly string[]; from: number; to: number; head: string }): Promise<string[]> {
  const format = '--format=%H%x09%at%x09%P%x09%s'
  const touching: CommitLine[] = []
  for (const part of chunks(o.files.map((f) => f.rel), PATHS_PER_CALL)) touching.push(...commitLines(await git(['--literal-pathspecs', 'log', '-n', '300', format, o.head, '--', ...part])))
  const merges = commitLines(await git(['log', '--merges', '--first-parent', '-n', '500', format, o.head]))
  return carryingCommits({ touching, merges, roots: o.roots, from: o.from, to: o.to })
}

const listed = (names: readonly string[], n = 4): string => {
  const shown = names.slice(0, n).join(', ')
  return names.length > n ? `${shown} and ${names.length - n} more` : shown
}
const short = (sha: string) => sha.slice(0, 8)

/** Refused before it runs: its side copy is gone and none of its work is on the branch. */
export function notOnBranchText(o: { title: string; id: string; roots: readonly string[]; branch: string; missing?: boolean }): string {
  const copy = o.roots.length === 1 ? `its side copy (${o.roots[0]}) was removed` : `its side copies (${listed(o.roots, 2)}) were removed`
  const why = o.missing ? `none of its files is on ${o.branch} any more` : `none of its work is on ${o.branch}`
  return `Not re-checked "${o.title}" (${o.id}): ${copy} and ${why}, so there is nothing to check. Its work has to be merged (or done again) before any check can count for it.`
}
/** Refused before it runs: none of its files can be read where the check would run. */
export const nothingToCheckText = (o: { title: string; id: string; folder: string }): string =>
  `Not re-checked "${o.title}" (${o.id}): none of its files can be read in ${o.folder}, so there is nothing to check its work against.`

// ---- The verdict, in words ----

export interface RecheckRun {
  exitCode: number | null
  output: string
  ms: number
  timedOut?: boolean
  error?: string // it couldn't start
}
/** Passed: it ran to its end with exit code 0 and printed no failure. */
export const recheckPassed = (r: RecheckRun): boolean => !r.error && !r.timedOut && r.exitCode === 0 && !FAIL_RE.test(r.output)

/** What failed, from its output: the failing lines (newest last) and the files they name. */
export function failingChecks(r: RecheckRun): string[] {
  if (r.error) return [`it could not start: ${clip(r.error, 160)}`]
  if (r.timedOut) return [`it ran past ${Math.round(RECHECK_TIMEOUT_MS / 60_000)} minutes and was stopped`]
  const lines = r.output.split(/\r?\n/).map((l) => l.trim()).filter((l) => FAIL_RE.test(l))
  const out = [...new Set(lines)].slice(-5).map((l) => clip(l, 160))
  const files = failureFiles(r.output).slice(0, 6)
  if (files.length) out.push(`files named: ${files.join(', ')}`)
  if (!out.length) out.push(`it ended with exit code ${r.exitCode ?? 'unknown'}${r.output.trim() ? `; its last line: ${clip(r.output.trim().split(/\r?\n/).at(-1), 160)}` : ''}`)
  return out
}

const took = (ms: number) => (ms < 60_000 ? `${Math.max(1, Math.round(ms / 1000))} s` : `${Math.round(ms / 60_000)} min`)

export interface RecheckOutcome {
  passed: boolean
  cleared: boolean // a stale failure at the shared review's gate was replaced by this pass
  text: string // the tool's answer
  log: string // the thread's log line (the evidence and the result)
}
/** A file's name as the answer shows it: inside the folder the check ran in, relative to it. */
const shown = (file: string, folder: string): string => {
  if (!path.isAbsolute(file)) return file.replace(/\\/g, '/')
  return inside(file, folder) ? relOf(file, folder) : file.replace(/\\/g, '/')
}

/**
 * The words for one re-run. `gate`: what the shared review's gate made of it ('recorded': it now holds this run's
 * result for the current files; 'changed': its files changed while it ran (`changed` names them), so it counts for
 * nothing; 'nothing': none of its files could be read, so there was nothing to record it against; 'none': the thread's
 * request has no shared review, only its own check record changed). `basis`: it was judged on its work as its branch
 * holds it (committedBasis: its side copy was merged and removed), carried by these commits. `skipped`: its files whose
 * working copy someone else edited while it ran, left out of what the pass covers.
 */
export function recheckOutcome(o: { title: string; id: string; check: ProjectCheck; folder: string; reason: string; run: RecheckRun; gate: 'recorded' | 'changed' | 'nothing' | 'none'; told?: boolean; changed?: readonly string[]; skipped?: readonly string[]; basis?: { branch: string; commits: readonly string[] } }): RecheckOutcome {
  const passed = recheckPassed(o.run)
  const what = `Evani.App re-ran \`${o.check.command}\` (${o.check.why}) in ${o.folder}`
  const asked = `asked by the orchestrator: ${clip(o.reason, 200)}`
  const result = `${passed ? 'passed' : 'failed'}`
  if (o.gate === 'changed') {
    const names = (o.changed ?? []).map((f) => shown(f, o.folder))
    const which = names.length ? ` (${listed(names)})` : ''
    const where = o.basis ? ` on ${o.basis.branch}` : ''
    return {
      passed,
      cleared: false,
      text: `Re-ran "${o.title}" (${o.id}): \`${o.check.command}\` ${result}, but its own files changed${where} while it ran${which}, so it counts for nothing. ${o.basis ? 'Someone committed to them meanwhile: call gate_recheck again once that work has settled.' : 'Call gate_recheck again once nothing is editing them.'}`,
      log: `${what} (${asked}): ${result} in ${took(o.run.ms)}, but its own files changed${where} while it ran${which}, so the result was not counted.`
    }
  }
  if (o.gate === 'nothing') {
    return {
      passed,
      cleared: false,
      text: `Re-ran "${o.title}" (${o.id}): \`${o.check.command}\` ${result}, but none of its files could be read in ${o.folder}, so there was nothing to record it against and nothing was cleared.`,
      log: `${what} (${asked}): ${result} in ${took(o.run.ms)}, but none of its files could be read there, so the result was not counted.`
    }
  }
  if (passed) {
    const cleared = o.gate === 'recorded'
    const on = o.basis ? `on its work as merged into ${o.basis.branch} (${listed(o.basis.commits.map(short), 3)})` : 'on its current files'
    const left = o.skipped?.length ? ` Left out of what it covers, as edits someone else made in the project folder while it ran and not its change: ${listed(o.skipped.map((f) => shown(f, o.folder)))}.` : ''
    const next = cleared
      ? `Stale failures at its review gate are cleared for its current files: the worker may call request_review again${o.told ? ' (it was told)' : ' (thread_repair its review step if it has ended)'}. The review itself still has to run and pass.`
      : 'Its own check record now says passed. Its request has no shared review, so there was no review gate to clear.'
    return {
      passed,
      cleared,
      text: `Re-ran "${o.title}" (${o.id}): \`${o.check.command}\` passed in ${took(o.run.ms)} ${on}.${left} ${next}`,
      log: `${what} (${asked}): passed in ${took(o.run.ms)} ${o.basis ? on : 'after its last change'}.${left} ${cleared ? 'Stale check failures at its review gate were cleared; the review still has to pass.' : 'Its check record says passed.'}`
    }
  }
  const failing = failingChecks(o.run)
  return {
    passed,
    cleared: false,
    text: `Re-ran "${o.title}" (${o.id}): \`${o.check.command}\` failed, so nothing was cleared. Failing: ${failing.join('; ')}. Send the worker the fix (thread_repair its step), then gate_recheck again if its own run still reads stale.`,
    log: `${what} (${asked}): failed in ${took(o.run.ms)}. Failing: ${failing.join('; ')}. Nothing was cleared.`
  }
}

// ---- thread_fix_state: the state from the facts ----

export interface FixRunFacts {
  id: string
  endedAt?: number
  lastAt: number // its last step, or its start
  archived?: boolean
  neverStarted?: string | null // ghostWorkerCore.ts neverStartedWhy: no process anywhere and no saved conversation
  turnEnded?: string | null // orchestratorDirectCore.ts turnEndedWhy: its process is gone, its task finished, a wake-up never came
  pickUp?: { state: PickUpState; why: string } | null // a "being picked back up" and what it really is
  held?: string | null // a pause holds it (yours, the owner's or Evani.App's own): left alone
  heldNext?: string // what carries it on, named for that pause (default: its Resume); thread_pause's is thread_resume
  ownerCard?: string | null // an open question or approval only the owner answers (an OpenAI choice among them): left alone
  // It handed over and a later run of its task carries it on, but that link was never recorded (carriedOnRouteCore.ts
  // unrecordedCarrier): the carrier's id and title. Recorded as "carried on by" (src/shared/carriedOn.ts).
  carrier?: { id: string; title: string } | null
  // Not ended, but it handed over (its hand-over mark) and this run carries its work on, started after its last step: it
  // still read "working" for a job that went on elsewhere. `recorded`: the carry-on link is already on record.
  handedTo?: { id: string; title: string; recorded: boolean } | null
  // Nothing to repair, and the facts show why it is settled (a hand-over whose carrier delivered: its request's delivery
  // counts it as delivered, src/shared/handoverDelivery.ts). Said in the answer, which is then no error.
  settled?: string | null
  // A worker started after it carries its job on (src/shared/carriedOn.ts replacedBy), though its own end isn't recorded:
  // its thread is the newer worker's now (a fresh restart's closed worker, 2026-11-13 ChimpDuty).
  replacedBy?: { id: string; title: string } | null
  // A real process or session of it runs now (its session in this window, its engine on a helper host, the orchestrator's
  // live task, or a start under way): true; none of them: false; couldn't be looked at: null. Never read from a missing end.
  alive?: boolean | null
  // It ended "failed" (a dropped connection, a pick-up held for its binding) after its work was done: every step of its plan
  // ticked and its hand-in recorded by its tab (or its final report sent). The fact in words; null: not so.
  doneBeforeDrop?: string | null
}
export type FixKind = 'end-never-started' | 'record-end' | 'let-go-pick-up' | 'record-carried-on' | 'end-replaced' | 'finish-after-drop'
export interface FixAction {
  kind: FixKind
  id: string
  evidence: string // the fact that shows it
  patch?: Partial<Pick<AgentRun, 'endedAt' | 'endedHow' | 'end'>> // what is recorded (end-never-started: ghostWorker.ts records its own)
  carrier?: string // record-carried-on, end-replaced: the run that carries its work on
  stop?: boolean // end-replaced: a leftover process of it still runs, so it is stopped first
}
export interface FixDecision {
  actions: FixAction[]
  kept: { id: string; why: string; settled?: true }[] // what it looked at and left as it is, with why
}

// Ended "failed" after its work was done (FixRunFacts.doneBeforeDrop): a drop of its connection, a crash or its pick-up held
// (its binding), never a usage limit, a safety stop, a hand-over or a stop. Every step of its plan ticked, and its hand-in
// recorded by its tab (handedIn) or its final report sent. The fact in words, or null.
const DROPPED: ReadonlySet<string> = new Set(['error', 'lost', 'crash', 'incomplete', 'blocked'])
export function doneBeforeDropWhy(r: Pick<AgentRun, 'endedAt' | 'end' | 'endedHow' | 'plan' | 'summary'>, handedIn: boolean): string | null {
  if (!r.endedAt || r.end?.kind === 'stopped') return null
  const failed = r.end?.kind === 'failed' ? DROPPED.has(r.end.failure ?? '') : !r.end && (r.endedHow === 'failed' || r.endedHow === 'lost')
  if (!failed) return null
  if (!r.plan?.milestones?.length || unfinishedPlan(r.plan).length) return null
  if (handedIn) return 'every step of its plan is ticked and its tab recorded its hand-in before it ended'
  return looksLikeClosingReport(r.summary) ? 'every step of its plan is ticked and it sent its final report before it ended' : null
}

/** What the facts show about each worker of the thread, and the one record each fact supports. */
export function decideFixState(runs: readonly FixRunFacts[]): FixDecision {
  const actions: FixAction[] = []
  const kept: FixDecision['kept'] = []
  for (const r of runs) {
    if (r.archived) continue
    if (r.ownerCard) { kept.push({ id: r.id, why: `it waits for the owner's answer on its card (${clip(r.ownerCard, 100)}); only their choice settles it` }); continue }
    if (r.held) { kept.push({ id: r.id, why: `${r.held}; ${r.heldNext ?? 'only its Resume carries it on'}` }); continue }
    if (!r.endedAt) {
      if (r.neverStarted) { actions.push({ kind: 'end-never-started', id: r.id, evidence: r.neverStarted }); continue }
      if (r.turnEnded) { actions.push({ kind: 'record-end', id: r.id, evidence: r.turnEnded, patch: { endedAt: r.lastAt } }); continue }
      if (r.handedTo) {
        const by = `it handed over, and ${r.handedTo.id} (“${clip(r.handedTo.title, 80)}”), started after its last step, carries its work on`
        actions.push({ kind: 'record-end', id: r.id, evidence: by, patch: { endedAt: r.lastAt } })
        if (!r.handedTo.recorded) actions.push({ kind: 'record-carried-on', id: r.id, carrier: r.handedTo.id, evidence: by })
        continue
      }
      // Replaced by a later worker: its end is recorded (a leftover process of it stopped first), so it no longer counts as
      // running or raises alarms beside the worker that carries its job on.
      if (r.replacedBy) {
        const by = `${r.replacedBy.id} (“${clip(r.replacedBy.title, 80)}”), started after it, carries its job on`
        const proc = r.alive === true ? '; a leftover process of it still ran and is stopped' : r.alive === false ? ', and no process of it runs' : ''
        actions.push({ kind: 'end-replaced', id: r.id, carrier: r.replacedBy.id, evidence: `${by}${proc}`, ...(r.alive === true ? { stop: true } : {}) })
        continue
      }
      // "Still running" only from a real process: no session, engine, live task or start of it anywhere is its end.
      if (r.alive === false) {
        actions.push({ kind: 'record-end', id: r.id, evidence: 'no process of it runs (no session in this window, no engine on a helper host, no live task) and nothing is starting it', patch: { endedAt: r.lastAt, endedHow: 'lost' } })
        continue
      }
      kept.push({ id: r.id, why: r.alive === true ? 'its helper is still running (its process is alive and its turn has not ended)' : 'nothing shows it has ended (its end is not recorded, and its process could not be looked at)' })
      continue
    }
    // A hand-over carried on by a later run of its task that nothing recorded: it read "unfinished" or "waiting to be
    // carried on" and raised alarms (10 Nov). The link is recorded; the old thread then reads "Carried on by …".
    if (r.carrier) {
      actions.push({ kind: 'record-carried-on', id: r.id, carrier: r.carrier.id, evidence: `it handed over, and ${r.carrier.id} (“${clip(r.carrier.title, 80)}”), started later for the same task, carries its work on` })
      continue
    }
    // Its work was done before its connection dropped (2026-12-07, columns 234 and 236): finished, not failed.
    if (r.doneBeforeDrop) {
      actions.push({ kind: 'finish-after-drop', id: r.id, evidence: r.doneBeforeDrop, patch: { end: undefined } })
      continue
    }
    if (r.pickUp && r.pickUp.state !== 'in-flight' && r.pickUp.state !== 'scheduled') {
      actions.push({ kind: 'let-go-pick-up', id: r.id, evidence: r.pickUp.why, patch: { end: undefined } })
      continue
    }
    if (r.pickUp) { kept.push({ id: r.id, why: `its pick-up is ${r.pickUp.state === 'in-flight' ? 'starting now' : 'due later'} (${clip(r.pickUp.why, 100)})` }); continue }
    if (r.settled) kept.push({ id: r.id, why: r.settled, settled: true })
  }
  return { actions, kept }
}

const ACTION_WORDS: Record<FixKind, string> = {
  'end-never-started': 'ended its entry, which never started',
  'record-end': 'recorded its end, so it no longer shows as Working',
  'let-go-pick-up': 'let go of a pick-up that will never start',
  'record-carried-on': 'recorded who carries its work on, so it reads "Carried on" and raises no alarms',
  'end-replaced': 'recorded its end as replaced by the worker that carries its job on, so it no longer counts as running or raises alarms',
  'finish-after-drop': 'recorded it as finished: its work was done and handed in before its connection dropped, so it is not failed'
}
/** The tool's answer and the thread's log line. */
export function fixStateText(o: { title: string; id: string; reason: string; done: readonly FixAction[]; kept: FixDecision['kept'] }): { text: string; log: string; isError: boolean } {
  const why = clip(o.reason, 200)
  const did = o.done.map((a) => `${a.id}: ${ACTION_WORDS[a.kind]} (evidence: ${clip(a.evidence, 160)})`)
  const left = o.kept.map((k) => `${k.id}: left as it is, because ${k.why}`)
  if (!o.done.length && o.kept.length && o.kept.every((k) => k.settled)) {
    return {
      isError: false,
      text: `Nothing needed repairing on "${o.title}" (${o.id}): its state is right. ${left.join('; ')}.`,
      log: `The orchestrator asked to repair its state (${why}); it was already settled. ${left.join('; ')}.`
    }
  }
  if (!o.done.length) {
    return {
      isError: true,
      text: `Nothing repaired on "${o.title}" (${o.id}): the facts don't show a wrong state.${left.length ? ` ${left.join('; ')}.` : ''} If it still looks wrong, use get_thread and the repair ladder (ORCH-22), or report it.`,
      log: `The orchestrator asked to repair its state (${why}); the facts showed nothing wrong.${left.length ? ` ${left.join('; ')}.` : ''}`
    }
  }
  return {
    isError: false,
    text: `Repaired "${o.title}" (${o.id}) from the facts: ${did.join('; ')}.${left.length ? ` ${left.join('; ')}.` : ''}`,
    log: `Repaired from the facts, asked by the orchestrator (${why}): ${did.join('; ')}.${left.length ? ` ${left.join('; ')}.` : ''}`
  }
}

// A check of Evani.App's own counts as one by the gate's own rule (doneGateCore.ts isCheckCommand): kept in step.
export const isProjectCheckCommand = (c: ProjectCheck): boolean => isCheckCommand(c.command)

