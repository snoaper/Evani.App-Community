// Evani.commons: the gate (the clean rebuild's step A-3; the plan's DESIGN 8.3). Hold all and the stops.
//
//   gate.json: { v: 1, hold: { on, by, why, at }, stops: { <column>: { by, why, at } } }
//
// One record in the ledger, changed only by an event in its log (hold.on, hold.off, stop.on, stop.off) and readable
// by everyone: the state machine takes it as an input, the starter, the hand-in and sync check it again before they
// act, and a card shows its words. Before the rebuild the stop switch could not be read, switched itself off on the
// owner's next Go, came on when called with no arguments and was re-stamped by any call (the fault F-17); and a card
// said "stopped by" the owner whoever had stopped the column (F-01). So here:
//
// - A hold or a stop is set by someone named (the owner, the orchestrator, a rule, the machine or a helper), for a
//   reason, at a time that comes in with the call. A call that does not say who, or says a name the records do not
//   know, changes nothing. Nobody is the default.
// - Setting what is already set changes nothing: who, why and since when stay those of the hold or stop that is on.
// - Nothing here clears a hold or a stop by itself. Hold all is lifted by the owner, or by the orchestrator with the
//   owner's own words in hand (they are logged); a column's stop is lifted by the owner's own Go on that column.
//   A Go never lifts Hold all.
// - The words of every line are made here, from the record's own `by`, and are the same in the log and on the card.
// - If the ledger's log is damaged, what can still be read may miss a later hold: the gate is then not known for sure
//   (`known()` is null), which holds everything, and nothing is changed.
//
// - The owner's Submit (tab 1.5.131): with Hold all on, his own Submit on a column is the go for that one column only.
//   It is a pass in the gate (`passes`, set only for the owner): `closed(column)` is open for that column, Hold all
//   stays on and every other column (and the heartbeat, `closed('')`) stays held. The pass ends when that round is
//   finished (the bridge ends it), and Hold all set again, lifted, or a stop on the column ends it too.
// - The orchestrator's Submit on the owner's own words (tab 1.5.132): the bridge finds those words in his own messages
//   in the project first (ownerSaidCore.ts, ORCH-36), and only then asks for a pass by the orchestrator, carrying them
//   (`owner_words`: the quote and when he wrote it). A pass by the orchestrator without them is refused here.
//
// The gate keeps no state of its own: it reads the ledger's record and appends to the ledger's log.

import { gateProblem, COLUMN_ID_RE } from '../../shared/commonsRecords.ts'
import type { GateRecord } from '../../shared/commonsRecords.ts'
import type { Ledger } from './ledger.ts'

export const GATE_CODES = ['bad-call', 'not-the-owner', 'ledger'] as const
export type GateCode = (typeof GATE_CODES)[number]
export type GateAnswer =
  // Done, or already so (then nothing was written): the gate as it is now, and the line a card shows.
  | { ok: true; already: boolean; gate: GateRecord; words: string }
  | { ok: false; code: GateCode; words: string }
// Why nothing may start: Hold all (every column), or this column's stop.
export interface Closed {
  kind: 'hold' | 'stop'
  by: string
  why: string
  at: string
  words: string
}
export interface Gate {
  // The gate as the ledger holds it.
  read(): GateRecord
  // The gate when it is known for sure; null when the log is damaged, which holds everything.
  known(): GateRecord | null
  // Why nothing may start on this column now, or null.
  closed(column: string): Closed | null
  hold(on: boolean, by: string, why: string, at: string): Promise<GateAnswer>
  stop(column: string, by: string, why: string, at: string): Promise<GateAnswer>
  // Only the owner's own Go or Submit; or the orchestrator's Submit with his own words (`words`, as the bridge found them),
  // unless he set that stop himself after he wrote them.
  unstop(column: string, by: string, why: string, at: string, words?: OwnerWords): Promise<GateAnswer>
  // The owner's Submit under Hold all: this one column goes on. Only the owner's, or the orchestrator's with his own
  // words as the bridge found them (`words`); nothing when Hold all is off.
  pass(column: string, by: string, why: string, at: string, words?: OwnerWords): Promise<GateAnswer>
  // The pass ends (its round is finished). Anyone may end one: it only closes things.
  unpass(column: string, by: string, why: string, at: string): Promise<GateAnswer>
  // Does this column have a pass now?
  passed(column: string): boolean
}

const WHO_WORDS: Record<string, string> = { owner: 'the owner', orchestrator: 'the orchestrator', rule: 'a rule', machine: 'Evani.App' }
// Who it really was, in plain words.
export const whoWords = (by: string): string => WHO_WORDS[by] ?? (by.startsWith('helper:') ? `the helper ${by.slice(7)}` : by)
const UNSURE_WORDS = 'Hold all cannot be read for sure (the log is damaged): nothing starts'

// The line a card shows for Hold all.
export function holdWords(gate: GateRecord): string {
  const h = gate.hold
  return h.on ? `Hold all is on since ${h.at}: set by ${whoWords(h.by)}${h.why ? ` (${h.why})` : ''}` : 'Hold all is off'
}
// The line a card shows for a stopped column; null when it is not stopped.
export function stopWords(gate: GateRecord, column: string): string | null {
  if (!Object.hasOwn(gate.stops, column)) return null
  const s = gate.stops[column]
  return `Stopped by ${whoWords(s.by)}${s.why ? `: ${s.why}` : ''}`
}

// The owner's own words an orchestrator's pass was given on: the quote, and when he wrote it.
export interface OwnerWords {
  quote: string
  at: string
}
// The line a card shows for a column the owner's Submit lets go on under Hold all.
export const passWords = (column: string, words?: OwnerWords): string =>
  words
    ? `The orchestrator’s Submit, on the owner’s own words (“${words.quote.slice(0, 120)}”), lets column ${column.slice(column.lastIndexOf(':') + 1)} go on under Hold all: only this block moves, and Hold all stays on`
    : `The owner’s Submit lets column ${column.slice(column.lastIndexOf(':') + 1)} go on under Hold all: only this block moves, and Hold all stays on`
const hasPass = (gate: GateRecord, column: string): boolean => gate.passes !== undefined && Object.hasOwn(gate.passes, column)
// The gate without any pass, or without this column's.
function withoutPass(gate: GateRecord, column?: string): GateRecord {
  if (gate.passes === undefined) return gate
  const { passes, ...rest } = gate
  if (column === undefined) return rest
  const { [column]: _gone, ...left } = passes
  return Object.keys(left).length ? { ...rest, passes: left } : rest
}
const no = (code: GateCode, words: string): GateAnswer => ({ ok: false, code, words: words.replace(/\s+/g, ' ').slice(0, 380) })
// In the log a rule's act is the machine's line; the record and the words still say it was a rule.
const logWho = (by: string): string => (by === 'rule' ? 'machine' : by)

export function openGate(ledger: Ledger): Gate {
  const read = (): GateRecord => ledger.gate()
  const known = (): GateRecord | null => (ledger.report.damaged ? null : read())
  // One change at a time, so two calls at the same moment are one change and one line in the log.
  let queue: Promise<unknown> = Promise.resolve()
  const inTurn = (change: () => Promise<GateAnswer>): Promise<GateAnswer> => {
    const run = queue.then(change)
    queue = run.catch(() => {})
    return run
  }
  // Writes the gate as it is from now on, with its event; a record the strict reader refuses is a bad call.
  const write = async (next: GateRecord, line: { at: string; by: string; why: string; type: 'hold.on' | 'hold.off' | 'stop.on' | 'stop.off' | 'pass.on' | 'pass.off'; column?: string; words: string; owner_words?: OwnerWords }): Promise<GateAnswer> => {
    const bad = gateProblem(next)
    if (bad) return no('bad-call', `Nothing was changed: ${bad}`)
    try {
      await ledger.append({ at: line.at, who: logWho(line.by), type: line.type, words: line.words, data: { by: line.by, why: line.why, ...(line.owner_words ? { owner_words: line.owner_words } : {}) }, ...(line.column === undefined ? {} : { column: line.column }) }, { gate: next })
    } catch (error) {
      return no('ledger', `Nothing was changed: ${(error as Error).message}`)
    }
    return { ok: true, already: false, gate: read(), words: line.words }
  }
  // What every change needs before anything else: someone named, a reason in one line, a time, and a readable log.
  const callProblem = (by: unknown, why: unknown, at: unknown): GateAnswer | null => {
    if (typeof by !== 'string' || by === '') return no('bad-call', 'Nothing was changed: the call does not say who it is from (nobody is the default)')
    if (typeof why !== 'string') return no('bad-call', 'Nothing was changed: the call does not say why')
    if (typeof at !== 'string' || at === '') return no('bad-call', 'Nothing was changed: the call does not say when')
    if (ledger.report.damaged) return no('ledger', `Nothing was changed: ${ledger.report.damaged.words}`)
    return null
  }

  return {
    read,
    known,
    closed(column) {
      const gate = known()
      if (gate === null) return { kind: 'hold', by: 'machine', why: 'the log is damaged', at: '', words: UNSURE_WORDS }
      // A column the owner's Submit lets go on is open under Hold all (its stop still closes it); nothing else is.
      if (gate.hold.on && !(column !== '' && hasPass(gate, column))) return { kind: 'hold', by: gate.hold.by, why: gate.hold.why, at: gate.hold.at, words: holdWords(gate) }
      const words = stopWords(gate, column)
      return words === null ? null : { kind: 'stop', ...gate.stops[column], words }
    },
    hold: (on, by, why, at) =>
      inTurn(async () => {
        if (typeof on !== 'boolean') return no('bad-call', 'Nothing was changed: the call does not say whether Hold all goes on or off')
        const bad = callProblem(by, why, at)
        if (bad) return bad
        const gate = read()
        // Who, why and when must be ones the record can hold, whatever the gate says now.
        const probe = gateProblem({ ...gate, hold: { on: true, by, why, at } })
        if (probe) return no('bad-call', `Nothing was changed: ${probe}`)
        if (on) {
          if (gate.hold.on) return { ok: true, already: true, gate, words: holdWords(gate) }
          // Hold all set again wins over every pass a Submit gave.
          const next: GateRecord = { ...withoutPass(gate), hold: { on: true, by, why, at } }
          return write(next, { at, by, why, type: 'hold.on', words: holdWords(next) })
        }
        // A lift: the owner's, or the orchestrator's with the owner's own words.
        if (by === 'orchestrator' ? why.trim().length < 3 : by !== 'owner') {
          return no('not-the-owner', by === 'orchestrator' ? 'Hold all stays on: the orchestrator lifts it only with the owner’s own words, and none came with this call' : `Hold all stays on: only the owner lifts it, and this call is from ${whoWords(by)}`)
        }
        if (!gate.hold.on) return { ok: true, already: true, gate, words: holdWords(gate) }
        const next: GateRecord = { ...withoutPass(gate), hold: { on: false, by, why, at } }
        const words = by === 'owner' ? `Hold all is lifted by the owner${why ? ` (${why})` : ''}` : `Hold all is lifted by the orchestrator, on the owner’s words: ${why}`
        return write(next, { at, by, why, type: 'hold.off', words })
      }),
    stop: (column, by, why, at) =>
      inTurn(async () => {
        if (typeof column !== 'string' || !COLUMN_ID_RE.test(column)) return no('bad-call', 'Nothing was changed: the call does not name a column')
        const bad = callProblem(by, why, at)
        if (bad) return bad
        const gate = read()
        // A stop wins over the column's pass.
        const next: GateRecord = { ...withoutPass(gate, column), stops: { ...gate.stops, [column]: { by, why, at } } }
        const probe = gateProblem(next)
        if (probe) return no('bad-call', `Nothing was changed: ${probe}`)
        const now = stopWords(gate, column)
        // Already stopped: whoever stopped it first is who stopped it.
        if (now !== null) return { ok: true, already: true, gate, words: now }
        return write(next, { at, by, why, type: 'stop.on', column, words: `Stopped by ${whoWords(by)}${why ? `: ${why}` : ''}` })
      }),
    unstop: (column, by, why, at, words) =>
      inTurn(async () => {
        if (typeof column !== 'string' || !COLUMN_ID_RE.test(column)) return no('bad-call', 'Nothing was changed: the call does not name a column')
        const bad = callProblem(by, why, at)
        if (bad) return bad
        const gate = read()
        const probe = gateProblem({ ...gate, stops: { ...gate.stops, [column]: { by, why, at } } })
        if (probe) return no('bad-call', `Nothing was changed: ${probe}`)
        const vouched = by === 'orchestrator' && words !== undefined && typeof words?.quote === 'string' && words.quote.trim() !== '' && typeof words.at === 'string'
        if (by !== 'owner' && !vouched) return no('not-the-owner', `This column stays stopped: only the owner’s own Go on it lifts its stop, and this call is from ${whoWords(by)}`)
        if (!Object.hasOwn(gate.stops, column)) return { ok: true, already: true, gate, words: 'This column is not stopped' }
        const s = gate.stops[column]
        // His own stop, set after the words the orchestrator brings: his newer word wins.
        if (vouched && s.by === 'owner' && Date.parse(s.at) > Date.parse((words as OwnerWords).at)) return no('not-the-owner', `This column stays stopped: the owner stopped it himself at ${s.at}, after the words the orchestrator brings`)
        const { [column]: _lifted, ...stops } = gate.stops
        const own = vouched ? { quote: (words as OwnerWords).quote.replace(/\s+/g, ' ').trim().slice(0, 400), at: (words as OwnerWords).at } : undefined
        return write({ ...gate, stops }, { at, by, why, type: 'stop.off', column, words: own ? `This column’s stop is lifted by the orchestrator, on the owner’s own words (“${own.quote.slice(0, 120)}”)` : `This column’s stop is lifted by the owner${why ? ` (${why})` : ''}`, ...(own ? { owner_words: own } : {}) })
      }),
    pass: (column, by, why, at, words) =>
      inTurn(async () => {
        if (typeof column !== 'string' || !COLUMN_ID_RE.test(column)) return no('bad-call', 'Nothing was changed: the call does not name a column')
        const bad = callProblem(by, why, at)
        if (bad) return bad
        const vouched = by === 'orchestrator' && words !== undefined && typeof words?.quote === 'string' && words.quote.trim() !== '' && typeof words.at === 'string'
        if (by !== 'owner' && !vouched) return no('not-the-owner', `Hold all stays on for this column: only the owner’s own Submit (or the orchestrator’s, with his own words) lets one block go on, and this call is from ${whoWords(by)}`)
        const gate = read()
        const own = vouched ? { quote: (words as OwnerWords).quote.replace(/\s+/g, ' ').trim().slice(0, 400), at: (words as OwnerWords).at } : undefined
        // Nothing is held: there is nothing to pass.
        if (!gate.hold.on || hasPass(gate, column)) return { ok: true, already: true, gate, words: gate.hold.on ? passWords(column, gate.passes?.[column]?.owner_words) : holdWords(gate) }
        const next: GateRecord = { ...gate, passes: { ...(gate.passes ?? {}), [column]: { by, why, at, ...(own ? { owner_words: own } : {}) } } }
        return write(next, { at, by, why, type: 'pass.on', column, words: passWords(column, own), ...(own ? { owner_words: own } : {}) })
      }),
    unpass: (column, by, why, at) =>
      inTurn(async () => {
        if (typeof column !== 'string' || !COLUMN_ID_RE.test(column)) return no('bad-call', 'Nothing was changed: the call does not name a column')
        const bad = callProblem(by, why, at)
        if (bad) return bad
        const gate = read()
        if (!hasPass(gate, column)) return { ok: true, already: true, gate, words: holdWords(gate) }
        const n = column.slice(column.lastIndexOf(':') + 1)
        return write(withoutPass(gate, column), { at, by, why, type: 'pass.off', column, words: `Column ${n}’s Submit is finished: Hold all ${gate.hold.on ? 'holds it again, as it holds every other block' : 'is off'}` })
      }),
    passed: (column) => {
      const gate = known()
      return gate !== null && hasPass(gate, column)
    }
  }
}
