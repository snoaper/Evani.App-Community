// Disk clean-up: commits in a working copy that no branch holds (no Electron).
//
// Why (the independent safety review of 21 Nov 2026, M3): a copy was removed as "all its work is in the main version"
// when only its current commit was checked. A commit made off any branch (a detached HEAD), or left behind when a
// branch was moved, is held only by the copy's own HEAD history (git's `logs/HEAD` in the copy's entry), which goes
// with the copy; git then prunes it for good about two weeks later.
//
// So before a copy goes (and when the check describes it), every commit its own HEAD history and its own refs name is
// tested against what survives it: the project's branches, tags and remote branches. What none of them holds is
// "stranded", and every stranded commit is saved in the main version before the copy goes, then read back, and the
// copy is looked at again: if any of that fails, or git can't say, the copy stays. Where it is saved:
//   - work whose change is on no branch: a hidden ref, `refs/evani-rescue/<copy>/work/<commit>`, listed plainly in
//     Disk clean-up's "Rescued work" (rescuedWork below) with how to get it back. Not a branch (the brief after the
//     second safety review, 21 Nov 2026: about 244 of them on this PC would have filled the owner's branch list);
//   - the old copy of a rebased commit (its every change is already on the copy's branch: the same patch, git's patch
//     id): a hidden ref, `refs/evani-rescue/<copy>/<commit>`.
// Both are refs like any branch to git: kept for good, through `git gc` and `git worktree prune`; never pushed (a push
// sends only what it is told, and nothing names refs/evani-rescue/). `git for-each-ref refs/evani-rescue` lists them.
// Rescues made before that as branches (`evani-rescue/<copy>`) still count and are listed too.
// Tests: tests/diskCopyStranded.test.mjs (throwaway repos only).

import fs from 'node:fs'
import path from 'node:path'
import type { GitRun } from './diskCopiesCore'
import type { RescuedItem, RescuedList } from '../shared/diskRescued'

export const RESCUE_PREFIX = 'evani-rescue/'
export const QUIET_PREFIX = 'refs/evani-rescue/'
const HASH = /^[0-9a-f]{40}([0-9a-f]{24})?$/i
const CHUNK = 150 // commits per git call (Windows' command line is about 32,000 characters)
const MAX_TIPS = 40 // more lines of work than this on no branch: the copy stays (asked of the owner, never guessed)
const GIT_MS = 60_000

export interface Stranded {
  commits: number // commits no branch, tag or remote branch holds
  tips: string[] // the newest of those whose change is on no branch either: each is saved on a rescue branch
  covered: string[] // the newest of those whose every change is already on the copy's branch (rebased): quiet refs
}

async function lines(git: GitRun, cwd: string, args: string[]): Promise<string[] | null> {
  const r = await git(cwd, args, GIT_MS)
  if (r.code !== 0) return null
  return r.stdout
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean)
}

const chunks = <T>(list: readonly T[], n: number): T[][] => {
  const out: T[][] = []
  for (let i = 0; i < list.length; i += n) out.push(list.slice(i, i + n))
  return out
}

// What survives the copy: every branch, tag and remote branch of the project (rescue branches included), and the
// quiet rescue refs.
const SURVIVES = ['--branches', '--tags', '--remotes', `--glob=${QUIET_PREFIX}*`]

// The commits in `copy` that nothing surviving it holds, and which of them need saving. `head`: the copy's commit;
// `base`: what its rebased work would be on (its branch, `refs/heads/<name>`, or the main version's commit). Null: git
// couldn't say (or there is too much to look through): the copy stays.
export async function strandedWork(copy: string, head: string, base: string, git: GitRun): Promise<Stranded | null> {
  // Its own HEAD history (each worktree has its own), and its own refs (refs/worktree, refs/bisect, refs/rewritten).
  const reflog = await git(copy, ['log', '-g', '--format=%H', 'HEAD', '--'], GIT_MS)
  let named: string[]
  if (reflog.code === 0) named = reflog.stdout.split(/\r?\n/).map((s) => s.trim())
  else {
    // No HEAD history at all is not an error (git says so with a failure on some versions): read it plainly.
    const has = await git(copy, ['reflog', 'exists', 'HEAD'], GIT_MS)
    if (has.code === 0) return null // it has one, and it can't be read: the copy stays
    named = []
  }
  const own = await lines(git, copy, ['for-each-ref', '--format=%(objectname)', 'refs/worktree/', 'refs/bisect/', 'refs/rewritten/'])
  if (!own) return null
  return strandedFrom(copy, [head, ...named, ...own], base, git)
}

// The rest of strandedWork, from the commits the copy names (its HEAD, its HEAD history and its own refs).
async function strandedFrom(copy: string, names: readonly string[], base: string, git: GitRun): Promise<Stranded | null> {
  const all = [...new Set(names.filter((h) => HASH.test(h)).map((h) => h.toLowerCase()))]
  if (!all.length) return { commits: 0, tips: [], covered: [] }
  const stranded = new Set<string>()
  for (const part of chunks(all, CHUNK)) {
    const out = await lines(git, copy, ['rev-list', ...part, '--not', ...SURVIVES])
    if (!out) return null
    for (const h of out) if (HASH.test(h)) stranded.add(h.toLowerCase())
  }
  if (!stranded.size) return { commits: 0, tips: [], covered: [] }
  // The newest of each line of stranded work: a stranded commit no other stranded commit has as a parent.
  const parents = new Set<string>()
  for (const part of chunks([...stranded], CHUNK)) {
    const out = await lines(git, copy, ['log', '--no-walk=unsorted', '--format=%H %P', ...part, '--'])
    if (!out) return null
    for (const l of out) for (const p of l.split(/\s+/).slice(1)) parents.add(p.toLowerCase())
  }
  const tips = [...stranded].filter((h) => !parents.has(h))
  if (tips.length > MAX_TIPS) return null
  // A line of work whose every change is on `base` already (rebased: the same patch) loses nothing. A merge commit
  // among them is never taken as covered (its own changes can't be matched by patch).
  const need: string[] = []
  const covered: string[] = []
  for (const tip of tips) {
    const left = await lines(git, copy, ['rev-list', '--right-only', '--cherry-pick', '--no-merges', `${base}...${tip}`])
    const merges = await lines(git, copy, ['rev-list', '--right-only', '--merges', `${base}...${tip}`])
    if (!left || !merges) return null
    if (!left.length && !merges.length) covered.push(tip)
    else need.push(tip)
  }
  return { commits: stranded.size, tips: need, covered }
}

// ---- Many copies at once (a check's look: diskCopiesCore.ts decideCopies) ----
//
// Why (27 Nov 2026, "Disk clean-up speed and reliability"): strandedWork asks git 3 to 6 times per copy, and on this PC
// each git question takes about half a second to a second whatever it asks (a busy, shared PC; a repository with ~600
// working copies and ~950 refs). With ~600 copies a check spent ~2,100 s of git time here (about 9 minutes with four at
// a time) before the tab could show anything. strandedMany gives every copy the very same answer with a handful of
// questions in all:
//   1. Each copy's own HEAD history is read from its file (`<admin>/logs/HEAD`: the commits `git log -g HEAD` walks), and
//      a copy with any per-copy ref of its own (refs/worktree, refs/bisect, refs/rewritten: loose files under
//      `<admin>/refs`; git never packs those) is asked the old way.
//   2. One `rev-list <every copy's commits> --not <what survives>` (in chunks) says which of those commits nothing that
//      survives holds. A copy none of whose own commits is in it has nothing stranded: everything its commits reach is
//      reachable from what survives too (the answer strandedWork gives, `{ commits: 0 }`).
//   3. A copy with some: its lines of work (tips) are exactly its own commits in that list that no other of them
//      descends from, and whether each is covered depends only on that tip and its base. So strandedWork's answer is
//      kept (StrandedCache) under the key "base commit | those commits", and asked again only when that key changes.
// Anything that can't be read plainly is asked the old way, copy by copy. And a removal still asks git about its copy
// again in full (diskCopiesCore.ts removeCopies), as it always did: this only speeds up what a check shows.

export interface StrandedLook {
  key: string // the copy's base commit and its own commits that nothing surviving holds
  commits: number
  tips: string[]
  covered: string[]
}
export interface StrandedCache {
  get(copy: string): StrandedLook | undefined
  set(copy: string, look: StrandedLook): void
}
export interface StrandedAsk {
  copy: string // its folder
  admin: string | null // its entry in the project's git folder (diskCopiesCore.ts adminDir)
  head: string
  base: string // as strandedWork's: `refs/heads/<branch>` or the main version's commit
}

const ZERO = /^0+$/
const MANY_CHUNK = 400 // commits per git call in strandedMany (about 16,500 characters of a command line)
const AT_ONCE = 4

// The commits a copy's own HEAD history names (each line of `<admin>/logs/HEAD` is "<old> <new> <who> <when>\t<what>";
// `git log -g HEAD` walks the <new> of each). Null: not there or not plain (another ref store, a line that doesn't parse).
export function reflogNamed(admin: string | null): string[] | null {
  if (!admin) return null
  let text: string
  try {
    text = fs.readFileSync(path.join(admin, 'logs', 'HEAD'), 'utf8')
  } catch {
    return null
  }
  const out: string[] = []
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue
    const parts = line.split(' ')
    const next = (parts[1] ?? '').toLowerCase()
    if (!HASH.test(next) || ZERO.test(next)) return null
    out.push(next)
  }
  return out
}

// Does the copy have per-copy refs of its own (refs/worktree, refs/bisect, refs/rewritten, kept as loose files under
// `<admin>/refs`)? Null: couldn't tell.
export function hasOwnRefs(admin: string | null): boolean | null {
  if (!admin) return null
  const any = (dir: string): boolean | null => {
    let entries: fs.Dirent[]
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch (e) {
      return (e as NodeJS.ErrnoException).code === 'ENOENT' ? false : null
    }
    for (const e of entries) {
      if (!e.isDirectory()) return true
      const inner = any(path.join(dir, e.name))
      if (inner !== false) return inner
    }
    return false
  }
  return any(path.join(admin, 'refs'))
}

async function eachAtOnce<T>(items: readonly T[], limit: number, job: (item: T) => Promise<void>): Promise<void> {
  let next = 0
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) await job(items[next++])
    })
  )
}

// strandedWork for many copies of one project (`realRoot`): the same answer for each, by copy folder.
export async function strandedMany(realRoot: string, asks: readonly StrandedAsk[], git: GitRun, cache?: StrandedCache): Promise<Map<string, Stranded | null>> {
  const out = new Map<string, Stranded | null>()
  // (`names`: what the copy names, read from its files already: strandedWork's first two questions are then answered.)
  const exact: { ask: StrandedAsk; key?: string; names?: string[] }[] = []
  const plain: { ask: StrandedAsk; own: string[] }[] = []
  for (const ask of asks) {
    const named = HASH.test(ask.head) ? reflogNamed(ask.admin) : null
    if (!named || hasOwnRefs(ask.admin) !== false) exact.push({ ask })
    else plain.push({ ask, own: [...new Set([ask.head.toLowerCase(), ...named])] })
  }
  // 2. Which of all those commits nothing surviving holds (one list for every copy; on any failure, each copy alone).
  let left: Set<string> | null = new Set()
  for (const part of chunks([...new Set(plain.flatMap((p) => p.own))], MANY_CHUNK)) {
    const r = await lines(git, realRoot, ['rev-list', ...part, '--not', ...SURVIVES])
    if (!r) {
      left = null
      break
    }
    for (const h of r) left.add(h.toLowerCase())
  }
  if (!left) exact.push(...plain.map((p) => ({ ask: p.ask })))
  else {
    let branches: Map<string, string> | null | undefined
    const baseOf = async (base: string): Promise<string | null> => {
      if (HASH.test(base)) return base.toLowerCase()
      if (!base.startsWith('refs/heads/')) return null
      if (branches === undefined) {
        const r = await lines(git, realRoot, ['for-each-ref', '--format=%(objectname) %(refname)', 'refs/heads/'])
        branches = r ? new Map(r.map((l) => [l.slice(l.indexOf(' ') + 1), l.slice(0, l.indexOf(' ')).toLowerCase()])) : null
      }
      return branches?.get(base) ?? null
    }
    for (const p of plain) {
      const mine = p.own.filter((h) => left!.has(h)).sort()
      if (!mine.length) {
        out.set(p.ask.copy, { commits: 0, tips: [], covered: [] })
        continue
      }
      // 3. Some of its commits are on no branch: its answer from the last look while nothing it depends on changed.
      const base = await baseOf(p.ask.base)
      const key = base ? `${base}|${mine.join(',')}` : undefined
      const kept = key ? cache?.get(p.ask.copy) : undefined
      if (kept && kept.key === key) out.set(p.ask.copy, { commits: kept.commits, tips: [...kept.tips], covered: [...kept.covered] })
      else exact.push({ ask: p.ask, key, names: p.own })
    }
  }
  await eachAtOnce(exact, AT_ONCE, async ({ ask, key, names }) => {
    const r = names ? await strandedFrom(ask.copy, names, ask.base, git) : await strandedWork(ask.copy, ask.head, ask.base, git)
    out.set(ask.copy, r)
    if (r && key) cache?.set(ask.copy, { key, commits: r.commits, tips: [...r.tips], covered: [...r.covered] })
  })
  return out
}

// Is each of `heads` already in `main` (mergedInto's answer for each, diskCopiesCore.ts)? One `rev-list <heads> --not
// <main>` per chunk lists every commit the heads reach that main doesn't: a head is in main exactly when it is not listed.
// What can't be asked that way (a head that isn't a full commit id, a chunk git refuses) is asked one by one.
export async function mergedMany(realRoot: string, heads: readonly string[], main: string, git: GitRun): Promise<Map<string, boolean>> {
  const out = new Map<string, boolean>()
  const one = async (h: string) => {
    if (!h || !main) out.set(h, false)
    else if (h === main) out.set(h, true)
    else out.set(h, (await git(realRoot, ['merge-base', '--is-ancestor', h, main], GIT_MS)).code === 0)
  }
  const ask = [...new Set(heads)]
  const plain = HASH.test(main) ? ask.filter((h) => HASH.test(h) && h !== main) : []
  const rest = ask.filter((h) => !plain.includes(h))
  for (const part of chunks(plain, MANY_CHUNK)) {
    const r = await lines(git, realRoot, ['rev-list', ...part, '--not', main])
    if (!r) {
      rest.push(...part)
      continue
    }
    const listed = new Set(r.map((h) => h.toLowerCase()))
    for (const h of part) out.set(h, !listed.has(h.toLowerCase()))
  }
  await eachAtOnce(rest, AT_ONCE, one)
  return out
}

// The copy's part of a rescue's name, from its folder name, as `evani-rescue/<name>` (older rescues were branches by
// this name; the hidden refs use what follows `evani-rescue/`).
export function rescueBase(copyName: string): string {
  const clean = String(copyName ?? '')
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/\.{2,}/g, '.')
    .replace(/^[-.]+/, '')
    .replace(/[-.]+$/, '')
    .replace(/\.lock$/i, '')
    .slice(0, 60)
  return `${RESCUE_PREFIX}${clean || 'copy'}`
}

// Where one rescued commit is kept: work on no branch under `work/`, the old copy of a rebased commit beside it.
export const rescueRef = (copyName: string, tip: string, work: boolean): string =>
  `${QUIET_PREFIX}${rescueBase(copyName).slice(RESCUE_PREFIX.length)}/${work ? 'work/' : ''}${String(tip).toLowerCase()}`

export type RescueResult = { ok: true; branches: string[] } | { ok: false; why: string }

export const RESCUE_FAIL_WHY = 'It holds commits on no branch, and they couldn’t be kept in the main version first, so it stays'

// Save what `strandedWork` found in the main version (`realRoot`): each tip and each covered one on its own hidden ref
// (made only where none is: `update-ref <ref> <commit> ""` refuses one that exists), each read back and must name
// exactly that commit. One already naming that commit is used as it is; one naming another commit is never moved, and
// the copy stays. `branches`: the refs it is kept on (the name kept for older callers). No branch is made.
export async function rescueStranded(realRoot: string, copyName: string, s: Pick<Stranded, 'tips' | 'covered'>, git: GitRun): Promise<RescueResult> {
  const made: string[] = []
  const reads = async (ref: string, tip: string): Promise<boolean | null> => {
    const at = await git(realRoot, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], GIT_MS)
    if (at.code !== 0) return null
    return at.stdout.trim().toLowerCase() === tip.toLowerCase()
  }
  const keep = async (tip: string, work: boolean): Promise<boolean> => {
    if (!HASH.test(tip)) return false
    const ref = rescueRef(copyName, tip, work)
    if ((await git(realRoot, ['check-ref-format', ref], GIT_MS)).code !== 0) return false
    if ((await reads(ref, tip)) === null) await git(realRoot, ['update-ref', '--create-reflog', '-m', 'Evani.App: kept from a working copy before it was removed', ref, tip, ''], GIT_MS)
    if ((await reads(ref, tip)) !== true) return false
    made.push(ref)
    return true
  }
  for (const tip of s.covered) if (!(await keep(tip, false))) return { ok: false, why: RESCUE_FAIL_WHY }
  for (const tip of s.tips) if (!(await keep(tip, true))) return { ok: false, why: RESCUE_FAIL_WHY }
  return { ok: true, branches: made }
}

// ---- Rescued work, as Disk clean-up lists it (read only) ----

export type { RescuedItem, RescuedList }

// A branch name the owner can make to get one back: `rescued/<copy>-<short commit>`.
export const restoreName = (copy: string, commit: string): string => `rescued/${String(copy).replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^[-.]+|[-.]+$/g, '') || 'work'}-${String(commit).slice(0, 10)}`

// Every rescue in a project. Null: git couldn't list them.
export async function rescuedWork(realRoot: string, git: GitRun): Promise<RescuedList | null> {
  const r = await git(realRoot, ['for-each-ref', '--format=%(refname)%09%(objectname)%09%(committerdate:unix)%09%(contents:subject)', QUIET_PREFIX, `refs/heads/${RESCUE_PREFIX}`], GIT_MS)
  if (r.code !== 0) return null
  const items: RescuedItem[] = []
  let rebased = 0
  for (const line of r.stdout.split(/\r?\n/)) {
    if (!line.trim()) continue
    const [ref = '', commit = '', when = '', ...rest] = line.split('\t')
    if (!HASH.test(commit)) continue
    let copy: string
    let hidden = true
    if (ref.startsWith(QUIET_PREFIX)) {
      const parts = ref.slice(QUIET_PREFIX.length).split('/')
      if (parts.length < 3 || parts[parts.length - 2] !== 'work') {
        rebased++
        continue
      }
      copy = parts.slice(0, -2).join('/')
    } else {
      hidden = false
      copy = ref.slice(`refs/heads/${RESCUE_PREFIX}`.length)
    }
    items.push({ copy, ref, commit, at: (Number(when) || 0) * 1000, subject: rest.join('\t').trim(), hidden, restore: `git branch ${restoreName(copy, commit)} ${commit}` })
  }
  items.sort((a, b) => b.at - a.at)
  return { items, rebased }
}

// The words a copy that can go shows when some of its commits are on no branch (never "all its work is in the main
// version": it isn't).
export function strandedWhy(s: Pick<Stranded, 'tips' | 'covered'>, notes: boolean): string {
  const n = s.tips.length
  const lead = n
    ? `Its work is in the main version except ${n === 1 ? 'one line of commits' : `${n} lines of commits`} on no branch, which ${n === 1 ? 'is' : 'are'} kept in the main version first (listed under Rescued work)`
    : 'Its changes are all on its branch; older copies of rebased commits, on no branch, are kept in the main version first'
  return `${lead}${notes ? '; its job’s notes, pictures and results are kept in the main folder first' : ''}; nothing in it is unsaved; its branch stays`
}
export const STRANDED_UNREAD_WHY = 'Git couldn’t say whether it holds commits on no branch, so it stays'
