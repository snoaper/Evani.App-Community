// Evani.commons: a Build tree run (tab 1.5.133). The owner's words, relayed by Evani.Dev's orchestrator on 2026-11-23:
// "ok but when you are ready i need you to start Mountain ranges build tree on Photoreal opus 5.5 x high 1 round".
//
//   cmd { type: "tree", block, style?, model?, effort?, max_rounds?, why }
//
// One block's tree is built bottom-up (tree.ts reads it as the engine does): every leaf first, then each composite from
// its blocks' current versions (its online check finds them, and its build must link exactly those: step A-8). So:
//
// - Bounded: ONE block of the tree is at work at a time, in tree order. The next block starts only when the one before
//   it has finished its rounds (done, blocked, stopped, or waiting for blocks that have no version). No fan-out.
// - Under Hold all, the tree's block at work is the only thing that moves: it gets a pass in the gate (as the owner's
//   Submit gives one) for its own rounds, and the pass ends when they are over. Hold all is never lifted, and no other
//   column (nor the heartbeat) starts anything.
// - The Tree is the same from every project (the owner, 24 Nov 2026; Bible REPO-43): a
//   tree run asked from any project is this one run, kept on the blocks' home's desk, whose columns are in the home's
//   Workshop (where the code lives). One tree at a time on the PC.
// - Who may start it: the owner's own click, or the orchestrator with the owner's own words (`why`), which Evani.App
//   finds in his own messages in the calling project or the home (ownerSaid.ts, intent 'tree'). A helper's call, or words he never wrote,
//   change nothing. His words are asked for again before every block starts: a newer message of his saying to hold
//   (hold, stop, pause, wait, don't) takes them back, and so does Hold all set by him after them. The run then stops
//   where it is: the block at work loses its pass, nothing more starts. Only his own instruction counts: a reply's
//   quoted words are not his, and a question ("dont i need to press lift hold") is not a hold (ownerSaidCore.ts).
// - The same tree asked for again after it was taken back or stopped carries on where it was: a block that ran its
//   rounds in that run is not built again.
// - A missing block (tree.ts: nothing in the engine to build it from) is named with its reason, and every block above
//   it is left out of the run: nothing is faked, drawn as a stand-in or skipped over.
// - A second identical call starts nothing new (it answers the run that is going); another tree while one runs is
//   refused. The run is kept in a small file of its own, so a restart carries it on.
// - A block whose column has a kept round of the old flow that can be re-scored (or re-shot from its commit) keeps it,
//   as the owner's Submit does (adopt.ts; Evani.App's orchestrator, 2026-11-24: "When a block already has a kept round
//   that can be re-scored, the tree should re-score that round rather than build a new one"): the run's round is then
//   built from that round's commit and scored again by a trusted reviewer. Otherwise it builds a new round.
// - The authors and reviewers of the tree's rounds run on the helper type asked for (a trusted Claude model at the
//   effort asked for: the roster's worker), each round a fresh helper of that type. TRUSTED_MODELS is only read.
// - One block, one id (blockId.ts; 25 Nov 2026, Evani.Dev columns 76 and 112): a block is named by its canonical id, and a
//   column kept under another spelling of it (the engine's short material key) is the same block's. The run takes the
//   column that has the canonical id, else the one under an alias, and never adds a second; a run kept under the old
//   spellings is read with the canonical ones.

import fs from 'node:fs'
import path from 'node:path'
import { BLOCK_RE, WORK_STEPS, newRunId } from '../../shared/commonsRecords.ts'
import type { ColumnRecord, ColumnRun } from '../../shared/commonsRecords.ts'
import { writeFileAtomic } from '../atomicWriteCore.ts'
import type { Gate } from './gate.ts'
import type { Ledger } from './ledger.ts'
import type { Posted, PostEvent, PostOptions } from './runner.ts'
import type { Missing, TreePlan } from './tree.ts'

export type TreeState = 'running' | 'done' | 'revoked' | 'stopped'
export interface TreeOutcome {
  block: string
  column: string | null
  how: 'done' | 'blocked' | 'stopped' | 'waits-for-blocks' | 'working' | 'skipped'
  words: string
}
export interface TreeRecord {
  v: 1
  id: string
  project: string
  root: string
  style: string
  order: string[]
  missing: Missing[]
  blocked: { block: string; needs: string[] }[]
  // The block at work: its index in `order`.
  at: number
  // How many blocks had finished when the blocks waiting for others were last given another go (so a wait is tried again
  // only when something finished since, never over and over).
  swept?: number
  // When a block last changed its outcome; a run waiting for blocks ends a day after it.
  moved?: string
  // A block waiting for blocks that now have a version, given another go: the wait it was given it at (its `until`) and how
  // many goes it had. Its column checks again when that wait ends; it waits again after, or goes on.
  retry?: Record<string, { until: string; n: number }>
  columns: Record<string, string>
  // The run each block was started with (its column's run id).
  started: Record<string, string>
  outcomes: TreeOutcome[]
  model: string
  effort: string
  worker: string | null
  max_rounds: number
  by: 'owner' | 'orchestrator'
  // The owner's words it was started on (the orchestrator's call): what was given, his message's quote and its time.
  // `from`: the calling project when it is not the blocks' home (his words are checked in its chat and the home's).
  words: { given: string; quote: string; at: string; from?: string } | null
  begun: string
  state: TreeState
  ended: { at: string; why: string } | null
}
export interface TreeStart {
  root: string
  plan: TreePlan
  model: string
  effort: string
  worker: string | null
  max_rounds: number
  by: 'owner' | 'orchestrator'
  // `from`: the calling project when it is not the blocks' home (his words are checked in its chat and the home's).
  words: { given: string; quote: string; at: string; from?: string } | null
}
type Check = { ok: true; said: { at: number }; quote: string } | { ok: false; why: string }
export interface TreeRunDeps {
  project: string
  file: string
  ledger: Pick<Ledger, 'block' | 'column' | 'columns'> & Partial<Pick<Ledger, 'blocks'>>
  gate: Gate
  now(): number
  random?: (n: number) => Uint8Array
  addColumn(block: string, by: string): Promise<{ ok: true; column: string } | { ok: false; code: string; words: string }>
  post(column: string, event: PostEvent, options?: PostOptions): Promise<Posted>
  // The owner's words asked for again ('tree'), in the calling project `from` (and the home); left out: an orchestrator's
  // run is taken back at once.
  ownerAsked?(words: string, from?: string): Check | Promise<Check>
  // A message of his newer than `after` (ms) that says to hold, in the calling project `from` (and the home): what a live
  // run asks again. Left out: ownerAsked.
  ownerHeld?(after: number, from?: string): { quote: string; at: number } | null | Promise<{ quote: string; at: number } | null>
  changed(): void
  tell(words: string): void
  // A block's canonical id (blockId.ts). Left out: every id is its own.
  canonical?(block: string): string
  // The clock a run that stays open for waiting blocks wakes itself with (tests pass their own). Left out: the real one.
  timer?: { set(fn: () => void, ms: number): unknown; clear(handle: unknown): void }
}
export interface TreeRun {
  read(): TreeRecord | null
  begin(s: TreeStart): Promise<{ ok: true; already: boolean; tree: TreeRecord; words: string } | { ok: false; code: string; words: string }>
  // Moves the run on when its block at work has finished (and checks the owner's words first).
  step(): Promise<void>
  // The helper type a seat of this column's run starts on, when it is a tree run's (each round a fresh helper).
  workerFor(column: string, runId: string | null): string | null
  // Is this column's run the one the tree started for its block (a running tree)? Its online check then keeps the
  // block's best old round when it can be re-scored, as a Submit does (index.ts checkFor).
  owns(column: string, runId: string | null): boolean
  // The owner's words are checked again (before a seat of the tree starts): false when they no longer hold.
  stillAsked(column: string): Promise<boolean>
  // The block a tree run that can still move (running, or ended with blocks that can come back) keeps this column for,
  // when that block has not finished its rounds; else null. Such a column is not removed (index.ts column.remove).
  holds(column: string): { block: string; root: string } | null
}

const clip = (s: string, n: number): string => (s.length > n ? `${s.slice(0, n - 1)}…` : s)
const numberOf = (column: string): string => column.slice(column.lastIndexOf(':') + 1)
const atWork = (c: ColumnRecord): boolean => (WORK_STEPS as readonly string[]).includes(c.step) && c.stop === null && c.blocked === null

export function treeFileOf(dir: string, project: string): string {
  return path.join(dir, 'trees', `${project.replace(/[^A-Za-z0-9._-]/g, '_')}.json`)
}

// A run kept with the old spellings of its blocks, read with their canonical ids (a key that two spellings share keeps
// the first one's entry). Nothing else of it changes; it is written so on its next save.
export function canonicalTree(t: TreeRecord, canon: (block: string) => string): TreeRecord {
  const keys = <T>(r: Record<string, T> | undefined): Record<string, T> | undefined => {
    if (r === undefined) return undefined
    const out: Record<string, T> = {}
    for (const [k, v] of Object.entries(r)) if (!Object.hasOwn(out, canon(k))) out[canon(k)] = v
    return out
  }
  const order: string[] = []
  for (const b of t.order) if (!order.includes(canon(b))) order.push(canon(b))
  const outcomes: TreeOutcome[] = []
  for (const o of t.outcomes) if (!outcomes.some((x) => x.block === canon(o.block))) outcomes.push({ ...o, block: canon(o.block) })
  const next: TreeRecord = {
    ...t,
    root: canon(t.root),
    order,
    blocked: t.blocked.map((b) => ({ ...b, block: canon(b.block), needs: b.needs.map(canon) })),
    columns: keys(t.columns) as Record<string, string>,
    started: keys(t.started) as Record<string, string>,
    outcomes,
    ...(t.retry !== undefined ? { retry: keys(t.retry) } : {})
  }
  // The block at work stays the same block.
  const at = t.at < t.order.length ? order.indexOf(canon(t.order[t.at])) : order.length
  return { ...next, at: at < 0 ? t.at : at }
}

export function openTreeRun(deps: TreeRunDeps): TreeRun {
  const iso = (): string => new Date(deps.now()).toISOString()
  const canon = (block: string): string => (deps.canonical ? deps.canonical(block) : block)
  const same = (a: string, b: string): boolean => a === b || canon(a) === canon(b)
  // This project's column of a block: the one under its canonical id, else one under another spelling of it.
  const columnOf = (block: string): ColumnRecord | undefined => {
    const mine = Object.values(deps.ledger.columns(deps.project))
    return mine.find((c) => c.block === canon(block)) ?? mine.find((c) => same(c.block, block))
  }
  let kept: TreeRecord | null | undefined
  const read = (): TreeRecord | null => {
    if (kept !== undefined) return kept
    try {
      const t = JSON.parse(fs.readFileSync(deps.file, 'utf8')) as TreeRecord
      kept = t && t.v === 1 && t.project === deps.project && Array.isArray(t.order) ? (deps.canonical ? canonicalTree(t, canon) : t) : null
    } catch {
      kept = null
    }
    return kept
  }
  const save = async (t: TreeRecord): Promise<void> => {
    kept = t
    await writeFileAtomic(deps.file, Buffer.from(JSON.stringify(t, null, 2)))
  }
  // One change at a time.
  let queue: Promise<unknown> = Promise.resolve()
  const inTurn = <T>(f: () => Promise<T>): Promise<T> => {
    const run = queue.then(f)
    queue = run.catch(() => undefined)
    return run
  }

  // Are the owner's words still his (no newer message holding it, no Hold all of his set after them)?
  async function asked(t: TreeRecord): Promise<{ ok: true } | { ok: false; why: string }> {
    const since = t.words?.at ?? t.begun
    const hold = deps.gate.read().hold
    if (hold.on && hold.by === 'owner' && hold.at > since) return { ok: false, why: `the owner set Hold all again after his words (${hold.at})` }
    if (t.by !== 'orchestrator') return { ok: true }
    // A live run carries the words it was started on (their quote and time were found when it started: treeCmd). It asks
    // again only whether he has since said to hold, not whether those words are still among his last day's messages.
    if (deps.ownerHeld && t.words !== null) {
      const held = await deps.ownerHeld(Date.parse(t.words.at), t.words.from)
      return held ? { ok: false, why: `a newer message of the owner’s (“${clip(held.quote, 80)}”) says to hold` } : { ok: true }
    }
    if (!deps.ownerAsked || t.words === null) return { ok: false, why: 'the owner’s words cannot be checked' }
    const c = await deps.ownerAsked(t.words.given, t.words.from)
    return c.ok ? { ok: true } : { ok: false, why: c.why }
  }

  async function end(t: TreeRecord, state: TreeState, why: string): Promise<void> {
    disarm()
    const block = t.order[t.at]
    const column = block !== undefined ? t.columns[block] : undefined
    if (column !== undefined && deps.gate.passed(column)) await deps.gate.unpass(column, 'machine', state === 'done' ? 'the tree run is finished' : `the tree run ${state === 'revoked' ? 'is taken back' : 'stopped'}`, iso())
    const next: TreeRecord = { ...t, state, ended: { at: iso(), why } }
    await save(next)
    deps.changed()
    const done = next.outcomes.filter((o) => o.how === 'done').length
    const left = next.blocked.length ? ` Not built (a block under them is missing): ${next.blocked.map((b) => b.block).join(', ')}.` : ''
    const miss = next.missing.length ? ` Missing: ${next.missing.map((m) => `${m.block} (${m.why})`).join('; ')}.` : ''
    // Which blocks of the run are still blocked or waiting, and why (nothing can move them any more).
    const still = next.outcomes.filter((o) => o.how === 'blocked' || o.how === 'waits-for-blocks')
    const stuck = still.length ? ` Still not done: ${still.map((o) => `${o.block} (${o.how === 'blocked' ? 'blocked' : 'waiting'}: ${clip(o.words, 90)})`).join('; ')}.` : ''
    deps.tell(clip(state === 'done' ? `The tree of ${t.root} is finished: ${done} of ${t.order.length} blocks ran their rounds.${left}${miss}${stuck}` : `The tree of ${t.root} stopped at ${block ?? 'its end'}: ${why}. Nothing more of it starts.`, state === 'done' && still.length ? 700 : 380))
  }

  // The block at work has finished its rounds: how.
  function outcomeOf(c: ColumnRecord): TreeOutcome['how'] | null {
    if (c.wait !== null && c.wait.reason === 'blocks') return 'waits-for-blocks'
    if (atWork(c)) return null
    if (c.blocked !== null) return 'blocked'
    if (c.stop !== null) return 'stopped'
    return 'done'
  }

  const outcomeWords = (c: ColumnRecord, how: TreeOutcome['how']): string =>
    clip(
      how === 'waits-for-blocks' ? (c.wait?.words ?? 'it waits for blocks with no version') : how === 'done' ? `column ${numberOf(c.column)} ran up to round ${c.n}` : how === 'blocked' ? (c.blocked?.words ?? 'blocked') : how === 'working' ? `column ${numberOf(c.column)} is at work again (${c.step})` : `stopped${c.stop ? ` by ${c.stop.by}` : ''}`,
      300
    )
  // One outcome per block: a later one replaces the earlier (a retried block, a wait that ended), in the same place.
  const withOutcome = (t: TreeRecord, o: TreeOutcome): TreeRecord => {
    const i = t.outcomes.findIndex((x) => x.block === o.block)
    // `moved`: when a block last finished (how long the run has been waiting with nothing moving).
    return { ...t, ...(o.how === 'done' && (i < 0 || t.outcomes[i].how !== 'done') ? { moved: iso() } : {}), outcomes: i < 0 ? [...t.outcomes, o] : t.outcomes.map((x, j) => (j === i ? o : x)) }
  }
  // How long a run stays open for blocks that wait for others with nothing moving, before it ends and says so, and how
  // often it looks while it waits (a block that waits is held without a pass: nothing else would wake the run).
  const TREE_IDLE_MS = 24 * 3600_000
  const WAKE_MS = 600_000
  const clock = deps.timer ?? { set: (fn: () => void, ms: number) => { const h = setTimeout(fn, ms); h.unref?.(); return h }, clear: (h: unknown) => clearTimeout(h as ReturnType<typeof setTimeout>) }
  let wake: unknown = null
  const disarm = (): void => {
    if (wake !== null) clock.clear(wake)
    wake = null
  }
  const arm = (): void => {
    disarm()
    wake = clock.set(() => {
      wake = null
      void inTurn(stepNow).catch(() => undefined)
    }, WAKE_MS)
  }
  const BLOCKS_IN = /[a-z0-9][a-z0-9._-]*@[a-z0-9._-]+/gi
  // Do the blocks a waiting column names now have a version (this PC's, or Evani.app's)?
  function partsReady(words: string): boolean {
    const named = [...words.matchAll(BLOCKS_IN)].map((m) => m[0].toLowerCase()).filter((b) => BLOCK_RE.test(b))
    return (
      named.length > 0 &&
      named.every((b) => {
        // Under any of its spellings.
        const all = deps.ledger.blocks ? Object.values(deps.ledger.blocks()).filter((r) => same(r.block, b)) : [deps.ledger.block(b)]
        return all.some((r) => r !== null && (r.local !== null || r.live !== null))
      })
    )
  }
  const TRIES = 2
  // A retried, newly made or finished block updates the tree's outcome (a block that was blocked and is at work again reads
  // "working", then how it ended), whenever the run looks: not only when it walks past that block.
  async function reconcile(t0: TreeRecord): Promise<TreeRecord> {
    const t = await relink(t0)
    let next = t
    for (const o of t.outcomes) {
      if (o.column === null || !(o.how === 'blocked' || o.how === 'waits-for-blocks' || o.how === 'working')) continue
      // A block the run follows to a column it has not run yet (relink): its outcome waits for the run to start it.
      if (!Object.hasOwn(t.started, o.block)) continue
      const c = deps.ledger.column(o.column)
      if (c === null) continue
      // A waiting block whose column was held again (no pass while the tree was elsewhere) is still a waiting block.
      if (o.how === 'waits-for-blocks' && c.wait !== null && c.wait.reason === 'held') continue
      const how = outcomeOf(c) ?? 'working'
      const words = outcomeWords(c, how)
      if (how === o.how && words === o.words) continue
      next = withOutcome(next, { block: o.block, column: o.column, how, words })
    }
    if (next !== t0) {
      await save(next)
      deps.changed()
    }
    return next
  }
  // The column a block's run had is gone (24 Nov 2026, Evani.Dev column 97: pine needles' column was taken off the board
  // while the Mountain ranges tree waited on it, sync added the block again as column 108, and the run still pointed at
  // 97: "There is no column 97 in this project"). The run follows the block to the column it has now in this project
  // (one block has one column here), or to none: one is added when the run comes back to it. That column has not run the
  // tree's rounds, so the block counts as not started there: the run starts it when it comes back to it, one block at a
  // time as always. A block that had finished its rounds keeps them (they stay with the block): it is not built again.
  async function relink(t: TreeRecord): Promise<TreeRecord> {
    let next = t
    for (const [block, column] of Object.entries(t.columns)) {
      const c = deps.ledger.column(column)
      if (c !== null && c.block === block) continue
      const o = next.outcomes.find((x) => x.block === block)
      if (o !== undefined && (o.how === 'done' || o.how === 'skipped')) continue
      const have = columnOf(block)
      // A column under another spelling of the block, and none under its own id: it is the block's column still.
      if (c !== null && have !== undefined && have.column === column) continue
      const alias = c !== null && same(c.block, block)
      const { [block]: _gone, ...columns } = next.columns
      const { [block]: _run, ...started } = next.started
      next = { ...next, columns: have ? { ...columns, [block]: have.column } : columns, started }
      if (o !== undefined) {
        const words = alias
          ? `column ${numberOf(column)} is ${block} under another id (${c?.block}): column ${numberOf((have as ColumnRecord).column)} has it under its own, so the tree carries it on there and builds no second one`
          : have
            ? `column ${numberOf(column)} is gone: column ${numberOf(have.column)} carries ${block} on, and the tree starts it when it comes back to it`
            : `column ${numberOf(column)} is gone: the tree adds ${block} a column when it comes back to it`
        next = withOutcome(next, { block, column: have ? have.column : null, how: 'blocked', words: clip(words, 300) })
      }
    }
    return next
  }
  // The run has been through every block. Blocks that can move again come back before it ends: a block at work again
  // (retried, newly made), one that was held and goes on, and one waiting for blocks that now have a version. Back: the run
  // set to the first of them, or null when nothing can move any more (the run then ends and says which still wait).
  async function revisit(t0: TreeRecord): Promise<TreeRecord | null> {
    let t = t0
    const back: number[] = []
    const stops = deps.gate.read().stops
    t.order.forEach((block, i) => {
      const o = t.outcomes.find((x) => x.block === block)
      const column = t.columns[block]
      if (!o || !(o.how === 'blocked' || o.how === 'waits-for-blocks' || o.how === 'working')) return
      // A block whose column went (relink) and that has none now: it comes back, and gets a column then.
      if (column === undefined) {
        if (!Object.hasOwn(t.started, block)) back.push(i)
        return
      }
      const c = deps.ledger.column(column)
      if (c === null || c.stop !== null || Object.hasOwn(stops, column) || c.blocked !== null) return
      // A block the run follows to a column that has not run its rounds (relink): it comes back, and the run starts it there
      // (or waits for the run that column is at work on already).
      if (!Object.hasOwn(t.started, block)) {
        back.push(i)
        return
      }
      const waiting = c.wait !== null && (c.wait.reason === 'blocks' || (o.how === 'waits-for-blocks' && c.wait.reason === 'held'))
      if (!waiting && atWork(c)) {
        back.push(i)
        return
      }
      // The blocks it waits for, as its column said when it waited (or as the outcome kept it while the column is held).
      if (waiting && c.wait !== null && partsReady(c.wait.reason === 'blocks' ? c.wait.words : o.words)) {
        const tried = t.retry?.[block]
        const same = tried !== undefined && tried.until === c.wait.until
        const n = same ? tried.n : (tried?.n ?? 0) + 1
        // A wait the column has been given another go at, and that did not end it, is not given again and again.
        if (c.wait.reason === 'blocks' && n > TRIES) return
        t = { ...t, retry: { ...(t.retry ?? {}), [block]: { until: c.wait.until, n } } }
        back.push(i)
      }
    })
    if (back.length === 0) return null
    for (const i of back) {
      const block = t.order[i]
      const column = t.columns[block]
      const c = column === undefined ? null : deps.ledger.column(column)
      // Not started there yet: the run itself starts it when it comes to it (or takes the run its column is at work on).
      if (c === null || (!Object.hasOwn(t.started, block) && !(atWork(c) && c.run !== null))) continue
      t = withOutcome({ ...t, started: c.run ? { ...t.started, [block]: c.run.id } : t.started }, { block, column: c.column, how: 'working', words: outcomeWords(c, 'working') })
    }
    t = { ...t, at: back[0] }
    await save(t)
    deps.changed()
    return t
  }

  async function stepNow(): Promise<void> {
    let t = read()
    if (t === null) return
    if (t.state === 'done' && t.outcomes.some((o) => o.how === 'blocked' || o.how === 'waits-for-blocks' || o.how === 'working')) {
      // A run that ended with blocks blocked or waiting: its outcomes follow them (a retried block reads "working", then
      // how it ended), and when one can move again (retried, newly made, its blocks now have a version) the run is open
      // again and carries on, on the words it was started with, as long as he has not said to hold.
      t = await reconcile(t)
      if (!(await asked(t)).ok) return
      const back = await revisit({ ...t, state: 'running', ended: null })
      if (back === null) return
      t = back
      deps.tell(clip(`The tree of ${t.root} carries on: ${t.outcomes.filter((o) => o.how === 'working').map((o) => o.block).join(', ')} can move again.`, 380))
    }
    if (t.state !== 'running') return
    // A run kept before `moved` was written starts its day of waiting now.
    if (t.moved === undefined) {
      t = { ...t, moved: iso() }
      await save(t)
    }
    t = await reconcile(t)
    for (let guard = 0; guard <= t.order.length * 3 + 3; guard++) {
      const ok = await asked(t)
      if (!ok.ok) return end(t, 'revoked', ok.why)
      if (t.at >= t.order.length) {
        // Every block has had its turn: the ones that can move again come back before the run ends.
        const back = await revisit(t)
        if (back === null) {
          // Nothing can move now. A block waiting for blocks that have no version yet keeps the run open: it comes back
          // when they get one (a column of the tree changing wakes the run), for up to a day of nothing moving.
          const waiting = t.outcomes.some((o) => o.how === 'waits-for-blocks')
          if (waiting && deps.now() - Date.parse(t.moved ?? t.begun) < TREE_IDLE_MS) {
            arm()
            return
          }
          return end(t, 'done', waiting ? 'blocks it waited for got no version in a day of waiting' : 'no block of the tree can move any more')
        }
        t = back
        continue
      }
      const block: string = t.order[t.at]
      let column: string | undefined = t.columns[block]
      if (column === undefined) {
        const have = columnOf(block)
        if (have) column = have.column
        else {
          const a = await deps.addColumn(block, t.by)
          if (!a.ok) {
            t = { ...t, at: t.at + 1, outcomes: [...t.outcomes, { block, column: null, how: 'skipped', words: clip(`no column could be added: ${a.words}`, 300) }] }
            await save(t)
            continue
          }
          column = a.column
        }
        t = { ...t, columns: { ...t.columns, [block]: column } }
        await save(t)
      }
      const c = deps.ledger.column(column)
      if (c === null || !same(c.block, block)) {
        // Its column went: the run follows the block to the column it has now, or adds one (relink), and looks again.
        const was: TreeRecord = t
        t = await relink(was)
        if (t.columns[block] === column) {
          t = { ...t, at: t.at + 1, outcomes: [...t.outcomes, { block, column, how: 'skipped', words: 'its column is gone' }] }
          await save(t)
          continue
        }
        if (t !== was) await save(t)
        continue
      }
      if (Object.hasOwn(t.started, block)) {
        // At work: under Hold all it keeps its pass while its rounds run.
        let how = outcomeOf(c)
        // A waiting block given another go keeps its pass until its column has checked again (the wait it was given it at).
        const goes = t.retry?.[block]
        if (how === 'waits-for-blocks' && goes !== undefined && c.wait?.until === goes.until) how = null
        if (how === null) {
          if (deps.gate.read().hold.on && !deps.gate.passed(column)) {
            const p = await passFor(t, column)
            if (!p.ok) return end(t, 'stopped', p.words)
          }
          // A block that went held while the tree was elsewhere (retried, or its wait ended with no pass) goes on as soon as
          // it has its pass: the lift is what the repair clock would post, said now.
          if (c.wait !== null && c.wait.reason === 'held' && deps.gate.closed(column) === null) await deps.post(column, { type: 'lift' }, { who: 'machine' })
          return
        }
        if (deps.gate.passed(column)) await deps.gate.unpass(column, 'machine', 'its tree rounds are over', iso())
        t = { ...withOutcome(t, { block, column, how, words: outcomeWords(c, how) }), at: t.at + 1 }
        await save(t)
        deps.changed()
        continue
      }
      // The owner's Submit already ran (or ended blocked) on this column: its finished round is the block's round. The tree
      // starts no second run and no second helper on it, and builds nothing again; a blocked one comes back when retried.
      if (c.run !== null && c.run.submit === true && c.stop === null && (c.step === 'done' || c.blocked !== null)) {
        const how = c.blocked !== null ? 'blocked' : 'done'
        t = { ...withOutcome({ ...t, started: { ...t.started, [block]: c.run.id } }, { block, column, how, words: how === 'done' ? clip(`column ${numberOf(column)}’s Submit run finished: its round ${c.n} is this block’s round`, 300) : outcomeWords(c, how) }), at: t.at + 1 }
        await save(t)
        deps.changed()
        continue
      }
      // Stopped by someone: only the owner's own Go lifts a column's stop, so the tree leaves it as it is.
      if (c.stop !== null || Object.hasOwn(deps.gate.read().stops, column)) {
        t = { ...t, at: t.at + 1, outcomes: [...t.outcomes, { block, column, how: 'skipped', words: `column ${numberOf(column)} is stopped: only the owner’s own Go lifts that` }] }
        await save(t)
        continue
      }
      // Under Hold all: this block's column is the one that moves.
      if (deps.gate.read().hold.on) {
        const p = await passFor(t, column)
        if (!p.ok) return end(t, 'stopped', p.words)
      }
      if (atWork(c) && c.run !== null) {
        // Already at work on a run of its own: the tree waits for it (no second run, no second helper).
        t = { ...t, started: { ...t.started, [block]: c.run.id } }
        await save(t)
        deps.changed()
        return
      }
      const unfinished = (WORK_STEPS as readonly string[]).includes(c.step) && c.round !== null && c.progress !== null
      const run: ColumnRun = { id: newRunId(deps.now(), deps.random), round_cap: (unfinished ? c.n - 1 : c.n) + t.max_rounds, started_by: t.by === 'owner' ? ('owner' as const) : ('agent' as const), goal: null }
      // Saved before it is posted: a seat's start that comes at once already knows it is the tree's.
      t = { ...t, started: { ...t.started, [block]: run.id } }
      await save(t)
      const posted = await deps.post(column, { type: 'go', run }, { who: t.by })
      if (!posted.ok || posted.ignored !== null) {
        if (deps.gate.passed(column)) await deps.gate.unpass(column, 'machine', 'its tree run did not start', iso())
        const { [block]: _gone, ...started } = t.started
        t = { ...t, started, at: t.at + 1, outcomes: [...t.outcomes, { block, column, how: 'skipped', words: clip(posted.ok ? (posted.ignored as string) : posted.words, 300) }] }
        await save(t)
        continue
      }
      deps.changed()
      return
    }
  }

  function passFor(t: TreeRecord, column: string): ReturnType<Gate['pass']> {
    const why = `the tree run of ${t.root}`
    return t.by === 'owner'
      ? deps.gate.pass(column, 'owner', why, iso())
      : deps.gate.pass(column, 'orchestrator', why, iso(), t.words ? { quote: t.words.quote, at: t.words.at } : undefined)
  }

  return {
    read,
    begin: (s) =>
      inTurn(async () => {
        const was = read()
        if (was !== null && was.state === 'running') {
          if (was.root === s.root) return { ok: true as const, already: true, tree: was, words: `The tree of ${was.root} is already running (block ${Math.min(was.at + 1, was.order.length)} of ${was.order.length}): nothing new was started` }
          return { ok: false as const, code: 'busy', words: `The tree of ${was.root} is running: one tree at a time on this PC, whichever project asks (it finishes, or the owner stops it, first)` }
        }
        if (!s.plan.order.length) return { ok: false as const, code: 'refused', words: clip(`Nothing of ${s.root} can be built: ${s.plan.missing.map((m) => `${m.block} (${m.why})`).join('; ') || 'it has no blocks'}`, 380) }
        // The same tree asked for again after it was taken back or stopped before its end carries on where it was (2026-11-24:
        // a misread "hold" took back the Mountain ranges tree after its first block had run). A block whose column still
        // has the run that tree started keeps it: finished, it counts as done; at work, the tree waits for it. Nothing
        // it built is built again, and nothing more starts than a new run would start.
        const columns: Record<string, string> = {}
        const started: Record<string, string> = {}
        // (A run that ended with blocks still blocked or waiting carries on the same way: asked again, those come back.)
        if (was !== null && was.root === s.root && (was.state === 'revoked' || was.state === 'stopped' || (was.state === 'done' && was.outcomes.some((o) => o.how === 'blocked' || o.how === 'waits-for-blocks' || o.how === 'working')))) {
          for (const block of s.plan.order) {
            const column = was.columns[block]
            const run = was.started[block]
            if (column === undefined || run === undefined) continue
            const c = deps.ledger.column(column)
            if (c === null || !same(c.block, block) || c.run === null || c.run.id !== run) continue
            columns[block] = column
            started[block] = run
          }
        }
        const kept = Object.keys(started)
        const t: TreeRecord = {
          v: 1,
          id: newRunId(deps.now(), deps.random),
          project: deps.project,
          root: s.root,
          style: s.plan.style,
          order: s.plan.order,
          missing: s.plan.missing,
          blocked: s.plan.blocked,
          at: 0,
          columns,
          started,
          outcomes: [],
          model: s.model,
          effort: s.effort,
          worker: s.worker,
          max_rounds: s.max_rounds,
          by: s.by,
          words: s.words,
          begun: iso(),
          state: 'running',
          ended: null
        }
        await save(t)
        await stepNow()
        const now = read() as TreeRecord
        const miss = now.missing.length ? ` Missing, so not built: ${now.missing.map((m) => m.block).join(', ')}${now.blocked.length ? ` (and above them ${now.blocked.map((b) => b.block).join(', ')})` : ''}.` : ''
        const hold = deps.gate.read().hold.on ? ' Hold all stays on: only the tree’s block at work moves.' : ''
        const on = kept.length ? ` It carries on from the run that stopped: ${kept.map((b) => `${b} (column ${numberOf(columns[b])})`).join(', ')} keep${kept.length === 1 ? 's' : ''} that run’s rounds and ${kept.length === 1 ? 'is' : 'are'} not built again.` : ''
        return { ok: true as const, already: false, tree: now, words: clip(`The tree of ${s.root} runs, leaves first, one block at a time: ${now.order.length} blocks, ${s.max_rounds} round${s.max_rounds === 1 ? '' : 's'} each, on ${s.model} at ${s.effort}.${on}${hold}${miss}`, 480) }
      }),
    step: () => inTurn(stepNow),
    owns(column, runId) {
      const t = read()
      if (t === null || t.state !== 'running' || runId === null) return false
      const block = Object.keys(t.columns).find((b) => t.columns[b] === column)
      return block !== undefined && t.started[block] === runId
    },
    holds(column) {
      const t = read()
      const open = (o: TreeOutcome): boolean => o.how === 'blocked' || o.how === 'waits-for-blocks' || o.how === 'working'
      if (t === null || !(t.state === 'running' || (t.state === 'done' && t.outcomes.some(open)))) return null
      const block = Object.keys(t.columns).find((b) => t.columns[b] === column)
      if (block === undefined) return null
      const o = t.outcomes.find((x) => x.block === block)
      return o !== undefined && (o.how === 'done' || o.how === 'skipped') ? null : { block, root: t.root }
    },
    workerFor(column, runId) {
      const t = read()
      if (t === null || t.state !== 'running' || runId === null || t.worker === null) return null
      const block = Object.keys(t.columns).find((b) => t.columns[b] === column)
      return block !== undefined && t.started[block] === runId ? t.worker : null
    },
    // Not in turn: a seat's start can come while a step is posting (the step waits on the post, never on this).
    async stillAsked(column) {
      const t = read()
      if (t === null || t.state !== 'running' || !Object.values(t.columns).includes(column)) return true
      const ok = await asked(t)
      if (ok.ok) return true
      const now = read()
      if (now !== null && now.state === 'running') await end(now, 'revoked', ok.why)
      return false
    }
  }
}
