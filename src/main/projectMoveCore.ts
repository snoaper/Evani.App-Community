// Moving a project to a new folder, safely (src/shared/projectPath.ts says what the user sees; the app's
// wiring is src/main/projectMove.ts). Electron-free: tests/projectMove.test.mjs runs it on throwaway
// folders and repos.
//
// performMove, in this order, and nothing out of it:
//   1. preflight     refuse a destination that is the project's folder, inside it, holding it, another
//                    project's, or not empty; the source must be there. Free space is checked once the
//                    source has been counted.
//   2. quiet         the app stops its watchers on the folder (and closes idle sessions in it).
//   3. copy          Node fs only, file by file (never a rename, so a move across drives is the same
//                    copy); links are made again as links, never followed; times are kept.
//   4. verify        the source is counted again (a change during the copy means "try again later"),
//                    the copy must have every file, folder and link with the same sizes, and git's HEAD,
//                    status and remotes must match.
//   5. switch        every stored reference to the old folder changes in one all-or-nothing step
//                    (runAllOrNothing: a step that fails undoes the ones before it).
//   6. worktrees     `git worktree repair` points the project's worktrees at the new folder, then each
//                    is checked to resolve there (undone with a repair from the old folder on failure).
//   7. reopen        the app opens the project from the new place.
// On any failure: the stored references keep the original folder, the original files are never
// touched (nothing here writes to, renames or deletes anything inside the source), and the partial
// copy is removed (only what this move made: a destination folder that was there, empty, stays).

import fs from 'node:fs'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { gitEnvironment } from './boundedRunCore'
import { normalFolder, sameFolder } from './projectFolderCore'
import type { PendingPathMove, PathMoveStatus, RelinkCheck } from '../shared/projectPath'
import { waitingLine } from '../shared/projectPath'

type Platform = NodeJS.Platform

// ---- Folders ----

/** True when `child` is strictly inside `parent` (not the same folder). */
export function isInside(child: string, parent: string, platform: Platform = process.platform): boolean {
  const c = normalFolder(child, platform)
  const p = normalFolder(parent, platform)
  if (c === p) return false
  const sep = platform === 'win32' ? '\\' : '/'
  return c.startsWith(p.endsWith(sep) ? p : p + sep)
}

/** A folder's path with any \\?\ prefix Windows link targets carry taken off. */
function plainTarget(target: string): string {
  return target.replace(/^\\\\\?\\/, '')
}

/** `s` with the folder `from` (or anything inside it) changed to `to`; any other string as it was. */
export function rewritePath(s: string, from: string, to: string, platform: Platform = process.platform): string {
  const p = platform === 'win32' ? path.win32 : path.posix
  if (typeof s !== 'string' || !s || !p.isAbsolute(s)) return s
  if (sameFolder(s, from, platform)) return to
  const fromN = normalFolder(from, platform)
  const sep = platform === 'win32' ? '\\' : '/'
  const head = fromN.endsWith(sep) ? fromN : fromN + sep
  const sN = platform === 'win32' ? s.replace(/\//g, '\\').toLowerCase() : s
  if (!sN.startsWith(head)) return s
  return p.join(to, s.slice(head.length))
}

/** A deep copy of `value` with every path string into `from` pointing into `to` instead (keys too when asked). */
export function rewritePaths<T>(value: T, from: string, to: string, o: { keys?: boolean; platform?: Platform } = {}): T {
  const platform = o.platform ?? process.platform
  const walk = (v: unknown): unknown => {
    if (typeof v === 'string') return rewritePath(v, from, to, platform)
    if (Array.isArray(v)) return v.map(walk)
    if (v && typeof v === 'object') {
      const out: Record<string, unknown> = {}
      for (const [k, x] of Object.entries(v as Record<string, unknown>)) out[o.keys ? rewritePath(k, from, to, platform) : k] = walk(x)
      return out
    }
    return v
  }
  return walk(value) as T
}

// ---- 1. Preflight ----

export interface PreflightInput {
  source: string
  dest: string
  projectId: string
  projects: readonly { id: string; name: string; path: string }[]
  platform?: Platform
  /** The folder Restart & update builds from (Evani.App's own code folder): it can't be moved. */
  protectedFolder?: string
}

export const OWN_FOLDER_MESSAGE = 'This is Evani.App’s own code folder. Moving it would stop app updates working, so it can’t be moved here.'

/** Why the move can't go there, in plain words; null when it can. Reads the disk (exists, is it empty). */
export function preflightMove(o: PreflightInput): string | null {
  const platform = o.platform ?? process.platform
  const p = platform === 'win32' ? path.win32 : path.posix
  if (o.protectedFolder && sameFolder(o.source, o.protectedFolder, platform)) return OWN_FOLDER_MESSAGE
  const dest = String(o.dest ?? '').trim()
  if (!dest) return 'Pick a folder for the project to move to.'
  if (!p.isAbsolute(dest)) return 'Pick a full folder, such as D:\\Projects\\My project.'
  if (p.parse(p.resolve(dest)).root === p.resolve(dest)) return 'A whole drive can’t be the project’s folder. Pick or make a folder on it.'
  if (sameFolder(o.source, dest, platform)) return 'That’s the folder the project is already in.'
  if (isInside(dest, o.source, platform)) return 'The new place can’t be inside the project’s own folder.'
  if (isInside(o.source, dest, platform)) return 'The new place can’t be a folder that holds the project.'
  for (const other of o.projects) {
    if (other.id === o.projectId) continue
    if (sameFolder(other.path, dest, platform)) return `That folder belongs to the project “${other.name}”.`
    if (isInside(dest, other.path, platform)) return `That’s inside the folder of the project “${other.name}”.`
    if (isInside(other.path, dest, platform)) return `That folder holds the project “${other.name}”.`
  }
  let srcStat: fs.Stats
  try {
    srcStat = fs.statSync(o.source)
  } catch {
    return `The project’s folder can’t be found at ${o.source}. If you moved it yourself, use “Relink only”.`
  }
  if (!srcStat.isDirectory()) return `${o.source} isn’t a folder.`
  let destStat: fs.Stats | null = null
  try {
    destStat = fs.lstatSync(dest)
  } catch {
    destStat = null
  }
  if (destStat) {
    if (!destStat.isDirectory() || destStat.isSymbolicLink()) return 'Something that isn’t a plain folder is already at that place.'
    let names: string[]
    try {
      names = fs.readdirSync(dest)
    } catch {
      return 'That folder can’t be read.'
    }
    if (names.length) return 'That folder isn’t empty. Pick an empty folder, or a new one, so nothing in it gets mixed up or replaced.'
  } else {
    const parent = p.dirname(p.resolve(dest))
    try {
      if (!fs.statSync(parent).isDirectory()) return `${parent} isn’t a folder.`
    } catch {
      return `The folder ${parent} doesn’t exist. Pick a place that does.`
    }
  }
  return null
}

/** Where to put the project when the user picked `picked`: the folder itself if it's empty or new, else a new folder named after the project inside it. */
export function suggestDest(picked: string, sourceName: string, exists: (p: string) => boolean, isEmpty: (p: string) => boolean, platform: Platform = process.platform): string {
  const p = platform === 'win32' ? path.win32 : path.posix
  if (!exists(picked) || isEmpty(picked)) return picked
  const base = sourceName.replace(/[<>:"/\\|?*\u0000-\u001f]+/g, '-').replace(/[. ]+$/, '') || 'project'
  let name = base
  for (let n = 2; exists(p.join(picked, name)) && n < 1000; n++) name = `${base} ${n}`
  return p.join(picked, name)
}

// ---- Counting a folder ----

export interface TreeEntry {
  rel: string // relative, with the platform's separators ('' never appears: the root isn't listed)
  kind: 'dir' | 'file' | 'link'
  size: number
  mtimeMs: number
  target?: string // a link's target as stored
  targetDir?: boolean // the link points at a folder (a junction on Windows)
}

export interface Tree {
  entries: TreeEntry[] // folders before what's in them
  files: number
  bytes: number
}

export class MoveStopped extends Error {
  constructor(why = 'stopped') {
    super(why)
    this.name = 'MoveStopped'
  }
}

const check = (signal?: AbortSignal) => {
  if (signal?.aborted) throw new MoveStopped(String(signal.reason ?? 'stopped'))
}

/** Every folder, file and link under `root` (links are listed, never followed). */
export async function scanTree(root: string, signal?: AbortSignal): Promise<Tree> {
  const entries: TreeEntry[] = []
  let files = 0
  let bytes = 0
  const stack: string[] = ['']
  while (stack.length) {
    check(signal)
    const rel = stack.pop()!
    const dir = rel ? path.join(root, rel) : root
    const names = await fs.promises.readdir(dir)
    const kids: string[] = []
    for (const name of names) {
      const r = rel ? path.join(rel, name) : name
      const full = path.join(root, r)
      const st = await fs.promises.lstat(full)
      if (st.isSymbolicLink()) {
        const target = await fs.promises.readlink(full)
        let targetDir = false
        try {
          targetDir = (await fs.promises.stat(full)).isDirectory()
        } catch {
          // A link to nothing: made again as it was (a file link).
        }
        entries.push({ rel: r, kind: 'link', size: 0, mtimeMs: st.mtimeMs, target, targetDir })
      } else if (st.isDirectory()) {
        entries.push({ rel: r, kind: 'dir', size: 0, mtimeMs: st.mtimeMs })
        kids.push(r)
      } else if (st.isFile()) {
        entries.push({ rel: r, kind: 'file', size: st.size, mtimeMs: st.mtimeMs })
        files++
        bytes += st.size
      }
      // Anything else (a socket, a device) has no place in a project folder: skipped.
    }
    for (let i = kids.length - 1; i >= 0; i--) stack.push(kids[i])
  }
  // Sorted by path: a folder's path is a prefix of what's in it, so it always comes first.
  entries.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0))
  return { entries, files, bytes }
}

// ---- 3. Copy ----

export interface CopyProgress {
  copied: number
  total: number
  bytesCopied: number
  bytesTotal: number
}

/** A link's target in the copy: one that pointed inside the source points inside the copy. */
export function copiedLinkTarget(target: string, source: string, dest: string, platform: Platform = process.platform): string {
  const t = plainTarget(target)
  const p = platform === 'win32' ? path.win32 : path.posix
  if (!p.isAbsolute(t)) return target
  return rewritePath(t, source, dest, platform)
}

/** Copy the counted tree into `dest` (made if missing). Never overwrites: every file is new there. */
export async function copyTree(
  source: string,
  dest: string,
  tree: Tree,
  o: { signal?: AbortSignal; onProgress?: (p: CopyProgress) => void; failAfter?: number; platform?: Platform } = {}
): Promise<void> {
  const platform = o.platform ?? process.platform
  await fs.promises.mkdir(dest, { recursive: true })
  const total = tree.entries.length
  let copied = 0
  let bytesCopied = 0
  let lastTell = 0
  const tell = (force = false) => {
    const now = Date.now()
    if (!force && now - lastTell < 250) return
    lastTell = now
    o.onProgress?.({ copied, total, bytesCopied, bytesTotal: tree.bytes })
  }
  for (const e of tree.entries) {
    check(o.signal)
    if (o.failAfter !== undefined && copied >= o.failAfter) throw new Error('A file couldn’t be copied (a test stopped the copy partway).')
    const from = path.join(source, e.rel)
    const to = path.join(dest, e.rel)
    if (e.kind === 'dir') {
      await fs.promises.mkdir(to)
    } else if (e.kind === 'file') {
      await fs.promises.copyFile(from, to, fs.constants.COPYFILE_EXCL)
      const t = new Date(e.mtimeMs)
      await fs.promises.utimes(to, t, t).catch(() => {})
      bytesCopied += e.size
    } else {
      const target = copiedLinkTarget(e.target ?? '', source, dest, platform)
      const type = platform === 'win32' ? (e.targetDir ? (path.win32.isAbsolute(plainTarget(target)) ? 'junction' : 'dir') : 'file') : undefined
      await fs.promises.symlink(platform === 'win32' && type === 'junction' ? plainTarget(target) : target, to, type)
    }
    copied++
    tell()
  }
  tell(true)
}

// ---- 4. Verify ----

/** What doesn't match between the counted source and the copy, in plain words (none: it matches). */
export async function verifyCopy(source: string, dest: string, tree: Tree, platform: Platform = process.platform): Promise<string[]> {
  const copy = await scanTree(dest)
  const problems: string[] = []
  if (copy.entries.length !== tree.entries.length) problems.push(`The copy has ${copy.entries.length} files and folders; the original has ${tree.entries.length}.`)
  if (copy.bytes !== tree.bytes) problems.push(`The copy holds ${copy.bytes} bytes; the original holds ${tree.bytes}.`)
  const byRel = new Map(copy.entries.map((e) => [e.rel, e]))
  for (const e of tree.entries) {
    const c = byRel.get(e.rel)
    if (!c) problems.push(`Missing in the copy: ${e.rel}`)
    else if (c.kind !== e.kind) problems.push(`Not the same kind in the copy: ${e.rel}`)
    else if (e.kind === 'file' && c.size !== e.size) problems.push(`A different size in the copy: ${e.rel}`)
    else if (e.kind === 'link') {
      const want = normalLink(copiedLinkTarget(e.target ?? '', source, dest, platform), platform)
      if (normalLink(c.target ?? '', platform) !== want) problems.push(`A link points somewhere else in the copy: ${e.rel}`)
    }
    if (problems.length > 20) break
  }
  return problems
}

const normalLink = (t: string, platform: Platform) => {
  const x = plainTarget(t).replace(/[\\/]+$/, '')
  return platform === 'win32' ? x.replace(/\//g, '\\').toLowerCase() : x
}

/** True when the source is no longer as it was counted (something wrote to it during the copy). */
export async function sourceChanged(source: string, tree: Tree): Promise<string | null> {
  const now = await scanTree(source)
  if (now.entries.length !== tree.entries.length || now.bytes !== tree.bytes) return 'Files in the project changed while it was being copied.'
  for (let i = 0; i < now.entries.length; i++) {
    const a = now.entries[i]
    const b = tree.entries[i]
    if (a.rel !== b.rel || a.kind !== b.kind || a.size !== b.size || (a.kind === 'file' && Math.abs(a.mtimeMs - b.mtimeMs) > 1)) return `A file in the project changed while it was being copied (${a.rel}).`
  }
  return null
}

// ---- git ----

export function git(cwd: string, args: string[], timeoutMs = 120_000): Promise<string> {
  return new Promise((resolve, reject) => {
    // --no-optional-locks: reading git's status never rewrites the index, so the original stays untouched.
    execFile('git', ['--no-optional-locks', '-c', `safe.directory=${cwd.replace(/\\/g, '/')}`, '-C', cwd, ...args], { windowsHide: true, timeout: timeoutMs, maxBuffer: 64 * 1024 * 1024, encoding: 'utf8', env: gitEnvironment(process.env, true) }, (err, stdout, stderr) => {
      if (err) reject(new Error(String(stderr || err.message).trim()))
      else resolve(stdout)
    })
  })
}

export interface GitInfo {
  git: boolean
  head?: string // 'none' in a repo with no commit yet
  status?: string
  remotes?: string
  subject?: string // the last commit's title, for the relink lines
}

export async function gitInfo(dir: string): Promise<GitInfo> {
  if (!fs.existsSync(path.join(dir, '.git'))) return { git: false }
  const head = (await git(dir, ['rev-parse', 'HEAD']).catch(() => 'none')).trim()
  const status = await git(dir, ['status', '--porcelain=v1', '-z', '--untracked-files=all'])
  const remotes = (await git(dir, ['remote', '-v']).catch(() => ''))
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
    .sort()
    .join('\n')
  const subject = head === 'none' ? '' : (await git(dir, ['log', '-1', '--format=%s']).catch(() => '')).trim()
  return { git: true, head, status, remotes, subject }
}

/** What differs between the original's git and the copy's, in plain words (none: they match). */
export function gitDifferences(a: GitInfo, b: GitInfo): string[] {
  const out: string[] = []
  if (a.git !== b.git) out.push(a.git ? 'The copy isn’t a git folder.' : 'The copy is a git folder; the original isn’t.')
  if (!a.git || !b.git) return out
  if (a.head !== b.head) out.push('git’s last commit (HEAD) isn’t the same in the copy.')
  if (a.status !== b.status) out.push('git’s list of changed files isn’t the same in the copy.')
  if (a.remotes !== b.remotes) out.push('git’s remotes aren’t the same in the copy.')
  return out
}

/** The project's other worktrees (full paths), as git lists them; none when it isn't git. */
export async function listWorktrees(repo: string): Promise<string[]> {
  if (!fs.existsSync(path.join(repo, '.git'))) return []
  const out = await git(repo, ['worktree', 'list', '--porcelain']).catch(() => '')
  const trees = out
    .split(/\r?\n/)
    .filter((l) => l.startsWith('worktree '))
    .map((l) => path.resolve(l.slice('worktree '.length).trim()))
  return trees.filter((t) => !sameFolder(t, repo))
}

/** Where a worktree is once the project moved: one inside the project moved with it; any other stays. */
export const movedWorktree = (tree: string, source: string, dest: string, platform: Platform = process.platform): string => rewritePath(tree, source, dest, platform)

/** True when the worktree's git now lives in `repo` (its common git folder is repo/.git). */
export async function worktreeResolves(tree: string, repo: string): Promise<boolean> {
  try {
    const common = (await git(tree, ['rev-parse', '--git-common-dir'])).trim()
    const full = path.resolve(tree, common)
    return sameFolder(full, path.join(repo, '.git'))
  } catch {
    return false
  }
}

// A file's words replaced where it is ('r+', then cut to length): git keeps a worktree's `.git` file
// hidden, and Windows refuses to open a hidden file for a plain overwrite.
function rewriteInPlace(file: string, words: string): void {
  const fd = fs.openSync(file, 'r+')
  try {
    const buf = Buffer.from(words, 'utf8')
    fs.writeSync(fd, buf, 0, buf.length, 0)
    fs.ftruncateSync(fd, buf.length)
  } finally {
    fs.closeSync(fd)
  }
}

// ---- 5. All or nothing ----

export interface Step {
  name: string
  run(): Promise<void> | void
  // Puts back what run did; called for every step that ran, and for the one that failed (so it must be
  // safe to call after a run that stopped partway).
  undo(): Promise<void> | void
}

/** Run the steps in order; when one fails, undo it and every one before it (newest first), then throw. */
export async function runAllOrNothing(steps: readonly Step[], log: (line: string) => void = () => {}): Promise<void> {
  const ran: Step[] = []
  try {
    for (const s of steps) {
      ran.push(s)
      await s.run()
    }
  } catch (e) {
    const notUndone: string[] = []
    for (const s of ran.reverse()) {
      try {
        await s.undo()
      } catch (u) {
        notUndone.push(s.name)
        log(`couldn't undo "${s.name}": ${(u as Error).message}`)
      }
    }
    if (notUndone.length && e && typeof e === 'object') (e as { notUndone?: string[] }).notUndone = notUndone
    throw e
  }
}

// ---- Removing a folder (the partial copy, or the old copy once confirmed) ----

/** Delete `dir` and everything in it. Links are removed as links: what they point at is never touched. */
export async function removeTree(dir: string, o: { keepRoot?: boolean } = {}): Promise<void> {
  let st: fs.Stats
  try {
    st = await fs.promises.lstat(dir)
  } catch {
    return
  }
  if (st.isSymbolicLink() || !st.isDirectory()) {
    await unlinkOne(dir, st)
    return
  }
  for (const name of await fs.promises.readdir(dir)) {
    const full = path.join(dir, name)
    const s = await fs.promises.lstat(full)
    if (s.isDirectory() && !s.isSymbolicLink()) await removeTree(full)
    else await unlinkOne(full, s)
  }
  if (!o.keepRoot) await fs.promises.rmdir(dir)
}

async function unlinkOne(file: string, st: fs.Stats): Promise<void> {
  try {
    await fs.promises.unlink(file)
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code
    if (st.isSymbolicLink() && (code === 'EPERM' || code === 'EISDIR')) {
      await fs.promises.rmdir(file) // a folder link on Windows
      return
    }
    if (code === 'EPERM' || code === 'EACCES') {
      await fs.promises.chmod(file, 0o666) // git's read-only object files
      await fs.promises.unlink(file)
      return
    }
    throw e
  }
}

// ---- The move ----

export type MoveStage = 'checking' | 'copying' | 'verifying' | 'switching'
export type FailPoint = 'copy' | 'verify' | 'switch' | 'worktrees'

export interface MoveDeps {
  source: string
  dest: string
  projectId: string
  projects: readonly { id: string; name: string; path: string }[]
  signal?: AbortSignal
  onStage?(stage: MoveStage, p?: CopyProgress): void
  // What still runs in the project (plain lines); anything just before the switch means "wait and try again".
  running(): string[]
  quiet(): Promise<void> | void // stop the watchers on the folder (and idle sessions in it) before copying
  resume(folder: string): Promise<void> | void // after a failure: back on the original folder
  // Every stored reference to the old folder (the app's settings, transcripts, archive), as all-or-nothing steps.
  switchSteps(dest: string): Step[]
  reopen(dest: string): Promise<void> | void
  freeBytes?(dir: string): Promise<number | null>
  failAt?: FailPoint // tests only: a forced failure at that point
  log?(line: string): void
  platform?: Platform
}

export type MoveResult =
  | { ok: true; dest: string; files: number; bytes: number; worktrees: string[] }
  | { ok: false; why: string; retry: boolean } // retry: work started or files changed; it waits and goes again

const MARGIN = 64 * 1024 * 1024 // free space kept over the copy's size

/** The nearest folder at or above `p` that exists (for the free-space check). */
function nearestExisting(p: string): string {
  let cur = path.resolve(p)
  while (!fs.existsSync(cur)) {
    const up = path.dirname(cur)
    if (up === cur) break
    cur = up
  }
  return cur
}

export async function freeBytesOf(dir: string): Promise<number | null> {
  const statfs = (fs.promises as unknown as { statfs?: (p: string) => Promise<{ bavail: number; bsize: number }> }).statfs
  if (typeof statfs !== 'function') return null
  try {
    const s = await statfs(nearestExisting(dir))
    return Number(s.bavail) * Number(s.bsize)
  } catch {
    return null
  }
}

export async function performMove(d: MoveDeps): Promise<MoveResult> {
  const platform = d.platform ?? process.platform
  const log = d.log ?? (() => {})
  const problem = preflightMove({ source: d.source, dest: d.dest, projectId: d.projectId, projects: d.projects, platform })
  if (problem) return { ok: false, why: problem, retry: false }
  const destExisted = fs.existsSync(d.dest)
  let quieted = false
  let copyStarted = false
  try {
    d.onStage?.('checking')
    const tree = await scanTree(d.source, d.signal)
    const free = await (d.freeBytes ?? freeBytesOf)(d.dest)
    if (free !== null && free < tree.bytes + MARGIN) {
      return { ok: false, why: `There isn’t enough free space there: the project needs about ${Math.ceil((tree.bytes + MARGIN) / 1048576)} MB and there are ${Math.floor(free / 1048576)} MB free.`, retry: false }
    }
    await d.quiet()
    quieted = true
    d.onStage?.('copying', { copied: 0, total: tree.entries.length, bytesCopied: 0, bytesTotal: tree.bytes })
    copyStarted = true
    await copyTree(d.source, d.dest, tree, {
      signal: d.signal,
      platform,
      onProgress: (p) => d.onStage?.('copying', p),
      ...(d.failAt === 'copy' ? { failAfter: Math.floor(tree.entries.length / 2) } : {})
    })
    d.onStage?.('verifying')
    const changed = await sourceChanged(d.source, tree)
    if (changed) throw Object.assign(new Error(`${changed} It will try again once things are quiet.`), { retry: true })
    const problems = await verifyCopy(d.source, d.dest, tree, platform)
    if (d.failAt === 'verify') problems.push('A forced check failure (test).')
    if (problems.length) throw new Error(`The copy didn’t match the original, so the project stayed where it was. ${problems.slice(0, 3).join(' ')}`)
    const [a, b] = await Promise.all([gitInfo(d.source), gitInfo(d.dest)])
    const gitProblems = gitDifferences(a, b)
    if (gitProblems.length) throw new Error(`The copy didn’t match the original, so the project stayed where it was. ${gitProblems.join(' ')}`)
    check(d.signal)
    const busy = d.running()
    if (busy.length) throw Object.assign(new Error(waitingLine(busy)), { retry: true })
    d.onStage?.('switching')
    const trees = a.git ? await listWorktrees(d.source) : []
    const moved = trees.map((t) => movedWorktree(t, d.source, d.dest, platform)).filter((t) => fs.existsSync(t))
    // Each worktree outside the project has a `.git` file naming the project's git folder; repair
    // rewrites it. Its exact words are kept so an undo puts them back without writing in the original.
    const outsideLinks = new Map<string, string>()
    for (const t of trees) {
      if (isInside(t, d.source, platform)) continue // moved with the copy: the copy goes on an undo
      try {
        outsideLinks.set(t, fs.readFileSync(path.join(t, '.git'), 'utf8'))
      } catch {
        // No link file to keep (a worktree git no longer has).
      }
    }
    const worktreeStep: Step = {
      name: 'worktrees',
      run: async () => {
        if (moved.length) await git(d.dest, ['worktree', 'repair', ...moved])
        if (d.failAt === 'worktrees') throw new Error('A forced worktree failure (test).')
        for (const t of moved) if (!(await worktreeResolves(t, d.dest))) throw new Error(`The worktree ${t} didn’t follow the project to its new folder.`)
      },
      undo: () => {
        const failedBack: string[] = []
        for (const [t, words] of outsideLinks) {
          try {
            if (fs.readFileSync(path.join(t, '.git'), 'utf8') !== words) rewriteInPlace(path.join(t, '.git'), words)
          } catch (e) {
            log(`couldn't put back ${t}'s link to the project: ${(e as Error).message}`)
            failedBack.push(t)
          }
        }
        if (failedBack.length) throw new Error(`worktrees ${failedBack.join(', ')}`)
      }
    }
    const steps = [...d.switchSteps(d.dest), ...(d.failAt === 'switch' ? [{ name: 'forced', run: () => { throw new Error('A forced switch failure (test).') }, undo: () => {} }] : []), worktreeStep]
    await runAllOrNothing(steps, log)
    try {
      await d.reopen(d.dest)
    } catch (e) {
      log(`reopen after the move: ${(e as Error).message}`) // the project is moved; opening it again happens on its next start
    }
    return { ok: true, dest: d.dest, files: tree.files, bytes: tree.bytes, worktrees: moved }
  } catch (e) {
    const stopped = e instanceof MoveStopped
    const retry = stopped || !!(e as { retry?: boolean }).retry
    if (copyStarted) {
      try {
        // Only the copy: never the source (the preflight refused a destination inside or holding it).
        if (!sameFolder(d.dest, d.source, platform) && !isInside(d.dest, d.source, platform) && !isInside(d.source, d.dest, platform)) await removeTree(d.dest, { keepRoot: destExisted })
      } catch (r) {
        log(`couldn't remove the partial copy at ${d.dest}: ${(r as Error).message}`)
      }
    }
    if (quieted) {
      try {
        await d.resume(d.source)
      } catch (r) {
        log(`resume on ${d.source}: ${(r as Error).message}`)
      }
    }
    let why = stopped ? (String((e as Error).message) === 'cancelled' ? 'The move was cancelled. The project stayed where it was.' : 'Work started in the project, so the move will wait and try again.') : (e as Error).message
    const notUndone = (e as { notUndone?: string[] }).notUndone
    if (notUndone?.length) why += ` Some things couldn’t be put back by themselves (${notUndone.join(', ')}); the project's own files are untouched.`
    return { ok: false, why, retry: retry && !notUndone?.length }
  }
}

// ---- Conversations follow the folder ----
// Claude Code keeps a folder's conversations under <config>/projects/<the folder's name made safe>, and
// resumes one only from the folder it was started in. So the project's conversations (the orchestrator's
// and its helpers') are copied to the new folder's name: only files not already there, never one
// replaced. The originals stay. The undo removes exactly what the copy made.

export async function mergeCopy(src: string, dst: string): Promise<string[]> {
  const created: string[] = []
  if (!fs.existsSync(src)) return created
  if (!fs.existsSync(dst)) {
    await fs.promises.mkdir(dst, { recursive: true })
    created.push(dst)
  }
  const tree = await scanTree(src)
  for (const e of tree.entries) {
    const to = path.join(dst, e.rel)
    if (fs.existsSync(to)) continue
    if (e.kind === 'dir') await fs.promises.mkdir(to)
    else if (e.kind === 'file') await fs.promises.copyFile(path.join(src, e.rel), to, fs.constants.COPYFILE_EXCL)
    else continue // no links in a conversations folder
    created.push(to)
  }
  return created
}

export async function undoMergeCopy(created: readonly string[]): Promise<void> {
  for (const p of [...created].reverse()) {
    try {
      const st = await fs.promises.lstat(p)
      if (st.isDirectory()) await fs.promises.rmdir(p)
      else await fs.promises.unlink(p)
    } catch {
      // Already gone, or a folder something else added to since: left as it is.
    }
  }
}

// ---- Relink only ----

export const MARKER = ['.vibedeck', 'project.json'] as const

function markerOf(dir: string): string | null {
  try {
    const j = JSON.parse(fs.readFileSync(path.join(dir, ...MARKER), 'utf8')) as { evaniProjectId?: unknown }
    return typeof j.evaniProjectId === 'string' ? j.evaniProjectId : null
  } catch {
    return null
  }
}

export async function relinkCheck(o: { projectId: string; oldPath: string; newPath: string; projects: readonly { id: string; name: string; path: string }[]; platform?: Platform; protectedFolder?: string }): Promise<RelinkCheck> {
  const platform = o.platform ?? process.platform
  if (o.protectedFolder && sameFolder(o.oldPath, o.protectedFolder, platform)) return { verdict: 'mismatch', lines: [], problem: OWN_FOLDER_MESSAGE }
  const dir = String(o.newPath ?? '').trim()
  if (!dir) return { verdict: 'mismatch', lines: [], problem: 'Pick the folder the project is in now.' }
  let st: fs.Stats
  try {
    st = fs.statSync(dir)
  } catch {
    return { verdict: 'mismatch', lines: [], problem: 'That folder can’t be found.' }
  }
  if (!st.isDirectory()) return { verdict: 'mismatch', lines: [], problem: 'That isn’t a folder.' }
  if (sameFolder(dir, o.oldPath, platform)) return { verdict: 'mismatch', lines: [], problem: 'That’s the folder the project already uses.' }
  const other = o.projects.find((p) => p.id !== o.projectId && sameFolder(p.path, dir, platform))
  if (other) return { verdict: 'mismatch', lines: [], problem: `That folder belongs to the project “${other.name}”.` }
  const lines: string[] = []
  const mark = markerOf(dir)
  if (mark && mark !== o.projectId) return { verdict: 'mismatch', lines: ['This folder is marked as belonging to a different project.'] }
  if (mark === o.projectId) lines.push('This folder is marked as this project.')
  const now = await gitInfo(dir).catch(() => ({ git: false }) as GitInfo)
  const oldThere = fs.existsSync(o.oldPath)
  if (oldThere) {
    const was = await gitInfo(o.oldPath).catch(() => ({ git: false }) as GitInfo)
    if (was.git && now.git) {
      const sameHead = was.head === now.head
      const sameRemotes = was.remotes === now.remotes
      lines.push(sameHead ? 'Its last saved change (git HEAD) matches the old folder.' : 'Its last saved change (git HEAD) is different from the old folder’s.')
      lines.push(sameRemotes ? 'It’s linked to the same online copy (git remote).' : 'It’s linked to a different online copy (git remote).')
      return { verdict: sameHead && sameRemotes ? 'same' : mark === o.projectId ? 'same' : 'mismatch', lines }
    }
    if (was.git !== now.git) {
      lines.push(was.git ? 'The old folder uses git; this one doesn’t.' : 'This folder uses git; the old one doesn’t.')
      return { verdict: mark === o.projectId ? 'same' : 'mismatch', lines }
    }
    lines.push('Neither folder uses git, so their saved changes can’t be compared.')
    return { verdict: mark === o.projectId ? 'same' : 'unknown', lines }
  }
  lines.push('The old folder is gone, so the two can’t be compared.')
  if (now.git) lines.push(now.subject ? `This folder’s last saved change: “${now.subject}”.` : 'This folder uses git.')
  else lines.push('This folder doesn’t use git.')
  return { verdict: mark === o.projectId ? 'same' : 'unknown', lines }
}

// ---- A second linked folder ----

export function linkProblem(o: { projectId: string; mainPath: string; linked: readonly string[]; newPath: string; projects: readonly { id: string; name: string; path: string }[]; platform?: Platform }): string | null {
  const platform = o.platform ?? process.platform
  const dir = String(o.newPath ?? '').trim()
  if (!dir) return 'Pick a folder to link.'
  try {
    if (!fs.statSync(dir).isDirectory()) return 'That isn’t a folder.'
  } catch {
    return 'That folder can’t be found.'
  }
  if (sameFolder(dir, o.mainPath, platform)) return 'That’s the project’s main folder.'
  if (isInside(dir, o.mainPath, platform)) return 'That folder is already part of the project (it’s inside its main folder).'
  if (o.linked.some((l) => sameFolder(l, dir, platform))) return 'That folder is already linked.'
  const other = o.projects.find((p) => p.id !== o.projectId && sameFolder(p.path, dir, platform))
  if (other) return `That folder belongs to the project “${other.name}”.`
  return null
}

// ---- "Remove old copy" ----

/** Why the old copy can't be removed (null: it can, once confirmed). */
export function removeOldProblem(o: { projectId: string; oldPath: string; currentPath: string; confirm: unknown; token: string; projects: readonly { id: string; name: string; path: string; linkedPaths?: readonly { path: string }[] }[]; platform?: Platform }): string | null {
  const platform = o.platform ?? process.platform
  if (o.confirm !== o.token) return 'Removing the old copy needs your confirmation first.'
  const p = platform === 'win32' ? path.win32 : path.posix
  if (p.parse(p.resolve(o.oldPath)).root === p.resolve(o.oldPath)) return 'A whole drive is never removed.'
  if (!fs.existsSync(o.currentPath)) return 'The project’s current folder can’t be found, so the old copy is kept.'
  if (sameFolder(o.oldPath, o.currentPath, platform) || isInside(o.currentPath, o.oldPath, platform) || isInside(o.oldPath, o.currentPath, platform)) return 'The old copy overlaps the project’s current folder, so it is kept.'
  for (const other of o.projects) {
    const folders = [other.path, ...(other.linkedPaths ?? []).map((l) => l.path)]
    for (const f of folders) {
      if (sameFolder(f, o.oldPath, platform) || isInside(f, o.oldPath, platform)) return `The old copy holds a folder the project “${other.name}” uses, so it is kept.`
    }
  }
  return null
}

// ---- Waiting for work, then moving (one move at a time) ----

export interface PathMoveDeps {
  preflight(id: string, to: string): string | null // why it can't go there (null: it can)
  project(id: string): { id: string; name: string; path: string; pending?: PendingPathMove } | undefined
  pendingIds(): string[]
  save(id: string, pending: PendingPathMove | null): void
  running(id: string): string[]
  move(id: string, to: string, signal: AbortSignal, onStage: (stage: MoveStage, p?: CopyProgress) => void): Promise<MoveResult>
  notice(id: string, text: string, tone: 'info' | 'error'): void
  changed(): void
  now(): number
  log(line: string): void
}

const MAX_CHANGED_TRIES = 3
const CHANGED_WAIT_MS = 60_000

export function createPathMoves(d: PathMoveDeps) {
  let active: { id: string; to: string; abort: AbortController; stage: MoveStage; progress?: CopyProgress } | null = null
  const last = new Map<string, PathMoveStatus>()
  // Files changing under the copy with no work running (something else writes there): wait a while
  // before trying again, and after a few tries say so instead of copying over and over.
  const changedTries = new Map<string, number>()
  const notBefore = new Map<string, number>()

  const status = (id: string): PathMoveStatus => {
    if (active?.id === id) {
      const phase = active.stage === 'checking' ? 'checking' : active.stage === 'copying' ? 'copying' : active.stage === 'verifying' ? 'verifying' : 'switching'
      return { projectId: id, phase, to: active.to, ...(active.progress ? { copied: active.progress.copied, total: active.progress.total, bytesCopied: active.progress.bytesCopied, bytesTotal: active.progress.bytesTotal } : {}) }
    }
    const p = d.project(id)
    if (p?.pending) {
      if (p.pending.failed) return { projectId: id, phase: 'failed', to: p.pending.to, message: p.pending.failed }
      const running = d.running(id)
      const message = active ? 'Another project is moving now; this one goes next.' : waitingLine(running)
      return { projectId: id, phase: 'waiting', to: p.pending.to, running, message }
    }
    return last.get(id) ?? { projectId: id, phase: 'idle' }
  }

  async function start(id: string, to: string): Promise<void> {
    const abort = new AbortController()
    active = { id, to, abort, stage: 'checking' }
    d.changed()
    let result: MoveResult
    try {
      result = await d.move(id, to, abort.signal, (stage, progress) => {
        if (active?.id !== id) return
        active.stage = stage
        if (progress) active.progress = progress
        d.changed()
      })
    } catch (e) {
      result = { ok: false, why: (e as Error).message, retry: false }
    }
    const cancelled = abort.signal.aborted && abort.signal.reason === 'cancelled'
    active = null
    if (result.ok) {
      d.save(id, null)
      last.set(id, { projectId: id, phase: 'done', to })
      d.notice(id, `The project moved to ${to}. Its old folder is kept: remove it from “Change path…” when you’re sure you don’t need it.`, 'info')
    } else if (cancelled) {
      d.save(id, null)
      last.set(id, { projectId: id, phase: 'idle' })
    } else if (result.retry) {
      // Work started, or files changed under the copy: it waits again (the partial copy is gone).
      const workRan = d.running(id).length > 0 || abort.signal.reason === 'work started'
      const tries = workRan ? 0 : (changedTries.get(id) ?? 0) + 1
      changedTries.set(id, tries)
      if (tries >= MAX_CHANGED_TRIES) {
        const why = 'Files in the project kept changing while it was being copied (something is still writing there). Close whatever is using the folder, then press Try again.'
        d.save(id, { to, at: d.project(id)?.pending?.at ?? d.now(), failed: why })
        last.set(id, { projectId: id, phase: 'failed', to, message: why })
        d.notice(id, `The project couldn’t move, so it stayed in its folder with nothing changed. ${why}`, 'error')
      } else {
        if (!workRan) notBefore.set(id, d.now() + CHANGED_WAIT_MS)
        d.save(id, { to, at: d.project(id)?.pending?.at ?? d.now() })
      }
      d.log(`${id}: waiting again (${result.why})`)
    } else {
      d.save(id, { to, at: d.project(id)?.pending?.at ?? d.now(), failed: result.why })
      last.set(id, { projectId: id, phase: 'failed', to, message: result.why })
      d.notice(id, `The project couldn’t move, so it stayed in its folder with nothing changed. ${result.why}`, 'error')
    }
    d.changed()
    void checkAll()
  }

  async function checkAll(): Promise<void> {
    if (active) return
    for (const id of d.pendingIds()) {
      const p = d.project(id)
      if (!p?.pending || p.pending.failed) continue
      if ((notBefore.get(id) ?? 0) > d.now()) continue
      if (d.running(id).length) continue
      await start(id, p.pending.to)
      return // one at a time; the next goes when this one ends
    }
  }

  return {
    status,
    checkAll,
    /** Move now when the project is free, else wait. A destination the preflight refuses is an error. */
    async request(id: string, to: string): Promise<PathMoveStatus> {
      const p = d.project(id)
      if (!p) throw new Error('Unknown project')
      if (active?.id === id) throw new Error('This project is already moving.')
      const problem = d.preflight(id, to)
      if (problem) throw new Error(problem)
      last.delete(id)
      changedTries.delete(id)
      notBefore.delete(id)
      const running = d.running(id)
      d.save(id, { to, at: d.now() })
      if (running.length || active) {
        d.notice(id, active ? 'This project will move once the project moving now has finished.' : waitingLine(running), 'info')
        d.changed()
        return status(id)
      }
      void start(id, to)
      return status(id)
    },
    /** Stop a waiting move, or one still copying (its partial copy is removed). Not once it's switching. */
    cancel(id: string): boolean {
      if (active?.id === id) {
        if (active.stage === 'switching') return false
        active.abort.abort('cancelled')
        return true
      }
      const p = d.project(id)
      if (p?.pending) {
        d.save(id, null)
        last.delete(id)
        d.changed()
        return true
      }
      return false
    },
    /** A failed move, again (Try again). */
    async retry(id: string): Promise<PathMoveStatus> {
      const p = d.project(id)
      if (!p?.pending) throw new Error('There’s no move to try again.')
      const problem = d.preflight(id, p.pending.to)
      if (problem) throw new Error(problem)
      d.save(id, { to: p.pending.to, at: p.pending.at })
      last.delete(id)
      changedTries.delete(id)
      notBefore.delete(id)
      await checkAll()
      return status(id)
    },
    /** Work started in a project that is copying: stop the copy (it's removed) and wait again. */
    workStarted(id: string): void {
      if (active?.id === id && active.stage !== 'switching') active.abort.abort('work started')
    },
    activeId: () => active?.id ?? null
  }
}
