// The weekly "how we'll know" report (THREADS-072, GOAL-011; docs/refactor/stage5-job-core.md 3.5 and S8): once a
// week, with no model call, Evani.App counts GOAL-011's seven measures over that week from the job records and their
// timelines (THREADS-050, THREADS-060) and the comparison logs the switches keep. The target for every count is zero;
// each count names the jobs behind it.
//
// Most measures have two numbers:
//   count    what happened this week on the paths in charge (today's screens and tools while a step's switch is
//            shadow; the record's own once it is on)
//   withOn   what the job record says it would have been with the steps' switches on (null where the record can't
//            tell: the measure belongs to a Stage 6 switch, or only the old path's own log knows)
// The switch-on review (src/shared/jobSwitchOn.ts) reads `withOn` (else `count`) as "the weekly report's measure for
// that step" (design 10.1: a step is proven when its measure is at zero).
//
// What it holds: project ids, job numbers, fixed labels and counts; never a task's words, a card's question or
// anything secret (the Settings card adds the job's title from the live record when it is shown).
//
// Pure (no Electron, no files): src/main/weeklyReportCore.ts reads the files; src/main/weeklyReport.ts writes the
// report each week behind the switch jobs.weekly; scripts/job-switch-readiness.mjs counts any window.
// Tests: tests/weeklyReport.test.mjs.

import { jobNo, validWait, waitWords, type Job, type TimelineEntry, type YouAbout } from './jobCore'

export const WEEKLY_SWITCH = 'jobs.weekly'
export type WeeklyMode = 'off' | 'shadow' | 'on'
export const WEEK_MS = 7 * 24 * 60 * 60 * 1000
export const WEEKLY_SCHEMA = 1

export type MeasureId = 'stuck-shown' | 'views-disagree' | 'timeline-gaps' | 'not-a-decision' | 'wont-let-me' | 'new-copy' | 'plan-no-reason'

// GOAL-011's seven, in its order, with the switches each one proves (design 11 and 10.4; the cards' two are Stage 6's:
// which cards reach the owner is the card desk's and the owner's word's, T3 and T4).
export const MEASURES: readonly { id: MeasureId; title: string; switches: readonly string[]; source: string }[] = [
  { id: 'stuck-shown', title: 'Finished jobs ever shown stuck or blocked', switches: ['jobs.waits', 'jobs.readers', 'jobs.endings'], source: 'today’s words in the comparison logs; the record’s own reason lines replayed' },
  { id: 'views-disagree', title: 'Jobs where the Threads tab, the phone and the tools disagreed', switches: ['jobs.readers', 'jobs.phone'], source: 'each view’s answer beside the record (readers and phone comparisons)' },
  { id: 'timeline-gaps', title: 'Jobs without a complete timeline', switches: ['jobs.shadow', 'jobs.plans'], source: 'each job’s timeline checked against its record' },
  { id: 'not-a-decision', title: 'Owner cards that weren’t a real decision', switches: ['tools.cardDesk', 'tools.ownerWord'], source: 'the “Waiting for you” entries on the timelines' },
  { id: 'wont-let-me', title: '“The app won’t let me” after an explicit owner instruction', switches: ['tools.ownerWord'], source: 'cards shown although your own message named the action (tools-shadow.jsonl)' },
  { id: 'new-copy', title: 'Jobs replaced by a new copy of themselves', switches: ['jobs.binding', 'jobs.resume'], source: 'the pick-up comparisons and the record’s requests' },
  { id: 'plan-no-reason', title: 'Plan changes without a reason on the timeline', switches: ['jobs.plans'], source: 'the plan changes on the timelines' }
]

// A card that isn't a real decision (design 2.4 and the Framework's rule 5: only real decisions reach the owner): a
// permission or folder prompt, an access request, a "needs help" card, a refused step put back to the owner. A
// choice, a decision, a question, publishing, money, a key or sign-in only the owner has, a concept, research, a
// restart of his workspace and "ready to check" are real (DECISIONS 2026-10-29, S8).
export const NOT_A_DECISION: ReadonlySet<YouAbout> = new Set<YouAbout>(['permission', 'folder-write', 'access', 'declined', 'help'])

// The words GOAL-011 calls "stuck or blocked" (today's labels, chips and notices).
const STUCK = /\b(?:blocked|stuck|stalled|needs?[ -]help|pending[ -]action)\b/i
export const isStuckWord = (s: unknown): boolean => typeof s === 'string' && STUCK.test(s)

export interface JobRef { projectId: string; job: string; jobId?: string; why?: string }
export interface Measure {
  id: MeasureId
  title: string
  count: number
  withOn: number | null
  jobs: JobRef[] // the jobs behind `count` (at most JOBS_SHOWN), each with a short fixed reason
  onJobs?: JobRef[] // the jobs behind `withOn`, where they differ
  note?: string
  switches: readonly string[]
}
export interface WeeklyReport {
  schema: number
  from: string // ISO, inclusive
  to: string // ISO, exclusive
  at: string // when it was counted
  partial?: boolean // a week still running (the review script's window), not a finished one
  jobsActive: number
  atZero: number // measures whose count is zero
  atZeroWithOn: number // measures whose withOn (else count) is zero
  measures: Measure[]
  // What the records saw happen in the window (entries recorded live, not imported): the real cases behind the switches.
  seen: { starts: number; waits: number; pickUps: number; endings: number; planChanges: number }
  read: { jobs: number; shadowLines: number; toolsLines: number; problems: string[] }
}

export const JOBS_SHOWN = 50

// What Settings asks for (jobs:weekly) and gets: with the switch on, the latest report, each project's name and each
// job's title ("<projectId>|J12"); otherwise only the mode.
export interface WeeklyAnswer {
  mode: WeeklyMode
  report: WeeklyReport | null
  names: Record<string, string>
  titles: Record<string, string>
}

// ---- the inputs (read by src/main/weeklyReportCore.ts) ----

export interface WeekJob {
  projectId: string
  job: Job
  timeline: TimelineEntry[]
  problems?: string[] // what the reader found wrong with its files (a cut-off line set aside, a bad line, an unreadable record)
}
export interface ResumeRows {
  projectId: string
  at: number // when the shadow report holding them was written
  rows: { jobNo: number; taskNo: number; today: string; s4: string; verdict: string }[]
}
export interface WeekInputs {
  from: number
  to: number
  jobs: WeekJob[]
  shadowLines: Record<string, unknown>[] // logs/job-shadow.jsonl, parsed
  toolsLines: Record<string, unknown>[] // logs/tools-shadow.jsonl, parsed
  resume: ResumeRows[] // jobs/<project>/shadow.json "resume"
  problems?: string[]
}

export const lineTime = (l: Record<string, unknown>): number => (typeof l.at === 'number' ? l.at : typeof l.at === 'string' ? Date.parse(l.at) : NaN)
export const lineProject = (l: Record<string, unknown>): string => String(l.projectId ?? l.project ?? '')
const inWindow = (t: number, from: number, to: number): boolean => Number.isFinite(t) && t >= from && t < to

// The Monday 00:00 UTC that starts the week holding `at`.
export function weekStart(at: number): number {
  const d = new Date(at)
  const day = (d.getUTCDay() + 6) % 7 // Monday 0 … Sunday 6
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() - day)
}
// The last finished week before `now`.
export function lastFinishedWeek(now: number): { from: number; to: number } {
  const to = weekStart(now)
  return { from: to - WEEK_MS, to }
}

class Jobs {
  private m = new Map<string, JobRef>()
  add(r: JobRef): void {
    const k = `${r.projectId}|${r.job}`
    if (!this.m.has(k)) this.m.set(k, r)
  }
  get size(): number { return this.m.size }
  list(): JobRef[] { return [...this.m.values()].slice(0, JOBS_SHOWN) }
}

const ref = (projectId: string, j: Job, why?: string): JobRef => ({ projectId, job: jobNo(j.no), jobId: j.id, ...(why ? { why } : {}) })

// Has the job any entry in the window (it was active this week)?
const activeIn = (w: WeekJob, from: number, to: number): boolean => w.timeline.some((e) => inWindow(e.at, from, to))

// When the job finished, if it finished Done or Done with notes.
function finishedAt(j: Job, timeline: readonly TimelineEntry[]): number | null {
  if (j.state !== 'done' && j.state !== 'done-with-notes') return null
  if (j.ending?.at) return j.ending.at
  const last = [...timeline].reverse().find((e) => e.kind === 'ending.decided' || e.kind === 'ending.corrected')
  return last ? last.at : j.updatedAt
}

// The record's own words: did a reason line the record would show (design 2.3: a task's Working detail, what a wait
// waits for, what failed or why it stopped) ever say stuck or blocked? Read from the fields apply turns into those lines
// (src/shared/jobCore.ts apply and taskReason), without replaying the whole job. A wait for the owner is left out (its
// question is the owner's own matter), and so is every entry copied in from today's records (imported) or written as
// the history of today's watchers (check-in, archived: their words are today's, not the record's).
function recordSaidStuck(timeline: readonly TimelineEntry[], to: number): boolean {
  for (const e of timeline) {
    if (e.at >= to) break
    if (e.imported) continue
    const d = e.data ?? {}
    const words: unknown[] = []
    if (e.kind === 'orchestrator.helping') words.push(d.why)
    else if (e.kind === 'wait.ended' || e.kind === 'carried-on') words.push(d.detail)
    else if (e.kind === 'ending.decided' || e.kind === 'ending.corrected') words.push(d.ending?.failed?.what, ...(Array.isArray(d.ending?.notes) && d.ending?.kind === 'stopped' ? d.ending.notes : []))
    // A wait's own words, never the words it quotes: your question, or the title of the task it waits for (10 Nov review:
    // 5555afa6 J197 waited for "Evani.commons: auto takeover of stalled helpers" and was counted as said stuck).
    else if (e.kind === 'wait.began' && d.waitFor && d.waitFor.kind !== 'you' && validWait(d.waitFor)) words.push(waitWords(d.waitFor.kind === 'task' ? { ...d.waitFor, title: '' } : d.waitFor))
    if (words.some(isStuckWord)) return true
  }
  return false
}

// Today's words for a job in a comparison line: S0's old labels, a reader's or the phone's answer, a notice.
function todayWords(l: Record<string, unknown>): string[] {
  const out: string[] = []
  for (const k of ['old', 'today', 'phone']) if (typeof l[k] === 'string') out.push(l[k] as string)
  if (Array.isArray(l.oldLabels)) for (const x of l.oldLabels) if (typeof x === 'string') out.push(x)
  return out
}

// A job's own timeline, checked: numbered from 1 without a gap, opened first, every task queued and every agent started
// on it, and the record no newer than its timeline.
export function timelineProblems(w: WeekJob): string[] {
  const p: string[] = [...(w.problems ?? [])]
  const t = w.timeline
  if (!t.length) return [...p, 'no timeline']
  if (t[0].kind !== 'job.opened') p.push('does not start with the job being opened')
  for (let i = 0; i < t.length; i++) {
    if (t[i].seq !== i + 1) {
      p.push(`numbering breaks at entry ${i + 1}`)
      break
    }
  }
  if (w.job.seq > t[t.length - 1].seq) p.push('the record is newer than its timeline')
  const queued = new Set(t.filter((e) => e.kind === 'task.queued').map((e) => String(e.data?.task?.id ?? '')))
  const started = new Set(t.filter((e) => e.kind === 'agent.started').map((e) => String(e.data?.agent?.id ?? '')))
  if (w.job.tasks.some((x) => !queued.has(x.id))) p.push('a task with no entry queuing it')
  if (w.job.tasks.some((x) => x.agents.some((a) => !started.has(a.id)))) p.push('a helper with no entry starting it')
  return p
}

// A plan change in the owner's sense: tasks laid out again, added, dropped or edited, or a helper's milestones changed.
// The job's stage marks alone (research, concept, review) are a record of its stages, not a change to its plan.
const isPlanChange = (e: TimelineEntry): boolean => {
  if (e.kind !== 'plan.changed') return false
  const d = e.data ?? {}
  return Array.isArray(d.milestones) || Array.isArray(d.tasks) || Array.isArray(d.dropped) || Array.isArray(d.edits)
}

export function weeklyReport(i: WeekInputs, now: number = Date.now()): WeeklyReport {
  const { from, to } = i
  const active = i.jobs.filter((w) => activeIn(w, from, to))
  const byKey = new Map<string, WeekJob>()
  for (const w of i.jobs) byKey.set(`${w.projectId}|${jobNo(w.job.no)}`, w)
  const shadowUpTo = i.shadowLines.filter((l) => !(lineTime(l) >= to))
  const shadowIn = shadowUpTo.filter((l) => inWindow(lineTime(l), from, to))

  // 1. Finished jobs ever shown stuck or blocked.
  const stuck = new Jobs()
  const stuckOn = new Jobs()
  const stuckToday = new Set<string>()
  for (const l of shadowUpTo) if (typeof l.job === 'string' && todayWords(l).some(isStuckWord)) stuckToday.add(`${lineProject(l)}|${l.job}`)
  for (const w of active) {
    const at = finishedAt(w.job, w.timeline)
    if (at === null || !inWindow(at, from, to)) continue
    if (stuckToday.has(`${w.projectId}|${jobNo(w.job.no)}`)) stuck.add(ref(w.projectId, w.job, 'shown stuck or blocked before it finished'))
    if (recordSaidStuck(w.timeline, to)) stuckOn.add(ref(w.projectId, w.job, 'its record’s own words said stuck or blocked'))
  }

  // 2. Views that disagreed with the one record (the Threads tab, chips, thread view, chat chips, list_threads, phone).
  const views = new Jobs()
  const viewsOn = new Jobs()
  for (const l of shadowIn) {
    if ((l.kind !== 'readers' && l.kind !== 'phone') || typeof l.job !== 'string' || l.verdict === 'agree') continue
    const r: JobRef = { projectId: lineProject(l), job: l.job, why: `${String(l.view ?? 'a view')} showed something other than the record` }
    views.add(r)
    if (l.verdict === 'unexpected') viewsOn.add({ ...r, why: `${String(l.view ?? 'a view')}: an unexplained difference (the record may be wrong)` })
  }

  // 3. Jobs without a complete timeline.
  const gaps = new Jobs()
  for (const w of active) {
    const p = timelineProblems(w)
    if (p.length) gaps.add(ref(w.projectId, w.job, p[0]))
  }

  // 4. Owner cards that weren't a real decision.
  const cards = new Jobs()
  let cardCount = 0
  for (const w of active) {
    for (const e of w.timeline) {
      if (e.kind !== 'wait.began' || !inWindow(e.at, from, to)) continue
      const wf = e.data?.waitFor
      if (wf?.kind !== 'you' || !NOT_A_DECISION.has(wf.about)) continue
      cardCount++
      cards.add(ref(w.projectId, w.job, `a ${String(wf.about).replace('-', ' ')} card`))
    }
  }

  // 5. "The app won't let me" after an explicit owner instruction: a card shown although the owner's own message named
  // the action (Stage 6 T4's shadow line). Names only, so no jobs.
  const wont = i.toolsLines.filter((l) => inWindow(lineTime(l), from, to) && l.kind === 'desk' && /settled by the owner/i.test(String(l.desk ?? ''))).length

  // 6. Jobs replaced by a new copy of themselves: today's pick-up started a fresh worker or asked the orchestrator to
  // (S4's comparison), or one request is held by two jobs.
  const copies = new Jobs()
  const copiesOn = new Jobs()
  for (const r of i.resume) {
    if (!inWindow(r.at, from, to)) continue
    for (const row of r.rows) {
      const job = `J${row.jobNo}`
      if (row.today === 'fresh-worker' || row.today === 'orchestrator-message') copies.add({ projectId: r.projectId, job, why: row.today === 'fresh-worker' ? 'a fresh worker took it over' : 'the orchestrator was asked to start it again' })
      if (row.s4 === 'not-in-record') copiesOn.add({ projectId: r.projectId, job, why: 'nothing in the record to pick up from' })
    }
  }
  const held = new Map<string, Job>()
  for (const w of i.jobs) {
    for (const req of w.job.requests) {
      const k = `${w.projectId}|${req.submissionId}`
      const other = held.get(k)
      if (other && other.id !== w.job.id && (activeIn(w, from, to) || activeIn(byKey.get(`${w.projectId}|${jobNo(other.no)}`) ?? w, from, to))) {
        const r = ref(w.projectId, w.job, `holds the same request as ${jobNo(other.no)}`)
        copies.add(r)
        copiesOn.add(r)
      } else if (!other) held.set(k, w.job)
    }
  }

  // 7. Plan changes without a reason on the timeline.
  const plans = new Jobs()
  let planCount = 0
  let planOn = 0
  for (const w of active) {
    for (const e of w.timeline) {
      if (!isPlanChange(e) || e.imported || !inWindow(e.at, from, to)) continue
      if (typeof e.data?.why === 'string' && e.data.why.trim()) continue
      planCount++
      plans.add(ref(w.projectId, w.job, 'a plan change with no reason'))
      // job_plan always carries a reason, so one from it without a reason is a fault. (A helper's living re-plan without a
      // reason is still taken, with a nudge: planCore.ts. It shows in `count` once jobs.plans is on.)
      if (e.data?.planBy === 'orchestrator') planOn++
    }
  }

  const m = (id: MeasureId, count: number, withOn: number | null, jobs: Jobs, onJobs?: Jobs, note?: string): Measure => {
    const def = MEASURES.find((x) => x.id === id)!
    return { id, title: def.title, count, withOn, jobs: jobs.list(), ...(onJobs && withOn ? { onJobs: onJobs.list() } : {}), ...(note ? { note } : {}), switches: def.switches }
  }
  const measures: Measure[] = [
    m('stuck-shown', stuck.size, stuckOn.size, stuck, stuckOn),
    m('views-disagree', views.size, viewsOn.size, views, viewsOn, 'with jobs.readers on every view draws the record, so only an unexplained difference is left'),
    m('timeline-gaps', gaps.size, gaps.size, gaps),
    m('not-a-decision', cardCount, null, cards, undefined, 'which cards reach you is Stage 6’s card desk (tools.cardDesk, tools.ownerWord)'),
    m('wont-let-me', wont, null, new Jobs(), undefined, 'tools.ownerWord on settles each of these with no card'),
    m('new-copy', copies.size, copiesOn.size, copies, copiesOn),
    m('plan-no-reason', planCount, planOn, plans, undefined, 'with jobs.plans on, job_plan always gives its reason and a helper’s re-plan asks for one')
  ]
  const seen = { starts: 0, waits: 0, pickUps: 0, endings: 0, planChanges: 0 }
  for (const w of active) {
    for (const e of w.timeline) {
      if (e.imported || !inWindow(e.at, from, to)) continue
      if (e.kind === 'agent.started') seen.starts++
      else if (e.kind === 'wait.began') seen.waits++
      else if (e.kind === 'picking-back-up' || e.kind === 'carried-on') seen.pickUps++
      else if (e.kind === 'ending.decided') seen.endings++
      else if (isPlanChange(e)) seen.planChanges++
    }
  }
  return {
    schema: WEEKLY_SCHEMA,
    from: new Date(from).toISOString(),
    to: new Date(to).toISOString(),
    at: new Date(now).toISOString(),
    ...(to > now ? { partial: true } : {}),
    jobsActive: active.length,
    atZero: measures.filter((x) => x.count === 0).length,
    atZeroWithOn: measures.filter((x) => (x.withOn ?? x.count) === 0).length,
    measures,
    seen,
    read: { jobs: i.jobs.length, shadowLines: i.shadowLines.length, toolsLines: i.toolsLines.length, problems: (i.problems ?? []).slice(0, 20) }
  }
}

// ---- in plain words ----

const day = (iso: string): string => {
  const d = new Date(iso)
  return `${d.getUTCDate()} ${['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][d.getUTCMonth()]} ${d.getUTCFullYear()}`
}
export const weekWords = (r: Pick<WeeklyReport, 'from' | 'to'>): string => `${day(r.from)} – ${day(new Date(Date.parse(r.to) - 1).toISOString())}`

// The jobs behind a count, by project: "J12, J40 (Evani.App)". `names` gives a project's name when known.
export function jobsWords(jobs: readonly JobRef[], names: (projectId: string) => string = (p) => p.slice(0, 8)): string {
  const by = new Map<string, string[]>()
  for (const j of jobs) by.set(j.projectId, [...(by.get(j.projectId) ?? []), j.job])
  return [...by].map(([p, js]) => `${js.join(', ')} (${names(p)})`).join('; ')
}

// The report as a short plain page (Markdown): what each count means, its number and the jobs behind it.
export function weeklyWords(r: WeeklyReport, names?: (projectId: string) => string): string {
  const out = [`# How we'll know: ${weekWords(r)}${r.partial ? ' (so far)' : ''}`, '', `Target: every count at zero. ${r.atZero} of 7 at zero this week; ${r.atZeroWithOn} of 7 with the new job record's answers. ${r.jobsActive} job${r.jobsActive === 1 ? '' : 's'} had something happen.`, '']
  r.measures.forEach((x, n) => {
    const on = x.withOn === null ? '' : x.withOn === x.count ? '' : ` (with the new record: ${x.withOn})`
    out.push(`${n + 1}. ${x.title}: **${x.count}**${on}`)
    if (x.jobs.length) out.push(`   - ${jobsWords(x.jobs, names)}`)
    if (x.onJobs?.length) out.push(`   - with the new record: ${jobsWords(x.onJobs, names)}`)
    if (x.note) out.push(`   - ${x.note}`)
  })
  if (r.read.problems.length) out.push('', `Couldn't read everything: ${r.read.problems.slice(0, 5).join('; ')}`)
  return out.join('\n') + '\n'
}
