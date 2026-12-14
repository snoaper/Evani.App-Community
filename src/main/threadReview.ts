// Where each finished thread stands, for the Threads tab. Worked out each time
// it's asked for, from the worker's transcript (which files it changed, and
// its final report) and git (read-only: status and recent commits):
//
//   Waiting on you  its report asks you a question or needs a decision
//   Ready for review  it changed files that aren't committed yet
//   Verified        you've checked it (by hand), not committed yet
//   Committed       every file it changed is in a commit made after it started
//   Done            it changed no files (shown under Resolved)
//   Resolved        you closed it with ✓ (by hand)
//
// Only "Verified" and "Resolved" are stored (store.ts, by project and agent id).
// Which files a worker changed is a best guess: Write/Edit/MultiEdit/
// NotebookEdit calls, plus file paths in shell commands that clearly write
// (redirects, rm/mv/cp, sed -i, Set-Content...). Only files git reports as
// changed, or as committed since the worker started, count. "Started" is its
// first write when that's earlier (a resumed thread's run starts again), and
// the commits made while it worked are its own (ownCommits, threadScopeCore.ts).
//
// Which commit a thread's work went into: per file, the first commit after each of
// the thread's writes that contains the file (not the newest, which is often
// someone else's later work). Files many threads touch (.gitignore, the project
// map, a shared index.ts...) never pick a commit on their own: only commits that
// hold at least one of the thread's own files are listed, the earliest first.

import { gitText } from './boundedRunCore'
import fs from 'node:fs'
import path from 'node:path'
import type { AgentRun, Project, ThreadCommit, ThreadMark, ThreadReview, ThreadReviews } from '../shared/types'
import { getActivity, rememberReviewStates, setResolved } from './activity'
import { getThreadMarks, setThreadMark } from './store'
import { scanAgentTranscript, type AgentScan } from './transcript'
import { createMissMemory } from './transcriptMissCore'
import { findQuestion } from './attentionCore'
import { toolNamedPaths } from './cardFiles'
import { laterOwnCommits, ownCommitsOf, workStart } from './threadScopeCore'
import { groupThreads, threadOf } from '../shared/threadChain'
import { RESEARCHER } from '../shared/research'
import { isResearchFile } from '../shared/researchDelivered'

const WRITE_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit'])
const SHELL_TOOLS = new Set(['Bash', 'PowerShell'])
const COMMIT_SLACK = 2000 // ms: commit times are whole seconds
const MAX_COMMITS = 500

// ---- Which files a worker changed ----

export interface FileWrite {
  path: string // full path
  time: number // when (ms), 0 if unknown
}

// Git Bash style /c/foo -> C:/foo.
function fromGitBash(t: string): string {
  const drive = t.match(/^\/([a-zA-Z])(\/.*)?$/)
  return drive ? `${drive[1].toUpperCase()}:${drive[2] ?? '/'}` : t
}

// A shell argument as a full path, if it looks like a file.
function shellPath(token: string, cwd: string): string | null {
  let t = token.trim()
  if (!t || t.startsWith('~') || t.startsWith('-')) return null
  if (/[*?$(){}<>|`=]/.test(t) || /^[a-z]+:\/\//i.test(t)) return null
  if (/^\/dev\/|^\$null$|^nul$/i.test(t)) return null
  t = fromGitBash(t)
  // Something that looks like a file: has a folder separator or an extension.
  if (!/[\\/]/.test(t) && !/\.[A-Za-z0-9]{1,10}$/.test(t)) return null
  return path.resolve(cwd, t)
}

const unquote = (t: string) => t.replace(/^(["'])([\s\S]*)\1$/, '$2')

function tokens(segment: string): string[] {
  return [...segment.matchAll(/"([^"]*)"|'([^']*)'|(\S+)/g)].map((m) => m[1] ?? m[2] ?? m[3])
}

// Shell commands that change the files named in their arguments.
const WRITING = new Set([
  'rm', 'mv', 'cp', 'touch', 'tee', 'truncate', 'unlink', 'del', 'erase', 'ren', 'rename', 'move', 'copy',
  'set-content', 'add-content', 'out-file', 'new-item', 'remove-item', 'move-item', 'copy-item', 'rename-item', 'clear-content'
])
const COPYING = new Set(['cp', 'copy', 'copy-item'])

// Files a shell command (Bash or PowerShell) writes, as far as can be told.
export function shellWrites(command: string, startCwd: string): string[] {
  const out = new Set<string>()
  let cwd = startCwd
  const lines = String(command || '').split(/\r?\n/)
  let heredoc: string | null = null
  for (const line of lines) {
    if (heredoc !== null) {
      if (line.trim() === heredoc) heredoc = null
      continue // the body of a heredoc is data, not commands
    }
    const start = line.match(/<<-?\s*['"]?([A-Za-z_][A-Za-z0-9_]*)['"]?/)
    for (const segment of line.split(/&&|\|\||;|\|/)) {
      const words = tokens(segment)
      if (!words.length) continue
      // Redirects: > file, >> file, 2>file
      words.forEach((w, i) => {
        const m = w.match(/^\d?>>?(.*)$/) || w.match(/^\*>>?(.*)$/)
        if (!m || w.startsWith('>&') || /^\d?>&/.test(w)) return
        const target = m[1] || words[i + 1]
        const full = target && !target.startsWith('&') ? shellPath(unquote(target), cwd) : null
        if (full) out.add(full)
      })
      let i = 0
      while (i < words.length && (/^[A-Za-z_][A-Za-z0-9_]*=/.test(words[i]) || words[i] === 'sudo' || words[i] === 'env')) i++
      const verb = (words[i] ?? '').toLowerCase().replace(/^.*[\\/]/, '').replace(/\.exe$/, '')
      const args = words.slice(i + 1).filter((w) => !/^\d?>/.test(w))
      if (verb === 'cd' || verb === 'set-location' || verb === 'pushd') {
        const target = args.find((a) => !a.startsWith('-'))
        if (target) cwd = path.resolve(cwd, fromGitBash(unquote(target)))
        continue
      }
      let named: string[] = []
      if (WRITING.has(verb)) {
        named = args
        if (COPYING.has(verb)) {
          // Only the destination changes: the last argument (or -Destination).
          const d = args.findIndex((a) => /^-destination$/i.test(a))
          const positional = args.filter((a) => !a.startsWith('-'))
          const raw = d >= 0 ? args[d + 1] : positional[positional.length - 1]
          const dest = raw && fromGitBash(unquote(raw))
          named = dest ? [dest, ...positional.slice(0, -1).map((src) => path.join(dest, path.basename(src)))] : []
        }
      } else if ((verb === 'sed' && args.some((a) => /^-[A-Za-z]*i|^--in-place/.test(a))) || (verb === 'perl' && args.some((a) => /^-[A-Za-z]*i/.test(a)))) {
        // Skip the script (the first plain argument when there's no -e).
        const positional = args.filter((a) => !a.startsWith('-'))
        named = args.some((a) => a === '-e' || a === '-f') ? positional : positional.slice(1)
      } else if (verb === 'git' && ['mv', 'rm', 'checkout', 'restore'].includes(args[0])) {
        named = args.slice(1)
      }
      for (const a of named) {
        const full = shellPath(unquote(a), cwd)
        if (full) out.add(full)
      }
    }
    if (start) heredoc = start[1]
  }
  return [...out]
}

// Every file a worker's tool calls changed (or may have), with when.
export function writesFromTools(tools: AgentScan['tools'], cwd: string): FileWrite[] {
  const writes: FileWrite[] = []
  for (const t of tools) {
    if (!WRITE_TOOLS.has(t.name) && !SHELL_TOOLS.has(t.name)) continue
    let input: any
    try {
      input = JSON.parse(t.input)
    } catch {
      continue
    }
    if (WRITE_TOOLS.has(t.name)) {
      if (t.isError) continue // e.g. the text to replace wasn't found: nothing changed
      const file = input?.file_path || input?.notebook_path
      if (typeof file === 'string' && file) writes.push({ path: path.resolve(cwd, file), time: t.time })
    } else if (typeof input?.command === 'string') {
      for (const file of shellWrites(input.command, cwd)) writes.push({ path: file, time: t.time })
    }
  }
  return writes
}

// ---- Does its report ask you something? ----
// The rule lives in attentionCore.ts, which also raises a "needs you" item for it.

export { findQuestion }

// ---- Git (read-only) ----

interface GitFacts {
  root: string
  dirty: Map<string, string> // key -> repo-relative path
  commits: { hash: string; time: number; subject: string; files: Map<string, string> }[] // newest first
}

const keyOf = (rel: string) => (process.platform === 'win32' ? rel.toLowerCase() : rel)

// At most 30 seconds and 32 MB of output each (boundedRunCore.ts).
function runGit(cwd: string, args: string[]): Promise<string> {
  // GIT_OPTIONAL_LOCKS=0: `git status` mustn't even refresh the index.
  return gitText(cwd, args, { pre: ['-c', 'core.quotePath=false'], env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' } })
}

// A project folder's repository top, remembered (fewer short-lived programs: the 18 Nov 2026 freezes, where 98 git and
// 91 console-host starts in 33 s each ended threads that took the graphics driver's lock). Each review ran three git
// commands, each with its own console host; the top of a folder's repository doesn't change, so it is asked once per
// ROOT_KEEP_MS (and again whenever the folder's .git is gone), leaving two. Not a repository is not remembered.
const ROOT_KEEP_MS = 10 * 60_000
const roots = new Map<string, { root: string; at: number }>()
async function repoRoot(folder: string): Promise<string> {
  const kept = roots.get(folder)
  if (kept && Date.now() - kept.at < ROOT_KEEP_MS && fs.existsSync(path.join(kept.root, '.git'))) return kept.root
  const root = (await runGit(folder, ['rev-parse', '--show-toplevel'])).trim()
  roots.set(folder, { root, at: Date.now() })
  return root
}

export async function gitFacts(folder: string, since: number): Promise<GitFacts | null> {
  let root: string
  try {
    root = await repoRoot(folder)
  } catch {
    return null // not a repository
  }
  const status = await runGit(root, ['status', '--porcelain=v1', '-z', '-uall', '--no-renames'])
  const dirty = new Map<string, string>()
  for (const entry of status.split('\0')) {
    if (entry.length > 3) dirty.set(keyOf(entry.slice(3)), entry.slice(3))
  }
  const commits: GitFacts['commits'] = []
  try {
    const log = await runGit(root, [
      'log',
      '--no-renames',
      '--name-only',
      '--format=%x1e%H%x1f%ct%x1f%s',
      `--since=${new Date(since - 60_000).toISOString()}`,
      '-n',
      String(MAX_COMMITS),
      'HEAD'
    ])
    for (const record of log.split('\x1e')) {
      const [head, ...rest] = record.split('\n')
      const [hash, ct, subject] = head.split('\x1f')
      if (!hash || !ct) continue
      const files = new Map<string, string>()
      for (const f of rest) if (f.trim()) files.set(keyOf(f.trim()), f.trim())
      commits.push({ hash, time: Number(ct) * 1000, subject: subject ?? '', files })
    }
  } catch {
    // No commits yet.
  }
  return { root, dirty, commits }
}

// ---- Files every thread touches ----

// Files that nearly every change touches, whatever the project: they say nothing
// about which commit holds a thread's own work.
const SHARED_NAMES = new Set([
  '.gitignore', 'package.json', 'package-lock.json', 'yarn.lock', 'pnpm-lock.yaml', 'readme.md', 'changelog.md', 'claude.md', 'project_map.md', 'styles.css'
])
const SHARED_PATHS = ['src/main/index.ts', 'src/preload/index.ts', 'src/shared/types.ts']

export function isSharedFile(rel: string): boolean {
  const r = rel.replace(/\\/g, '/').toLowerCase()
  return SHARED_NAMES.has(r.slice(r.lastIndexOf('/') + 1)) || SHARED_PATHS.some((p) => r === p || r.endsWith('/' + p))
}

// Files (keys) that two or more threads changed: shared, so they can't tell whose commit is whose.
export function sharedKeysAcross(perThread: Iterable<Iterable<string>>): Set<string> {
  const seen = new Map<string, number>()
  for (const keys of perThread) for (const k of new Set(keys)) seen.set(k, (seen.get(k) ?? 0) + 1)
  return new Set([...seen].filter(([, n]) => n > 1).map(([k]) => k))
}

interface Touched {
  rel: string
  last: number
  times: number[]
}

// The repo-relative files (by key) that writes touched, with every write's time.
function touchedFiles(all: readonly FileWrite[], root: string | null): Map<string, Touched> {
  const touched = new Map<string, Touched>()
  for (const w of all) {
    const rel = root ? path.relative(root, w.path).split(path.sep).join('/') : w.path
    if (root && (!rel || rel.startsWith('..') || path.isAbsolute(rel) || rel === '.git' || rel.startsWith('.git/'))) continue
    const key = keyOf(rel)
    const seen = touched.get(key)
    touched.set(key, { rel, last: Math.max(seen?.last ?? 0, w.time || 0), times: [...(seen?.times ?? []), w.time || 0] })
  }
  return touched
}

// The keys of the files a thread touched, to find the shared ones (see computeReviews).
export function touchedKeysOf(writes: readonly FileWrite[] | null | undefined, root: string): string[] {
  return [...touchedFiles(writes ?? [], root).keys()]
}

// ---- The rules ----

export function classify(
  run: AgentRun,
  mark: ThreadMark | undefined,
  writes: FileWrite[] | null, // null: its transcript wasn't found
  report: string | undefined,
  git: GitFacts | null,
  sharedKeys?: ReadonlySet<string> // files other threads touched too (sharedKeysAcross)
): ThreadReview {
  const review: ThreadReview = { agentId: run.id, state: 'review', mark, uncommitted: [], committed: [], commits: 0 }
  if (mark === 'resolved') return { ...review, state: 'resolved' }
  // A handover's last reply is its handoff note, and an early end's is no report: never a question for you.
  review.question = run.handedOver || run.end ? undefined : findQuestion(report)

  // The files it touched, repo-relative, with its last write to each. Without
  // its transcript, the files Evani.App saw it edit (hook events) stand in.
  // A research helper's saved Prior art report is its delivery, not an uncommitted change.
  const own = (w: FileWrite[]) => (run.worker === RESEARCHER ? w.filter((x) => !isResearchFile(x.path)) : w)
  const all = own(writes ?? (run.files ?? []).map((f) => ({ path: f, time: run.endedAt ?? 0 })))
  const touched = touchedFiles(all, git ? git.root : null)
  if (writes === null && !run.files?.length) review.unknown = true

  // From its first write: a resumed thread's run starts again, but its earlier commits still count.
  const start = workStart(run.startedAt, all)
  if (!git) {
    review.noGit = true
    review.uncommitted = [...touched.values()].map((t) => t.rel)
  } else {
    // Oldest first, so "the first commit after a write" is a find. Equal times keep git's order, oldest first.
    const oldestFirst = [...git.commits].reverse().sort((x, y) => x.time - y.time)
    const firstAfter = (key: string, time: number) => oldestFirst.find((c) => c.time >= Math.max(time, start) - COMMIT_SLACK && c.files.has(key))
    const asThreadCommit = (c: GitFacts['commits'][number]): ThreadCommit => ({ hash: c.hash, short: c.hash.slice(0, 7), subject: c.subject, time: c.time })
    const ownHolders = new Map<string, ThreadCommit>() // commits holding a file that is its alone
    const sharedHolders = new Map<string, ThreadCommit>() // commits holding files others touch too
    for (const [key, t] of touched) {
      const lastWrite = t.last || run.endedAt || run.startedAt
      // The commit that took its last write: the first one after it.
      const commit = firstAfter(key, lastWrite)
      const rel = git.dirty.get(key) ?? commit?.files.get(key) ?? t.rel
      let holders: GitFacts['commits']
      if (git.dirty.has(key)) {
        // Changed now: its own part is committed only if a commit came after its last write
        // (what's changed now is then someone else's later work).
        if (!commit) {
          review.uncommitted.push(rel)
          continue
        }
        holders = [commit]
      } else {
        // Unchanged: committed since it started (if none came after its last write, the latest one).
        const found = commit ?? git.commits.find((c) => c.time >= start - COMMIT_SLACK && c.files.has(key))
        if (!found) continue // unchanged and never committed: reverted, ignored or temporary
        holders = [found]
      }
      review.committed.push(rel)
      // Earlier writes went into the first commit after each of them.
      for (const time of t.times) {
        const c = firstAfter(key, time)
        if (c && !holders.includes(c)) holders.push(c)
      }
      const into = isSharedFile(rel) || sharedKeys?.has(key) ? sharedHolders : ownHolders
      for (const c of holders) into.set(c.hash, asThreadCommit(c))
    }
    // Its commits are those holding a file of its own; a file others touch too never picks one
    // (only a thread with nothing but such files lists the commits those went into).
    const used = ownHolders.size ? ownHolders : sharedHolders
    review.commits = used.size
    // The earliest is the main one: later commits that hold the same shared files are other work.
    review.commit = [...used.values()].sort((a, b) => a.time - b.time)[0]
    // Its own commits (made while it worked), for the card's before-and-after.
    const committedKeys = new Set(review.committed.map(keyOf))
    // Committed only after it finished (you saved it later, from the Git tab or a merge): the commits that took
    // its own last writes stand in, so its card's "Compare before & after" still opens (laterOwnCommits).
    const own = laterOwnCommits(ownCommitsOf(git.commits, committedKeys, start, run.endedAt ?? Date.now()), git.commits, ownHolders)
    if (own.length) {
      review.ownCommits = own.map((c) => ({ hash: c.hash, short: c.hash.slice(0, 7), subject: c.subject, time: c.time }))
      review.ownFiles = review.committed.filter((rel) => own.some((c) => c.files.has(keyOf(rel))))
    }
  }
  review.uncommitted.sort()
  review.committed.sort()

  const changed = review.uncommitted.length + review.committed.length
  if (review.unknown) review.state = mark === 'verified' ? 'verified' : review.question ? 'waiting' : 'review'
  else if (!changed) review.state = review.question ? 'waiting' : 'done'
  else if (!review.uncommitted.length && !review.noGit) review.state = 'committed'
  else if (mark === 'verified') review.state = 'verified'
  else if (review.question) review.state = 'waiting'
  else review.state = 'review'
  return review
}

// ---- Putting it together ----

// Transcripts of finished workers rarely change, so each is read once and
// kept (just the files it wrote and its report) until its file changes.
// `named`: media and documents its commands name (for a card's "What to check", cardFiles.ts).
const scans = new Map<string, { file: string; size: number; mtimeMs: number; writes: FileWrite[]; named: FileWrite[]; report: string }>()
// A finished worker whose transcript isn't anywhere: not looked for again on every pass (transcriptMissCore.ts).
export const MISS_MS = 10 * 60_000
const misses = createMissMemory({ ttlMs: MISS_MS, max: 20_000 })

// What a thread wrote, the media its commands name, and its report (from its transcript, cached).
// For a thread carried on by fresh workers: all of theirs, with the latest one's report.
export async function threadFiles(project: Project, run: AgentRun): Promise<{ writes: FileWrite[]; named: FileWrite[]; report: string } | null> {
  const chain = threadOf(getActivity(project.id).runs, run.id)?.segments ?? [run]
  if (chain.length < 2) return scanRun(project, run)
  const scans = (await Promise.all(chain.map((s) => scanRun(project, s)))).filter((s) => !!s)
  if (!scans.length) return null
  return { writes: scans.flatMap((s) => s!.writes), named: scans.flatMap((s) => s!.named), report: scans[scans.length - 1]!.report }
}

// One worker's own final report, whole, from its transcript (the same cached scan its Threads row reads, before a chain's
// latest worker stands in for it): what Stage 5 S5 decides a recent end from (jobEndings.ts). Null: no transcript found.
export async function runReport(project: Project, run: AgentRun): Promise<string | null> {
  return (await scanRun(project, run))?.report ?? null
}

async function scanRun(project: Project, run: AgentRun): Promise<{ writes: FileWrite[]; named: FileWrite[]; report: string } | null> {
  const key = `${project.id}\n${run.id}`
  const cached = scans.get(key)
  if (cached) {
    const st = await fs.promises.stat(cached.file).catch(() => null)
    if (st && st.size === cached.size && st.mtimeMs === cached.mtimeMs) return cached
  }
  if (misses.known(key, run)) return null
  // An own-session worker's transcript is its <workerSessionId>.jsonl (workerTranscriptCore.ts).
  const scan = await scanAgentTranscript(project, run.id, undefined, run).catch(() => null)
  if (!scan) {
    misses.note(key, run)
    return null
  }
  misses.found(key)
  const entry = {
    file: scan.file,
    size: scan.size,
    mtimeMs: scan.mtimeMs,
    writes: writesFromTools(scan.tools, project.path),
    named: toolNamedPaths(scan.tools, project.path),
    report: scan.report
  }
  scans.set(key, entry)
  return entry
}

// Others that want each fresh review (attention.ts: a thread you closed here no
// longer needs you).
type ReviewListener = (project: Project, reviews: ThreadReviews) => void
const reviewListeners: ReviewListener[] = []
export function onThreadReviews(listener: ReviewListener): void {
  reviewListeners.push(listener)
}

// A thread carried on by fresh workers (src/shared/threadChain.ts) is reviewed as one:
// its latest worker's run, from the first worker's start, with every worker's files.
// Workers carried on by a later one get no review of their own (so no row or card).
function asThreads(all: AgentRun[]): { runs: AgentRun[]; chains: Map<string, AgentRun[]> } {
  const chains = new Map<string, AgentRun[]>()
  const runs: AgentRun[] = []
  for (const g of groupThreads(all)) {
    // Archived threads (threadTidyCore.ts) aren't reviewed: no row, no card; Restore brings them back.
    if (!g.head.endedAt || g.head.archived) continue
    if (g.segments.length === 1) {
      runs.push(g.head)
      continue
    }
    chains.set(g.head.id, g.segments)
    const files = [...new Set(g.segments.flatMap((s) => s.files ?? []))]
    runs.push({ ...g.head, startedAt: g.segments[0].startedAt, ...(files.length ? { files } : {}) })
  }
  return { runs, chains }
}

export const REVIEW_SLICE_MS = 12
async function computeReviews(project: Project, passiveStop?: () => boolean): Promise<ThreadReviews> {
  const checkActive = () => {
    if (passiveStop?.()) throw new Error('Storage review was interrupted')
  }
  checkActive()
  const { runs, chains } = asThreads(getActivity(project.id).runs)
  const marks = getThreadMarks(project.id)
  const markOf = (run: AgentRun): ThreadMark | undefined => marks[run.id] ?? (run.resolved ? 'resolved' : undefined)
  const open = runs.filter((r) => markOf(r) !== 'resolved')
  // Transcripts first: a resumed thread's first writes (and commits) come before its run's start.
  // A turn of the event loop every REVIEW_SLICE_MS (lag fix, 2026-10-26): a transcript found in its
  // cache, or remembered missing, resolves at once, so a project's hundreds of threads ran back to back
  // in one go without letting anything else in.
  const scanned = new Map<string, Awaited<ReturnType<typeof scanRun>>>()
  let sliceFrom = Date.now()
  for (const run of open) {
    checkActive()
    if (Date.now() - sliceFrom >= REVIEW_SLICE_MS) {
      await new Promise<void>((resolve) => setImmediate(resolve))
      sliceFrom = Date.now()
    }
    const chain = chains.get(run.id)
    if (!chain) {
      scanned.set(run.id, await scanRun(project, run))
      continue
    }
    // Every worker's writes; the report is the latest worker's.
    const scans: Awaited<ReturnType<typeof scanRun>>[] = []
    if (passiveStop) {
      // A long handover history must not open many transcript files at once.
      for (const segment of chain) {
        checkActive()
        scans.push(await scanRun(project, segment))
      }
    } else scans.push(...await Promise.all(chain.map((s) => scanRun(project, s))))
    const last = scans[scans.length - 1]
    const found = scans.filter((s) => !!s)
    scanned.set(run.id, found.length ? { writes: found.flatMap((s) => s!.writes), named: found.flatMap((s) => s!.named), report: last?.report ?? '' } : null)
  }
  const since = Math.min(Date.now(), ...open.map((r) => workStart(r.startedAt, scanned.get(r.id)?.writes)))
  checkActive()
  const git = open.length ? await gitFacts(project.path, since).catch(() => null) : null
  // The two passes below go over every thread's every file (a path worked out for each): for a project with
  // hundreds of finished threads that held this thread 45-100 ms in one go on every switch to the project
  // (scripts/project-switch-bench.mjs, 18 Nov 2026). The same turn of the event loop every REVIEW_SLICE_MS.
  const breathe = async (): Promise<void> => {
    checkActive()
    if (Date.now() - sliceFrom < REVIEW_SLICE_MS) return
    await new Promise<void>((resolve) => setImmediate(resolve))
    sliceFrom = Date.now()
  }
  // Files more than one thread touched can't tell whose commit is whose.
  let sharedKeys: Set<string> | undefined
  if (git) {
    const perThread: string[][] = []
    for (const r of runs) {
      await breathe()
      perThread.push(touchedKeysOf(scanned.get(r.id)?.writes ?? (r.files ?? []).map((f) => ({ path: f, time: 0 })), git.root))
    }
    sharedKeys = sharedKeysAcross(perThread)
  }
  const reviews: Record<string, ThreadReview> = {}
  for (const run of runs) {
    await breathe()
    const mark = markOf(run)
    if (mark === 'resolved') {
      reviews[run.id] = classify(run, mark, [], undefined, null)
      continue
    }
    const scan = scanned.get(run.id) ?? null
    reviews[run.id] = classify(run, mark, scan?.writes ?? null, scan?.report || run.summary, git, sharedKeys)
    // The run keeps only the start of a long report: the Threads row shows it all.
    if (scan?.report && scan.report.trim().length > (run.summary?.length ?? 0)) reviews[run.id].report = scan.report.trim()
  }
  const result: ThreadReviews = { reviews, checkedAt: Date.now(), ...(git ? { gitRoot: git.root } : {}) }
  // A background cleanup may need current Git evidence before the owner
  // has opened Threads. Do not mark anything, emit cards or warm UI state.
  if (passiveStop) { checkActive(); return result }
  lastReviews.set(project.id, result)
  // Each settled answer is kept on its run, so the next start shows it there at once (src/shared/rememberedReview.ts).
  try { rememberReviewStates(project.id, reviews) } catch { /* display help only: the review stands */ }
  for (const listener of reviewListeners) {
    try {
      listener(project, result)
    } catch {
      // A listener's problem mustn't break the review.
    }
  }
  return result
}

// The newest review of each project, kept in memory only. list_threads / get_thread read it
// (threadOverview.ts) instead of calling getThreadReviews, which runs git and tells the listeners
// above (they raise ready cards): the overview tools must not cause any of that. null: none yet this session.
const lastReviews = new Map<string, ThreadReviews>()
export const cachedThreadReviews = (projectId: string): ThreadReviews | null => lastReviews.get(projectId) ?? null

// One run per project at a time; calls meanwhile share one follow-up run.
const running = new Map<string, Promise<ThreadReviews>>()
const queued = new Map<string, Promise<ThreadReviews>>()

export function storageReviewSuperseded(id: string): boolean {
  return running.has(id) || queued.has(id) || lastReviews.has(id)
}

export async function reviewForStorage(project: Project, stop: () => boolean): Promise<ThreadReviews | undefined> {
  const busy = () => stop() || storageReviewSuperseded(project.id)
  if (busy()) return
  const reviewed = await computeReviews(project,busy).catch(() => undefined)
  if (!reviewed?.gitRoot || busy() || path.relative(project.path,reviewed.gitRoot)) return
  return reviewed
}

export function getThreadReviews(project: Project): Promise<ThreadReviews> {
  const next = queued.get(project.id)
  if (next) return next
  const start = () => {
    const run = computeReviews(project).finally(() => {
      if (running.get(project.id) === run) running.delete(project.id)
    })
    running.set(project.id, run)
    return run
  }
  const current = running.get(project.id)
  if (!current) return start()
  const follow = current
    .catch(() => undefined)
    .then(() => {
      queued.delete(project.id)
      return start()
    })
  queued.set(project.id, follow)
  return follow
}

// Mark a thread verified or resolved (null clears it). Resolved is mirrored
// on the run itself, as before.
export function markThread(project: Project, agentId: string, mark: ThreadMark | null): Promise<ThreadReviews> {
  setThreadMark(project.id, agentId, mark)
  const run = getActivity(project.id).runs.find((r) => r.id === agentId)
  if (run && !!run.resolved !== (mark === 'resolved')) setResolved(project.id, agentId, mark === 'resolved')
  return getThreadReviews(project)
}
