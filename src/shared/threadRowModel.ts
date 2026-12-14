// What a Threads row shows, left to right, by its state (ThreadsPanel.tsx, PromptGroupRow.tsx):
//
//   running    Open thread · account · model + effort · tool calls · "est 2% · used 0.9%" ·
//              live elapsed time · Pause · Stop · Archive
//   completed  account · tool calls · "used 0.9%" · total time · Mark verified · Comment · Resolved
//   group      (a request holding several jobs) the same details, as totals of its jobs
//
// Plain logic, no React or Electron (tests/threadRowModel.test.mjs). The account is the one the
// job really ran on (AgentRun.account, set at its start and on every move), never the pool's name.
// The estimate before a job has used anything is a guess from its size on its card (SentMessageView.size,
// default M) and its worker's model and effort, using the rough figures of workerEstimate.ts.

import type { AgentRun, ChatEffort, StepSize } from './types'
import { estimateRun } from './workerEstimate'
import { workerByName, type WorkerModel } from './workers'

export type RowKind = 'running' | 'completed'
export type RowItem = 'open' | 'account' | 'model' | 'steps' | 'usage' | 'elapsed' | 'pause' | 'stop' | 'archive' | 'total' | 'verify' | 'comment' | 'resolved'

export const ROW_ITEMS: Record<RowKind, readonly RowItem[]> = {
  running: ['open', 'account', 'model', 'steps', 'usage', 'elapsed', 'pause', 'stop', 'archive'],
  completed: ['account', 'steps', 'usage', 'total', 'verify', 'comment', 'resolved']
}

// The buttons' words (the same style as the existing Stop and Archive).
export const ROW_BUTTON: Partial<Record<RowItem, string>> = {
  open: 'Open thread',
  pause: 'Pause',
  stop: 'Stop',
  archive: 'Archive',
  verify: 'Mark verified',
  comment: 'Comment',
  resolved: 'Resolved'
}

// The "8m 7s" format the rows use for time.
export function durationText(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000))
  if (s < 60) return `${s}s`
  if (s < 3600) return `${Math.floor(s / 60)}m ${s % 60}s`
  return `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`
}

// A share of the session limit, short: "2%", "0.9%", "<0.1%", "14%".
export function shortPercent(p: number): string {
  if (!Number.isFinite(p) || p <= 0) return '0%'
  if (p < 0.1) return '<0.1%'
  if (p < 10) return `${Number(p.toFixed(1))}%`
  return `${Math.round(p)}%`
}

// The usage chip: "est 2% · used 0.9%" while it runs, "used 0.9%" once done.
// `used` unknown (not measured yet, or a job off the Claude plan): "used –".
export function usageChipText(u: { estimate?: number; used?: number }, kind: RowKind): string {
  const used = `used ${u.used === undefined ? '–' : shortPercent(u.used)}`
  if (kind === 'completed') return used
  const est = `est ${u.estimate === undefined ? '–' : shortPercent(u.estimate)}`
  return `${est} · ${used}`
}

// "size M" in a brief, for older requests whose card size wasn't recorded.
export function sizeFromBrief(text: string | undefined): StepSize | undefined {
  const m = String(text ?? '').match(/\bsize\s+(XL|S|M|L)\b/i)
  return m ? (m[1].toUpperCase() as StepSize) : undefined
}

const ROUGH_REF = { calibrating: true, byEffort: {}, bySize: {} }
const EFFORTS: readonly ChatEffort[] = ['low', 'medium', 'high', 'xhigh', 'max']

// The model family a run uses (its preset's, or read from its model id).
function modelOf(run: Pick<AgentRun, 'worker' | 'model'>): WorkerModel {
  const preset = workerByName(run.worker)
  if (!run.model && preset) return preset.model
  const id = String(run.model ?? '').toLowerCase()
  return id.includes('haiku') ? 'haiku' : id.includes('sonnet') ? 'sonnet' : preset?.model ?? 'opus'
}

// The guess before it has used anything: its card's size (M when unknown), its worker's model and effort.
export function runEstimate(run: Pick<AgentRun, 'worker' | 'model' | 'effort'>, size?: StepSize): number | undefined {
  const preset = workerByName(run.worker)
  const effort = run.effort && EFFORTS.includes(run.effort) ? run.effort : preset?.effort ?? 'medium'
  return estimateRun(ROUGH_REF, effort, size ?? 'M', modelOf(run)).estimate
}

export interface AccountRef {
  id: string
  label?: string
  isDefault?: boolean
}

// The name of the account a job really ran on: its own recorded account (unset on old records:
// the first account), by its label in full ("#3 Claude"). A model of the user's own or Evani Cloud:
// that provider's name. Never the automatic pool's "Claude".
export function runAccountName(run: Pick<AgentRun, 'account'>, accounts: readonly AccountRef[], provider?: string): string {
  if (provider) return provider
  const a = run.account ? accounts.find((x) => x.id === run.account) : accounts.find((x) => x.isDefault) ?? accounts.find((x) => x.id === 'default')
  if (a?.label) return a.label
  if (!run.account || run.account === 'default' || a?.isDefault) return 'Account 1'
  return 'Removed account'
}

// One job's facts, as its row shows them.
export interface RowFacts {
  account: string
  model?: string // "Opus 5.5 · high"
  steps: number
  used?: number // % of the session limit (undefined: not measured)
  estimate?: number
  startedAt: number
  endedAt?: number // unset while it runs
}

export interface RowTotals {
  account: string // one name, or "name +N" (accountTitle lists them all)
  accountTitle: string
  model: string
  steps: number
  used?: number
  estimate?: number
  startedAt: number
  endedAt?: number // unset while any job runs
  running: boolean
}

const sumOf = (xs: (number | undefined)[]): number | undefined => (xs.some((x) => x !== undefined) ? xs.reduce<number>((s, x) => s + (x ?? 0), 0) : undefined)
const distinct = (xs: (string | undefined)[]): string[] => [...new Set(xs.filter((x): x is string => !!x))]

// A group's row: the totals of its jobs. Time runs from the first job's start to the last one's end.
export function groupTotals(rows: readonly RowFacts[]): RowTotals {
  const accounts = distinct(rows.map((r) => r.account))
  const models = distinct(rows.map((r) => r.model))
  const running = rows.some((r) => r.endedAt === undefined)
  const starts = rows.map((r) => r.startedAt)
  const used = sumOf(rows.map((r) => r.used))
  const estimate = sumOf(rows.map((r) => r.estimate))
  return {
    account: accounts.length > 1 ? `${accounts[0]} +${accounts.length - 1}` : accounts[0] ?? '',
    accountTitle: accounts.length ? `Ran on ${accounts.join(', ')}` : '',
    model: models.length > 1 ? `${models.length} models` : models[0] ?? '',
    steps: rows.reduce((s, r) => s + (r.steps || 0), 0),
    ...(used !== undefined ? { used } : {}),
    ...(estimate !== undefined ? { estimate } : {}),
    startedAt: starts.length ? Math.min(...starts) : 0,
    ...(running || !rows.length ? {} : { endedAt: Math.max(...rows.map((r) => r.endedAt!)) }),
    running
  }
}

// The text Comment puts in the orchestrator's message box: the thread, referenced by name and id.
export function commentDraft(run: Pick<AgentRun, 'id' | 'task'>): string {
  return `About the thread “${run.task.replace(/\s+/g, ' ').trim()}” (${run.id}): `
}
