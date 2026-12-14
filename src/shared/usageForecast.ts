// Predicted plan usage once the current work finishes: the faint blue part of
// the sidebar's usage bars (UsageMeter.tsx).
//
// Plain sums over figures Evani.App already has; no new estimating maths:
//   Working agents   expected total minus what they've used so far. The
//                    expected total is the median of past runs of that effort
//                    (and the size it has reached so far, if that median is
//                    bigger: nextsteps.ts reference figures; a Sonnet or Haiku
//                    worker's own figures, else Opus's scaled by its price, see
//                    workerEstimate.ts). An agent already past it is expected
//                    to use at least a quarter more.
//   Orchestrators    mid-turn: a small allowance (one orchestrator turn).
//   Queued work      queued messages and prompt engineer cards waiting for
//                    Confirm: their estimate if known, else the turn allowance.
//   Schedules        due before the bar resets: their average recorded run.
// Everything is in % of the 5-hour session limit; the week bar converts with
// the account's calibration (week % per $ / session % per $). Each account's
// bars only count work on that account.
//
// Runs in Node tests (tests/usageForecast.test.mjs): its one runtime import
// (workerEstimate.ts) only imports other import-free shared files.

import type { ChatEffort, StepSize, UsageReference } from './types'
import type { WorkerModel } from './workers'
import { expectedRunTotal } from './workerEstimate'

export type ForecastKind = 'agent' | 'orchestrator' | 'queued' | 'card' | 'schedule'

export interface ForecastAgent {
  account: string
  label: string
  effort?: ChatEffort
  model?: WorkerModel // its worker's model (unset: Opus)
  size?: StepSize // the size it has reached so far (from its tool calls)
  used?: number // % of the session limit used so far
}

export interface ForecastPending {
  account: string
  label: string
  estimate?: number // % of the session limit, when known
}

export interface ForecastSchedule {
  account: string
  label: string
  dueAt: number
  average?: number // % of the session limit its past runs used on average
}

export interface ForecastAccount {
  account: string
  session?: { percent: number; resetsAt: number }
  week?: { percent: number; resetsAt: number }
  sessionPerDollar?: number // calibration; without it there's no prediction
  weekPerDollar?: number
}

export interface ForecastInput {
  now: number
  reference: UsageReference
  turnAllowance: number // % of the session limit for one orchestrator turn
  accounts: ForecastAccount[]
  agents: ForecastAgent[]
  orchestrators: ForecastPending[] // mid-turn
  queued: ForecastPending[]
  cards: ForecastPending[]
  schedules: ForecastSchedule[]
}

export interface ForecastPart {
  kind: ForecastKind
  label: string
  percent: number // of this bar's limit
  dueAt?: number // schedules: when it's due
}

export interface ForecastBar {
  now: number
  predicted: number // may be over 100
  hitsLimit: boolean
  resetsAt: number
  parts: ForecastPart[]
}

export interface AccountForecast {
  account: string
  session?: ForecastBar
  week?: ForecastBar
}

const round2 = (n: number) => Math.round(n * 100) / 100

// Expected total for a working agent, in % of the session limit (undefined: nothing to go on).
export function expectedAgentTotal(ref: UsageReference, effort?: ChatEffort, size?: StepSize, model?: WorkerModel): number | undefined {
  return expectedRunTotal(ref, effort, size, model)
}

// What a working agent is still expected to use.
export function agentRemaining(ref: UsageReference, a: ForecastAgent): number {
  const used = a.used ?? 0
  const expected = expectedAgentTotal(ref, a.effort, a.size, a.model)
  const total = Math.max(expected ?? 0, used * 1.25)
  return Math.max(0, total - used)
}

function sessionParts(input: ForecastInput, account: string, resetsAt: number): ForecastPart[] {
  const parts: ForecastPart[] = []
  const mine = <T extends { account: string }>(list: T[]) => list.filter((x) => x.account === account)
  for (const a of mine(input.agents)) parts.push({ kind: 'agent', label: a.label, percent: agentRemaining(input.reference, a) })
  for (const o of mine(input.orchestrators)) parts.push({ kind: 'orchestrator', label: o.label, percent: input.turnAllowance })
  for (const q of mine(input.queued)) parts.push({ kind: 'queued', label: q.label, percent: q.estimate ?? input.turnAllowance })
  for (const c of mine(input.cards)) parts.push({ kind: 'card', label: c.label, percent: c.estimate ?? input.turnAllowance })
  for (const s of mine(input.schedules)) {
    if (s.dueAt < input.now || s.dueAt >= resetsAt) continue
    parts.push({ kind: 'schedule', label: s.label, percent: s.average ?? input.turnAllowance, dueAt: s.dueAt })
  }
  return parts.filter((p) => p.percent > 0 && Number.isFinite(p.percent))
}

function bar(current: { percent: number; resetsAt: number }, parts: ForecastPart[], scale: number): ForecastBar | undefined {
  const scaled = parts.map((p) => ({ ...p, percent: round2(p.percent * scale) })).filter((p) => p.percent > 0)
  if (!scaled.length) return undefined
  const extra = scaled.reduce((s, p) => s + p.percent, 0)
  const predicted = round2(current.percent + extra)
  return { now: current.percent, predicted, hitsLimit: predicted >= 100, resetsAt: current.resetsAt, parts: scaled }
}

// Each account's predicted session and week. A bar is left out (looks as
// today) when there's nothing to add or the account is still calibrating.
export function forecastUsage(input: ForecastInput): AccountForecast[] {
  return input.accounts.map((acc) => {
    const out: AccountForecast = { account: acc.account }
    if (!acc.sessionPerDollar || !(acc.sessionPerDollar > 0)) return out
    if (acc.session) out.session = bar(acc.session, sessionParts(input, acc.account, acc.session.resetsAt), 1)
    if (acc.week && acc.weekPerDollar && acc.weekPerDollar > 0) {
      out.week = bar(acc.week, sessionParts(input, acc.account, acc.week.resetsAt), acc.weekPerDollar / acc.sessionPerDollar)
    }
    return out
  })
}

// "When the 3 running tasks and 1 queued task finish, expect about 86%."
export function forecastSentence(b: ForecastBar): string {
  const count = (kinds: ForecastKind[]) => b.parts.filter((p) => kinds.includes(p.kind)).length
  const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`
  // Orchestrators are usually busy because of their agents: only counted on their own.
  const running = count(['agent']) || count(['orchestrator'])
  const queued = count(['queued', 'card'])
  const scheduled = count(['schedule'])
  const items = [running && plural(running, 'running task'), queued && plural(queued, 'queued task'), scheduled && plural(scheduled, 'scheduled run')].filter(
    (x): x is string => !!x
  )
  const what = items.length > 1 ? `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}` : items[0]
  return `Now ${Math.round(b.now)}%. When the ${what} finish, expect about ${Math.round(b.predicted)}%. (Estimate based on similar past work.)`
}
