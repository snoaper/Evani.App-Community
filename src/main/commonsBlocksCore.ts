// Evani.commons: one block state for the owner's whole account (docs/as-account-blocks.md; the owner, 2026-11-19: "work on
// these tree items should be common in the tree across my account, meaning when i start a new pc it takes what is already
// uploaded to evani.app website but it also take the work that i am working on if any").
//
// Before this, a block belonged for good to the project whose Workshop had a column for it (commonsAssetStateCore.ts treeView):
// a column that stopped (max rounds, goal reached) kept every other project out of the block for ever ("apex has to carry it
// on"). Now a block has a holder and a lease, the same for every project on this PC and every linked PC:
//
//   - ACTIVE: the holder's column is working (a round running or queued) and its tab copy is alive (it renews the lease every
//     minute while it works; a helper of its project working counts too). Nobody else writes to it: a second run waits, and
//     picks the work up once it finishes. A fresh grant (an adoption or a claim just made) counts as active for GRANT_MS, so
//     the new holder has time to start its author.
//   - EXPIRED: the column still says working, but nothing has renewed the lease for LEASE_MS (a crash, a hung tab, a PC that
//     went away). Treated as idle, and the handover says so.
//   - IDLE: goal reached, max rounds, stopped, never started. Any project may pick it up at once (the owner's choice: without
//     asking the holder first), starting from that column's latest work: its rounds, scores, reviews, notes, model and the
//     git branch its author committed to.
//
// A pick-up (adopt) never writes to the old column or its project: the handover is recorded here (holds: who holds each block
// and every handover), the old column is shown as "handed over to <project>" from this record, and its board, files and
// branches stay exactly as they are. The new column is made by the asking tab from the payload this file builds.
//
// Linked PCs (docs/sync-with.md, the same Evani.Link channel and checks as docs/job-handoff.md): each PC sends a snapshot of its
// own boards' blocks, holds and pick-up payloads to the PCs it is synced with (same Evani account); a snapshot received is kept
// under remote and merged into the tree, so a fresh PC sees finished and in-progress blocks before it works on anything.
// Taking a block a linked PC holds is an exchange, as a job handoff is: this PC asks, the holder PC checks its own lease and
// answers "granted" (recording the handover first: from then on it never writes to that block) or "refused" (it is working
// on it). A holder PC that has not been heard from for LEASE_MS can't refuse: its last snapshot's payload is used and the
// handover says "expired". Published work comes from the account's library copy on this PC (commonsLiveCore.ts), as before.
// Electron-free; tests: tests/commonsAccountBlocks.test.mjs.

import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { atomicRenameSync } from './atomicRenameCore'
import { assetId, boardState, canonStyle, slug } from './commonsGlobalCore'
import { treeView, trustedBestRound, type TreeBlockState, type TreeOptions, type TreeState } from './commonsAssetStateCore'

export const BLOCKS_FILE = 'block-holds.json'
export const LEASE_MS = 20 * 60_000 // a working column whose lease nothing renewed for this long has expired
export const GRANT_MS = 10 * 60_000 // a new holder's time to start its author before its lease needs its column working
export const SNAP_EVERY_MS = 2 * 60_000 // a snapshot to each linked PC at least this often (and soon after a change)
export const ASK_TIMEOUT_MS = 2 * 60_000 // a linked holder PC that doesn't answer a pick-up within this is asked again
const MAX_HANDOVERS = 20
const MAX_ROUNDS = 24
const TEXT = 400
const WORK_STATES = new Set(['running', 'queued'])
const REMOTE_PREFIX = 'pc:'

type Obj = Record<string, any> // eslint-disable-line @typescript-eslint/no-explicit-any
const isObj = (v: unknown): v is Obj => !!v && typeof v === 'object' && !Array.isArray(v)
const str = (v: unknown, max = 200): string => (typeof v === 'string' ? v.slice(0, max) : '')
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null)
const listOf = (v: unknown): Obj[] => (Array.isArray(v) ? v.filter(isObj) : [])
const texts = (v: unknown, n = 12): string[] | undefined => (Array.isArray(v) ? v.map((x) => str(x, TEXT)).filter(Boolean).slice(0, n) : undefined)

// Who works on a block: a column of one project's board on one PC.
export interface BlockWho {
  pc: string // the PC's Evani.Link id ('' when this PC has none: no link set up)
  pcName?: string
  board: string // the board id (commonsAssetStateCore.ts: 'shared' or the project's folder id)
  project: string // the project's name
  col: number
}
export interface BlockHandover {
  at: number
  why: 'idle' | 'expired'
  from: BlockWho & { st: string; rounds: number; score: number | null }
  to: BlockWho
}
export interface BlockHold {
  asset: string
  holder: BlockWho
  grantAt: number // when it was granted (an adoption or a first claim)
  renewAt: number // when the holder last renewed it
  handovers: BlockHandover[] // oldest first
}
// One round of the old column, as the new one is told about it (no pictures inline: the capture's path only).
export interface AdoptRound {
  n: number
  score: number | null
  wrong?: string[]
  fixes?: string[]
  userNotes?: string[]
  steps?: string[]
  summary?: string
  model?: string // the reviewer's model
  worker?: string
  capture?: string // its capture, a full path on the holder's PC
  commit?: string
  at?: number
}
// What a pick-up carries over: the old column's latest work.
export interface AdoptPayload {
  v: 1
  asset: string
  from: BlockWho
  t: string
  c: string
  n: string
  style: string
  st: string
  final?: string
  stopKind?: string
  agent?: string // the column's helper model
  goal?: number
  rounds: AdoptRound[] // oldest first, the latest MAX_ROUNDS
  roundsTotal: number
  best: { n: number; score: number; model?: string } | null
  work: { repo?: string; branch?: string; branchGlob: string; worktree?: string } // where its author committed
  at: number
}
// A linked PC's own blocks, as it last sent them.
export interface SnapBlock {
  asset: string
  t: string
  c: string
  n: string
  style: string
  board: string
  project: string
  col: number
  st: string
  stopKind?: string
  rounds: number
  lastRound: number | null
  score: number | null
  scoreRound?: number
  scoreAt?: number
  scoreModel?: string
  at: number
  goal: number | null
  gone?: true
  working: boolean // a round is running or queued and its lease is alive there
  aliveAt: number // the last time that PC knew its holder alive
}
export interface PcSnapshot {
  v: 1
  pc: string
  name: string
  at: number
  blocks: SnapBlock[]
  holds: BlockHold[]
  payloads: Record<string, AdoptPayload> // asset -> the pick-up payload of the column that PC holds it with
}
interface Ask {
  id: string
  asset: string
  pc: string // the holder PC asked
  to: BlockWho
  at: number
  answer?: 'granted' | 'refused'
  why?: string
  payload?: AdoptPayload
}
export interface Ledger {
  v: 1
  holds: Record<string, BlockHold>
  remote: Record<string, PcSnapshot>
  asks: Record<string, Ask> // this PC's pick-ups waiting for a linked PC's answer, by asset
}
export const emptyLedger = (): Ledger => ({ v: 1, holds: {}, remote: {}, asks: {} })

// An older or damaged file: what can be read of it (nothing is thrown away that parses).
export function readLedger(raw: unknown): Ledger {
  const out = emptyLedger()
  if (!isObj(raw)) return out
  for (const [k, h] of Object.entries(isObj(raw.holds) ? raw.holds : {})) {
    const hold = readHold(h)
    if (hold && hold.asset === k) out.holds[k] = hold
  }
  for (const [pc, s] of Object.entries(isObj(raw.remote) ? raw.remote : {})) {
    const snap = readSnapshot(s)
    if (snap && snap.pc === pc) out.remote[pc] = snap
  }
  for (const [k, a] of Object.entries(isObj(raw.asks) ? raw.asks : {})) if (isObj(a) && str(a.id) && str(a.pc) && isObj(a.to)) out.asks[k] = a as Ask
  return out
}
function readWho(v: unknown): BlockWho | null {
  if (!isObj(v) || typeof v.board !== 'string' || !v.board) return null
  return { pc: str(v.pc, 100), ...(str(v.pcName, 80) ? { pcName: str(v.pcName, 80) } : {}), board: str(v.board, 100), project: str(v.project, 160), col: num(v.col) ?? -1 }
}
function readHold(v: unknown): BlockHold | null {
  if (!isObj(v) || !str(v.asset, 300)) return null
  const holder = readWho(v.holder)
  if (!holder) return null
  const handovers: BlockHandover[] = []
  for (const h of listOf(v.handovers)) {
    const from = readWho(h.from)
    const to = readWho(h.to)
    if (!from || !to || num(h.at) === null) continue
    handovers.push({ at: h.at, why: h.why === 'expired' ? 'expired' : 'idle', from: { ...from, st: str(h.from.st, 20), rounds: num(h.from.rounds) ?? 0, score: num(h.from.score) }, to })
  }
  return { asset: str(v.asset, 300), holder, grantAt: num(v.grantAt) ?? 0, renewAt: num(v.renewAt) ?? 0, handovers: handovers.slice(-MAX_HANDOVERS) }
}
export function readSnapshot(v: unknown): PcSnapshot | null {
  if (!isObj(v) || v.v !== 1 || !str(v.pc, 100) || num(v.at) === null) return null
  const blocks: SnapBlock[] = []
  for (const b of listOf(v.blocks)) {
    if (!str(b.asset, 300) || !str(b.board, 100) || num(b.col) === null) continue
    blocks.push({
      asset: str(b.asset, 300),
      t: str(b.t, 40),
      c: str(b.c, 80),
      n: str(b.n, 160),
      style: canonStyle(str(b.style, 60)),
      board: str(b.board, 100),
      project: str(b.project, 160),
      col: b.col,
      st: str(b.st, 20) || 'idle',
      ...(str(b.stopKind, 40) ? { stopKind: str(b.stopKind, 40) } : {}),
      rounds: num(b.rounds) ?? 0,
      lastRound: num(b.lastRound),
      score: num(b.score),
      ...(num(b.scoreRound) !== null ? { scoreRound: b.scoreRound } : {}),
      ...(num(b.scoreAt) !== null ? { scoreAt: b.scoreAt } : {}),
      ...(str(b.scoreModel, 80) ? { scoreModel: str(b.scoreModel, 80) } : {}),
      at: num(b.at) ?? 0,
      goal: num(b.goal),
      ...(b.gone === true ? { gone: true as const } : {}),
      working: b.working === true,
      aliveAt: num(b.aliveAt) ?? 0
    })
  }
  const holds = listOf(v.holds)
    .map(readHold)
    .filter((h): h is BlockHold => !!h)
  const payloads: Record<string, AdoptPayload> = {}
  for (const [k, p] of Object.entries(isObj(v.payloads) ? v.payloads : {})) {
    const pl = readPayload(p)
    if (pl && pl.asset === k) payloads[k] = pl
  }
  return { v: 1, pc: str(v.pc, 100), name: str(v.name, 80), at: v.at, blocks, holds, payloads }
}
export function readPayload(v: unknown): AdoptPayload | null {
  if (!isObj(v) || v.v !== 1 || !str(v.asset, 300) || !str(v.t, 40) || !str(v.n, 160)) return null
  const from = readWho(v.from)
  if (!from) return null
  const w = isObj(v.work) ? v.work : {}
  return {
    v: 1,
    asset: str(v.asset, 300),
    from,
    t: str(v.t, 40),
    c: str(v.c, 80),
    n: str(v.n, 160),
    style: canonStyle(str(v.style, 60)),
    st: str(v.st, 20),
    ...(str(v.final, 20) ? { final: str(v.final, 20) } : {}),
    ...(str(v.stopKind, 40) ? { stopKind: str(v.stopKind, 40) } : {}),
    ...(str(v.agent, 200) ? { agent: str(v.agent, 200) } : {}),
    ...(num(v.goal) !== null ? { goal: v.goal } : {}),
    rounds: listOf(v.rounds).map(readRound).slice(-MAX_ROUNDS),
    roundsTotal: num(v.roundsTotal) ?? 0,
    best: isObj(v.best) && num(v.best.n) !== null && num(v.best.score) !== null ? { n: v.best.n, score: v.best.score, ...(str(v.best.model, 80) ? { model: str(v.best.model, 80) } : {}) } : null,
    work: { ...(str(w.repo, 500) ? { repo: str(w.repo, 500) } : {}), ...(str(w.branch, 300) ? { branch: str(w.branch, 300) } : {}), branchGlob: str(w.branchGlob, 300), ...(str(w.worktree, 500) ? { worktree: str(w.worktree, 500) } : {}) },
    at: num(v.at) ?? 0
  }
}
function readRound(r: Obj): AdoptRound {
  return {
    n: num(r.n) ?? 0,
    score: num(r.score),
    ...(texts(r.wrong) ? { wrong: texts(r.wrong) } : {}),
    ...(texts(r.fixes) ? { fixes: texts(r.fixes) } : {}),
    ...(texts(r.userNotes) ? { userNotes: texts(r.userNotes) } : {}),
    ...(texts(r.steps) ? { steps: texts(r.steps) } : {}),
    ...(str(r.summary, TEXT) ? { summary: str(r.summary, TEXT) } : {}),
    ...(str(r.model, 80) ? { model: str(r.model, 80) } : {}),
    ...(str(r.worker, 120) ? { worker: str(r.worker, 120) } : {}),
    ...(str(r.capture, 500) ? { capture: str(r.capture, 500) } : {}),
    ...(str(r.commit, 80) ? { commit: str(r.commit, 80) } : {}),
    ...(num(r.at) !== null ? { at: r.at } : {})
  }
}

// ---- The pick-up payload: an old column's latest work (read only; the board is never written) ----

const isAbs = (p: string) => /^[a-z]:[\\/]/i.test(p) || p.startsWith('/') || p.startsWith('\\\\')
const joinPath = (root: string, rel: string) => {
  const sep = /\\/.test(root) || /^[a-z]:/i.test(root) ? '\\' : '/'
  return root.replace(/[\\/]+$/, '') + sep + rel.replace(/^[\\/]+/, '').replace(/[\\/]+/g, sep)
}

// The board's column `col` as a payload, with where its author committed: the branch asset-studio/col<N>-<item>-<run> in the
// project's repo (as2.js workerFolder and commons.js gitWorktreeCmd name them), the run from the board's "loop" record.
export function columnPayload(data: Obj, col: number, from: BlockWho, projectPath: string | null, now: number): AdoptPayload | null {
  const s = boardState(data)
  const k = s ? listOf(s.cols).find((x) => x.id === col) : undefined
  if (!k || !k.t || !k.n) return null
  const rounds = listOf(k.rounds)
  const best = trustedBestRound(k)
  const loop = isObj(data.loop) && isObj(data.loop.cols) ? data.loop.cols[String(col)] : null
  const run = isObj(loop) ? str(loop.run, 40) : ''
  const dir = `as-col${col}-${slug(k.n)}`
  const settings = isObj(s!.settings) ? s!.settings : {}
  const repo = str(settings.projRoot, 500) || projectPath || ''
  const wt = str(k.wt, 500) || str(settings.wtRoot, 500) || '.evani/worktrees'
  const wtAbs = isAbs(wt) ? wt : repo ? joinPath(repo, wt) : ''
  const abs = (p: string) => (!p ? '' : isAbs(p) || !projectPath ? p : joinPath(projectPath, p))
  return {
    v: 1,
    asset: assetId(k.t, k.c, k.n, k.style),
    from,
    t: str(k.t, 40),
    c: str(k.c, 80),
    n: str(k.n, 160),
    style: canonStyle(k.style),
    st: str(k.st, 20) || 'idle',
    ...(str(k.final, 20) ? { final: str(k.final, 20) } : {}),
    ...(str(k.stopKind, 40) ? { stopKind: str(k.stopKind, 40) } : {}),
    ...(str(k.agent, 200) ? { agent: str(k.agent, 200) } : {}),
    ...(num(k.goal) !== null ? { goal: k.goal } : {}),
    rounds: rounds.slice(-MAX_ROUNDS).map((r) =>
      readRound({ ...r, model: isObj(r.reviewer) ? r.reviewer.model : undefined, capture: abs(str(r.capture, 500)), at: num(r.reviewedAt) ?? num(r.postedAt) ?? undefined })
    ),
    roundsTotal: rounds.length,
    best: best && num(best.n) !== null ? { n: best.n, score: best.score, ...(isObj(best.reviewer) && str(best.reviewer.model, 80) ? { model: str(best.reviewer.model, 80) } : {}) } : null,
    work: {
      ...(repo ? { repo } : {}),
      ...(run ? { branch: `asset-studio/col${col}-${slug(k.n)}-${run}` } : {}),
      branchGlob: `asset-studio/col${col}-${slug(k.n)}-*`,
      ...(wtAbs ? { worktree: joinPath(wtAbs, run ? `${dir}-${run}` : dir) } : {})
    },
    at: now
  }
}

// A holder PC that is gone and whose last snapshot didn't carry the column's payload: what its snapshot (or the account's tree) still
// says of the block, as a payload with no rounds. The new holder's brief then says what is known and starts from its own column.
export function knownPayload(
  asset: string,
  from: BlockWho,
  b: { t: string; c: string; n: string; style: string; st: string; stopKind?: string; rounds: number; score: number | null; scoreRound?: number; scoreModel?: string; goal: number | null },
  now: number
): AdoptPayload {
  return {
    v: 1,
    asset,
    from,
    t: str(b.t, 40),
    c: str(b.c, 80),
    n: str(b.n, 160),
    style: canonStyle(b.style),
    st: str(b.st, 20) || 'idle',
    ...(b.stopKind ? { stopKind: str(b.stopKind, 40) } : {}),
    ...(num(b.goal) !== null ? { goal: b.goal as number } : {}),
    rounds: [],
    roundsTotal: num(b.rounds) ?? 0,
    best: num(b.score) !== null && num(b.scoreRound) !== null ? { n: b.scoreRound as number, score: b.score as number, ...(b.scoreModel ? { model: str(b.scoreModel, 80) } : {}) } : null,
    work: { branchGlob: `asset-studio/col${from.col}-${slug(b.n)}-*` },
    at: now
  }
}
// A linked PC's board is named "<project> on <PC>" (accountStore): its pc is given only when the name doesn't say it already, or the
// tab's lines read "apex on Laptop on Laptop".
const pcPart = (project: string, b: { pc?: string; pcName?: string }): { pc?: string } => {
  const n = b.pcName || b.pc
  return n && !project.endsWith(` on ${n}`) ? { pc: n } : {}
}
const stripPc = (project: string, name: string | undefined): string => (name && project.endsWith(` on ${name}`) ? project.slice(0, -` on ${name}`.length) : project)

// ---- The lease ----

export type LeaseState = 'active' | 'idle' | 'expired'
// working: the holder's column has a round running or queued; aliveAt: the last sign of life of its tab or helper.
export function leaseState(hold: BlockHold | undefined, working: boolean, aliveAt: number, now: number): LeaseState {
  if (hold && now - hold.grantAt < GRANT_MS) return 'active'
  if (!working) return 'idle'
  return now - Math.max(aliveAt, hold?.renewAt ?? 0) < LEASE_MS ? 'active' : 'expired'
}

const whoKey = (w: { pc: string; board: string }, thisPc: string): string => (!w.pc || w.pc === thisPc ? w.board : `${REMOTE_PREFIX}${w.pc}:${w.board}`)
const sameBoard = (a: { pc: string; board: string }, b: { pc: string; board: string }, thisPc: string) => whoKey(a, thisPc) === whoKey(b, thisPc)
// A stray hold: the record names a holder whose column the account's tree can't show for this block (that column was removed, its
// board isn't on this PC or in any linked PC's last snapshot, or it is this PC's own column recorded under the PC id Evani.Link
// gave it then, while the id reads '' now or has changed), and the block the tree shows is the asking board's own column. A
// holder with no column can't be writing to the block, so the hold is the asking board's own: Run again carries on there
// (Evani.Dev's column #82 Short grass · Voxel, 2026-11-22: "Not started: Evani.Dev holds this block now (its column #82,
// stopped)", the column refused by its own hold). A holder the tree does show (a fresh grant included: accountTree shows the
// new holder then) is never stray, so a live column on another board or PC is still waited for or picked up as before.
// b: the tree's block for the asset as the asking board sees it (blockOf).
export function strayHold(hold: BlockHold | undefined, b: { board?: string } | null, ownBoard: string, thisPc: string): boolean {
  return !!hold && !!b && whoKey(hold.holder, thisPc) !== ownBoard && (b.board ?? '') === ownBoard
}
const lastChange = (h: BlockHold) => Math.max(h.grantAt, h.handovers.length ? h.handovers[h.handovers.length - 1].at : 0)

// Every hold this PC knows: its own and each linked PC's, the latest change winning (ties: the PC id, so every PC agrees).
export function mergedHolds(l: Ledger, thisPc: string): Map<string, BlockHold> {
  const all: { pc: string; h: BlockHold }[] = Object.values(l.holds).map((h) => ({ pc: thisPc, h }))
  // A linked PC's hold names its own columns with the PC id it had then: '' while its Evani.Link wasn't up. Read here, '' would
  // mean THIS PC (whoKey), so a board key both PCs share would look like one of this PC's own boards: it is that PC's.
  const theirs = <W extends { pc: string }>(w: W, pc: string): W => (w.pc ? w : { ...w, pc })
  for (const s of Object.values(l.remote)) for (const h of s.holds) all.push({ pc: s.pc, h: s.pc === thisPc ? h : { ...h, holder: theirs(h.holder, s.pc), handovers: h.handovers.map((x) => ({ ...x, from: theirs(x.from, s.pc), to: theirs(x.to, s.pc) })) } })
  const out = new Map<string, { pc: string; h: BlockHold }>()
  for (const x of all) {
    const o = out.get(x.h.asset)
    if (!o) out.set(x.h.asset, { pc: x.pc, h: { ...x.h, handovers: [...x.h.handovers] } })
    else {
      const win = lastChange(x.h) > lastChange(o.h) || (lastChange(x.h) === lastChange(o.h) && x.pc > o.pc) ? x : o
      const seen = new Set<string>()
      const handovers = [...o.h.handovers, ...x.h.handovers]
        .filter((h) => {
          const k = `${h.at}|${whoKey(h.from, thisPc)}|${h.from.col}|${whoKey(h.to, thisPc)}|${h.to.col}`
          if (seen.has(k)) return false
          seen.add(k)
          return true
        })
        .sort((a, b) => a.at - b.at)
        .slice(-MAX_HANDOVERS)
      out.set(x.h.asset, { pc: win.pc, h: { ...win.h, handovers } })
    }
  }
  return new Map([...out].map(([k, v]) => [k, v.h]))
}

// ---- The account's tree: this PC's boards, linked PCs' boards, the holds and the published versions ----

export interface AccountBlock extends TreeBlockState {
  board?: string // whose board the shown state is from (a linked PC's: "pc:<pc>:<board>")
  pc?: string // a linked PC's block: its id and name
  pcName?: string
  lease: { state: LeaseState; holder: string; col: number; until: number | null }
  handovers?: { at: number; why: string; from: string; fromCol: number; to: string; toCol: number }[]
  handedOver?: { col: number; to: string; toCol: number; at: number }[] // the asking board's columns that were handed over
  adoptedFrom?: { project: string; col: number; pc?: string; at: number } // the holder's column was picked up from this one
}
export interface AccountTree extends Omit<TreeState, 'blocks'> {
  blocks: AccountBlock[]
  pc: string
  linked: { pc: string; name: string; at: number }[] // the linked PCs whose blocks are in it, and when each last sent them
}
export interface AccountTreeOptions extends TreeOptions {
  thisPc: string
  thisPcName?: string
  now: number
  aliveOf?(board: string): number // the last sign of life of a board's tab copy or helpers on this PC
  pictureOf?(board: string, col: number, round: number): string | undefined
}

// The asset-state store with each linked PC's boards added (as "pc:<pc>:<board>", project "<name> on <PC>").
export function accountStore(store: Obj, l: Ledger, thisPc: string): Obj {
  const boards: Obj = { ...(isObj(store.boards) ? store.boards : {}) }
  for (const s of Object.values(l.remote)) {
    if (s.pc === thisPc) continue
    for (const b of s.blocks) {
      const key = `${REMOTE_PREFIX}${s.pc}:${b.board}`
      const rec = boards[key] ?? (boards[key] = { project: `${b.project}${s.name ? ` on ${s.name}` : ''}`, at: s.at, assets: {} })
      if (b.goal !== null) rec.goal = b.goal
      rec.assets[b.asset] = {
        asset: b.asset,
        t: b.t,
        c: b.c,
        n: b.n,
        style: b.style,
        col: b.col,
        st: b.st,
        ...(b.stopKind ? { stopKind: b.stopKind } : {}),
        rounds: b.rounds,
        lastRound: b.lastRound,
        score: b.score,
        ...(b.scoreRound !== undefined ? { scoreRound: b.scoreRound } : {}),
        ...(b.scoreAt !== undefined ? { scoreAt: b.scoreAt } : {}),
        ...(b.scoreModel ? { scoreModel: b.scoreModel } : {}),
        at: b.at,
        seen: s.at,
        ...(b.gone ? { gone: true } : {})
      }
    }
  }
  return { ...store, boards }
}

// A linked PC's board key: "pc:<pc>:<board>" -> its PC and board.
export const remoteKey = (key: string): { pc: string; board: string } | null => {
  if (!key.startsWith(REMOTE_PREFIX)) return null
  const rest = key.slice(REMOTE_PREFIX.length)
  const i = rest.indexOf(':')
  return i > 0 ? { pc: rest.slice(0, i), board: rest.slice(i + 1) } : null
}
// When an active lease runs out if nothing renews it.
const leaseUntil = (st: LeaseState, h: BlockHold | undefined, alive: number, now: number): number | null =>
  st !== 'active' ? null : Math.max(Math.max(alive, h?.renewAt ?? 0) + LEASE_MS, h && now - h.grantAt < GRANT_MS ? h.grantAt + GRANT_MS : 0)

export function accountTree(store: Obj, l: Ledger, ownBoard: string, o: AccountTreeOptions): AccountTree {
  const thisPc = o.thisPc
  const holds = mergedHolds(l, thisPc)
  const merged = accountStore(store, l, thisPc)
  const base = treeView(merged, ownBoard, { ...o, prefer: (asset: string) => (holds.has(asset) ? whoKey(holds.get(asset)!.holder, thisPc) : null) })
  const boards: Obj = merged.boards
  const blocks: AccountBlock[] = base.blocks.map((b0) => {
    const b: AccountBlock = { ...b0, lease: { state: 'idle', holder: b0.project, col: b0.col, until: null } }
    const key = (b0 as AccountBlock).board ?? ''
    const hold = holds.get(b.asset)
    const rk = remoteKey(key)
    const snap = rk ? l.remote[rk.pc] : undefined
    if (rk && snap) {
      const sb = snap.blocks.find((x) => x.board === rk.board && x.asset === b.asset)
      b.pc = snap.pc
      if (snap.name) b.pcName = snap.name
      const working = !!sb && sb.working && !sb.gone
      const alive = sb ? sb.aliveAt : 0
      const h = hold && whoKey(hold.holder, thisPc) === key ? hold : undefined
      const st = leaseState(h, working, alive, o.now)
      b.lease = { state: st, holder: b.project, col: b.col, until: leaseUntil(st, h, alive, o.now) }
      b.working = st === 'active'
      if (st === 'expired') b.st = b.rounds > 0 ? 'stopped' : 'idle'
    } else {
      const e = isObj(boards[key]?.assets) ? boards[key].assets[b.asset] : null
      const working = !!e && !e.gone && WORK_STATES.has(String(e.st))
      const h = hold && whoKey(hold.holder, thisPc) === key ? hold : undefined
      // Its tab or helper alive, or the column itself moving (a round posted or reviewed, the board saved): older tab copies
      // that never renew still count while they work.
      const alive = Math.max(o.aliveOf?.(key) ?? 0, num(e?.at) ?? 0, num(boards[key]?.at) ?? 0)
      const st = leaseState(h, working, alive, o.now)
      b.lease = { state: st, holder: b.project, col: b.col, until: leaseUntil(st, h, alive, o.now) }
      if (!b.own) b.working = st === 'active'
      if (st === 'expired' && !b.own) b.st = b.rounds > 0 ? 'stopped' : 'idle'
    }
    if (hold) {
      const holderKey = whoKey(hold.holder, thisPc)
      // Granted but the new holder's board hasn't saved its column yet: the block shows the new holder (it is starting).
      if (holderKey !== key) {
        const fresh = o.now - hold.grantAt < GRANT_MS
        if (fresh) {
          b.project = hold.holder.project + (hold.holder.pc && hold.holder.pc !== thisPc && hold.holder.pcName ? ` on ${hold.holder.pcName}` : '')
          b.own = holderKey === ownBoard
          b.col = hold.holder.col
          b.st = 'idle'
          b.inWorkshop = true
          b.working = !b.own
          b.lease = { state: 'active', holder: b.project, col: hold.holder.col, until: hold.grantAt + GRANT_MS }
          b.board = holderKey
        }
      }
      if (hold.handovers.length) {
        b.handovers = hold.handovers.slice(-5).map((h) => ({ at: h.at, why: h.why, from: h.from.project, fromCol: h.from.col, to: h.to.project, toCol: h.to.col }))
        const last = [...hold.handovers].reverse().find((h) => whoKey(h.to, thisPc) === (b.board ?? key))
        if (last) b.adoptedFrom = { project: last.from.project, col: last.from.col, ...(last.from.pc && last.from.pc !== thisPc ? { pc: last.from.pcName || last.from.pc } : {}), at: last.at }
        const mine = hold.handovers.filter((h) => whoKey(h.from, thisPc) === ownBoard && !(whoKey(hold.holder, thisPc) === ownBoard && hold.holder.col === h.from.col))
        if (mine.length) b.handedOver = mine.map((h) => ({ col: h.from.col, to: h.to.project, toCol: h.to.col, at: h.at }))
      }
    }
    return b
  })
  return {
    ...base,
    blocks,
    pc: thisPc,
    linked: Object.values(l.remote)
      .filter((s) => s.pc !== thisPc)
      .map((s) => ({ pc: s.pc, name: s.name, at: s.at }))
  }
}

// ---- The controller: claims, renewals, pick-ups, snapshots and the exchange with linked PCs ----

export interface BlockReq {
  t?: unknown
  c?: unknown
  n?: unknown
  style?: unknown
  col?: unknown
}
export interface BlocksDeps {
  file: string // <userData>/commons-global/block-holds.json
  now(): number
  store(): Obj // the asset-state store (commonsAssetStateCore.ts raw), read only
  thisPc(): { id: string; name: string } // '' id: no Evani.Link on this PC
  readBoard(board: string): { data: Obj; projectPath: string | null; project: string } | null // a board on this PC, read only
  aliveOf?(board: string): number
  send?(pc: string, body: Obj): Promise<boolean> // to a linked PC (the sync engine's channel); false: not sent
  peers?(): { pc: string; name: string }[] // linked PCs signed in to the same account and synced with this PC
  catalogue?(): TreeOptions['catalogue']
  nameOf?(board: string): string | undefined
  pictureOf?(board: string, col: number, round: number): string | undefined
  log?(line: string): void
}
export type ClaimAnswer =
  | { ok: true; lease: { until: number } }
  | { ok: false; wait: { project: string; col: number; pc?: string; until: number | null; why: string } }
  | { ok: false; adopt: { project: string; col: number; pc?: string; st: string } }
export type AdoptAnswer =
  | { ok: true; payload: AdoptPayload; why: 'idle' | 'expired'; already?: true }
  | { ok: false; wait: { project: string; col: number; pc?: string; until: number | null; why: string } }
  | { ok: false; pending: { pc: string; why: string } }
  | { ok: false; none: true; why: string }

export function createBlocks(d: BlocksDeps) {
  const log = (line: string) => d.log?.(`[commons-blocks] ${line}`)
  let ledger: Ledger | null = null
  let snapSig = ''
  let lastSnapAt = 0

  const load = (): Ledger => {
    if (ledger) return ledger
    try {
      ledger = readLedger(JSON.parse(fs.readFileSync(d.file, 'utf8')))
    } catch {
      ledger = emptyLedger()
    }
    return ledger
  }
  const save = (): void => {
    const l = load()
    fs.mkdirSync(path.dirname(d.file), { recursive: true })
    const tmp = `${d.file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`
    fs.writeFileSync(tmp, JSON.stringify(l))
    atomicRenameSync(tmp, d.file)
  }
  const pc = () => d.thisPc()
  const whoOf = (board: string, project: string, col: number): BlockWho => ({ pc: pc().id, ...(pc().name ? { pcName: pc().name } : {}), board, project, col })
  const assetOf = (r: BlockReq): string | null => {
    if (typeof r.t !== 'string' || typeof r.c !== 'string' || typeof r.n !== 'string' || !r.t || !r.n) return null
    return assetId(r.t, r.c, r.n, typeof r.style === 'string' && r.style ? r.style : 'photoreal')
  }

  function tree(ownBoard: string, opts: TreeOptions = {}): AccountTree {
    return accountTree(d.store(), load(), ownBoard, {
      ...opts,
      catalogue: opts.catalogue ?? d.catalogue?.(),
      nameOf: opts.nameOf ?? d.nameOf,
      pictureOf: d.pictureOf,
      thisPc: pc().id,
      thisPcName: pc().name,
      now: d.now(),
      aliveOf: d.aliveOf
    })
  }
  const blockOf = (asset: string, ownBoard: string): AccountBlock | null => tree(ownBoard, { style: asset.split('|')[3] }).blocks.find((b) => b.asset === asset) ?? null
  const ownHas = (ownBoard: string, asset: string): boolean => {
    const rec = d.store().boards?.[ownBoard]
    return isObj(rec) && isObj(rec.assets) && isObj(rec.assets[asset]) && !rec.assets[asset].gone
  }
  const waitOf = (b: AccountBlock) => ({
    project: b.lease.holder,
    col: b.lease.col,
    ...pcPart(b.lease.holder, b),
    until: b.lease.until,
    why: `${b.lease.holder} is working on it${b.lease.col >= 0 ? ` (its column #${b.lease.col})` : ''}`
  })

  // Before an author starts writing to a column (the tab's start gate): granted, wait (someone else is working on it), or adopt
  // (someone else holds it, idle: pick it up from there instead of starting this column).
  function claim(ownBoard: string, project: string, r: BlockReq): ClaimAnswer | { error: string } {
    // The decision is check's (below); a grant is then recorded.
    const c = check(ownBoard, project, r)
    if ('error' in c || !c.ok) return c
    const asset = assetOf(r)!
    const col = num(r.col)!
    const l = load()
    const me = whoOf(ownBoard, project, col)
    const hold = mergedHolds(l, pc().id).get(asset)
    const now = d.now()
    const own = l.holds[asset]
    // The grant keeps its time only when the hold every PC reads (the merged one) is already this column's; a stray hold (check)
    // is replaced by a newer one, so it wins on every PC too.
    l.holds[asset] = { asset, holder: me, grantAt: hold && sameBoard(hold.holder, me, pc().id) && hold.holder.col === col ? hold.grantAt : now, renewAt: now, handovers: hold?.handovers ?? own?.handovers ?? [] }
    save()
    return { ok: true, lease: { until: now + LEASE_MS } }
  }

  // The same decision as claim, read only (nothing is granted or saved): what a start of this column would meet now. The tab's
  // restart_column action asks it first, so an agent's restart never touches a block another project or PC is working on.
  function check(ownBoard: string, project: string, r: BlockReq): ClaimAnswer | { error: string } {
    const asset = assetOf(r)
    const col = num(r.col)
    if (!asset || col === null) return { error: 'name the block (t, c, n, style) and the column' }
    const l = load()
    const me = whoOf(ownBoard, project, col)
    const b = blockOf(asset, ownBoard)
    const hold = mergedHolds(l, pc().id).get(asset)
    const stray = strayHold(hold, b, ownBoard, pc().id)
    const hk = stray ? ownBoard : hold ? whoKey(hold.holder, pc().id) : (b?.board ?? '')
    if (b && hk !== ownBoard) {
      if (b.lease.state === 'active') return { ok: false, wait: waitOf(b) }
      // Nobody recorded a hold and this project has its own column for it (as before this record existed): its own to carry on.
      if (!(!hold && ownHas(ownBoard, asset))) return { ok: false, adopt: { project: b.project, col: b.col, ...pcPart(b.project, b), st: b.st } }
    }
    if (hold && hk === ownBoard && (stray ? b!.col !== col : hold.holder.col !== col)) {
      // A column of this board that was handed over: the newer work is in the holder column (a stray holder has no column to go to).
      if (!stray && hold.handovers.some((h) => sameBoard(h.from, me, pc().id) && h.from.col === col)) return { ok: false, adopt: { project: hold.holder.project, col: hold.holder.col, st: 'handed over' } }
      // Another of its own columns is working on it: one writer per block here too.
      if (b && b.lease.state === 'active') return { ok: false, wait: waitOf(b) }
    }
    return { ok: true, lease: { until: d.now() + LEASE_MS } }
  }

  // The holder's tab while its columns work, every minute: the lease stays alive. A column whose block another board now holds
  // is answered lost (the tab stops it: never two writers).
  function renew(ownBoard: string, project: string, cols: BlockReq[]): { col: number; ok: boolean; lost?: { project: string; col: number } }[] {
    const l = load()
    const now = d.now()
    const holds = mergedHolds(l, pc().id)
    const out: { col: number; ok: boolean; lost?: { project: string; col: number } }[] = []
    let dirty = false
    let view: Map<string, AccountBlock> | null = null // the tree, built once and only when a hold isn't plainly this column's
    for (const r of cols.slice(0, 200)) {
      const asset = assetOf(r)
      const col = num(r.col)
      if (!asset || col === null) continue
      const me = whoOf(ownBoard, project, col)
      const h = holds.get(asset)
      // Another board holds it now, or this column was handed over: lost (the tab stops it). A stray hold (strayHold) whose shown
      // column is this one is this column's own: renewed, never lost.
      const lost = (): boolean => {
        if (!h || (sameBoard(h.holder, me, pc().id) && h.holder.col === col)) return false
        if (whoKey(h.holder, pc().id) === ownBoard) return h.handovers.some((x) => sameBoard(x.from, me, pc().id) && x.from.col === col)
        view ??= new Map(tree(ownBoard).blocks.map((x) => [x.asset, x]))
        const b = view.get(asset) ?? null
        return !(strayHold(h, b, ownBoard, pc().id) && b!.col === col)
      }
      if (h && lost()) {
        out.push({ col, ok: false, lost: { project: h.holder.project, col: h.holder.col } })
        continue
      }
      l.holds[asset] = { asset, holder: me, grantAt: h && sameBoard(h.holder, me, pc().id) && h.holder.col === col ? h.grantAt : now, renewAt: now, handovers: h?.handovers ?? [] }
      dirty = true
      out.push({ col, ok: true })
    }
    if (dirty) save()
    return out
  }

  function recordHandover(asset: string, from: BlockWho & { st: string; rounds: number; score: number | null }, to: BlockWho, why: 'idle' | 'expired'): void {
    const l = load()
    const now = d.now()
    const prev = mergedHolds(l, pc().id).get(asset)
    const handovers = [...(prev?.handovers ?? []), { at: now, why, from, to }].slice(-MAX_HANDOVERS)
    l.holds[asset] = { asset, holder: to, grantAt: now, renewAt: now, handovers }
    save()
    log(`${asset}: handed over from ${from.project} column #${from.col} to ${to.project} column #${to.col} (${why})`)
  }

  // Pick a block up from its holder (idle or expired): the payload of the holder's column, the handover recorded. col: the
  // column number the asking tab will give the new column. A holder on a linked PC is asked first (answer: pending).
  function adopt(ownBoard: string, project: string, r: BlockReq): AdoptAnswer | { error: string } {
    const asset = assetOf(r)
    const col = num(r.col)
    if (!asset || col === null) return { error: 'name the block (t, c, n, style) and the new column' }
    const l = load()
    const me = whoOf(ownBoard, project, col)
    const b = blockOf(asset, ownBoard)
    if (!b) return { ok: false, none: true, why: 'no project on this account has worked on this block yet' }
    const key = b.board ?? ''
    if (key === ownBoard && b.col === col) return { ok: false, none: true, why: 'this column already holds it' }
    if (b.lease.state === 'active' && !(key === ownBoard)) return { ok: false, wait: waitOf(b) }
    if (b.lease.state === 'active' && key === ownBoard) return { ok: false, wait: waitOf(b) }
    const why: 'idle' | 'expired' = b.lease.state === 'expired' ? 'expired' : 'idle'
    const fromWho = (p: { pc: string; pcName?: string; board: string; project: string }): BlockWho & { st: string; rounds: number; score: number | null } => ({
      pc: p.pc,
      ...(p.pcName ? { pcName: p.pcName } : {}),
      board: p.board,
      project: p.project,
      col: b.col,
      st: b.st,
      rounds: b.rounds,
      score: b.score
    })
    if (key.startsWith(REMOTE_PREFIX)) {
      const rest = key.slice(REMOTE_PREFIX.length)
      const i = rest.indexOf(':')
      const rpc = rest.slice(0, i)
      const rboard = rest.slice(i + 1)
      const snap = l.remote[rpc]
      const a = l.asks[asset]
      if (a && a.pc === rpc && a.answer === 'granted' && a.payload) {
        delete l.asks[asset]
        recordHandover(asset, fromWho({ pc: rpc, pcName: snap?.name, board: rboard, project: a.payload.from.project }), me, why)
        return { ok: true, payload: a.payload, why }
      }
      if (a && a.pc === rpc && a.answer === 'refused') {
        delete l.asks[asset]
        save()
        return { ok: false, wait: { ...waitOf(b), why: a.why || waitOf(b).why } }
      }
      const silent = !snap || d.now() - snap.at >= LEASE_MS
      if (silent && snap?.payloads[asset]) {
        // The holder PC has not been heard from for a full lease: its last word is all there is (owner: never block for ever).
        delete l.asks[asset]
        recordHandover(asset, fromWho({ pc: rpc, pcName: snap.name, board: rboard, project: snap.payloads[asset].from.project }), me, 'expired')
        return { ok: true, payload: snap.payloads[asset], why: 'expired' }
      }
      if (silent) {
        // Silent for a full lease and its last snapshot didn't carry this block's work (snapshot() stops adding payloads at 150 KB,
        // or there is no snapshot at all): a PC that is gone never answers an ask, so the pick-up would wait for ever. What is known
        // of the block (its score, round count, state) is handed over instead, and the new holder carries on from its own column.
        // (Owner, 2026-11-21: "just because it is on another laptop does not mean run again should not work".)
        delete l.asks[asset]
        const sb = snap?.blocks.find((x) => x.board === rboard && x.asset === asset)
        const project = sb?.project || stripPc(b.project, snap?.name)
        const payload = knownPayload(asset, { pc: rpc, ...(snap?.name ? { pcName: snap.name } : {}), board: rboard, project, col: b.col }, sb ?? b, d.now())
        recordHandover(asset, fromWho({ pc: rpc, pcName: snap?.name, board: rboard, project }), me, 'expired')
        log(`${asset}: ${snap?.name || rpc} silent with no copy of its work; handed over what is known of it`)
        return { ok: true, payload, why: 'expired' }
      }
      if (!a || d.now() - a.at >= ASK_TIMEOUT_MS) {
        const ask: Ask = { id: crypto.randomBytes(8).toString('hex'), asset, pc: rpc, to: me, at: d.now() }
        l.asks[asset] = ask
        save()
        void d.send?.(rpc, { t: 'ask', id: ask.id, asset, to: me })
      }
      return { ok: false, pending: { pc: snap?.name || rpc, why: `asking ${snap?.name || 'the other PC'} to hand it over` } }
    }
    const src = d.readBoard(key)
    if (!src) return { ok: false, none: true, why: `the board of ${b.project} can't be read on this PC` }
    const fromW: BlockWho = { pc: pc().id, ...(pc().name ? { pcName: pc().name } : {}), board: key, project: src.project || b.project, col: b.col }
    const payload = columnPayload(src.data, b.col, fromW, src.projectPath, d.now())
    if (!payload) return { ok: false, none: true, why: `${b.project}'s column #${b.col} isn't on its board any more` }
    recordHandover(asset, { ...fromW, st: b.st, rounds: b.rounds, score: b.score }, me, why)
    return { ok: true, payload, why }
  }

  // ---- Linked PCs ----

  // What this PC sends: its own boards' blocks (with their lease), its holds, and the pick-up payload of each block it holds.
  function snapshot(): PcSnapshot {
    const me = pc()
    const l = load()
    const st = d.store()
    const now = d.now()
    const holds = mergedHolds(l, me.id)
    const blocks: SnapBlock[] = []
    const payloads: Record<string, AdoptPayload> = {}
    const boards: Obj = isObj(st.boards) ? st.boards : {}
    for (const [board, rec] of Object.entries(boards)) {
      if (!isObj(rec) || !isObj(rec.assets)) continue
      const alive0 = Math.max(d.aliveOf?.(board) ?? 0, num(rec.at) ?? 0)
      for (const e of Object.values(rec.assets as Obj)) {
        if (!isObj(e) || !e.asset) continue
        const h = holds.get(e.asset)
        const mineHold = h && whoKey(h.holder, me.id) === board ? h : undefined
        const working = !e.gone && WORK_STATES.has(String(e.st))
        const alive = Math.max(alive0, num(e.at) ?? 0)
        const lease = leaseState(mineHold, working, alive, now)
        blocks.push({
          asset: e.asset,
          t: str(e.t, 40),
          c: str(e.c, 80),
          n: str(e.n, 160),
          style: canonStyle(e.style),
          board,
          project: d.nameOf?.(board) || str(rec.project, 160),
          col: num(e.col) ?? -1,
          st: str(e.st, 20),
          ...(e.stopKind ? { stopKind: str(e.stopKind, 40) } : {}),
          rounds: num(e.rounds) ?? 0,
          lastRound: num(e.lastRound),
          score: num(e.score),
          ...(num(e.scoreRound) !== null ? { scoreRound: e.scoreRound } : {}),
          ...(num(e.scoreAt) !== null ? { scoreAt: e.scoreAt } : {}),
          ...(e.scoreModel ? { scoreModel: str(e.scoreModel, 80) } : {}),
          at: num(e.at) ?? 0,
          goal: num(rec.goal),
          ...(e.gone ? { gone: true as const } : {}),
          working: lease === 'active' && working,
          aliveAt: Math.max(alive, mineHold?.renewAt ?? 0)
        })
      }
    }
    // The payload of the column that holds each block here (the shown one: as treeView picks it), when idle.
    const view = accountTree(st, { ...l, remote: {} }, '', { thisPc: me.id, now, aliveOf: d.aliveOf })
    let size = 0
    for (const b of view.blocks) {
      const key = b.board ?? ''
      const mh = l.holds[b.asset]
      if (!key || key.startsWith(REMOTE_PREFIX) || !b.inWorkshop || (mh && mh.holder.pc && mh.holder.pc !== me.id)) continue
      const src = d.readBoard(key)
      const p = src ? columnPayload(src.data, b.col, { pc: me.id, ...(me.name ? { pcName: me.name } : {}), board: key, project: src.project || b.project, col: b.col }, src.projectPath, now) : null
      if (!p) continue
      const n = JSON.stringify(p).length
      if (size + n > 150_000) break // one link message (240 KB) holds it all; the rest goes when a PC asks for it
      size += n
      payloads[b.asset] = p
    }
    return { v: 1, pc: me.id, name: me.name, at: now, blocks, holds: Object.values(l.holds), payloads }
  }

  // Every tick (and soon after a change): a snapshot to each linked PC when it changed or SNAP_EVERY_MS has passed.
  let lastTickAt = 0
  async function tick(force = false): Promise<void> {
    if (!d.send || !d.peers || !pc().id) return
    if (!force && d.now() - lastTickAt < 30_000) return
    lastTickAt = d.now()
    const peers = d.peers()
    if (!peers.length) return
    const s = snapshot()
    const sig = crypto.createHash('sha256').update(JSON.stringify({ ...s, at: 0 })).digest('hex')
    if (!force && sig === snapSig && d.now() - lastSnapAt < SNAP_EVERY_MS) return
    snapSig = sig
    lastSnapAt = d.now()
    for (const p of peers) await d.send(p.pc, { t: 'snap', snap: s })
  }

  // A message from a linked PC (the sync engine checked it: synced with this PC, same Evani account).
  async function receive(from: string, body: unknown): Promise<void> {
    if (!isObj(body)) return
    const l = load()
    if (body.t === 'snap') {
      const s = readSnapshot(body.snap)
      if (!s || s.pc !== from) return
      const old = l.remote[from]
      if (old && old.at > s.at) return
      l.remote[from] = s
      save()
      return
    }
    if (body.t === 'ask') {
      // A linked PC wants a block this PC holds. Working on it here: refused. Else the handover is written down first (from then
      // on this PC never writes to it), then granted with the column's payload.
      const asset = str(body.asset, 300)
      const to = readWho(body.to)
      const id = str(body.id, 40)
      if (!asset || !to || !id || to.pc !== from) return
      const mine = l.holds[asset]
      if (mine && mine.holder.pc && mine.holder.pc !== pc().id) return void (await d.send?.(from, { t: 'answer', id, asset, answer: 'refused', why: 'this PC handed it over already' }))
      const b = accountTree(d.store(), { ...l, remote: {} }, '', { thisPc: pc().id, now: d.now(), aliveOf: d.aliveOf }).blocks.find((x) => x.asset === asset)
      const key = b?.board ?? ''
      if (!b || !key || key.startsWith(REMOTE_PREFIX)) return void (await d.send?.(from, { t: 'answer', id, asset, answer: 'refused', why: 'this PC doesn’t hold it any more' }))
      if (b.lease.state === 'active') return void (await d.send?.(from, { t: 'answer', id, asset, answer: 'refused', why: `${b.project} is working on it (its column #${b.col})` }))
      const src = d.readBoard(key)
      const fromW: BlockWho = { pc: pc().id, ...(pc().name ? { pcName: pc().name } : {}), board: key, project: src?.project || b.project, col: b.col }
      const payload = src ? columnPayload(src.data, b.col, fromW, src.projectPath, d.now()) : null
      if (!payload) return void (await d.send?.(from, { t: 'answer', id, asset, answer: 'refused', why: 'its column isn’t on its board any more' }))
      recordHandover(asset, { ...fromW, st: b.st, rounds: b.rounds, score: b.score }, to, b.lease.state === 'expired' ? 'expired' : 'idle')
      snapSig = ''
      await d.send?.(from, { t: 'answer', id, asset, answer: 'granted', payload })
      return
    }
    if (body.t === 'answer') {
      const asset = str(body.asset, 300)
      const a = l.asks[asset]
      if (!a || a.id !== str(body.id, 40) || a.pc !== from) return
      if (body.answer === 'granted') {
        const p = readPayload(body.payload)
        if (!p || p.asset !== asset) return
        a.answer = 'granted'
        a.payload = p
      } else {
        a.answer = 'refused'
        a.why = str(body.why, 300)
      }
      save()
    }
  }

  return { tree, claim, check, renew, adopt, snapshot, tick, receive, raw: (): Ledger => JSON.parse(JSON.stringify(load())), reload: () => void (ledger = null), file: d.file }
}
export type Blocks = ReturnType<typeof createBlocks>
