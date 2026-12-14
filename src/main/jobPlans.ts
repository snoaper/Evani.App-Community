// Living plans on the timeline (docs/refactor/stage5-job-core.md 6, step S6), wired to the running app. The desk itself
// is jobPlansCore.ts; the rules and words are src/shared/jobPlans.ts.
//
// Behind Stage 2's switch jobs.plans (src/shared/featureFlags.ts; "shadow" by default). It runs only while the job record
// itself runs (jobs.shadow: S0).
//   - on: the orchestrator gets job_plan (jobPlanTool.ts) and the living-plan rules; helpers get the living plan tools
//     (a re-plan with a reason keeps its finished milestones; no "blocked" step state: planControl.ts); every job row on
//     the Threads tab shows its timeline (jobs:timeline, ThreadsPanel.tsx JobTimeline), refreshed with each live update;
//     a start naming a planned task lands on it (jobBridgeCore.ts).
//   - shadow: nothing anyone sees or is given changes; every pass works each job's timeline lines out and checks them,
//     and counts the re-plans that today's path starts over (shadow.json "plans").
//   - off: nothing.
// jobs:timeline is registered on every start whatever the switch says (index.ts handle), so the preload's call always
// has its handler (the updater's smoke test checks it); off and shadow it answers with no lines.

import { app } from 'electron'
import fs from 'node:fs'
import path from 'node:path'
import { createPlansDesk, type PlansDesk, type TimelineAnswer, type TimelineRef } from './jobPlansCore'
import { jobRecordRuns, jobRecordsOf, jobTimelineOf, onJobChange, onShadowPass, recordJobEvent, setShadowReportExtras } from './jobShadow'
import { plansMode, plansTripped } from './jobPlansMode'
import { bindPlanHooks } from './jobPlansHook'
import { derivedId, milestoneMarks } from './jobBridgeCore'
import { nudgeActivity } from './activity'
import { askRequests } from './askUserControl'
import { requestSources } from './startBinding'
import { stepWait } from './jobWaitsCore'
import { setCodexPlansLiving } from './deviceMcpHttpCore'
import { setPlanToolsLiving } from './planTool'
import { tripSwitch } from './featureFlags'
import { healthLog } from './freezeWatch'
import { PLANS_SWITCH, type JobPlanArgs, type PlansMode } from '../shared/jobPlans'

// A "No" on a card is never an OK (src/shared/jobResume.ts ALLOWED).
const NO = /^(?:don[’']t|do not|deny|decline|cancel|no\b|not now|stop)/i

let desk: PlansDesk | null = null
let tripped: string | null = null

// The switch's mode, off while the record itself doesn't run.
export const plansNow = (): PlansMode => (jobRecordRuns() ? plansMode() : 'off')

function appendLog(line: Record<string, unknown>): void {
  try {
    const dir = path.join(app.getPath('userData'), 'logs')
    fs.mkdirSync(dir, { recursive: true })
    fs.appendFileSync(path.join(dir, 'job-shadow.jsonl'), JSON.stringify({ plans: true, ...line }) + '\n')
  } catch {
    // Logging must never be the thing that fails.
  }
}

function trip(why: string): void {
  if (tripped) return
  tripped = why
  plansTripped()
  healthLog('jobs-plans-off', { why })
  tripSwitch(PLANS_SWITCH, why)
}

function deskOf(): PlansDesk {
  desk ??= createPlansDesk({
    mode: plansNow,
    jobs: (projectId) => jobRecordsOf(projectId) ?? [],
    timeline: (projectId, jobId) => jobTimelineOf(projectId, jobId),
    record: (projectId, e) => recordJobEvent(projectId, e),
    derive: (prefix, ...parts) => derivedId(prefix, ...parts),
    ownerAnswer: (projectId, cardId) => {
      const a = askRequests().find((x) => x.id === cardId)
      if (!a || a.projectId !== projectId) return { ok: false, why: 'no card of this project has that id' }
      if (a.state !== 'answered') return { ok: false, why: a.state === 'pending' ? 'the user hasn’t answered that card yet' : 'that card wasn’t answered' }
      if (NO.test(String(a.answer ?? '').trim())) return { ok: false, why: 'the user said no on that card' }
      return { ok: true, words: String(a.answer ?? 'Yes').slice(0, 200) }
    },
    turnRequest: (projectId) => {
      const t = requestSources(projectId).turn
      return t ? { submissionId: t.submissionId, words: t.text, at: Date.now() } : null
    },
    marks: (plan) => milestoneMarks(plan as Parameters<typeof milestoneMarks>[0]),
    now: Date.now,
    nudge: nudgeActivity,
    trip,
    log: appendLog
  })
  return desk
}

// The orchestrator's job_plan (jobPlanTool.ts).
export const jobPlanCall = (projectId: string, args: JobPlanArgs): { text: string; isError: boolean } => deskOf().plan(projectId, args)

// The Threads tab's timeline of one row (jobs:timeline). Never throws: a bad request is no lines.
export function timelineFor(projectId: unknown, ref: unknown, all?: unknown): TimelineAnswer {
  if (typeof projectId !== 'string' || !ref || typeof ref !== 'object') return { mode: plansNow(), lines: [] }
  const r = ref as Record<string, unknown>
  const clean: TimelineRef = {
    ...(typeof r.jobId === 'string' ? { jobId: r.jobId.slice(0, 120) } : {}),
    ...(typeof r.requestId === 'string' ? { requestId: r.requestId.slice(0, 200) } : {}),
    ...(Array.isArray(r.runIds) ? { runIds: r.runIds.filter((x): x is string => typeof x === 'string').slice(0, 60) } : {})
  }
  try { return deskOf().timeline(projectId, clean, all === true) } catch { return { mode: plansNow(), lines: [] } }
}

export function setupJobPlans(): void {
  setCodexPlansLiving(() => plansNow() === 'on')
  setPlanToolsLiving(() => plansNow() === 'on')
  bindPlanHooks(
    (projectId, agentId, before, after, mode, why, text) => deskOf().replan(projectId, agentId, before, after, mode, why, text),
    (projectId, run, why) => !!stepWait(run, why, askRequests().filter((a) => a.projectId === projectId))
  )
  // A saved change reaches the window at once (the activity update carries the rows; an open timeline asks again).
  onJobChange((c) => { if (plansNow() === 'on') nudgeActivity(c.projectId) })
  onShadowPass((projectId) => deskOf().pass(projectId))
  setShadowReportExtras((projectId) => {
    if (plansNow() === 'off' || !desk) return undefined
    const r = desk.report(projectId)
    return r ? { plans: r } : undefined
  })
}

// For a support look (and tests).
export const jobPlansStatus = () => ({ mode: plansNow(), tripped })
