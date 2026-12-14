// Guarded acceptance (Stage 5b, step C4: docs/refactor/stage5b-file-coordination.md 7, 12.2; spec docs/spec/files.md
// FILES-006, FILES-008, FILES-009, FILES-030 … FILES-035, FILES-041 … FILES-043, FILES-052, FILES-102, FILES-103).
//
// A helper's work, prepared in its own copy (a git worktree of the project: today's hand-made copies, C5's later), joins
// the main version only through this desk. The checks, in order, all in code (the owner's point 4: "in software, not only
// in model instructions"); the first that fails decides the answer, and a refusal changes nothing:
//   1. seen before: an accepted submission id returns its first answer (nothing is applied twice);
//   2. outside changes first: commits and hand edits the record hasn't seen are taken in;
//   3. reservations still held: each changed file is the helper's (its first submission reserves a free one); one whose
//      reservation something else ended while it was away is LATE, refused until it reads the file again, and told
//      plainly every change since its copy's base (fenceCheck again just before anything is written);
//   4. no newer revision overwritten: every register entry since the copy's base, never only the newest;
//   5. unrelated changes don't count (they are simply part of the snapshot it joins);
//   6. dependencies: every change since the version it relied on (or said it checked up to) sends it back for a look,
//      unless the file is byte for byte what it relied on;
//   7. git combines it (merge-tree), else "reconcile";
//   8. the main folder is ready (a busy one is a wait that carries on by itself, never a failure).
// Then one change set, one snapshot, in four phases recorded in `submissions.state` (prepared → moved → recorded → done):
// commit-tree with the Evani-File trailers, update-ref with the old value, read-tree -m -u on the main folder, and one
// transaction (synchronous=FULL) that records one step per file (the next step of the task's open change: 9a, 9b … until
// its task ends, then one change, 9), the snapshot, and the helper's reservations ended "accepted". A crash is finished or
// undone at start-up. Electron-free; the record's internals are handed in by fileDeskCore.ts. Tests:
// tests/fileAccept.test.mjs, tests/fileAcceptCost.test.mjs.

import fs from 'node:fs'
import path from 'node:path'
import type { StatementSync } from 'node:sqlite'
import {
  ENDED_BY_OTHERS, FILE_NOTE_MAX, MAIN_FOLDER_WAIT_MS, RESERVE_MAX, SUBMIT_TEXT_MAX, acceptedWords, clip, formatTrailers, holderWords, lateWords, mergeInterfaces, newerWords, posLabel, readHint, reconcileWords,
  refusalWords, reviewWords, taskKey, waitingWords, whoWords, type ChangeEntry, type KnownFrom, type Numbers, type Position, type SinceItem, type SubmitCode, type SubmitSpan, type Who
} from '../shared/fileDesk'
import { parseLsFiles, parseRaw, parseStatus, stampOf, type GitRunner, type HunkFacts } from './fileDeskGitCore'
import type { Decision, Reservations } from './fileDeskReserveCore'

type Row = Record<string, any>
type SqlValue = string | number | bigint | null | Uint8Array
const nul = (v: unknown): SqlValue => (v === undefined ? null : (v as SqlValue))
const parse = <T>(s: unknown, d: T): T => {
  try {
    return s ? (JSON.parse(String(s)) as T) : d
  } catch {
    return d
  }
}
const MAIN_FOLDER_POLL_MS = 250 // a busy main folder is looked at again this often
const MOVE_TRIES = 3 // the branch moved under an acceptance: decided again at most this often in one call
// A git message that means "busy" (its index lock held, a file open in another program), not "refused".
const BUSY = /index\.lock|File exists|Permission denied|unable to unlink|Device or resource busy|being used by another process|unable to create .*\.lock/i
const ACCEPTED = new Set(['recorded', 'done'])

export interface SubmitInput {
  who: Who // from the transport, never from the arguments (TOOLS-032)
  scope: number // the main version's folder: the project's
  copy?: string | null // the folder of the helper's copy (a git worktree); its HEAD is what joins
  head?: string | null // or a commit or branch of the same repository
  id?: string | null // default `sub-<task>-<head>`: a retry of the same work has the same id
  summary: string
  effects?: string | null
  reliesOn?: readonly { path: string; pos?: Position | null; interfaces?: readonly string[] }[]
  fileNotes?: readonly { path: string; note: string; interfaces?: readonly string[] }[]
  reviewed?: readonly { path: string; pos: Position }[]
  changed?: readonly string[] | null // the helper's own list: answered with git's when it disagrees
  waitMs?: number // how long the call itself waits for a busy main folder
  numbers?: Numbers
  codex?: boolean // an OpenAI helper: its reads are shell commands (the read hint says which counts)
  platform?: string
  // C5: Evani.App's own submission of a task that has ended (its copy's leftovers, design 7.1): no reservation of its own
  // (they ended with the task), never late; a file someone else holds still refuses it.
  final?: boolean
}

export interface SubmitOutcome {
  status: 'done' | 'refused' | 'waiting'
  code: SubmitCode
  id: string
  text: string
  changeSet?: string
  commit?: string
  files?: { path: string; pos: string }[]
  changed?: string[] // git's own list of the files the submission changes (FILES-030)
  yourList?: { missing: string[]; extra: string[] }
  spans?: { path: string; since: string; sinceWhat: KnownFrom; now: string; changes: { rev: string; who: string; summary: string; interfaces: string[]; youUseIt?: boolean; inProgress?: boolean }[] }[]
  conflicts?: string[]
  holder?: string
  instead?: string[]
  info?: string[]
  repeat?: boolean
}

export interface AcceptEvent { kind: 'files.submitted' | 'files.accepted' | 'files.returned'; scope: number; who: Who; paths: string[]; submission: string; changeSet?: string; reason?: string; at: number }

export interface AcceptCtx {
  q(sql: string): StatementSync
  tx<T>(fn: () => T): T
  setSync(full: boolean): void // PRAGMA synchronous FULL around an acceptance's transaction (outside any transaction)
  now(): number
  git: GitRunner
  log(line: string): void
  enqueue<T>(scope: number, fn: () => Promise<T>, where: string): Promise<T | undefined>
  readOnly(): boolean
  scopeRoot(scope: number): { root: string; branch: string; kind: 'git' | 'folder'; converting: boolean } | null
  kept(root: string, rel: string): boolean // a file the record keeps (not .git, .evani, node_modules, a Collaborate folder)
  fileRow(scope: number, rel: string): Row | undefined
  entryRow(scope: number, rel: string, rev: number): Row | undefined
  since(scope: number, rel: string, known: Position): SinceItem[]
  hashAt(scope: number, rel: string, p: Position): string | null | 'none'
  fullPos(scope: number, rel: string, p: Position): Position
  later(a: Position, b: Position): boolean
  isOwn(e: ChangeEntry, who: Who): boolean
  scanNow(scope: number): Promise<number> // outside changes first (inside the scope's queue)
  record(scope: number, rel: string, s: { who: Who; kind: 'accepted'; hash: string | null; deleted: boolean; stamp: string | null; summary: string; interfaces: string[]; commit: string; seq: number; at: number }): { rev: number; step: number; seq: number }
  newChangeSet(scope: number, c: { kind: string; who?: Who; commit?: string | null; parent?: string | null; summary?: string; at: number; seq?: number }): number
  hunkFacts(scope: number, rels: readonly string[], range: [string, string]): Promise<Map<string, HunkFacts>>
  reserve: Reservations
  lastRead(scope: number, agent: string, rel: string): Position | null
  lastReadAt(scope: number, agent: string, rel: string): number | null // its newest read (a read on its way into the record too)
  applying(scope: number, rels: readonly string[] | null): void // the files an acceptance is writing now (null: done)
  // The move into the main folder as one save for the safe point before Evani.App closes (commons/engine.ts savePoint,
  // REPO-16's brief wait): the function that ends it, or null while Evani.App is closing (then it is a busy folder's wait).
  moving?(root: string): (() => void) | null
  faultPoint?(where: string): void // tests: a crash between two phases
  event?(e: AcceptEvent): void
  shadow?(line: Record<string, unknown>): void // logs/files-shadow.jsonl (names and counts only)
  numbers?(projectId: string): Numbers // J9·T1 for a submission decided again without its call (start-up, a busy folder)
  waitChanged?(agents: readonly string[]): void // a submission began or stopped waiting for the main folder (S1)
}

interface CopyAt { head: string; copyRoot: string | null }
interface Manifest {
  who: Who; copy: string | null; head: string; summary: string; effects: string
  reliesOn: { path: string; pos?: Position | null; interfaces?: string[] }[]
  fileNotes: { path: string; note: string; interfaces?: string[] }[]
  reviewed: { path: string; pos: Position }[]
  changed: string[] | null
  codex?: boolean; platform?: string; final?: boolean
}

export type Acceptance = ReturnType<typeof createAcceptance>

export function createAcceptance(c: AcceptCtx) {
  const q = c.q
  // Submissions waiting for a busy main folder (carried on by themselves) and what each helper is told at its next step.
  const waiting = new Map<string, { id: string; agent: string; timer: NodeJS.Timeout | null; stopped: boolean }>()
  const news = new Map<string, { id: number; text: string }[]>()
  let newsSeq = 0
  const tell = (agent: string, text: string): void => {
    const list = news.get(agent) ?? []
    list.push({ id: ++newsSeq, text })
    news.set(agent, list.slice(-8))
    if (news.size > 2000) for (const k of [...news.keys()].slice(0, 1000)) news.delete(k)
  }

  // ---- The submissions table ----

  const rowOf = (id: string): Row | undefined => q('SELECT * FROM submissions WHERE id = ?').get(id) as Row | undefined
  function save(id: string, o: { scope: number; who: Who; head: string; base?: string | null; manifest?: Manifest; state: string; outcome?: SubmitOutcome | null; oldCommit?: string | null; newCommit?: string | null }): void {
    const at = c.now()
    c.tx(() => q(`INSERT INTO submissions(id, scope, job, task, agent, head, base, manifest, state, outcome, at, updated_at, old_commit, new_commit, project) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET head = excluded.head, base = COALESCE(excluded.base, base), manifest = COALESCE(excluded.manifest, manifest), state = excluded.state,
        outcome = excluded.outcome, updated_at = excluded.updated_at, old_commit = COALESCE(excluded.old_commit, old_commit), new_commit = COALESCE(excluded.new_commit, new_commit)`).run(
      id, o.scope, nul(o.who.job), nul(o.who.task), o.who.agent, o.head, nul(o.base ?? null), o.manifest ? JSON.stringify(o.manifest) : null, o.state, o.outcome ? JSON.stringify(o.outcome) : null, at, at,
      nul(o.oldCommit ?? null), nul(o.newCommit ?? null), nul(o.who.project || null)))
  }
  const setState = (id: string, state: string, more: { outcome?: SubmitOutcome; oldCommit?: string; newCommit?: string; base?: string } = {}): void => {
    c.tx(() => q('UPDATE submissions SET state = ?, outcome = COALESCE(?, outcome), old_commit = COALESCE(?, old_commit), new_commit = COALESCE(?, new_commit), base = COALESCE(?, base), updated_at = ? WHERE id = ?').run(
      state, more.outcome ? JSON.stringify(more.outcome) : null, nul(more.oldCommit ?? null), nul(more.newCommit ?? null), nul(more.base ?? null), c.now(), id))
  }

  // ---- git, small ----

  const rev = async (root: string, ref: string): Promise<string | null> => (await c.git(root, ['rev-parse', '--verify', '-q', `${ref}^{commit}`])).stdout.trim() || null
  const absGit = async (root: string, what: '--git-common-dir' | '--absolute-git-dir'): Promise<string | null> => {
    const r = await c.git(root, ['rev-parse', what])
    const out = r.stdout.trim()
    if (r.code !== 0 || !out) return null
    return path.resolve(root, out)
  }
  const sameDir = (a: string, b: string): boolean => (process.platform === 'win32' ? path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase() : path.resolve(a) === path.resolve(b))

  // Where a copy is, and what of it joins: its committed HEAD (uncommitted work is not part of it: commit it first).
  async function copyOf(scope: number, inp: SubmitInput): Promise<CopyAt | { refused: SubmitOutcome }> {
    const sc = c.scopeRoot(scope)!
    const id = inp.id ?? 'submission'
    const no = (code: SubmitCode, text: string, instead?: string[]): { refused: SubmitOutcome } => ({ refused: { status: 'refused', code, id, text, ...(instead ? { instead } : {}) } })
    if (inp.copy) {
      const top = await c.git(inp.copy, ['rev-parse', '--show-toplevel'])
      const copyRoot = top.code === 0 && top.stdout.trim() ? path.resolve(top.stdout.trim()) : null
      if (!copyRoot) return no('not-a-copy', `${inp.copy} is not a git folder, so it can't be a copy of this project. Name the folder of your own copy (a git worktree of this project), or a commit (head).`)
      if (sameDir(copyRoot, sc.root)) return no('not-a-copy', `${inp.copy} is the main folder itself, not a copy: work in a copy of your own (a git worktree of this project) and submit that; edits made in the main folder join one at a time as you make them.`)
      const [mine, theirs] = await Promise.all([absGit(copyRoot, '--git-common-dir'), absGit(sc.root, '--git-common-dir')])
      if (!mine || !theirs || !sameDir(mine, theirs)) return no('not-a-copy', `${inp.copy} is a different git repository, not a copy of this project's. Submit a worktree of this project's repository.`)
      const head = await rev(copyRoot, 'HEAD')
      if (!head) return no('no-changes', 'Your copy has no commit yet. Commit your work in your copy, then submit.')
      const st = parseStatus((await c.git(copyRoot, ['status', '--porcelain=v2', '-z', '--untracked-files=no'])).stdout).filter((s) => !s.untracked)
      if (st.length) {
        const names = st.map((s) => s.path)
        return no('uncommitted', `Your copy has changes that aren't committed (${names.slice(0, 8).join(', ')}${names.length > 8 ? ` and ${names.length - 8} more` : ''}): only committed work joins the main version. Commit them in your copy, then submit again. Nothing was applied.`, ['commit your work in your copy, then submit again'])
      }
      return { head, copyRoot }
    }
    if (inp.head) {
      const head = await rev(sc.root, String(inp.head))
      if (!head) return no('not-a-copy', `There is no commit or branch "${clip(inp.head, 80)}" in this project's repository. Name your copy's folder (copy) or its branch or commit (head).`)
      return { head, copyRoot: null }
    }
    return no('not-a-copy', 'Name your copy: its folder (copy, a git worktree of this project) or its branch or commit (head).')
  }

  // ---- Positions at a commit: where a file stood in the register when the copy left the main version ----

  // The newest register position whose content is `blob` (the file at the copy's base): its current one when the file
  // still holds it; a step's or a change's last; or the version before a change that started from it. Never seen: before
  // the register (every entry since then counts, unless the file is byte for byte that content now).
  function posOfBlob(scope: number, rel: string, blob: string | null): Position {
    const f = c.fileRow(scope, rel)
    if (!f) return { rev: 0, step: 0 }
    const cur: Position = { rev: Number(f.rev), step: Number(f.step) }
    if (blob === null) {
      if (f.deleted) return cur
      const d = q('SELECT rev, step FROM file_steps WHERE scope = ? AND path = ? AND deleted = 1 ORDER BY rev DESC, step DESC LIMIT 1').get(scope, rel) as Row | undefined
      return d ? { rev: Number(d.rev), step: Number(d.step) } : { rev: 0, step: 0 }
    }
    if (!f.deleted && f.hash === blob) return cur
    const found: Position[] = []
    const s = q('SELECT rev, step FROM file_steps WHERE scope = ? AND path = ? AND to_hash = ? AND deleted = 0 ORDER BY rev DESC, step DESC LIMIT 1').get(scope, rel, blob) as Row | undefined
    if (s) found.push({ rev: Number(s.rev), step: Number(s.step) })
    const e = q('SELECT rev, steps, state FROM file_changes WHERE scope = ? AND path = ? AND to_hash = ? ORDER BY rev DESC LIMIT 1').get(scope, rel, blob) as Row | undefined
    if (e) found.push({ rev: Number(e.rev), step: e.state === 'closed' ? 0 : Number(e.steps) })
    const fr = q('SELECT rev FROM file_changes WHERE scope = ? AND path = ? AND from_hash = ? ORDER BY rev DESC LIMIT 1').get(scope, rel, blob) as Row | undefined
    if (fr && Number(fr.rev) > 1) found.push({ rev: Number(fr.rev) - 1, step: 0 })
    else if (fr) found.push({ rev: 1, step: 0 }) // the version the record imported
    let best: Position | null = null
    for (const p of found) if (!best || c.later(c.fullPos(scope, rel, p), c.fullPos(scope, rel, best))) best = p
    return best ?? { rev: 0, step: 0 }
  }
  const curPos = (scope: number, rel: string): Position => {
    const f = c.fileRow(scope, rel)
    return f ? { rev: Number(f.rev), step: Number(f.step) } : { rev: 0, step: 0 }
  }
  // A position as an agent is shown it: a closed change's last step is that change ("r9", not "r9d").
  const shownPos = (scope: number, rel: string, p: Position): Position => {
    if (p.step <= 0) return p
    const e = c.entryRow(scope, rel, p.rev)
    return e && e.state === 'closed' && p.step >= Number(e.steps) ? { rev: p.rev, step: 0 } : p
  }
  // Every change since `known` that isn't the submitter's own (its own steps are what it wrote: design 7.6, C3's rule).
  function othersSince(scope: number, rel: string, known: Position, who: Who): SinceItem[] {
    return c.since(scope, rel, known).filter((it) => !c.isOwn(it.entry, who))
  }
  function spanOf(scope: number, rel: string, known: Position, knownFrom: KnownFrom, items: readonly SinceItem[], usesNames?: readonly string[]): SubmitSpan {
    const now = curPos(scope, rel)
    const top = items[items.length - 1]
    const nowShown = now.step > 0 && top?.entry.outside && top.entry.rev === now.rev ? { rev: now.rev, step: 0 } : now
    return { path: rel, known: shownPos(scope, rel, known), knownFrom, now: nowShown, items, ...(usesNames?.length ? { usesNames } : {}) }
  }
  function spanOut(s: SubmitSpan, n: Numbers): NonNullable<SubmitOutcome['spans']>[number] {
    const uses = new Set(s.usesNames ?? [])
    const changes = s.items.map((it) => ({
      rev: posLabel({ rev: it.entry.rev, step: it.kind === 'progress' ? it.entry.steps : 0 }), who: whoWords(it.entry, n), summary: it.entry.summary, interfaces: it.entry.interfaces,
      ...(it.entry.interfaces.some((x) => uses.has(x)) || (it.kind !== 'change' && it.steps.some((st) => st.interfaces.some((x) => uses.has(x)))) ? { youUseIt: true } : {}),
      ...(it.kind === 'progress' ? { inProgress: true } : {})
    }))
    // The ones touching a declared interface first (design 7.2 step 6), then in revision order.
    changes.sort((a, b) => (b.youUseIt ? 1 : 0) - (a.youUseIt ? 1 : 0))
    return { path: s.path, since: posLabel(s.known), sinceWhat: s.knownFrom, now: posLabel(s.now), changes }
  }

  // Late work (design 5.5): its newest reservation on the file was ended by something else (ENDED_BY_OTHERS) and it hasn't
  // read the file since. Read only (the same rule C2's edits meet in decideTx).
  function lateOf(scope: number, rel: string, agent: string): { fence: number; endedAt: number; endedWhy: string } | null {
    const r = q("SELECT fence, ended_at, ended_why FROM reservations WHERE scope = ? AND path = ? AND agent = ? AND state != 'live' ORDER BY fence DESC LIMIT 1").get(scope, rel, agent) as Row | undefined
    if (!r || !ENDED_BY_OTHERS.has(String(r.ended_why))) return null
    if ((c.lastReadAt(scope, agent, rel) ?? 0) > Number(r.ended_at)) return null
    return { fence: Number(r.fence), endedAt: Number(r.ended_at), endedWhy: String(r.ended_why) }
  }

  // ---- Deciding one submission (inside its folder's queue) ----

  async function decide(id: string, inp: SubmitInput, cp: CopyAt, attempt = 0): Promise<SubmitOutcome> {
    const who = inp.who
    const scope = inp.scope
    const sc = c.scopeRoot(scope)
    const n = inp.numbers ?? c.numbers?.(who.project) ?? {}
    const manifest: Manifest = {
      who, copy: cp.copyRoot, head: cp.head, summary: clip(inp.summary, SUBMIT_TEXT_MAX), effects: clip(inp.effects ?? '', SUBMIT_TEXT_MAX),
      reliesOn: (inp.reliesOn ?? []).map((r) => ({ path: r.path, ...(r.pos ? { pos: r.pos } : {}), ...(r.interfaces?.length ? { interfaces: [...r.interfaces].slice(0, 20) } : {}) })).slice(0, 50),
      fileNotes: (inp.fileNotes ?? []).map((f) => ({ path: f.path, note: clip(f.note, FILE_NOTE_MAX), ...(f.interfaces?.length ? { interfaces: [...f.interfaces].slice(0, 8) } : {}) })).slice(0, 200),
      reviewed: [...(inp.reviewed ?? [])].slice(0, 50), changed: inp.changed ? [...inp.changed] : null, ...(inp.codex ? { codex: true } : {}), ...(inp.platform ? { platform: inp.platform } : {}), ...(inp.final ? { final: true } : {})
    }
    // 1. Seen before (again here: a duplicate sent at the same moment waited behind the first in this queue).
    let prior = rowOf(id)
    // A half-done one (a crash) met before start-up recovery reached it: settled first.
    if (prior && (prior.state === 'prepared' || prior.state === 'moved')) {
      await recoverOne(prior)
      prior = rowOf(id)
    }
    if (prior && ACCEPTED.has(String(prior.state))) return repeatOf(prior)
    if (!sc || sc.kind !== 'git') return { status: 'refused', code: 'not-git', id, text: "This project's folder is not a git repository, so there is no main version to join: your edits there join one at a time as you make them." }
    save(id, { scope, who, head: cp.head, manifest, state: 'received', outcome: null })
    const at = c.now()
    // 2. Outside changes first: commits made by hand and edits in the main folder are taken in before anything else.
    await c.scanNow(scope)
    const snap = await rev(sc.root, `refs/heads/${sc.branch}`)
    const onBranch = (await c.git(sc.root, ['symbolic-ref', '--short', '-q', 'HEAD'])).stdout.trim()
    if (!snap || onBranch !== sc.branch) return finish(id, inp, [], { status: 'refused', code: 'unavailable', id, text: `The main folder has ${onBranch ? `branch ${onBranch}` : 'no branch'} checked out, not ${sc.branch}, so nothing can join it right now. Nothing was applied; ask the orchestrator, or submit again later.` })
    const base = (await c.git(sc.root, ['merge-base', snap, cp.head])).stdout.trim()
    if (!base) return finish(id, inp, [], { status: 'refused', code: 'not-a-copy', id, text: `Your copy shares no history with the main version (${sc.branch}), so it isn't a copy of it. Nothing was applied.` })
    const raw = base === cp.head ? [] : parseRaw((await c.git(sc.root, ['diff', '-z', '--raw', '--no-abbrev', '--no-renames', base, cp.head])).stdout)
    if (!raw.length) return finish(id, inp, [], { status: 'refused', code: 'no-changes', id, text: `Your copy has nothing that isn't in the main version already (${sc.branch} holds all of it). Nothing to join; commit new work in your copy first.` })
    const gitList = raw.map((x) => x.path)
    const yourList = manifest.changed ? { missing: gitList.filter((p) => !manifest.changed!.includes(p)), extra: manifest.changed.filter((p) => !gitList.includes(p)) } : null
    const listInfo = yourList && (yourList.missing.length || yourList.extra.length) ? `Your list of changed files differed from git's, so git's was used${yourList.missing.length ? `; not in yours: ${yourList.missing.slice(0, 6).join(', ')}` : ''}${yourList.extra.length ? `; not changed: ${yourList.extra.slice(0, 6).join(', ')}` : ''}.` : null
    const withList = (o: SubmitOutcome): SubmitOutcome => ({ ...o, changed: gitList, ...(listInfo ? { yourList: yourList!, info: [...(o.info ?? []), listInfo] } : {}) })
    const changed = raw.filter((x) => c.kept(sc.root, x.path))
    const rels = changed.map((x) => x.path)
    if (!prior) c.event?.({ kind: 'files.submitted', scope, who, paths: gitList, submission: id, at })
    // The file at the copy's base, for each changed and relied-on file.
    const relied = manifest.reliesOn.filter((r) => !rels.includes(r.path) && c.kept(sc.root, r.path))
    const blobsAt = parseLsFiles((await c.git(sc.root, ['ls-tree', '-r', '-z', base, '--', ...new Set([...rels, ...relied.map((r) => r.path)])])).stdout)
    const basePos = new Map<string, Position>()
    for (const rel of [...rels, ...relied.map((r) => r.path)]) basePos.set(rel, posOfBlob(scope, rel, blobsAt.get(rel) ?? null))
    const baseSpan = (rel: string): SubmitSpan | null => {
      const items = othersSince(scope, rel, basePos.get(rel)!, who)
      return items.length ? spanOf(scope, rel, basePos.get(rel)!, 'base', items) : null
    }

    // 3. Reservations still held. Read only here: nothing is reserved for a submission that can't go ahead (as C3's edit
    // check comes before C2's reservation), so a stale copy never holds up the helper doing the newer work; the free
    // files are taken just before anything is written. A file whose reservation something else ended while the helper
    // was away (its session ended, it went quiet, the file was changed outside Evani.App …) is LATE until it reads the
    // file again: told plainly every change since its copy's base, and how to carry on. One held by someone else is
    // refused with who has it (queued: told when it's free).
    const late = (d: { path: string; fence: number; endedAt: number; endedWhy: string }): SubmitOutcome => {
      const spans = rels.map(baseSpan).filter((s): s is SubmitSpan => !!s)
      const own = spans.find((s) => s.path === d.path)
      const ordered = own ? [own, ...spans.filter((s) => s !== own)] : spans
      const hint = readHint(d.path, { codex: inp.codex, platform: inp.platform }).replace(/^Read it again/, `Read ${d.path} again (the main folder's version)`)
      return finish(id, inp, gitList, withList({
        status: 'refused', code: 'reservation-ended', id, text: lateWords({ ...d, spans: ordered, branch: sc.branch, hint }, n),
        spans: ordered.map((s) => spanOut(s, n)), instead: [`read ${d.path} again (the main folder's version)`, ...(spans.length ? ['bring your copy up to date with the main version'] : []), 'submit again']
      }))
    }
    const notYours = (d: Decision & { ok: false }): SubmitOutcome => {
      if (d.why === 'ended') return late(d)
      if (d.why === 'held' || d.why === 'hold') {
        return finish(id, inp, gitList, withList({
          status: 'refused', code: 'file-reserved', id, text: `${refusalWords(d, n, { askerProject: who.project, tools: true })}\nThen submit again. Nothing was applied.`,
          holder: whoWords({ outside: false, placeholder: false, role: (d.holder.role as 'helper' | 'orchestrator') ?? 'helper', engine: d.holder.engine ?? null, job: d.holder.job ?? null, task: d.holder.task ?? null, taskTitle: d.holder.title ?? null, author: null, commits: [], agents: [d.holder.agent] }, n),
          instead: ['call files_reserve with wait: true, then submit again', 'do something else first; you will be told when it is free']
        }))
      }
      return finish(id, inp, gitList, withList({ status: 'refused', code: 'unavailable', id, text: `${refusalWords(d, n, { askerProject: who.project, tools: true })} Nothing was applied.` }))
    }
    c.reserve.sweepAll(at) // whatever is due ends first (an idle holder, a hold run out)
    const mine = new Set(rels.filter((rel) => c.reserve.holds(who, scope, rel, at)))
    // C5: Evani.App's own submission of a task that has ended (its copy's leftovers, design 7.1) holds no reservation (they
    // ended with the task) and can't be late; a file someone else holds still refuses it, and every other check stands.
    for (const rel of rels) {
      if (mine.has(rel) || inp.final) continue
      const was = lateOf(scope, rel, who.agent)
      if (was) return late({ path: rel, ...was })
    }
    for (const rel of rels) {
      if (mine.has(rel)) continue
      const h = c.reserve.holderOf(scope, rel, at)
      if (h && inp.final && h.agent !== who.agent && !(!!who.task && h.task === who.task)) {
        return finish(id, inp, gitList, withList({ status: 'refused', code: 'file-reserved', id, text: `${rel} is being changed by ${holderWords(h, n, who.project)} now, so this task's work couldn't join yet. Nothing was applied; Evani.App submits it again once the file is free.` }))
      }
      if (h && !inp.final && h.agent !== who.agent && !(h.state === 'task-hold' && !!who.task && h.task === who.task)) {
        const d = c.reserve.decide(who, scope, [rel], { at, known: () => true }) // queued: told when it's free
        if (!d.ok) return notYours(d)
        mine.add(rel) // it came free this very moment: it is the helper's now
      }
    }

    // 4. No newer revision overwritten: every change since the copy's base, never only the newest. A file that holds now
    // exactly what the copy started from passes although changes came and went.
    const newer: SubmitSpan[] = []
    for (const x of changed) {
      const f = c.fileRow(scope, x.path)
      const was = blobsAt.get(x.path) ?? null
      if (f && (was === null ? !!f.deleted : !f.deleted && f.hash === was)) continue
      if (!f && was === null) continue // a new file nobody else made meanwhile
      const s = baseSpan(x.path)
      if (s) newer.push(s)
    }
    if (newer.length) {
      return finish(id, inp, gitList, withList({ status: 'refused', code: 'newer-revision', id, text: newerWords(newer, { branch: sc.branch }, n), spans: newer.map((s) => spanOut(s, n)), instead: ['bring your copy up to date with the main version (git merge in your copy)', 'reconcile, commit, then submit again'] }))
    }

    // 6. Dependencies: every change since the version it relied on (or the one it said it checked up to), not only the
    // newest; a file byte for byte what it relied on (its changes undid each other) is information only.
    const review: SubmitSpan[] = []
    const info: string[] = []
    for (const r of relied) {
      const from0 = r.pos ?? c.lastRead(scope, who.agent, r.path) ?? basePos.get(r.path)!
      const fromWhat: KnownFrom = r.pos ? 'relied' : c.lastRead(scope, who.agent, r.path) ? 'read' : 'base'
      let from = from0
      let what: KnownFrom = fromWhat
      for (const rv of manifest.reviewed) if (rv.path === r.path && c.later(c.fullPos(scope, r.path, rv.pos), c.fullPos(scope, r.path, from))) { from = rv.pos; what = 'reviewed' }
      const items = othersSince(scope, r.path, from, who)
      if (!items.length) continue
      const f = c.fileRow(scope, r.path)
      const had = c.hashAt(scope, r.path, from)
      const nowHash = f ? (f.deleted ? 'none' : f.hash) : 'none'
      if (had !== null && had === nowHash) {
        info.push(`${r.path}: ${items.length} change${items.length === 1 ? '' : 's'} since r${posLabel(shownPos(scope, r.path, from))} put it back byte for byte to what you relied on, so it wasn't sent back.`)
        continue
      }
      review.push(spanOf(scope, r.path, from, what, items, r.interfaces ?? []))
    }
    if (review.length) {
      return finish(id, inp, gitList, withList({ status: 'refused', code: 'review', id, text: reviewWords(review, n), spans: review.map((s) => spanOut(s, n)), info, instead: ['check your change still fits', `submit again with reviewed: [${review.map((s) => `"${s.path}@${posLabel(s.now)}"`).join(', ')}]`] }))
    }
    // Files it read in the main folder (but didn't declare) that changed since: information only.
    const declared = new Set([...rels, ...relied.map((r) => r.path)])
    for (const rd of q('SELECT path, rev, step FROM reads WHERE scope = ? AND agent = ? LIMIT 200').all(scope, who.agent) as Row[]) {
      if (info.length >= 6 || declared.has(String(rd.path))) continue
      const items = othersSince(scope, String(rd.path), { rev: Number(rd.rev), step: Number(rd.step) }, who)
      if (items.length) info.push(`${rd.path} (you read r${posLabel(shownPos(scope, String(rd.path), { rev: Number(rd.rev), step: Number(rd.step) }))}, you didn't say you rely on it) changed ${items.length} time${items.length === 1 ? '' : 's'} since: files_changes ${rd.path} lists them.`)
    }

    // 7. Combine: git's own three-way merge, writing nothing anywhere but objects.
    const mt = await c.git(sc.root, ['merge-tree', '--write-tree', '--name-only', '--no-messages', '--merge-base', base, snap, cp.head])
    const mtLines = mt.stdout.split('\n').map((l) => l.trim()).filter(Boolean)
    if (mt.code === 1) {
      const conflicts = mtLines.slice(1)
      return finish(id, inp, gitList, withList({ status: 'refused', code: 'reconcile', id, text: reconcileWords(conflicts, { branch: sc.branch }), conflicts, instead: ['bring your copy up to date with the main version and resolve the clash there', 'submit again'] }))
    }
    if (mt.code !== 0 || !/^[0-9a-f]{40,64}$/.test(mtLines[0] ?? '')) return finish(id, inp, gitList, withList({ status: 'refused', code: 'unavailable', id, text: `git could not combine your change right now (${clip(mt.stderr || mt.stdout, 160)}). Nothing was applied; submit again in a moment.` }))
    const tree = mtLines[0]

    // 8. The main folder is ready: git isn't busy there, the change set's files are clean and can be written.
    const gitDir = await absGit(sc.root, '--absolute-git-dir')
    if (gitDir && fs.existsSync(path.join(gitDir, 'index.lock'))) return busy(id, inp, cp, path.join(gitDir, 'index.lock'))
    const dirty = parseStatus((await c.git(sc.root, ['status', '--porcelain=v2', '-z', '--untracked-files=all', '--', ...rels])).stdout)
    if (dirty.length) {
      // An edit that landed after step 2: taken in now, and refused as a newer revision with every change since.
      await c.scanNow(scope)
      const spans = rels.map(baseSpan).filter((s): s is SubmitSpan => !!s)
      return finish(id, inp, gitList, withList({ status: 'refused', code: 'newer-revision', id, text: spans.length ? newerWords(spans, { branch: sc.branch }, n) : `Not accepted: ${dirty.map((d) => d.path).slice(0, 6).join(', ')} ${dirty.length === 1 ? 'has' : 'have'} edits in the main folder that aren't committed. Nothing was applied; submit again once they are settled.`, ...(spans.length ? { spans: spans.map((s) => spanOut(s, n)) } : {}) }))
    }
    if (process.platform === 'win32') {
      for (const x of changed) {
        const abs = path.join(sc.root, x.path)
        if (!x.oldBlob || !fs.existsSync(abs)) continue
        try { fs.closeSync(fs.openSync(abs, 'r+')) } catch (e) { if (/EBUSY|EPERM|EACCES/.test(String((e as NodeJS.ErrnoException).code ?? ''))) return busy(id, inp, cp) }
      }
    }
    // 3, taken: every changed file is the helper's now (20 at a time, each set all or nothing; its copy's base stands for
    // the read: step 4 was the guard), with the fence it carries ...
    const fences = new Map<string, number>()
    for (let i = 0; i < rels.length && !inp.final; i += RESERVE_MAX) {
      const d = c.reserve.decide(who, scope, rels.slice(i, i + RESERVE_MAX), { at, known: () => true })
      if (!d.ok) return notYours(d)
      for (const g of d.granted) fences.set(g.path, g.fence)
      for (const rel of d.had) fences.set(rel, c.reserve.holderOf(scope, rel)?.fence ?? 0)
    }
    // ... checked once more right before anything is written (design 7.2 step 3: the calls C2 left for it).
    for (const rel of inp.final ? [] : rels) {
      const fc = c.reserve.fenceCheck(scope, rel, who.agent, fences.get(rel) ?? -1)
      if (!fc.ok) {
        const spans = [baseSpan(rel)].filter((s): s is SubmitSpan => !!s)
        return finish(id, inp, gitList, withList({ status: 'refused', code: 'reservation-ended', id, text: lateWords({ path: rel, fence: fences.get(rel) ?? 0, endedAt: fc.endedAt ?? c.now(), endedWhy: fc.endedWhy ?? fc.why, spans, branch: sc.branch, hint: readHint(rel, { codex: inp.codex, platform: inp.platform }).replace(/^Read it again/, `Read ${rel} again (the main folder's version)`) }, n), spans: spans.map((s) => spanOut(s, n)) }))
      }
    }

    // ---- 7.3 Applying: one change set, one snapshot ----
    const main = snap
    const applyNow = async (): Promise<SubmitOutcome> => {
    const snap = main
    // Where each file's step will land (the next step of this task's open change, or the first of a new one), for the
    // trailers; nothing else writes a change set in this folder meanwhile (the step hooks' look waits, design 7.3).
    const key = taskKey(who)
    const predicted = new Map<string, Position>()
    for (const rel of rels) {
      const f = c.fileRow(scope, rel)
      const open = f && Number(f.step) > 0 ? c.entryRow(scope, rel, Number(f.rev)) : undefined
      const same = !!open && open.state === 'open' && String(open.task_key) === key
      predicted.set(rel, same ? { rev: Number(f!.rev), step: Number(f!.step) + 1 } : { rev: Number(f?.rev ?? 0) + 1, step: 1 })
    }
    const seq = Number((q('SELECT seq FROM scopes WHERE id = ?').get(scope) as Row).seq) + 1
    const facts = await c.hunkFacts(scope, changed.filter((x) => x.oldBlob && x.newBlob).map((x) => x.path), [base, cp.head])
    const lineOf = (rel: string): { summary: string; interfaces: string[]; note: string | null } => {
      const note = manifest.fileNotes.find((f) => f.path === rel)
      const fact = facts.get(rel)
      const x = changed.find((y) => y.path === rel)!
      const created = !x.oldBlob
      const names = mergeInterfaces([note?.interfaces ?? [], fact?.interfaces ?? (created ? [] : [])]).names
      const summary = clip(note?.note || (manifest.effects ? `${manifest.summary} — ${manifest.effects}` : manifest.summary) || (created ? 'new file' : !x.newBlob ? 'deleted' : 'changed'), SUBMIT_TEXT_MAX)
      return { summary, interfaces: names, note: note?.note ?? null }
    }
    const label = (who.task && n.task?.(who.task)) || (who.job && n.job?.(who.job)) || who.agent
    const trailers = formatTrailers({
      changeSet: `C${seq}`, submission: id, job: { label: label.replace(/\s+/g, '_'), ...(who.job ? { jobId: who.job } : {}), ...(who.task ? { taskId: who.task } : {}) },
      files: rels.map((rel) => ({ path: rel, pos: predicted.get(rel)!, summary: lineOf(rel).summary, interfaces: lineOf(rel).interfaces }))
    })
    const message = `${manifest.summary || 'Changes from a helper'}\n\n${manifest.effects ? `${manifest.effects}\n\n` : ''}${trailers}\n`
    const ct = await c.git(sc.root, ['commit-tree', tree, '-p', snap, '-p', cp.head, '-F', '-'], { input: message })
    const newCommit = ct.stdout.trim()
    if (ct.code !== 0 || !/^[0-9a-f]{40,64}$/.test(newCommit)) {
      c.applying(scope, null)
      return finish(id, inp, gitList, withList({ status: 'refused', code: 'unavailable', id, text: `git could not write the change set (${clip(ct.stderr, 160)}). Nothing was applied; submit again in a moment.` }))
    }
    setState(id, 'prepared', { oldCommit: snap, newCommit, base })
    c.faultPoint?.('accept-prepared')
    // Move the main version, only if nobody moved it first.
    const ur = await c.git(sc.root, ['update-ref', `refs/heads/${sc.branch}`, newCommit, snap])
    if (ur.code !== 0) {
      c.applying(scope, null)
      setState(id, 'received')
      if (/but expected|is at/.test(ur.stderr) && attempt < MOVE_TRIES) return decide(id, inp, cp, attempt + 1) // the branch moved: take it in, decide again
      if (BUSY.test(ur.stderr)) return busy(id, inp, cp)
      return finish(id, inp, gitList, withList({ status: 'refused', code: 'unavailable', id, text: `The main version moved while your change was being joined, more than ${MOVE_TRIES} times. Nothing was applied; submit again.` }))
    }
    setState(id, 'moved')
    c.faultPoint?.('accept-moved')
    const folder = await bringFolder(sc.root, snap, newCommit)
    if (!folder.ok) {
      // The previous snapshot stays: the branch is put back; a hand edit at the last moment is kept and taken in.
      await c.git(sc.root, ['update-ref', `refs/heads/${sc.branch}`, snap, newCommit])
      c.applying(scope, null)
      setState(id, 'received')
      if (folder.busy) return busy(id, inp, cp)
      await c.scanNow(scope)
      const spans = rels.map(baseSpan).filter((s): s is SubmitSpan => !!s)
      return finish(id, inp, gitList, withList({ status: 'refused', code: 'newer-revision', id, text: spans.length ? newerWords(spans, { branch: sc.branch }, n) : `Not accepted: the main folder changed while your change was being joined (${clip(folder.why, 160)}). Nothing was applied: the main version is as it was. Submit again.`, ...(spans.length ? { spans: spans.map((s) => spanOut(s, n)) } : {}) }))
    }
    c.faultPoint?.('accept-folder')
    const outcome = await recordAccepted(id, scope, sc.root, { who, manifest, rels, changed, snap, newCommit, base, seq, predicted, lineOf, info, gitList, yourList, listInfo })
    c.faultPoint?.('accept-recorded')
    tellAccepted(id, scope, who, rels, outcome)
    return outcome
    }
    // The files being written: a Read or an edit of one waits for it (well under a second), and the step hooks' own
    // look registers nothing in this folder meanwhile (design 7.3 step 3).
    // A close of Evani.App waits for this short git move (bounded), and none begins while it closes: then it is a busy
    // folder's wait, which carries on by itself.
    const ends = c.moving ? c.moving(sc.root) : () => {}
    if (ends === null) return busy(id, inp, cp)
    c.applying(scope, rels)
    try {
      return await applyNow()
    } finally {
      c.applying(scope, null)
      ends()
    }
  }

  // read-tree -m -u: only the change set's files are written; unrelated local edits stay (git's two-tree rule); a file
  // with an unsaved edit is refused and kept.
  async function bringFolder(root: string, from: string, to: string): Promise<{ ok: true } | { ok: false; busy: boolean; why: string }> {
    await c.git(root, ['update-index', '-q', '--refresh'])
    const r = await c.git(root, ['read-tree', '-m', '-u', from, to])
    if (r.code === 0) return { ok: true }
    const why = r.stderr || r.stdout
    return { ok: false, busy: BUSY.test(why) && !/not uptodate/i.test(why), why }
  }

  // Phase 4, one transaction: the change set, one step per file, the snapshot, the reservations ended "accepted".
  async function recordAccepted(id: string, scope: number, root: string, o: { who: Who; manifest: Manifest; rels: string[]; changed: { path: string; newBlob: string | null; oldBlob: string | null }[]; snap: string; newCommit: string; base: string; seq: number; predicted: Map<string, Position>; lineOf: (rel: string) => { summary: string; interfaces: string[]; note: string | null }; info: string[]; gitList: string[]; yourList: { missing: string[]; extra: string[] } | null; listInfo: string | null }): Promise<SubmitOutcome> {
    const blobs = parseLsFiles((await c.git(root, ['ls-tree', '-r', '-z', o.newCommit, '--', ...o.rels])).stdout)
    const stamps = new Map<string, string | null>()
    for (const rel of o.rels) { try { stamps.set(rel, stampOf(fs.statSync(path.join(root, rel)))) } catch { stamps.set(rel, null) } }
    const at = c.now()
    const files: { path: string; pos: Position }[] = []
    let outcome!: SubmitOutcome
    c.setSync(true)
    try {
      c.tx(() => {
        const cur = Number((q('SELECT seq FROM scopes WHERE id = ?').get(scope) as Row).seq)
        const seq = cur + 1 === o.seq ? o.seq : cur + 1
        if (seq !== o.seq) c.log(`file record: acceptance ${id} took change set C${seq}, its trailers say C${o.seq}`)
        c.newChangeSet(scope, { kind: 'accepted', who: o.who, commit: o.newCommit, parent: o.snap, summary: o.manifest.summary, at, seq })
        q('UPDATE changes SET submission = ?, effects = ? WHERE scope = ? AND seq = ?').run(id, o.manifest.effects || null, scope, seq)
        for (const rel of o.rels) {
          const blob = blobs.get(rel) ?? null
          const line = o.lineOf(rel)
          const p = c.record(scope, rel, { who: o.who, kind: 'accepted', hash: blob, deleted: !blob, stamp: blob ? stamps.get(rel) ?? null : null, summary: line.summary, interfaces: line.interfaces, commit: o.newCommit, seq, at })
          if (line.note) q('UPDATE file_changes SET own_note = ? WHERE scope = ? AND path = ? AND rev = ?').run(line.note, scope, rel, p.rev)
          q('UPDATE files SET dirty = 0 WHERE scope = ? AND path = ?').run(scope, rel)
          const want = o.predicted.get(rel)!
          if (p.rev !== want.rev || p.step !== want.step) c.log(`file record: acceptance ${id}: ${rel} landed at r${posLabel(p)}, its trailer says r${posLabel(want)}`)
          files.push({ path: rel, pos: { rev: p.rev, step: p.step } })
        }
        q('UPDATE scopes SET snapshot = ? WHERE id = ?').run(o.newCommit, scope)
        c.reserve.release(o.who, scope, o.rels, 'accepted', at)
        outcome = {
          status: 'done', code: 'accepted', id, changeSet: `C${seq}`, commit: o.newCommit, files: files.map((f) => ({ path: f.path, pos: posLabel(f.pos) })),
          text: acceptedWords({ changeSet: `C${seq}`, commit: o.newCommit, files, info: [...o.info, ...(o.listInfo ? [o.listInfo] : [])] }), changed: o.gitList,
          ...(o.yourList && o.listInfo ? { yourList: o.yourList } : {}), ...(o.info.length || o.listInfo ? { info: [...o.info, ...(o.listInfo ? [o.listInfo] : [])] } : {})
        }
        q("UPDATE submissions SET state = 'recorded', outcome = ?, updated_at = ? WHERE id = ?").run(JSON.stringify(outcome), at, id)
      })
    } finally {
      c.setSync(false)
    }
    return outcome
  }

  function tellAccepted(id: string, scope: number, who: Who, rels: string[], outcome: SubmitOutcome): void {
    try {
      c.event?.({ kind: 'files.accepted', scope, who, paths: rels, submission: id, ...(outcome.changeSet ? { changeSet: outcome.changeSet } : {}), at: c.now() })
    } catch { /* the timeline never gets in the way */ }
    setState(id, 'done')
  }

  // A refusal (or review): saved as this attempt's answer (a later submission of the same id is decided again: nothing
  // was applied), on the job's timeline once per answer.
  function finish(id: string, inp: SubmitInput, paths: readonly string[], o: SubmitOutcome): SubmitOutcome {
    const prior = rowOf(id)
    const had = parse<SubmitOutcome | null>(prior?.outcome, null)
    setState(id, 'refused', { outcome: o })
    if (o.status === 'refused' && (had?.code !== o.code || had?.text !== o.text)) {
      try { c.event?.({ kind: 'files.returned', scope: inp.scope, who: inp.who, paths: [...paths], submission: id, reason: o.text.split('\n')[0], at: c.now() }) } catch { /* never in the way */ }
    }
    return o
  }

  function repeatOf(r: Row): SubmitOutcome {
    const o = parse<SubmitOutcome | null>(r.outcome, null)
    if (!o) return { status: 'done', code: 'accepted', id: String(r.id), text: 'Already accepted (this same submission was sent again; nothing was applied twice).', repeat: true }
    return { ...o, repeat: true, text: `Already accepted (this same submission was sent again; nothing was applied twice). ${o.text}` }
  }

  // ---- A busy main folder: a wait that carries on by itself (FILES-103, a Stage 5 wait "slot: main-folder") ----

  const busySignal = (id: string): SubmitOutcome => ({ status: 'waiting', code: 'main-folder', id, text: waitingWords(), instead: ['carry on with other work; you are told at your next step'] })
  // What it waits on: git's index lock (watched with a stat, cheap), or a file open in another program (no lock to watch:
  // decided again now and then).
  const busyOn = new Map<string, string | null>()
  function busy(id: string, inp: SubmitInput, _cp: CopyAt, lock: string | null = null): SubmitOutcome {
    c.applying(inp.scope, null)
    busyOn.set(id, lock)
    if (busyOn.size > 500) for (const k of [...busyOn.keys()].slice(0, 250)) busyOn.delete(k)
    setState(id, 'waiting')
    return busySignal(id)
  }
  // Until the lock is gone (looked at every `pollMs`), or `slowMs` when there is none to watch; false when `until` passed.
  async function whileBusy(id: string, until: number, pollMs: number, slowMs: number): Promise<boolean> {
    const lock = busyOn.get(id) ?? null
    const sleep = (ms: number) => new Promise((res) => { const t = setTimeout(res, ms); t.unref?.() })
    if (!lock) { await sleep(Math.min(slowMs, Math.max(0, until - Date.now()))); return Date.now() < until }
    while (fs.existsSync(lock)) {
      if (Date.now() >= until) return false
      await sleep(pollMs)
    }
    return true
  }

  function carryOn(id: string, inp: SubmitInput, cp: CopyAt): void {
    if (waiting.has(id)) return
    const w = { id, agent: inp.who.agent, timer: null as NodeJS.Timeout | null, stopped: false }
    waiting.set(id, w)
    c.waitChanged?.([inp.who.agent])
    const again = (): void => {
      w.timer = setTimeout(() => {
        void whileBusy(id, Date.now() + 60_000, 1000, 5000).then(async (free) => {
          if (w.stopped) return
          if (!free) { again(); return }
          const o = await c.enqueue(inp.scope, () => decide(id, inp, cp), 'accept')
          if (w.stopped) return
          if (!o || o.code === 'main-folder') { if (waiting.get(id) === w) again(); return }
          waiting.delete(id)
          c.waitChanged?.([inp.who.agent])
          tell(inp.who.agent, o.status === 'done' ? `[Evani.App · files] The main folder was free again: ${o.text}` : `[Evani.App · files] Your submission ${id} was decided once the main folder was free: ${o.text}`)
        })
      }, 250)
      w.timer.unref?.()
    }
    again()
  }

  // ---- Start-up: an acceptance a crash left half done is finished or undone (design 7.5, FILES-102) ----

  async function recoverOne(r: Row): Promise<void> {
    const scope = Number(r.scope)
    const sc = c.scopeRoot(scope)
    const m = parse<Manifest | null>(r.manifest, null)
    if (!sc || !m) return
    const state = String(r.state)
    const old = r.old_commit ? String(r.old_commit) : null
    const neu = r.new_commit ? String(r.new_commit) : null
    const inp: SubmitInput = { who: m.who, scope, head: m.head, summary: m.summary, effects: m.effects, reliesOn: m.reliesOn, fileNotes: m.fileNotes, reviewed: m.reviewed, changed: m.changed, ...(m.codex ? { codex: true } : {}), ...(m.platform ? { platform: m.platform } : {}), ...(m.final ? { final: true } : {}) }
    const cp: CopyAt = { head: m.head, copyRoot: m.copy }
    if (state === 'recorded') {
      tellAccepted(String(r.id), scope, m.who, parse<SubmitOutcome | null>(r.outcome, null)?.files?.map((f) => f.path) ?? [], parse<SubmitOutcome>(r.outcome, { status: 'done', code: 'accepted', id: String(r.id), text: '' }))
      return
    }
    const branchAt = await rev(sc.root, `refs/heads/${sc.branch}`)
    const moved = !!neu && !!branchAt && (branchAt === neu || (await c.git(sc.root, ['merge-base', '--is-ancestor', neu, branchAt])).code === 0)
    if ((state === 'prepared' || state === 'moved') && moved && old && neu) {
      // The main version had moved: finish (bring the folder along, record, tell).
      const base = r.base ? String(r.base) : (await c.git(sc.root, ['merge-base', old, m.head])).stdout.trim()
      const raw = parseRaw((await c.git(sc.root, ['diff', '-z', '--raw', '--no-abbrev', '--no-renames', old, neu])).stdout).filter((x) => c.kept(sc.root, x.path))
      const rels = raw.map((x) => x.path)
      c.applying(scope, rels)
      try {
        if (branchAt === neu) {
          const folder = await bringFolder(sc.root, old, neu)
          if (!folder.ok) {
            await c.git(sc.root, ['update-ref', `refs/heads/${sc.branch}`, old, neu])
            setState(String(r.id), 'received')
            c.log(`file record: acceptance ${r.id} undone at start-up (${clip(folder.why, 120)})`)
            return
          }
        }
        // The trailers already name where each step goes; the record follows them.
        const body = (await c.git(sc.root, ['log', '-1', '--format=%B', neu])).stdout
        const seqMatch = /Evani-Change-Set:\s*C(\d+)/.exec(body)
        const predicted = new Map<string, Position>()
        for (const rel of rels) {
          const f = c.fileRow(scope, rel)
          const open = f && Number(f.step) > 0 ? c.entryRow(scope, rel, Number(f.rev)) : undefined
          const same = !!open && open.state === 'open' && String(open.task_key) === taskKey(m.who)
          predicted.set(rel, same ? { rev: Number(f!.rev), step: Number(f!.step) + 1 } : { rev: Number(f?.rev ?? 0) + 1, step: 1 })
        }
        const facts = await c.hunkFacts(scope, raw.filter((x) => x.oldBlob && x.newBlob).map((x) => x.path), [base || old, m.head])
        const lineOf = (rel: string) => {
          const note = m.fileNotes.find((f) => f.path === rel)
          return { summary: clip(note?.note || (m.effects ? `${m.summary} — ${m.effects}` : m.summary) || 'changed', SUBMIT_TEXT_MAX), interfaces: mergeInterfaces([note?.interfaces ?? [], facts.get(rel)?.interfaces ?? []]).names, note: note?.note ?? null }
        }
        const seq = seqMatch ? Number(seqMatch[1]) : Number((q('SELECT seq FROM scopes WHERE id = ?').get(scope) as Row).seq) + 1
        const outcome = await recordAccepted(String(r.id), scope, sc.root, { who: m.who, manifest: m, rels, changed: raw, snap: old, newCommit: neu, base: base || old, seq, predicted, lineOf, info: [], gitList: rels, yourList: null, listInfo: null })
        tellAccepted(String(r.id), scope, m.who, rels, outcome)
        tell(m.who.agent, `[Evani.App · files] Your submission ${r.id} was finished when Evani.App started again: ${outcome.text}`)
        c.log(`file record: acceptance ${r.id} finished at start-up`)
      } finally {
        c.applying(scope, null)
      }
      return
    }
    // The main version never moved (or was put back): nothing happened; decided again from the start.
    setState(String(r.id), 'received')
    const o = await decide(String(r.id), inp, cp)
    if (o.code === 'main-folder') { carryOn(String(r.id), inp, cp); return }
    tell(m.who.agent, `[Evani.App · files] Your submission ${r.id} was decided again when Evani.App started: ${o.text}`)
  }

  // ---- The shadow (files.accept "shadow"): a hand merge compared with what the desk would have decided ----

  async function judgeHandMerge(scope: number, commit: string, first: string, second: string): Promise<void> {
    const sc = c.scopeRoot(scope)
    if (!sc) return
    try {
      const base = (await c.git(sc.root, ['merge-base', first, second])).stdout.trim()
      if (!base) return
      const raw = parseRaw((await c.git(sc.root, ['diff', '-z', '--raw', '--no-abbrev', '--no-renames', base, second])).stdout).filter((x) => c.kept(sc.root, x.path))
      if (!raw.length) return
      const blobs = parseLsFiles((await c.git(sc.root, ['ls-tree', '-r', '-z', base, '--', ...raw.map((x) => x.path)])).stdout)
      let changes = 0
      const stale: string[] = []
      for (const x of raw) {
        const f = c.fileRow(scope, x.path)
        const was = blobs.get(x.path) ?? null
        if (f && (was === null ? !!f.deleted : !f.deleted && f.hash === was)) continue
        if (!f && was === null) continue
        const items = c.since(scope, x.path, posOfBlob(scope, x.path, was))
        if (items.length) { changes += items.length; stale.push(x.path) }
      }
      let would: string = stale.length ? 'refused' : 'accepted'
      let why: string | null = stale.length ? 'newer-revision' : null
      if (!stale.length) {
        const mt = await c.git(sc.root, ['merge-tree', '--write-tree', '--name-only', '--no-messages', '--merge-base', base, first, second])
        if (mt.code === 1) { would = 'refused'; why = 'reconcile' }
      }
      c.shadow?.({ step: 'accept', today: 'merged by hand', would, ...(why ? { why } : {}), files: raw.length, ...(stale.length ? { stale: stale.slice(0, 20), changes } : {}), commit: commit.slice(0, 12) })
    } catch (e) {
      c.log(`file record: hand merge not compared (${clip(String(e), 120)})`)
    }
  }

  return {
    // files_submit (design 7.1): the checks, then one change set, or the reason why not. Never throws.
    async submit(inp: SubmitInput): Promise<SubmitOutcome> {
      const fallback = (text: string): SubmitOutcome => ({ status: 'refused', code: 'unavailable', id: inp.id ?? 'submission', text })
      if (c.readOnly()) return fallback('The shared file record is read only right now (a newer version of Evani.App keeps it), so nothing can join through it. Nothing was applied.')
      if (!c.scopeRoot(inp.scope)) return fallback('Evani.App keeps no record of this folder yet. Nothing was applied.')
      try {
        const cp = await copyOf(inp.scope, inp)
        if ('refused' in cp) return cp.refused
        const id = clip(inp.id?.trim() || `sub-${(inp.who.task ?? inp.who.agent).replace(/[^\w.-]+/g, '_')}-${cp.head.slice(0, 12)}`, 120)
        const prior = rowOf(id)
        if (prior && ACCEPTED.has(String(prior.state))) return repeatOf(prior)
        if (waiting.has(id)) return busySignal(id)
        const until = Date.now() + (inp.waitMs ?? MAIN_FOLDER_WAIT_MS)
        for (;;) {
          const o = await c.enqueue(inp.scope, () => decide(id, inp, cp), 'accept')
          if (!o) return fallback('The shared file record could not decide your submission right now. Nothing was applied; submit again in a moment.')
          if (o.code !== 'main-folder') return o
          // Waiting in the call (a stat of git's lock now and then, no git run), then carrying on by itself.
          if (!(await whileBusy(id, until, MAIN_FOLDER_POLL_MS, 2000))) { carryOn(id, inp, cp); return o }
        }
      } catch (e) {
        c.log(`file record: submission failed (${clip(String((e as Error)?.message ?? e), 160)})`)
        return fallback('The shared file record could not decide your submission right now. Nothing was applied; submit again in a moment.')
      }
    },
    // At start-up (and before a folder's first submission): every acceptance a crash left half done.
    async recover(): Promise<number> {
      if (c.readOnly()) return 0
      const rows = q("SELECT * FROM submissions WHERE state IN ('prepared', 'moved', 'recorded', 'waiting') ORDER BY at").all() as Row[]
      // Queued at once, each on its folder's queue, so they come before any scan or new submission there.
      await Promise.all(rows.map((r) => c.enqueue(Number(r.scope), () => recoverOne(r), 'accept recovery')))
      return rows.length
    },
    judgeHandMerge,
    // A submission's saved state and answer (tests, support, files_status later).
    submission(id: string): { state: string; outcome: SubmitOutcome | null; oldCommit: string | null; newCommit: string | null } | null {
      const r = rowOf(id)
      return r ? { state: String(r.state), outcome: parse<SubmitOutcome | null>(r.outcome, null), oldCommit: r.old_commit ?? null, newCommit: r.new_commit ?? null } : null
    },
    // S1: does this helper wait for the main folder (a submission carrying on by itself)?
    waitsForFolder: (agent: string): boolean => [...waiting.values()].some((w) => w.agent === agent),
    // What a helper is told at its next step (a submission decided while it was doing something else).
    news(agent: string): { ids: number[]; text: string | null } {
      const list = news.get(agent) ?? []
      return { ids: list.map((x) => x.id), text: list.length ? list.map((x) => x.text).join('\n') : null }
    },
    told(agent: string, ids: readonly number[]): void {
      const gone = new Set(ids)
      const left = (news.get(agent) ?? []).filter((x) => !gone.has(x.id))
      if (left.length) news.set(agent, left)
      else news.delete(agent)
    },
    stop(): void {
      for (const w of waiting.values()) { w.stopped = true; if (w.timer) clearTimeout(w.timer) }
      waiting.clear()
    },
    // Tests: a file's position at a commit's content (the copy's base).
    posOfBlob
  }
}
