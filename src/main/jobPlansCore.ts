// The living-plans desk (docs/refactor/stage5-job-core.md 6, step S6), Electron-free: what the orchestrator's job_plan
// does, what the Threads tab's timeline gets (jobs:timeline), a helper's re-plan on its job's timeline, and the
// shadow's check. Rules and words: src/shared/jobPlans.ts. Wiring: src/main/jobPlans.ts. Tests: tests/jobPlans.test.mjs.
//
//   job_plan        on only (the tool isn't offered otherwise): the job by its number (J12), id, a thread of it or its
//                   request; the events planEvents makes, recorded through the job record's one write path, in order.
//   timeline        on: the job's lines (the newest TIMELINE_SHOWN), cached by the job's seq so a live update that
//                   changed nothing costs no file read; shadow and off: no lines (nothing is shown), only the mode.
//   replan          on: a helper's re-plan as a plan.changed entry on its task (by the helper, with its reason and the
//                   new milestones, so the record's next pass finds nothing to add); shadow: only counted.
//   shadow          every pass (at most once a minute per project): each job's lines worked out and checked (no
//                   waiting line with a forbidden word, no dropped task read as Failed), counts in shadow.json "plans".

import { jobNo, type Job, type JobEvent, type TimelineEntry } from '../shared/jobCore'
import { addPlanShadows, planAnswer, planEvents, planShadowOfJob, timelineLines, timelineSummary, type JobPlanArgs, type JobPlanShadow, type PlanContext, type PlansMode, type PlansShadow, type TimelineAnswer, type TimelineRef } from '../shared/jobPlans'
import type { MilestoneMark } from '../shared/jobCore'

export const TIMELINE_SHOWN = 200 // the newest lines the tab gets at once (a busy job has a few hundred; "Show earlier" asks for all)
const SHADOW_EVERY_MS = 60_000
export const PASS_SLICE_MS = 8 // the shadow's pass reads timelines this long, then lets the app go on (pass)

export interface PlansDeskDeps {
  mode(): PlansMode
  jobs(projectId: string): readonly Job[]
  timeline(projectId: string, jobId: string): readonly TimelineEntry[]
  record(projectId: string, e: JobEvent): boolean
  derive: PlanContext['derive']
  ownerAnswer(projectId: string, cardId: string): ReturnType<NonNullable<PlanContext['ownerAnswer']>>
  turnRequest(projectId: string): { submissionId: string; words: string; at: number } | null
  marks(plan: unknown): MilestoneMark[] | undefined // the record's milestone marks of a plan (jobBridgeCore.ts milestoneMarks)
  now(): number
  nudge(projectId: string): void
  trip(why: string): void
  log?(line: Record<string, unknown>): void
  /** The pass's slice clock (default performance.now) and its next turn (default setImmediate). */
  clock?(): number
  later?(fn: () => void): void
}

export type { TimelineAnswer, TimelineRef } from '../shared/jobPlans'

export function createPlansDesk(d: PlansDeskDeps) {
  const cache = new Map<string, { seq: number; all: boolean; answer: TimelineAnswer }>()
  const shadow = new Map<string, { at: number; report: PlansShadow; replans: { kept: number; reset: number } }>()
  const perJob = new Map<string, { seq: number; part: JobPlanShadow }>() // project\0job -> its share, by its seq
  const walking = new Set<string>()
  const clock = d.clock ?? (() => performance.now())
  const later = d.later ?? ((fn: () => void) => { setImmediate(fn) })

  const findJob = (projectId: string, ref: string): Job | undefined => {
    const r = String(ref ?? '').trim()
    const jobs = d.jobs(projectId)
    const m = /^J(\d+)$/i.exec(r)
    if (m) return jobs.find((j) => j.no === Number(m[1]))
    const t = /^J(\d+)\s*[·./]\s*T\d+$/i.exec(r)
    if (t) return jobs.find((j) => j.no === Number(t[1]))
    return jobs.find((j) => j.id === r) ?? jobs.find((j) => j.tasks.some((x) => x.id === r || x.agents.some((a) => a.id === r))) ?? jobs.find((j) => j.requests.some((q) => q.submissionId === r))
  }
  const jobOfRef = (projectId: string, ref: TimelineRef): Job | undefined => {
    const jobs = d.jobs(projectId)
    if (ref.jobId) { const j = jobs.find((x) => x.id === ref.jobId); if (j) return j }
    for (const id of ref.runIds ?? []) { const j = jobs.find((x) => x.tasks.some((t) => t.agents.some((a) => a.id === id))); if (j) return j }
    if (ref.requestId) return jobs.find((x) => x.requests.some((q) => q.submissionId === ref.requestId))
    return undefined
  }

  return {
    // The orchestrator's job_plan. Answers in plain words; never throws.
    plan(projectId: string, args: JobPlanArgs): { text: string; isError: boolean } {
      if (d.mode() !== 'on') return { text: 'job_plan is not on yet: plans are still the helpers’ own bars.', isError: true }
      const job = findJob(projectId, args?.job)
      if (!job) return { text: `No job ${String(args?.job ?? '').slice(0, 40)} in this project: name it as J12 (list_threads shows each job's number), or by a thread of it.`, isError: true }
      const turn = d.turnRequest(projectId)
      const ownJob = !!turn && d.jobs(projectId).some((j) => j.id !== job.id && j.requests.some((q) => q.submissionId === turn.submissionId))
      const out = planEvents(job, args, {
        at: d.now(), projectId, derive: d.derive,
        ownerAnswer: (cardId) => d.ownerAnswer(projectId, cardId),
        turnRequest: turn ? { ...turn, ownJob } : null
      })
      if (!out.ok) return { text: 'needsOwner' in out ? out.needsOwner : `Not changed: ${out.error}`, isError: !('needsOwner' in out) }
      for (const e of out.events) {
        if (!d.record(projectId, e)) return { text: `Not all of it could be recorded on ${jobNo(job.no)} (the job record is busy or off). What was recorded stands; try the rest again.`, isError: true }
      }
      d.log?.({ at: new Date(d.now()).toISOString(), kind: 'job_plan', projectId, job: jobNo(job.no), events: out.events.map((e) => e.kind) })
      d.nudge(projectId)
      const after = d.jobs(projectId).find((j) => j.id === job.id) ?? job
      return { text: planAnswer(after, out), isError: false }
    },

    // What the Threads tab's timeline of a row shows (jobs:timeline). `all`: every line, not only the newest.
    timeline(projectId: string, ref: TimelineRef, all = false): TimelineAnswer {
      const mode = d.mode()
      if (mode !== 'on') return { mode, lines: [] }
      const job = jobOfRef(projectId, ref ?? {})
      if (!job) return { mode, lines: [] }
      const key = `${projectId}\u0000${job.id}`
      const hit = cache.get(key)
      if (hit && hit.seq === job.seq && (hit.all || !all)) return hit.all && !all ? { ...hit.answer, lines: hit.answer.lines.slice(-TIMELINE_SHOWN) } : hit.answer
      const entries = d.timeline(projectId, job.id)
      const lines = timelineLines(job, entries, all ? undefined : TIMELINE_SHOWN)
      const answer: TimelineAnswer = { mode, jobId: job.id, no: jobNo(job.no), seq: job.seq, total: entries.length, summary: timelineSummary(lines, entries.length), lines }
      cache.set(key, { seq: job.seq, all, answer })
      if (cache.size > 400) cache.delete(cache.keys().next().value!)
      return answer
    },

    // A helper's re-plan (planControl.ts). On: recorded on its task with its reason; shadow: counted only.
    replan(projectId: string, agentId: string, before: { milestones: { state: string }[] }, after: unknown, mode: 'shadow' | 'on', why?: string, text?: string): void {
      if (mode === 'shadow' || d.mode() !== 'on') {
        const s = shadow.get(projectId) ?? { at: 0, report: { jobs: 0, lines: 0, planChanges: 0, withReason: 0, problems: [] }, replans: { kept: 0, reset: 0 } }
        const done = before.milestones.filter((m) => m.state === 'done' || m.state === 'skipped').length
        if (done) { s.replans.reset++; s.replans.kept += done }
        shadow.set(projectId, s)
        return
      }
      for (const j of d.jobs(projectId)) {
        const t = j.tasks.find((x) => x.agents.some((a) => a.id === agentId))
        if (!t) continue
        const marks = d.marks(after)
        d.record(projectId, { kind: 'plan.changed', at: d.now(), by: `helper:${t.worker || 'helper'}`, jobId: j.id, taskId: t.id, text: text || 'Changed its plan', data: { ...(marks ? { milestones: marks } : {}), ...(why ? { why } : {}) } })
        d.nudge(projectId)
        return
      }
    },

    // The shadow's look at a project's jobs (and, on, the step's own watch: a dropped task read as Failed trips it).
    // A slice at a time (21 Nov 2026, scripts/load-stall-check.mjs: one pass read every job's whole timeline, 60 MB for
    // the owner's biggest project, in one go on the main thread): jobs are looked at until PASS_SLICE_MS has gone, then
    // the rest after a turn of the event loop (d.later); a job whose seq hasn't changed since its last look isn't read
    // again (its share is kept). The report is set when the walk ends; one walk per project at a time.
    pass(projectId: string): void {
      const mode = d.mode()
      if (mode === 'off') return
      const jobs = d.jobs(projectId)
      if (mode === 'on' && jobs.some((j) => j.tasks.some((t) => t.dropped && t.state === 'failed'))) d.trip('a task dropped by a plan change read as Failed')
      const prev = shadow.get(projectId)
      if (prev && d.now() - prev.at < SHADOW_EVERY_MS) return
      if (walking.has(projectId)) return
      walking.add(projectId)
      const list = [...jobs]
      const parts: JobPlanShadow[] = []
      const seen = new Set<string>()
      let i = 0
      const step = (): void => {
        const from = clock()
        try {
          while (i < list.length) {
            const j = list[i++]
            const key = `${projectId}\u0000${j.id}`
            seen.add(key)
            const kept = perJob.get(key)
            if (kept && kept.seq === j.seq) { parts.push(kept.part); continue }
            const part = planShadowOfJob(j, d.timeline(projectId, j.id))
            perJob.set(key, { seq: j.seq, part })
            parts.push(part)
            if (clock() - from >= PASS_SLICE_MS) break
          }
        } catch (e) {
          walking.delete(projectId)
          throw e
        }
        if (i < list.length) { later(step); return }
        walking.delete(projectId)
        // Jobs gone from the project leave the kept shares.
        for (const k of perJob.keys()) if (k.startsWith(`${projectId}\u0000`) && !seen.has(k)) perJob.delete(k)
        const report = addPlanShadows(parts)
        shadow.set(projectId, { at: d.now(), report, replans: shadow.get(projectId)?.replans ?? prev?.replans ?? { kept: 0, reset: 0 } })
        if (report.problems.length) d.log?.({ at: new Date(d.now()).toISOString(), kind: 'plans-unexpected', projectId, problems: report.problems.slice(0, 5) })
      }
      step()
    },
    report(projectId: string): (PlansShadow & { mode: PlansMode; replans: { kept: number; reset: number } }) | undefined {
      const s = shadow.get(projectId)
      return s ? { mode: d.mode(), ...s.report, replans: s.replans } : undefined
    },
    forget(): void { cache.clear() }
  }
}
export type PlansDesk = ReturnType<typeof createPlansDesk>
