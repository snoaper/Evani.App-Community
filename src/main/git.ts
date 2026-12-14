// Git operations for the Git panel, using simple-git.
// Commands run at the repository root, so paths match `git status`. Each
// project only sees its own folder: if the project is a subfolder of a bigger
// repository, changes outside that folder are left out.

import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { Worker } from 'node:worker_threads'
import { GitPluginError, simpleGit, type SimpleGit } from 'simple-git'
import type { ArchivedChange, GitCommit, GitFile, GitStatus } from '../shared/types'
import { getGitArchive, updateGitArchive } from './store'
import { gitEnvironment, gitText, runBounded } from './boundedRunCore'

export interface Repo {
  git: SimpleGit
  root: string // repository root on disk
  prefix: string // the project folder relative to the root ('' when they're the same)
}

// Time limits. simple-git's "block" limit ends git once it has been silent
// (no output) this long. Reads get 2 minutes; anything that may wait on the
// network, a hook or a big checkout (pull, push, commit, stage, checkout) gets
// 10, so slow connections still work but nothing waits forever on a prompt.
export const READ_LIMIT_MS = 2 * 60_000
export const WRITE_LIMIT_MS = 10 * 60_000

// The clean git environment lives in boundedRunCore.ts (no Electron there) so
// every git runner can share it; re-exported here as the one public home.
export { gitEnvironment }
// Binary, streamed git with limits (Project sync's syncFilesCore.ts, which is Electron-free and so takes it from
// boundedRunCore.ts directly).
export { gitBytes, NO_PROMPT_GIT_ENV, type GitBytesOptions, type GitBytesResult } from './boundedRunCore'
const gitAt = (dir: string, limitMs = READ_LIMIT_MS, lockFree = false): SimpleGit => {
  const options = { baseDir: dir, timeout: { block: limitMs }, allowEnvironment: ['GIT_OPTIONAL_LOCKS', 'GIT_CEILING_DIRECTORIES'] }
  return simpleGit(options).env(gitEnvironment(process.env, lockFree))
}

// simple-git's time limit says only "block timeout reached": say it plainly.
async function plainTimeout<T>(what: string, limitMs: number, p: Promise<T>): Promise<T> {
  try {
    return await p
  } catch (e) {
    if (e instanceof GitPluginError && e.plugin === 'timeout') throw new Error(`${what} got no answer from git for ${Math.round(limitMs / 60_000)} minutes, so it was stopped.`)
    throw e
  }
}

export async function repo(folder: string, limitMs = READ_LIMIT_MS): Promise<Repo> {
  const root = (await plainTimeout('Finding the repository', READ_LIMIT_MS, gitAt(folder).revparse(['--show-toplevel']))).trim()
  const prefix = path.relative(root, folder).split(path.sep).join('/')
  return { git: gitAt(root, limitMs), root, prefix }
}

// The Git panel's reads with GIT_OPTIONAL_LOCKS=0, so `git status` doesn't
// take .git/index.lock and rewrite .git/index (which the Files tab watches,
// and which races agents' own git add / commit). Never retry a refused guard
// with the original ambient environment: that would restore unsafe overrides.

// One git command with its exit code and output, never a prompt or a sign-in window (the two-PC sync, pcSync.ts,
// which reads the code itself and decides; Git Credential Manager answers only from what it already holds).
export async function gitRunIn(folder: string, args: string[], timeoutMs = READ_LIMIT_MS): Promise<{ code: number; out: string; err: string }> {
  const env = { ...gitEnvironment(process.env, false), GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never', GIT_ASKPASS: '', SSH_ASKPASS: '' }
  const r = await runBounded('git', args, { cwd: folder, env, timeoutMs, maxBytes: 8 * 1024 * 1024 })
  if (r.error) return { code: 1, out: '', err: `git couldn't start (${r.error})` }
  return { code: r.timedOut ? 124 : (r.code ?? 1), out: r.stdout, err: r.stderr }
}

async function readLockFree<T>(dir: string, read: (git: SimpleGit) => Promise<T>): Promise<T> {
  return read(gitAt(dir, READ_LIMIT_MS, true))
}

// Git's output for commands whose output can be huge (a commit's patch, a
// diff): read through a cap instead of all of it, with a time limit.
async function cappedGit(root: string, args: string[], maxBytes: number): Promise<{ text: string; cut: boolean }> {
  const r = await runBounded('git', args, { cwd: root, env: gitEnvironment(process.env, true), timeoutMs: READ_LIMIT_MS, maxBytes })
  if (r.error) throw new Error(`git couldn't start (${r.error}).`)
  if (r.timedOut) throw new Error(`git ${args[0]} took longer than ${Math.round(READ_LIMIT_MS / 60_000)} minutes, so it was stopped.`)
  if (!r.tooLong && r.code !== 0) throw new Error(r.stderr.trim() || `git ${args[0]} failed (${r.code})`)
  return { text: r.stdout, cut: r.tooLong }
}

const inProject = (prefix: string, file: string) => !prefix || file === prefix || file.startsWith(prefix + '/')

// ---- When each change appeared ----

// Run `fn` over `items` with at most `limit` running at once.
async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length)
  let next = 0
  const worker = async () => {
    while (next < items.length) {
      const i = next++
      out[i] = await fn(items[i], i)
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker))
  return out
}
const HASH_CONCURRENCY = 8

function statNow(full: string): fs.Stats | null {
  try {
    return fs.statSync(full, { throwIfNoEntry: false }) ?? null
  } catch {
    return null
  }
}

// What we need to know about a file on disk.
export interface FileStat {
  mtimeMs: number
  size: number
  isFile: boolean
}

// Stat many files on a worker thread. On the main thread they'd queue behind
// libuv's small thread pool (async) or block it (sync), and the file
// watcher's first scan of a big folder keeps both busy: at 15k files, status
// took 11-26 s that way. On the worker it's about 0.3 s.
const STAT_WORKER = `
const { parentPort } = require('node:worker_threads')
const fs = require('node:fs')
parentPort.on('message', ({ id, paths }) => {
  const mtime = new Float64Array(paths.length)
  const size = new Float64Array(paths.length)
  const kind = new Uint8Array(paths.length) // 0 missing, 1 file, 2 other
  for (let i = 0; i < paths.length; i++) {
    try {
      const st = fs.statSync(paths[i], { throwIfNoEntry: false })
      if (!st) continue
      mtime[i] = st.mtimeMs
      size[i] = st.size
      kind[i] = st.isFile() ? 1 : 2
    } catch {}
  }
  parentPort.postMessage({ id, mtime, size, kind }, [mtime.buffer, size.buffer, kind.buffer])
})
`
type StatReply = { id: number; mtime: Float64Array; size: Float64Array; kind: Uint8Array }
let statWorker: Worker | null = null
let statId = 0
const statWaiting = new Map<number, { resolve: (r: StatReply) => void; reject: (e: unknown) => void }>()

function worker(): Worker {
  if (!statWorker) {
    const w = new Worker(STAT_WORKER, { eval: true })
    w.on('message', (reply: StatReply) => {
      statWaiting.get(reply.id)?.resolve(reply)
      statWaiting.delete(reply.id)
      if (!statWaiting.size) w.unref() // idle: don't keep the app alive
    })
    const fail = (error: unknown) => {
      statWorker = null
      for (const waiting of statWaiting.values()) waiting.reject(error)
      statWaiting.clear()
    }
    w.on('error', fail)
    w.on('exit', () => fail(new Error('stat worker stopped')))
    statWorker = w
  }
  statWorker.ref()
  return statWorker
}

export async function statAll(fulls: string[]): Promise<(FileStat | null)[]> {
  if (!fulls.length) return []
  let reply: StatReply
  try {
    const id = ++statId
    reply = await new Promise<StatReply>((resolve, reject) => {
      statWaiting.set(id, { resolve, reject })
      worker().postMessage({ id, paths: fulls })
    })
  } catch {
    // No worker: stat here instead.
    return fulls.map((full) => {
      const st = statNow(full)
      return st && { mtimeMs: st.mtimeMs, size: st.size, isFile: st.isFile() }
    })
  }
  return fulls.map((_, i) => (reply.kind[i] ? { mtimeMs: reply.mtime[i], size: reply.size[i], isFile: reply.kind[i] === 1 } : null))
}

// Files seen on disk this session, and when each was first seen gone, so a
// deletion we watched happen gets a real date.
const seenAlive = new Set<string>()
const seenGone = new Map<string, number>()

// When a deleted file went: the earlier of when we noticed (if we saw it
// before) and its folder's last change (deleting a file updates its folder).
function deletionTime(root: string, file: string, folderTimes: Map<string, number | undefined>): { at?: number; approx: boolean } {
  const key = `${root}\n${file}`
  if (!seenGone.has(key)) seenGone.set(key, Date.now())
  const observed = seenAlive.has(key) ? seenGone.get(key) : undefined
  const folderTime = (dir: string): number | undefined => {
    if (!folderTimes.has(dir)) {
      const st = statNow(path.join(root, dir))
      folderTimes.set(dir, st ? st.mtimeMs : dir === '.' ? undefined : folderTime(path.posix.dirname(dir)))
    }
    return folderTimes.get(dir)
  }
  const times = [observed, folderTime(path.posix.dirname(file))].filter((t): t is number => t !== undefined)
  return { at: times.length ? Math.min(...times) : undefined, approx: observed === undefined }
}

// ---- Archived changes (Evani.App-only: nothing in the repo changes) ----

const MAX_HASH_SIZE = 5 * 1024 * 1024
const HASH_LIMIT = 1000 // only hash contents when archiving this many files or fewer
const hashes = new Map<string, string>() // full path + mtime + size -> sha1

async function contentHash(full: string, st: FileStat): Promise<string | undefined> {
  if (!st.isFile || st.size > MAX_HASH_SIZE) return undefined
  const key = `${full}\n${st.mtimeMs}\n${st.size}`
  let hash = hashes.get(key)
  if (!hash) {
    hash = crypto.createHash('sha1').update(await fs.promises.readFile(full)).digest('hex')
    if (hashes.size > 20_000) hashes.clear()
    hashes.set(key, hash)
  }
  return hash
}

// Is the file still the change you archived? Returns the (maybe refreshed)
// entry, or null when it changed again and should come back to Pending.
async function stillArchived(entry: ArchivedChange, full: string, st: FileStat | null): Promise<ArchivedChange | null> {
  if (!st) return entry.deleted ? entry : null
  if (entry.deleted) return null // it came back
  if (entry.mtimeMs === st.mtimeMs && entry.size === st.size) return entry
  if (entry.hash && entry.size === st.size && (await contentHash(full, st).catch(() => undefined)) === entry.hash) {
    return { ...entry, mtimeMs: st.mtimeMs } // touched, but the same content
  }
  return null
}

// Mark archived files, and forget archive entries for files that changed
// again, were committed or were discarded.
async function applyArchive(projectId: string, root: string, files: GitFile[], stats: (FileStat | null)[]): Promise<void> {
  const saved = getGitArchive(projectId)
  if (!Object.keys(saved).length) return
  const drop = new Map<string, number>() // path -> the archivedAt we looked at
  const refresh = new Map<string, ArchivedChange>()
  const listed = new Set(files.map((f) => f.path))
  for (const [p, entry] of Object.entries(saved)) if (!listed.has(p)) drop.set(p, entry.archivedAt)
  const archived = files.map((f, i) => [f, stats[i]] as const).filter(([f]) => saved[f.path])
  await mapLimit(archived, HASH_CONCURRENCY, async ([f, st]) => {
    const entry = saved[f.path]
    const kept = await stillArchived(entry, path.join(root, f.path), st)
    if (!kept) {
      drop.set(f.path, entry.archivedAt)
      return
    }
    f.archivedAt = kept.archivedAt
    if (kept !== entry) refresh.set(f.path, kept)
  })
  if (!drop.size && !refresh.size) return
  // Check again on write: you may have archived something meanwhile.
  updateGitArchive(projectId, (entries) => {
    for (const [p, at] of drop) if (entries[p]?.archivedAt === at) delete entries[p]
    for (const [p, entry] of refresh) if (entries[p]?.archivedAt === entry.archivedAt) entries[p] = entry
  })
}

export async function gitArchive(folder: string, projectId: string, files: string[]): Promise<string> {
  const { root } = await repo(folder)
  const base = path.resolve(root) + path.sep
  const now = Date.now()
  const hash = files.length <= HASH_LIMIT
  const fulls = files.map((file) => path.resolve(root, file))
  const stats = await statAll(fulls)
  const entries = await mapLimit(files, HASH_CONCURRENCY, async (file, i): Promise<[string, ArchivedChange] | null> => {
    const full = fulls[i]
    if (!full.startsWith(base)) return null
    const st = stats[i]
    if (!st) return [file, { deleted: true, archivedAt: now }]
    const sha = hash ? await contentHash(full, st).catch(() => undefined) : undefined
    return [file, { mtimeMs: st.mtimeMs, size: st.size, ...(sha ? { hash: sha } : {}), archivedAt: now }]
  })
  const kept = entries.filter((e): e is [string, ArchivedChange] => !!e)
  updateGitArchive(projectId, (all) => {
    for (const [file, entry] of kept) all[file] = entry
  })
  return `Archived ${kept.length} ${kept.length === 1 ? 'change' : 'changes'}. They're hidden from Pending until they change again; nothing in the repo was touched.`
}

export function gitUnarchive(projectId: string, files: string[]): string {
  updateGitArchive(projectId, (all) => {
    for (const file of files) delete all[file]
  })
  return `Moved ${files.length} ${files.length === 1 ? 'change' : 'changes'} back to Pending.`
}

// ---- Status ----

async function readStatus(folder: string, projectId?: string): Promise<GitStatus> {
  const notRepo: GitStatus = { isRepo: false, root: '', prefix: '', branch: '', tracking: null, ahead: 0, behind: 0, files: [], branches: [], remotes: [] }
  if (!(await plainTimeout('Checking for a repository', READ_LIMIT_MS, gitAt(folder).checkIsRepo()))) return notRepo

  const { root, prefix } = await repo(folder)
  const [status, branches, remotes] = await plainTimeout(
    'Reading the changes',
    READ_LIMIT_MS,
    readLockFree(root, (git) => Promise.all([git.status(), git.branchLocal(), git.getRemotes()]))
  )
  const files: GitFile[] = status.files
    .filter((f) => inProject(prefix, f.path))
    .map((f) => ({ path: f.path, index: f.index, workingDir: f.working_dir }))

  // When each change appeared, so the Git tab can date and sort them and tell
  // finished work from work in progress.
  const stats = await statAll(files.map((f) => path.join(root, f.path)))
  const folderTimes = new Map<string, number | undefined>()
  files.forEach((f, i) => {
    const st = stats[i]
    const key = `${root}\n${f.path}`
    if (st) {
      f.modifiedAt = st.mtimeMs
      seenAlive.add(key)
      seenGone.delete(key)
    } else {
      const { at, approx } = deletionTime(root, f.path.replace(/\/$/, ''), folderTimes)
      if (at !== undefined) f.deletedAt = at
      f.deletedApprox = approx
    }
  })
  if (projectId) await applyArchive(projectId, root, files, stats)

  return {
    isRepo: true,
    root,
    prefix,
    branch: status.current || '',
    tracking: status.tracking,
    ahead: status.ahead,
    behind: status.behind,
    files,
    branches: branches.all,
    remotes: remotes.map((r) => r.name)
  }
}

// One status run per folder at a time. Calls that arrive meanwhile share a
// single follow-up run, so a burst of file changes doesn't pile up work.
const statusRuns = new Map<string, Promise<GitStatus>>()
const statusNext = new Map<string, Promise<GitStatus>>()

export function gitStatus(folder: string, projectId?: string): Promise<GitStatus> {
  const key = `${folder}\n${projectId ?? ''}`
  const queued = statusNext.get(key)
  if (queued) return queued
  const start = () => {
    const run = readStatus(folder, projectId).finally(() => {
      if (statusRuns.get(key) === run) statusRuns.delete(key)
    })
    statusRuns.set(key, run)
    return run
  }
  const running = statusRuns.get(key)
  if (!running) return start()
  const next = running
    .catch(() => undefined)
    .then(() => {
      statusNext.delete(key)
      return start()
    })
  statusNext.set(key, next)
  return next
}

// ---- .gitignore ----

// Add one line to the project's .gitignore (only when you click the button).
export async function gitIgnore(folder: string, pattern: string): Promise<string> {
  const line = pattern.trim()
  if (!line || /[\r\n]/.test(line) || line.split('/').includes('..')) throw new Error('Not a usable .gitignore pattern.')
  const file = path.join(folder, '.gitignore')
  const current = fs.existsSync(file) ? await fs.promises.readFile(file, 'utf8') : ''
  if (current.split(/\r?\n/).some((l) => l.trim() === line)) return `${line} is already in .gitignore`
  const eol = current.includes('\r\n') ? '\r\n' : '\n'
  const sep = current && !current.endsWith('\n') ? eol : ''
  await fs.promises.appendFile(file, `${sep}${line}${eol}`)
  return `Added ${line} to .gitignore`
}

// Run git with a long list of paths fed on stdin (NUL-separated), which
// avoids the Windows command-line limit and one process per 100 files.
// At most 10 minutes (it adds or restores files, which can take a while).
async function gitWithPaths(root: string, args: string[], paths: string[]): Promise<void> {
  await gitText(root, [...args, '--pathspec-from-file=-', '--pathspec-file-nul'], {
    pre: ['--literal-pathspecs'],
    input: paths.join('\0'),
    timeoutMs: WRITE_LIMIT_MS,
    maxBytes: 16 * 1024 * 1024
  })
}

export async function gitInit(folder: string): Promise<void> {
  await plainTimeout('Setting up git', READ_LIMIT_MS, gitAt(folder).raw(['init', '-b', 'main']))
}

// Recent commits that touched this project's folder.
export async function gitLog(folder: string, limit = 40): Promise<GitCommit[]> {
  const { git, prefix } = await repo(folder)
  try {
    const log = await git.log({ maxCount: limit, ...(prefix ? { file: prefix } : {}) })
    return log.all.map((c) => ({ hash: c.hash, subject: c.message, body: c.body.trim(), author: c.author_name, date: c.date }))
  } catch {
    return [] // no commits yet
  }
}

const SHOW_CHARS = 300_000
const DIFF_MAX_BYTES = 8 * 1024 * 1024

// One commit: its message, the files it changed, and the patch (only the
// first part of a huge one is read, not all of it).
export async function gitShow(folder: string, hash: string): Promise<string> {
  // Only a commit id: git is run directly here, so nothing else may reach its options.
  if (!/^[0-9a-f]{4,64}$/i.test(hash)) throw new Error('Not a commit id.')
  const { root } = await repo(folder)
  const { text } = await cappedGit(root, ['show', hash, '--stat', '--patch', '--format=commit %H%nAuthor: %an%nDate:   %ad%n%n%B'], SHOW_CHARS * 4)
  return text.slice(0, SHOW_CHARS)
}

export async function gitDiff(folder: string, file: string, staged: boolean, untracked: boolean): Promise<string> {
  const { root } = await repo(folder)
  if (untracked) {
    // A new file has no diff yet, so show its whole content as added lines.
    const text = fs.readFileSync(path.join(root, file), 'utf8').slice(0, 200_000)
    return `new file: ${file}\n` + text.split('\n').map((line) => '+' + line).join('\n')
  }
  const { text, cut } = await cappedGit(root, staged ? ['diff', '--cached', '--', file] : ['diff', '--', file], DIFF_MAX_BYTES)
  return cut ? `${text}\n… (the rest of this diff is too long to show)` : text
}

// No files means "everything in this project". Long lists go to git on stdin
// to stay under the Windows command-line limit.
const MANY_PATHS = 50

// Git checks every path given against every changed file, so thousands of
// paths are slow. Swap in a whole folder wherever every change inside it is
// in the list (e.g. "dist/" instead of its 3,000 files).
async function compactPaths(git: SimpleGit, prefix: string, files: string[]): Promise<string[]> {
  if (files.length <= MANY_PATHS) return files
  const changed = (await git.status()).files.map((f) => f.path.replace(/\/$/, ''))
  const dirsOf = (p: string) => {
    const parts = p.split('/')
    return parts.slice(0, -1).map((_, i) => parts.slice(0, i + 1).join('/'))
  }
  const total = new Map<string, number>()
  for (const p of changed) for (const d of dirsOf(p)) total.set(d, (total.get(d) ?? 0) + 1)
  const wanted = new Map<string, number>()
  const unique = [...new Set(files.map((f) => f.replace(/\/$/, '')))]
  const isChanged = new Set(changed)
  for (const p of unique) if (isChanged.has(p)) for (const d of dirsOf(p)) wanted.set(d, (wanted.get(d) ?? 0) + 1)
  const out = new Set<string>()
  for (const p of unique) {
    // The outermost folder inside the project that's fully covered.
    const dir = dirsOf(p).find((d) => (!prefix || d === prefix || d.startsWith(prefix + '/')) && wanted.get(d) === total.get(d))
    out.add(dir ?? p)
  }
  return [...out]
}

export function gitStage(folder: string, files: string[]): Promise<void> {
  return plainTimeout('Staging', WRITE_LIMIT_MS, (async () => {
    const { git, root, prefix } = await repo(folder, WRITE_LIMIT_MS)
    const targets = files.length ? await compactPaths(git, prefix, files) : [prefix || '.']
    if (targets.length > MANY_PATHS) return gitWithPaths(root, ['add', '-A'], targets)
    await git.raw(['add', '-A', '--', ...targets])
  })())
}

export function gitUnstage(folder: string, files: string[]): Promise<void> {
  return plainTimeout('Unstaging', WRITE_LIMIT_MS, (async () => {
    const { git, root, prefix } = await repo(folder, WRITE_LIMIT_MS)
    const targets = files.length ? await compactPaths(git, prefix, files) : [prefix || '.']
    const many = targets.length > MANY_PATHS
    try {
      if (many) await gitWithPaths(root, ['restore', '--staged'], targets)
      else await git.raw(['restore', '--staged', '--', ...targets])
    } catch {
      // A repo with no commits yet has nothing to restore from.
      if (many) await gitWithPaths(root, ['rm', '-r', '--cached', '--quiet'], targets)
      else await git.raw(['rm', '-r', '--cached', '--quiet', '--', ...targets])
    }
  })())
}

export function gitCommit(folder: string, message: string): Promise<string> {
  return plainTimeout('Committing', WRITE_LIMIT_MS, (async () => {
    const { git } = await repo(folder, WRITE_LIMIT_MS)
    const result = await git.commit(message)
    if (!result.commit) throw new Error('Nothing staged to commit.')
    return `Committed ${result.commit} on ${result.branch}`
  })())
}

export function gitPull(folder: string): Promise<string> {
  return plainTimeout('Pulling', WRITE_LIMIT_MS, (async () => {
    const { git } = await repo(folder, WRITE_LIMIT_MS)
    const result = await git.pull()
    return `Pulled: ${result.summary.changes} changed, +${result.summary.insertions} -${result.summary.deletions}`
  })())
}

export function gitPush(folder: string): Promise<string> {
  return plainTimeout('Pushing', WRITE_LIMIT_MS, (async () => {
    const { git } = await repo(folder, WRITE_LIMIT_MS)
    const status = await git.status()
    if (status.tracking) {
      await git.push()
      return `Pushed to ${status.tracking}`
    }
    // First push of this branch: set its upstream on the first remote.
    const remotes = await git.getRemotes()
    if (!remotes.length) throw new Error('No remote configured. Add one with `git remote add <name> <url>`.')
    await git.push(['-u', remotes[0].name, status.current || 'HEAD'])
    return `Pushed to ${remotes[0].name}/${status.current}`
  })())
}

export function gitCheckout(folder: string, branch: string): Promise<void> {
  return plainTimeout('Switching branch', WRITE_LIMIT_MS, (async () => {
    const { git } = await repo(folder, WRITE_LIMIT_MS)
    await git.checkout(branch)
  })())
}

export function gitCreateBranch(folder: string, branch: string): Promise<void> {
  return plainTimeout('Creating the branch', WRITE_LIMIT_MS, (async () => {
    const { git } = await repo(folder, WRITE_LIMIT_MS)
    await git.checkoutLocalBranch(branch)
  })())
}
