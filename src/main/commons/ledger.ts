// Evani.commons: the ledger (the clean rebuild's step A-1; the plan's DESIGN 2.1 and 2.5).
//
// One folder, handed in by the caller (in the app: outside every project, so no clean-up, sweep or agent reaches it):
//
//   events.jsonl                      the log: append-only, one strict event per line, numbered by `seq`, flushed to the disk
//   blocks/<block>.json               one record per block            ┐
//   rounds/<block>/<round id>.json    one record per round            │ made from the log: each can be made again by
//   columns/<project>/<number>.json   one record per column           │ replaying events.jsonl (`replay`)
//   gate.json                         Hold all and the stops          ┘
//   writer.lock                       who may write (one writer)
//
// Before the rebuild the same facts lived in a dozen stores that disagreed (the fault list's RC-1), and the tab's copies
// each wrote their own. Here the log is the one truth on this PC and the record files only follow it:
//
// - A record changes in exactly one way: an event is appended that carries the record as it is from then on
//   (`data.records`: at most one block, one round, one column and the gate). There is no call that writes a record
//   without its event, so a record file can never say something the log does not.
// - An event and every record it carries are read strictly (src/shared/commonsRecords.ts) before anything is written;
//   one that cannot be read is refused and nothing is logged.
// - A batch of lines is one write and one flush. Its records ride on its first line, so a batch cut short by a power cut
//   may lack some of its later words but never the state they describe.
// - A last line with no line break was cut short while it was being written and was never confirmed to its writer: it
//   is ignored and said (`report.torn`); the writer keeps the cut-off bytes aside and carries on from the last whole
//   line. Anything else that cannot be read is damage (`report.damaged`): the whole lines before it count, nothing is
//   guessed or skipped, and nothing more is written until someone has looked.
// - A column comes and goes by events of its own. `column.added` carries the record of a column that is new to the
//   ledger and has run nothing; `column.removed` takes the column's record away (and its file) and nothing else: its
//   rounds stay with their block, so a scored round outlives its column. A removed column takes no record any more
//   and its number is never used again (`columnsEver`), so a late answer can never land on another block's column.
//   Neither event may carry the gate: Hold all and the stops change only through the gate's own events.
// - A column's block changes by one event only, `column.rekeyed` (25 Nov 2026, Evani.Dev columns 96, 102 and 108, kept
//   under the engine's short material key; blockId.ts): it carries the column's record under its block's other id, names
//   the ids it moves from and to, and takes no round, block or gate with it. The column keeps its number and its rounds
//   keep the block they were made for: a round never moves.
// - One writer. `writer.lock` names it; a second writer is refused. A writer that died leaves no lock for ever: a dead
//   process's lock, or one with no sign of life for ten minutes, is taken over, and a writer that lost its lock finds
//   out before its next write and writes nothing. A process id that lives on is not enough (25 Nov 2026: Windows gave
//   the dead writer's id to a new program, and the ledger stayed shut for ten minutes after a restart): a program that
//   started after the lock was taken is not its holder, and its lock is taken over too. A writer lets go of its lock as
//   its process exits, so after a Quit or Restart & update the next one opens the ledger at once.
//
// - Start again (10 Dec 2026, startAgain.ts): `block.retired` hides one block's rounds from every read (their records and
//   files stay) and carries its record without its versions, with the record as it was in `data.before`; `block.restored`
//   undoes it exactly. Both are the first line of their batch and checked on replay as on append (retireEventProblem).
//
// The ledger reads no clock for what it records (an event's time comes in with the event); `now` is only for the lock.
// No Electron here; tests load this file directly.

import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { deserialize, serialize } from 'node:v8'
import { setImmediate as yieldToMain } from 'node:timers/promises'
import { writeFileAtomic } from '../atomicWriteCore.ts'
import { replayOnWorker } from './ledgerReplay.ts'
import { blockProblem, columnProblem, eventProblem, gateProblem, newGate, readEvent, readStepId, roundProblem, COLUMN_ID_RE } from '../../shared/commonsRecords.ts'
import type { BlockRecord, ColumnRecord, EventRecord, EventType, GateRecord, RoundRecord } from '../../shared/commonsRecords.ts'

export const LOG_FILE = 'events.jsonl'
export const LOCK_FILE = 'writer.lock'
export const GATE_FILE = 'gate.json'
// A lock whose holder has given no sign of life for this long is taken over (a frozen process, or a process id reused).
export const LOCK_STALE_MS = 600_000
export const LOCK_BEAT_MS = 30_000
// The newest lines kept in memory for a card's log (the whole log is in the file: `readLog`).
export const TAIL_KEPT = 1000
const MAX_BATCH = 200

// The most line text one read of the whole log (`readLog`) may keep for its caller, counted as kept (without the records
// a line carried when the caller leaves them out): about four times that in memory once read back. 7 Dec 2026, three
// crashes of the main process out of JavaScript memory (4 GB): a desk opening read the whole log once per finished
// column, all at once, each on its own worker, and each posted every line with the records it carried back to the main
// thread (~3 GB in under a minute). A log past this is refused with its reason; that one look fails, the app runs on.
export const MAX_KEPT_BYTES = 64 * 1024 * 1024
// The replay worker's own heap ceiling: a runaway replay ends the worker, never the app.
export const REPLAY_WORKER_HEAP_MB = 2048

export const LEDGER_CODES = ['writer-held', 'lost-lock', 'read-only', 'closed', 'log-damaged', 'bad-event', 'bad-record', 'too-big', 'broken', 'error'] as const
// 'broken': refused before writing anything, because an earlier write failed part-way (the ledger is opened again first).
export type LedgerCode = (typeof LEDGER_CODES)[number]

// Why the ledger would not do something: a short code and one plain line.
export class LedgerRefusal extends Error {
  code: LedgerCode
  constructor(code: LedgerCode, words: string) {
    super(words.replace(/\s+/g, ' ').slice(0, 380))
    this.name = 'LedgerRefusal'
    this.code = code
  }
}

// One line to append: an event without its number (the ledger numbers it).
export interface LedgerLine {
  at: string
  who: string
  type: EventType
  words: string
  data?: Record<string, unknown>
  column?: string
  round?: string
  step_id?: string
}
// The records an event carries: each as it is from that event on.
export interface LedgerRecords {
  block?: BlockRecord
  round?: RoundRecord
  column?: ColumnRecord
  gate?: GateRecord
}
export interface LedgerReport {
  // A last line cut short while it was written: ignored. `kept`: where the writer put the cut-off bytes.
  torn: { bytes: number; after_seq: number; words: string; kept?: string } | null
  // A line that cannot be read, or a number out of order: the lines before it count and nothing more is written.
  damaged: { line: number; words: string } | null
  // Record files the writer made again from the log when it opened.
  rewritten: number
  // Record files of removed columns that were still there when the writer opened (taken away: the log says so).
  dropped: number
  // Record files no event accounts for (left alone).
  strays: string[]
  lock: 'none' | 'taken' | 'taken-over'
  // Record files that could not be written (the log has them; they are written again at the next append or opening).
  unwritten: string[]
}
export interface LedgerRecordsNow {
  blocks: Record<string, BlockRecord>
  rounds: Record<string, RoundRecord>
  columns: Record<string, ColumnRecord>
  gate: GateRecord
}
export interface Replayed extends LedgerRecordsNow {
  seq: number
  report: LedgerReport
}
export interface LedgerOptions {
  readOnly?: boolean
  now?: () => number
  pidAlive?: (pid: number) => boolean
  // When the program with that id started (ms), or null when it can't be told: a lock older than its holder's program
  // was left by another program that had the same id (pidStart.ts realPidStarted). Left out: the id alone counts.
  pidStarted?: (pid: number) => Promise<number | null>
  // Renews the lock's sign of life by itself this often; 0: only when something is appended (tests).
  beatMs?: number
}
export interface Ledger {
  readonly dir: string
  readonly seq: number
  readonly report: LedgerReport
  append(lines: LedgerLine | LedgerLine[], records?: LedgerRecords): Promise<EventRecord[]>
  block(key: string): BlockRecord | null
  blocks(): Record<string, BlockRecord>
  round(id: string): RoundRecord | null
  rounds(block?: string): Record<string, RoundRecord>
  column(id: string): ColumnRecord | null
  columns(project?: string): Record<string, ColumnRecord>
  // Every column id the ledger ever knew (there now, removed, or named by a round), by project and number: a new
  // column takes a number none of them has.
  columnsEver(project?: string): string[]
  gate(): GateRecord
  // The newest event of a column (a card's status line is its `words`), without the records it carried.
  lastEvent(column: string): EventRecord | null
  // The newest `n` events, oldest first, without the records they carried.
  tail(n: number): EventRecord[]
  // Each column's newest online check (a `step.proof` of its `check_online` step), over the whole log, oldest first (3 Dec
  // 2026, Evani.Dev columns 152 and 206: the Workshop card read the check that locked its reference from the last 1000
  // lines only, so a busy log pushed it out and the card said "No reference yet" with the picture on disk).
  checkProofs(): EventRecord[]
  // One column's newest online check (as `checkProofs`), without reading the log or copying the others. null: none.
  checkProof(column: string): EventRecord | null
  // A column's newest block and whether its one notice went after it, over the whole log (25 Nov 2026: a look at the
  // last 1000 lines only lost a block of the day before, and its notice went again after a restart as if new). null: the
  // log has no block of the column.
  notice(column: string): { blocked_at: string; sent: boolean } | null
  // What a version id of a block is, over the whole log (26 Nov 2026, see `noteLineage`): `round:<id>` for every id one
  // round went by (its fold's, the id it was packed again as, the id the engine was told), `kept:<live>:<first id>` for
  // this PC's copy kept over one live version and recorded again under another id with no round or import between.
  // null: the log says nothing more of it than its id.
  lineage(block: string, version: string): string | null
  // The owner's Dismiss of a rejected round (`rejection.dismissed`, tab 1.5.172), over the whole log: when and by whom.
  // null: that round's rejection was never dismissed.
  dismissed(round: string): { at: string; who: string } | null
  // Start again (startAgain.ts): the block's retirement while it stands (not put back, nothing started again since), or
  // null; every retirement, oldest first (put back or not); and whether a round is one a standing retirement hides.
  retired(block: string): RetireEntry | null
  retirements(block?: string): RetireEntry[]
  hiddenRound(round: string): boolean
  // null while this ledger can write; otherwise why not (closed, opened for reading, its log damaged, an earlier write
  // that failed part-way, its lock taken over). While a write's outcome is unknown, what it shows may differ from the
  // disk: Start again's recovery waits until the log is read again (startAgain.ts).
  writable(): string | null
  beat(): void
  close(): Promise<void>
}

type Obj = Record<string, unknown>
interface State {
  seq: number
  blocks: Map<string, BlockRecord>
  rounds: Map<string, RoundRecord>
  columns: Map<string, ColumnRecord>
  // Columns a `column.removed` event took away, and every column id ever seen (on a column record or on a round).
  removed: Set<string>
  ever: Set<string>
  gate: GateRecord | null
  last: Map<string, EventRecord>
  // Each column's newest check_online proof (`checkProofs`).
  checks: Map<string, EventRecord>
  tail: EventRecord[]
  notices: Map<string, { blocked_at: string; sent: boolean }>
  // "<block>#<version id>" → what that version is (`lineage`).
  lineage: Map<string, string>
  // A rejected round's id → the owner's Dismiss of it (`dismissed`).
  dismissals: Map<string, { at: string; who: string }>
  // Start again (`block.retired`, `block.restored`; startAgain.ts): every retirement, oldest first, and the rounds of the
  // ones not put back, which every read leaves out (their records and files stay as they were).
  retires: RetireEntry[]
  hidden: Set<string>
}
// One Start again of one block (one asset in one style).
export interface RetireEntry {
  seq: number
  at: string
  who: string
  block: string
  rounds: string[]
  // The block's record as it was, and as the retirement left it (null: there was none).
  before: BlockRecord | null
  after: BlockRecord | null
  // Where its files went (inside the project, relative), and what else it moved: as the event says.
  held: string | null
  refs: unknown[]
  order: string | null
  // The Start again run that wrote it (its journal's id, startAgain.ts), or null (none named).
  op: string | null
  // The undo, once it was done, and the run that wrote it.
  restored: { seq: number; at: string; who: string; op: string | null } | null
  // Something of the block was started again since (a new column or round): the undo is no longer possible.
  started: boolean
}
const RECORD_KINDS = ['block', 'round', 'column', 'gate'] as const
type Kind = (typeof RECORD_KINDS)[number]
const LINE_FIELDS = ['at', 'who', 'type', 'words', 'data', 'column', 'round', 'step_id']
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v)
const newState = (): State => ({ seq: 0, blocks: new Map(), rounds: new Map(), columns: new Map(), removed: new Set(), ever: new Set(), gate: null, last: new Map(), checks: new Map(), tail: [], notices: new Map(), lineage: new Map(), dismissals: new Map(), retires: [], hidden: new Set() })
const newReport = (): LedgerReport => ({ torn: null, damaged: null, rewritten: 0, dropped: 0, strays: [], lock: 'none', unwritten: [] })
const projectOf = (column: string): string => column.slice(0, column.lastIndexOf(':'))
const numberOf = (column: string): number => Number(column.slice(column.lastIndexOf(':') + 1))
const asObject = <T>(map: Map<string, T>, keep: (v: T, k: string) => boolean = () => true): Record<string, T> => {
  const out: Record<string, T> = {}
  for (const k of [...map.keys()].sort()) if (keep(map.get(k) as T, k)) out[k] = structuredClone(map.get(k) as T)
  return out
}

// ---- Where a record's file is ----

// A project's folder: its id when every disk takes it as a name and tells it from every other id, else "~" and the id
// in hex (Windows has reserved names, drops a trailing dot and does not tell "A" from "a").
const PLAIN_FOLDER_RE = /^[a-z0-9][a-z0-9_-]{0,79}$/
const RESERVED_RE = /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])$/
export function projectFolder(project: string): string {
  return PLAIN_FOLDER_RE.test(project) && !RESERVED_RE.test(project) ? project : `~${Buffer.from(project, 'utf8').toString('hex')}`
}
// The file of a record, relative to the ledger's folder, with "/" between its parts.
export function recordFile(kind: Kind, id: string, block = ''): string {
  if (kind === 'gate') return GATE_FILE
  if (kind === 'block') return `blocks/${id}.json`
  if (kind === 'round') return `rounds/${block}/${id}.json`
  const cut = id.lastIndexOf(':')
  return `columns/${projectFolder(id.slice(0, cut))}/${id.slice(cut + 1)}.json`
}
const recordText = (record: unknown): string => `${JSON.stringify(record, null, 2)}\n`

// ---- One event applied to the records ----

// What an event's records would change, or why they cannot be taken. Nothing is changed here.
// `type`: the event that carries them (only a `column.rekeyed` event may give a column another block).
function recordsProblem(state: State, records: unknown, type?: string): string | null {
  if (records === undefined) return null
  if (!isObj(records)) return 'data.records must hold the records the event carries'
  for (const k of Object.keys(records)) if (!(RECORD_KINDS as readonly string[]).includes(k)) return `${k} is not a kind of record the ledger keeps (block, round, column, gate)`
  const { block, round, column, gate } = records
  if (block !== undefined) {
    const bad = blockProblem(block)
    if (bad) return `the block record cannot be read: ${bad}`
  }
  if (round !== undefined) {
    const bad = roundProblem(round)
    if (bad) return `the round record cannot be read: ${bad}`
    const r = round as RoundRecord
    const old = state.rounds.get(r.round)
    // A round is one build of one block in one column: none of that changes after it is made.
    if (old && old.block !== r.block) return `round ${r.round} belongs to the block ${old.block}; it cannot move to ${r.block}`
    if (old && old.column !== r.column) return `round ${r.round} belongs to the column ${old.column}; it cannot move to ${r.column}`
    if (old && old.n !== r.n) return `round ${r.round} is round ${old.n} of its column; its number cannot change to ${r.n}`
    // A retired round stays exactly as it was retired, so its undo puts back what was there.
    if (state.hidden.has(r.round)) return `round ${r.round} was retired by Start again: it takes no record until it is put back`
  }
  if (block !== undefined && type !== 'block.retired' && type !== 'block.restored') {
    // A retired block that was not started again keeps the record its retirement left, so its undo is exact.
    const k = (block as BlockRecord).block
    const r = activeRetire(state, k)
    if (r !== null && !r.started) return `${k} was retired by Start again: its record changes only when it is started again (a new column) or put back`
  }
  if (column !== undefined) {
    const bad = columnProblem(column)
    if (bad) return `the column record cannot be read: ${bad}`
    const c = column as ColumnRecord
    const old = state.columns.get(c.column)
    if (old && old.block !== c.block && type !== 'column.rekeyed') return `column ${c.column} is for the block ${old.block}; it cannot change to ${c.block}`
    if (state.removed.has(c.column)) return `column ${c.column} was removed: it takes no record any more, and its number is not used again`
  }
  if (gate !== undefined) {
    const bad = gateProblem(gate)
    if (bad) return `the gate record cannot be read: ${bad}`
  }
  return null
}

// ---- Start again (block.retired, block.restored) ----

// The block's newest retirement that was not put back, or null.
function activeRetire(state: State, block: string): RetireEntry | null {
  for (let i = state.retires.length - 1; i >= 0; i--) {
    const r = state.retires[i]
    if (r.block === block) return r.restored === null ? r : null
  }
  return null
}
// The same record, whatever order its fields came in.
const stableText = (v: unknown): string => JSON.stringify(v, (_k, x) => (isObj(x) ? Object.fromEntries(Object.keys(x).sort().map((k) => [k, x[k]])) : x))
const sameRecord = (a: unknown, b: unknown): boolean => stableText(a ?? null) === stableText(b ?? null)
// What a retirement leaves of a block's record: its kind and parts; nothing of its versions, here or on Evani.app, so the
// Tree shows it not started (the whole record as it was rides in the event, for Put back). The heartbeat leaves a
// retired block alone, so the record changes again only when it is started again (a new column) or put back.
export function retiredRecord(before: BlockRecord): BlockRecord {
  return { ...structuredClone(before), live: null, local: null, held: null, claim: null, flags: [] }
}
const HELD_RE = /^[A-Za-z0-9._@-]+(?:\/[A-Za-z0-9._@-]+){0,8}$/
// A Start again run's id (its journal's, startAgain.ts), carried on its line: its recovery tells by it whether the line
// was written.
const OP_RE = /^sa-[0-9a-f]{16}$/

// The rules of Start again's two events, for an event and records that were already read strictly (as a replay checks
// them). `record`: the fault is in what the event carries; otherwise it is in the event itself.
function retireEventProblem(state: State, event: EventRecord): { record: boolean; words: string } | null {
  if (event.type !== 'block.retired' && event.type !== 'block.restored') return null
  const block = event.data.block as string // the event's own reader makes sure it names its block
  const records = (event.data.records ?? {}) as LedgerRecords
  if (records.round !== undefined || records.column !== undefined || records.gate !== undefined) return { record: true, words: `a ${event.type} event carries only the block’s record` }
  if (records.block !== undefined && records.block.block !== block) return { record: true, words: `a ${event.type} event carries the record of its own block (${block})` }
  const active = activeRetire(state, block)
  const now = state.blocks.get(block) ?? null
  if (event.type === 'block.retired') {
    if (active !== null && !active.started) return { record: false, words: `${block} was retired already (event ${active.seq}): put it back first` }
    for (const c of state.columns.values()) if (c.block === block) return { record: false, words: `column ${c.column} still works on ${block}: remove it first` }
    const d = event.data
    const ids = Array.isArray(d.rounds) ? d.rounds : null
    if (ids === null || ids.length > 5000 || ids.some((x) => typeof x !== 'string' || !ROUND_RE.test(x)) || new Set(ids).size !== ids.length) return { record: false, words: 'a block.retired event lists the round ids it retires, each once' }
    const mine = [...state.rounds.values()].filter((r) => r.block === block && !state.hidden.has(r.round)).map((r) => r.round).sort()
    if (stableText([...(ids as string[])].sort()) !== stableText(mine)) return { record: false, words: `a block.retired event retires exactly the rounds of ${block} there are now (${mine.length})` }
    if (!sameRecord(d.before, now)) return { record: false, words: `a block.retired event carries ${block}’s record as it is now (data.before)` }
    if (now === null ? records.block !== undefined : !sameRecord(records.block, retiredRecord(now))) return { record: true, words: `a block.retired event carries ${block}’s record with its versions taken away (live, local, held and claim none, no flags), and nothing else changed` }
    if (d.held !== null && !(typeof d.held === 'string' && HELD_RE.test(d.held) && !d.held.split('/').includes('..'))) return { record: false, words: 'a block.retired event names its holding folder inside the project, or none' }
    if (!Array.isArray(d.refs) || d.refs.length > 50) return { record: false, words: 'a block.retired event lists the reference store entries it moved' }
    if (d.order !== undefined && !(typeof d.order === 'string' && /^[a-z0-9-]{1,80}$/.test(d.order))) return { record: false, words: 'a block.retired event’s order is a short plain id' }
    if (d.op !== undefined && !(typeof d.op === 'string' && OP_RE.test(d.op))) return { record: false, words: 'a block.retired event’s run id is a short plain id' }
    return null
  }
  if (event.data.op !== undefined && !(typeof event.data.op === 'string' && OP_RE.test(event.data.op))) return { record: false, words: 'a block.restored event’s run id is a short plain id' }
  if (active === null) return { record: false, words: `${block} is not retired: there is nothing to put back` }
  if (event.data.of !== active.seq) return { record: false, words: `a block.restored event names the retirement it undoes (event ${active.seq})` }
  if (active.started) return { record: false, words: `${block} was started again since it was retired, so its old rounds are not put back over the new work` }
  if (!sameRecord(now, active.after)) return { record: false, words: `${block}’s record changed since it was retired, so it is not put back over that` }
  if (active.before === null ? records.block !== undefined : !sameRecord(records.block, active.before)) return { record: true, words: `a block.restored event carries ${block}’s record exactly as it was before it was retired` }
  return null
}

// The rules of the two events a column comes and goes by, for an event and records that were already read strictly.
// `record`: the fault is in what the event carries; otherwise it is in the event itself.
function columnEventProblem(state: State, event: EventRecord): { record: boolean; words: string } | null {
  if (event.type !== 'column.added' && event.type !== 'column.removed' && event.type !== 'column.rekeyed') return null
  const id = event.column as string // the event's own reader makes sure it names its column
  const records = (event.data.records ?? {}) as LedgerRecords
  if (records.gate !== undefined) return { record: true, words: `a ${event.type} event never carries the gate: Hold all and the stops change only through the gate’s own events` }
  if (event.type === 'column.rekeyed') {
    const old = state.columns.get(id)
    if (old === undefined) return { record: false, words: `there is no column ${id} to move to another id` }
    const c = records.column
    if (c === undefined || c.column !== id) return { record: true, words: `a column.rekeyed event carries the record of the column it moves (${id})` }
    if (records.round !== undefined || records.block !== undefined) return { record: true, words: 'a column.rekeyed event carries only the column’s record: its rounds keep the block they were made for' }
    if (c.block === old.block) return { record: true, words: `column ${id} is under ${old.block} already` }
    if (event.data.from !== old.block || event.data.to !== c.block) return { record: true, words: `a column.rekeyed event names the ids it moves the column from and to (${old.block}, ${c.block})` }
    for (const other of state.columns.values()) {
      if (other.column !== id && other.block === c.block && projectOf(other.column) === projectOf(id)) return { record: true, words: `column ${other.column} already works on ${c.block} in this project: a block has one column` }
    }
    return null
  }
  if (event.type === 'column.removed') {
    if (state.removed.has(id)) return { record: false, words: `column ${id} was removed already` }
    if (!state.columns.has(id)) return { record: false, words: `there is no column ${id} to remove` }
    if (records.column !== undefined) return { record: true, words: 'a column.removed event carries no column record: the column’s record goes with it' }
    return null
  }
  const c = records.column
  if (c === undefined || c.column !== id) return { record: true, words: `a column.added event carries the record of the column it adds (${id})` }
  if (state.columns.has(id)) return { record: true, words: `column ${id} is already there` }
  if (state.ever.has(id)) return { record: true, words: `column ${id} has a number this project used before (a column that was removed, or one a round names): it is not used again` }
  const fresh = c.step === 'idle' && c.run === null && c.round === null && c.n === 0 && c.progress === null && c.wait === null && c.stop === null && c.blocked === null && c.last_proof === null && c.seats.author.state === 'none' && c.seats.reviewer.state === 'none'
  if (!fresh) return { record: true, words: `column ${id} must be added with nothing run yet (idle, no run, no round, no helper)` }
  for (const other of state.columns.values()) {
    if (other.block === c.block && projectOf(other.column) === projectOf(id)) return { record: true, words: `column ${other.column} already works on ${c.block} in this project: a block has one column` }
  }
  return null
}

// Applies one event that was read strictly. Returns the record files it changed, or throws nothing: check first.
// What each version id of a block is, learnt from the log as it is read (26 Nov 2026, Evani.Dev's tree run: Flat terrain,
// Mountains and Mountain ranges were flagged "built from an older version of one of its blocks" after their blocks were
// only packed again, or kept again, under new ids; the heartbeat compared bare ids). The first thing learnt of an id stands:
// - every id a round went by is `round:<id>`: the fold's (a `folded` line's version, or the block's local version it
//   carries for that round), the id it was packed as (`packed`, the round's `pack`), and the id the engine was later told
//   for the same round (an `imported` line naming the id it `was`);
// - this PC's copy kept over a live version (the engine's keep-local, an `imported` line with `kept_local`) and kept again
//   over the same live version, with the block's local version still the earlier kept id (no round folded and nothing
//   imported between), is the same copy: `kept:<live>:<the first kept id>`. Over another live version, or after anything
//   else, it is a copy of its own.
// Nothing else is joined: a new round, or a live version folded in, is a version of its own.
const HASH12_RE = /^[0-9a-f]{12}$/
const ROUND_RE = /^r_[0-9A-HJKMNP-TV-Z]{26}$/
function noteLineage(state: State, event: EventRecord): void {
  const records = event.data.records as LedgerRecords | undefined
  const d = event.data
  const learn = (block: unknown, version: unknown, key: string): void => {
    if (typeof block !== 'string' || typeof version !== 'string' || !HASH12_RE.test(version)) return
    const k = `${block}#${version}`
    if (!state.lineage.has(k)) state.lineage.set(k, key)
  }
  const round = typeof event.round === 'string' && ROUND_RE.test(event.round) ? event.round : null
  // A round's own ids, from its record and the block's local version it names.
  if (records?.round?.pack) learn(records.round.block, records.round.pack.version, `round:${records.round.round}`)
  const local = records?.block?.local
  if (local && typeof local.round === 'string' && ROUND_RE.test(local.round)) learn(records?.block?.block, local.version, `round:${local.round}`)
  if (round !== null && (event.type === 'folded' || event.type === 'packed')) {
    const of = records?.round?.block ?? state.rounds.get(round)?.block
    learn(of, d.version, `round:${round}`)
    if (records?.block && records.block.block !== of) learn(records.block.block, d.version, `round:${round}`)
  }
  if (event.type !== 'imported' || typeof d.block !== 'string' || typeof d.version !== 'string' || !HASH12_RE.test(d.version)) return
  // The engine told the id a round went live as (sync.ts heartbeat): the same thing as the id it had.
  if (typeof d.was === 'string' && HASH12_RE.test(d.was)) {
    const key = state.lineage.get(`${d.block}#${d.was}`) ?? state.lineage.get(`${d.block}#${d.version}`) ?? `v:${d.block}#${d.was}`
    learn(d.block, d.was, key)
    learn(d.block, d.version, key)
    return
  }
  if (d.kept_local === true) {
    const over = typeof d.over_live === 'string' && HASH12_RE.test(d.over_live) ? d.over_live : 'none'
    const before = state.blocks.get(d.block)?.local?.version
    const was = typeof before === 'string' ? state.lineage.get(`${d.block}#${before}`) : undefined
    learn(d.block, d.version, was !== undefined && was.startsWith(`kept:${over}:`) ? was : `kept:${over}:${d.version}`)
  }
}

function apply(state: State, event: EventRecord): string[] {
  const changed: string[] = []
  const records = event.data.records as LedgerRecords | undefined
  // Before the records: a kept copy is weighed against the block's local version as it was.
  noteLineage(state, event)
  if (records) {
    if (records.block) {
      state.blocks.set(records.block.block, records.block)
      changed.push(recordFile('block', records.block.block))
    }
    if (records.round) {
      state.rounds.set(records.round.round, records.round)
      state.ever.add(records.round.column)
      changed.push(recordFile('round', records.round.round, records.round.block))
    }
    if (records.column) {
      state.columns.set(records.column.column, records.column)
      state.ever.add(records.column.column)
      changed.push(recordFile('column', records.column.column))
    }
    if (records.gate) {
      state.gate = records.gate
      changed.push(GATE_FILE)
    }
  }
  if (event.type === 'column.removed' && event.column !== undefined) {
    // The column's record goes, and its file with it (a file no record accounts for is taken away by the writer).
    state.columns.delete(event.column)
    state.removed.add(event.column)
    changed.push(recordFile('column', event.column))
  }
  // Start again: the rounds named are left out of every read until the undo; their records and files stay as they are.
  if (event.type === 'block.retired') {
    const d = event.data
    const ids = (d.rounds as string[]).slice()
    for (const id of ids) state.hidden.add(id)
    const before = (d.before ?? null) as BlockRecord | null
    state.retires.push({ seq: event.seq, at: event.at, who: event.who, block: d.block as string, rounds: ids, before: structuredClone(before), after: records?.block ? structuredClone(records.block) : before === null ? null : structuredClone(before), held: typeof d.held === 'string' ? d.held : null, refs: structuredClone(d.refs as unknown[]), order: typeof d.order === 'string' ? d.order : null, op: typeof d.op === 'string' ? d.op : null, restored: null, started: false })
  } else if (event.type === 'block.restored') {
    const r = activeRetire(state, event.data.block as string)
    if (r !== null) {
      for (const id of r.rounds) state.hidden.delete(id)
      r.restored = { seq: event.seq, at: event.at, who: event.who, op: typeof event.data.op === 'string' ? event.data.op : null }
    }
  } else {
    // A new column or a new round of a retired block: it is started again, and the old rounds stay retired for good.
    const k = records?.column && event.type === 'column.added' ? records.column.block : records?.round && !state.hidden.has(records.round.round) ? records.round.block : null
    const r = k === null ? null : activeRetire(state, k)
    if (r !== null) r.started = true
  }
  state.seq = event.seq
  // What a card reads: the event without the records it carried (they are in the records).
  const { records: _carried, ...data } = event.data
  const shown: EventRecord = { ...event, data }
  if (event.column !== undefined) state.last.set(event.column, shown)
  if (event.column !== undefined && event.type === 'step.proof' && readStepId(event.step_id)?.step === 'check_online') {
    state.checks.delete(event.column) // (kept in the order they came: the newest last)
    state.checks.set(event.column, shown)
  }
  if (event.column !== undefined && event.type === 'blocked') state.notices.set(event.column, { blocked_at: event.at, sent: false })
  if (event.type === 'rejection.dismissed' && event.round !== undefined && !state.dismissals.has(event.round)) state.dismissals.set(event.round, { at: event.at, who: event.who })
  if (event.column !== undefined && event.type === 'notice.sent') {
    const n = state.notices.get(event.column)
    if (n) n.sent = true
  }
  // A repeat of a queue wait (runner.ts, `data.quiet`) is on the disk and in the records, but not in the log a person reads
  // and the lookups search: eight queued columns would otherwise push every real event out of it in minutes.
  if (event.data.quiet !== true) state.tail.push(shown)
  if (state.tail.length > TAIL_KEPT) state.tail.splice(0, state.tail.length - TAIL_KEPT)
  return changed
}

// ---- Reading the log ----

export interface LogRead {
  state: State
  report: LedgerReport
  events: EventRecord[]
  // Where the last whole, readable line ends.
  goodBytes: number
  tornBytes: Buffer | null
  // What an events read kept, in bytes of line text (MAX_KEPT_BYTES counts it).
  kept?: number
}

// Derived cache only. Bump the format if the replay state or validation semantics change.
export const REPLAY_CHECKPOINT = 'replay-checkpoint-v1.bin'
const CHECKPOINT_INTERVAL = 1024 * 1024
const digest = (bytes: Uint8Array): string => crypto.createHash('sha256').update(bytes).digest('hex')

async function loadCheckpoint(dir: string, raw: Buffer): Promise<{ state: State; bytes: number } | null> {
  if (raw.length < CHECKPOINT_INTERVAL) return null
  try {
    const data = await fs.promises.readFile(path.join(dir, REPLAY_CHECKPOINT))
    const end = data.indexOf(0x0a)
    if (end < 0 || end > 256) return null
    const header = JSON.parse(data.toString('utf8', 0, end))
    const bytes = header.bytes
    if (!Number.isSafeInteger(bytes) || bytes < CHECKPOINT_INTERVAL || bytes > raw.length || raw[bytes - 1] !== 0x0a) return null
    const payload = data.subarray(end + 1)
    if (digest(payload) !== header.stateHash || digest(raw.subarray(0, bytes)) !== header.prefixHash) return null
    const state = deserialize(payload) as State
    if (!Number.isSafeInteger(state.seq) || state.seq < 1 || !(state.columns instanceof Map) || !(state.ever instanceof Set)) return null
    // A checkpoint saved before Start again (no retirement can be in it: the event did not exist).
    if (!Array.isArray(state.retires)) state.retires = []
    if (!(state.hidden instanceof Set)) state.hidden = new Set()
    return { state, bytes }
  } catch { return null }
}

async function saveCheckpoint(dir: string, raw: Buffer, bytes: number, state: State): Promise<void> {
  try {
    const payload = serialize(state)
    const header = { bytes, prefixHash: digest(raw.subarray(0, bytes)), stateHash: digest(payload) }
    await writeFileAtomic(path.join(dir, REPLAY_CHECKPOINT), Buffer.concat([Buffer.from(`${JSON.stringify(header)}\n`), payload]))
  } catch { /* The event log remains the source of truth when the cache cannot be saved. */ }
}

// What a read of the whole log keeps of each line (`readLog`): with the records it carried (the default), or without
// them (`records: false`, as the tail shows a line), and at most `maxKept` bytes of it.
export interface KeepOptions {
  records?: boolean
  maxKept?: number
}
const withoutRecords = (event: EventRecord): EventRecord => {
  if (event.data.records === undefined) return event
  const { records: _carried, ...data } = event.data
  return { ...event, data }
}

// Runs in the bundled replay worker. The direct path also yields in bounded slices for tests and a worker failure.
export async function decodeLedgerLog(dir: string, keepEvents: boolean, checkpoint: boolean, keep: KeepOptions = {}): Promise<LogRead> {
  const records = keep.records !== false
  const maxKept = typeof keep.maxKept === 'number' && keep.maxKept > 0 ? keep.maxKept : MAX_KEPT_BYTES
  let kept = 0
  const report = newReport()
  const events: EventRecord[] = []
  let raw: Buffer
  try {
    raw = await fs.promises.readFile(path.join(dir, LOG_FILE))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { state: newState(), report, events, goodBytes: 0, tornBytes: null }
    throw new LedgerRefusal('error', `The log could not be read (${(error as Error).message})`)
  }
  const cached = checkpoint && !keepEvents ? await loadCheckpoint(dir, raw) : null
  const state = cached?.state ?? newState()
  let start = cached?.bytes ?? 0
  let line = state.seq
  let yieldAt = performance.now() + 12
  while (start < raw.length) {
    const end = raw.indexOf(0x0a, start)
    if (end < 0) break
    line++
    const text = raw.toString('utf8', start, end)
    const read = readEvent(text)
    let bad = read.ok ? null : read.why
    if (read.ok && read.value.seq !== state.seq + 1) bad = `its seq is ${read.value.seq} where ${state.seq + 1} comes next`
    if (read.ok && !bad) bad = recordsProblem(state, read.value.data.records, read.value.type)
    if (read.ok && !bad) bad = columnEventProblem(state, read.value)?.words ?? null
    if (read.ok && !bad) bad = retireEventProblem(state, read.value)?.words ?? null
    if (bad || !read.ok) {
      report.damaged = { line, words: `The log is damaged at line ${line}: ${bad}. The ${state.seq} lines before it count; nothing is written until this has been looked at.` }
      return { state, report, events, goodBytes: start, tornBytes: null, kept }
    }
    apply(state, read.value)
    if (keepEvents) {
      const event = records ? read.value : withoutRecords(read.value)
      kept += event === read.value ? end - start : JSON.stringify(event).length
      if (kept > maxKept) throw new LedgerRefusal('too-big', `The Evani.commons log is too big to read whole (over ${Math.round(maxKept / 1048576)} MB of lines by line ${line}), so this look at it is skipped and the app carries on`)
      events.push(event)
    }
    start = end + 1
    if (performance.now() >= yieldAt) {
      await yieldToMain()
      yieldAt = performance.now() + 12
    }
  }
  if (start < raw.length) {
    const cut = raw.subarray(start)
    report.torn = { bytes: cut.length, after_seq: state.seq, words: `The last line of the log was cut short while it was written (${cut.length} bytes after event ${state.seq}): it is ignored.` }
    return { state, report, events, goodBytes: start, tornBytes: Buffer.from(cut), kept }
  }
  if (checkpoint && !keepEvents && start - (cached?.bytes ?? 0) >= CHECKPOINT_INTERVAL) await saveCheckpoint(dir, raw, start, state)
  return { state, report, events, goodBytes: start, tornBytes: null, kept }
}

// The records as the log gives them (the state; no lines kept). A worker that fails falls back to the main thread, as
// before the worker: the state is needed to open the ledger at all, and it is one copy.
async function readLogFile(dir: string, checkpoint = false): Promise<LogRead> {
  const out = await replayOnWorker<LogRead>({ dir, keepEvents: false, checkpoint })
  return out !== null && 'ok' in out ? out.ok : decodeLedgerLog(dir, false, checkpoint)
}

// Every line of the log (and the report), never the state. On the worker only what is kept crosses to the main thread;
// a refusal (too big) or a worker that fails is the read's failure, never a second, whole read on the main thread.
type EventsRead = { events: EventRecord[]; report: LedgerReport; kept?: number }
async function readEventsFile(dir: string, keep: KeepOptions): Promise<EventsRead> {
  const out = await replayOnWorker<EventsRead>({ dir, keepEvents: true, checkpoint: false, records: keep.records !== false, maxKept: keep.maxKept })
  if (out === null) {
    const read = await decodeLedgerLog(dir, true, false, keep)
    return { events: read.events, report: read.report, kept: read.kept }
  }
  if ('ok' in out) return out.ok
  throw new LedgerRefusal(LEDGER_CODES.includes(out.refused.code as LedgerCode) ? (out.refused.code as LedgerCode) : 'error', out.refused.words)
}

// A whole read in flight (or just done) is shared: every look that needs the whole log while one is being read waits for
// that one, and a read is used again while the log has not changed since (its size and time), for a short while, so N
// looks at once cost one read and one copy, never N (the 7 Dec 2026 crashes, MAX_KEPT_BYTES).
const SHARED_KEEP_MS = 15_000
interface SharedRead {
  stamp: string
  kept: number
  read: Promise<EventsRead>
  done: boolean
  timer: ReturnType<typeof setTimeout> | null
}
const sharedReads = new Map<string, SharedRead>()
// Where a refused whole read is said, once per reason: the app's health log (commonsFlow.ts), else the console.
let notes: (line: string) => void = (line) => console.warn(`[commons] ${line}`)
let saidLast = ''
export function setLedgerNotes(say: (line: string) => void): void {
  notes = say
}
const noteRefused = (error: unknown): void => {
  const words = `the whole log was not read: ${String((error as Error)?.message ?? error).slice(0, 300)}`
  if (words === saidLast) return
  saidLast = words
  try { notes(words) } catch { /* a note never breaks a read */ }
}
const logStamp = async (dir: string): Promise<string> => {
  try {
    const s = await fs.promises.stat(path.join(dir, LOG_FILE))
    return `${s.size}:${s.mtimeMs}`
  } catch {
    return 'none'
  }
}
// What the shared reads hold now (memoryGuardCore.ts names it near the memory limit).
export function sharedReadsSize(): { items: number; mb: number } {
  let kept = 0
  for (const s of sharedReads.values()) kept += s.kept
  return { items: sharedReads.size, mb: Math.round((kept * 3) / 1048576) }
}
// Whether a large read may start now: null, or the plain reason it is put off (the app: memoryGuardCore.ts).
let room: (what: string) => string | null = () => null
export function setLedgerRoom(check: (what: string) => string | null): void {
  room = check
}
// Drop every kept read (memory pressure, tests).
export function dropSharedReads(): void {
  for (const s of sharedReads.values()) if (s.timer) clearTimeout(s.timer)
  sharedReads.clear()
}
async function sharedEventsRead(dir: string, keep: KeepOptions): Promise<EventsRead> {
  const key = `${keep.records !== false ? 'all' : 'lines'}|${keep.maxKept ?? ''}|${path.resolve(dir)}`
  const had = sharedReads.get(key)
  // One in flight is joined as it is: it began a moment ago, and newer lines are in the ledger's tail.
  if (had && !had.done) return had.read
  const stamp = await logStamp(dir)
  const now = sharedReads.get(key)
  if (now && (!now.done || now.stamp === stamp)) {
    if (now.timer) now.timer.refresh()
    return now.read
  }
  if (now?.timer) clearTimeout(now.timer)
  // Near the memory limit a new whole read is put off with its reason (memoryGuardCore.ts heavyReadRoom, set by the app).
  const putOff = room('A whole read of the Evani.commons log')
  if (putOff !== null) {
    const refused = new LedgerRefusal('too-big', putOff)
    noteRefused(refused)
    throw refused
  }
  const entry: SharedRead = { stamp, kept: 0, read: readEventsFile(dir, keep), done: false, timer: null }
  sharedReads.set(key, entry)
  entry.read.then(
    (read) => {
      entry.done = true
      entry.kept = read.kept ?? 0
      if (sharedReads.get(key) !== entry) return
      entry.timer = setTimeout(() => { if (sharedReads.get(key) === entry) sharedReads.delete(key) }, SHARED_KEEP_MS)
      entry.timer.unref?.()
    },
    (error: unknown) => {
      entry.done = true
      if (sharedReads.get(key) === entry) sharedReads.delete(key)
      noteRefused(error)
    }
  )
  return entry.read
}

const recordsNow = (state: State): LedgerRecordsNow => ({ blocks: asObject(state.blocks), rounds: asObject(state.rounds, (_r, id) => !state.hidden.has(id)), columns: asObject(state.columns), gate: structuredClone(state.gate ?? newGate()) })

// The records as the log alone gives them. Reads events.jsonl and nothing else; writes nothing.
export async function replay(dir: string): Promise<Replayed> {
  const read = await readLogFile(dir)
  return { ...recordsNow(read.state), seq: read.state.seq, report: read.report }
}

// The whole log, read back from the file (the lines exactly as they were written, with the records they carried; with
// `records: false`, as the tail shows them). Shared with every other look at once (`sharedEventsRead`), so the lines
// returned are the same objects for every caller: read them, never change them. A log past `MAX_KEPT_BYTES` (of what is
// kept) is refused (`too-big`).
export async function readLog(dir: string, keep: KeepOptions = {}): Promise<{ events: EventRecord[]; report: LedgerReport }> {
  return await sharedEventsRead(dir, keep)
}

// ---- The record files ----

function expectedFiles(state: State): Map<string, string> {
  const files = new Map<string, string>()
  for (const b of state.blocks.values()) files.set(recordFile('block', b.block), recordText(b))
  for (const r of state.rounds.values()) files.set(recordFile('round', r.round, r.block), recordText(r))
  for (const c of state.columns.values()) files.set(recordFile('column', c.column), recordText(c))
  if (state.gate) files.set(GATE_FILE, recordText(state.gate))
  return files
}
async function jsonFilesUnder(dir: string, rel: string, depth: number, out: string[]): Promise<void> {
  let entries: fs.Dirent[]
  try {
    entries = await fs.promises.readdir(path.join(dir, rel), { withFileTypes: true })
  } catch {
    return
  }
  for (const e of entries) {
    const at = `${rel}/${e.name}`
    if (e.isDirectory() && depth > 0) await jsonFilesUnder(dir, at, depth - 1, out)
    else if (e.isFile() && e.name.endsWith('.json')) out.push(at)
  }
}

// ---- The writer's lock ----

interface LockFile {
  pid: number
  token: string
  at: string
}
function realPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    // No such process: gone. Anything else (no right to signal it): it is there.
    return (error as NodeJS.ErrnoException).code !== 'ESRCH'
  }
}
function readLock(file: string): { lock: LockFile | null; mtimeMs: number } | null {
  try {
    const mtimeMs = fs.statSync(file).mtimeMs
    const v: unknown = JSON.parse(fs.readFileSync(file, 'utf8'))
    const ok = isObj(v) && Number.isInteger(v.pid) && typeof v.token === 'string' && typeof v.at === 'string'
    return { lock: ok ? (v as unknown as LockFile) : null, mtimeMs }
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? null : { lock: null, mtimeMs: 0 }
  }
}
// A lock names its holder by process id; Windows hands a dead program's id to the next program that starts (25 Nov
// 2026: the writer's id went to a console watcher Evani.App started 20 seconds after the restart, and the ledger stayed
// refused for ten minutes). The holder took the lock at `at`, so it was running then: a program with that id that
// started later is another program. `SAME_START_SLACK_MS` covers clocks read a moment apart (and `ps`'s whole seconds).
const SAME_START_SLACK_MS = 2_000
async function holderGone(lock: LockFile, pidAlive: (pid: number) => boolean, pidStarted: (pid: number) => Promise<number | null>): Promise<boolean> {
  if (!pidAlive(lock.pid)) return true
  const took = Date.parse(lock.at)
  if (!Number.isFinite(took)) return false
  // This very process too: the lock is its own only if it was taken after it started (another opening is refused).
  const started = await pidStarted(lock.pid).catch(() => null)
  return started !== null && started > took + SAME_START_SLACK_MS
}

async function takeLock(dir: string, now: () => number, pidAlive: (pid: number) => boolean, pidStarted: (pid: number) => Promise<number | null>): Promise<{ token: string; how: 'taken' | 'taken-over' }> {
  const file = path.join(dir, LOCK_FILE)
  const token = crypto.randomBytes(16).toString('hex')
  const mine = JSON.stringify({ pid: process.pid, token, at: new Date(now()).toISOString() })
  let how: 'taken' | 'taken-over' = 'taken'
  try {
    fs.writeFileSync(file, mine, { flag: 'wx' })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw new LedgerRefusal('error', `The ledger’s lock could not be written (${(error as Error).message})`)
    const held = readLock(file)
    if (held) {
      const quiet = now() - held.mtimeMs >= LOCK_STALE_MS
      if (held.lock && !quiet && !(await holderGone(held.lock, pidAlive, pidStarted))) {
        throw new LedgerRefusal('writer-held', `Another writer has this ledger open (process ${held.lock.pid}, since ${held.lock.at}): one ledger has one writer`)
      }
      // The lock changed while its holder was looked at (another writer took it meanwhile): that one has it.
      const again = readLock(file)
      if (held.lock && again?.lock && again.lock.token !== held.lock.token) throw new LedgerRefusal('writer-held', 'Another writer took this ledger at the same moment: one ledger has one writer')
      // An unreadable lock is somebody's half-written one: only a quiet one is taken over.
      if (!held.lock && !quiet) throw new LedgerRefusal('writer-held', 'Another writer is opening this ledger: one ledger has one writer')
    }
    fs.writeFileSync(file, mine)
    how = 'taken-over'
  }
  // Two that took over at the same moment: the one whose words are in the file has it.
  const after = readLock(file)
  if (!after || !after.lock || after.lock.token !== token) throw new LedgerRefusal('writer-held', 'Another writer took this ledger at the same moment: one ledger has one writer')
  return { token, how }
}

// The locks this process holds, let go of when it exits (one listener for them all).
const LOCKS_HELD = new Set<() => void>()
let exitHooked = false
function holdOnExit(drop: () => void): void {
  LOCKS_HELD.add(drop)
  if (exitHooked) return
  exitHooked = true
  process.once('exit', () => {
    for (const d of [...LOCKS_HELD]) d()
  })
}

// ---- Opening ----

export async function openLedger(dir: string, options: LedgerOptions = {}): Promise<Ledger> {
  const now = options.now ?? Date.now
  const readOnly = options.readOnly === true
  const logPath = path.join(dir, LOG_FILE)
  const lockPath = path.join(dir, LOCK_FILE)
  let token = ''
  let lockHow: LedgerReport['lock'] = 'none'
  if (!readOnly) {
    await fs.promises.mkdir(dir, { recursive: true })
    // No look handed in: a process id alone counts (Evani.App hands in pidStart.ts realPidStarted).
    const took = await takeLock(dir, now, options.pidAlive ?? realPidAlive, options.pidStarted ?? (async () => null))
    token = took.token
    lockHow = took.how
  }
  const holdsLock = (): boolean => readLock(lockPath)?.lock?.token === token
  const dropLock = (): void => {
    LOCKS_HELD.delete(dropLock)
    try {
      if (token && holdsLock()) fs.rmSync(lockPath, { force: true })
    } catch {
      // Left behind: the next writer takes it over once this process is gone.
    }
  }
  // A process that ends without closing its ledger (Quit, Restart & update) lets go of its lock as it exits, so the
  // next Evani.App opens the ledger at once. One killed outright can't: its lock is taken over as a dead holder's.
  if (token) holdOnExit(dropLock)

  let read: LogRead
  try {
    read = await readLogFile(dir, !readOnly)
  } catch (error) {
    dropLock()
    throw error
  }
  const { state, report } = read
  report.lock = lockHow
  const dirty = new Set<string>()
  let handle: fs.promises.FileHandle | null = null
  let closed = false
  // After a write that failed part-way nobody knows what reached the disk: the ledger is opened again before more is written.
  let broken: string | null = null

  // Writes the record files named (all of them at opening) that differ from what the log says.
  const writeRecords = async (only: Iterable<string> | null): Promise<number> => {
    const files = expectedFiles(state)
    let written = 0
    for (const rel of only ?? files.keys()) {
      const text = files.get(rel)
      const full = path.join(dir, ...rel.split('/'))
      if (text === undefined) {
        // No record is kept under this name any more (its column was removed): the file goes.
        try {
          await fs.promises.rm(full, { force: true })
          dirty.delete(rel)
        } catch {
          dirty.add(rel)
        }
        continue
      }
      try {
        let same = false
        if (only === null) {
          try {
            same = (await fs.promises.readFile(full, 'utf8')) === text
          } catch {
            same = false
          }
        }
        if (!same) {
          await writeFileAtomic(full, text)
          written++
        }
        dirty.delete(rel)
      } catch {
        dirty.add(rel)
      }
    }
    report.unwritten = [...dirty].sort()
    return written
  }

  if (!readOnly && !report.damaged) {
    try {
      if (read.tornBytes) {
        // Keep the cut-off bytes aside, then cut the log back to its last whole line.
        let kept = `events.torn-${state.seq + 1}.txt`
        for (let n = 2; fs.existsSync(path.join(dir, kept)); n++) kept = `events.torn-${state.seq + 1}-${n}.txt`
        await writeFileAtomic(path.join(dir, kept), read.tornBytes)
        await fs.promises.truncate(logPath, read.goodBytes)
        ;(report.torn as NonNullable<LedgerReport['torn']>).kept = kept
      }
      handle = await fs.promises.open(logPath, 'a')
      if (read.tornBytes) await handle.sync()
      report.rewritten = await writeRecords(null)
      const expected = expectedFiles(state)
      const found: string[] = []
      await jsonFilesUnder(dir, 'blocks', 0, found)
      await jsonFilesUnder(dir, 'rounds', 1, found)
      await jsonFilesUnder(dir, 'columns', 1, found)
      // A removed column's file that is still there (the app died between the log line and the file): it goes now.
      const gone = new Set([...state.removed].map((id) => recordFile('column', id)))
      const strays: string[] = []
      for (const rel of found.filter((r) => !expected.has(r)).sort()) {
        if (!gone.has(rel)) strays.push(rel)
        else {
          await fs.promises.rm(path.join(dir, ...rel.split('/')), { force: true })
          report.dropped++
        }
      }
      report.strays = strays
    } catch (error) {
      await handle?.close().catch(() => {})
      dropLock()
      throw error instanceof LedgerRefusal ? error : new LedgerRefusal('error', `The ledger could not be opened (${(error as Error).message})`)
    }
  }

  const beat = (): void => {
    if (readOnly || closed) return
    try {
      const t = new Date(now())
      if (holdsLock()) fs.utimesSync(lockPath, t, t)
    } catch {
      // The next append finds out whether the lock is still this writer's.
    }
  }
  const timer = !readOnly && (options.beatMs ?? LOCK_BEAT_MS) > 0 ? setInterval(beat, options.beatMs ?? LOCK_BEAT_MS) : null
  timer?.unref()

  // One line as it will be written, or why not.
  const eventOf = (line: unknown, seq: number, carried: LedgerRecords | undefined): EventRecord => {
    if (!isObj(line)) throw new LedgerRefusal('bad-event', 'An event must be an object (at, who, type, words)')
    for (const k of Object.keys(line)) {
      if (k === 'seq') throw new LedgerRefusal('bad-event', 'An event comes without a seq: the ledger numbers it')
      if (!LINE_FIELDS.includes(k)) throw new LedgerRefusal('bad-event', `${k} is a field an event cannot have`)
    }
    const data = line.data === undefined ? {} : line.data
    if (!isObj(data)) throw new LedgerRefusal('bad-event', 'data must be an object')
    if (Object.hasOwn(data, 'records')) throw new LedgerRefusal('bad-event', 'data.records is the ledger’s own field: hand the records in beside the event')
    const event: Obj = { at: line.at, seq, who: line.who }
    for (const k of ['column', 'round', 'step_id']) if (line[k] !== undefined) event[k] = line[k]
    event.type = line.type
    event.data = carried ? { ...data, records: carried } : { ...data }
    event.words = line.words
    const bad = eventProblem(event)
    if (bad) throw new LedgerRefusal('bad-event', `The event cannot be logged: ${bad}`)
    return event as unknown as EventRecord
  }

  let queue: Promise<unknown> = Promise.resolve()
  const appendNow = async (lines: LedgerLine | LedgerLine[], records?: LedgerRecords): Promise<EventRecord[]> => {
    if (closed) throw new LedgerRefusal('closed', 'This ledger was closed: nothing more can be written through it')
    if (readOnly || !handle) {
      if (report.damaged && !readOnly) throw new LedgerRefusal('log-damaged', report.damaged.words)
      throw new LedgerRefusal('read-only', 'This ledger was opened for reading: it writes nothing')
    }
    if (broken) throw new LedgerRefusal('broken', `An earlier write failed (${broken}): the ledger is opened again before more is written`)
    const list = Array.isArray(lines) ? lines : [lines]
    if (list.length < 1 || list.length > MAX_BATCH) throw new LedgerRefusal('bad-event', `A batch holds 1 to ${MAX_BATCH} events`)
    let carried: LedgerRecords | undefined
    if (records !== undefined) {
      const bad = recordsProblem(state, records, list[0]?.type)
      if (bad) throw new LedgerRefusal('bad-record', `The event’s records were refused: ${bad}`)
      if (Object.keys(records).length > 0) carried = records
    }
    const texts = list.map((line, i) => JSON.stringify(eventOf(line, state.seq + 1 + i, i === 0 ? carried : undefined)))
    // What is applied is what the file holds, read back the way a replay reads it: a replay can never differ.
    const events = texts.map((text) => {
      const back = readEvent(text)
      if (!back.ok) throw new LedgerRefusal('bad-event', `The event cannot be logged: ${back.why}`)
      return back.value
    })
    // A column comes and goes on the first line of a batch (where the records ride), by the rules a replay checks.
    for (const [i, event] of events.entries()) {
      if (i > 0 && (event.type === 'column.added' || event.type === 'column.removed' || event.type === 'column.rekeyed' || event.type === 'block.retired' || event.type === 'block.restored')) throw new LedgerRefusal('bad-event', `A ${event.type} event must be the first line of its batch`)
    }
    const rule = columnEventProblem(state, events[0]) ?? retireEventProblem(state, events[0])
    if (rule) throw new LedgerRefusal(rule.record ? 'bad-record' : 'bad-event', `${rule.record ? 'The event’s records were refused' : 'The event cannot be logged'}: ${rule.words}`)
    if (!holdsLock()) throw new LedgerRefusal('lost-lock', 'Another writer has taken this ledger over: this one writes nothing more')
    try {
      await handle.appendFile(`${texts.join('\n')}\n`, 'utf8')
      await handle.sync()
    } catch (error) {
      broken = (error as Error).message
      throw new LedgerRefusal('error', `The log could not be written (${broken}): nothing of this batch counts until the ledger is opened again`)
    }
    for (const event of events) for (const rel of apply(state, event)) dirty.add(rel)
    await writeRecords([...dirty])
    beat()
    return events.map((e) => structuredClone(e))
  }

  return {
    dir,
    get seq() {
      return state.seq
    },
    report,
    append(lines, records) {
      const run = queue.then(() => appendNow(lines, records))
      queue = run.catch(() => {})
      return run
    },
    block: (key) => structuredClone(state.blocks.get(key) ?? null),
    blocks: () => asObject(state.blocks),
    // A round retired by Start again is left out of every read (its record stays, for the undo).
    round: (id) => (state.hidden.has(id) ? null : structuredClone(state.rounds.get(id) ?? null)),
    rounds: (block) => asObject(state.rounds, (r, id) => !state.hidden.has(id) && (block === undefined || r.block === block)),
    retired: (block) => {
      const r = activeRetire(state, block)
      return r === null || r.started ? null : structuredClone(r)
    },
    retirements: (block) => structuredClone(state.retires.filter((r) => block === undefined || r.block === block)),
    hiddenRound: (id) => state.hidden.has(id),
    writable: () => {
      if (closed) return 'it was closed'
      if (readOnly || !handle) return report.damaged ? report.damaged.words : 'it was opened for reading'
      if (broken) return `an earlier write failed (${broken}): it is opened again before more is written`
      return holdsLock() ? null : 'another writer has taken it over'
    },
    column: (id) => structuredClone(state.columns.get(id) ?? null),
    columns: (project) => asObject(state.columns, (_c, id) => project === undefined || (COLUMN_ID_RE.test(id) && id.slice(0, id.lastIndexOf(':')) === project)),
    columnsEver: (project) =>
      [...state.ever]
        .filter((id) => COLUMN_ID_RE.test(id) && (project === undefined || projectOf(id) === project))
        .sort((a, b) => (projectOf(a) === projectOf(b) ? numberOf(a) - numberOf(b) : projectOf(a) < projectOf(b) ? -1 : 1)),
    gate: () => structuredClone(state.gate ?? newGate()),
    lastEvent: (column) => structuredClone(state.last.get(column) ?? null),
    tail: (n) => structuredClone(state.tail.slice(-Math.max(0, Math.floor(n)))),
    checkProofs: () => structuredClone([...state.checks.values()].sort((a, b) => a.seq - b.seq)),
    checkProof: (column) => structuredClone(state.checks.get(column) ?? null),
    notice: (column) => structuredClone(state.notices.get(column) ?? null),
    lineage: (block, version) => state.lineage.get(`${block}#${version}`) ?? null,
    dismissed: (round) => structuredClone(state.dismissals.get(round) ?? null),
    beat,
    async close() {
      if (closed) return
      await queue
      closed = true
      if (timer) clearInterval(timer)
      if (handle) {
        if (dirty.size > 0 && !broken) await writeRecords([...dirty])
        await handle.close().catch(() => {})
        handle = null
      }
      dropLock()
    }
  }
}
