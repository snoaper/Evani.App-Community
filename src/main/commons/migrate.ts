// Evani.commons: the importer (the clean rebuild's step M-1; the plan's DESIGN 10: "nothing scored or folded is lost").
//
// It reads what the old flow kept and writes it into the ledger as history. It never writes an old store:
//
//   <boards>/storage.json                        the board saved before per-project boards (its project: board-owner.json)
//   <boards>/projects/<project>/storage.json     every other project's board
//   <global>/rounds.json                         every board's scored rounds and the reviews sent back, with the rounds of
//                                                columns that are no longer on a board (the fault F-37)
//   <global>/pictures/<sha256>.<ext>             round pictures, by content
//   <project>/.evani/shots/asset-studio/col<N>/round<R>.png   a round's own picture, where it still is
//   the engine checkout's DECISIONS.md "## Fold:" lines and fold commits (handed in by the caller as text)
//
// What it makes:
// - A column record for each column on a board that has an Evani.commons block key, imported STOPPED ("migrated": only
//   the owner's own Go on it lifts that), and Hold all ON. A block has one column in a project: a second column of the
//   same block gets no record, and its rounds stay with their block all the same.
// - A round record for every round, in the marked legacy form (commonsRecords.ts RoundLegacy): what the old flow knew of
//   it and nothing of the new kind, so no rule of the new flow ever folds, packs or sends it as it is. A round whose
//   column is gone is kept under its block. A picture that is gone is said (`picture: null`) and the round is kept.
// - A line for every fold the old flow made, on the round it folded: a `migrated` line that says so (`data.fold`), never
//   a `folded` line, which in this log is the new flow's own act. A fold no board round is found for becomes a round
//   of its own. A fold from before the column boards (the engine's library folded five items under working names) has
//   no column: it is a `migrated` line with no column and no round, keyed by its block (`data.block`).
// - A board whose project Evani.App no longer has: its rounds as history under "unknown project" (no column record: no
//   project here can work on it); an empty one is only listed in the report.
// - Nothing of the old "running": every column comes over stopped, and one the old board showed at work says what
//   became of its helpers (the app's own list of them, else the board's last word).
// - Nothing about sends: the old tab's "failed" and "sent" are not a state here. The first heartbeat compares this PC
//   with the website and lists what is ahead, behind or missing; with Hold all on it only lists.
//
// A round's id is made from its old name, so running the importer again changes nothing. `dryRun` reads everything,
// writes nothing but the report, and opens no ledger. The five checks of DESIGN 10 are worked out either way and each
// miss is listed. No Electron here; tests load this file directly.

import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { openArtefacts, type ArtefactStore } from './artefacts.ts'
import { openGate } from './gate.ts'
import { openLedger, type Ledger, type LedgerLine, type LedgerRecords } from './ledger.ts'
import { realPidStarted } from './pidStart.ts'
import { newColumn, newRoundId, roundProblem, BLOCK_RE, COLUMN_ID_RE, LEGACY_AUTHOR_SRCS, NO_COMMIT, SCORE_CATS } from '../../shared/commonsRecords.ts'
import type { BlockKind, BlockRecord, ColumnRecord, LegacyReview, RoundLegacy, RoundRecord, ScoreRecord } from '../../shared/commonsRecords.ts'
import { adoptPlan } from './adopt.ts'
import { scoreText100, starsText100 } from '../../../platform/protocol/commonsScore100.ts'

type Obj = Record<string, any> // eslint-disable-line @typescript-eslint/no-explicit-any

export interface MigrateProject {
  id: string
  name: string
  // The project's folder (its round pictures are looked for there), when it is known.
  dir: string | null
}
export interface FoldCommit {
  commit: string
  at: string
  subject: string
}
export interface MigrateSources {
  // Evani.App's custom-tabs-data/evani-commons and commons-global folders (or copies of them): only ever read.
  boardsDir: string
  globalDir: string
  projects: MigrateProject[]
  // The project whose main branch the old flow folded into, with its DECISIONS.md text and its fold commits.
  folds?: { project: string; decisions: string; commits: FoldCommit[] }
  // The website's key of an item the board itself does not say it for: "<type>|<category>|<name as a slug>" → key.
  keys?: Record<string, string>
  // The block keys that have a version on the website, handed in by hand (scripts/commons-migrate.mjs).
  online?: string[] | null
  // The website's blocks as `readWebsite` read them, or why they could not be read. Neither this nor `online`: the
  // fourth check is not made.
  website?: WebsiteBlocks | { why: string } | null
  // What became of the helpers the old boards name, asked only for a column a board shows at work. Either the
  // Evani.commons tab's helpers Evani.App lists now, by project (a project that is not in it was not read), or one
  // helper at a time: null, Evani.App has no such helper of the tab in that project; undefined, it could not be read.
  // A helper that was not read is told from the board's own record of it. Each is a look only: it must not settle,
  // wake or stop anything.
  helpers?: Record<string, MigrateHelper[]> | null
  helperNow?: (project: string, agent: string) => MigrateHelper | null | undefined | Promise<MigrateHelper | null | undefined>
}
export interface WebsiteBlocks {
  // "index": the block index (the rebuild's W-1); "list": the public list of cards, where the index is not live.
  source: 'index' | 'list'
  words: string
  // Every listed block, with its live version (null: listed, and no version yet).
  blocks: { block: string; version: string | null }[]
}
export interface MigrateHelper {
  agent: string
  state: string
  // Why it ended, when it did ("archived", "stopped", …).
  cause?: string
}
export interface MigrateOptions {
  dryRun: boolean
  // The time the imported lines carry.
  at: string
  install: string
  // The ledger's folder (the artefacts are kept in its `artefacts` folder, as the flow keeps them). Not opened by a dry run.
  ledgerDir: string
  // Where the report is written (Markdown); none: it is only returned.
  reportFile?: string
}

export interface MigrationCheck {
  id: number
  words: string
  // null: the check could not be made (said in `misses`).
  ok: boolean | null
  misses: string[]
}
export interface MigrationColumn {
  project: string
  project_name: string
  column: string
  name: string
  block: string
  on_board: boolean
  // "column": a column record; "rounds": its rounds only (and why).
  kept_as: 'column' | 'rounds'
  why: string
  // What the old board showed for it ("running", "queued", "stopped", "idle"; "": it is not on a board), and for a
  // column it showed at work: why it comes over stopped all the same (what became of its helpers).
  was: string
  stop_note: string
  rounds: number
  scored: number
  reviews: number
  pictures: { found: number; missing: number }
  folds: number
  sends: Record<string, number>
  // Tab 1.5.135: what the owner's Submit would keep of a column record's old rounds (adopt.ts): its best old round
  // re-scored as it is (`rescore`), re-shot from its commit (`reshoot`), or a new round (`new`, and why). Whether the
  // commit is still in the repository is asked at the click; here only that the board kept one. null: no column record.
  submit: { path: 'rescore' | 'reshoot' | 'new'; round: number | null; why: string } | null
}
export interface MigrationReport {
  dry_run: boolean
  at: string
  ok: boolean
  words: string
  checks: MigrationCheck[]
  totals: { boards: number; columns: number; column_records: number; rounds_in: number; rounds_out: number; scored: number; reviews: number; pictures_found: number; pictures_missing: number; folds: number; early_folds: number; fold_commits: number; sends: number; left_out: number }
  written: { lines: number; columns: number; rounds: number; blocks: number; pictures: number }
  hold: { before: string; now: string }
  columns: MigrationColumn[]
  left_out: { project: string; column: string; name: string; why: string; rounds: number; scored: number }[]
  // The folds from before the column boards, each kept on its block.
  early_folds: { name: string; round: number; block: string; stars: number | null; at: string; commits: string[] }[]
  // The boards whose project Evani.App no longer has: carried across as history, or only listed (and why).
  unknown_boards: { board: string; says: string; columns: number; names: string[]; rounds: number; scored: number; kept: 'history' | 'listed'; why: string }[]
  // Every round whose picture is gone, so that it can be shot again.
  missing_pictures: { project: string; project_name: string; column: string; name: string; block: string; round: number; scored: boolean }[]
  // What was read of the website for the fourth check; null: nothing.
  website: { source: string; listed: number; versions: number; words: string } | null
  problems: string[]
  text: string
}

// ---- Small readers ----

const isObj = (v: unknown): v is Obj => !!v && typeof v === 'object' && !Array.isArray(v)
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null)
const listOf = (v: unknown): Obj[] => (Array.isArray(v) ? v.filter(isObj) : [])
const CONTROL = /[\u0000-\u001f\u007f]+/g
const line = (v: unknown, max: number): string => (typeof v === 'string' ? v.replace(CONTROL, ' ').replace(/\s+/g, ' ').trim().slice(0, max) : '')
const lines = (v: unknown): string[] => (Array.isArray(v) ? v.map((x) => line(x, 2000)).filter(Boolean).slice(0, 100) : [])
const nameOf = (v: unknown): string => line(v, 80).replace(/[^A-Za-z0-9._:@ -]/g, '-')
const EPOCH = '1970-01-01T00:00:00.000Z'
const isoOf = (ms: number | null): string => (ms !== null && ms > 0 && ms < 4_102_444_800_000 ? new Date(ms).toISOString() : EPOCH)
const sha256 = (v: string | Uint8Array): string => crypto.createHash('sha256').update(v).digest('hex')
const stable = (v: unknown): string => JSON.stringify(v, (_k, x) => (isObj(x) ? Object.fromEntries(Object.keys(x).sort().map((k) => [k, x[k]])) : x))

// An old round's record as a later run writes it: what the old stores say now, over what the ledger already held of it,
// and nothing held is lost. A field the new read leaves out, null or empty keeps the earlier one (a picture kept in the
// ledger's store, a commit, an author, the score's total and categories); one it says something new for takes the new
// one. A score whose stars differ is a different score and is taken as it is; with the same stars the fuller one stays.
const blank = (v: unknown): boolean => v === undefined || v === null || v === '' || (Array.isArray(v) && v.length === 0)
function keepFields(old: Obj, next: Obj): Obj {
  const out: Obj = { ...old }
  for (const [k, v] of Object.entries(next)) {
    const was = old[k]
    if (blank(v) && !blank(was)) continue
    if (k === 'score' && isObj(v) && isObj(was)) out[k] = v.stars !== was.stars ? v : keepFields(was, v)
    else if (isObj(v) && isObj(was)) out[k] = keepFields(was, v)
    else out[k] = v
  }
  return out
}
export function keptLegacy(earlier: readonly RoundLegacy[], now: RoundLegacy): RoundLegacy {
  let held: Obj | null = null
  for (const e of earlier) held = held === null ? { ...(e as unknown as Obj) } : keepFields(held, e as unknown as Obj)
  return (held === null ? now : keepFields(held, now as unknown as Obj)) as unknown as RoundLegacy
}

function readJson(file: string): { value: Obj | null; why: string } {
  let text: string
  try {
    text = fs.readFileSync(file, 'utf8')
  } catch (error) {
    return { value: null, why: (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' : `it could not be read (${line((error as Error).message, 120)})` }
  }
  try {
    const v: unknown = JSON.parse(text)
    return isObj(v) ? { value: v, why: '' } : { value: null, why: 'it is not an object' }
  } catch {
    return { value: null, why: 'it is not JSON' }
  }
}

// The old tab's own names (as1.js slug, styleId, canonStyle; sendkind.js): kept here word for word, because a block's
// key is made from them.
export const slug = (s: unknown): string =>
  String(s ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
const STYLE_ALIAS: Record<string, string> = { photoreal: 'photoreal', realism: 'photoreal', realistic: 'photoreal', cinematicrealism: 'photoreal', wk24: 'photoreal' }
const styleId = (s: unknown): string => String(s ?? '').toLowerCase().replace(/[^a-z0-9]+/g, '')
export const styleOf = (s: unknown): string => STYLE_ALIAS[styleId(s)] ?? styleId(s)
// A board's "state": one value, or a pointer to its parts (commonsGlobalCore.ts boardState).
export function boardState(data: Obj): Obj | null {
  const p = data.state
  if (!isObj(p) || p.v !== 1) return null
  if (!(Number(p.parts) > 0)) return p
  let text = ''
  for (let i = 0; i < Number(p.parts); i++) {
    const part = data[`state.p.${p.ver}.${i}`]
    if (typeof part !== 'string') return null
    text += part
  }
  try {
    const s: unknown = JSON.parse(text)
    return isObj(s) ? s : null
  } catch {
    return null
  }
}
// A project's board folder (commonsBoardsCore.ts projectBoardFolder).
export const boardFolder = (projectId: string): string => (/^[A-Za-z0-9_-]{1,80}$/.test(projectId) ? projectId : `p-${sha256(projectId).slice(0, 24)}`)

// Why an item of this type has no block, or null when it can have one.
const OUTSIDE: Record<string, string> = { Mine: 'one of My items: it is not an Evani.commons block and stays where it is', Mechanic: 'a mechanic (code): it is not an Evani.commons block and stays where it is' }
const kindOf = (type: string, key: string): BlockKind => (type === 'Material' ? 'material' : type === 'Mix' ? 'mix' : /^scene-/.test(key) ? 'scene' : 'model')

// What the old board showed for a score: stars out of 5, with the total and the five categories when it had them.
function scoreOf(stars: unknown, cat: unknown): ScoreRecord | null {
  const out: ScoreRecord = {}
  const s = num(stars)
  if (s !== null && s >= 0 && s <= 5) out.stars = s
  else if (s !== null && s > 5 && s <= 100) out.total = s
  if (isObj(cat)) {
    const t = num(cat.total)
    if (t !== null && t >= 0 && t <= 100) out.total = t
    const c = cat.scores
    if (isObj(c) && SCORE_CATS.every((k) => num(c[k]) !== null && c[k] >= 0 && c[k] <= 20)) out.cats = Object.fromEntries(SCORE_CATS.map((k) => [k, c[k] as number])) as ScoreRecord['cats']
  }
  return out.stars === undefined && out.total === undefined ? null : out
}

// ---- The old stores, read into one plan ----

interface OldRound {
  from: string
  project: string
  col: number
  n: number
  type: string
  category: string
  name: string
  style: string
  at: number | null
  score: ScoreRecord | null
  self: boolean
  reviewer: { model: string; account: string }
  note: string
  wrong: string[]
  fixes: string[]
  reviews: LegacyReview[]
  // Where its picture may be, best first: a file, or a data address the board holds.
  pictures: ({ file: string } | { data: string })[]
  reference: string
  fold: RoundLegacy['fold']
  commits: FoldCommit[]
  // What the board kept of its build (tab 1.5.135): its commit and the old tab's record of its author, when it had them.
  build?: Pick<RoundLegacy, 'commit' | 'author'>
}
interface OldColumn {
  project: string
  col: number
  type: string
  category: string
  name: string
  style: string
  onBoard: boolean
  working: boolean
  // What the board showed for it ("running", "queued", "stopped", "idle"); "": it is not on a board.
  st: string
  // Its board's project is one Evani.App no longer has: its rounds are history, and it gets no column record.
  unknown: boolean
  // The helpers the board's own record ("loop") names for it, with the state the board last saw.
  helpers: { role: 'author' | 'reviewer'; agent: string; state: string }[]
  order: number
  rounds: Map<number, OldRound>
  sends: Record<string, number>
  item: string
}
// A fold from before the column boards: no column, kept on its block.
interface EarlyFold {
  from: string
  name: string
  n: number
  block: string
  stars: number | null
  at: string
  commits: FoldCommit[]
}
interface UnknownBoard {
  board: string
  // The project's name, as the board's own records have it ("": they do not say).
  says: string
  journal: number
  kept: 'history' | 'listed'
  why: string
  columns: number
  names: string[]
  rounds: number
  scored: number
}
interface Plan {
  boards: number
  columns: OldColumn[]
  holdBefore: string
  problems: string[]
  journal: number
  unmatchedFolds: string[]
  unmatchedCommits: Set<string>
  foldCommits: FoldCommit[]
  earlyFolds: EarlyFold[]
  // By the id their columns are kept under (the board folder's name, which is the project's id).
  unknown: Map<string, UnknownBoard>
}

const keyOfColumn = (project: string, col: number): string => `${project}|${col}`
// What an old board round kept of its build (as1.js ROUND_POST `commit`; authorsend.js amClean `authorRec`), as it had it:
// a commit only when it is a full id, the author's record only in the old tab's own shape. Nothing is filled in.
const OLD_THREAD_RE = /^[A-Za-z0-9._:@-]{1,100}$/
function oldBuildOf(r: Obj): Pick<RoundLegacy, 'commit' | 'author'> {
  const out: Pick<RoundLegacy, 'commit' | 'author'> = {}
  if (typeof r.commit === 'string' && /^[0-9a-fA-F]{40}$/.test(r.commit.trim())) out.commit = r.commit.trim().toLowerCase()
  const a = r.authorRec
  if (isObj(a)) {
    const src = typeof a.src === 'string' && LEGACY_AUTHOR_SRCS.includes(a.src) ? a.src : 'tab'
    const thread = typeof a.thread === 'string' && OLD_THREAD_RE.test(a.thread.trim()) ? a.thread.trim() : ''
    out.author = { src, thread, spec: line(a.spec, 160), model: nameOf(a.model) }
  }
  return out
}
const sameAsset = (a: { type: string; category: string; name: string; style: string }, b: { type: string; category: string; name: string; style: string }): boolean => a.type === b.type && a.category === b.category && slug(a.name) === slug(b.name) && styleOf(a.style) === styleOf(b.style)

function readPlan(src: MigrateSources): Plan {
  const plan: Plan = { boards: 0, columns: [], holdBefore: 'the old Hold all switch was not found', problems: [], journal: 0, unmatchedFolds: [], unmatchedCommits: new Set(), foldCommits: [], earlyFolds: [], unknown: new Map() }
  const byId = new Map(src.projects.map((p) => [p.id, p]))
  const columns = new Map<string, OldColumn>()
  // A column whose number a board used again for another asset keeps its older rounds under their own block.
  const strays: OldColumn[] = []
  let order = 0
  const column = (project: string, col: number, of: { type: string; category: string; name: string; style: string }, onBoard: boolean): OldColumn => {
    const k = keyOfColumn(project, col)
    const have = columns.get(k)
    if (have && sameAsset(have, of)) return have
    if (have) {
      const stray = strays.find((s) => s.project === project && s.col === col && sameAsset(s, of))
      if (stray) return stray
    }
    const made: OldColumn = { project, col, ...of, onBoard, working: false, st: '', unknown: plan.unknown.has(project), helpers: [], order: order++, rounds: new Map(), sends: {}, item: '' }
    if (have) strays.push(made)
    else columns.set(k, made)
    return made
  }
  const pictureFiles = (project: string, col: number, n: number, capture: unknown): { file: string }[] => {
    const dir = byId.get(project)?.dir
    if (!dir) return []
    const out = ['png', 'jpg', 'jpeg', 'webp'].map((ext) => ({ file: path.join(dir, '.evani', 'shots', 'asset-studio', `col${col}`, `round${n}.${ext}`) }))
    // The board's own note of where the picture was, when it stays inside the project's folder.
    if (typeof capture === 'string' && capture && !path.isAbsolute(capture) && !capture.split(/[\\/]/).includes('..')) out.push({ file: path.join(dir, ...capture.split(/[\\/]/)) })
    return out
  }

  // 1. The boards.
  const owner = readJson(path.join(src.boardsDir, 'board-owner.json')).value
  const sharedOwner = owner && typeof owner.projectId === 'string' ? owner.projectId : null
  const boards: { board: string; project: string | null; file: string }[] = [{ board: 'shared', project: sharedOwner, file: path.join(src.boardsDir, 'storage.json') }]
  let folders: string[] = []
  try {
    folders = fs.readdirSync(path.join(src.boardsDir, 'projects')).sort()
  } catch {
    // no project has a board of its own
  }
  for (const folder of folders) boards.push({ board: folder, project: src.projects.find((p) => boardFolder(p.id) === folder)?.id ?? null, file: path.join(src.boardsDir, 'projects', folder, 'storage.json') })
  const projectOfBoard = new Map<string, string>()
  for (const b of boards) {
    const read = readJson(b.file)
    if (read.value === null) {
      if (read.why !== 'missing') plan.problems.push(`The board ${b.board} was not read: ${read.why}`)
      continue
    }
    const data = read.value
    const state = boardState(data)
    if (state === null) {
      if (data.state !== undefined) plan.problems.push(`The board ${b.board} was not read: its state cannot be put together`)
      continue
    }
    plan.boards += 1
    const loop = isObj(data.loop) ? data.loop : {}
    let project = b.project
    if (project === null || !COLUMN_ID_RE.test(`${project}:1`)) {
      // A board whose project Evani.App no longer has. Its folder's name is that project's id (commonsBoardsCore.ts
      // projectBoardFolder), so its columns keep the names they had: it is read like any board, and what becomes of
      // it is decided below (history under "unknown project", or only listed when it is empty).
      const n = listOf(state.cols).length
      if (project !== null || b.board === 'shared' || !COLUMN_ID_RE.test(`${b.board}:1`)) {
        if (n > 0) plan.problems.push(`The board ${b.board} has ${n} columns and no project is known for it: ${project === null && b.board !== 'shared' ? 'its name cannot be a project’s id, so ' : ''}none of it was brought over`)
        continue
      }
      project = b.board
      plan.unknown.set(project, { board: b.board, says: line(loop.project, 80), journal: listOf(data.journal).length, kept: 'listed', why: '', columns: 0, names: [], rounds: 0, scored: 0 })
    }
    const known = !plan.unknown.has(project)
    projectOfBoard.set(b.board, project)
    if (known && (b.board === 'shared' || plan.holdBefore.endsWith('not found'))) {
      const h = data.holdall
      if (isObj(h)) plan.holdBefore = h.on === true ? `on (set by ${line(h.by, 40) || 'nobody named'})` : 'off'
    }
    if (known) plan.journal += listOf(data.journal).length
    // The helper the board's own record names for a column's seat (as2.js LOOP.cols and LOOP.revs).
    const seat = (seats: unknown, col: number, role: 'author' | 'reviewer'): OldColumn['helpers'] => {
      const s = isObj(seats) ? seats[String(col)] : null
      return isObj(s) && typeof s.id === 'string' && nameOf(s.id) ? [{ role, agent: nameOf(s.id), state: line(s.state, 30).toLowerCase() }] : []
    }
    for (const k of listOf(state.cols)) {
      const col = num(k.id)
      if (col === null || !Number.isInteger(col) || col < 1 || col > 999_999) {
        plan.problems.push(`A column of the board ${b.board} has no number (${line(k.n, 60) || 'no name'}): it was not brought over`)
        continue
      }
      const c = column(project, col, { type: line(k.t, 40), category: line(k.c, 80), name: line(k.n, 160), style: line(k.style, 40) }, true)
      c.onBoard = true
      c.working = k.st === 'running' || k.st === 'queued'
      c.st = line(k.st, 20).toLowerCase() || 'idle'
      c.helpers = [...seat(loop.cols, col, 'author'), ...seat(loop.revs, col, 'reviewer')]
      for (const r of listOf(k.rounds)) {
        const n = num(r.n)
        if (n === null || !Number.isInteger(n) || n < 1 || n > 100_000) {
          plan.problems.push(`A round of column ${col} of the board ${b.board} has no number: it was not brought over`)
          continue
        }
        const rv = isObj(r.reviewer) ? r.reviewer : {}
        const data64 = typeof r.picKey === 'string' ? data[r.picKey] : typeof r.pic === 'string' ? r.pic : null
        c.rounds.set(n, {
          from: `${b.board}|${col}|${n}`,
          project,
          col,
          n,
          type: c.type,
          category: c.category,
          name: c.name,
          style: c.style,
          at: num(r.reviewedAt) ?? num(r.postedAt),
          score: scoreOf(r.score, r.cat),
          self: r.self === true,
          reviewer: { model: nameOf(rv.model), account: nameOf(rv.account) },
          note: line(r.summary, 4000),
          wrong: lines(r.wrong),
          fixes: lines(r.fixes),
          reviews: [],
          pictures: [...pictureFiles(project, col, n, r.capture), ...(typeof data64 === 'string' ? [{ data: data64 }] : [])],
          reference: '',
          fold: null,
          commits: [],
          build: oldBuildOf(r)
        })
      }
    }
    // The reviews sent back (newest first), each onto its round when the board still has it.
    for (const f of listOf(state.feed)) {
      const col = num(f.col)
      const n = num(f.round)
      const score = scoreOf(f.score, null)
      const round = col === null || n === null ? undefined : columns.get(keyOfColumn(project, col))?.rounds.get(n)
      if (!round || score === null || f.demo === true) continue
      round.reviews.push({ score, model: nameOf(f.model), account: nameOf(f.account), at: isoOf(num(f.at) ?? num(f.t)), note: line(f.note, 4000) })
    }
    // The old tab's own send records: only counted (the heartbeat works out what is unsent).
    const sent = isObj(data.commons) && isObj(data.commons.sent) ? data.commons.sent : {}
    for (const s of Object.values(sent)) {
      const col = isObj(s) ? num(s.col) : null
      const c = col === null ? undefined : columns.get(keyOfColumn(project, col))
      if (!c || !isObj(s)) continue
      const state = line(s.state, 30) || 'unknown'
      c.sends[state] = (c.sends[state] ?? 0) + 1
      if (!c.item && typeof s.item === 'string') c.item = s.item
    }
  }

  // 2. The global store: every board's scored rounds, the rounds of columns that are gone, pictures by content.
  const global = readJson(path.join(src.globalDir, 'rounds.json'))
  if (global.value === null && global.why !== 'missing') plan.problems.push(`The global rounds (rounds.json) were not read: ${global.why}`)
  for (const g of Object.values(isObj(global.value?.rounds) ? (global.value as Obj).rounds : {}).filter(isObj)) {
    const col = num(g.col)
    const n = num(g.round)
    if (g.demo === true || col === null || n === null || !Number.isInteger(col) || !Number.isInteger(n) || col < 1 || col > 999_999 || n < 1 || n > 100_000) continue
    const project = projectOfBoard.get(String(g.board))
    if (project === undefined) {
      plan.problems.push(`A global round names the board ${line(g.board, 60)}, which was not read (column ${col}, round ${n}): it was not brought over`)
      continue
    }
    // The global store kept the project's name with each round: all that is known of a project that is gone.
    const lost = plan.unknown.get(project)
    if (lost && !lost.says) lost.says = line(g.project, 80)
    const c = column(project, col, { type: line(g.t, 40), category: line(g.c, 80), name: line(g.n, 160), style: line(g.style, 40) }, false)
    const pic = typeof g.pic === 'string' && /^[0-9a-f]{64}\.[a-z0-9]{1,5}$/.test(g.pic) ? [{ file: path.join(src.globalDir, 'pictures', g.pic) }] : []
    const reviews: LegacyReview[] = listOf(g.reviews)
      .filter((r) => r.demo !== true && scoreOf(r.score, null) !== null)
      .map((r) => ({ score: scoreOf(r.score, null) as ScoreRecord, model: nameOf(r.model), account: nameOf(r.account), at: isoOf(num(r.at)), note: line(r.note, 4000) }))
    const have = c.rounds.get(n)
    if (have) {
      // The board is the newer word on the round itself; the global store adds every review, the picture and the reference.
      if (reviews.length > 0) have.reviews = reviews
      const small = have.pictures.findIndex((p) => 'data' in p)
      have.pictures.splice(small < 0 ? have.pictures.length : small, 0, ...pic)
      have.reference = line(g.ref, 400)
      if (have.score === null) have.score = scoreOf(g.score, null)
      continue
    }
    // A board that used the column's number again for another asset: the older asset's round keeps a name of its own.
    const reused = columns.get(keyOfColumn(project, col)) !== c
    c.rounds.set(n, {
      from: `${line(g.board, 80)}|${col}|${n}${reused ? `|${slug(c.name) || 'item'}-${styleOf(c.style) || 'style'}` : ''}`,
      project,
      col,
      n,
      type: c.type,
      category: c.category,
      name: c.name,
      style: c.style,
      at: num(g.reviewedAt) ?? num(g.postedAt) ?? num(g.at),
      score: scoreOf(g.score, null),
      self: false,
      reviewer: { model: nameOf(g.model), account: nameOf(g.account) },
      note: line(g.note, 4000),
      wrong: lines(g.wrong),
      fixes: lines(g.fixes),
      reviews,
      pictures: [...pictureFiles(project, col, n, null), ...pic],
      reference: line(g.ref, 400),
      fold: null,
      commits: []
    })
  }
  plan.columns = [...columns.values(), ...strays]

  // 2b. The boards with no known project: history, or (an empty one) only a line in the report.
  const assets = (cols: OldColumn[]): string => cols.filter((c) => c.onBoard).map((c) => `${c.type}|${c.category}|${slug(c.name)}|${styleOf(c.style)}`).sort().join('\n')
  for (const [project, u] of plan.unknown) {
    const cols = plan.columns.filter((c) => c.project === project)
    const all = cols.flatMap((c) => [...c.rounds.values()])
    u.columns = cols.length
    u.names = cols.map((c) => c.name).slice(0, 12)
    u.rounds = all.length
    u.scored = all.filter((r) => r.score !== null).length
    const sends = cols.reduce((n, c) => n + Object.values(c.sends).reduce((a, b) => a + b, 0), 0)
    const journal = u.journal > 0 ? ` (${u.journal} journal entries of it were not yet in its state and were not read)` : ''
    if (u.rounds > 0 || sends > 0) {
      u.kept = 'history'
      u.why = `its ${u.rounds} rounds are carried across as history under “unknown project”: no column record is made, because no project here can work on it${journal}`
      continue
    }
    // Nothing was ever made on it. The same columns as a board that is known: the starter columns every new board had.
    const mine = assets(cols)
    const twins = src.projects.filter((p) => mine !== '' && assets(plan.columns.filter((c) => c.project === p.id)) === mine).map((p) => `${p.name || p.id}’s`).slice(0, 4)
    u.why = `an empty board: its ${u.columns} columns (${u.names.join(', ')}) have no round, score, review or send. ${twins.length ? `They are the same columns as ${twins.length > 1 ? `${twins.slice(0, -1).join(', ')} and ${twins[twins.length - 1]}` : twins[0]}: a duplicate starter board of a project that is no longer in Evani.App` : 'Its project is no longer in Evani.App'}. Nothing in it to bring over${journal}`
    plan.columns = plan.columns.filter((c) => c.project !== project)
  }

  // 3. The folds the old flow made.
  if (src.folds && byId.has(src.folds.project)) readFolds(src.folds, plan)
  else if (src.folds) plan.problems.push('The folds name a project that is not one of the projects given: none was brought over')
  return plan
}

export interface FoldFact {
  name: string
  col: number | null
  n: number
  stars: number | null
  at: string
  commits: FoldCommit[]
  words: string
}
const FOLD_RE = /\bfold:\s*(.+?)\s+round\s+(\d{1,6})\b(?:\s*,\s*(?:[A-Za-z]+\s+)?(\d(?:\.\d+)?))?/i
function foldOf(text: string, at: string, commit: FoldCommit | null): FoldFact | null {
  const m = FOLD_RE.exec(text)
  if (!m) return null
  const col = /\bAsset Studio column (\d{1,6})\b/i.exec(text) ?? /\basset-studio\/col(\d{1,6})-/i.exec(text)
  const name = m[1].replace(/\(Asset Studio column[^)]*\)/gi, '').replace(/,\s*[A-Za-z0-9 ]+ style\b/gi, '').replace(/\([^)]*\)/g, '').trim()
  const stars = m[3] === undefined ? null : Number(m[3])
  return { name, col: col ? Number(col[1]) : null, n: Number(m[2]), stars: stars !== null && stars >= 0 && stars <= 5 ? stars : null, at, commits: commit ? [commit] : [], words: line(text.replace(/^#+\s*/, ''), 400) }
}
// The folds from before the column boards (2026-11-04 and 05): the engine's procedural library folded five items under
// the names it worked on them by. Each one's key is the engine's own word under that fold's heading in its DECISIONS.md
// ("used only by geometry-uv-sphere", "geometry-icosphere is …", "used only by geometry-bevelled-box", "fold:
// geometry-cone round 2", "geometry-cube-cuboid: …"), and the library had one look then. Nothing is guessed: a fold
// with no column whose name is not here stays a listed miss of the third check.
const EARLY_FOLDS: Record<string, string> = {
  'granite-ball': 'geometry-uv-sphere@photoreal',
  'faceted-ball': 'geometry-icosphere@photoreal',
  'oak-block': 'geometry-bevelled-box@photoreal',
  'concrete-garden-cone': 'geometry-cone@photoreal',
  'concrete-cube': 'geometry-cube-cuboid@photoreal'
}
// The folds the old flow made, each once: a heading of DECISIONS.md and the commits that say the same fold.
export function foldFacts(folds: Pick<NonNullable<MigrateSources['folds']>, 'decisions' | 'commits'>): { facts: FoldFact[]; commits: FoldCommit[] } {
  const facts: FoldFact[] = []
  const commits: FoldCommit[] = []
  // One fold: the same round of the same column; or, where one of the two names no column, of the same name. Two
  // scores for one name and round are two folds (the library's "concrete cube round 1" at 2.0 stars is not column 6's
  // round 1 at 3.5).
  const same = (a: FoldFact, b: FoldFact): boolean => a.n === b.n && (a.col !== null && b.col !== null ? a.col === b.col : slug(a.name) === slug(b.name) && (a.stars === null || b.stars === null || a.stars === b.stars))
  const add = (f: FoldFact | null): void => {
    if (!f) return
    const have = facts.find((x) => same(x, f))
    if (!have) return void facts.push(f)
    have.commits.push(...f.commits)
    if (have.col === null) have.col = f.col
    if (have.at === EPOCH) have.at = f.at
  }
  for (const heading of folds.decisions.split(/\r?\n/).filter((l) => /^##\s+Fold:/i.test(l))) {
    const day = /\((\d{4}-\d{2}-\d{2})\)\s*$/.exec(heading)
    add(foldOf(heading.replace(/^##\s+/, ''), day ? `${day[1]}T00:00:00.000Z` : EPOCH, null))
  }
  for (const c of folds.commits) {
    if (!/^[0-9a-f]{40}$/.test(c.commit) || !/\bfold:\s/i.test(c.subject)) continue
    const at = Number.isFinite(Date.parse(c.at)) ? new Date(c.at).toISOString() : EPOCH
    const fact = foldOf(c.subject, at, { commit: c.commit, at, subject: line(c.subject, 400) })
    if (fact) commits.push(fact.commits[0])
    add(fact)
  }
  return { facts, commits }
}
function readFolds(folds: NonNullable<MigrateSources['folds']>, plan: Plan): void {
  const { facts, commits } = foldFacts(folds)
  plan.foldCommits.push(...commits)
  const mine = plan.columns.filter((c) => c.project === folds.project)
  for (const f of facts) {
    let cols = f.col !== null ? mine.filter((c) => c.col === f.col) : mine.filter((c) => slug(c.name) === slug(f.name))
    if (cols.length > 1) cols = cols.filter((c) => c.rounds.has(f.n))
    const said = `fold: ${f.name} round ${f.n}${f.col !== null ? ` (column ${f.col})` : ''}${f.commits.length ? `, commit ${f.commits[0].commit.slice(0, 8)}` : ''}`
    // A fold that names no column, of an item no column has: one of the library's from before the column boards.
    const early = cols.length === 0 && f.col === null && Object.hasOwn(EARLY_FOLDS, slug(f.name)) ? EARLY_FOLDS[slug(f.name)] : null
    if (early !== null) {
      const from = `fold|${folds.project}|early|${slug(f.name)}|${f.n}`
      const have = plan.earlyFolds.find((e) => e.from === from)
      if (have) have.commits.push(...f.commits)
      else plan.earlyFolds.push({ from, name: f.name, n: f.n, block: early, stars: f.stars, at: f.at, commits: [...f.commits] })
      continue
    }
    if (cols.length !== 1) {
      plan.unmatchedFolds.push(`${said}: ${cols.length === 0 ? 'no column of that name or number was found' : 'more than one column fits'}`)
      for (const c of f.commits) plan.unmatchedCommits.add(c.commit)
      continue
    }
    const c = cols[0]
    const fold = { commit: f.commits.length ? f.commits[f.commits.length - 1].commit : null, at: f.at, words: f.words }
    const have = c.rounds.get(f.n)
    if (have) {
      // A second fold on the same round (a fix after it) adds its commits: none takes another's place.
      have.fold = fold
      have.commits = [...have.commits, ...f.commits.filter((x) => !have.commits.some((y) => y.commit === x.commit))]
      continue
    }
    // A fold with no board round: a round of its own, with what the fold's line says.
    c.rounds.set(f.n, {
      from: `fold|${c.project}|${c.col}|${f.n}`,
      project: c.project,
      col: c.col,
      n: f.n,
      type: c.type,
      category: c.category,
      name: c.name,
      style: c.style,
      at: f.at === EPOCH ? null : Date.parse(f.at),
      score: f.stars === null ? null : { stars: f.stars },
      self: false,
      reviewer: { model: '', account: '' },
      note: f.words,
      wrong: [],
      fixes: [],
      reviews: [],
      pictures: [],
      reference: '',
      fold,
      commits: f.commits
    })
  }
}

// ---- A block's key ----

// The website's key of a column's item: what the caller says, what the old tab's own send record says, or the rule for
// a plain model ("<category>-<name>"; as1.js assetKey). A material's or a mix's key needs the catalogue's own words
// (its group, its block id), so it is never guessed here.
function blockOf(c: OldColumn, keys: Record<string, string>): { block: string } | { why: string; outside: boolean } {
  if (OUTSIDE[c.type]) return { why: OUTSIDE[c.type], outside: true }
  const said = keys[`${c.type}|${c.category}|${slug(c.name)}`] ?? (c.item ? c.item.split('@')[0] : '')
  const key = said || (c.type === 'Procedure' && c.category && c.name ? `${c.category}-${slug(c.name)}` : '')
  if (!key) return { why: `its Evani.commons key is not known here (a ${c.type || 'nameless'} item: the key is the catalogue’s)`, outside: false }
  const block = `${key}@${styleOf(c.style)}`
  return BLOCK_RE.test(block) ? { block } : { why: `its key cannot be a block key (“${block.slice(0, 80)}”)`, outside: false }
}

// The keys of the items whose key is the catalogue's: every material (its group is in the key) and every mix (its
// block id is). `data` and `blocks` are the old tab's own catalogue files as data (its data.js ASDATA and blockdata.js
// ASBLOCKS); the key is made exactly as the old tab made it (sendkind.js skLibKey, skFit, skHash8), so a block here is
// the block the website knows.
export function keysFromCatalogue(data: unknown, blocks: unknown): Record<string, string> {
  const out: Record<string, string> = {}
  const hash8 = (s: string): string => {
    let h = 0x811c9dc5
    for (let i = 0; i < s.length; i++) {
      h ^= s.charCodeAt(i)
      h = Math.imul(h, 0x01000193) >>> 0
    }
    return `0000000${h.toString(16)}`.slice(-8)
  }
  const sk = (s: unknown): string => String(s ?? '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')
  const fit = (key: string): string => {
    const k = key.replace(/-+/g, '-').replace(/^-+|-+$/g, '')
    return k.length <= 80 ? k : `${k.slice(0, 71).replace(/-+$/, '')}-${hash8(k)}`
  }
  for (const cat of isObj(data) && Array.isArray(data.materials) ? data.materials : []) {
    if (!Array.isArray(cat) || typeof cat[0] !== 'string' || !Array.isArray(cat[1])) continue
    for (const sub of cat[1]) {
      if (!Array.isArray(sub) || typeof sub[0] !== 'string' || typeof sub[1] !== 'string') continue
      for (const name of sub[1].split('|')) {
        const at = `Material|${cat[0]}|${slug(name)}`
        // The first group that lists the item, as the old tab found it (as1.js subOf).
        if (name && out[at] === undefined) out[at] = fit(`material-${[cat[0], sub[0], name].map(sk).filter(Boolean).join('-')}`)
      }
    }
  }
  for (const [id, node] of Object.entries(isObj(blocks) && isObj(blocks.nodes) ? blocks.nodes : {})) {
    if (isObj(node) && node.kind === 'planned' && typeof node.name === 'string' && node.name) out[`Mix|mix|${slug(node.name)}`] = fit(`mix-${sk(id.replace(/^planned:/, ''))}`)
  }
  return out
}

// ---- The old stores as they are (for the last check) ----

function snapshot(dirs: string[]): Map<string, string> {
  const out = new Map<string, string>()
  const walk = (dir: string): void => {
    let names: fs.Dirent[]
    try {
      names = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const e of names) {
      const full = path.join(dir, e.name)
      if (e.isDirectory()) walk(full)
      else if (e.isFile()) {
        try {
          const st = fs.statSync(full)
          // Small files by content, big ones by size and time (the pictures: thousands of them).
          out.set(full, st.size <= 4_000_000 ? `${st.size}:${sha256(fs.readFileSync(full))}` : `${st.size}:${st.mtimeMs}`)
        } catch {
          out.set(full, 'unreadable')
        }
      }
    }
  }
  for (const d of dirs) walk(d)
  return out
}

// A file of the old stores by its place, as a miss names it: "projects/p-app/storage.json" says whose board it was
// (a bare "storage.json" did not, 2026-11-23).
function storePlace(file: string, dirs: string[]): string {
  for (const d of dirs) {
    const rel = path.relative(d, file)
    if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) return rel.split(path.sep).join('/')
  }
  return path.basename(file)
}

// Every file of the old stores by size and time only: cheap enough to take twice a few seconds apart (the real run's
// quiet window), where `snapshot` reads every small file.
export function storeStamps(dirs: string[]): Map<string, string> {
  const out = new Map<string, string>()
  const walk = (dir: string): void => {
    let names: fs.Dirent[]
    try {
      names = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const e of names) {
      const full = path.join(dir, e.name)
      if (e.isDirectory()) walk(full)
      else if (e.isFile()) {
        try {
          const st = fs.statSync(full)
          out.set(full, `${st.size}:${st.mtimeMs}`)
        } catch {
          out.set(full, 'unreadable')
        }
      }
    }
  }
  for (const d of dirs) walk(d)
  return out
}
// The files whose stamp differs, by their place.
export function storesChanged(before: Map<string, string>, after: Map<string, string>, dirs: string[]): string[] {
  return [...new Set([...before.keys(), ...after.keys()])].filter((f) => before.get(f) !== after.get(f)).map((f) => `${storePlace(f, dirs)}: ${before.has(f) ? (after.has(f) ? 'changed' : 'gone') : 'new'}`)
}

// ---- Is the old flow at work? (the real run's preflight) ----
//
// The owner's answer to the plan's first question (BUILD_ORDER, 2026-11-23): "Freeze the old one, then replace it":
// the old flow stays in place but held, and the two never run side by side. A column of an old board whose helper is
// still at work saves its board while the importer reads it (2026-11-23: Evani.App's own project tab saved
// projects/p-app/storage.json inside the real run, so its fifth check failed). This says, for every board of every
// project, which columns are at work: shown running or queued, with a helper Evani.App says is at work, or one it could
// not tell about. A look only: it settles, wakes and stops nothing, and writes nothing.
const AT_WORK_STATES = ['working', 'starting', 'queued', 'running', 'waiting']
export interface BusyColumn {
  project: string
  project_name: string
  column: number
  name: string
  why: string
}
export async function oldFlowAtWork(src: MigrateSources): Promise<BusyColumn[]> {
  const plan = readPlan(src)
  const names = new Map(src.projects.map((p) => [p.id, p.name]))
  const out: BusyColumn[] = []
  for (const c of plan.columns.filter((x) => x.onBoard && x.working)) {
    const why: string[] = []
    for (const h of c.helpers) {
      const list = src.helpers?.[c.project]
      let live: MigrateHelper | null | undefined = list ? list.find((x) => x.agent === h.agent) ?? null : undefined
      if (live === undefined && src.helperNow) {
        try {
          live = await src.helperNow(c.project, h.agent)
        } catch {
          live = undefined
        }
      }
      if (live === null) continue
      if (live !== undefined) {
        const over = OVER_STATES.includes(live.state) || (live.cause !== undefined && END_CAUSES.includes(live.cause))
        if (!over && AT_WORK_STATES.includes(live.state)) why.push(`its ${h.role} ${h.agent} is at work (${live.state})`)
      } else if (!OVER_STATES.includes(h.state)) why.push(`whether its ${h.role} ${h.agent} is still at work could not be read (the board last saw it ${h.state || 'with no state'})`)
    }
    if (why.length > 0) out.push({ project: c.project, project_name: names.get(c.project) ?? c.project, column: c.col, name: c.name, why: why.join('; ') })
  }
  return out
}

function pictureExt(b: Uint8Array): string | null {
  if (b.length > 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return 'png'
  if (b.length > 3 && b[0] === 0xff && b[1] === 0xd8) return 'jpg'
  if (b.length > 12 && b[0] === 0x52 && b[1] === 0x49 && b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50) return 'webp'
  return null
}
// A round's picture: the first place that still has one.
function pictureOf(r: OldRound): { bytes: Buffer; ext: string } | null {
  for (const p of r.pictures) {
    let bytes: Buffer | null = null
    if ('file' in p) {
      try {
        bytes = fs.readFileSync(p.file)
      } catch {
        bytes = null
      }
    } else {
      const m = /^data:image\/(?:png|jpeg|webp);base64,([A-Za-z0-9+/=]+)$/.exec(p.data)
      bytes = m ? Buffer.from(m[1], 'base64') : null
    }
    const ext = bytes && bytes.length > 0 ? pictureExt(bytes) : null
    if (bytes && ext) return { bytes, ext }
  }
  return null
}

// ---- The website's blocks (for the fourth check): only ever read ----

// One read of the website: a path under /v1/public/, asked unsigned. This is all `readWebsite` is handed, so it has
// nothing to send with.
export type WebsiteGet = (path: string, query?: Record<string, string>) => Promise<{ status: number; data: unknown }>
const LIST_PAGE = 200
// Every listed block with its live version: the block index (the rebuild's W-1) where the website has it, else its
// public list of cards, which every version of the website has. A list page holds 200 cards at most: a full one is
// asked for again kind by kind and the answers are joined.
export async function readWebsite(get: WebsiteGet): Promise<WebsiteBlocks | { why: string }> {
  const ask = async (p: string, query?: Record<string, string>): Promise<{ status: number; data: unknown }> => {
    try {
      const r = await get(p, query)
      return { status: Number(r?.status) || 0, data: r?.data ?? null }
    } catch {
      return { status: 0, data: null }
    }
  }
  const index = await ask('/v1/public/commons/index')
  if (index.status === 200 && isObj(index.data) && Array.isArray(index.data.blocks)) {
    const blocks = listOf(index.data.blocks)
      .filter((b) => typeof b.block === 'string' && BLOCK_RE.test(b.block))
      .map((b) => ({ block: b.block as string, version: isObj(b.live) && typeof b.live.version === 'string' ? b.live.version : null }))
    return { source: 'index', words: 'The website’s block index was read', blocks }
  }
  const cards = (data: unknown): Obj[] | null => (isObj(data) && Array.isArray(data.items) ? listOf(data.items) : null)
  const list = await ask('/v1/public/commons')
  const first = list.status === 200 ? cards(list.data) : null
  if (first === null) return { why: `the website could not be read (the block index answered ${index.status}, the public list ${list.status})` }
  const all = [...first]
  let cut = false
  if (first.length >= LIST_PAGE) {
    for (const kind of ['model', 'material', 'mix', 'mechanic']) {
      const page = await ask('/v1/public/commons', { kind })
      const more = page.status === 200 ? cards(page.data) : null
      if (more === null || more.length >= LIST_PAGE) cut = true
      all.push(...(more ?? []))
    }
  }
  const blocks = new Map<string, string | null>()
  for (const card of all) {
    if (typeof card.id !== 'string' || !BLOCK_RE.test(card.id)) continue
    const version = isObj(card.published) && typeof card.published.version_id === 'string' ? card.published.version_id : null
    if (version !== null || !blocks.has(card.id)) blocks.set(card.id, version)
  }
  return { source: 'list', words: `The block index is not live on the website (it answered ${index.status}): its public list was read instead${cut ? ' (a page of it was full, so the list may be cut short)' : ''}`, blocks: [...blocks].map(([block, version]) => ({ block, version })) }
}

// ---- The helpers of a column the old board showed at work ----

// A helper that is over for good, as the old tab read it (as2.js OVER and END_CAUSES): a done or failed one whose turn
// ended can still be woken, so it is not gone.
const OVER_STATES = ['stopped', 'gone', 'cancelled', 'canceled']
const END_CAUSES = ['stopped', 'replaced', 'restart', 'closed', 'lost', 'archived', 'gone', 'start-failed']
// Why a column the old board showed at work comes over stopped all the same: what became of its helpers. `now`: one
// helper as Evani.App knows it at this moment (null: it has none such; undefined: not read, so only the board's own
// record of it is known).
function workNote(c: OldColumn, now: (agent: string) => MigrateHelper | null | undefined): { note: string; helpers: 'gone' | 'listed' | 'unknown' | 'none' } | null {
  if (!c.working) return null
  const showed = `the old board showed it ${c.st}`
  if (c.helpers.length === 0) return { note: `${showed}, and it has no helper on record`, helpers: 'none' }
  const seen = c.helpers.map((h) => {
    const live = now(h.agent)
    if (live === null) return { ...h, read: true, is: 'gone' as const, how: 'no longer listed' }
    if (live !== undefined) {
      const over = OVER_STATES.includes(live.state) || (live.cause !== undefined && END_CAUSES.includes(live.cause))
      return over ? { ...h, read: true, is: 'gone' as const, how: [live.state, live.cause].filter((x, i, a) => !!x && a.indexOf(x) === i).join(', ') || 'ended' } : { ...h, read: true, is: 'listed' as const, how: live.state || 'no state' }
    }
    return OVER_STATES.includes(h.state) ? { ...h, read: false, is: 'gone' as const, how: 'the board’s own record' } : { ...h, read: false, is: 'unknown' as const, how: h.state || 'with no state' }
  })
  if (seen.every((h) => h.is === 'gone' && h.read)) return { note: `${showed}, and its helper${seen.length > 1 ? 's are' : ' is'} gone (${seen.map((h) => `${h.role} ${h.agent}: ${h.how}`).join('; ')})`, helpers: 'gone' }
  const parts = seen.map((h) => (h.is === 'gone' ? `its ${h.role} ${h.agent} is gone (${h.how})` : h.is === 'listed' ? `its ${h.role} ${h.agent} is still listed (${h.how}) and is not carried over` : `whether its ${h.role} ${h.agent} is still there was not read (the board last saw it ${h.how})`))
  return { note: `${showed}; ${parts.join('; ')}`, helpers: seen.some((h) => h.is === 'listed') ? 'listed' : seen.every((h) => h.is === 'gone') ? 'gone' : 'unknown' }
}

// ---- The importer ----

// Why an imported column is stopped (its record's and the gate's words).
export const STOP_WHY = 'migrated from the old board: it starts again on the owner’s own Go'

export async function migrate(src: MigrateSources, options: MigrateOptions): Promise<MigrationReport> {
  const before = snapshot([src.boardsDir, src.globalDir])
  const plan = readPlan(src)
  const names = new Map(src.projects.map((p) => [p.id, p.name]))
  // A project that is gone has the one name the old records kept for it, if any.
  for (const [id, u] of plan.unknown) names.set(id, `unknown project${u.says ? ` (${u.says})` : ''}`)
  const keys = src.keys ?? {}
  const at = options.at
  const problems = [...plan.problems]
  if (plan.journal > 0) problems.push(`${plan.journal} journal entries of the old boards were not yet in a board’s state: open the old tab once so that it takes them in, then run this again`)

  // What becomes what.
  interface Target {
    c: OldColumn
    id: string
    block: string
    record: boolean
    why: string
    // For a column record the old board showed at work: why it is stopped all the same.
    work: ReturnType<typeof workNote>
  }
  // What became of the helpers of the columns a board shows at work (the others' are not asked for).
  const helperNow = new Map<string, MigrateHelper | null>()
  for (const c of plan.columns.filter((x) => x.onBoard && x.working && !x.unknown)) {
    for (const h of c.helpers) {
      const list = src.helpers?.[c.project]
      let live: MigrateHelper | null | undefined = list ? list.find((x) => x.agent === h.agent) ?? null : undefined
      if (live === undefined && src.helperNow) {
        try {
          live = await src.helperNow(c.project, h.agent)
        } catch {
          live = undefined
        }
      }
      if (live !== undefined) helperNow.set(`${c.project}|${h.agent}`, live)
    }
  }
  const targets: Target[] = []
  const leftOut: MigrationReport['left_out'] = []
  const scoredLost: string[] = []
  const firstOfBlock = new Map<string, OldColumn>()
  const sorted = [...plan.columns].sort((a, b) => (a.project === b.project ? a.col - b.col || a.order - b.order : a.project < b.project ? -1 : 1))
  // The column of a block, as the old tab's tree picked it: the one at work, else the first on the board.
  for (const c of sorted.filter((x) => x.onBoard).sort((a, b) => Number(b.working) - Number(a.working) || a.order - b.order)) {
    const b = blockOf(c, keys)
    if ('block' in b && !firstOfBlock.has(`${c.project}|${b.block}`)) firstOfBlock.set(`${c.project}|${b.block}`, c)
  }
  for (const c of sorted) {
    const id = `${c.project}:${c.col}`
    const b = blockOf(c, keys)
    const scored = [...c.rounds.values()].filter((r) => r.score !== null).length
    if (!('block' in b)) {
      leftOut.push({ project: c.project, column: id, name: c.name, why: b.why, rounds: c.rounds.size, scored })
      if (!b.outside && scored > 0) scoredLost.push(`${id} (${c.name}): ${scored} scored rounds stay in the old store only: ${b.why}`)
      continue
    }
    const first = firstOfBlock.get(`${c.project}|${b.block}`)
    const record = c.onBoard && first === c && !c.unknown
    const why = record ? '' : c.unknown ? 'its project is no longer in Evani.App (unknown project): its rounds are kept under their block' : !c.onBoard ? 'its column is no longer on the board: its rounds are kept under their block' : `column ${first?.col} already works on this block in this project: its rounds are kept under their block`
    targets.push({ c, id, block: b.block, record, why, work: record ? workNote(c, (agent) => (helperNow.has(`${c.project}|${agent}`) ? helperNow.get(`${c.project}|${agent}`) : undefined)) : null })
  }

  // The rounds, each with its id and its record (the picture is filled in when it is read).
  interface RoundPlan {
    t: Target
    r: OldRound
    id: string
    picture: { bytes: Buffer; ext: string; sha: string } | null
    record: RoundRecord
  }
  const rounds: RoundPlan[] = []
  const twice: string[] = []
  const seen = new Set<string>()
  for (const t of targets) {
    for (const r of [...t.c.rounds.values()].sort((a, b) => a.n - b.n)) {
      const seed = crypto.createHash('sha256').update(`evani-commons-migrate|${r.from}`).digest()
      const id = newRoundId(r.at !== null && r.at > 0 && r.at < 4_102_444_800_000 ? Math.floor(r.at) : 0, (n) => new Uint8Array(seed.subarray(0, n)))
      if (seen.has(id)) {
        twice.push(`${t.id} round ${r.n} (${r.from})`)
        continue
      }
      seen.add(id)
      const got = pictureOf(r)
      const picture = got ? { ...got, sha: sha256(got.bytes) } : null
      const legacy: RoundLegacy = { from: r.from, at: isoOf(r.at), score: r.score, self: r.self, reviewer: r.reviewer, note: r.note, wrong: r.wrong, fixes: r.fixes, reviews: r.reviews.slice(0, 50), picture: picture?.sha ?? null, reference: r.reference, fold: r.fold, ...(r.build ?? {}) }
      const record: RoundRecord = { v: 1, round: id, block: t.block, n: r.n, column: t.id, install: options.install, base: { kind: 'none', version: null, commit: NO_COMMIT }, built_from: [], build: null, review: null, verdict: null, fold: null, pack: null, send: null, legacy }
      const bad = roundProblem(record)
      if (bad) {
        problems.push(`${t.id} round ${r.n} cannot be written as a record: ${bad}`)
        continue
      }
      rounds.push({ t, r, id, picture, record })
    }
  }

  // ---- Did an old store change while it was read? (before anything is written) ----
  // The fifth check used to be made only after the ledger was written, so a store an old tab saved while the stores were
  // read (2026-11-24 05:55:55Z: "projects/p-app/storage.json: changed" and "storage.json: changed", the tabs saving as
  // they opened after the restart, after the quiet window had passed) failed it with 29 lines already in the ledger. Now
  // the stores are looked at again once everything is read, pictures included: changed, and the real run writes nothing.
  const dirs = [src.boardsDir, src.globalDir]
  const whileRead = options.dryRun ? [] : storesChanged(before, snapshot(dirs), dirs)
  if (whileRead.length > 0) problems.push(`An old store changed while it was read (${whileRead.slice(0, 3).join('; ')}): nothing was written. An old Evani.commons tab is still saving: run it again once it is quiet`)

  // ---- Writing (never in a dry run, nor after a store changed while it was read) ----
  const written = { lines: 0, columns: 0, rounds: 0, blocks: 0, pictures: 0 }
  let holdNow = 'on (a dry run changes nothing: the real run carries Hold all over ON)'
  let out: { rounds: Record<string, RoundRecord>; folded: Set<string>; early: Set<string> } | null = null
  // An early fold's line, by what it is of: the fold's old name and its commit (none: only its note was found).
  const earlyKey = (from: unknown, commit: unknown): string => `${String(from)}|${typeof commit === 'string' ? commit : ''}`
  // The fold lines the ledger's log holds: every fold commit that has a line, and the early folds' lines.
  const foldLines = async (): Promise<{ folded: Set<string>; early: Set<string> }> => {
    const folded = new Set<string>()
    const early = new Set<string>()
    let log = ''
    try {
      log = await fs.promises.readFile(path.join(options.ledgerDir, 'events.jsonl'), 'utf8')
    } catch {
      // no log yet
    }
    for (const l of log.split('\n')) {
      if (!l.includes('"fold"')) continue
      try {
        const e = JSON.parse(l) as Obj
        if (e.type !== 'migrated' || !isObj(e.data) || !isObj(e.data.fold)) continue
        if (typeof e.data.fold.commit === 'string') folded.add(e.data.fold.commit)
        if (e.round === undefined && typeof e.data.block === 'string') early.add(earlyKey(e.data.from, e.data.fold.commit))
      } catch {
        // a line cut short: the ledger's own report says it
      }
    }
    return { folded, early }
  }
  // Every record of an old round the ledger's log ever had from the importer, oldest first, by round id: what a later run
  // must never lose (2026-11-24 05:55:55Z: column 76's rounds 1 to 3, by then off the old board, were read back with their
  // stars only, and the rewrite dropped their totals and categories).
  const legacyLines = async (): Promise<Map<string, RoundLegacy[]>> => {
    const out = new Map<string, RoundLegacy[]>()
    let log = ''
    try {
      log = await fs.promises.readFile(path.join(options.ledgerDir, 'events.jsonl'), 'utf8')
    } catch {
      return out
    }
    for (const l of log.split('\n')) {
      if (!l.includes('"migrated"') || !l.includes('"legacy"')) continue
      try {
        const e = JSON.parse(l) as Obj
        const r = isObj(e.data) && isObj(e.data.records) && isObj(e.data.records.round) ? e.data.records.round : null
        if (e.type !== 'migrated' || r === null || typeof r.round !== 'string' || !isObj(r.legacy)) continue
        out.set(r.round, [...(out.get(r.round) ?? []), r.legacy as unknown as RoundLegacy])
      } catch {
        // a line cut short: the ledger's own report says it
      }
    }
    return out
  }
  if (!options.dryRun && whileRead.length === 0) {
    const ledger = await openLedger(options.ledgerDir, { pidStarted: realPidStarted })
    try {
      if (ledger.report.damaged) throw new Error(`the ledger’s log is damaged (${ledger.report.damaged.words}): nothing was brought over`)
      const artefacts: ArtefactStore = await openArtefacts(path.join(options.ledgerDir, 'artefacts'))
      const gate = openGate(ledger)
      const write = async (batch: LedgerLine[], records: LedgerRecords): Promise<void> => {
        await ledger.append(batch, records)
        written.lines += batch.length
      }
      // Hold all first: nothing of what follows can start anything.
      const held = await gate.hold(true, 'machine', 'carried over by the migration: Hold all stays on until the owner lifts it', at)
      if (!held.ok) throw new Error(`Hold all could not be set: ${held.words}`)
      if (!held.already) written.lines += 1
      holdNow = `on (${held.words})`
      const everBefore = new Set(ledger.columnsEver())
      const block = (key: string, type: string): BlockRecord | undefined => {
        if (ledger.block(key) !== null) return undefined
        written.blocks += 1
        return { v: 1, block: key, kind: kindOf(type, key), composite_of: [], live: null, local: null, held: null, claim: null, flags: [] }
      }
      for (const t of targets) {
        if (!t.record) continue
        // A column the ledger ever knew is left as it is: imported before, or removed by the owner since.
        if (!everBefore.has(t.id) && ledger.column(t.id) === null) {
          const last = Math.max(0, ...t.c.rounds.keys())
          const record: ColumnRecord = { ...newColumn(t.id, t.block, at), n: last, stop: { by: 'machine', why: STOP_WHY, at } }
          const made = block(t.block, t.c.type)
          // A column the old board showed at work says why it is stopped all the same: nothing of "running" comes over.
          const words = line(`Column ${t.c.col} (${t.block}) was brought over from the old board, stopped: ${t.c.rounds.size} rounds${t.work ? `; ${t.work.note}` : ''}`, 400)
          await write([{ at, who: 'migrate', type: 'migrated', column: t.id, words, data: { from: 'board', name: t.c.name, rounds: t.c.rounds.size, ...(t.work ? { was: t.c.st, helpers: t.work.helpers, why: t.work.note } : {}) } }], { column: record, ...(made ? { block: made } : {}) })
          written.columns += 1
        }
        // Its stop is the gate's too (also when an earlier run was cut short between the two).
        const now = ledger.column(t.id)
        if (now !== null && now.stop !== null && now.stop.why === STOP_WHY && !Object.hasOwn(gate.read().stops, t.id)) {
          const stopped = await gate.stop(t.id, 'machine', STOP_WHY, now.stop.at)
          if (!stopped.ok) throw new Error(`Column ${t.id} could not be stopped: ${stopped.words}`)
          if (!stopped.already) written.lines += 1
        }
      }
      const history = await legacyLines()
      for (const p of rounds) {
        const have = ledger.round(p.id)
        // A round of the new flow's own is never written over.
        if (have !== null && have.legacy === undefined) continue
        if (have !== null) {
          // Brought over already: what the old stores say now is added to what the ledger ever held of it, and nothing
          // it held is lost (a later read that says less, such as a column taken off the old board, keeps the fuller one).
          const merged = keptLegacy([...(history.get(p.id) ?? []), have.legacy as RoundLegacy], p.record.legacy as RoundLegacy)
          const record = { ...p.record, legacy: merged }
          if (roundProblem(record) === null) p.record = record
          if (stable(have.legacy) === stable(p.record.legacy)) continue
        }
        if (p.picture) {
          const kept = await artefacts.put(p.picture.bytes, p.picture.ext, { expect: p.picture.sha })
          if (!kept.already) written.pictures += 1
        }
        const made = block(p.t.block, p.t.c.type)
        // Its picture: read now, or kept from an earlier run (the ledger's store keeps every picture it was given).
        const pictured = p.picture !== null || (p.record.legacy as RoundLegacy).picture !== null
        const batch: LedgerLine[] = [{ at, who: 'migrate', type: 'migrated', column: p.t.id, round: p.id, words: `Round ${p.r.n} of ${p.t.block} was brought over from the old board${p.r.score && scoreText100(p.r.score) ? ` (${scoreText100(p.r.score)})` : ' (not scored)'}${pictured ? '' : ': its picture is missing'}`, data: { from: p.r.from, picture: pictured ? 'kept' : 'missing' } }]
        const folds = p.r.commits.length > 0 ? p.r.commits : p.r.fold ? [null] : []
        // A fold of the old flow is history too: a `migrated` line that says so, never a `folded` line (in this log a
        // `folded` line is the new flow's own act, with a trusted verdict behind it and an open gate).
        for (const c of folds) batch.push({ at, who: 'migrate', type: 'migrated', column: p.t.id, round: p.id, words: `Round ${p.r.n} of ${p.t.block} was folded in by the old flow${c ? ` (commit ${c.commit.slice(0, 8)})` : ' (only its note was found)'}`, data: { from: p.r.from, fold: { commit: c ? c.commit : null, at: c ? c.at : (p.r.fold as NonNullable<RoundLegacy['fold']>).at } } })
        await write(batch, { round: p.record, ...(made ? { block: made } : {}) })
        written.rounds += 1
      }
      // The folds from before the column boards: history on their block. A line each with no column and no round
      // (there was neither), and no record of a block or a round is made for it.
      const earlyHave = (await foldLines()).early
      for (const e of plan.earlyFolds) {
        for (const c of e.commits.length > 0 ? e.commits : [null]) {
          if (earlyHave.has(earlyKey(e.from, c?.commit))) continue
          await write([{ at, who: 'migrate', type: 'migrated', words: line(`An early fold of the old flow (before the column boards) is kept on ${e.block}: ${e.name} round ${e.n}${c ? ` (commit ${c.commit.slice(0, 8)})` : ' (only its note was found)'}`, 400), data: { from: e.from, block: e.block, name: e.name, n: e.n, stars: e.stars, fold: { commit: c ? c.commit : null, at: c ? c.at : e.at } } }], {})
        }
      }
      if (written.lines > 0) await write([{ at, who: 'migrate', type: 'migrated', words: `The old boards were brought over: ${written.columns} columns (stopped), ${written.rounds} rounds, ${written.pictures} pictures; Hold all is on`, data: { columns: written.columns, rounds: written.rounds, pictures: written.pictures, blocks: written.blocks } }], {})
      // What the ledger now holds, for the checks.
      out = { rounds: ledger.rounds(), ...(await foldLines()) }
    } finally {
      await ledger.close()
    }
  }

  // ---- The five checks (DESIGN 10) ----
  const outOf = (t: Target): number => (out ? rounds.filter((p) => p.t === t && out.rounds[p.id]?.legacy?.from === p.r.from).length : rounds.filter((p) => p.t === t).length)
  const countMisses = targets.filter((t) => outOf(t) !== t.c.rounds.size).map((t) => `${t.id}: ${t.c.rounds.size} rounds in the old stores, ${outOf(t)} ${out ? 'in the ledger' : 'would be written'}`)
  const scoredMisses = [...scoredLost, ...twice.map((w) => `${w}: a second round of the same old name`), ...rounds.filter((p) => p.r.score !== null && out !== null && !out.rounds[p.id]).map((p) => `${p.t.id} round ${p.r.n}: scored, and not in the ledger`)]
  // The fold commits that get a line: the ones the ledger's log holds, or (a dry run) the ones on a round to be written
  // and the early folds', which are written on their block.
  const foldedOut = out ? out.folded : new Set([...rounds.flatMap((p) => p.r.commits.map((c) => c.commit)), ...plan.earlyFolds.flatMap((e) => e.commits.map((c) => c.commit))])
  // An early fold counts when each of its lines is there: one for each of its commits, or the one for its note.
  const earlyMisses = out === null ? [] : plan.earlyFolds.filter((e) => (e.commits.length > 0 ? e.commits : [null]).some((c) => !out.early.has(earlyKey(e.from, c?.commit)))).map((e) => `fold: ${e.name} round ${e.n} (an early fold, kept on ${e.block}): its line is not in the ledger`)
  const foldMisses = [...plan.unmatchedFolds, ...earlyMisses, ...plan.foldCommits.filter((c) => !foldedOut.has(c.commit) && !plan.unmatchedCommits.has(c.commit)).map((c) => `commit ${c.commit.slice(0, 8)} (${c.subject.slice(0, 80)}) has no line: its column was not brought over`)]
  const blocksOut = new Set(targets.map((t) => t.block))
  // The website's blocks: as `readWebsite` read them, or a list of the ones with a version handed in by hand.
  const site = src.website && 'blocks' in src.website ? src.website : null
  const siteWhy = src.website && 'why' in src.website ? src.website.why : 'the website’s list was not handed in'
  const online: { block: string; version: string | null }[] | null = site ? site.blocks : src.online ? src.online.map((block) => ({ block, version: '' })) : null
  const versions = online?.filter((b) => b.version !== null) ?? []
  // Changed while the stores were read: nothing was written. Changed later, while the ledger was written: what was written
  // is what was read before it, and running it again brings the change over (it writes nothing that is there already).
  const changed = whileRead.length > 0 ? whileRead.map((m) => `${m} (while the old stores were read: nothing was written)`) : storesChanged(before, snapshot(dirs), dirs).map((m) => (options.dryRun ? m : `${m} (after the old stores were read, while the ledger was written: run it again to bring the change over)`))
  const checks: MigrationCheck[] = [
    { id: 1, words: 'Rounds in equal rounds out, for every column', ok: countMisses.length === 0, misses: countMisses },
    { id: 2, words: 'Every scored round has a round in the ledger', ok: scoredMisses.length === 0, misses: scoredMisses },
    { id: 3, words: 'Every fold of the old flow has its line, on its round or (an early fold) on its block', ok: src.folds ? foldMisses.length === 0 : null, misses: src.folds ? foldMisses : ['no fold lines or fold commits were handed in: not checked'] },
    // A block the website lists with no version yet has nothing to map: only the ones with a version are asked for.
    { id: 4, words: 'Every version on the website maps to a block', ok: online === null ? null : versions.every((b) => blocksOut.has(b.block)), misses: online === null ? [`${siteWhy}: not checked (the first heartbeat lists what is ahead, behind or missing)`] : versions.filter((b) => !blocksOut.has(b.block)).map((b) => `${b.block}${b.version ? ` (version ${b.version})` : ''} is on the website and no column or round here names it (the heartbeat lists it as missing on this PC)`) },
    { id: 5, words: 'Nothing in an old store was written', ok: changed.length === 0, misses: changed }
  ]

  // ---- The report ----
  const columns: MigrationColumn[] = targets.map((t) => {
    const mine = rounds.filter((p) => p.t === t)
    let submit: MigrationColumn['submit'] = null
    if (t.record) {
      const first = online === null ? null : !online.some((b) => b.block === t.block && b.version !== null)
      const kept = new Set(mine.flatMap((p) => (p.picture ? [p.picture.sha] : [])))
      const s = adoptPlan(mine.map((p) => p.record), t.id, { kept: (sha) => kept.has(sha), there: () => null, first })
      submit = 'adopt' in s ? { path: s.adopt.path, round: s.adopt.round.n, why: '' } : { path: 'new', round: s.round?.n ?? null, why: s.fresh }
    }
    return {
      project: t.c.project,
      project_name: names.get(t.c.project) ?? '',
      column: t.id,
      name: t.c.name,
      block: t.block,
      on_board: t.c.onBoard,
      kept_as: t.record ? 'column' : 'rounds',
      why: t.why,
      was: t.c.st,
      stop_note: t.work?.note ?? '',
      rounds: t.c.rounds.size,
      scored: mine.filter((p) => p.r.score !== null).length,
      reviews: mine.reduce((n, p) => n + p.r.reviews.length, 0),
      pictures: { found: mine.filter((p) => p.picture !== null).length, missing: mine.filter((p) => p.picture === null).length },
      folds: mine.filter((p) => p.r.fold !== null).length,
      sends: t.c.sends,
      submit
    }
  })
  const sum = (f: (c: MigrationColumn) => number): number => columns.reduce((n, c) => n + f(c), 0)
  const totals = {
    boards: plan.boards,
    columns: plan.columns.length,
    column_records: targets.filter((t) => t.record).length,
    rounds_in: plan.columns.reduce((n, c) => n + c.rounds.size, 0),
    rounds_out: rounds.length,
    scored: sum((c) => c.scored),
    reviews: sum((c) => c.reviews),
    pictures_found: sum((c) => c.pictures.found),
    pictures_missing: sum((c) => c.pictures.missing),
    folds: sum((c) => c.folds),
    early_folds: plan.earlyFolds.length,
    fold_commits: plan.foldCommits.length,
    sends: sum((c) => Object.values(c.sends).reduce((a, b) => a + b, 0)),
    left_out: leftOut.length
  }
  const ok = checks.every((c) => c.ok !== false) && problems.length === 0
  const words = `${options.dryRun ? 'Dry run' : 'Migration'}: ${totals.column_records} columns and ${totals.rounds_out} rounds ${options.dryRun ? 'would be' : 'are'} in the ledger (${totals.pictures_missing} pictures missing, ${totals.folds} folds${totals.early_folds ? ` and ${totals.early_folds} early folds` : ''}); ${checks.filter((c) => c.ok === false).length} checks failed, ${checks.filter((c) => c.ok === null).length} not made`
  const report: MigrationReport = {
    dry_run: options.dryRun,
    at,
    ok,
    words,
    checks,
    totals,
    written,
    hold: { before: plan.holdBefore, now: holdNow },
    columns,
    left_out: leftOut,
    early_folds: plan.earlyFolds.map((e) => ({ name: e.name, round: e.n, block: e.block, stars: e.stars, at: e.at, commits: e.commits.map((c) => c.commit) })),
    unknown_boards: [...plan.unknown.values()].map((u) => ({ board: u.board, says: u.says, columns: u.columns, names: u.names, rounds: u.rounds, scored: u.scored, kept: u.kept, why: u.why })),
    // Each round whose picture is gone, in the table's order (project, column, round), so it can be shot again.
    missing_pictures: rounds.filter((p) => p.picture === null).map((p) => ({ project: p.t.c.project, project_name: names.get(p.t.c.project) ?? '', column: p.t.id, name: p.t.c.name, block: p.t.block, round: p.r.n, scored: p.r.score !== null })),
    website: site ? { source: site.source, listed: site.blocks.length, versions: versions.length, words: site.words } : null,
    problems,
    text: ''
  }
  report.text = reportText(report)
  if (options.reportFile) {
    await fs.promises.mkdir(path.dirname(options.reportFile), { recursive: true })
    await fs.promises.writeFile(options.reportFile, report.text, 'utf8')
  }
  return report
}

const cell = (v: unknown): string => String(v).replace(/\|/g, '/').replace(/\s+/g, ' ')
export function reportText(r: MigrationReport): string {
  const t = r.totals
  const mark = (ok: boolean | null): string => (ok === null ? 'not made' : ok ? 'passed' : 'FAILED')
  const sends = (s: Record<string, number>): string => Object.keys(s).sort().map((k) => `${s[k]} ${k}`).join(', ') || '-'
  const out: string[] = [
    `# Evani.commons migration report (${r.dry_run ? 'dry run: nothing was written' : 'real run'})`,
    '',
    `Made at ${r.at}. ${r.words}.`,
    '',
    `Hold all before: ${r.hold.before}. Hold all now: ${r.hold.now}.`,
    '',
    '## The five checks',
    '',
    ...r.checks.flatMap((c) => [`${c.id}. ${c.words}: **${mark(c.ok)}**`, ...c.misses.map((m) => `   - ${m}`)]),
    '',
    '## Totals',
    '',
    `- Boards read: ${t.boards}. Columns found: ${t.columns} (${t.column_records} become column records, ${t.columns - t.column_records - t.left_out} keep their rounds only, ${t.left_out} are left where they are).`,
    `- Rounds in the old stores: ${t.rounds_in}. Rounds in the ledger: ${t.rounds_out}. Scored: ${t.scored}. Reviews sent back: ${t.reviews}.`,
    `- Pictures found: ${t.pictures_found}. Pictures missing (the round is kept): ${t.pictures_missing}.`,
    `- Folds on a round: ${t.folds}. Early folds kept on their block: ${t.early_folds}. Fold commits read: ${t.fold_commits}.`,
    `- Sends the old tab recorded: ${t.sends} (not brought over as a state: the first heartbeat works out what is unsent).`,
    ...(r.website ? [`- The website: ${r.website.listed} blocks listed, ${r.website.versions} with a version. ${r.website.words}.`] : []),
    ...(r.dry_run ? [] : [`- Written this run: ${r.written.lines} log lines, ${r.written.columns} columns, ${r.written.rounds} rounds, ${r.written.blocks} blocks, ${r.written.pictures} pictures.`]),
    '',
    '## Each column',
    '',
    '| Project | Column | Block | Kept as | Rounds | Scored | Reviews | Pictures found | Pictures missing | Folds | Sends |',
    '|---|---|---|---|---|---|---|---|---|---|---|',
    ...r.columns.map((c) => `| ${cell(c.project_name || c.project)} | ${cell(c.column.slice(c.column.lastIndexOf(':') + 1))} ${cell(c.name)} | ${cell(c.block)} | ${c.kept_as === 'column' ? `a column, stopped${c.stop_note ? ` (${cell(c.stop_note)})` : ''}` : `rounds only (${cell(c.why)})`} | ${c.rounds} | ${c.scored} | ${c.reviews} | ${c.pictures.found} | ${c.pictures.missing} | ${c.folds} | ${cell(sends(c.sends))} |`),
    '',
    '## What Submit keeps, by column',
    '',
    ...(() => {
      const mine = r.columns.filter((c) => c.submit !== null)
      if (mine.length === 0) return ['- No column record.']
      const n = (path: string): number => mine.filter((c) => c.submit?.path === path).length
      const how = (s: NonNullable<MigrationColumn['submit']>): string => (s.path === 'rescore' ? `round ${s.round} kept: its own picture is scored again by a trusted reviewer` : s.path === 'reshoot' ? `round ${s.round} kept: re-shot from its commit, then scored` : s.round === null ? 'a new round (no old round)' : `a new round: ${s.why}`)
      return [
        `Of ${mine.length} column records: ${n('rescore')} keep their best old round and have its picture re-scored, ${n('reshoot')} keep it and re-shoot it from its commit, ${n('new')} build a new round. Whether a commit is still in the repository is asked at the click (one that is gone means a new round).`,
        '',
        '| Project | Column | Block | Submit |',
        '|---|---|---|---|',
        ...mine.map((c) => `| ${cell(c.project_name || c.project)} | ${cell(c.column.slice(c.column.lastIndexOf(':') + 1))} ${cell(c.name)} | ${cell(c.block)} | ${cell(how(c.submit as NonNullable<MigrationColumn['submit']>))} |`)
      ]
    })(),
    '',
    '## Left where they are',
    '',
    ...(r.left_out.length ? r.left_out.map((l) => `- ${l.column} (${l.name}), rounds: ${l.rounds}, scored: ${l.scored}; ${l.why}.`) : ['- Nothing.']),
    '',
    '## Early folds (from before the column boards)',
    '',
    ...(r.early_folds.length
      ? r.early_folds.map((e) => `- ${e.name} round ${e.round}${e.stars !== null ? ` (${starsText100(e.stars)})` : ''}, kept on ${e.block}: ${e.commits.length ? `commit${e.commits.length > 1 ? 's' : ''} ${e.commits.map((c) => c.slice(0, 8)).join(', ')}` : 'only its note was found'}, ${e.at.slice(0, 10)}.`)
      : ['- None.']),
    '',
    '## Boards with no known project',
    '',
    ...(r.unknown_boards.length ? r.unknown_boards.map((b) => `- Board ${b.board}${b.says ? ` (its own records call the project “${b.says}”)` : ''}: ${b.columns} columns, ${b.rounds} rounds. ${b.kept === 'listed' ? 'Listed only' : 'Carried across'}: ${b.why}.`) : ['- None.']),
    '',
    '## Pictures missing, by round (to shoot again)',
    '',
    ...(r.missing_pictures.length
      ? ['| Project | Block | Column | Round | Scored |', '|---|---|---|---|---|', ...r.missing_pictures.map((m) => `| ${cell(m.project_name || m.project)} | ${cell(m.block)} | ${cell(m.column.slice(m.column.lastIndexOf(':') + 1))} ${cell(m.name)} | ${m.round} | ${m.scored ? 'yes' : 'no'} |`)]
      : ['- None.']),
    '',
    '## Problems',
    '',
    ...(r.problems.length ? r.problems.map((p) => `- ${p}`) : ['- None.']),
    ''
  ]
  return out.join('\n')
}
