// Evani.commons: an asset's progress is the same in every project (the owner's words, 2026-11-09: "all the assets should be
// persistent across all projects. But the work that a project is doing is project-specific."; his card answer: "Same progress
// everywhere: stars, status and pictures show in every project; only running jobs stay with their project").
//
// Each project keeps its own board (commonsBoardsCore.ts: columns, queued and running rounds, helpers). The tab's
// Building-block tree and item lists work out an asset's status, column and trusted stars from the open project's board
// only, so an asset worked on in Evani.Dev showed "not started" in Evani.App. This store keeps, for every asset (type,
// category, item, look: commonsGlobalCore.ts assetId), what each board last said about it:
//
//   <userData>/commons-global/asset-state.json
//     { v: 1, boards: { <board>: { project, at, assets: { <assetId>: BoardAssetState } } }, migration: { ... } }
//   <userData>/commons-global/backups/before-asset-state/<board>.json   each board as it was the first time it was read here
//
// A board's entry is refreshed each time its board is saved (and once per run for every board, at start-up); an asset whose
// columns were removed from a board keeps its last entry, marked gone, in the history: nothing is ever dropped. The shared
// view of an asset (evani.commons.assetStates) is the entry with the most recent trusted result (none trusted: the most recent
// activity); every other board's entry is in its history. A round queued or running is that board's own work: another
// project sees only its last saved result (status "stopped", or "idle" with no rounds yet), never "running".
// The goal score stays per project (the tab's own setting); each board's goal is kept with its record so the shared
// Building-block tree (treeView below, evani.commons.treeState) can judge "at the goal" by the owning project's goal.
// Electron-free; tests: tests/commonsAssetState.test.mjs, tests/commonsTreeState.test.mjs.

import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { atomicRenameSync } from './atomicRenameCore'
import { assetId, boardState, canonStyle, slug } from './commonsGlobalCore'
import { readCatalogue } from './commonsLiveCore'
import { trustedReviewer } from '../../platform/protocol/commons'

export const ASSET_STATE_FILE = 'asset-state.json'
export const ASSET_STATE_BACKUP_DIR = path.join('backups', 'before-asset-state')
const WORK_STATES = new Set(['running', 'queued'])
const MAX_HISTORY = 20

type Obj = Record<string, any> // eslint-disable-line @typescript-eslint/no-explicit-any
const isObj = (v: unknown): v is Obj => !!v && typeof v === 'object' && !Array.isArray(v)
const str = (v: unknown, max = 200): string => (typeof v === 'string' ? v.slice(0, max) : '')
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null)
const listOf = (v: unknown): Obj[] => (Array.isArray(v) ? v.filter(isObj) : [])

// What one board says about one asset.
export interface BoardAssetState {
  asset: string // assetId(t, c, n, style)
  t: string
  c: string
  n: string
  style: string
  col: number // the column the board's tree shows for it (its running or queued one, else its first)
  st: string // that column's status as the board has it: idle, running, queued, done, max, stopped, budget, failed
  stopKind?: string
  rounds: number // that column's rounds
  lastRound: number | null // its latest round's number
  score: number | null // the best trusted independent score of the board's columns for the asset (the tab's trustedBest)
  scoreCol?: number
  scoreRound?: number
  scoreAt?: number // when that round was reviewed (else posted)
  scoreModel?: string
  at: number // the latest activity on the asset's columns (a review, a post), else when this store first saw it
  seen: number // when this store last read it
  gone?: true // the board has no column for it any more (kept: its result stays in the history)
}

interface BoardRecord {
  project: string
  at: number
  goal?: number // the board's header goal (the tab's settings.goal): what "at the goal" means for the blocks it holds
  assets: Record<string, BoardAssetState>
}

export interface AssetStateHistory {
  board: string
  project: string
  col: number
  st: string
  score: number | null
  lastRound: number | null
  at: number
  gone?: true
}

// What a project's tab is given for one asset.
export interface SharedAssetState {
  asset: string
  t: string
  c: string
  n: string
  style: string
  board: string // whose board the shown state is from
  project: string // that project's name
  own: boolean // the asking project's own board
  col: number
  st: string // never running or queued for another project's board (its work stays its own)
  working: boolean // a round is queued or running: only ever true for the asking project's own board
  stopKind?: string
  rounds: number
  lastRound: number | null
  score: number | null
  scoreRound?: number
  scoreAt?: number
  scoreModel?: string
  pic?: string // the trusted best round's capture in the global pictures (evani.commons.assetPicture), when it has one
  at: number
  history: AssetStateHistory[] // every other board's entry, the most recent first
}

export interface AssetStateDeps {
  dir: string // <userData>/commons-global
  now(): number
  pictureOf?(board: string, col: number, round: number): string | undefined // the round's capture in the global store
  log?(line: string): void
}

function readJson(file: string): Obj | null {
  try {
    const v = JSON.parse(fs.readFileSync(file, 'utf8'))
    return isObj(v) ? v : null
  } catch {
    return null
  }
}
function writeJsonAtomic(file: string, value: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(value))
  atomicRenameSync(tmp, file)
}

// The tab's trustedBest (autosend.js): a scored round with a trusted reviewer's model, not the author's own score, not a
// plateau trial, not a categories round the closer check didn't keep. Equal bests: the later round.
export function trustedBestRound(col: Obj): Obj | null {
  let best: Obj | null = null
  for (const r of listOf(col.rounds)) {
    if (num(r.score) === null || r.strat || (isObj(r.cat) && !r.cat.became) || r.self) continue
    if (!isObj(r.reviewer) || !trustedReviewer(r.reviewer.model)) continue
    if (!best || r.score > best.score || (r.score === best.score && (num(r.n) ?? 0) >= (num(best.n) ?? 0))) best = r
  }
  return best
}
const roundAt = (r: Obj): number | null => num(r.reviewedAt) ?? num(r.postedAt)

// One board's columns -> what it says about each asset (assets with no column aren't in it).
export function boardAssets(data: Obj, now: number): Record<string, BoardAssetState> {
  const s = boardState(data)
  const out: Record<string, BoardAssetState> = {}
  if (!s) return out
  const groups = new Map<string, Obj[]>()
  for (const k of listOf(s.cols)) {
    if (num(k.id) === null || !k.t || !k.c || !k.n) continue
    const id = assetId(k.t, k.c, k.n, k.style)
    const g = groups.get(id)
    if (g) g.push(k)
    else groups.set(id, [k])
  }
  for (const [id, cols] of groups) {
    const show = cols.find((k) => WORK_STATES.has(String(k.st))) ?? cols[0] // as the tab's tree picks it
    let best: { r: Obj; col: number } | null = null
    let at = 0
    for (const k of cols) {
      const b = trustedBestRound(k)
      if (b && (!best || b.score > best.r.score || (b.score === best.r.score && (roundAt(b) ?? 0) > (roundAt(best.r) ?? 0)))) best = { r: b, col: k.id }
      for (const r of listOf(k.rounds)) at = Math.max(at, roundAt(r) ?? 0)
      at = Math.max(at, num(k.restoredAt) ?? 0)
    }
    const rounds = listOf(show.rounds)
    const ns = rounds.map((r) => num(r.n)).filter((n): n is number => n !== null)
    out[id] = {
      asset: id,
      t: str(show.t, 40),
      c: str(show.c, 80),
      n: str(show.n, 160),
      style: canonStyle(show.style),
      col: show.id,
      st: str(show.st, 20) || 'idle',
      ...(str(show.stopKind, 40) ? { stopKind: str(show.stopKind, 40) } : {}),
      rounds: rounds.length,
      lastRound: ns.length ? Math.max(...ns) : null,
      score: best ? best.r.score : null,
      ...(best ? { scoreCol: best.col } : {}),
      ...(best && num(best.r.n) !== null ? { scoreRound: num(best.r.n)! } : {}),
      ...(best && roundAt(best.r) !== null ? { scoreAt: roundAt(best.r)! } : {}),
      ...(best && str(best.r.reviewer?.model, 80) ? { scoreModel: str(best.r.reviewer.model, 80) } : {}),
      at: at || now,
      seen: now
    }
  }
  return out
}

// Counts of what a board holds (the migration's record: they must match the board file itself, which is only read).
export function boardCounts(data: Obj): { cols: number; rounds: number; feed: number; removed: number } {
  const s = boardState(data)
  if (!s) return { cols: 0, rounds: 0, feed: 0, removed: 0 }
  const cols = listOf(s.cols)
  return { cols: cols.length, rounds: cols.reduce((n, k) => n + listOf(k.rounds).length, 0), feed: listOf(s.feed).length, removed: listOf(s.removed).length }
}

// A board's header goal (the tab's S.settings.goal, in stars), or none.
export function boardGoal(data: Obj): number | null {
  const s = boardState(data)
  const g = s && isObj(s.settings) ? num(s.settings.goal) : null
  return g !== null && g > 0 && g <= 5 ? g : null
}

const settled = (e: BoardAssetState): string => (WORK_STATES.has(e.st) ? (e.rounds > 0 ? 'stopped' : 'idle') : e.st)

export function createAssetState(d: AssetStateDeps) {
  const file = path.join(d.dir, ASSET_STATE_FILE)
  const backupDir = path.join(d.dir, ASSET_STATE_BACKUP_DIR)
  const log = (line: string) => d.log?.(`[commons-asset-state] ${line}`)
  let store: Obj | null = null
  const lastSig = new Map<string, string>() // board -> the signature of what was last taken from it

  const load = (): Obj => {
    if (store) return store
    const f = readJson(file)
    store = f && f.v === 1 && isObj(f.boards) ? f : { v: 1, boards: {} }
    return store
  }

  // The board file as it was the first time it was read here, kept once (never written over).
  function backUp(board: string, boardFile: string | undefined): void {
    if (!boardFile) return
    const to = path.join(backupDir, `${board.replace(/[^A-Za-z0-9_-]/g, '_')}.json`)
    try {
      if (fs.existsSync(to) || !fs.existsSync(boardFile)) return
      fs.mkdirSync(backupDir, { recursive: true })
      fs.copyFileSync(boardFile, to, fs.constants.COPYFILE_EXCL)
      log(`kept a copy of board "${board}" before taking its asset state in`)
    } catch (e) {
      log(`couldn't keep a copy of board "${board}": ${(e as Error)?.message ?? e}`)
    }
  }

  // A board as saved: its assets' entries refreshed. Entries it no longer has stay, marked gone. Answers how many changed.
  function takeBoard(board: string, project: string, data: Obj, boardFile?: string): number {
    if (!board || !isObj(data)) return 0
    const now = d.now()
    const fresh = boardAssets(data, now)
    const goal = boardGoal(data)
    const sig = crypto
      .createHash('sha256')
      .update(JSON.stringify([goal, Object.values(fresh).map((e) => [e.asset, e.col, e.st, e.stopKind, e.rounds, e.lastRound, e.score, e.scoreRound, e.scoreAt, e.at])]))
      .digest('hex')
    if (lastSig.get(board) === sig) return 0
    const st = load()
    const first = !isObj(st.boards[board])
    if (first) backUp(board, boardFile)
    const rec: BoardRecord = isObj(st.boards[board]) ? (st.boards[board] as BoardRecord) : { project, at: now, assets: {} }
    if (project) rec.project = project
    let n = 0
    if (goal !== null && rec.goal !== goal) {
      rec.goal = goal
      n++
    }
    for (const [id, e] of Object.entries(fresh)) {
      const old = rec.assets[id]
      const keepAt = old && !old.gone && e.at === now && old.at ? old.at : e.at // no activity times: when first seen
      const next = { ...e, at: keepAt }
      const same = old && JSON.stringify({ ...old, seen: 0 }) === JSON.stringify({ ...next, seen: 0 })
      if (!same) {
        rec.assets[id] = next
        n++
      }
    }
    for (const [id, old] of Object.entries(rec.assets)) {
      if (fresh[id] || old.gone) continue
      rec.assets[id] = { ...old, gone: true }
      n++
    }
    if (first) {
      const m: Obj = isObj(st.migration) ? st.migration : { at: now, boards: {} }
      if (!isObj(m.boards)) m.boards = {}
      m.boards[board] = { project, at: now, ...boardCounts(data), assets: Object.keys(fresh).length }
      st.migration = m
    }
    if (n || first) {
      rec.at = now
      st.boards[board] = rec
      writeJsonAtomic(file, st)
      log(`${n} asset state(s) from board "${board}" (${project || 'no name'})`)
    }
    lastSig.set(board, sig)
    return n
  }

  // Every asset's shared state, as one project's tab is given it (ownBoard: that project's board).
  function view(ownBoard: string, filter: { t?: unknown; c?: unknown; n?: unknown; style?: unknown } = {}): SharedAssetState[] {
    const st = load()
    const by = new Map<string, { board: string; project: string; e: BoardAssetState }[]>()
    for (const [board, rec] of Object.entries(st.boards as Record<string, BoardRecord>)) {
      if (!isObj(rec) || !isObj(rec.assets)) continue
      for (const e of Object.values(rec.assets)) {
        if (!isObj(e) || !e.asset) continue
        if (filter.t !== undefined && e.t !== String(filter.t)) continue
        if (filter.c !== undefined && e.c !== String(filter.c)) continue
        if (filter.n !== undefined && slug(e.n) !== slug(filter.n)) continue
        if (filter.style !== undefined && e.style !== canonStyle(filter.style)) continue
        const l = by.get(e.asset)
        const x = { board, project: str(rec.project), e }
        if (l) l.push(x)
        else by.set(e.asset, [x])
      }
    }
    const out: SharedAssetState[] = []
    for (const list of by.values()) {
      // The most recent trusted result first; none trusted: the most recent activity. A board that has no column for it any
      // more is shown only when no board has one.
      const rank = (x: { board: string; e: BoardAssetState }) => [x.e.gone ? 0 : 1, x.e.score !== null ? 1 : 0, x.e.score !== null ? (x.e.scoreAt ?? x.e.at) : x.e.at, x.e.lastRound ?? 0]
      list.sort((a, b) => {
        const ra = rank(a)
        const rb = rank(b)
        for (let i = 0; i < ra.length; i++) if (ra[i] !== rb[i]) return rb[i] - ra[i]
        return a.board.localeCompare(b.board)
      })
      const top = list[0]
      const own = top.board === ownBoard
      const e = top.e
      const pic = e.score !== null && e.scoreCol !== undefined && e.scoreRound !== undefined ? d.pictureOf?.(top.board, e.scoreCol, e.scoreRound) : undefined
      out.push({
        asset: e.asset,
        t: e.t,
        c: e.c,
        n: e.n,
        style: e.style,
        board: top.board,
        project: top.project,
        own,
        col: e.col,
        st: own ? e.st : settled(e),
        working: own && WORK_STATES.has(e.st),
        ...(e.stopKind ? { stopKind: e.stopKind } : {}),
        rounds: e.rounds,
        lastRound: e.lastRound,
        score: e.score,
        ...(e.scoreRound !== undefined ? { scoreRound: e.scoreRound } : {}),
        ...(e.scoreAt !== undefined ? { scoreAt: e.scoreAt } : {}),
        ...(e.scoreModel ? { scoreModel: e.scoreModel } : {}),
        ...(pic ? { pic } : {}),
        at: e.at,
        history: list
          .slice(1)
          .sort((a, b) => b.e.at - a.e.at)
          .slice(0, MAX_HISTORY)
          .map((x) => ({ board: x.board, project: x.project, col: x.e.col, st: x.board === ownBoard ? x.e.st : settled(x.e), score: x.e.score, lastRound: x.e.lastRound, at: x.e.at, ...(x.e.gone ? { gone: true as const } : {}) }))
      })
    }
    return out.sort((x, y) => (x.c + x.n + x.style).localeCompare(y.c + y.n + y.style))
  }

  // The Building-block tree, one view for every project (see treeView below). Read only.
  function tree(ownBoard: string, opts: TreeOptions = {}): TreeState {
    return treeView(load(), ownBoard, { ...opts, pictureOf: d.pictureOf })
  }

  return {
    file,
    backupDir,
    takeBoard,
    view,
    tree,
    raw: (): Obj => JSON.parse(JSON.stringify(load())),
    reload(): void {
      store = null
      lastSig.clear()
    }
  }
}

export type AssetState = ReturnType<typeof createAssetState>

// ---- The shared Building-block tree (evani.commons.treeState; docs/evani-commons.md 5.11) ----
// The owner's rule of 2026-11-14 (his words: Bible REPO-43): the Tree is everyone's, the Workshop each project's own, and one
// project works on a block at a time. So the Tree, the Catalogue list's statuses and the Selected asset panel show one answer in
// every project, each block from the project whose Workshop holds it; the Workshop itself stays the project's own board.

// A version Evani.app's server has published for an Official item (from the live library copy kept on this PC).
export interface TreePublished {
  version_id: string
  server_score: number
  published_at: string
}
// One asset or block as the Tree, the Catalogue list and the Selected asset panel show it, the same in every project.
export interface TreeBlockState {
  asset: string // assetId: type|category|item slug|look
  t: string
  c: string
  n: string
  style: string
  key?: string // the server's asset key (a Procedure item: "<category>-<item slug>"), to match server data
  project: string // the project whose work this is (its current name); shown in the Selected asset details
  own: boolean // the asking project's own work (only then may the tab offer Go, Stop and the column's own buttons)
  inWorkshop: boolean // that project's Workshop still has a column for it (false: a removed column's last result)
  col: number // that project's column number
  st: string // its status as that project's board has it, the same in every project (running and queued too)
  working: boolean // a round is queued or running there
  stopKind?: string
  rounds: number
  lastRound: number | null
  score: number | null // its best trusted score there (the tab's trustedBest)
  scoreRound?: number
  scoreAt?: number
  scoreModel?: string
  pic?: string // that round's capture (evani.commons.assetPicture)
  goal: number | null // that project's goal (stars); null: not known yet (the tab uses its own)
  atGoal: boolean // score >= goal
  at: number
  others: { project: string; col: number; st: string; score: number | null; inWorkshop: boolean }[] // any other project with it, newest first
  published: TreePublished | null // the version live on Evani.app for it, when the library copy names one
  board?: string // whose board it is from (commonsBlocksCore.ts reads it)
}
export interface TreeState {
  style: string | null
  goal: number | null // the goal of the project holding the most of these blocks (the Tree's "N of M blocks at the goal (X)")
  goalProject: string | null
  blocks: TreeBlockState[]
  server: { asset: string; style: string; name: string; published: TreePublished }[] // every published Official version in the copy
  libraryAt: number | null // when the library copy was last checked with the server (null: no copy on this PC)
}
export interface TreeOptions {
  style?: unknown
  catalogue?: { body: unknown; checkedAt: number | null } // the live library copy (commonsLiveCore.ts), read only
  nameOf?(board: string): string | undefined // a board's project's current name
  prefer?(asset: string): string | null // the board the account's block record names as its holder (commonsBlocksCore.ts)
}

// The server's key for an item, as the tab's assetKey builds it (a Procedure item only; others aren't matched).
export const serverKeyOf = (t: string, c: string, n: string): string | undefined => (t === 'Procedure' && c && n ? `${c}-${slug(n)}` : undefined)

// The published versions in a library copy, by "<asset>@<look>".
export function publishedFromCatalogue(body: unknown): Map<string, { asset: string; style: string; name: string; published: TreePublished }> {
  const out = new Map<string, { asset: string; style: string; name: string; published: TreePublished }>()
  const cat = readCatalogue(body)
  for (const it of cat ? listOf(cat.official) : []) {
    const p = it.published
    const asset = str(it.asset, 200)
    const style = canonStyle(str(it.style, 60))
    if (!asset || !style || !isObj(p) || !str(p.version_id, 100) || num(p.server_score) === null) continue
    out.set(`${asset}@${style}`, { asset, style, name: str(it.name, 160), published: { version_id: str(p.version_id, 100), server_score: num(p.server_score)!, published_at: str(p.published_at, 40) } })
  }
  return out
}

// Which project a block belongs to. The owner's rule: the project whose Workshop plan holds it (a column on its board). Only
// one project normally does; when several do (a block added to more than one Workshop), the one working on it now, then the
// one with rounds over a "column added, not started", then the most recent activity. No Workshop holds it any more: the
// removed column with the best trusted result, then the most recent. Ties: the board id, so every project picks the same.
type Holder = { board: string; rec: BoardRecord; e: BoardAssetState }
function rankHolders(list: Holder[], prefer?: string | null): Holder[] {
  const rank = (x: Holder) => [x.e.gone ? 0 : 1, !x.e.gone && WORK_STATES.has(x.e.st) ? 1 : 0, x.e.rounds > 0 ? 1 : 0, x.e.gone ? (x.e.score ?? -1) : 0, x.e.at, x.e.lastRound ?? 0]
  return list.slice().sort((a, b) => {
    // The account's block record names the holder (a pick-up moved it there): that board first, while its column is there.
    if (prefer) {
      const pa = a.board === prefer && !a.e.gone ? 1 : 0
      const pb = b.board === prefer && !b.e.gone ? 1 : 0
      if (pa !== pb) return pb - pa
    }
    const ra = rank(a)
    const rb = rank(b)
    for (let i = 0; i < ra.length; i++) if (ra[i] !== rb[i]) return rb[i] - ra[i]
    return a.board.localeCompare(b.board)
  })
}

// The Tree's state from every project's saved boards (the asset-state store: each board as last saved, uploaded or not) and
// the server's published versions (the live library copy on this PC; nothing is fetched or sent). The same answer in every
// project except own, which marks the asking project's work. Read only: nothing is written, moved or migrated.
export function treeView(store: Obj, ownBoard: string, opts: TreeOptions & { pictureOf?(board: string, col: number, round: number): string | undefined } = {}): TreeState {
  const style = opts.style === undefined || opts.style === null || opts.style === '' ? null : canonStyle(opts.style)
  const pub = publishedFromCatalogue(opts.catalogue?.body ?? null)
  const boards: Record<string, BoardRecord> = isObj(store.boards) ? (store.boards as Record<string, BoardRecord>) : {}
  const nameOf = (board: string, rec: BoardRecord) => opts.nameOf?.(board) || str(rec.project) || ''
  const by = new Map<string, Holder[]>()
  for (const [board, rec] of Object.entries(boards)) {
    if (!isObj(rec) || !isObj(rec.assets)) continue
    for (const e of Object.values(rec.assets)) {
      if (!isObj(e) || !e.asset || (style !== null && e.style !== style)) continue
      const l = by.get(e.asset)
      if (l) l.push({ board, rec, e })
      else by.set(e.asset, [{ board, rec, e }])
    }
  }
  const blocks: TreeBlockState[] = []
  const held = new Map<string, number>() // board -> how many of these blocks its Workshop holds and shows
  for (const list of by.values()) {
    const [top, ...rest] = rankHolders(list, opts.prefer?.(list[0].e.asset))
    const e = top.e
    const goal = num(top.rec.goal)
    const key = serverKeyOf(e.t, e.c, e.n)
    const pic = e.score !== null && e.scoreCol !== undefined && e.scoreRound !== undefined ? opts.pictureOf?.(top.board, e.scoreCol, e.scoreRound) : undefined
    if (!e.gone) held.set(top.board, (held.get(top.board) ?? 0) + 1)
    blocks.push({
      asset: e.asset,
      t: e.t,
      c: e.c,
      n: e.n,
      style: e.style,
      ...(key ? { key } : {}),
      project: nameOf(top.board, top.rec),
      own: top.board === ownBoard,
      inWorkshop: !e.gone,
      col: e.col,
      st: e.st,
      working: !e.gone && WORK_STATES.has(e.st),
      ...(e.stopKind ? { stopKind: e.stopKind } : {}),
      rounds: e.rounds,
      lastRound: e.lastRound,
      score: e.score,
      ...(e.scoreRound !== undefined ? { scoreRound: e.scoreRound } : {}),
      ...(e.scoreAt !== undefined ? { scoreAt: e.scoreAt } : {}),
      ...(e.scoreModel ? { scoreModel: e.scoreModel } : {}),
      ...(pic ? { pic } : {}),
      goal,
      atGoal: e.score !== null && goal !== null && e.score >= goal,
      at: e.at,
      others: rest
        .sort((a, b) => b.e.at - a.e.at || a.board.localeCompare(b.board))
        .slice(0, MAX_HISTORY)
        .map((x) => ({ project: nameOf(x.board, x.rec), col: x.e.col, st: x.e.st, score: x.e.score, inWorkshop: !x.e.gone })),
      published: key ? (pub.get(`${key}@${e.style}`)?.published ?? null) : null,
      board: top.board
    })
  }
  // The Tree's header goal: the project holding the most of these blocks (ties: the most recently saved board, then its id).
  let goalBoard: string | null = null
  for (const [board, n] of held) {
    const rec = boards[board]
    if (num(rec?.goal) === null) continue
    if (goalBoard === null) {
      goalBoard = board
      continue
    }
    const m = held.get(goalBoard) ?? 0
    const g = boards[goalBoard]
    if (n !== m ? n > m : rec.at !== g.at ? rec.at > g.at : board < goalBoard) goalBoard = board
  }
  const goalRec = goalBoard !== null ? boards[goalBoard] : null
  return {
    style,
    goal: goalRec ? num(goalRec.goal) : null,
    goalProject: goalRec && goalBoard !== null ? nameOf(goalBoard, goalRec) : null,
    blocks: blocks.sort((x, y) => (x.t + '|' + x.c + '|' + x.n + '|' + x.style).localeCompare(y.t + '|' + y.c + '|' + y.n + '|' + y.style)),
    server: [...pub.values()].filter((x) => style === null || x.style === style).sort((a, b) => (a.asset + '@' + a.style).localeCompare(b.asset + '@' + b.style)),
    libraryAt: opts.catalogue?.body ? (opts.catalogue.checkedAt ?? null) : null
  }
}

const stores = new Map<string, AssetState>()
// One store per folder in this process (the tab storage bridge and its RPC share it).
export function assetStateFor(globalDir: string, deps: Omit<AssetStateDeps, 'dir'>): AssetState {
  const key = process.platform === 'win32' || process.platform === 'darwin' ? path.resolve(globalDir).toLowerCase() : path.resolve(globalDir)
  let s = stores.get(key)
  if (!s) stores.set(key, (s = createAssetState({ dir: globalDir, ...deps })))
  return s
}
