// Stage 5 S5, wired to the running app (the rules: src/shared/jobEndings.ts; the desk: src/main/jobEndingsCore.ts).
//
// Behind Stage 2's switch jobs.endings (src/main/jobEndingsMode.ts; "shadow" by default):
//   off     nothing runs; any decision saved before is cleared, so every screen reads as today.
//   shadow  each helper's end is decided and saved on its run (AgentRun.ending, mode "shadow") and on its job's timeline,
//           and compared with today's label (jobs/<project>/shadow.json `endings`, logs/job-shadow.jsonl); nothing the
//           owner sees changes, nothing is sent back, nobody is asked.
//   on      the same records with mode "on": every screen reads the decided ending; Evani.App sends a real gap back
//           once, asks the orchestrator once, and ends a turn whose wake-up never came so it is picked back up.
//
// When it looks: shortly after a project's runs change (an end above all), once a minute for a turn waiting for its own
// wake-up or the orchestrator's one try, and once after start-up. Each look reads a helper's last words once per end.

import fs from 'node:fs'
import path from 'node:path'
import { app } from 'electron'
import { endRuns, getActivity, onActivityChange, onHookEvent, updateExternalRun } from './activity'
import { jobPauses } from './jobPause'
import { getNextSteps, getState, findProject } from './store'
import { queue } from './queueControl'
import { workLogFor } from './workLog'
import { factsFor } from './threadOverview'
import { jobJudgements } from '../shared/threadOverview'
import { jobRecordsOf, recordJobEvent, setShadowReportExtras } from './jobShadow'
import { checkIn, checkInHold } from './workerResume'
import { tripSwitch } from './featureFlags'
import { healthLog } from './freezeWatch'
import { afterHealthReport } from './health'
import { createEndingDesk, endingCounts, freshReport, olderReport, READ_LOG_MS, type EndingShadowRow } from './jobEndingsCore'
import { endingsMode, endingsTripped } from './jobEndingsMode'
import { ENDING_RULES, jobEndingOf, TODAY_PICKING_UP, type RunEnding } from '../shared/jobEndings'
import { cachedThreadReviews, onThreadReviews, runReport } from './threadReview'
import { askRequests } from './askUserControl'
import { isOpenCard, openCardFor } from '../shared/waitingOnYou'
import type { AskRequest } from '../shared/askUser'
import type { AgentRun } from '../shared/types'
import { isBeingResumed } from '../shared/workerEnd'
import { formReportOf } from '../shared/reportForm'
import { looksLikeFinalReport } from '../shared/finalReport'
import { noteReportShadow } from './reportDesk'

const SETTLE_MS = 1_500 // a burst of changes (an end, its report, its check): one pass
const SWEEP_MS = 60_000
const FIRST_MS = 30_000

let tripped = false
function trip(why: string): void {
  if (tripped) return
  tripped = true
  endingsTripped()
  healthLog('jobs-endings-off', { why })
  try { tripSwitch('jobs.endings', why) } catch { /* the switch file can't be written: the log has it */ }
}

const clip = (s: unknown, n: number): string => {
  const t = String(s ?? '').replace(/\s+/g, ' ').trim()
  return t.length > n ? `${t.slice(0, n - 1).trimEnd()}…` : t
}

// The job record: the report and the decision on the task its agent is on (by id), once each.
function record(projectId: string, run: AgentRun, e: RunEnding, report: string | null): void {
  const jobs = jobRecordsOf(projectId)
  if (!jobs) return
  for (const j of jobs) {
    const t = j.tasks.find((x) => x.agents.some((a) => a.id === run.id))
    if (!t) continue
    const at = e.endedAt || e.at
    const base = { at, by: 'evani' as const, jobId: j.id, taskId: t.id }
    // A report that came as the form was recorded on the task the moment it arrived (Stage 6 T10, reportDesk.ts): not again.
    const form = formReportOf(run)
    const formOnTask = !!form && t.report?.agentId === run.id && t.report.at >= form.at
    if (report && e.report !== 'none' && !formOnTask && !(t.report?.agentId === run.id && t.report.at >= at)) recordJobEvent(projectId, { ...base, kind: 'report.arrived', by: `helper:${run.worker || 'helper'}`, text: `Its report arrived: “${clip(report, 160)}”`, data: { agentId: run.id, text: clip(report, 2000) } })
    const ending = jobEndingOf(e)
    if (ending) {
      if (t.ending && t.ending.kind === ending.kind && JSON.stringify(t.ending.notes) === JSON.stringify(ending.notes)) return
      recordJobEvent(projectId, { ...base, kind: t.ending ? 'ending.corrected' : 'ending.decided', by: ending.kind === 'stopped' ? ending.by : 'evani', text: `Evani.App decided: ${e.words}${ending.notes.length ? ` (${ending.notes.map((n) => clip(n, 90)).join('; ')})` : ''}`, data: { ending, decidedBy: 's5' } })
    } else if (e.call === 'fixing') recordJobEvent(projectId, { ...base, kind: 'sent-back', text: `Evani.App sent it back once: ${clip(e.why, 160)}`, data: { why: e.why, by: 'evani' } })
    else if (e.call === 'orchestrator-helping') {
      recordJobEvent(projectId, { ...base, kind: 'orchestrator.helping', by: 'orchestrator', text: `The orchestrator is helping it once: ${clip(e.why, 160)}`, data: { why: e.why, countsAsTry: e.mode === 'on' } })
      if (e.mode === 'on') recordJobEvent(projectId, { ...base, kind: 'check-in', text: `Evani.App asked the orchestrator once: ${clip(e.why, 160)}` })
    } else if (e.call === 'picking-back-up' && t.state !== 'working') recordJobEvent(projectId, { ...base, kind: 'picking-back-up', text: `Evani.App is picking it back up: ${clip(e.why, 160)}`, data: { why: e.why, countsAsTry: false } })
    return
  }
}

// The shadow comparison's log (logs/job-shadow.jsonl): fixed labels and counts only, when they change.
const counted = new Map<string, string>()
function shadow(projectId: string, rows: readonly EndingShadowRow[]): void {
  const c = endingCounts(rows)
  // The unexpected ones by their fixed fields (the run's id, today's label, the call): what the readiness review groups by,
  // after the comparison's in-memory rows are gone (the 2026-10-31 review could not say which runs its 2 were).
  const odd = rows.filter((r) => r.difference === 'unexpected').slice(-20).map((r) => ({ run: r.runId, today: r.today, s5: r.s5 }))
  const k = JSON.stringify({ c, odd })
  if (counted.get(projectId) === k) return
  counted.set(projectId, k)
  if (c.unexpected) healthLog('jobs-endings-unexpected', { projectId, count: c.unexpected })
  try {
    const dir = path.join(app.getPath('userData'), 'logs')
    fs.mkdirSync(dir, { recursive: true })
    fs.appendFileSync(path.join(dir, 'job-shadow.jsonl'), JSON.stringify({ at: new Date().toISOString(), kind: 'endings', projectId, mode: endingsMode(), ...c, ...(odd.length ? { rows: odd } : {}) }) + '\n')
  } catch { /* logging must never be the thing that fails */ }
}

const desk = createEndingDesk({
  now: () => Date.now(),
  mode: () => (tripped ? 'off' : endingsMode()),
  runs: (projectId) => getActivity(projectId).runs,
  async report(projectId, run) {
    // Stage 6 T10: a report that came as the form is the report (its rendering); its last words never replace it.
    const form = formReportOf(run)
    if (form) return form.text
    const project = findProject(projectId)
    // An older end: its saved summary, or the full report today's thread reviews kept when that summary was cut short
    // (the summary stops at 2,000 characters, and a report's criteria come last: the 2026-10-29 readiness review's
    // "partly delivered" tasks decided Done with no note).
    if (!project || (run.endedAt && Date.now() - run.endedAt > READ_LOG_MS)) return olderReport(run.summary, cachedThreadReviews(projectId)?.reviews?.[run.id]?.report)
    const whole = await runReport(project, run).catch(() => null)
    const words = whole?.trim() ? whole : freshReport(null, (await workLogFor(project, run)).lastWords, run.summary)
    // The reports shadow (tools.reports shadow): a report today's path reads as prose, with what the form would have carried.
    if (looksLikeFinalReport(words)) noteReportShadow(run, 'read', 'prose report', words)
    return words
  },
  // Its own card to you still open (today's "waiting on you", the same rule the Threads tab uses).
  waitsForYou: (projectId, run) => !!openCardFor(askRequests().filter((a) => !a.holding) as AskRequest[], projectId, [run.id]),
  openCards: (projectId) => new Set((askRequests() as AskRequest[]).filter((a) => a.projectId === projectId && !!a.agentId && isOpenCard(a)).map((a) => a.agentId)),
  reviewsReady: (projectId) => cachedThreadReviews(projectId) !== null,
  look(projectId, run) {
    if (run.resolved) return 'resolved'
    const state = cachedThreadReviews(projectId)?.reviews?.[run.id]?.state
    return state === 'verified' || state === 'committed' || state === 'resolved' ? state : state === 'done' ? 'resolved' : undefined
  },
  async todayLabels(projectId) {
    const f = await factsFor(projectId)
    // Today's answer, with nothing of S5's on (its decisions taken out), so the comparison is with today's screens.
    const heads = jobJudgements({ ...f, runs: f.runs.map((r) => (r.ending ? { ...r, ending: undefined } : r)) }).heads
    // An ended helper today's end-of-turn check is picking back up for its open steps shows as plain working: named for
    // what it is, so the comparison tells it from one still running (the 2026-10-31 readiness review: p-app J412, J418).
    const byId = new Map(f.runs.map((r) => [r.id, r]))
    return new Map([...heads].map(([id, j]) => {
      const r = byId.get(id)
      return [id, j.label === 'working' && !!r?.endedAt && isBeingResumed(r) && r.end?.failure === 'incomplete' ? TODAY_PICKING_UP : j.label]
    }))
  },
  nextStepsSent(projectId, since) {
    try { return getNextSteps(projectId).steps.filter((s) => s.status === 'sent' && (s.sentAt ?? 0) >= since).map((s) => s.title) } catch { return [] }
  },
  paused: (projectId, run) => !!run.paused || jobPauses().some((v) => v.projectId === projectId && v.agentId === run.id),
  setRun: (projectId, runId, change) => updateExternalRun(projectId, runId, change),
  record(projectId, run, e, report) {
    try { record(projectId, run, e, report) } catch (err) { healthLog('jobs-endings-record', { error: String(err).slice(0, 200) }) }
  },
  async sendBack(projectId, run, text) {
    await queue.sendToThread(projectId, run.id, text, 'steer')
    return true
  },
  async askOrchestrator(projectId, run, text) {
    const hold = checkInHold(projectId, run)
    if (hold) return false
    await checkIn(projectId, run, text, `Helping “${clip(run.task, 80)}” once: Evani.App sent it back and the gap still holds.`)
    return true
  },
  endTurn(projectId, run) {
    endRuns(projectId, [run.id], '', 'lost')
  },
  shadow: (projectId, rows) => shadow(projectId, rows),
  log: (line) => console.log(`[endings] ${line}`)
})

const timers = new Map<string, NodeJS.Timeout>()
const busy = new Set<string>()
async function pass(projectId: string): Promise<void> {
  timers.delete(projectId)
  if (busy.has(projectId)) return
  busy.add(projectId)
  try {
    await desk.reconcile(projectId)
  } catch (e) {
    healthLog('jobs-endings-pass', { projectId, error: String(e).slice(0, 300) })
  } finally {
    busy.delete(projectId)
  }
}
// One pass soon (an end, its report): a burst of changes gives one pass.
export function endingsChangedSoon(projectId: string, ms = SETTLE_MS): void {
  if (timers.has(projectId)) return
  // Off with nothing decided: no pass at all.
  if ((tripped || endingsMode() === 'off') && !getActivity(projectId).runs.some((r) => r.ending)) return
  const t = setTimeout(() => void pass(projectId), ms)
  t.unref?.()
  timers.set(projectId, t)
}
// Tests: one pass now.
export const endingsPassForTests = (projectId: string) => desk.reconcile(projectId)

// Worth a look on the minute: a turn waiting for its own wake-up, the orchestrator's one try, an end not decided yet.
const worthALook = (projectId: string): boolean => getActivity(projectId).runs.some((r) => (!!r.ending?.blind && !!r.endedAt && cachedThreadReviews(projectId) !== null) || (!r.endedAt && typeof r.wakeAt === 'number') || r.ending?.call === 'orchestrator-helping' || (!!r.endedAt && !r.archived && (r.ending?.endedAt !== r.endedAt || r.ending?.v !== ENDING_RULES || !!r.ending?.aside)) || (!!r.archived && !!r.ending && r.ending.endedAt === r.endedAt && r.ending.v !== ENDING_RULES))

export function setupJobEndings(): void {
  onActivityChange((projectId) => endingsChangedSoon(projectId), 'job endings')
  // The thread reviews are in (the look and the full reports): decisions made before them are decided again.
  onThreadReviews((project) => { if (getActivity(project.id).runs.some((r) => r.ending?.blind)) endingsChangedSoon(project.id) })
  // A helper's turn that ends waiting for its own wake-up (ScheduleWakeup): when it is due. A step after it clears it.
  onHookEvent((project, event, _a, input) => {
    if (event !== 'PreToolUse' || !/(^|__)ScheduleWakeup$/.test(String(input?.tool_name ?? ''))) return
    const runs = getActivity(project.id).runs
    const run = runs.find((r) => r.id === input?.agent_id) ?? runs.find((r) => !!input?.session_id && (r.workerSessionId === input.session_id || r.sessionId === input.session_id) && !r.endedAt)
    const s = Number(input?.tool_input?.delaySeconds)
    if (!run || run.endedAt || !Number.isFinite(s)) return
    updateExternalRun(project.id, run.id, { wakeAt: Date.now() + Math.min(Math.max(s, 60), 3600) * 1000 })
  })
  setShadowReportExtras((projectId) => {
    const rows = desk.rows(projectId)
    return rows.length ? { endings: { ...endingCounts(rows), mode: endingsMode(), latest: rows.slice(-20) } } : undefined
  })
  // Counted from the healthy report (health.ts afterHealthReport).
  afterHealthReport(FIRST_MS, () => { for (const p of getState().projects) endingsChangedSoon(p.id, 0) })
  const sweep = setInterval(() => { for (const p of getState().projects) if (worthALook(p.id)) endingsChangedSoon(p.id) }, SWEEP_MS)
  sweep.unref?.()
}

export const endingsTrip = trip
