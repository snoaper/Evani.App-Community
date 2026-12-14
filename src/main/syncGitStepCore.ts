// Keeping a synced project's own git in step on every PC it is synced with (the Evani Bible's SAFE-42, the owner's
// rule of 19 Nov 2026 and his answers; docs/sync-with.md section 11).
//
// What it does, for a project synced with other PCs (Sync with…) whose folder has git, on any kind of project:
//   look      each hello says the branch checked out and its commit (syncEngineCore.ts sayHello). Reading is free at any
//             time; nothing here ever pushes, publishes, deploys or adds a remote.
//   ask       a PC that lacks the other's commits asks for them (git.want: the branch, and the commits it has). The
//             other answers with exactly the commits it lacks, history and all, as one git bundle over Evani.Link's
//             file route (git.pack, then git.get), screened by both PCs first (syncFilesCore.ts stepPack, stepTake).
//   bring in  only in a way that loses nothing:
//               behind      a fast-forward (`merge --ff-only`): git itself refuses if it would touch an uncommitted
//                           change, and nothing changes then. In the background only while no job of the project runs
//                           here; a branch that isn't checked out moves its ref (compare-and-swap, ancestry checked).
//               diverged    both PCs have new commits: one merge commit that keeps both sides, made only by the PC that
//                           is about to publish (so two PCs never both merge), on a folder with nothing uncommitted
//                           (so undoing a clash loses nothing). A clash undoes exactly that merge and hands it to the
//                           job: it merges like any merge conflict, keeping both sides' intent, runs the checks.
//   publish   before a publish or push step in a synced project (syncPublishGuard.ts), every synced PC is asked
//             afresh and its work brought in as above. Anything that came in sends the job back once to build and
//             check again; what can't be made safe stops the step with a plain reason and what to do. A hello goes
//             out straight after, so the other PCs catch up.
// Only `checkStepArgs`'s commands run in the owner's folder (see SAFE-42 for what is never done there). Pure apart from its deps (no Electron). Tests: tests/syncGitStep.test.mjs.

import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { gitWhyWords, stepBranch, type StepPack, type StepTake } from './syncFilesCore'

const COMMIT_RE = /^[0-9a-f]{40}([0-9a-f]{24})?$/
const HEX32_RE = /^[0-9a-f]{32}$/
const isCommit = (v: unknown): v is string => typeof v === 'string' && COMMIT_RE.test(v)

// ---- Running git in the owner's folder ----

export interface StepGitResult {
  code: number
  out: string
  err: string
}
export type StepGit = (args: string[], o: { cwd: string; timeoutMs?: number }) => Promise<StepGitResult>

export class UnsafeStepGit extends Error {}

// The one merge message: never anything another PC wrote.
export const stepMergeMessage = (pc: string): string => `Merge ${pc.replace(/[\r\n"`$\\]+/g, ' ').slice(0, 60).trim() || 'the other PC'}'s saved work (Sync with…: both PCs on the same version)`

const READS = new Set(['rev-parse', 'merge-base', 'status', 'symbolic-ref', 'cat-file', 'rev-list', 'for-each-ref', 'log'])
const SETTINGS = new Set(['protocol.allow=never', 'protocol.file.allow=always', 'fetch.fsckObjects=true', 'transfer.fsckObjects=true'])
const OWN_REF = /^refs\/evani-sync\/[A-Za-z0-9/_-]+$/

// Only these git commands run in the owner's folder. Anything that can lose work (reset, stash, clean, checkout,
// switch, rebase, a push, a branch or tag deleted, a forced update of his own refs) is refused before it starts.
export function checkStepArgs(args: string[]): void {
  const refuse = (why: string): never => {
    throw new UnsafeStepGit(`Refused \`git ${args.join(' ')}\`: ${why}`)
  }
  let i = 0
  while (args[i] === '-c') {
    if (!SETTINGS.has(args[i + 1] ?? '')) refuse('a setting sync doesn’t use')
    i += 2
  }
  const [cmd, ...rest] = args.slice(i)
  if (!cmd) refuse('no command')
  if (READS.has(cmd)) return
  switch (cmd) {
    case 'fetch': {
      // From a bundle file of sync's own, into Evani.App's own refs only (refs/evani-sync/…), never the owner's.
      const flags = rest.filter((a) => a.startsWith('-'))
      const specs = rest.filter((a) => !a.startsWith('-'))
      if (flags.some((f) => !['--quiet', '--no-tags', '--no-write-fetch-head', '--no-recurse-submodules'].includes(f))) refuse('a fetch flag sync doesn’t use')
      // The bundle as Evani.Link received it: a file on this PC, named by its full path (never an address).
      if (specs.length !== 2 || !path.isAbsolute(specs[0]) || specs[0].includes('://') || specs[0].includes('::')) refuse('only a bundle file on this PC')
      const [src, dst] = specs[1].replace(/^\+/, '').split(':')
      if (!OWN_REF.test(src ?? '') || !OWN_REF.test(dst ?? '')) refuse('only into Evani.App’s own refs')
      return
    }
    case 'merge':
      if (rest.length === 1 && rest[0] === '--abort') return
      if (rest.length === 3 && rest[0] === '--ff-only' && rest[1] === '--quiet' && isCommit(rest[2])) return
      if (rest.length === 5 && rest[0] === '--no-ff' && rest[1] === '--no-edit' && rest[2] === '-m' && rest[3].startsWith('Merge ') && isCommit(rest[4])) return
      return refuse('only a fast-forward, or sync’s one merge shape')
    case 'update-ref':
      if (rest.length === 2 && rest[0] === '-d' && OWN_REF.test(rest[1])) return
      if (rest.length === 2 && OWN_REF.test(rest[0]) && isCommit(rest[1])) return
      // A branch that isn't checked out, moved forward: the old value is given, so git moves it only from there.
      if (rest.length === 3 && rest[0].startsWith('refs/heads/') && stepBranch(rest[0].slice(11)) && isCommit(rest[1]) && isCommit(rest[2])) return
      return refuse('only Evani.App’s own refs, or a branch moved forward from a given commit')
    default:
      return refuse('not a command keeping git in step uses')
  }
}

export function safeStepGit(run: StepGit): StepGit {
  return async (args, o) => {
    checkStepArgs(args)
    return run(args, o)
  }
}

// The files layer's runner (bytes out) as this one's (text out).
export const stepGitOf =
  (run: (args: string[], o: { cwd: string; timeoutMs?: number; maxBytes?: number }) => Promise<{ code: number; out: Buffer; err: string }>): StepGit =>
  async (args, o) => {
    const r = await run(args, { cwd: o.cwd, timeoutMs: o.timeoutMs, maxBytes: 64 * 1024 * 1024 })
    return { code: r.code, out: r.out.toString('utf8'), err: r.err }
  }

// ---- Reading the owner's folder ----

export interface RepoFacts {
  git: boolean // the folder is the top of a repository with a commit
  branch: string // checked out ('' when detached)
  head: string
  changed: string[] // tracked files with uncommitted changes (untracked files don't count)
  mid: boolean // a merge, rebase, cherry-pick or revert is half done
}
export const NO_REPO: RepoFacts = { git: false, branch: '', head: '', changed: [], mid: false }

const ok = (r: StepGitResult): boolean => r.code === 0
const first = (r: StepGitResult): string => r.out.trim().split(/\r?\n/)[0] ?? ''
const realLower = (p: string): string => {
  try {
    return fs.realpathSync.native(p).toLowerCase()
  } catch {
    return path.resolve(p).toLowerCase()
  }
}

export async function readRepo(git: StepGit, folder: string, exists: (p: string) => boolean = fs.existsSync): Promise<RepoFacts> {
  if (!folder || !exists(folder)) return NO_REPO
  // The top of a work tree: in one, at no path below its top (or git's name for the top is the folder's own), as
  // syncFilesCore.ts facts decides it, so the two never disagree.
  const top = await git(['rev-parse', '--is-inside-work-tree', '--show-prefix', '--show-toplevel'], { cwd: folder, timeoutMs: 20_000 })
  const [inside, prefix, topName] = top.out.split(/\r?\n/).map((l) => l.trim())
  if (!ok(top) || inside !== 'true' || (prefix !== '' && realLower(topName ?? '') !== realLower(folder))) return NO_REPO
  const head = await git(['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'], { cwd: folder, timeoutMs: 20_000 })
  if (!ok(head) || !isCommit(first(head))) return NO_REPO
  const br = await git(['symbolic-ref', '--short', '-q', 'HEAD'], { cwd: folder, timeoutMs: 20_000 })
  const status = await git(['status', '--porcelain=v1', '-z', '--untracked-files=no'], { cwd: folder, timeoutMs: 120_000 })
  const changed: string[] = []
  if (ok(status)) {
    const parts = status.out.split('\0')
    for (let i = 0; i < parts.length; i++) {
      const e = parts[i]
      if (e.length < 4) continue
      changed.push(e.slice(3))
      if (e[0] === 'R' || e[0] === 'C') i++
    }
  }
  // Every half-done-step marker's place in one git call (one line each, in this order): each git start costs seconds
  // on a busy PC, and this runs several times per publish.
  const MID = ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'rebase-merge', 'rebase-apply']
  const at = await git(['rev-parse', ...MID.flatMap((name) => ['--git-path', name])], { cwd: folder, timeoutMs: 20_000 })
  const places = ok(at) ? at.out.split(/\r?\n/).map((l) => l.trim()) : []
  const mid = places.length >= MID.length && places.slice(0, MID.length).some((p) => !!p && exists(path.resolve(folder, p)))
  const branch = ok(br) && stepBranch(first(br)) ? first(br) : ''
  return { git: true, branch, head: first(head), changed, mid }
}

// The branch checked out ('' when detached, or no git).
export async function branchOf(git: StepGit, folder: string): Promise<string> {
  const r = await git(['symbolic-ref', '--short', '-q', 'HEAD'], { cwd: folder, timeoutMs: 20_000 })
  return ok(r) && stepBranch(first(r)) ? first(r) : ''
}

export async function tipOf(git: StepGit, folder: string, branch: string): Promise<string> {
  if (!stepBranch(branch)) return ''
  const r = await git(['rev-parse', '--verify', '--quiet', `refs/heads/${branch}^{commit}`], { cwd: folder, timeoutMs: 20_000 })
  return ok(r) && isCommit(first(r)) ? first(r) : ''
}

const hasCommit = async (git: StepGit, folder: string, c: string): Promise<boolean> => isCommit(c) && ok(await git(['cat-file', '-e', `${c}^{commit}`], { cwd: folder, timeoutMs: 20_000 }))

export type Rel = 'same' | 'ahead' | 'behind' | 'diverged' | 'unknown'

// Where `mine` stands against `theirs` (both must be here).
export async function relation(git: StepGit, folder: string, mine: string, theirs: string): Promise<Rel> {
  if (!isCommit(mine) || !isCommit(theirs)) return 'unknown'
  if (mine === theirs) return 'same'
  if (!(await hasCommit(git, folder, mine)) || !(await hasCommit(git, folder, theirs))) return 'unknown'
  if ((await git(['merge-base', '--is-ancestor', mine, theirs], { cwd: folder, timeoutMs: 60_000 })).code === 0) return 'behind'
  if ((await git(['merge-base', '--is-ancestor', theirs, mine], { cwd: folder, timeoutMs: 60_000 })).code === 0) return 'ahead'
  return 'diverged'
}

// What this PC tells another it has of `branch` (newest first): its tip, 63 first parents, then further back by
// doubling steps, and the root commits. Enough for the other PC to find what they share without a long exchange.
export async function haveList(git: StepGit, folder: string, branch: string): Promise<string[]> {
  const tip = await tipOf(git, folder, branch)
  if (!tip) return []
  const log = await git(['rev-list', '--first-parent', '-n', '8192', tip], { cwd: folder, timeoutMs: 60_000 })
  const line = ok(log) ? log.out.split(/\s+/).filter(isCommit) : [tip]
  const out = line.slice(0, 64)
  for (let k = 128; k < line.length; k *= 2) out.push(line[k])
  const roots = await git(['rev-list', '--max-parents=0', tip], { cwd: folder, timeoutMs: 60_000 })
  if (ok(roots)) out.push(...roots.out.split(/\s+/).filter(isCommit).slice(0, 8))
  if (line.length > 64) out.push(line[line.length - 1])
  return [...new Set(out)].slice(0, 96)
}

// git's own words for a merge that didn't go: the clashing files, or the uncommitted files it would overwrite.
export function clashFiles(r: StepGitResult): string[] {
  const all = `${r.out}\n${r.err}`
  const files = [...all.matchAll(/CONFLICT \([^)]*\): (?:Merge conflict in )?(\S+)/g)].map((m) => m[1])
  if (files.length) return [...new Set(files)]
  const blocked = /would be overwritten by merge:\s*\n((?:[ \t]+\S.*\n?)+)/.exec(all)
  return blocked ? blocked[1].split(/\r?\n/).map((l) => l.trim()).filter(Boolean) : []
}

export const namesLine = (files: readonly string[], max = 3): string => `${files.slice(0, max).join(', ')}${files.length > max ? ` and ${files.length - max} more` : ''}`

// ---- Messages (on evani.sync, through the engine) ----

export interface HeldFile {
  path: string
  why: string
}
export type StepMessage =
  | { k: 'git.want'; syncId: string; n: string; branch: string; have: string[] }
  | { k: 'git.pack'; syncId: string; n: string; branch: string; state: 'none' | 'missing' | 'unrelated' | 'held' | 'file' | 'failed'; head: string; fileId: string; size: number; sha256: string; commits: number; held: HeldFile[]; why: string }
  | { k: 'git.get'; syncId: string; n: string; fileId: string }

export const STEP_KINDS = new Set(['git.want', 'git.pack', 'git.get'])
const HARD_BYTES = 1024 * 1024 * 1024

const words = (v: unknown, max: number): string => (typeof v === 'string' ? v : '').replace(/[\u0000-\u001f\u007f]+/g, ' ').slice(0, max).trim()

// Every field checked; anything else is dropped.
export function parseStepMessage(m: any): StepMessage | null {
  if (!m || typeof m !== 'object' || !HEX32_RE.test(String(m.syncId)) || !HEX32_RE.test(String(m.n))) return null
  switch (m.k) {
    case 'git.want':
      if (!stepBranch(m.branch) || !Array.isArray(m.have)) return null
      return { k: 'git.want', syncId: m.syncId, n: m.n, branch: m.branch, have: m.have.filter(isCommit).slice(0, 160) }
    case 'git.pack': {
      if (!stepBranch(m.branch) || !['none', 'missing', 'unrelated', 'held', 'file', 'failed'].includes(m.state)) return null
      const head = isCommit(m.head) ? m.head : ''
      const file = m.state === 'file'
      if (file && (!head || !HEX32_RE.test(String(m.fileId)) || !Number.isSafeInteger(m.size) || m.size <= 0 || m.size > HARD_BYTES || !/^[0-9a-f]{64}$/.test(String(m.sha256)))) return null
      const held = (Array.isArray(m.held) ? m.held : []).filter((h: any) => h && typeof h.path === 'string').slice(0, 50).map((h: any) => ({ path: words(h.path, 300), why: words(h.why, 40) }))
      return { k: 'git.pack', syncId: m.syncId, n: m.n, branch: m.branch, state: m.state, head, fileId: file ? m.fileId : '', size: file ? m.size : 0, sha256: file ? m.sha256 : '', commits: Number.isSafeInteger(m.commits) && m.commits >= 0 ? Math.min(m.commits, 1_000_000) : 0, held, why: words(m.why, 200) }
    }
    case 'git.get':
      return HEX32_RE.test(String(m.fileId)) ? { k: 'git.get', syncId: m.syncId, n: m.n, fileId: m.fileId } : null
    default:
      return null
  }
}

// ---- How it stands with each PC (the small sync line above the message box, and the Sync with… window) ----

export type StepKind = 'none' | 'same' | 'ahead' | 'asking' | 'waiting' | 'diverged' | 'clash' | 'held' | 'other-branch' | 'unrelated' | 'failed'
export interface StepView {
  kind: StepKind
  line: string // one plain line
}
export const STEP_NONE: StepView = { kind: 'none', line: '' }
// (The short word the sync line shows beside "Synced with …" is src/shared/projectSync.ts syncStepShort.)

const HELD_WORDS: Record<string, string> = {
  'never-send': 'a file sync never carries (keys, passwords, sign-ins)',
  secret: 'a key, token or password',
  'unsafe-path': 'a file name another PC can’t safely hold',
  link: 'a link or a sub-repository',
  'steers-agents': 'a change to the AI helpers’ instructions',
  'git-settings': 'a change to git’s own settings',
  unchecked: 'a file that couldn’t be checked'
}
const heldLine = (held: HeldFile[]): string => namesLine(held.map((h) => `${h.path} (${HELD_WORDS[h.why] ?? h.why})`), 3)

// ---- The step itself ----

export interface StepPeerFacts {
  branch: string
  head: string
  at: number // its last hello (0: never)
  why?: string // head is '': why, as that PC said (syncFilesCore.ts GitWhy; '' or left out: not said)
}

export interface GitStepDeps {
  git: StepGit // in the owner's folder, already through safeStepGit
  files: { stepPack(o: { syncId: string; folder: string; branch: string; have: string[]; rulesTravel?: boolean; budgetMs?: number }): Promise<StepPack>; stepTake(o: { syncId: string; folder: string; bundle: string; fileId: string; head: string; rulesTravel?: boolean; budgetMs?: number }): Promise<StepTake> }
  send(pc: string, m: StepMessage, idParts: (string | number)[]): Promise<boolean>
  link: {
    expectFile(id: string, from: string, size: number, sha256: string): Promise<void>
    unexpectFile(id: string): Promise<void>
    sendFile(to: string, id: string, file: string, size: number, sha256: string): Promise<unknown>
    file(id: string): Promise<{ state: string; path: string } | null>
    deleteFile(id: string): Promise<void>
    outDir(): string
  }
  project(syncId: string): { projectId: string; folder: string } | null
  syncOf(projectId: string): string | null // the project's sync id, when it is synced with a PC
  peers(syncId: string): string[] // the PCs it is synced with now (both said yes)
  peer(syncId: string, pc: string): StepPeerFacts | null // what that PC's last hello said
  nameOf(syncId: string, pc: string): string
  online(pc: string): boolean
  busy(projectId: string): boolean // a job of the project runs or waits here
  rulesTravel?(): boolean // the owner let rules files and git's settings files travel with commits
  hello?(): void // tell the other PCs how this PC stands now
  now(): number
  newId(): string // 32 hex digits
  log(line: string): void
  changed(projectId: string): void
  waitMs?: number // how long a publish waits for a PC's answer (tests). Left out: ANSWER_MS
  after?(ms: number): Promise<void> // the publish's wait for an answer: resolves once `ms` have passed on the step's clock (tests move their own). Left out: a real timer
  packageMs?: number
  exists?(p: string): boolean
}

// A real timer that never keeps the app open by itself.
const realWait = (ms: number): Promise<void> =>
  new Promise((r) => {
    const t = setTimeout(r, ms)
    t.unref?.()
  })

export const ANSWER_MS = 90_000 // a publish waits this long for each PC's answer and its commits
const ASK_STALE_MS = 2 * 60_000 // an ask with no answer is given up after this
const FILE_MS = 15 * 60_000 // a bundle on its way: given up after this
const RETRY_MS = 5 * 60_000 // the same commits aren't asked for again within this, after a failure
const WANTS_PER_10_MIN = 40 // what one PC can make this one pack

// What a check ended in, for a publish.
export type Outcome =
  | { kind: 'fine'; how: 'same' | 'ahead' | 'missing' | 'other-branch' | 'not-git' }
  | { kind: 'brought'; pc: string; how: 'fast-forward' | 'merge' | 'branch'; commits: number; head: string }
  | { kind: 'problem'; pc: string; reason: string } // why the publish waits, and what the job can do
  | { kind: 'no-answer'; pc: string }

interface Ask {
  n: string
  pc: string
  branch: string
  publishing: boolean
  at: number
  state: 'asked' | 'expected' | 'taking'
  fileId: string
  head: string
  commits: number
  done: Promise<Outcome>
  resolve(o: Outcome): void
}

export function createGitStep(d: GitStepDeps) {
  const exists = d.exists ?? fs.existsSync
  const views = new Map<string, StepView>() // `${syncId}:${pc}`
  const asks = new Map<string, Ask>() // by n
  const tried = new Map<string, { head: string; at: number }>() // `${syncId}:${pc}`: the last head that failed to come in
  const waiting = new Set<string>() // `${syncId}:${pc}`: newer work is here, waiting for the project to be free
  const offers = new Map<string, { to: string; file: string; size: number; sha256: string; at: number }>() // fileId
  const wantsBy = new Map<string, number[]>()
  const packingFor = new Set<string>() // `${syncId}:${pc}`: a pack for that PC is being made
  const aside = new Set<Promise<unknown>>()
  let stopped = false

  const key = (syncId: string, pc: string): string => `${syncId}:${pc}`
  const peerKey = (pc: string): string => createHash('sha256').update(pc).digest('hex').slice(0, 16)
  const setView = (syncId: string, pc: string, v: StepView): void => {
    const k = key(syncId, pc)
    const had = views.get(k)
    if (had && had.kind === v.kind && had.line === v.line) return
    views.set(k, v)
    const proj = d.project(syncId)
    if (proj)
      try {
        d.changed(proj.projectId)
      } catch {}
  }
  const note = (what: string, e: unknown): void => d.log(`sync git: ${what}: ${String((e as Error)?.message ?? e).slice(0, 200)}`)

  // One git step at a time in a project's folder.
  const chains = new Map<string, Promise<unknown>>()
  function serial<T>(projectId: string, fn: () => Promise<T>): Promise<T> {
    const prev = chains.get(projectId) ?? Promise.resolve()
    const next = prev.then(fn, fn)
    chains.set(projectId, next.catch(() => undefined))
    return next
  }
  function beside(what: string, fn: () => Promise<unknown>): void {
    const p = (async () => {
      try {
        await fn()
      } catch (e) {
        note(what, e)
      }
    })()
    aside.add(p)
    void p.then(() => aside.delete(p))
  }

  // ---- Bringing commits in ----

  // `theirs` is here now (fetched, or already known). Bring it into `branch` in a way that loses nothing.
  async function bringIn(syncId: string, pc: string, branch: string, theirs: string, publishing: boolean): Promise<Outcome> {
    const proj = d.project(syncId)
    if (!proj) return { kind: 'fine', how: 'not-git' }
    return serial(proj.projectId, async () => {
      const name = d.nameOf(syncId, pc)
      const mine = await readRepo(d.git, proj.folder, exists)
      if (!mine.git) return { kind: 'fine', how: 'not-git' } as Outcome
      const tip = await tipOf(d.git, proj.folder, branch)
      if (!tip) {
        setView(syncId, pc, { kind: 'other-branch', line: `${name} is on branch ${branch}, which this PC doesn’t have.` })
        return { kind: 'fine', how: 'other-branch' } as Outcome
      }
      const here = branch === mine.branch
      const rel = await relation(d.git, proj.folder, tip, theirs)
      const k = key(syncId, pc)
      const problem = (view: StepView, reason: string): Outcome => {
        setView(syncId, pc, view)
        return { kind: 'problem', pc, reason }
      }
      if (rel === 'same') {
        waiting.delete(k)
        setView(syncId, pc, here ? { kind: 'same', line: `Same saved version as ${name}.` } : { kind: 'other-branch', line: `${name} is on branch ${branch}; this PC is on ${mine.branch || 'no branch'}. ${branch} is the same on both.` })
        return { kind: 'fine', how: 'same' } as Outcome
      }
      if (rel === 'ahead') {
        waiting.delete(k)
        setView(syncId, pc, { kind: 'ahead', line: `${name} is catching up with this PC’s newer saved work.` })
        return { kind: 'fine', how: 'ahead' } as Outcome
      }
      if (rel === 'unknown') return problem({ kind: 'failed', line: `${name}’s saved work couldn’t be compared with this PC’s.` }, `Evani.App couldn’t compare ${name}’s saved work with this folder's.`)
      const count = await d.git(['rev-list', '--count', theirs, `^${tip}`], { cwd: proj.folder, timeoutMs: 60_000 })
      const commits = ok(count) ? Number(first(count)) || 0 : 0
      if (rel === 'behind') {
        if (!here) {
          // A branch that isn't checked out here: moved forward from exactly the commit it is at.
          const r = await d.git(['update-ref', `refs/heads/${branch}`, theirs, tip], { cwd: proj.folder, timeoutMs: 60_000 })
          if (!ok(r)) return problem({ kind: 'failed', line: `${name}’s newer saved work couldn’t be added to branch ${branch}.` }, `Evani.App couldn't move branch ${branch} forward to ${name}'s commit ${theirs.slice(0, 12)}.`)
          d.log(`sync git: branch ${branch} moved forward to ${name}'s ${theirs.slice(0, 12)} (${commits} commit${commits === 1 ? '' : 's'})`)
          setView(syncId, pc, { kind: 'other-branch', line: `${name} is on branch ${branch}; this PC is on ${mine.branch || 'no branch'}. ${branch} is the same on both.` })
          return { kind: 'brought', pc, how: 'branch', commits, head: theirs } as Outcome
        }
        if (mine.mid) return problem({ kind: 'waiting', line: `${name} has newer saved work; it comes in once the merge in progress here is finished.` }, `A merge, rebase or cherry-pick is half done in this folder. Finish it (or abort it if it was yours) and publish again: Evani.App then brings in ${name}'s newer saved work first.`)
        if (!publishing && d.busy(proj.projectId)) {
          waiting.add(k)
          setView(syncId, pc, { kind: 'waiting', line: `${name} has newer saved work; it comes in when this project’s job here ends.` })
          return { kind: 'problem', pc, reason: 'busy' } as Outcome
        }
        const r = await d.git(['merge', '--ff-only', '--quiet', theirs], { cwd: proj.folder, timeoutMs: 600_000 })
        if (!ok(r)) {
          const files = clashFiles(r)
          waiting.add(k)
          return problem(
            { kind: 'waiting', line: `${name} has newer saved work; save (commit) the changes here first${files.length ? `: ${namesLine(files)}` : ''}.` },
            `${name} has newer saved work (${commits} commit${commits === 1 ? '' : 's'}, up to ${theirs.slice(0, 12)}), and uncommitted changes in this folder are in its way${files.length ? ` (${namesLine(files, 5)})` : ''}. Commit them through your normal path (nothing is discarded), then publish again: Evani.App then brings ${name}'s work in first.`
          )
        }
        waiting.delete(k)
        tried.delete(k)
        d.log(`sync git: fast-forwarded ${branch} to ${name}'s ${theirs.slice(0, 12)} (${commits} commit${commits === 1 ? '' : 's'})`)
        setView(syncId, pc, { kind: 'same', line: `Same saved version as ${name}.` })
        return { kind: 'brought', pc, how: 'fast-forward', commits, head: theirs } as Outcome
      }
      // Diverged: both PCs have new commits. Only the PC that is about to publish joins them, so two PCs never both
      // make a merge of the same work; the other fast-forwards to it afterwards.
      const ref = `refs/evani-sync/peer/${peerKey(pc)}`
      if (!here || !publishing) {
        setView(syncId, pc, { kind: 'diverged', line: `This PC and ${name} both have new saved work; they are joined before the next publish.` })
        return { kind: 'problem', pc, reason: 'diverged' } as Outcome
      }
      if (mine.mid) return problem({ kind: 'waiting', line: `This PC and ${name} both have new saved work; a merge in progress here comes first.` }, `A merge, rebase or cherry-pick is half done in this folder. Finish it and publish again: Evani.App then joins ${name}'s saved work in first.`)
      if (mine.changed.length)
        return problem(
          { kind: 'waiting', line: `This PC and ${name} both have new saved work; save (commit) the changes here first: ${namesLine(mine.changed)}.` },
          `This folder and ${name} both have new saved work, so Evani.App joins them with a merge before publishing, and it only merges into a folder with nothing uncommitted (so nothing can be lost). Commit your changes through your normal path (${namesLine(mine.changed, 5)}), then publish again.`
        )
      const m = await d.git(['merge', '--no-ff', '--no-edit', '-m', stepMergeMessage(name), theirs], { cwd: proj.folder, timeoutMs: 600_000 })
      if (!ok(m)) {
        const files = clashFiles(m)
        // Undo exactly this one merge, and only when it is ours: nothing else is ever undone.
        const mh = await d.git(['rev-parse', '--verify', '--quiet', 'MERGE_HEAD'], { cwd: proj.folder, timeoutMs: 20_000 })
        const ours = ok(mh) && first(mh) === theirs
        if (ours) await d.git(['merge', '--abort'], { cwd: proj.folder, timeoutMs: 120_000 })
        // git stopped before merging anything (no name to sign the merge with, a file in the way): nothing changed.
        if (!ours && !files.length) {
          const said = (m.err || m.out).trim().split(/\r?\n/).find((l) => l.trim()) ?? `git exited with ${m.code}`
          return problem({ kind: 'failed', line: `${name}’s saved work couldn’t be joined in here: ${said.slice(0, 120)}` }, `Evani.App couldn't merge ${name}'s saved work (commit ${theirs.slice(0, 12)}, in this repository as ${ref}) into ${branch}: git said "${said.slice(0, 200)}". Nothing changed. Fix that, then publish again.`)
        }
        return problem(
          { kind: 'clash', line: `This PC’s and ${name}’s saved work clash${files.length ? ` in ${namesLine(files)}` : ''}; the next publish asks its job to join them.` },
          `This folder and ${name} both have new saved work, and they clash${files.length ? ` in ${namesLine(files, 8)}` : ''}. Evani.App's own merge was undone, so nothing changed. ${name}'s work is already in this repository (${ref}, commit ${theirs.slice(0, 12)}). Resolve it like any merge conflict: merge commit ${theirs} into ${branch}, keep the intent of both sides, run the project's checks, commit, say in your report what you decided, then publish again. Never discard either side's work.`
        )
      }
      const head = await tipOf(d.git, proj.folder, branch)
      waiting.delete(k)
      tried.delete(k)
      d.log(`sync git: merged ${name}'s ${theirs.slice(0, 12)} into ${branch} as ${head.slice(0, 12)} (${commits} commit${commits === 1 ? '' : 's'} of theirs)`)
      setView(syncId, pc, { kind: 'ahead', line: `${name}’s saved work was joined in here; ${name} catches up next.` })
      return { kind: 'brought', pc, how: 'merge', commits, head } as Outcome
    })
  }

  // ---- Asking for commits ----

  const askSync = new Map<string, string>() // ask n -> its sync id
  function newAsk(pc: string, branch: string, publishing: boolean): Ask {
    let resolve: (o: Outcome) => void = () => undefined
    const done = new Promise<Outcome>((r) => (resolve = r))
    return { n: d.newId(), pc, branch, publishing, at: d.now(), state: 'asked', fileId: '', head: '', commits: 0, done, resolve: (o) => resolve(o) }
  }
  const askFor = (syncId: string, pc: string): Ask | undefined => [...asks.values()].find((a) => a.pc === pc && askSync.get(a.n) === syncId)

  function finish(a: Ask, o: Outcome): void {
    if (asks.get(a.n) !== a) return
    const syncId = askSync.get(a.n) ?? ''
    asks.delete(a.n)
    askSync.delete(a.n)
    if (o.kind === 'no-answer' && syncId) setView(syncId, a.pc, { kind: 'failed', line: `${d.nameOf(syncId, a.pc)} didn’t answer about its saved work; it is asked again at its next hello.` })
    a.resolve(o)
  }

  // Ask `pc` for its commits of `branch` (one ask in flight per PC); answers when the step has ended.
  async function want(syncId: string, pc: string, branch: string, publishing: boolean): Promise<Outcome> {
    const proj = d.project(syncId)
    if (!proj) return { kind: 'fine', how: 'not-git' }
    const had = askFor(syncId, pc)
    if (had && d.now() - had.at < ASK_STALE_MS && had.branch === branch) {
      if (publishing) had.publishing = true
      return had.done
    }
    if (had) finish(had, { kind: 'no-answer', pc })
    const have = await serial(proj.projectId, () => haveList(d.git, proj.folder, branch))
    const a = newAsk(pc, branch, publishing)
    asks.set(a.n, a)
    askSync.set(a.n, syncId)
    setView(syncId, pc, { kind: 'asking', line: `Checking ${d.nameOf(syncId, pc)}’s saved work…` })
    const sent = await d.send(pc, { k: 'git.want', syncId, n: a.n, branch, have }, ['git.want', a.n]).catch(() => false)
    if (!sent) finish(a, { kind: 'no-answer', pc })
    return a.done
  }

  // A hello (or the clock) says how `pc` stands: bring in what it has that this PC lacks, when that is safe now.
  async function check(syncId: string, pc: string, publishing = false): Promise<Outcome> {
    const proj = d.project(syncId)
    if (!proj || !d.peers(syncId).includes(pc)) return { kind: 'fine', how: 'not-git' }
    const name = d.nameOf(syncId, pc)
    // Publishing: the branch being published, asked for afresh.
    if (publishing) {
      const mine = await serial(proj.projectId, () => readRepo(d.git, proj.folder, exists))
      if (!mine.git) {
        setView(syncId, pc, STEP_NONE)
        return { kind: 'fine', how: 'not-git' }
      }
      if (!mine.branch) return { kind: 'fine', how: 'other-branch' }
      return want(syncId, pc, mine.branch, true)
    }
    // Otherwise (each hello): the branch that PC is on, when this PC has it. Two git calls when nothing changed.
    const p = d.peer(syncId, pc)
    const on = await serial(proj.projectId, () => branchOf(d.git, proj.folder))
    if (!p || !p.head || (!on && !p.branch)) {
      // That PC has git but couldn't read it (it said why): said here, not taken for a folder without git.
      const why = p && !p.head ? (p.why ?? '') : ''
      setView(syncId, pc, why && why !== 'not-repo' ? { kind: 'failed', line: `${name}’s saved version can’t be compared: ${gitWhyWords(why)}.` } : STEP_NONE)
      return { kind: 'fine', how: 'not-git' }
    }
    const branch = p.branch || on
    const tip = await serial(proj.projectId, () => tipOf(d.git, proj.folder, branch))
    if (!tip) {
      setView(syncId, pc, on ? { kind: 'other-branch', line: `${name} is on branch ${branch}; this PC is on ${on}.` } : STEP_NONE)
      return { kind: 'fine', how: 'other-branch' }
    }
    if (tip === p.head) {
      waiting.delete(key(syncId, pc))
      setView(syncId, pc, branch === on ? { kind: 'same', line: `Same saved version as ${name}.` } : { kind: 'other-branch', line: `${name} is on branch ${branch}; this PC is on ${on || 'no branch'}. ${branch} is the same on both.` })
      return { kind: 'fine', how: 'same' }
    }
    if (await serial(proj.projectId, () => hasCommit(d.git, proj.folder, p.head))) return bringIn(syncId, pc, branch, p.head, false)
    const t = tried.get(key(syncId, pc))
    if (t && t.head === p.head && d.now() - t.at < RETRY_MS) return { kind: 'problem', pc, reason: 'tried' }
    return want(syncId, pc, branch, false)
  }

  // ---- Answering another PC ----

  async function onWant(from: string, m: Extract<StepMessage, { k: 'git.want' }>): Promise<void> {
    const proj = d.project(m.syncId)
    const reply = (x: Partial<Extract<StepMessage, { k: 'git.pack' }>> & { state: Extract<StepMessage, { k: 'git.pack' }>['state'] }): Promise<boolean> =>
      d.send(from, { k: 'git.pack', syncId: m.syncId, n: m.n, branch: m.branch, head: '', fileId: '', size: 0, sha256: '', commits: 0, held: [], why: '', ...x }, ['git.pack', m.n])
    if (!proj) return void (await reply({ state: 'missing' }))
    const recent = (wantsBy.get(from) ?? []).filter((t) => d.now() - t < 10 * 60_000)
    if (recent.length >= WANTS_PER_10_MIN) return d.log('sync git: too many asks from one PC: no more packs for now')
    wantsBy.set(from, [...recent, d.now()])
    const k = key(m.syncId, from)
    if (packingFor.has(k)) return // one at a time: it asks again
    packingFor.add(k)
    try {
      const r = await serial(proj.projectId, () => d.files.stepPack({ syncId: m.syncId, folder: proj.folder, branch: m.branch, have: m.have, rulesTravel: d.rulesTravel?.() === true, budgetMs: d.packageMs }))
      if (r.kind !== 'packed') {
        const head = 'head' in r ? r.head : ''
        await reply(r.kind === 'held' ? { state: 'held', head, held: r.held.map((h) => ({ path: h.path, why: h.why })) } : r.kind === 'failed' ? { state: 'failed', why: r.why } : { state: r.kind, head })
        return
      }
      const out = d.link.outDir()
      await fs.promises.mkdir(out, { recursive: true })
      const at = path.join(out, `${r.fileId}.bundle`)
      await fs.promises.copyFile(r.file, at)
      await fs.promises.rm(r.file, { force: true })
      offers.set(r.fileId, { to: from, file: at, size: r.size, sha256: r.sha256, at: d.now() })
      await reply({ state: 'file', head: r.head, fileId: r.fileId, size: r.size, sha256: r.sha256, commits: r.commits })
    } finally {
      packingFor.delete(k)
    }
  }

  async function onPack(from: string, m: Extract<StepMessage, { k: 'git.pack' }>): Promise<void> {
    const a = asks.get(m.n)
    if (!a || a.pc !== from || askSync.get(a.n) !== m.syncId || a.state !== 'asked' || a.branch !== m.branch) return
    const name = d.nameOf(m.syncId, from)
    const proj = d.project(m.syncId)
    switch (m.state) {
      case 'none': {
        // That PC has nothing of this branch that this one lacks.
        const tip = proj ? await serial(proj.projectId, () => tipOf(d.git, proj.folder, m.branch)) : ''
        const same = !!m.head && m.head === tip
        setView(m.syncId, from, same ? { kind: 'same', line: `Same saved version as ${name}.` } : { kind: 'ahead', line: `${name} is catching up with this PC’s newer saved work.` })
        return finish(a, { kind: 'fine', how: same ? 'same' : 'ahead' })
      }
      case 'missing':
        setView(m.syncId, from, { kind: 'other-branch', line: `${name} has no branch ${m.branch} yet; it gets it when it switches to it.` })
        return finish(a, { kind: 'fine', how: 'missing' })
      case 'unrelated':
        setView(m.syncId, from, { kind: 'unrelated', line: `${name}’s folder holds a different saved history, so the two can’t be lined up by themselves.` })
        return finish(a, { kind: 'problem', pc: from, reason: `${name}'s copy of this project has a different git history from this folder's (no commit in common), so Evani.App can't line them up without losing one side. Stop syncing with ${name}, or bring the two histories together by hand with the owner, then publish again.` })
      case 'held':
        tried.set(key(m.syncId, from), { head: m.head, at: d.now() })
        setView(m.syncId, from, { kind: 'held', line: `${name}’s new saved work holds ${heldLine(m.held)}, which sync never carries by itself.` })
        return finish(a, { kind: 'problem', pc: from, reason: `${name}'s new saved work (up to ${m.head.slice(0, 12)}) holds ${heldLine(m.held)}, which sync never carries between PCs by itself, so this folder can't be brought in line with it automatically. Bring that change in by hand on this PC (with the owner if it is a key or a rules file), or ask the owner, then publish again.` })
      case 'failed':
        tried.set(key(m.syncId, from), { head: m.head, at: d.now() })
        setView(m.syncId, from, { kind: 'failed', line: `${name}’s saved work couldn’t be sent: ${m.why || 'it failed'}.` })
        return finish(a, { kind: 'problem', pc: from, reason: `${name} couldn't send its newer saved work (${m.why || 'it failed'}). Try publishing again in a few minutes; if it keeps failing, tell the owner.` })
      case 'file': {
        try {
          await d.link.expectFile(m.fileId, from, m.size, m.sha256)
        } catch (e) {
          note('getting ready for saved work', e)
          return finish(a, { kind: 'problem', pc: from, reason: `Evani.Link couldn't take ${name}'s saved work on this PC just now. Try publishing again shortly.` })
        }
        Object.assign(a, { state: 'expected', fileId: m.fileId, head: m.head, commits: m.commits, at: d.now() })
        setView(m.syncId, from, { kind: 'asking', line: `Bringing in ${name}’s newer saved work…` })
        if (!(await d.send(from, { k: 'git.get', syncId: m.syncId, n: m.n, fileId: m.fileId }, ['git.get', m.n, m.fileId]).catch(() => false))) finish(a, { kind: 'no-answer', pc: from })
        return
      }
    }
  }

  async function onGet(from: string, m: Extract<StepMessage, { k: 'git.get' }>): Promise<void> {
    const o = offers.get(m.fileId)
    if (!o || o.to !== from) return
    try {
      await d.link.sendFile(from, m.fileId, `${m.fileId}.bundle`, o.size, o.sha256)
    } catch (e) {
      note('sending saved work', e)
    }
  }

  // The bundle arrived: screened in sync's own repository, then fetched into Evani.App's own ref here, then brought in.
  async function take(a: Ask, file: string): Promise<void> {
    const syncId = askSync.get(a.n)
    const proj = syncId ? d.project(syncId) : null
    if (!syncId || !proj) return finish(a, { kind: 'fine', how: 'not-git' })
    a.state = 'taking'
    const name = d.nameOf(syncId, a.pc)
    const fail = (reason: string, line: string): void => {
      tried.set(key(syncId, a.pc), { head: a.head, at: d.now() })
      setView(syncId, a.pc, { kind: 'failed', line })
      finish(a, { kind: 'problem', pc: a.pc, reason })
    }
    try {
      const r = await serial(proj.projectId, () => d.files.stepTake({ syncId, folder: proj.folder, bundle: file, fileId: a.fileId, head: a.head, rulesTravel: d.rulesTravel?.() === true, budgetMs: d.packageMs }))
      if (r.kind === 'held') {
        tried.set(key(syncId, a.pc), { head: a.head, at: d.now() })
        setView(syncId, a.pc, { kind: 'held', line: `${name}’s new saved work holds ${heldLine(r.held)}, which sync never carries by itself.` })
        return finish(a, { kind: 'problem', pc: a.pc, reason: `${name}'s new saved work (up to ${a.head.slice(0, 12)}) holds ${heldLine(r.held)}, which this PC never takes from another PC by itself. Bring that change in by hand (with the owner if it is a key or a rules file), then publish again.` })
      }
      if (r.kind === 'refused') return fail(`${name}'s saved work couldn't be taken on this PC (${r.why}). Try publishing again shortly; if it keeps failing, tell the owner.`, `${name}’s saved work couldn’t be taken: ${r.why}.`)
      const ref = `refs/evani-sync/peer/${peerKey(a.pc)}`
      const f = await serial(proj.projectId, () =>
        d.git(['-c', 'protocol.allow=never', '-c', 'protocol.file.allow=always', '-c', 'fetch.fsckObjects=true', '-c', 'transfer.fsckObjects=true', 'fetch', '--quiet', '--no-tags', '--no-write-fetch-head', '--no-recurse-submodules', file, `+refs/evani-sync/step-out/${a.fileId}:${ref}`], { cwd: proj.folder, timeoutMs: 600_000 })
      )
      if (!ok(f)) return fail(`${name}'s saved work couldn't be read into this folder (${(f.err || f.out).trim().split('\n')[0] ?? ''}).`, `${name}’s saved work couldn’t be read here.`)
      const o = await bringIn(syncId, a.pc, a.branch, a.head, a.publishing)
      finish(a, o)
    } finally {
      await d.link.deleteFile(a.fileId).catch(() => undefined)
    }
  }

  // ---- The clock ----

  async function tick(): Promise<void> {
    if (stopped) return
    const now = d.now()
    for (const a of [...asks.values()]) {
      if (a.state === 'asked' && now - a.at > ASK_STALE_MS) finish(a, { kind: 'no-answer', pc: a.pc })
      else if (a.state === 'expected') {
        let f: { state: string; path: string } | null = null
        try {
          f = await d.link.file(a.fileId)
        } catch {
          continue
        }
        if (f?.state === 'done' && f.path) {
          const file = f.path
          beside('bringing in saved work', () => take(a, file))
        } else if (!f || f.state === 'failed' || f.state === 'cancelled' || now - a.at > FILE_MS) {
          await d.link.unexpectFile(a.fileId).catch(() => undefined)
          finish(a, { kind: 'no-answer', pc: a.pc })
        }
      }
    }
    // A bundle offered to another PC: gone from Evani.Link's folder once it went, or once it never will.
    for (const [id, o] of offers) {
      let f: { state: string } | null | undefined
      try {
        f = await d.link.file(id)
      } catch {
        f = undefined
      }
      if ((f && f.state !== 'queued' && f.state !== 'sending') || (f === null && now - o.at > FILE_MS) || now - o.at > 4 * FILE_MS) {
        offers.delete(id)
        await fs.promises.rm(o.file, { force: true }).catch(() => undefined)
        if (f) await d.link.deleteFile(id).catch(() => undefined)
      }
    }
    // Newer work that waited for the project to be free here.
    for (const k of [...waiting]) {
      const [syncId, pc] = k.split(':')
      const proj = d.project(syncId)
      if (!proj || !d.peers(syncId).includes(pc)) {
        waiting.delete(k)
        continue
      }
      if (!d.busy(proj.projectId)) beside('bringing in saved work that waited', () => check(syncId, pc))
    }
  }

  // ---- Before a publish ----

  // Every synced PC asked afresh; its work brought in when that is safe. ok: the step may go. Otherwise `reason` says,
  // to the job, why it waits and what it can do (it reads it as the step's refusal).
  async function beforePublish(projectId: string): Promise<{ ok: true; note: string } | { ok: false; reason: string }> {
    const syncId = d.syncOf(projectId)
    const proj = syncId ? d.project(syncId) : null
    if (!syncId || !proj) return { ok: true, note: '' }
    const peers = d.peers(syncId)
    if (!peers.length) return { ok: true, note: '' }
    const mine = await serial(projectId, () => readRepo(d.git, proj.folder, exists))
    if (!mine.git) return { ok: true, note: '' }
    if (mine.mid) return { ok: false, reason: 'Evani.App (Sync with…): a merge, rebase or cherry-pick is half done in this project folder. Finish it first, then publish again, so both PCs can be brought onto the same version.' }
    const waitMs = d.waitMs ?? ANSWER_MS
    const results = await Promise.all(
      peers.map(async (pc): Promise<Outcome> => {
        if (!d.online(pc)) return lastKnown(syncId, pc, mine)
        const timer = (d.after ? d.after(waitMs) : realWait(waitMs)).then((): Outcome => ({ kind: 'no-answer', pc }))
        const o = await Promise.race([check(syncId, pc, true), timer])
        return o.kind === 'no-answer' ? lastKnown(syncId, pc, mine) : o
      })
    )
    const problems = results.filter((r): r is Extract<Outcome, { kind: 'problem' }> => r.kind === 'problem' && r.reason !== 'busy' && r.reason !== 'diverged' && r.reason !== 'tried')
    const odd = results.filter((r) => r.kind === 'problem' && (r.reason === 'busy' || r.reason === 'diverged' || r.reason === 'tried'))
    if (odd.length) problems.push(...odd.map((r) => ({ kind: 'problem' as const, pc: (r as { pc: string }).pc, reason: `${d.nameOf(syncId, (r as { pc: string }).pc)}'s saved work couldn't be brought in just now. Try publishing again in a minute.` })))
    if (problems.length) return { ok: false, reason: `Evani.App (Sync with…): this project is synced with ${problems.length === 1 ? 'another PC' : 'other PCs'}, and the two copies must be on the same saved version before anything is published. ${problems.map((p) => p.reason).join(' ')}` }
    const brought = results.filter((r): r is Extract<Outcome, { kind: 'brought' }> => r.kind === 'brought' && r.how !== 'branch')
    if (brought.length) {
      const what = brought.map((b) => `${d.nameOf(syncId, b.pc)}'s newer saved work (${b.commits} commit${b.commits === 1 ? '' : 's'}, ${b.how === 'merge' ? 'joined with a merge that keeps both sides' : 'a fast-forward'})`).join(' and ')
      return { ok: false, reason: `Evani.App (Sync with…): before publishing, it brought ${what} into this folder, so both PCs are on the same version. Nothing was discarded. What you were about to publish was made before that: build it again and run the project's checks, then publish again.` }
    }
    try {
      d.hello?.()
    } catch {}
    return { ok: true, note: 'in step' }
  }

  // A PC that didn't answer: fine when its last known commit is already in this folder (it catches up when it is back).
  async function lastKnown(syncId: string, pc: string, mine: RepoFacts): Promise<Outcome> {
    const proj = d.project(syncId)
    const p = d.peer(syncId, pc)
    const name = d.nameOf(syncId, pc)
    if (!proj) return { kind: 'fine', how: 'not-git' }
    if (p && p.at && !p.head) return { kind: 'fine', how: 'not-git' } // its folder has no git
    if (p?.head && (!p.branch || p.branch === mine.branch)) {
      const rel = await serial(proj.projectId, async () => {
        const tip = await tipOf(d.git, proj.folder, mine.branch)
        return tip ? relation(d.git, proj.folder, tip, p.head) : 'unknown'
      })
      if (rel === 'same' || rel === 'ahead') return { kind: 'fine', how: rel }
    }
    setView(syncId, pc, { kind: 'failed', line: `${name} didn’t answer; its saved work can’t be compared now.` })
    return { kind: 'problem', pc, reason: `${name} didn't answer${p?.head ? `, and the last saved version it reported (${p.head.slice(0, 12)}) has work this folder doesn't have` : ', and this PC doesn\'t know which saved version it is on'}. Turn on Evani.App on ${name} (or stop syncing with it), then publish again.` }
  }

  // ---- In ----

  function onMessage(from: string, m: StepMessage): void {
    if (stopped || !d.peers(m.syncId).includes(from)) return
    if (m.k === 'git.want') beside('packing saved work for another PC', () => onWant(from, m))
    else if (m.k === 'git.pack') beside('an answer about saved work', () => onPack(from, m))
    else beside('sending saved work', () => onGet(from, m))
  }

  return {
    seen: (syncId: string, pc: string): void => {
      if (!stopped) beside('looking at another PC’s saved work', () => check(syncId, pc))
    },
    onMessage,
    tick,
    check,
    beforePublish,
    view: (syncId: string, pc: string): StepView => views.get(key(syncId, pc)) ?? STEP_NONE,
    forget: (syncId: string, pc: string): void => {
      views.delete(key(syncId, pc))
      waiting.delete(key(syncId, pc))
      tried.delete(key(syncId, pc))
      for (const a of [...asks.values()]) if (a.pc === pc && askSync.get(a.n) === syncId) finish(a, { kind: 'no-answer', pc })
    },
    idle: async (): Promise<void> => {
      for (let quiet = 0; quiet < 4; ) {
        const busy = aside.size > 0
        await Promise.all([...aside])
        await Promise.all([...chains.values()])
        quiet = busy || aside.size ? 0 : quiet + 1
      }
    },
    stop: (): void => {
      stopped = true
    }
  }
}

export type GitStep = ReturnType<typeof createGitStep>
