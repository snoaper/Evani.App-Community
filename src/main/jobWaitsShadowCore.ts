// Stage 5 S1's shadow comparison (docs/refactor/stage5-job-core.md 3.5, 10.1): for every helper with a recorded wait,
// what today's screens show (list_threads' own reading: the section, its label, the status chip) beside what S1 would
// show with jobs.waits on. Each difference is expected (today's answer for a wait is a stop, a try or a holding place:
// THREADS-003, THREADS-069, THREADS-070, DELIVERY-027) or unexpected (S1 shows a wait as something else, or a wait was
// recorded on work today counts as finished: a fault to fix before the switch goes on). Electron-free.
// What it writes holds job and task numbers, fixed labels and the wait's kind only: never a card's question or a
// task's words. Tests: tests/jobWaits.test.mjs.

import type { AgentRun } from '../shared/types'
import type { AskRequest } from '../shared/askUser'
import type { OldJudgement } from '../shared/threadOverview'
import { jobNo, taskNo, type Job } from '../shared/jobCore'
import { asOn, asToday, compareShown, heldWait, lastMove, recordedWait, type Shown, type WaitVerdict } from '../shared/jobWaits'
import { endKind, runStatus } from '../shared/runStatus'
import { stillGoing } from '../shared/workerEnd'
import { waitIndex } from '../shared/dependencyWait'
import { openCardFor } from '../shared/waitingOnYou'

export interface WaitShadowRow { job: string | null; task: string | null; kind: string; mode: string; today: { section: string; label: string; chip: string }; s1: { section: string; label: string; chip: string }; verdict: WaitVerdict; why?: string }
export interface WaitShadowReport { waits: number; on: number; agree: number; expected: number; unexpected: number; byWhy: Record<string, number>; rows: WaitShadowRow[] }

// The status chip's word for a run, as the Threads tab builds its evidence (ThreadsPanel.tsx statusJob).
export function chipOf(run: AgentRun, runs: readonly AgentRun[], asks: readonly AskRequest[], projectId: string, now: number): string {
  const working = !run.endedAt || stillGoing(run)
  const ended = endKind(run)
  const held = heldWait(run)
  const s = runStatus({
    now, startedAt: run.startedAt, ...(lastMove(run) ? { lastAt: lastMove(run) } : {}), ...(run.endedAt ? { endedAt: run.endedAt } : {}), ...(run.now ? { step: run.now } : {}),
    working, paused: working && !!run.paused, waitingOnYou: !!openCardFor(asks.filter((a) => a.state === 'pending') as AskRequest[], projectId, [run.id]), waitingOnOthers: waitIndex(runs)(run) !== null,
    archived: !!run.archived, ...(ended ? { ended } : {}), stalled: run.help?.why === 'stalled', ...(run.life ? { life: run.life } : {}), ...(run.healthy ? { healthy: run.healthy } : {}),
    ...(held ? { wait: held.for } : {})
  })
  return s.text
}

const shown = (j: OldJudgement | undefined, chip: string): Shown => ({ section: j?.own ?? 'review', label: j?.label ?? '', chip, line: j?.reason?.text ?? '' })

// `today` / `s1`: list_threads' reading of the runs as they are and with every recorded wait switched on.
export function compareWaits(jobs: readonly Job[], f: { projectId: string; now: number; runs: readonly AgentRun[]; asks: readonly AskRequest[] }, today: ReadonlyMap<string, OldJudgement>, s1: ReadonlyMap<string, OldJudgement>): WaitShadowReport {
  const out: WaitShadowReport = { waits: 0, on: 0, agree: 0, expected: 0, unexpected: 0, byWhy: {}, rows: [] }
  const where = new Map<string, { job: Job; no: number }>()
  for (const j of jobs) for (const t of j.tasks) for (const a of t.agents) where.set(a.id, { job: j, no: t.no })
  const todayRuns = f.runs.map(asToday)
  const onRuns = f.runs.map(asOn)
  f.runs.forEach((run, i) => {
    const w = recordedWait(run)
    if (!w || !today.has(run.id)) return
    out.waits++
    if (w.mode === 'on') out.on++
    const a = shown(today.get(run.id), chipOf(todayRuns[i], todayRuns, f.asks, f.projectId, f.now))
    const b = shown(s1.get(run.id), chipOf(onRuns[i], onRuns, f.asks, f.projectId, f.now))
    const c = compareShown(a, b)
    out[c.verdict]++
    if (c.why) out.byWhy[c.why] = (out.byWhy[c.why] ?? 0) + 1
    const at = where.get(run.id)
    out.rows.push({
      job: at ? jobNo(at.job.no) : null, task: at ? taskNo(at.job.no, at.no) : null, kind: w.for.kind === 'you' ? `you:${w.for.about}` : w.for.kind, mode: w.mode,
      today: { section: a.section, label: a.label, chip: a.chip.replace(/·.*$/, '').trim() }, s1: { section: b.section, label: b.label, chip: b.chip.replace(/·.*$/, '').trim() },
      verdict: c.verdict, ...(c.why ? { why: c.why } : {})
    })
  })
  return out
}

// One line for logs/job-shadow.jsonl when a project's wait comparison changes: the counts only.
export const waitsLine = (projectId: string, r: WaitShadowReport, at: number): string =>
  JSON.stringify({ at, projectId, kind: 'waits', waits: r.waits, on: r.on, agree: r.agree, expected: r.expected, unexpected: r.unexpected, byWhy: r.byWhy })
export const waitsKey = (r: WaitShadowReport): string => `${r.waits}|${r.on}|${r.agree}|${r.expected}|${r.unexpected}|${r.rows.map((x) => `${x.task}:${x.kind}:${x.verdict}`).join(',')}`
