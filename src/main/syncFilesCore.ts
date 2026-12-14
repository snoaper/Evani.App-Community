// Project sync's files (docs/sync-with.md section 4): "send only what the other PC lacks", as one screened commit
// in a git bundle, opened in a separate worktree. Electron-free; tests/syncFiles.test.mjs runs it with real git in
// throwaway folders.
//
// Where everything is written: sync's own bare repository, `<base>/<sync id>/repo.git`, which only READS the owner's
// repository (git alternates). The temporary index, every new object, the refs (refs/evani-sync/…) and the job
// worktrees (`<base>/<sync id>/w/<job>`) are under `<base>`. The owner's project folder and its .git are read, never
// written: no checkout, no branch switch, no ref, no object, no index refresh (GIT_OPTIONAL_LOCKS=0).
//
// Every command that touches what another PC sent runs without the user's or the system's git settings
// (GIT_CONFIG_GLOBAL at an empty file, GIT_CONFIG_NOSYSTEM), so no filter program, hook path, alias or credential
// helper of this PC is ever run for it; incoming objects are fsck'd; links and submodules are refused before a
// worktree is made (syncScreenCore.ts).
//
// What travels is one commit: its tree is this PC's files now (uncommitted work included, through a temporary
// index), minus everything the transfer policy holds back; its parent is the commit the other PC said it has, or
// none when there is no shared history. History between the two is not sent.

import { createHash, randomBytes } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { gitBytes, type GitBytesOptions } from './boundedRunCore'
import { COMMIT, HEX32, JOB_PC_DIGITS, SYNC_LIMITS, cleanText, type HeldWhy } from '../shared/projectSync'
import { SCAN_BYTES, TOO_SLOW, fold, gitControl, ignoreFile, keptPath, listUnignored, protectedPath, protectedWhy, receiveProblem, screenFiles, steersAgents, unsafePath, type ScreenFile } from './syncScreenCore'

// ---- Running git ----

export interface GitResult {
  code: number
  out: Buffer
  err: string
  cut: boolean // the output passed maxBytes: what fit is in `out`
}
export interface GitOptions {
  cwd: string
  env?: Record<string, string>
  input?: string | Buffer
  maxBytes?: number
  timeoutMs?: number
  // The output goes here a piece at a time, and is not kept (a big file). When it answers a promise, git's output
  // waits until that is done: nothing piles up in memory while a piece is being scanned.
  onData?: (chunk: Buffer) => void | Promise<void>
}

// ---- The commit that travels: always Evani.App's own ----

// Every commit sync makes says this and nothing else about who made it. A commit that arrives from another PC is
// never handed on: the receiver builds its own with the same files and parent (unpack), so no author, committer or
// message from another PC reaches an agent or the owner's history.
export const SYNC_WHO = { name: 'Evani.App sync', email: 'sync@evani.invalid' } as const
export const syncNote = (kind: 'files' | 'changes', job: string): string => (kind === 'files' ? `Evani.App sync: files for job ${job.slice(JOB_PC_DIGITS, JOB_PC_DIGITS + 8)}` : `Evani.App sync: changes of job ${job.slice(JOB_PC_DIGITS, JOB_PC_DIGITS + 8)}`)
const whoEnv = (ms: number): Record<string, string> => {
  const when = `${Math.floor(ms / 1000)} +0000`
  return { GIT_AUTHOR_NAME: SYNC_WHO.name, GIT_AUTHOR_EMAIL: SYNC_WHO.email, GIT_AUTHOR_DATE: when, GIT_COMMITTER_NAME: SYNC_WHO.name, GIT_COMMITTER_EMAIL: SYNC_WHO.email, GIT_COMMITTER_DATE: when }
}

// ---- Where a path really is on this PC's disk ----

// The same folder or file, whatever way it is written (short 8.3 names, letter case, links, junctions).
const real = (p: string): string => {
  try {
    return fs.realpathSync.native(p)
  } catch {
    return path.resolve(p)
  }
}

// '' when `rel` (a '/'-separated path under `root`) is a file of that folder under that very name. Otherwise why it
// may not travel: 'link' when the disk reaches it through a link, a junction or another reparse point, when it really
// lives outside the folder, when it is a hard link (the same file under a second name, which may be anywhere on
// the disk), or when the disk can't say where it is. Letter case alone is no difference: the rules ignore it. Only a
// file that isn't there says ''; every other failure holds the file (fail closed).
// `exact`: letter case counts too (a folder git has just written must hold each file under exactly its name).
export function placeProblem(root: string, rel: string, exact = false): HeldWhy | '' {
  const full = path.join(root, ...rel.split('/'))
  let at: string
  try {
    at = fs.realpathSync.native(full)
    const st = fs.lstatSync(full)
    if (st.isFile() && st.nlink > 1) return 'link'
  } catch (e) {
    return (e as NodeJS.ErrnoException)?.code === 'ENOENT' ? '' : 'link'
  }
  const inside = path.relative(real(root), at)
  if (!inside || inside.startsWith('..') || path.isAbsolute(inside)) return 'link'
  const found = inside.split(path.sep).join('/')
  if (found === rel) return ''
  return !exact && fold(found) === fold(rel) ? '' : 'link'
}

// A file's whole content, or null when not all of it could be read.
function readWhole(file: string, max: number): Buffer | null {
  try {
    const size = fs.statSync(file).size
    if (size > max) return null
    const buf = fs.readFileSync(file)
    return buf.length <= max ? buf : null
  } catch {
    return null
  }
}
// A piece at a time, and no faster than the scan takes them (the scan's answer for each piece is waited for).
async function streamFile(file: string, push: (chunk: Buffer) => void | Promise<void>): Promise<boolean> {
  try {
    for await (const c of fs.createReadStream(file, { highWaterMark: 1024 * 1024 })) await push(c as Buffer)
    return true
  } catch {
    return false
  }
}
export type GitRun = (args: string[], o: GitOptions) => Promise<GitResult>

// Where Git for Windows installs itself, for an Evani.App whose PATH doesn't name git (started before git was
// installed, or by something that gave it a short PATH): without it every hello said "no git" (19 Nov 2026).
export function gitPrograms(env: NodeJS.ProcessEnv, platform: string = process.platform): string[] {
  if (platform !== 'win32') return []
  const get = (name: string): string => Object.entries(env).find(([k, v]) => k.toLowerCase() === name.toLowerCase() && v)?.[1] ?? ''
  const roots = [get('ProgramW6432'), get('ProgramFiles'), get('ProgramFiles(x86)'), get('LOCALAPPDATA') && path.join(get('LOCALAPPDATA'), 'Programs')]
  return [...new Set(roots.filter((r) => r && path.isAbsolute(r)).map((r) => path.join(r, 'Git', 'cmd', 'git.exe')))]
}

// git refused the folder as someone else's ("detected dubious ownership", safe.directory): the folders sync runs git
// in are the owner's own project and Evani.App's own, so it says so for that folder only, on the command line (the
// one place git takes it from besides the owner's own settings; projectMoveCore.ts does the same).
const UNSAFE_OWNER = /dubious ownership|safe\.directory/i
export const unsafeOwner = (r: { code: number; err: string }): boolean => r.code !== 0 && UNSAFE_OWNER.test(r.err)
export function safeDirArgs(cwd: string, err: string): string[] {
  const dirs = new Set<string>([path.resolve(cwd).replace(/\\/g, '/')])
  const said = /dubious ownership in repository at '([^'\r\n]+)'/i.exec(err)?.[1]
  if (said && path.isAbsolute(said)) dirs.add(said)
  return [...dirs].flatMap((dir) => ['-c', `safe.directory=${dir}`])
}

export interface SpawnGitDeps {
  run?: (args: string[], o: GitBytesOptions) => Promise<GitResult> // gitBytes; a stand-in in tests
  exists?: (p: string) => boolean
  platform?: string
}

// One hidden git process, bounded in time and output. Never rejects. `baseEnv`: the clean environment every git
// of Evani.App runs with (boundedRunCore.ts gitEnvironment), or a function giving it at each run (so a PATH that
// gains git later is seen). It runs through git.ts's runner (gitBytes, from boundedRunCore.ts: this file is
// Electron-free), which adds no prompt and no sign-in window on top. When git can't start from the PATH it runs
// Git for Windows from where it installs itself; when git refuses the folder as someone else's, it runs again with
// that folder marked safe (above).
export function spawnGit(baseEnv: NodeJS.ProcessEnv | (() => NodeJS.ProcessEnv), deps: SpawnGitDeps = {}): GitRun {
  const run = deps.run ?? gitBytes
  const exists = deps.exists ?? fs.existsSync
  let program = '' // Git for Windows found off the PATH, once it was needed
  return async (args, o) => {
    const env = { ...(typeof baseEnv === 'function' ? baseEnv() : baseEnv), ...o.env }
    const go = (a: string[]) => run(a, { program: program || undefined, cwd: o.cwd, env, input: o.input, maxBytes: o.maxBytes, timeoutMs: o.timeoutMs, onData: o.onData })
    let r = await go(args)
    if (r.code === 127 && !program && /ENOENT|not found|cannot find/i.test(r.err)) {
      const found = gitPrograms(env, deps.platform).find((p) => exists(p))
      if (found) {
        program = found
        r = await go(args)
      }
    }
    if (unsafeOwner(r)) r = await go([...safeDirArgs(o.cwd, r.err), ...args])
    return r
  }
}

// ---- Why a folder's facts hold no commit ----

// Said in the hello (syncEngineCore.ts) beside an empty commit, so the other PC can say why instead of taking the
// folder for one without git, and logged on this PC (19 Nov 2026: a laptop's every hello came with no commit).
export type GitWhy = 'no-project' | 'no-folder' | 'git-missing' | 'unsafe-owner' | 'not-repo' | 'not-top' | 'no-commit' | 'timeout' | 'git-failed'
export const GIT_WHYS: readonly GitWhy[] = ['no-project', 'no-folder', 'git-missing', 'unsafe-owner', 'not-repo', 'not-top', 'no-commit', 'timeout', 'git-failed']
export const gitWhyOf = (v: unknown): GitWhy | '' => (GIT_WHYS as readonly unknown[]).includes(v) ? (v as GitWhy) : ''
// git itself has no answer for this folder: why, from how it ended.
export function failedWhy(r: { code: number; err: string }): GitWhy {
  if (r.code === 124) return 'timeout'
  if (r.code === 127) return 'git-missing'
  if (UNSAFE_OWNER.test(r.err)) return 'unsafe-owner'
  if (/not a git repository/i.test(r.err)) return 'not-repo'
  return 'git-failed'
}
// One plain line: why that PC's copy shows no saved version.
export function gitWhyWords(why: string): string {
  switch (why) {
    case 'no-project':
      return 'the project isn’t in its list of projects any more'
    case 'no-folder':
      return 'its project folder can’t be found'
    case 'git-missing':
      return 'Evani.App there can’t find git'
    case 'unsafe-owner':
      return 'git there refuses the folder as belonging to another Windows user'
    case 'not-repo':
      return 'its project folder has no git'
    case 'not-top':
      return 'its project folder is inside another git repository, not the top of one'
    case 'no-commit':
      return 'its project folder has git but nothing saved (no commit) yet'
    case 'timeout':
      return 'git there took too long to answer'
    default:
      return 'git there couldn’t read the folder'
  }
}

// ---- What a project folder holds (read only) ----

export interface FolderFacts {
  git: boolean // the folder is the top of a git repository with at least one commit
  head: string // its HEAD commit ('' when none)
  roots: string[] // its root commits: two PCs hold "the same project" when they share one
  recent: string[] // HEAD and its first parents, newest first: where another PC may find a common commit
  dirty: boolean // uncommitted or untracked work
  branch?: string // the branch checked out ('' or left out: none, or not known)
  why?: GitWhy // when git is false: why (said to the other PCs beside the empty commit)
}

export const NO_FACTS: FolderFacts = { git: false, head: '', roots: [], recent: [], dirty: false }
const READ_ONLY = { GIT_OPTIONAL_LOCKS: '0' }
const text = (r: GitResult) => r.out.toString('utf8').trim()
const samePath = (a: string, b: string) => real(a).toLowerCase() === real(b).toLowerCase()
// The files a helper reads its rules from, and the ones git reads its settings from: in a job's work folder they are
// always this PC's own, as they are in its project folder at that moment (review 3, SF-5).
export const rulesFile = (p: string): boolean => steersAgents(p) || gitControl(p)
// What this PC itself put in a job's work folder when it made it, kept under the job's whole id.
const startRef = (job: string): string => `refs/evani-sync/start/${job}`
// The scripts git runs by name from its hooks folder (githooks(5)); Git for Windows also takes one with an extension.
const GIT_HOOK =
  /^(applypatch-msg|pre-applypatch|post-applypatch|pre-commit|pre-merge-commit|prepare-commit-msg|commit-msg|post-commit|pre-rebase|post-checkout|post-merge|pre-push|pre-receive|update|proc-receive|post-receive|post-update|reference-transaction|push-to-checkout|pre-auto-gc|post-rewrite|sendemail-validate|fsmonitor-watchman|post-index-change|p4-changelist|p4-prepare-changelist|p4-post-changelist|p4-pre-submit)(\.[a-z0-9]+)?$/
// Which paths of a project are under a hooks folder: none, by default.
export type PathGuard = (p: string) => boolean
const NO_GUARD: PathGuard = () => false

export interface FilesDeps {
  git: GitRun
  base: string // <data folder>/project-sync
  now(): number
}

export interface Held {
  path: string
  why: HeldWhy
}

export type PackResult =
  | { kind: 'empty'; held: Held[] } // nothing differs: no transfer is needed
  | { kind: 'ask'; held: Held[]; ask: { path: string; why: HeldWhy; size: number }[]; bytes: number; overTransfer: boolean } // the owner's card first
  // `trusted` / `trustedOver`: only for a PC this project is synced with: what went that the card would have asked
  // about, and whether the transfer passed its usual limit (said on the job's card, never dropped silently).
  | { kind: 'packed'; fileId: string; file: string; size: number; sha256: string; commit: string; base: string; files: number; bytes: number; held: Held[]; approved: string[]; trusted?: Held[]; trustedOver?: boolean }
  | { kind: 'failed'; why: string }

// What the other PC's own commit said about itself: kept as data for the record, never handed to an agent.
export interface Theirs {
  commit: string
  author: string
  committer: string
  note: string
}

// 'ready': a work folder at `head`, a commit this PC built itself; `commit` is the one the other PC announced (what
// its PC holds: a job's changes are packed against it). 'kept': a result, as `commit`, built on this PC.
export type UnpackResult =
  | { kind: 'ready'; work: string; branch: string; commit: string; head: string; files: number; theirs: Theirs }
  | { kind: 'kept'; ref: string; commit: string; files: number; theirs: Theirs }
  | { kind: 'refused'; why: string }

export function createSyncFiles(d: FilesDeps) {
  // Each sync has its own folder, named by its whole id; each job its own work folder, branch, base ref and start
  // ref, each named by the job's whole id (review 3, SF-2: named by an id's first 12 digits, every job typed on one
  // PC got the same ones, since a job's id starts with its PC's; review 4, SF-6: named by the random half alone, a
  // synced PC could offer a job whose id ends like another PC's job, and that job's package was then refused here
  // as "already has a work folder"). Two different job ids never share anything.
  const dirOf = (syncId: string) => path.join(d.base, syncId)
  const repoOf = (syncId: string) => path.join(dirOf(syncId), 'repo.git')
  const workOf = (syncId: string, job: string) => path.join(dirOf(syncId), 'w', job)
  const emptyConfig = () => {
    const f = path.join(d.base, 'empty.gitconfig')
    if (!fs.existsSync(f)) {
      fs.mkdirSync(d.base, { recursive: true })
      fs.writeFileSync(f, '')
    }
    return f
  }
  // No settings of this PC's user or system apply; nothing may prompt, fetch lazily or run a filter.
  const isolated = (): Record<string, string> => ({ GIT_CONFIG_GLOBAL: emptyConfig(), GIT_CONFIG_NOSYSTEM: '1', GIT_ATTR_NOSYSTEM: '1', GIT_NO_LAZY_FETCH: '1', GIT_LFS_SKIP_SMUDGE: '1' })
  // No hook ever runs: git is pointed at a folder of sync's own that must be empty (an absolute path, so it is the
  // same folder wherever git runs; a hook file in a package is never looked at). Attributes from outside the tree
  // come from an empty file of sync's own.
  const noHooks = (): string => {
    const dir = path.join(d.base, 'no-hooks')
    fs.mkdirSync(dir, { recursive: true })
    if (fs.readdirSync(dir).length) throw new Error('sync’s own no-hooks folder isn’t empty')
    return dir.replace(/\\/g, '/')
  }
  const noAttributes = (): string => {
    const f = path.join(d.base, 'empty.gitattributes')
    if (!fs.existsSync(f) || fs.statSync(f).size) {
      fs.mkdirSync(d.base, { recursive: true })
      fs.writeFileSync(f, '')
    }
    return f.replace(/\\/g, '/')
  }
  const safe = (): string[] => ['-c', 'core.symlinks=false', '-c', 'core.fsmonitor=false', '-c', 'core.untrackedCache=false', '-c', 'core.longpaths=true', '-c', 'core.protectNTFS=true', '-c', 'core.protectHFS=true', '-c', 'gc.auto=0', '-c', 'advice.detachedHead=false', '-c', 'protocol.allow=never', '-c', `core.hooksPath=${noHooks()}`, '-c', `core.attributesFile=${noAttributes()}`]

  // git in sync's own repository.
  // With a work tree (GIT_WORK_TREE) it runs in that folder: the paths it is given are relative to it.
  const inRepo = (syncId: string, args: string[], o: Partial<GitOptions> = {}) => d.git([...safe(), ...args], { cwd: o.env?.GIT_WORK_TREE ?? repoOf(syncId), ...o, env: { ...isolated(), GIT_DIR: repoOf(syncId), ...(o.env ?? {}) } })

  // Byte for byte (review 2, MF-1): how git writes and reads the files of sync's own work folders. A
  // .gitattributes can make git rewrite any file as it checks it out (another encoding, other line endings, a
  // filter), and turn it back when it reads it, so a check made through git sees nothing. In a work folder git
  // therefore applies no attributes at all (they are read from an empty tree instead of the folder: GIT_ATTR_SOURCE,
  // git 2.41 or later; an older git ignores it, and the read-back below then refuses the folder if any file
  // differs), no line-ending conversion, no filter and no hook. What is on the disk is what the commit holds.
  const RAW = ['-c', 'core.autocrlf=false', '-c', 'core.eol=lf', '-c', 'core.safecrlf=false']
  const emptyTrees = new Map<string, string>()
  async function rawEnv(syncId: string): Promise<Record<string, string>> {
    let tree = emptyTrees.get(syncId)
    if (!tree) {
      tree = text(await inRepo(syncId, ['hash-object', '-t', 'tree', '--stdin'], { input: '' }))
      if (!COMMIT.test(tree)) throw new Error('git couldn’t name its empty tree')
      emptyTrees.set(syncId, tree)
    }
    return { GIT_ATTR_SOURCE: tree }
  }

  // '' when the folder is the top of a git work tree; otherwise why not. Git says the folder is in a work tree, at no
  // path below its top. (Comparing git's own name for the top with the folder's, the only test before, also counts,
  // for a git that answers differently.)
  async function topWhy(folder: string): Promise<GitWhy | ''> {
    const top = await d.git(['rev-parse', '--is-inside-work-tree', '--show-prefix', '--show-toplevel'], { cwd: folder, env: READ_ONLY, timeoutMs: 20_000 })
    if (top.code !== 0) return failedWhy(top)
    const [inside, prefix, topName] = top.out.toString('utf8').split(/\r?\n/).map((l) => l.trim())
    if (inside !== 'true') return 'not-repo'
    return prefix === '' || samePath(topName ?? '', folder) ? '' : 'not-top'
  }

  async function facts(folder: string): Promise<FolderFacts> {
    const none = (why: GitWhy): FolderFacts => ({ ...NO_FACTS, why })
    if (!folder || !fs.existsSync(folder)) return none('no-folder')
    const notTop = await topWhy(folder)
    if (notTop) return none(notTop)
    const head = await d.git(['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'], { cwd: folder, env: READ_ONLY, timeoutMs: 20_000 })
    if (head.code !== 0 || !COMMIT.test(text(head))) return none(head.code === 1 && !head.err.trim() ? 'no-commit' : failedWhy(head))
    const [roots, recent, status, branch] = await Promise.all([
      d.git(['rev-list', '--max-parents=0', 'HEAD'], { cwd: folder, env: READ_ONLY, timeoutMs: 60_000, maxBytes: 4096 }),
      d.git(['rev-list', '--first-parent', '-n', '64', 'HEAD'], { cwd: folder, env: READ_ONLY, timeoutMs: 20_000 }),
      d.git(['status', '--porcelain=v1', '-z', '--untracked-files=normal', '--no-renames'], { cwd: folder, env: READ_ONLY, timeoutMs: 60_000, maxBytes: 4096 }),
      d.git(['symbolic-ref', '--short', '-q', 'HEAD'], { cwd: folder, env: READ_ONLY, timeoutMs: 20_000, maxBytes: 4096 })
    ])
    const list = (r: GitResult) => text(r).split(/\s+/).filter((x) => COMMIT.test(x))
    const on = branch.code === 0 ? text(branch) : ''
    return { git: true, head: text(head), roots: list(roots).slice(0, 8), recent: list(recent), dirty: status.out.length > 0, branch: stepBranch(on) ? on : '' }
  }

  // Sync's own repository for a project, reading the owner's objects through alternates when the folder has git.
  async function ensureRepo(syncId: string, folder: string | null): Promise<string> {
    if (!HEX32.test(syncId)) throw new Error('a bad sync id')
    const repo = repoOf(syncId)
    if (!fs.existsSync(path.join(repo, 'HEAD'))) {
      fs.mkdirSync(repo, { recursive: true })
      const r = await d.git(['init', '--bare', '--quiet', repo], { cwd: d.base, env: isolated() })
      if (r.code !== 0) throw new Error(`git init failed: ${r.err}`)
    }
    // Sync's own repository sets no attributes of its own either.
    fs.rmSync(path.join(repo, 'info', 'attributes'), { force: true })
    const info = path.join(repo, 'objects', 'info')
    fs.mkdirSync(info, { recursive: true })
    let alternates = ''
    if (folder) {
      const objects = await d.git(['rev-parse', '--path-format=absolute', '--git-path', 'objects'], { cwd: folder, env: READ_ONLY, timeoutMs: 20_000 })
      if (objects.code === 0 && !(await topWhy(folder)) && fs.existsSync(text(objects))) alternates = `${text(objects).replace(/\\/g, '/')}\n`
    }
    fs.writeFileSync(path.join(info, 'alternates'), alternates)
    return repo
  }

  // The folder this PC's git takes its hooks from for a project (`core.hooksPath`, set in the project's own git
  // settings or the user's), when that folder is inside the project (review 4, SF-5): every file under it is one of
  // git's settings files here, like `.husky/` and `.githooks/` are by name (syncScreenCore.ts hookSettings). Read
  // only, once for each pack and unpack. A hooks folder outside the project holds no file of it: nothing to guard.
  // When the setting names the project's top folder itself, the files there that git would run by name are guarded.
  async function hooksGuard(folder: string | null | undefined): Promise<PathGuard> {
    if (!folder || !fs.existsSync(folder)) return NO_GUARD
    const r = await d.git(['config', '--get', 'core.hooksPath'], { cwd: folder, env: READ_ONLY, timeoutMs: 20_000, maxBytes: 4096 })
    const said = r.code === 0 && !r.cut ? text(r) : ''
    if (!said) return NO_GUARD
    const at = said === '~' || said.startsWith('~/') || said.startsWith('~\\') ? path.join(os.homedir(), said.slice(1)) : path.resolve(folder, said)
    const rel = path.relative(real(folder), real(at))
    if (rel.startsWith('..') || path.isAbsolute(rel)) return NO_GUARD
    const dir = fold(rel.split(path.sep).join('/'))
    if (!dir) return (p) => !p.includes('/') && GIT_HOOK.test(fold(p))
    return (p) => {
      const k = fold(p)
      return k === dir || k.startsWith(`${dir}/`)
    }
  }

  const hasCommit = async (syncId: string, commit: string): Promise<boolean> => COMMIT.test(commit) && (await inRepo(syncId, ['cat-file', '-e', `${commit}^{commit}`], { timeoutMs: 20_000 })).code === 0

  // The newest commit of `theirs` (another PC's recent list, newest first) that this PC's project also has: the
  // parent a transfer can build on. '' when there is no shared history.
  async function commonBase(syncId: string, folder: string, theirs: string[]): Promise<string> {
    await ensureRepo(syncId, folder)
    for (const c of theirs.slice(0, 64)) if (await hasCommit(syncId, c)) return c
    return ''
  }

  // ---- Reading blobs ----

  // Many blobs in one git process: sha -> its whole content. Blobs over SCAN_BYTES are left to readBig, one by one.
  async function readBlobs(syncId: string, blobs: { sha: string; size: number }[]): Promise<Map<string, Buffer>> {
    const out = new Map<string, Buffer>()
    const seen = new Set<string>()
    const groups: string[][] = [[]]
    let bytes = 0
    for (const b of blobs) {
      if (seen.has(b.sha)) continue
      seen.add(b.sha)
      const last = groups[groups.length - 1]
      if (last.length >= 2000 || (last.length && bytes + b.size > 192 * 1024 * 1024)) {
        groups.push([])
        bytes = 0
      }
      groups[groups.length - 1].push(b.sha)
      bytes += b.size
    }
    for (const part of groups) {
      if (!part.length) continue
      const r = await inRepo(syncId, ['cat-file', '--batch'], { input: `${part.join('\n')}\n`, maxBytes: 512 * 1024 * 1024, timeoutMs: 300_000 })
      let at = 0
      const buf = r.out
      while (at < buf.length) {
        const nl = buf.indexOf(10, at)
        if (nl < 0) break
        const head = buf.subarray(at, nl).toString('latin1').split(' ')
        if (head[1] === 'missing' || head.length < 3) {
          at = nl + 1
          continue
        }
        const size = Number(head[2])
        if (!Number.isSafeInteger(size) || nl + 1 + size > buf.length) break
        out.set(head[0], buf.subarray(nl + 1, nl + 1 + size))
        at = nl + 1 + size + 1
      }
    }
    return out
  }
  // One blob, whole: null when it isn't exactly `size` bytes of it (nothing is ever scanned in part).
  const readBig = async (syncId: string, sha: string, size: number): Promise<Buffer | null> => {
    if (size > SYNC_LIMITS.scanWholeBytes) return null
    const r = await inRepo(syncId, ['cat-file', 'blob', sha], { maxBytes: SYNC_LIMITS.scanWholeBytes + 1, timeoutMs: 300_000 })
    return r.code === 0 && !r.cut && r.out.length === size ? r.out : null
  }
  // A blob too big to hold: a piece at a time. false when git didn't give all of it.
  // No faster than the scan takes the pieces: git's output waits for each piece's answer.
  const streamBlob = async (syncId: string, sha: string, size: number, push: (chunk: Buffer) => void | Promise<void>): Promise<boolean> => {
    let got = 0
    const r = await inRepo(syncId, ['cat-file', 'blob', sha], { timeoutMs: 1_800_000, onData: (c) => ((got += c.length), push(c)) })
    return r.code === 0 && got === size
  }

  interface TreeChange {
    path: string
    mode: string // the new mode ('' for a deletion)
    sha: string
    size: number
    deleted: boolean
  }

  // What `tree` holds that `base` doesn't (base '' = everything in it). Paths as git stores them.
  async function changes(syncId: string, base: string, tree: string): Promise<TreeChange[] | null> {
    const out: TreeChange[] = []
    if (!base) {
      const r = await inRepo(syncId, ['ls-tree', '-r', '-z', '-l', '--full-tree', tree], { timeoutMs: 120_000 })
      if (r.code !== 0) return null
      for (const rec of r.out.toString('utf8').split('\0')) {
        const m = /^(\d{6}) (\w+) ([0-9a-f]{40,64}) +(\d+|-)\t([\s\S]+)$/.exec(rec)
        if (m) out.push({ path: m[5], mode: m[1], sha: m[3], size: m[4] === '-' ? 0 : Number(m[4]), deleted: false })
      }
      return out
    }
    const r = await inRepo(syncId, ['diff-tree', '-r', '--no-renames', '--raw', '-z', '--no-abbrev', base, tree], { timeoutMs: 120_000 })
    if (r.code !== 0) return null
    const parts = r.out.toString('utf8').split('\0')
    for (let i = 0; i + 1 < parts.length; i += 2) {
      const m = /^:(\d{6}) (\d{6}) ([0-9a-f]{40,64}) ([0-9a-f]{40,64}) ([A-Z])/.exec(parts[i])
      if (!m) continue
      out.push({ path: parts[i + 1], mode: m[5] === 'D' ? '' : m[2], sha: m[4], size: 0, deleted: m[5] === 'D' })
    }
    const live = out.filter((c) => !c.deleted && c.mode !== '160000')
    if (live.length) {
      const sizes = await inRepo(syncId, ['cat-file', '--batch-check'], { input: `${live.map((c) => c.sha).join('\n')}\n`, timeoutMs: 120_000 })
      const lines = sizes.out.toString('latin1').split('\n')
      live.forEach((c, i) => {
        const p = (lines[i] ?? '').split(' ')
        c.size = p[1] === 'blob' ? Number(p[2]) || 0 : 0
      })
    }
    return out
  }

  // The policy's view of a set of changes: content is read from sync's repository (the very bytes that would travel),
  // all of it. `folder`: where those files are on this PC's disk, when they come from one (the sender): a file the
  // disk reaches through a link or a junction, or that really lives outside the folder, is held whatever git says.
  // The other PC's copy of a file (in `baseTree`, the tree a transfer builds on); null when it has none.
  const blobAt = async (syncId: string, baseTree: string, p: string): Promise<Buffer | null> => {
    if (!baseTree) return null
    const r = await inRepo(syncId, ['cat-file', 'blob', `${baseTree}:${p}`], { maxBytes: SYNC_LIMITS.codeFileBytes, timeoutMs: 60_000 })
    return r.code === 0 && !r.cut ? r.out : null
  }
  // What a .gitignore is compared with (syncScreenCore.ts ignoresNoLess): the copy it replaces on the other PC.
  // With no shared history the other PC has nothing of the project yet, so there is no rule of its own to change.
  const ignoreFacts = (syncId: string, baseTree: string, p: string): Pick<ScreenFile, 'replaces' | 'firstCopy'> => (ignoreFile(p) ? { firstCopy: !baseTree, replaces: () => blobAt(syncId, baseTree, p) } : {})

  // `hooks`: paths under this PC's own hooks folder (hooksGuard): held as git settings, whatever they are named.
  async function screenable(syncId: string, list: TreeChange[], baseTree: string, folder?: string, hooks: PathGuard = NO_GUARD): Promise<ScreenFile[]> {
    const plain = (c: TreeChange) => !c.deleted && c.mode !== '160000' && c.mode !== '120000'
    const small = await readBlobs(syncId, list.filter((c) => plain(c) && c.size <= SCAN_BYTES))
    return list
      .filter((c) => !c.deleted)
      .map((c) => ({
        path: c.path,
        size: c.size,
        mode: c.mode,
        ...ignoreFacts(syncId, baseTree, c.path),
        place: (folder ? placeProblem(folder, c.path) : '') || (hooks(c.path) ? ('git-settings' as const) : ('' as const)),
        read: () => (plain(c) ? (small.get(c.sha) ?? readBig(syncId, c.sha, c.size)) : Buffer.alloc(0)),
        stream: (push: (chunk: Buffer) => void | Promise<void>) => streamBlob(syncId, c.sha, c.size, push)
      }))
  }

  // ---- The sender ----

  // `folder`: the files to send from (the owner's project, or a job's own worktree). `gitDir`: where its index and
  // HEAD are read from (null: the folder has no git). `base`: the commit the other PC has ('' = none).
  // `approved` / `transferApproved`: the owner's yes on the card. `only`: 'without' sends without what would need
  // a yes. `budgetMs`: how long the whole package may take (review 4, SF-1); past it the answer is
  // `failed: reading its files took too long`, and nothing is sent.
  // `trusted`: the files go to a PC this project is synced with (projectSync.ts syncTrusts, SAFE-41): nothing asks;
  // the soft rules and the transfer limit are lifted, the hard rules and the hard size limit stay.
  async function pack(o: { syncId: string; folder: string; base: string; approved?: string[]; transferApproved?: boolean; without?: boolean; trusted?: boolean; note: string; budgetMs?: number }): Promise<PackResult> {
    const over = timeUp(o.budgetMs)
    const due = (): void => {
      if (over()) throw new Error(TOO_SLOW)
    }
    try {
      due()
      const f = await facts(o.folder)
      // A job worktree is a git folder too, but its top-level check differs: ask git directly.
      const inside = f.git || (await d.git(['rev-parse', '--is-inside-work-tree'], { cwd: o.folder, env: READ_ONLY, timeoutMs: 20_000 })).code === 0
      const ownRepo = samePath(path.dirname(path.dirname(o.folder)), dirOf(o.syncId)) // one of sync's own worktrees
      await ensureRepo(o.syncId, ownRepo ? null : inside ? o.folder : null).catch(() => undefined)
      let project: string | null = ownRepo ? null : o.folder // this PC's own project folder, whose git settings count
      if (ownRepo) {
        // Keep the owner's objects reachable for a job worktree's base too.
        // (ensureRepo with null would clear alternates: put them back from the saved owner folder.)
        const saved = path.join(dirOf(o.syncId), 'owner-folder')
        if (fs.existsSync(saved)) {
          project = fs.readFileSync(saved, 'utf8').trim() || null
          await ensureRepo(o.syncId, project)
        }
      } else if (inside) fs.writeFileSync(path.join(dirOf(o.syncId), 'owner-folder'), o.folder)
      // Files under this PC's own hooks folder are git settings too: held, and never removed on the other PC.
      const hooks = await hooksGuard(project)
      const kept = (p: string): boolean => keptPath(p) || hooks(p)
      if (o.base && !(await hasCommit(o.syncId, o.base))) return { kind: 'failed', why: 'the other PC’s commit isn’t on this PC' }

      const tmp = path.join(dirOf(o.syncId), 'tmp')
      fs.mkdirSync(tmp, { recursive: true })
      const index = path.join(tmp, `index-${randomBytes(6).toString('hex')}`)
      // One of sync's own work folders is read byte for byte, as it was written (RAW). The owner's own folder is
      // read as his git reads it (his line-ending setting and the project's own attributes: the files are his).
      const env: Record<string, string> = { GIT_WORK_TREE: o.folder, GIT_INDEX_FILE: index, ...(ownRepo ? await rawEnv(o.syncId) : {}) }
      const eol = inside && !ownRepo ? text(await d.git(['config', '--get', 'core.autocrlf'], { cwd: o.folder, env: READ_ONLY, timeoutMs: 20_000 })) : ''
      const eolArgs = ownRepo ? RAW : /^(true|false|input)$/.test(eol) ? ['-c', `core.autocrlf=${eol}`] : []
      const baseTree = o.base ? `${o.base}^{tree}` : ''
      try {
        // 1. Start from what is committed here.
        let candidates: string[] = []
        const deleted: string[] = []
        if (inside) {
          const head = await d.git(['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'], { cwd: o.folder, env: READ_ONLY, timeoutMs: 20_000 })
          if (head.code === 0) {
            const rt = await inRepo(o.syncId, ['read-tree', text(head)], { env })
            if (rt.code !== 0) return { kind: 'failed', why: `read-tree: ${rt.err}` }
          }
          // 2. What differs on disk: changed, new (not ignored: git's own rules) and deleted files.
          const st = await d.git(['status', '--porcelain=v1', '-z', '--untracked-files=all', '--no-renames'], { cwd: o.folder, env: READ_ONLY, timeoutMs: 300_000, maxBytes: 64 * 1024 * 1024 })
          if (st.code !== 0) return { kind: 'failed', why: `status: ${st.err}` }
          for (const rec of st.out.toString('utf8').split('\0')) {
            if (rec.length < 4) continue
            const p = rec.slice(3)
            if (fs.existsSync(path.join(o.folder, p))) candidates.push(p)
            else deleted.push(p)
          }
        } else candidates = listUnignored(o.folder).map((x) => x.path)

        // 3. Screen from disk before anything is written anywhere: hard-rule files never enter sync's repository.
        //    Git walks into a folder junction and lists what is behind it as the project's own: each file's real
        //    place on the disk is checked, and one that is reached through a link, or lives outside the folder,
        //    stays (placeProblem). Every file is read whole.
        const disk: ScreenFile[] = candidates.map((p) => {
          const full = path.join(o.folder, p)
          let st: fs.Stats | null = null
          try {
            st = fs.lstatSync(full)
          } catch {}
          return {
            path: p,
            size: st?.size ?? 0,
            mode: st?.isSymbolicLink() ? '120000' : st?.isDirectory() ? '160000' : '100644',
            ...ignoreFacts(o.syncId, baseTree, p),
            place: placeProblem(o.folder, p) || (hooks(p) ? ('git-settings' as const) : ('' as const)),
            read: () => readWhole(full, SYNC_LIMITS.scanWholeBytes),
            stream: (push: (chunk: Buffer) => void | Promise<void>) => streamFile(full, push)
          }
        })
        const approved = new Set(o.approved ?? [])
        const first = await screenFiles(disk, { approved, transferApproved: true, over })
        const held: Held[] = [...first.held]
        const addable = [...first.send.map((x) => x.path), ...first.ask.map((x) => x.path)]
        if (addable.length || deleted.length) {
          const add = await inRepo(o.syncId, [...eolArgs, 'update-index', '--add', '--remove', '-z', '--stdin'], { env, input: [...addable, ...deleted.filter((p) => !unsafePath(p))].join('\0') + '\0', timeoutMs: 600_000 })
          if (add.code !== 0) return { kind: 'failed', why: `update-index: ${add.err}` }
        }
        // A held file that is tracked keeps what was committed for it; step 5 screens that against the other PC's copy.

        // 4. The tree, and what it changes for the other PC.
        due()
        let tree = text(await inRepo(o.syncId, ['write-tree'], { env }))
        if (!COMMIT.test(tree)) return { kind: 'failed', why: 'write-tree failed' }
        let diff = await changes(o.syncId, baseTree, tree)
        if (!diff) return { kind: 'failed', why: 'diff failed' }

        // 5. Screen everything that would travel (also what was committed since the other PC's commit), and put
        //    back the other PC's own version of whatever may not go.
        const screened = await screenFiles(await screenable(o.syncId, diff, baseTree, o.folder, hooks), { approved, transferApproved: o.transferApproved, approveSoft: !!o.trusted && !o.without, over })
        // To a PC this project is synced with, what the card would have asked about goes, named as approved so the
        // receiver's own screening takes it; what was found is kept for the job's note.
        for (const t of screened.trusted) approved.add(t.path)
        // Removing a rules file, a never-send file or one of git's settings files (a .gitignore too) on the other PC
        // is a change to it too: it stays as it is there.
        const steerGone = diff.filter((c) => c.deleted && kept(c.path)).map((c) => ({ path: c.path, why: protectedPath(c.path) ? protectedWhy(c.path) : ('git-settings' as HeldWhy) }))
        const back = [...screened.held, ...steerGone, ...(o.without ? screened.ask : [])]
        // One of sync's own work folders holds this PC's own rules files as they were when it made the folder
        // (unpack). Where those differ from the other PC's commit, the job changed nothing: they stay here, as every
        // rules file does, and nothing is said about them. One the job did change is still named.
        const quiet = new Set<string>()
        const tag = path.basename(o.folder)
        const start = ownRepo && HEX32.test(tag) ? await treePaths(o.syncId, startRef(tag)) : null
        if (start) {
          const was = new Map(start.map((t) => [t.path, t.sha]))
          const now = new Map(diff.map((c) => [c.path, c]))
          for (const h of screened.held) {
            const c = now.get(h.path)
            if (kept(h.path) && c && !c.deleted && was.get(h.path) === c.sha) quiet.add(h.path)
          }
          for (const h of steerGone) if (!was.has(h.path)) quiet.add(h.path)
        }
        for (const h of screened.held) if (!quiet.has(h.path) && !held.some((x) => x.path === h.path)) held.push(h)
        for (const h of steerGone) if (!quiet.has(h.path)) held.push(h)
        if (o.without) for (const a of screened.ask) held.push({ path: a.path, why: a.why })
        if (!o.without && (screened.ask.length || screened.overTransfer))
          return { kind: 'ask', held, ask: screened.ask, bytes: screened.bytes + screened.ask.reduce((n, a) => n + a.size, 0), overTransfer: screened.overTransfer }
        if (back.length) {
          const theirs = new Map<string, { mode: string; sha: string }>()
          if (o.base) {
            const lt = await inRepo(o.syncId, ['ls-tree', '-r', '-z', '--full-tree', o.base, '--', ...back.map((b) => b.path).slice(0, 5000)], { timeoutMs: 120_000 })
            for (const rec of lt.out.toString('utf8').split('\0')) {
              const m = /^(\d{6}) \w+ ([0-9a-f]{40,64})\t([\s\S]+)$/.exec(rec)
              if (m) theirs.set(m[3], { mode: m[1], sha: m[2] })
            }
          }
          const lines = back.map((b) => (theirs.has(b.path) ? `${theirs.get(b.path)!.mode} ${theirs.get(b.path)!.sha}\t${b.path}` : `0 ${'0'.repeat(40)}\t${b.path}`))
          const fix = await inRepo(o.syncId, ['update-index', '-z', '--index-info'], { env, input: lines.join('\0') + '\0' })
          if (fix.code !== 0) return { kind: 'failed', why: `update-index: ${fix.err}` }
          tree = text(await inRepo(o.syncId, ['write-tree'], { env }))
          diff = await changes(o.syncId, baseTree, tree)
          if (!COMMIT.test(tree) || !diff) return { kind: 'failed', why: 'write-tree failed' }
          // Nothing held may still be in what travels.
          const again = await screenFiles(await screenable(o.syncId, diff, baseTree, o.folder, hooks), { approved, transferApproved: true, over })
          if (again.held.length || (o.without && again.ask.length) || diff.some((c) => c.deleted && kept(c.path))) return { kind: 'failed', why: 'a held file could not be taken out' }
        }
        if (!diff.length) return { kind: 'empty', held }
        const bytes = diff.reduce((n, c) => n + c.size, 0)
        if (bytes > SYNC_LIMITS.hardTransferBytes) return { kind: 'failed', why: 'over the hard size limit' }

        // 6. One commit, one bundle.
        due()
        const commit = text(await inRepo(o.syncId, ['commit-tree', tree, ...(o.base ? ['-p', o.base] : []), '-m', o.note.replace(/[\r\n]+/g, ' ').slice(0, 200) || 'Evani.App sync'], { env: whoEnv(d.now()) }))
        if (!COMMIT.test(commit)) return { kind: 'failed', why: 'commit-tree failed' }
        const fileId = randomBytes(16).toString('hex')
        const ref = `refs/evani-sync/out/${fileId}`
        if ((await inRepo(o.syncId, ['update-ref', ref, commit])).code !== 0) return { kind: 'failed', why: 'update-ref failed' }
        const file = path.join(tmp, `${fileId}.bundle`)
        const b = await inRepo(o.syncId, ['bundle', 'create', '--quiet', file, ref, ...(o.base ? [`^${o.base}`] : [])], { timeoutMs: 600_000 })
        if (b.code !== 0 || !fs.existsSync(file)) return { kind: 'failed', why: `bundle: ${b.err}` }
        const size = fs.statSync(file).size
        if (size > SYNC_LIMITS.hardTransferBytes) {
          fs.rmSync(file, { force: true })
          return { kind: 'failed', why: 'over the hard size limit' }
        }
        const inDiff = new Set(diff.map((c) => c.path))
        const trusted = screened.trusted.filter((t) => inDiff.has(t.path)).map((t) => ({ path: t.path, why: t.why }))
        return { kind: 'packed', fileId, file, size, sha256: await sha256File(file), commit, base: o.base, files: diff.length, bytes, held, approved: [...approved].filter((p) => inDiff.has(p)), ...(o.trusted ? { trusted, trustedOver: screened.trustedOver } : {}) }
      } finally {
        fs.rmSync(index, { force: true })
        fs.rmSync(`${index}.lock`, { force: true })
      }
    } catch (e) {
      return { kind: 'failed', why: String((e as Error)?.message ?? e).slice(0, 300) }
    }
  }

  // ---- The receiver ----

  // `bundle`: the file as it arrived. `commit` and `base`: what the sender said it holds (checked against the file).
  // `folder`: this PC's own copy of the project, or null. `work`: make a worktree for `job` (a job to run here);
  // false: keep it as a ref only (a result that came back).
  // `own`: this PC's project folder whether it has git or not (left out: `folder`): where its rules files are.
  // `budgetMs`: how long checking and opening the whole package may take (review 4, SF-1); past it the package is
  // refused (`reading its files took too long`), nothing of it is kept, and no work folder is made.
  async function unpack(o: { syncId: string; folder: string | null; own?: string | null; bundle: string; fileId: string; commit: string; base: string; approved?: string[]; transferApproved?: boolean; job: string; work: boolean; budgetMs?: number }): Promise<UnpackResult> {
    const refuse = (why: string): UnpackResult => ({ kind: 'refused', why: why.slice(0, 300) })
    const over = timeUp(o.budgetMs)
    try {
      if (over()) return refuse(TOO_SLOW)
      if (!HEX32.test(o.fileId) || !HEX32.test(o.job) || !COMMIT.test(o.commit) || (o.base && !COMMIT.test(o.base))) return refuse('a bad id')
      const size = fs.statSync(o.bundle).size
      if (size > SYNC_LIMITS.hardTransferBytes) return refuse('over this PC’s hard size limit')
      await ensureRepo(o.syncId, o.folder)
      if (o.folder) fs.writeFileSync(path.join(dirOf(o.syncId), 'owner-folder'), o.folder)
      if (o.base && !(await hasCommit(o.syncId, o.base))) return refuse('this PC doesn’t have the commit it builds on')
      // A job's files build only on a commit this PC's own project is at now: its HEAD or one of HEAD's first
      // parents, the list it tells the other PCs (review 3, SF-5). Sync's repository reaches every commit this PC
      // ever had, and every package it ever got; the other PC doesn't get to pick among those.
      if (o.work && o.base && !(o.folder ? await facts(o.folder) : NO_FACTS).recent.includes(o.base)) return refuse('it builds on a commit this PC’s project isn’t at any more')
      const out = `refs/evani-sync/out/${o.fileId}`
      const heads = await inRepo(o.syncId, ['bundle', 'list-heads', o.bundle], { timeoutMs: 120_000 })
      const listed = text(heads).split('\n').filter(Boolean)
      if (heads.code !== 0 || listed.length !== 1 || listed[0] !== `${o.commit} ${out}`) return refuse('the package isn’t the one that was announced')
      const verify = await inRepo(o.syncId, ['bundle', 'verify', '--quiet', o.bundle], { timeoutMs: 300_000 })
      if (verify.code !== 0) return refuse('the package doesn’t fit what this PC has')
      const ref = `refs/evani-sync/in/${o.fileId}`
      const fetch = await inRepo(o.syncId, ['-c', 'protocol.allow=never', '-c', 'protocol.file.allow=always', '-c', 'fetch.fsckObjects=true', '-c', 'transfer.fsckObjects=true', 'fetch', '--quiet', '--no-tags', '--no-write-fetch-head', '--no-recurse-submodules', o.bundle, `+${out}:${ref}`], { timeoutMs: 600_000 })
      if (fetch.code !== 0) return refuse(`the package couldn’t be read: ${fetch.err.trim().split('\n')[0] ?? ''}`)
      const drop = async (why: string): Promise<UnpackResult> => {
        await inRepo(o.syncId, ['update-ref', '-d', ref])
        return refuse(why)
      }
      if (over()) return drop(TOO_SLOW)
      // One commit, on exactly the parent that was announced.
      const parents = text(await inRepo(o.syncId, ['rev-list', '--parents', '-n', '1', ref])).split(' ')
      if (parents[0] !== o.commit || parents.length !== (o.base ? 2 : 1) || (o.base && parents[1] !== o.base)) return drop('the package isn’t one commit on the announced one')
      const diff = await changes(o.syncId, o.base ? `${o.base}^{tree}` : '', `${o.commit}^{tree}`)
      if (!diff) return drop('the package couldn’t be listed')
      // This PC's own project folder, whether it has git or not: where its rules files and its git settings are.
      const ownFolder = o.own === undefined ? o.folder : o.own
      // Whatever lies under the folder this PC's git takes its hooks from is one of its git settings files too.
      const hooks = await hooksGuard(ownFolder)
      if (diff.some((c) => c.deleted && (keptPath(c.path) || hooks(c.path) || unsafePath(c.path)))) return drop('it would remove a rules file, a never-send file or one of git’s settings files')
      // The same screening as the sender's, on the bytes that arrived.
      let problem: string
      try {
        problem = await receiveProblem(await screenable(o.syncId, diff, o.base ? `${o.base}^{tree}` : '', undefined, hooks), { approved: new Set(o.approved ?? []), transferApproved: o.transferApproved, over })
      } catch (e) {
        problem = String((e as Error)?.message ?? e) || 'the package couldn’t be checked' // its time was up, or the check itself failed: nothing of it is kept
      }
      if (problem) return drop(problem)
      // No changed path may be another spelling of something else in the tree it lands in: on a disk that ignores
      // letter case it would be written over that other file or into that other folder.
      const whole = await treePaths(o.syncId, o.commit)
      if (!whole) return drop('the package couldn’t be listed')
      const clash = spellingClash(whole.map((t) => t.path), diff.filter((c) => !c.deleted).map((c) => c.path))
      if (clash) return drop(`${clash}: unsafe-path (another spelling of a name that is already there)`)

      // The commit this PC hands on is one it builds itself: the same files on the same parent, with Evani.App's
      // own author, committer, date and message. What the other PC's commit said about itself is kept as data.
      const said = await inRepo(o.syncId, ['show', '-s', '--no-show-signature', '--format=%an <%ae>%x00%cn <%ce>%x00%s', o.commit], { maxBytes: 16_384, timeoutMs: 60_000 })
      const [author = '', committer = '', subject = ''] = said.out.toString('utf8').split('\0')
      const plain = (v: string): string => cleanText(v, 200).replace(/\s+/g, ' ').trim()
      const theirs: Theirs = { commit: o.commit, author: plain(author), committer: plain(committer), note: plain(subject) }
      let tree = text(await inRepo(o.syncId, ['rev-parse', '--verify', '--quiet', `${o.commit}^{tree}`]))
      if (!COMMIT.test(tree)) return drop('the package couldn’t be listed')
      // A job's work folder holds this PC's own rules files as they are now, whatever commit the package builds on.
      let files = whole
      const changed = diff.filter((c) => !c.deleted).map((c) => c.path)
      if (o.work && ownFolder) {
        const ruled = await withOwnRules(o.syncId, ownFolder, tree, whole, hooks)
        if (typeof ruled === 'string') return drop(ruled)
        if (ruled.tree !== tree) {
          const list = await treePaths(o.syncId, ruled.tree)
          if (!list) return drop('this PC couldn’t build its own commit for the package')
          const twice = spellingClash(list.map((t) => t.path), [...changed, ...ruled.written])
          if (twice) return drop(`${twice}: unsafe-path (another spelling of a name that is already there)`)
          tree = ruled.tree
          files = list
          changed.push(...ruled.written)
        }
      }
      const mine = text(await inRepo(o.syncId, ['commit-tree', tree, ...(o.base ? ['-p', o.base] : []), '-m', syncNote(o.work ? 'files' : 'changes', o.job)], { env: whoEnv(d.now()) }))
      if (!COMMIT.test(mine) || (await inRepo(o.syncId, ['update-ref', ref, mine])).code !== 0) return drop('this PC couldn’t build its own commit for the package')
      if (!o.work) return { kind: 'kept', ref, commit: mine, files: diff.length, theirs }

      if (over()) return drop(TOO_SLOW) // before any folder is made
      const work = workOf(o.syncId, o.job)
      const branch = `evani-sync/${o.job}`
      if (fs.existsSync(work)) return drop('that job already has a work folder here')
      fs.mkdirSync(path.dirname(work), { recursive: true })
      // The other PC's commit stays reachable here (the job's changes are packed against it), under a ref of its own.
      await inRepo(o.syncId, ['update-ref', `refs/evani-sync/base/${o.job}`, o.commit])
      // What this PC put in the folder itself (pack tells the job's changes from it).
      if ((await inRepo(o.syncId, ['update-ref', startRef(o.job), mine])).code !== 0) return drop('the work folder couldn’t be made')
      // Checked out byte for byte: no attributes, no line-ending conversion, no filter, no hook (RAW, above).
      const add = await inRepo(o.syncId, [...RAW, 'worktree', 'add', '--quiet', '-B', branch, work, mine], { timeoutMs: 600_000, env: await rawEnv(o.syncId) })
      if (add.code !== 0) return drop(`the work folder couldn’t be made: ${add.err.trim().split('\n')[0] ?? ''}`)
      // Read back from the disk: what git wrote is, byte for byte, what the package listed, and no rules file changed.
      const wrong = await workProblem({ syncId: o.syncId, work, tree: files, changed, hooks })
      if (wrong) {
        await removeWork(o.syncId, o.job)
        return drop(wrong)
      }
      return { kind: 'ready', work, branch, commit: o.commit, head: mine, files: diff.length, theirs }
    } catch (e) {
      return refuse(String((e as Error)?.message ?? e))
    }
  }

  // `tree` (what a package holds, as `whole` lists it) with this PC's own rules files in place of whatever it has
  // under those names: each one that is in the project folder now, committed or not, with the bytes it has on the
  // disk; none that the folder doesn't have. The folder is only read. Rules files git ignores there are left out, as
  // they are from everything sync does. A rules file that can't be read as a plain file of that folder refuses the
  // package (fail closed: the job would run without a rule this PC has), and the job runs where it was typed.
  // `hooks`: the files under this PC's own hooks folder count as rules files here too (hooksGuard).
  async function withOwnRules(syncId: string, folder: string, tree: string, whole: { path: string; mode: string; sha: string }[], hooks: PathGuard = NO_GUARD): Promise<{ tree: string; written: string[] } | string> {
    const ruled = (p: string): boolean => rulesFile(p) || hooks(p)
    let paths: string[]
    if ((await facts(folder)).git) {
      const r = await d.git(['ls-files', '-z', '--cached', '--others', '--exclude-standard'], { cwd: folder, env: READ_ONLY, timeoutMs: 300_000, maxBytes: 256 * 1024 * 1024 })
      if (r.code !== 0 || r.cut) return 'this PC’s own rules files couldn’t be listed'
      paths = r.out.toString('utf8').split('\0')
    } else paths = listUnignored(folder).map((x) => x.path)
    const own = new Map<string, Buffer>()
    for (const p of new Set(paths)) {
      if (!p || !ruled(p)) continue
      const full = path.join(folder, ...p.split('/'))
      let st: fs.Stats
      try {
        st = fs.lstatSync(full)
      } catch (e) {
        if ((e as NodeJS.ErrnoException)?.code === 'ENOENT') continue // committed, and not in the folder now
        return `${p}: ${protectedWhy(p)} (this PC’s own copy of it can’t be read)`
      }
      if (st.isDirectory()) continue // a repository inside the project: not a file
      const bytes = st.isFile() && !placeProblem(folder, p) ? readWhole(full, SYNC_LIMITS.scanWholeBytes) : null
      if (!bytes) return `${p}: ${protectedWhy(p)} (this PC’s own copy of it can’t be read as a plain file of the project)`
      own.set(p, bytes)
    }
    const blobId = (b: Buffer): string => createHash(tree.length === 64 ? 'sha256' : 'sha1').update(`blob ${b.length}\0`).update(b).digest('hex')
    const has = new Map(whole.map((t) => [t.path, t]))
    const lines: string[] = []
    const written: string[] = []
    for (const t of whole) if (ruled(t.path) && !own.has(t.path)) lines.push(`0 ${'0'.repeat(tree.length)}\t${t.path}`)
    for (const [p, bytes] of own) {
      const id = blobId(bytes)
      const t = has.get(p)
      if (t && t.sha === id && (t.mode === '100644' || t.mode === '100755')) continue
      const put = await inRepo(syncId, ['hash-object', '-w', '--stdin'], { input: bytes, timeoutMs: 120_000 })
      if (put.code !== 0 || text(put) !== id) return `${p}: ${protectedWhy(p)} (this PC’s own copy of it couldn’t be kept)`
      lines.push(`100644 ${id}\t${p}`)
      written.push(p)
    }
    if (!lines.length) return { tree, written }
    const tmp = path.join(dirOf(syncId), 'tmp')
    fs.mkdirSync(tmp, { recursive: true })
    const index = path.join(tmp, `index-${randomBytes(6).toString('hex')}`)
    try {
      const env = { GIT_INDEX_FILE: index }
      if ((await inRepo(syncId, ['read-tree', tree], { env })).code !== 0) return 'this PC couldn’t build its own commit for the package'
      if ((await inRepo(syncId, ['update-index', '-z', '--index-info'], { env, input: lines.join('\0') + '\0' })).code !== 0) return 'this PC’s own rules files don’t fit beside the package’s files'
      const made = text(await inRepo(syncId, ['write-tree'], { env }))
      return COMMIT.test(made) ? { tree: made, written } : 'this PC’s own rules files don’t fit beside the package’s files'
    } finally {
      fs.rmSync(index, { force: true })
      fs.rmSync(`${index}.lock`, { force: true })
    }
  }

  // Every file of a commit: path, mode and blob.
  async function treePaths(syncId: string, commit: string): Promise<{ path: string; mode: string; sha: string }[] | null> {
    const r = await inRepo(syncId, ['ls-tree', '-r', '-z', '--full-tree', commit], { timeoutMs: 120_000, maxBytes: 256 * 1024 * 1024 })
    if (r.code !== 0 || r.cut) return null
    const out: { path: string; mode: string; sha: string }[] = []
    for (const rec of r.out.toString('utf8').split('\0')) {
      const m = /^(\d{6}) \w+ ([0-9a-f]{40,64})\t([\s\S]+)$/.exec(rec)
      if (m) out.push({ path: m[3], mode: m[1], sha: m[2] })
    }
    return out
  }

  // A job's work folder as git left it, read back from the disk. '' when it is exactly what the package listed:
  //   - every changed file is where its path says, under that very name (not written through a short name, another
  //     letter case, a link or a junction onto something else);
  //   - nothing is there that the commit doesn't list;
  //   - every rules file, never-send file and git settings file holds, byte for byte, what its commit says (it came
  //     from this PC's own copy): each is read from the disk by Evani.App itself and compared with the commit's own
  //     bytes, with no git filter, attribute or line-ending rule in between (review 2, MF-1);
  //   - every other file's bytes hash to what the commit lists for it, again with every filter off.
  // Anything that can't be checked counts as a difference (fail closed).
  async function workProblem(o: { syncId: string; work: string; tree: { path: string; mode: string; sha: string }[]; changed: string[]; hooks?: PathGuard }): Promise<string> {
    for (const p of o.changed) {
      if (!fs.existsSync(path.join(o.work, ...p.split('/')))) return `${p}: it isn’t in the work folder after the checkout`
      if (placeProblem(o.work, p, true)) return `${p}: unsafe-path (the disk put it somewhere else)`
    }
    const raw = await rawEnv(o.syncId)
    const inWork = (args: string[], opts: Partial<GitOptions> = {}) => d.git([...safe(), ...RAW, ...args], { cwd: o.work, timeoutMs: 300_000, ...opts, env: { ...isolated(), ...raw } })
    const extra = await inWork(['ls-files', '--others', '-z'], { maxBytes: 1024 * 1024 })
    if (extra.code !== 0) return 'the work folder couldn’t be checked'
    const stray = extra.out.toString('utf8').split('\0').filter(Boolean)
    if (stray.length) return `${stray[0]}: unsafe-path (a file the package doesn’t list appeared in the work folder)`
    const files = o.tree.filter((t) => t.mode !== '160000' && t.mode !== '120000')
    const guarded = files.filter((t) => protectedPath(t.path) || o.hooks?.(t.path))
    for (let i = 0; i < guarded.length; i += 500) {
      const part = guarded.slice(i, i + 500)
      const blobs = await readBlobs(o.syncId, part.map((t) => ({ sha: t.sha, size: 0 })))
      for (const t of part) {
        const full = path.join(o.work, ...t.path.split('/'))
        if (!fs.existsSync(full) || placeProblem(o.work, t.path, true)) return `${t.path}: ${protectedWhy(t.path)} (it isn’t this PC’s own copy any more)`
        const want = blobs.get(t.sha)
        const have = readWhole(full, SYNC_LIMITS.scanWholeBytes)
        if (!want || !have || !want.equals(have)) return `${t.path}: ${protectedWhy(t.path)} (its bytes in the work folder aren’t this PC’s own copy)`
      }
    }
    // The whole folder: each file's bytes as they are on the disk, hashed with every filter off.
    for (let i = 0; i < files.length; i += 4000) {
      const part = files.slice(i, i + 4000)
      const hashed = await inWork(['hash-object', '--no-filters', '--stdin-paths'], { input: `${part.map((t) => t.path).join('\n')}\n`, timeoutMs: 600_000 })
      const got = hashed.out.toString('latin1').split('\n').filter(Boolean)
      if (hashed.code !== 0 || got.length !== part.length) return 'the work folder couldn’t be checked'
      const differ = part.find((t, n) => got[n] !== t.sha)
      if (differ) return `${differ.path}: its bytes in the work folder aren’t what the package lists (git changed it as it wrote it)`
    }
    return ''
  }

  // A job's work folder goes when the job's changes have been sent back (or it never ran).
  async function removeWork(syncId: string, job: string): Promise<void> {
    const work = workOf(syncId, job)
    if (!fs.existsSync(work)) return
    await inRepo(syncId, ['worktree', 'remove', '--force', work], { timeoutMs: 120_000 })
    if (fs.existsSync(work) && samePath(path.dirname(path.dirname(work)), dirOf(syncId))) fs.rmSync(work, { recursive: true, force: true })
    await inRepo(syncId, ['worktree', 'prune'])
    await inRepo(syncId, ['update-ref', '-d', startRef(job)])
  }

  // Everything sync's own repository reaches, copied into its own store (fresh review SF-5). It reads the owner's
  // objects through alternates, and the owner's repository knows nothing of refs/evani-sync/*: a rebase or reset there,
  // then `git gc --prune`, could take away a commit a kept "Changes from <PC>" builds on. `repack -a -d` without `-l`
  // packs the objects it borrows too (as `git clone --dissociate` does), so a kept result stays whole whatever the
  // owner's folder does. One pack for the whole sync, written again each time; one thread, gently. true when it worked.
  async function protect(syncId: string): Promise<boolean> {
    if (!HEX32.test(syncId) || !fs.existsSync(path.join(repoOf(syncId), 'HEAD'))) return false
    const r = await inRepo(syncId, ['-c', 'pack.threads=1', '-c', 'repack.writeBitmaps=false', 'repack', '-a', '-d', '-q'], { timeoutMs: 600_000 })
    return r.code === 0
  }

  // Sync's own folder for a project (its repository, kept refs, work folders), when the project isn't synced with any
  // PC any more and nothing in it is still wanted (fresh review SF-6). Only a folder inside sync's own folder, named
  // by a whole sync id, is ever removed.
  async function removeSync(syncId: string): Promise<void> {
    if (!HEX32.test(syncId)) return
    const dir = dirOf(syncId)
    if (!fs.existsSync(dir) || !samePath(path.dirname(dir), d.base)) return
    await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 3 })
  }

  // ---- Keeping the project's own git in step (docs/sync-with.md section 11, syncGitStepCore.ts) ----
  //
  // Here real commits travel, history and all, so both PCs can be on the very same commit. Every file any of those
  // commits adds, changes or removes is screened like a package's files, with the soft rules lifted (a PC this project
  // is synced with is trusted, SAFE-41): a key, a never-send file, a link, an unsafe path or a file that can't be read
  // through still stops it. Rules files and git's settings files stop it too unless `rulesTravel` (the owner's word).
  // Everything is read and written in sync's own repository; the owner's folder is only read here.

  // Which of `ids` sync's repository (and so, through alternates, the owner's) has as commits, in their order.
  async function commitsKnown(syncId: string, ids: string[]): Promise<string[]> {
    const list = ids.filter((c) => COMMIT.test(c)).slice(0, 160)
    if (!list.length) return []
    const r = await inRepo(syncId, ['cat-file', '--batch-check'], { input: `${list.map((c) => `${c}^{commit}`).join('\n')}\n`, timeoutMs: 60_000 })
    const lines = r.out.toString('latin1').split('\n')
    return list.filter((_, i) => / commit \d+$/.test(lines[i] ?? ''))
  }

  // The commits of `range` (rev-list arguments in sync's repository) and what their files would change, screened.
  // `baseTree`: the tree they land on (a .gitignore is judged against that copy).
  async function screenCommits(o: { syncId: string; folder: string; range: string[]; baseTree: string; rulesTravel?: boolean; over: () => boolean }): Promise<{ held: Held[]; commits: number } | { failed: string }> {
    const list = await inRepo(o.syncId, ['rev-list', '--max-count', String(STEP_MAX_COMMITS + 1), ...o.range], { timeoutMs: 120_000, maxBytes: 8 * 1024 * 1024 })
    if (list.code !== 0 || list.cut) return { failed: 'its saved changes couldn’t be listed' }
    const commits = text(list).split(/\s+/).filter((c) => COMMIT.test(c))
    if (commits.length > STEP_MAX_COMMITS) return { failed: `more than ${STEP_MAX_COMMITS} saved changes at once` }
    if (!commits.length) return { held: [], commits: 0 }
    // Every commit's own changes, merges against each parent: an intermediate commit can hold what a later one took out.
    const r = await inRepo(o.syncId, ['diff-tree', '--stdin', '-r', '-m', '--root', '--no-renames', '--raw', '-z', '--no-abbrev'], { input: `${commits.join('\n')}\n`, timeoutMs: 300_000, maxBytes: 256 * 1024 * 1024 })
    if (r.code !== 0 || r.cut) return { failed: 'its saved changes couldn’t be listed' }
    const parts = r.out.toString('utf8').split('\0')
    const seen = new Set<string>()
    const all: TreeChange[] = []
    for (let i = 0; i + 1 < parts.length; i++) {
      const m = /^:(\d{6}) (\d{6}) ([0-9a-f]{40,64}) ([0-9a-f]{40,64}) ([A-Z])/.exec(parts[i])
      if (!m) continue
      const p = parts[++i]
      const deleted = m[5] === 'D'
      const key = `${p}\0${deleted ? '-' : m[4]}`
      if (seen.has(key)) continue
      seen.add(key)
      all.push({ path: p, mode: deleted ? '' : m[2], sha: m[4], size: 0, deleted })
    }
    // (screenFiles looks at no more than maxFiles: past that nothing would be screened, so it is refused here.)
    if (all.filter((c) => !c.deleted).length > SYNC_LIMITS.maxFiles) return { failed: 'too many files changed at once' }
    const live = all.filter((c) => !c.deleted && c.mode !== '160000')
    for (let i = 0; i < live.length; i += 4000) {
      const part = live.slice(i, i + 4000)
      const sizes = await inRepo(o.syncId, ['cat-file', '--batch-check'], { input: `${part.map((c) => c.sha).join('\n')}\n`, timeoutMs: 120_000 })
      const lines = sizes.out.toString('latin1').split('\n')
      part.forEach((c, n) => {
        const f = (lines[n] ?? '').split(' ')
        c.size = f[1] === 'blob' ? Number(f[2]) || 0 : 0
      })
    }
    const hooks = await hooksGuard(o.folder)
    const free = (why: HeldWhy): boolean => !!o.rulesTravel && (why === 'steers-agents' || why === 'git-settings')
    const held: Held[] = []
    // Removing a rules file, a never-send file or one of git's settings files changes it too.
    for (const c of all) if (c.deleted && (keptPath(c.path) || hooks(c.path) || unsafePath(c.path))) held.push({ path: c.path, why: unsafePath(c.path) ? 'unsafe-path' : hooks(c.path) ? 'git-settings' : ignoreFile(c.path) ? 'git-settings' : protectedWhy(c.path) })
    const screened = await screenFiles(await screenable(o.syncId, all, o.baseTree, undefined, hooks), { transferApproved: true, approveSoft: true, over: o.over })
    for (const h of [...screened.held, ...screened.ask.map((a) => ({ path: a.path, why: a.why }))]) if (!held.some((x) => x.path === h.path && x.why === h.why)) held.push(h)
    return { held: held.filter((h) => !free(h.why)), commits: commits.length }
  }

  // The sender: the commits of `branch` here that the other PC lacks (`have`: its HEAD, first parents and roots, newest
  // first), screened, as one git bundle. Nothing is written in the owner's folder.
  async function stepPack(o: { syncId: string; folder: string; branch: string; have: string[]; rulesTravel?: boolean; budgetMs?: number }): Promise<StepPack> {
    const over = timeUp(o.budgetMs)
    try {
      if (!stepBranch(o.branch)) return { kind: 'missing' }
      const f = await facts(o.folder)
      if (!f.git) return { kind: 'missing' }
      const tip = await d.git(['rev-parse', '--verify', '--quiet', `refs/heads/${o.branch}^{commit}`], { cwd: o.folder, env: READ_ONLY, timeoutMs: 20_000 })
      const head = text(tip)
      if (tip.code !== 0 || !COMMIT.test(head)) return { kind: 'missing' }
      await ensureRepo(o.syncId, o.folder)
      const known = await commitsKnown(o.syncId, o.have)
      if (known.includes(head)) return { kind: 'none', head }
      // The other PC is ahead: its HEAD holds this one's.
      if (known[0] && known[0] === o.have[0] && (await inRepo(o.syncId, ['merge-base', '--is-ancestor', head, known[0]], { timeoutMs: 60_000 })).code === 0) return { kind: 'none', head }
      if (!known.length) return { kind: 'unrelated', head }
      if (over()) return { kind: 'failed', why: TOO_SLOW }
      const screened = await screenCommits({ syncId: o.syncId, folder: o.folder, range: [head, '--not', ...known], baseTree: o.have[0] === known[0] ? `${known[0]}^{tree}` : '', rulesTravel: o.rulesTravel, over })
      if ('failed' in screened) return { kind: 'failed', why: screened.failed }
      if (!screened.commits) return { kind: 'none', head }
      if (screened.held.length) return { kind: 'held', head, held: screened.held.slice(0, 50) }
      if (over()) return { kind: 'failed', why: TOO_SLOW }
      const fileId = randomBytes(16).toString('hex')
      const ref = `refs/evani-sync/step-out/${fileId}`
      if ((await inRepo(o.syncId, ['update-ref', ref, head])).code !== 0) return { kind: 'failed', why: 'update-ref failed' }
      const tmp = path.join(dirOf(o.syncId), 'tmp')
      fs.mkdirSync(tmp, { recursive: true })
      const file = path.join(tmp, `${fileId}.bundle`)
      try {
        const b = await inRepo(o.syncId, ['bundle', 'create', '--quiet', file, ref, ...known.map((k) => `^${k}`)], { timeoutMs: 600_000 })
        if (b.code !== 0 || !fs.existsSync(file)) return { kind: 'failed', why: `bundle: ${b.err.trim().split('\n')[0] ?? ''}` }
      } finally {
        await inRepo(o.syncId, ['update-ref', '-d', ref])
      }
      const size = fs.statSync(file).size
      if (size > SYNC_LIMITS.hardTransferBytes) {
        fs.rmSync(file, { force: true })
        return { kind: 'failed', why: 'over the hard size limit' }
      }
      return { kind: 'packed', head, fileId, file, size, sha256: await sha256File(file), commits: screened.commits }
    } catch (e) {
      return { kind: 'failed', why: String((e as Error)?.message ?? e).slice(0, 300) }
    }
  }

  // The receiver, before anything reaches the owner's folder: the bundle is exactly the one announced, fits what this
  // PC has, and every file its commits change passes the screening. The owner's folder is only read.
  async function stepTake(o: { syncId: string; folder: string; bundle: string; fileId: string; head: string; rulesTravel?: boolean; budgetMs?: number }): Promise<StepTake> {
    const over = timeUp(o.budgetMs)
    const refuse = (why: string): StepTake => ({ kind: 'refused', why: why.slice(0, 300) })
    try {
      if (!HEX32.test(o.fileId) || !COMMIT.test(o.head)) return refuse('a bad id')
      if (fs.statSync(o.bundle).size > SYNC_LIMITS.hardTransferBytes) return refuse('over this PC’s hard size limit')
      await ensureRepo(o.syncId, o.folder)
      const out = `refs/evani-sync/step-out/${o.fileId}`
      const heads = await inRepo(o.syncId, ['bundle', 'list-heads', o.bundle], { timeoutMs: 120_000 })
      const listed = text(heads).split('\n').filter(Boolean)
      if (heads.code !== 0 || listed.length !== 1 || listed[0] !== `${o.head} ${out}`) return refuse('the package isn’t the one that was announced')
      const verify = await inRepo(o.syncId, ['bundle', 'verify', '--quiet', o.bundle], { timeoutMs: 300_000 })
      if (verify.code !== 0) return refuse('the package doesn’t fit what this PC has')
      const ref = `refs/evani-sync/step-in/${o.fileId}`
      const fetch = await inRepo(o.syncId, ['-c', 'protocol.allow=never', '-c', 'protocol.file.allow=always', '-c', 'fetch.fsckObjects=true', '-c', 'transfer.fsckObjects=true', 'fetch', '--quiet', '--no-tags', '--no-write-fetch-head', '--no-recurse-submodules', o.bundle, `+${out}:${ref}`], { timeoutMs: 600_000 })
      if (fetch.code !== 0) return refuse(`the package couldn’t be read: ${fetch.err.trim().split('\n')[0] ?? ''}`)
      try {
        if (over()) return refuse(TOO_SLOW)
        // What is new to this PC: everything not on any of its own branches.
        const tips = await d.git(['for-each-ref', '--format=%(objectname)', 'refs/heads'], { cwd: o.folder, env: READ_ONLY, timeoutMs: 20_000, maxBytes: 4 * 1024 * 1024 })
        const mine = text(tips).split(/\s+/).filter((c) => COMMIT.test(c)).slice(0, 2000)
        const headR = await d.git(['rev-parse', '--verify', '--quiet', 'HEAD^{tree}'], { cwd: o.folder, env: READ_ONLY, timeoutMs: 20_000 })
        const screened = await screenCommits({ syncId: o.syncId, folder: o.folder, range: [ref, ...mine.map((c) => `^${c}`)], baseTree: headR.code === 0 && COMMIT.test(text(headR)) ? text(headR) : '', rulesTravel: o.rulesTravel, over })
        if ('failed' in screened) return refuse(screened.failed)
        if (screened.held.length) return { kind: 'held', held: screened.held.slice(0, 50) }
        return { kind: 'ready', commits: screened.commits }
      } finally {
        await inRepo(o.syncId, ['update-ref', '-d', ref])
      }
    } catch (e) {
      return refuse(String((e as Error)?.message ?? e))
    }
  }

  return { facts, ensureRepo, hasCommit, commonBase, pack, unpack, removeWork, repoOf, workOf, dirOf, treePaths, workProblem, protect, removeSync, stepPack, stepTake }
}

// ---- Keeping the project's own git in step: the shapes (syncGitStepCore.ts) ----

// How many saved changes one step may carry at once; more waits for the owner (or a job) to bring them in by hand.
export const STEP_MAX_COMMITS = 2000
// A branch name another PC may name: git's own rules, a little tighter (no "..", no "@{", no leading "-" or "/").
export const stepBranch = (b: unknown): b is string =>
  typeof b === 'string' && b.length > 0 && b.length <= 200 && /^[A-Za-z0-9._/-]+$/.test(b) && !b.startsWith('-') && !b.startsWith('/') && !b.endsWith('/') && !b.endsWith('.') && !b.endsWith('.lock') && !b.includes('..') && !b.includes('//') && !b.split('/').some((s) => s.startsWith('.'))

export type StepPack =
  | { kind: 'none'; head: string } // the other PC already has everything of this branch here
  | { kind: 'missing' } // no such branch here (or no git)
  | { kind: 'unrelated'; head: string } // no commit in common with what the other PC has
  | { kind: 'held'; head: string; held: Held[] } // its new commits hold files sync never carries
  | { kind: 'packed'; head: string; fileId: string; file: string; size: number; sha256: string; commits: number }
  | { kind: 'failed'; why: string }

export type StepTake = { kind: 'ready'; commits: number } | { kind: 'held'; held: Held[] } | { kind: 'refused'; why: string }

// Two spellings of one name among the folders and files of a tree (letter case, or letters Windows treats as the
// same): on a disk that ignores case they are one place. The first of `changed` that is, or lies under, such a
// name; '' when none is.
export function spellingClash(all: string[], changed: string[]): string {
  const spelt = new Map<string, string>()
  const twice = new Set<string>()
  const nodes = function* (p: string): Generator<string> {
    let node = ''
    for (const part of p.split('/')) {
      node = node ? `${node}/${part}` : part
      yield node
    }
  }
  for (const p of all)
    for (const node of nodes(p)) {
      const k = fold(node)
      const had = spelt.get(k)
      if (had === undefined) spelt.set(k, node)
      else if (had !== node) twice.add(k)
    }
  if (!twice.size) return ''
  for (const p of changed) for (const node of nodes(p)) if (twice.has(fold(node))) return p
  return ''
}

export type SyncFiles = ReturnType<typeof createSyncFiles>

// A package's time budget: says yes once `ms` have gone by (never, when no budget was given).
function timeUp(ms: number | undefined): () => boolean {
  if (ms === undefined) return () => false
  const until = performance.now() + ms
  return () => performance.now() >= until
}

export function sha256File(file: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const h = createHash('sha256')
    const s = fs.createReadStream(file)
    s.on('data', (c) => h.update(c))
    s.on('error', reject)
    s.on('end', () => resolve(h.digest('hex')))
  })
}
