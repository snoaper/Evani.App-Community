// A git project inside something Disk clean-up would let go as a temp file (no Electron): does it hold work that
// would go with it? Found by the final look at every removal without the owner's tick (12 Nov 2026;
// docs/disk-cleanup.md, "The final look"):
//   - a plain clone (its `.git` is a folder) in a job's temp folder went by the temp-file rule with commits that
//     exist in no other place, or with changes that were never committed ("a clone is bulk");
//   - a working copy of a git project (its `.git` is a file) BELOW the top of a temp item was not seen at all: only
//     the item's own top was looked at (diskScanCore.ts isLinkedCopy), and only the working copies git lists for a
//     registered project are known by their place (otherRootAt).
// Now a temp item that holds a git project is looked into before it may go (gitWorkIn):
//   - a working copy linked to a repository somewhere, at any depth: the item never goes as a temp file;
//   - a clone (or a bare repository) holding work of its own: the item waits for the owner's tick. Work of its own:
//     something not committed (or a file git was told not to watch, where a change can't be seen: F3), a stash, or a
//     commit that is neither on a remote it was cloned from over the network nor in a repository that stays (the
//     project's own; never a local repository it names as a remote, which may be a temp item that goes too: F1c);
//   - when it can't be told (git can't read it, too much to look through): it waits for a tick.
// A clean clone of what another place already has is still plain bulk. Never looks through a link, inside a
// repository's own `.git`, or inside a tool's own folder. Tests: tests/diskSecondCheck.test.mjs (F1, F1b).

import fs from 'node:fs'
import path from 'node:path'
import { gitEnvironment, runBounded } from './boundedRunCore'
import { bareShape } from './diskFastScanCore'
import { runNow, runPaced, type Paced } from './pacedCore'
import { UNWATCHED_ARGS, UNWATCHED_WHAT, unwatchedFrom } from './copyKeepCore'

export interface GitOut {
  code: number
  stdout: string
}
export type CloneGit = (cwd: string, args: string[], timeoutMs?: number) => Promise<GitOut>

// git, never waiting for a prompt, never taking its optional locks, always with a time limit, and with nothing
// inherited that could point it at another repository (as diskCopiesCore.ts runGit).
// Through git.ts's own bounded runner (boundedRunCore.ts): no raw git spawn here (tests/gitRunners.test.mjs).
export const cloneGit: CloneGit = async (cwd, args, timeoutMs = 20_000) => {
  try {
    const r = await runBounded('git', ['-c', 'core.quotepath=off', ...args], { cwd, timeoutMs, maxBytes: 16 * 1024 * 1024, env: { ...gitEnvironment(process.env, true), GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0' } })
    // (Stopped for time or size, or it couldn't start: that is not an answer, so it reads as a failure.)
    return { code: r.error || r.timedOut || r.tooLong ? 1 : (r.code ?? 1), stdout: r.stdout }
  } catch {
    return { code: 1, stdout: '' }
  }
}

// Folders a tool fills by itself, told by a name only that tool uses: never looked into (a test copy's packages hold
// tens of thousands of files, and nothing in them is anyone's work).
const TOOL_DIR = /^(node_modules|__pycache__|\.vite|\.cache|\.turbo|\.next|\.nuxt|\.parcel-cache|\.nyc_output|\.pytest_cache|\.mypy_cache|\.ruff_cache|\.gradle|\.angular|\.svelte-kit)$/i

export const HOLDERS_LOOK_MAX = 200_000 // entries of one item looked at (names only); past it the item can't be told
export const CLONES_MAX = 20 // clones asked about in one item; past it the item can't be told
const TIPS_MAX = 50

export interface GitHolders {
  linked: string[] // folders whose `.git` is a file: working copies linked to a repository somewhere
  clones: string[] // folders whose `.git` is a folder, and bare repositories
  unsure: boolean // more than `lookMax` entries, or a folder that can't be read
}

function isRepository(gitDir: string): boolean {
  try {
    return fs.readdirSync(gitDir).includes('objects') // (where commits are kept: a damaged one may still hold some)
  } catch {
    return true
  }
}

// Every git project in `dir`, itself included, at any depth.
export const gitHoldersIn = (dir: string, o: { lookMax?: number } = {}): GitHolders => runNow(gitHoldersSteps(dir, o))

// The same, a step at a time (pacedCore.ts): gitWorkIn runs it without holding the main process (the owner's health
// log, 28 Nov 2026: one look through a copy's temp files held it for 10 s).
export function* gitHoldersSteps(dir: string, o: { lookMax?: number } = {}): Paced<GitHolders> {
  const out: GitHolders = { linked: [], clones: [], unsure: false }
  let left = o.lookMax ?? HOLDERS_LOOK_MAX
  const stack = [dir]
  while (stack.length) {
    const at = stack.pop()!
    let entries: fs.Dirent[]
    try {
      entries = fs.readdirSync(at, { withFileTypes: true })
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') out.unsure = true
      continue
    }
    const dot = entries.find((e) => e.name === '.git')
    if (dot && !dot.isSymbolicLink() && !dot.isDirectory()) {
      out.linked.push(at)
      continue
    }
    // (A `.git` folder is a repository when it holds what git itself looks for: HEAD, objects and refs. One without
    // them holds no commit at all, so the folder beside it is plain files; one that can't be read can't be told.)
    if (dot?.isDirectory() && isRepository(path.join(at, '.git'))) out.clones.push(at)
    else if (bareShape(entries.map((e) => e.name))) {
      out.clones.push(at) // a bare repository: nothing in it is a working file
      continue
    }
    for (const e of entries) {
      yield
      if (--left < 0) return { ...out, unsure: true }
      if (e.isSymbolicLink() || !e.isDirectory() || e.name === '.git' || TOOL_DIR.test(e.name)) continue
      stack.push(path.join(at, e.name))
    }
  }
  return out
}

const NETWORK_URL = /^(?!file:)[a-z][a-z0-9+.-]*:\/\/|^[\w.-]+@[\w.-]+:/i
const lines = (s: string): string[] => s.split(/\r?\n/).map((l) => l.trim()).filter(Boolean)
const fold = (p: string): string => {
  const s = path.resolve(p)
  return process.platform === 'win32' ? s.toLowerCase() : s
}

export interface CloneDeps {
  git?: CloneGit
  // Repositories that stay whatever happens to this item (the project's own): a commit one of them has is not lost.
  others?: readonly string[]
}

// What a clone (or a bare repository) holds that is in no other place, in a few plain words; null: nothing.
export async function cloneWork(repo: string, o: CloneDeps = {}): Promise<string | null> {
  const git = o.git ?? cloneGit
  const bare = !fs.existsSync(path.join(repo, '.git'))
  // (Named outright: with a `.git` that is broken, git would walk up and answer for the project the item is in.)
  const base = bare ? ['--git-dir', repo] : ['--git-dir', path.join(repo, '.git'), '--work-tree', repo]
  const run = (args: string[], ms?: number): Promise<GitOut> => git(repo, [...base, ...args], ms)
  if ((await run(['rev-parse', '--git-dir'])).code !== 0) return 'a git project that git can’t read'
  if (!bare) {
    const st = await run(['status', '--porcelain=v1', '-z', '--untracked-files=normal'], 60_000)
    if (st.code !== 0) return 'a git project that git can’t read'
    if (st.stdout.replace(/\0/g, '').trim()) return 'changes that were never committed'
    // (And a tracked file git was told not to watch: a change in it never shows in that status. F3.)
    const un = await run([...UNWATCHED_ARGS], 60_000)
    if (un.code !== 0) return 'a git project that git can’t read'
    if (unwatchedFrom(repo, un.stdout).length) return `${UNWATCHED_WHAT} (a change in them can’t be seen)`
  }
  if ((await run(['rev-parse', '-q', '--verify', 'refs/stash'])).code === 0) return 'work put aside in a stash'
  const refs = await run(['for-each-ref', '--format=%(objectname) %(*objectname)', 'refs/heads', 'refs/tags'])
  if (refs.code !== 0) return 'a git project that git can’t read'
  const tips = new Set<string>()
  for (const l of lines(refs.stdout)) tips.add(l.split(' ').filter(Boolean).pop()!)
  const head = await run(['rev-parse', '-q', '--verify', 'HEAD^{commit}'])
  if (head.code === 0 && head.stdout.trim()) tips.add(head.stdout.trim())
  if (!tips.size) return null // nothing was ever committed in it, and nothing is unsaved
  if (tips.size > TIPS_MAX) return 'more branches than can be checked'
  // Where its commits may also be: a remote over the network (what it had when this was cloned or last fetched), a
  // local repository it was cloned from that is still there outside the item, and the repositories that stay.
  const elsewhere = new Set((o.others ?? []).filter(Boolean).map((p) => path.resolve(p)))
  const network: string[] = []
  for (const name of lines((await run(['remote'])).stdout)) {
    const url = (await run(['config', '--get', `remote.${name}.url`])).stdout.trim()
    if (!url) continue
    // (Never a local repository it names as a remote: that one may be a temp item that goes too. Two clones naming
    // each other each read as bulk, and so did a clone beside the bare repository it pushed to: F1c.)
    if (NETWORK_URL.test(url)) network.push(name)
  }
  let open = [...tips]
  if (network.length) {
    const r = await run(['rev-list', '--max-count=5000', ...open, '--not', ...network.map((n) => `--remotes=${n}`)], 60_000)
    if (r.code !== 0) return 'a git project that git can’t read'
    const not = lines(r.stdout)
    if (not.length < 5000) open = open.filter((t) => not.includes(t)) // (a tip the remote has is not among them)
  }
  for (const tip of open) {
    let found = false
    for (const other of elsewhere) {
      if (fold(other) === fold(repo)) continue
      const r = await git(other, ['for-each-ref', '--contains', tip, '--count=1', '--format=%(refname)'], 60_000)
      if (r.code === 0 && r.stdout.trim()) {
        found = true
        break
      }
    }
    if (!found) return 'commits that are in no other place'
  }
  return null
}

export const LINKED_INSIDE_WHY = 'Holds a working copy of a git project (it may hold work that is not committed): it never goes as a temp file'
export const cloneTickWhy = (what: string): string => `It holds a git project with ${what}, which would go with it: tick it yourself to remove it`
export const CLONE_UNSURE_WHY = 'It holds a git project and is too big to look through for work that would go with it: tick it yourself to remove it'

// What stops a folder that holds a git project from going as a temp file. `linked`: it never goes that way; else it
// waits for a tick, and `why` says what would be lost. Null: nothing in it is anyone's work.
// `at`: the working copy or the clone in question; `what`: what the clone holds, in a few plain words.
export async function gitWorkIn(dir: string, o: CloneDeps & { lookMax?: number; ask?: boolean } = {}): Promise<{ linked: boolean; why: string; at?: string; what?: string } | null> {
  const holders = await runPaced(gitHoldersSteps(dir, { lookMax: o.lookMax }))
  if (holders.linked.length) return { linked: true, why: LINKED_INSIDE_WHY, at: holders.linked[0] }
  if (o.ask === false) return null // (asked only whether a working copy is in it)
  if (holders.unsure || holders.clones.length > CLONES_MAX) return { linked: false, why: CLONE_UNSURE_WHY }
  for (const clone of holders.clones) {
    const work = await cloneWork(clone, { git: o.git, others: o.others })
    if (work) return { linked: false, why: cloneTickWhy(work), at: clone, what: work }
  }
  return null
}
