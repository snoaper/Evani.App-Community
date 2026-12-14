// Evani.commons: repair (the clean rebuild's step A-11; the plan's DESIGN 8.1 and 8.2, owner rule 7).
//
// "Self-repair within limits: 5 tries with longer waits; 10 idle minutes resumes; then one clear reason, once."
//
// The limits themselves are the state machine's (src/shared/commonsMachine.ts): the one count of tries per step
// (30 s, 2 min, 5 min, 15 min, then blocked), the waits that never count, the idle rule and its 5 resumes a round,
// and the one block with its one notice. What was missing before the rebuild was ONE thing that tells the machine
// that time has passed: the tab had a timer per feature (a supervisor, a healer, a watchdog, a finisher…), each
// with its own idea of what was stuck, and they restarted each other's work (the fault list's RC-2). So:
//
// - One clock for the whole project: a single timer, armed for the earliest moment anything is due. Never one per
//   column, never one per feature.
// - Repair starts nothing. It cannot: it is not given the starter, the hand-in or sync. It posts three events to the
//   runner and nothing else: `retry` (a failed try's wait is over), `resume` (a wait is over, or nothing has moved
//   for ten minutes) and `lift` (Hold all was lifted and it is this column's turn). Each passes the same gate as
//   everything else, and the machine decides what, if anything, happens.
// - What is due is read from the ledger's column records every time, never from memory, so a restart loses nothing.
// - Under Hold all or a column's stop nothing is posted: held time is neither a try nor idle time.
// - After Hold all is lifted the columns carry on one a minute, in the order of their numbers.
// - The single notice: a blocked column's one sentence goes to the orchestrator once. The proof that it went is the
//   log's `notice.sent` line (the runner writes it); a notice that could not be delivered is offered again on a
//   later pass until it is, and never twice.
//
// No Electron here and no real clock of its own in tests: the timer comes in (tests/commonsFlow/fakes/clock.mjs).

import { HOLD_UNTIL, IDLE_MS } from '../../shared/commonsMachine.ts'
import type { ColumnRecord } from '../../shared/commonsRecords.ts'
import type { Gate } from './gate.ts'
import type { Ledger } from './ledger.ts'
import type { NotifyEffect, ScheduleEffect } from './runner.ts'
import { STUCK_START_MS } from './runner.ts'

export interface RepairTimer {
  set(fn: () => void, ms: number): unknown
  clear(handle: unknown): void
}
// The only events repair ever posts.
export type RepairEvent = { type: 'retry'; by: 'repair' } | { type: 'resume' } | { type: 'lift' }
export interface RepairNotice {
  column: string
  block: string
  code: string
  words: string
  // When the block came, for one told late (a restart, a usage pause): ISO time. Left out: it is new.
  since?: string
}
export interface RepairOptions {
  project: string
  ledger: Pick<Ledger, 'columns' | 'column' | 'notice'>
  gate: Pick<Gate, 'closed'>
  now: () => number
  // The runner's `post`.
  post(column: string, event: RepairEvent): Promise<unknown>
  // Tells the orchestrator. True: it was told.
  tell(notice: RepairNotice): Promise<boolean>
  // Offers a notice that could not be delivered again (the runner's `apply`: it sends only what is still owed).
  again?(effect: NotifyEffect): Promise<void> | void
  // Reads a column's seats that the record has at work against the host before the idle rule looks at them (a helper
  // that never started or was closed lets its seat go). Left out: the record is taken as it is.
  settle?(column: string): Promise<void>
  // The runner's look at a seat still "starting" STUCK_START_MS after its step began (runner.ts unstick): its start asked
  // once more, or failed as a try with its reason. True: it acted, and the column needs nothing more on this pass. Left
  // out: such a seat waits for the idle rule's ten minutes, as before.
  unstick?(column: string): Promise<boolean>
  timer?: RepairTimer
}
export interface Repair {
  // The runner's two requests to repair: a failed try waits for its time, and a blocked column's one notice.
  schedule(effect: ScheduleEffect): void
  notify(effect: NotifyEffect): Promise<boolean>
  // One pass now: everything that is due is posted. Also what the timer runs.
  tick(): Promise<void>
  // Hold all was lifted: look again now.
  wake(): void
  // A column changed (the runner's onChange): the one timer is set again for what is due now.
  changed(): void
  start(): void
  stop(): void
  // When the one timer is set for, or null when nothing is armed.
  due(): number | null
  // Resolves when no pass is running.
  settled(): Promise<void>
}

// No two passes closer than this (a column that is due but may not move yet is looked at again, not hammered).
export const REPAIR_MIN_GAP_MS = 30_000
// With nothing due, the clock still looks once in a while (a clock that jumped, a record changed by a migration).
export const REPAIR_MAX_SLEEP_MS = 300_000
// After Hold all is lifted, one column a minute carries on.
export const LIFT_GAP_MS = 60_000
// A notice told this long after its block says when the block came, so it never reads as a new one (25 Nov 2026: the
// blocks of the day before were told again after a restart and taken for new refusals).
export const LATE_NOTICE_MS = 10 * 60_000
const ACTIVE = new Set(['check_online', 'build', 'review', 'fold', 'pack', 'send'])
const numberOf = (column: string): number => Number(column.slice(column.lastIndexOf(':') + 1))
const realTimer: RepairTimer = { set: (fn, ms) => setTimeout(fn, ms), clear: (h) => clearTimeout(h as ReturnType<typeof setTimeout>) }

// The seat of the column's build or review while nobody is at work on the step, or null: "starting" (its start asked, no
// helper at work yet), and since 3 Dec 2026 also idle, ended or none (Evani.Dev columns 214-230: the seat was marked idle
// while its start was still with the helper host, and nothing ever looked at it again; the Retry said "under way").
export function startingSeat(c: ColumnRecord): 'author' | 'reviewer' | null {
  const role = c.step === 'build' ? 'author' : c.step === 'review' ? 'reviewer' : null
  if (role === null || c.wait !== null || c.tries.retry_at !== null || c.seats[role].state === 'working') return null
  // Its proof is in already: the column moves on by itself.
  if (c.progress !== null && (role === 'author' ? c.progress.built : c.progress.reviewed)) return null
  return role
}

// When a column next needs the clock, or null when it needs nothing. Pure: the record and the time say it all.
// "lift": it still waits for Hold all's lift, which is given one column a minute. `stuck`: a seat still "starting" is
// looked at STUCK_START_MS after its step began (repair's unstick is wired), well before the idle rule's ten minutes.
export function dueOf(c: ColumnRecord, stuck = false): { at: number; what: 'retry' | 'resume' | 'lift' } | null {
  if (!ACTIVE.has(c.step) || c.stop !== null) return null
  if (c.blocked !== null) return null
  if (c.wait !== null) return c.wait.until === HOLD_UNTIL ? { at: 0, what: 'lift' } : { at: Date.parse(c.wait.until), what: 'resume' }
  if (c.tries.retry_at !== null) return { at: Date.parse(c.tries.retry_at), what: 'retry' }
  if (stuck && startingSeat(c) !== null) return { at: Date.parse(c.touched) + STUCK_START_MS, what: 'resume' }
  return { at: Date.parse(c.touched) + IDLE_MS, what: 'resume' }
}

export function openRepair(options: RepairOptions): Repair {
  const { project, ledger, gate, now, post } = options
  const timer = options.timer ?? realTimer
  let on = false
  let armed: { handle: unknown; at: number } | null = null
  let lastPass = -Infinity
  let nextLift = -Infinity
  let running: Promise<void> = Promise.resolve()
  // Notices that could not be delivered, to be offered again.
  const owed = new Map<string, NotifyEffect>()
  const telling = new Map<string, Promise<boolean>>()

  const columns = (): ColumnRecord[] => Object.values(ledger.columns(project)).sort((a, b) => numberOf(a.column) - numberOf(b.column))
  const stuck = options.unstick !== undefined

  // The one timer: set for the earliest thing due, never sooner than the gap after the last pass.
  function arm(): void {
    if (!on) return
    const t = now()
    let at = t + REPAIR_MAX_SLEEP_MS
    for (const c of columns()) {
      if (gate.closed(c.column) !== null) continue
      const d = dueOf(c, stuck)
      if (d !== null) at = Math.min(at, d.what === 'lift' ? nextLift : d.at)
    }
    if (owed.size > 0) at = Math.min(at, t + LIFT_GAP_MS)
    at = Math.max(at, lastPass + REPAIR_MIN_GAP_MS, t)
    if (armed !== null) {
      if (armed.at === at) return
      timer.clear(armed.handle)
    }
    const handle = timer.set(() => {
      armed = null
      void tick()
    }, at - t)
    armed = { handle, at }
  }

  async function pass(): Promise<void> {
    lastPass = now()
    for (const c of columns()) {
      // Held or stopped: nothing is posted. Held time is neither a try nor idle time.
      if (gate.closed(c.column) !== null) continue
      const d = dueOf(c, stuck)
      if (d === null) continue
      const t = now()
      try {
        if (d.what === 'lift') {
          if (t < nextLift) continue
          nextLift = t + LIFT_GAP_MS
          await post(c.column, { type: 'lift' })
        } else if (t >= d.at) {
          // A seat still "starting" (27 Nov 2026, columns 143 and 144 after the update): the runner asks its start once
          // more, or fails it as a try with its reason. Until then the idle rule's own ten minutes are not over.
          if (stuck && d.what === 'resume' && startingSeat(c) !== null) {
            if (await (options.unstick as NonNullable<RepairOptions['unstick']>)(c.column)) continue
            if (t < Date.parse(c.touched) + IDLE_MS) continue
          }
          // The idle rule leaves a column alone while a seat is at work: a seat whose helper is gone (never started,
          // closed, archived) would hold it for good (25 Nov 2026, column 96), so the host is asked first.
          if (d.what === 'resume' && options.settle !== undefined && c.wait === null && (c.seats.author.state === 'working' || c.seats.reviewer.state === 'working' || c.seats.author.state === 'starting' || c.seats.reviewer.state === 'starting')) await options.settle(c.column)
          await post(c.column, d.what === 'retry' ? { type: 'retry', by: 'repair' } : { type: 'resume' })
        }
      } catch {
        // The runner answers refusals itself; an exception here must not stop the clock for the other columns.
      }
    }
    // A blocked column whose notice was kept back by Hold all gets its lift too (the machine sends it then, once).
    for (const c of columns()) {
      if (c.blocked === null || c.blocked.notified || c.stop !== null || gate.closed(c.column) !== null) continue
      try {
        await post(c.column, { type: 'lift' })
      } catch {
        // As above.
      }
    }
    for (const [column, effect] of [...owed]) {
      const c = ledger.column(column)
      if (c === null || c.blocked === null || c.blocked.code !== effect.code) owed.delete(column)
      else if (gate.closed(column) === null) await options.again?.(effect)
    }
  }

  function tick(): Promise<void> {
    const run = running.then(pass).catch(() => {})
    running = run.then(() => arm())
    return running
  }

  // Was this column's block told already? The log says: a `notice.sent` after its newest `blocked`, anywhere in it.
  function told(column: string): boolean {
    return ledger.notice(column)?.sent === true
  }

  function notify(effect: NotifyEffect): Promise<boolean> {
    const key = `${effect.column}#${effect.code}`
    const going = telling.get(key)
    if (going) return going
    const c = ledger.column(effect.column)
    // Only the column's own block, only while it stands, and only once.
    if (c === null || c.blocked === null || c.blocked.code !== effect.code || told(effect.column)) return Promise.resolve(false)
    const run = (async (): Promise<boolean> => {
      let ok = false
      try {
        const at = ledger.notice(effect.column)?.blocked_at ?? null
        const late = at !== null && Number.isFinite(Date.parse(at)) && now() - Date.parse(at) >= LATE_NOTICE_MS
        ok = (await options.tell({ column: effect.column, block: c.block, code: c.blocked?.code ?? effect.code, words: c.blocked?.words ?? effect.words, ...(late ? { since: at } : {}) })) === true
      } catch {
        ok = false
      }
      if (ok) owed.delete(effect.column)
      else owed.set(effect.column, effect)
      return ok
    })().finally(() => {
      telling.delete(key)
      arm()
    })
    telling.set(key, run)
    return run
  }

  return {
    // The time is in the column's record (`tries.retry_at`), so there is nothing to remember: the clock looks again.
    schedule: () => arm(),
    notify,
    tick,
    wake: () => void tick(),
    changed: () => arm(),
    start() {
      on = true
      arm()
    },
    stop() {
      on = false
      if (armed !== null) timer.clear(armed.handle)
      armed = null
    },
    due: () => (armed === null ? null : armed.at),
    settled: () => running
  }
}
