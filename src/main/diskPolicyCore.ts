// Disk clean-up's deliverable-only retention policy (no Electron). It reads a project's list after every older rule has
// run (diskFirmCore.ts firmUp) and sorts it by the owner's brief of 2 Dec 2026 (the rule is SAFE-47; his words and the
// whole policy: docs/disk-clean-up-retention.md):
//
// It gives each item a `policy` (ItemPolicy in shared/diskRetention.ts: keep-deliverable, keep-source, older-version,
// rebuildable, test-docs, branch-saved, needs-look) and the firm verdict that goes with it. Every pick that is Safe to
// delete is the owner's alone (`tickOnly`): his tick, "Delete all safe" or his press of "Check all and remove what can
// go" (7 Dec 2026), never a rule (diskRetention.ts policyPick, goesByRule, ownerCheckRemovable).
//
// What the older rules do not offer at all stays out: an item outside the folders Evani.App may clean (`listOnly`) keeps
// its place in the list (listed only) and is only described by the policy, for the report. It never lets go of what is in
// use, what a job that is still going made or works in, what you marked Keep, what git tracks, or anything it can't read.
// The removal itself is unchanged: a ticked item still goes through its own delete-time checks (diskScanCore.ts
// deleteItems, diskCopiesCore.ts removeCopies, ...), which refuse what they refused before.
// Tests: tests/diskPolicy.test.mjs, tests/diskDeliverables.test.mjs.

import fs from 'node:fs'
import path from 'node:path'
import { buildFamily, type DiskItem, type ItemPolicy, type PolicyTier } from '../shared/diskRetention'
import { DELIVERABLES_FILE, KEEP_VERSIONS, defaultKindOf, kindLabel, parseDeliverables, placeText, planVersions, recordKindOf, recordRebuildable, recordSourceOf, type DeliverablesRecord, type VersionInput } from '../shared/diskDeliverables'
import { copyLookKey, copyState, runGit, type CopyLooks, type GitRun } from './diskCopiesCore'
import { sizeKey } from './diskFastScanCore'
import { namesOf } from './copyKeepCore'

export interface PolicyDeps {
  root: string // the project's real folder
  now: number
  git?: GitRun
  record?: DeliverablesRecord | null // the project's record of its deliverables (default: read from its folder)
  readText?: (file: string) => string | null // tests
  gitLimit?: number // copies asked about at once
  budgetMs?: number // how long the git questions may take in all (the rest stay "needs a look")
  // What the working copies' look remembers (diskCopiesCore.ts copyLooks), and the project's refs as they stand now
  // (refsMark): a copy whose commit and newest change match its remembered look is not asked again, nor which branches
  // hold its commit while no ref has changed. Only for the list: a removal asks git again in full (branchSavedRefusal).
  looks?: CopyLooks
  refsMark?: string
}

// The project's refs as they stand (the branches, remote branches, tags and rescue refs a commit can be held by): changes
// whenever one is made, moved or removed. '' when they can't be read (then nothing is remembered).
export function refsMark(gitDir: string): string {
  const parts: string[] = []
  const seen = (p: string): void => {
    try {
      const st = fs.statSync(p)
      parts.push(`${st.size}:${Math.round(st.mtimeMs)}`)
    } catch {
      parts.push('-')
    }
  }
  try {
    seen(path.join(gitDir, 'packed-refs'))
    for (const top of ['heads', 'remotes', 'tags', 'evani-rescue']) {
      const stack = [path.join(gitDir, 'refs', top)]
      let n = 0
      let newest = 0
      while (stack.length) {
        const dir = stack.pop()!
        let list: fs.Dirent[] = []
        try {
          list = fs.readdirSync(dir, { withFileTypes: true })
          newest = Math.max(newest, fs.statSync(dir).mtimeMs)
        } catch {
          continue
        }
        for (const e of list) {
          const p = path.join(dir, e.name)
          if (e.isDirectory()) stack.push(p)
          else {
            n++
            newest = Math.max(newest, fs.statSync(p, { throwIfNoEntry: false })?.mtimeMs ?? 0)
          }
        }
      }
      parts.push(`${top}:${n}:${Math.round(newest)}`)
    }
    return parts.join('|')
  } catch {
    return ''
  }
}

export interface PolicyTotals {
  count: number
  bytes: number
}
export interface PolicyResult {
  tiers: Record<PolicyTier, PolicyTotals>
  recordRead: boolean
  problems: string[]
}

const emptyTiers = (): Record<PolicyTier, PolicyTotals> => ({
  'keep-deliverable': { count: 0, bytes: 0 },
  'keep-source': { count: 0, bytes: 0 },
  'older-version': { count: 0, bytes: 0 },
  rebuildable: { count: 0, bytes: 0 },
  'test-docs': { count: 0, bytes: 0 },
  'branch-saved': { count: 0, bytes: 0 },
  'needs-look': { count: 0, bytes: 0 }
})

export function readDeliverables(root: string, readText: (file: string) => string | null = (f) => (fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : null)): { record: DeliverablesRecord | null; problems: string[] } {
  let raw: string | null = null
  try {
    raw = readText(path.join(root, '.evani', DELIVERABLES_FILE))
  } catch {
    return { record: null, problems: ['the project’s record of its deliverables could not be read'] }
  }
  if (raw === null) return { record: null, problems: [] }
  return parseDeliverables(raw)
}

// ---- What can't be overridden ----

// Holds the policy never lets go of, whatever the item is: something is using it now, a job that is still going made it
// or works in it, you marked it Keep, git tracks it, it is reached through a shortcut or sits in a working copy or another
// project's folder (their own check decides), it is a separate git project, or it can't be measured or has just changed.
const HARD_HOLD =
  /running program|desktop background|job that made it is not finished|not finished, or is on hold, works in it|Marked to keep|shortcut to another place|separate git project|Too big to measure|Changed since the check|only just finished|Saved in git|Part of git|git’s, Claude’s|working copy or another project|couldn’t be read|Can’t be read|Couldn’t check which programs|paused, on hold or was stopped|couldn’t read this project’s jobs|can’t be asked here/i
// (Also never: "Needs your OK", what no record ties to a job that is settled. The policy can't place it either, and the
// owner's press would keep it: diskFirmCore.ts pressGate. Brief "Disk clean-up totals and list", 8 Dec 2026.)
export const hardHold = (it: DiskItem): boolean => !!it.keptByYou || it.firm === 'review' || HARD_HOLD.test(`${it.hold?.why ?? ''} ${it.why ?? ''}`)

// ---- Setting a decision on an item ----

const wasOf = (it: DiskItem): Pick<ItemPolicy, 'was'> => (it.firm ? { was: it.firm } : {})
// Only describe it (an item the older rules never offer: outside the folders Evani.App may clean, or not Evani.App's).
function describe(it: DiskItem, tier: PolicyTier, why: string, extra: Partial<ItemPolicy> = {}): void {
  it.policy = { tier, why, ...extra, ...wasOf(it) }
}
function safe(it: DiskItem, tier: PolicyTier, why: string, extra: Partial<ItemPolicy> = {}): void {
  describe(it, tier, why, extra)
  if (it.listOnly) return // (outside the folders Evani.App may clean: the report says so, the list is unchanged)
  it.firm = 'safe'
  it.firmWhy = why
  delete it.hold
  it.expired = true
  it.deletable = true
  it.tickOnly = true // never ticked for the owner and never removed by a rule; only by the owner (diskRetention.ts policy)
}
function keep(it: DiskItem, tier: PolicyTier, why: string, when: string, extra: Partial<ItemPolicy> = {}): void {
  describe(it, tier, why, extra)
  if (it.listOnly) return // (outside the folders Evani.App may clean: only described)
  // (A thing inside them that nothing proves Evani.App made, but the policy says to keep, reads Keep with its reason, not "left alone".)
  it.firm = 'keep'
  it.hold = { why, when }
  delete it.firmWhy
  delete it.tickOnly
}
// Kept, and told apart in the report: Evani.App can't place it as a finished result or as rebuildable.
function look(it: DiskItem, why: string): void {
  describe(it, 'needs-look', why)
  if (it.firm === 'not-ours' || it.listOnly) return // (already never Safe to delete: left alone)
  it.firm = 'keep'
  it.hold = { why: `Evani.App can’t tell whether this is a finished result or can be made again (${why})`, when: 'you have looked at it and removed it or marked it to keep' }
  delete it.firmWhy
  delete it.tickOnly
}

// ---- Which items are outputs with versions ----

interface Candidate extends VersionInput {
  item: DiskItem
}

// The kind (and stream) of an output item, or null when it is not an output (by the record, else by its category).
function outputOf(it: DiskItem, rel: string, record: DeliverablesRecord | null): { kind: string; stream?: string; keep?: number } | null {
  const rk = recordKindOf(record, rel)
  if (rk) return { kind: rk.kind, ...(rk.stream ? { stream: rk.stream } : {}), ...(rk.keep ? { keep: rk.keep } : {}) }
  const isDir = it.kind === 'dir'
  switch (it.category) {
    case 'release':
      return { kind: 'app-package', stream: buildFamily(rel) || 'release' }
    case 'sourcemaps':
      return { kind: 'source-maps', stream: 'sourcemaps' }
    case 'build':
      return { kind: defaultKindOf(rel, isDir) ?? 'game-build', ...(buildFamily(rel) ? { stream: buildFamily(rel) } : {}) }
    case 'archive':
    case 'external-result':
      return { kind: defaultKindOf(rel, isDir) ?? 'other', ...(it.lineage ? { stream: it.lineage } : {}) }
    default:
      return null
  }
}

const nameOf = (rel: string): string => rel.replace(/\/+$/, '').split(/[\\/]/).pop() ?? rel

// ---- Working copies ----

// What a working copy holds among the files git ignores that its older rule calls "can't be made again" but that are a job's
// own temp files, pictures or logs by name: not a finished result, so not a reason to keep the copy.
const INTERMEDIATE = /(^|\/)(\.evani-(tmp|shot|shots|cache)-[^/]*|\.tmp(-[^/]*)?|tmp|temp|test-tmp|test-results|playwright-report|\.playwright[^/]*|\.evani\/(tmp|shots))\/?$/i
export const intermediateName = (rel: string): boolean => INTERMEDIATE.test(rel.replace(/\/+$/, '') + '/')

interface CopyFacts {
  ok: boolean // git could be asked, and nothing in it is unsaved
  clean: boolean
  branches: string[]
  head?: string
  results: string[] // what it holds that can't be rebuilt by its older rule's reading
  unwatched: string[]
  why?: string
}
// `memo`: the copy's remembered look (its key: commit and newest change) and the refs' mark, when the check has them.
async function copyFacts(copy: string, git: GitRun, needBranch: boolean, memo?: { looks: CopyLooks; key: string; head: string; refs: string }): Promise<CopyFacts> {
  const k = sizeKey(copy)
  const was = memo ? memo.looks.get(k) : undefined
  let state = was && was.key === memo!.key ? was.state : null
  if (!state) {
    state = await copyState(copy, git)
    if (memo && state.clean !== null) memo.looks.set(k, { key: memo.key, state, ...(was?.key === memo.key && was.stranded ? { stranded: was.stranded } : {}) })
  }
  if (state.clean === null) return { ok: false, clean: false, branches: [], results: [], unwatched: [], why: 'git couldn’t read it' }
  if (!state.clean || state.merging) return { ok: false, clean: false, branches: [], results: state.results, unwatched: state.unwatched, why: 'it has changes that are not committed' }
  const base = { clean: true, results: state.results, unwatched: state.unwatched }
  if (!needBranch) return { ok: true, branches: [], ...base }
  // (Its commit as git's own list of working copies names it, when the check has it; else asked.)
  const head = memo?.head && /^[0-9a-f]{7,64}$/i.test(memo.head) ? memo.head : (await git(copy, ['rev-parse', '--verify', 'HEAD'], 20_000)).stdout.trim()
  if (!/^[0-9a-f]{7,64}$/i.test(head)) return { ok: false, branches: [], ...base, why: 'git couldn’t name its commit' }
  ;(base as { head?: string }).head = head
  const bkey = memo?.refs ? `${head}|${memo.refs}` : ''
  const now = memo ? memo.looks.get(k) : undefined
  let branches: string[] | null = bkey && now?.branches?.key === bkey ? now.branches.list : null
  if (!branches) {
    const refs = await git(copy, ['for-each-ref', '--contains', head, '--format=%(refname:short)', 'refs/heads', 'refs/remotes', 'refs/tags', 'refs/evani-rescue'], 30_000)
    if (refs.code !== 0) return { ok: false, branches: [], ...base, why: 'git couldn’t say which branch holds its work' }
    branches = refs.stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean)
    if (bkey && now) memo!.looks.set(k, { ...now, branches: { key: bkey, list: branches } })
  }
  return { ok: branches.length > 0, branches, ...base, ...(branches.length ? {} : { why: 'its commit is on no branch' }) }
}

// Run `fn` over `list`, at most `limit` at a time, until `deadline`; what was not reached is returned.
async function eachLimited<T>(list: readonly T[], limit: number, deadline: number, fn: (x: T) => Promise<void>): Promise<T[]> {
  const left: T[] = []
  let next = 0
  const worker = async (): Promise<void> => {
    for (;;) {
      const i = next++
      if (i >= list.length) return
      if (Date.now() > deadline) {
        left.push(list[i])
        continue
      }
      try {
        await fn(list[i])
      } catch {
        left.push(list[i])
      }
    }
  }
  await Promise.all(Array.from({ length: Math.max(1, limit) }, worker))
  return left
}

// ---- The policy ----

export async function applyRetentionPolicy(items: DiskItem[], d: PolicyDeps): Promise<PolicyResult> {
  const read = d.record !== undefined ? { record: d.record, problems: [] as string[] } : readDeliverables(d.root, d.readText)
  const record = read.record
  const git = d.git ?? runGit
  const relOf = (it: DiskItem): string => (it.outside || it.external || path.isAbsolute(it.id) ? it.path : it.id).replace(/\\/g, '/')
  const decided = new Set<DiskItem>()

  // 1. Outputs with versions: exactly the newest KEEP_VERSIONS of each stream of each kind stay.
  const cands: Candidate[] = []
  for (const it of items) {
    if (it.cls === 'copy') continue
    const out = outputOf(it, relOf(it), record)
    if (!out) continue
    cands.push({ item: it, id: it.id, name: nameOf(it.id), isDir: it.kind === 'dir', newest: it.newest, kind: out.kind, ...(out.stream ? { stream: out.stream } : {}), ...(out.keep ? { keep: out.keep } : {}) })
  }
  const plan = planVersions(cands, KEEP_VERSIONS)
  for (const c of cands) {
    const it = c.item
    const p = plan.get(c.id)
    if (!p) continue
    decided.add(it)
    if (it.keptByYou) continue
    const label = kindLabel(p.kind).toLowerCase()
    const extra = { kind: p.kind, stream: p.stream, rank: p.rank, of: p.of }
    if (!p.keep && it.firm === 'safe' && !it.tickOnly) continue // an older version its own rule already lets go: left exactly as it was
    if (p.keep) {
      keep(it, 'keep-deliverable', `One of the newest ${p.keptIds.length} versions of this ${label} (${placeText(p)}): the finished result`, 'a newer version replaces it', extra)
    } else if (p.kind === 'other') {
      look(it, 'an older output of a kind Evani.App doesn’t know')
    } else if (hardHold(it) || it.partial) {
      describe(it, 'older-version', `An older ${label} than the newest ${p.keptIds.length}, but ${(it.hold?.why ?? it.why ?? 'something still holds it').toLowerCase()}`, extra)
    } else {
      safe(it, 'older-version', `An older version (${placeText(p)}); the newest ${p.keptIds.length} of this ${label} stay`, extra)
    }
  }

  // 2. Everything else that is not a working copy, by what it is.
  const copies: DiskItem[] = []
  for (const it of items) {
    if (it.cls === 'copy') {
      copies.push(it)
      continue
    }
    if (decided.has(it) || it.keptByYou || it.partial) continue
    const rel = relOf(it)
    const recSource = recordSourceOf(record, rel)
    if (recSource) {
      keep(it, 'keep-source', `A source that can’t be made again: ${recSource.why}`, 'you remove it yourself')
      continue
    }
    const cat = it.category
    let tier: PolicyTier | null = null
    let why = ''
    if (recordRebuildable(record, rel)) {
      tier = 'rebuildable'
      why = 'The project’s record says a tool makes this again from what is kept'
    } else if (cat === 'scratch' || cat === 'test-scratch' || cat === 'dev-work' || cat === 'build-cache' || cat === 'cache' || cat === 'external-temp') {
      tier = 'rebuildable'
      why = cat === 'build-cache' || cat === 'cache' ? 'A build or tool cache: the next build makes it again' : cat === 'external-temp' ? 'A build or temp folder a step set up: the same step makes it again' : 'Test copies, temp files or logs: running the test or build makes them again'
    } else if ((it.cls === 'shot' && cat !== 'leftover') || cat === 'screenshot' || cat === 'progress-shot' || cat === 'job-notes') {
      tier = 'test-docs'
      why = cat === 'job-notes' ? 'A job’s notes, logs and test results: not the finished output' : 'Pictures and recordings taken while checking work: not the finished output'
    } else if (cat === 'leftover') {
      // Found by its name only: never proven to be Evani.App's, so a tick (never a rule).
      const cls: string = it.cls
      if (cls === 'tmp' || cls === 'cache') {
        tier = 'rebuildable'
        why = 'Looks like a temp, log or cache file by its name; nothing proves Evani.App made it, so it is a tick'
      } else if (cls === 'shot') {
        tier = 'test-docs'
        why = 'Looks like a screenshot or recording by its name; nothing proves Evani.App made it, so it is a tick'
      }
    }
    if (!tier) continue
    decided.add(it)
    if (hardHold(it)) {
      // Held for a reason the policy never overrides: the older rule's hold stands.
      describe(it, tier, `${why}; but ${(it.hold?.why ?? it.why).toLowerCase()}`)
      continue
    }
    if (it.firm === 'safe' && !it.tickOnly) continue // already Safe to delete by its own rule: left exactly as it was (a rule's, not a pick)
    safe(it, tier, why)
  }

  // 3. Working copies: their work is on a branch (or in the main version), or it is not.
  const budget = Date.now() + (d.budgetMs ?? 300_000)
  const asks: { it: DiskItem; branch: boolean; merged: boolean }[] = []
  for (const it of copies) {
    if (it.keptByYou || it.partial) continue
    const tags = it.status ?? []
    const has = (...t: string[]): boolean => t.some((x) => tags.includes(x))
    if (it.firm === 'safe' && !it.tickOnly) continue // already Safe to delete by the older rule (merged, clean, idle)
    if (hardHold(it) || has('in-use', 'job-open', 'protected', 'own', 'locked', 'orphan', 'unread', 'recent')) continue // in use, or too soon: the older hold stands
    if (has('unsaved', 'merging')) {
      keep(it, 'keep-source', 'It has changes that are not committed: work that can’t be made again from the main version', 'its changes are committed or you remove it yourself')
      continue
    }
    if (has('stashed')) {
      keep(it, 'keep-source', 'Work was put aside (stashed) from its branch: it can’t be made again', 'that stash is applied or dropped')
      continue
    }
    if (has('not-looked')) {
      look(it, 'it was not looked inside at this check')
      continue
    }
    const merged = has('merged') && !has('unmerged')
    if (merged && has('clean') && !has('holds-results', 'unwatched', 'unread')) {
      // All its work is in the main version; what held it was time, a job's notes (kept in the main folder first), new temp files or a paused job.
      safe(it, 'branch-saved', 'All its work is in the main version and nothing in it is unsaved; the folder goes, the branch stays')
      continue
    }
    asks.push({ it, branch: has('unmerged'), merged })
  }
  const left = await eachLimited(asks, d.gitLimit ?? 4, budget, async ({ it, branch, merged }) => {
    const lk = d.looks ? copyLookKey.get(it) : undefined
    const f = await copyFacts(it.path, git, branch, lk && d.looks ? { looks: d.looks, key: lk.key, head: lk.head, refs: d.refsMark ?? '' } : undefined)
    if (!f.clean) {
      if (f.why === 'it has changes that are not committed') keep(it, 'keep-source', 'It has changes that are not committed: work that can’t be made again', 'its changes are committed or you remove it yourself')
      else look(it, f.why ?? 'git couldn’t read it')
      return
    }
    if (f.unwatched.length) return look(it, `it holds files git is not watching (${namesOf(f.unwatched)})`)
    const other = f.results.filter((r) => !intermediateName(r))
    if (other.length) return look(it, `it holds files git ignores that may be a finished result (${namesOf(other)})`)
    if (branch && !f.ok) return look(it, f.why ?? 'git couldn’t say whether its work is saved')
    const gone = f.results.length ? `; its ${f.results.length} ignored temp or picture folder${f.results.length === 1 ? '' : 's'} are test files` : ''
    if (merged) safe(it, 'branch-saved', `All its work is in the main version and nothing in it is unsaved${gone}; the folder goes, the branch stays`)
    else safe(it, 'branch-saved', `Nothing in it is unsaved and its work is saved on ${f.branches.length === 1 ? 'branch' : 'branches'} ${namesOf(f.branches, 2)}, not in the main version yet${gone}; only the folder goes, the branch stays`, f.head ? { head: f.head } : {})
  })
  for (const { it } of asks.filter((a) => left.includes(a))) look(it, 'git was not asked in time')

  // 4. Totals, for the report and the tests.
  const tiers = emptyTiers()
  for (const it of items) {
    if (!it.policy) continue
    tiers[it.policy.tier].count++
    tiers[it.policy.tier].bytes += it.bytes
  }
  return { tiers, recordRead: !!record, problems: read.problems }
}

// The remover's last look at a working copy whose work is saved on a branch but is not in the main version yet (the owner's
// tick and confirm only; never the one-click paths): asked of git again right now. Null: it may go (its branch stays).
export async function branchSavedRefusal(it: Pick<DiskItem, 'policy' | 'path'>, copy: { head: string; branch?: string | null }, realRoot: string, git: GitRun): Promise<string | null> {
  const p = it.policy
  if (p?.tier !== 'branch-saved' || !p.head) return 'Holds work that is not in the main version yet'
  if (!copy.branch) return 'Its commit is on no branch, so it stays'
  const tip = await git(realRoot, ['rev-parse', '--verify', '-q', `refs/heads/${copy.branch}`], 20_000)
  if (tip.code !== 0 || !/^[0-9a-f]{7,64}$/i.test(tip.stdout.trim())) return 'Its branch is gone, so it stays'
  if (copy.head !== p.head || tip.stdout.trim() !== p.head) return 'Its branch or its commit has moved since the check: check again'
  const state = await copyState(it.path, git)
  if (state.clean !== true || state.merging) return 'It has changes that are not committed, so it stays'
  if (state.unwatched.length) return 'It holds files git is not watching, so it stays'
  if (state.results.some((r) => !intermediateName(r))) return 'It holds files git ignores that may be a finished result, so it stays'
  const reach = await git(it.path, ['for-each-ref', '--contains', p.head, '--count=1', '--format=%(refname)', 'refs/heads', 'refs/remotes', 'refs/tags', 'refs/evani-rescue'], 30_000)
  if (reach.code !== 0 || !reach.stdout.trim()) return 'Its commit is on no branch, so it stays'
  return null
}
