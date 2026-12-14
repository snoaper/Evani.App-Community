// The completion report: when every job of a request is delivered (its final report or a passing
// check recorded, by the worker or by the confirmation pass, deliveryConfirmCore.ts), exactly one
// plain report goes in the orchestrator chat, listing each job and its outcome, with a short copy
// on each finished thread's row. Keyed by group (AgentRun.deliveryReport.key on every job of it),
// so app restarts and re-evaluations never post it twice.
// Pure: the groups and the clock in, the reports due out (threadRepair.ts wires it on activity
// changes; tests/deliveryConfirm.test.mjs).

import type { GroupDelivery } from '../shared/threadOverview'
import type { PromptSection } from '../shared/promptGroups'

export const REPORT_WINDOW_MS = 3 * 3600_000 // finished longer ago than this: never reported late (no flood on first run)
const DONE_SECTIONS: readonly PromptSection[] = ['review', 'verified', 'committed', 'resolved']

export interface DueReport {
  key: string // the group id
  heads: string[] // every job's latest worker: each gets the mark and the short copy
  text: string // the orchestrator chat notice ('' when every job's ready card already shows it)
  short: string // the copy on each thread's row
  wait?: true // a ready card is still expected: nothing is marked or posted yet
}

const clip = (s: unknown, n: number): string => {
  const t = String(s ?? '').replace(/\s+/g, ' ').trim()
  return t.length > n ? `${t.slice(0, n - 1).replace(/\s+\S*$/, '')}…` : t
}

const OUTCOME: Record<string, string> = {
  review: 'done, ready for you to check',
  verified: 'done and checked',
  committed: 'done and saved',
  resolved: 'done, nothing needed changing'
}

function outcomeOf(job: GroupDelivery['jobs'][number]): string {
  const how = job.head.deliveryConfirmed?.endedAt === job.head.endedAt && job.head.deliveryConfirmed
    ? job.head.deliveryConfirmed.by === 'orchestrator' ? ' (confirmed by the orchestrator)' : ' (confirmed by Evani.App)'
    : ''
  return `${OUTCOME[job.section] ?? 'done'}${how}`
}

// When the group's last job was delivered: its latest end or confirmation.
const completedAt = (g: GroupDelivery): number =>
  Math.max(0, ...g.jobs.map((j) => {
    const c = j.head.deliveryConfirmed
    return Math.max(j.head.endedAt ?? 0, c && c.endedAt === j.head.endedAt ? c.at : 0)
  }))

// A job whose ready card shows (its own result, in the orchestrator chat) isn't told again in the report:
// the result shows once. A job Ready for review whose card isn't up yet is waited for this long first.
export const CARD_WAIT_MS = 2 * 60_000

// `carded(runId)`: that job's ready card is (or was) shown. Without it, every job is listed, as before.
// A report with `text: ''` marks its jobs but posts nothing in the chat (each job's card already said it);
// `wait: true` means look again shortly: a card is still expected, so nothing is marked yet.
export function dueReports(groups: readonly GroupDelivery[], now: number, windowMs = REPORT_WINDOW_MS, carded?: (runId: string) => boolean): DueReport[] {
  const out: DueReport[] = []
  for (const g of groups) {
    if (!g.total || g.delivered !== g.total || g.indeterminate || g.coordinating) continue
    if (!DONE_SECTIONS.includes(g.section) || g.jobs.length !== g.total || g.jobs.some((j) => !j.delivered)) continue
    if (new Set(g.jobs.map(j => j.head.id)).size !== g.total) continue
    if (g.jobs.some((j) => j.head.deliveryReport?.key === g.id)) continue // already reported
    if (now - completedAt(g) > windowMs) continue
    const n = g.jobs.length
    const heads = g.jobs.map((j) => j.head.id)
    const short = n === 1 ? `Delivered: the work for “${clip(g.title, 60)}” is done.` : `Delivered: all ${n} jobs for “${clip(g.title, 60)}” are done.`
    const shown = carded ? g.jobs.filter((j) => carded(j.head.id)) : []
    if (carded && now - completedAt(g) < CARD_WAIT_MS && g.jobs.some((j) => j.section === 'review' && !carded(j.head.id))) {
      out.push({ key: g.id, heads, text: '', short, wait: true })
      continue
    }
    const rest = g.jobs.filter((j) => !shown.includes(j))
    if (!rest.length) {
      out.push({ key: g.id, heads, text: '', short })
      continue
    }
    const lines = rest.map((j) => `- ${clip(j.head.task, 90) || 'A job'}: ${outcomeOf(j)}.`)
    const where = g.section === 'review' ? 'It is now under Ready for review in Threads.' : 'Nothing in it is waiting for your review.'
    const text = shown.length
      ? `All ${n} jobs for “${g.title}” are done; ${shown.length === 1 ? 'one has its own card' : `${shown.length} have their own cards`}. ${where}\n${lines.join('\n')}`
      : `All ${n === 1 ? 'the work' : `${n} jobs`} for “${g.title}” ${n === 1 ? 'is' : 'are'} done. ${where}\n${lines.join('\n')}`
    out.push({ key: g.id, heads, text, short })
  }
  return out
}
