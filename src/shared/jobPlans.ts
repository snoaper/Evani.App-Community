// Living plans on the timeline (docs/refactor/stage5-job-core.md 6 and 10.4, step S6).
//
//   - The job's timeline in plain words (timelineLines): every entry of the one job record (S0–S5) as one line the
//     owner can read: when, who (you, the orchestrator, a helper, Evani.App) and one sentence, with a plan change's
//     reason under it. Each line has a kind (started, plan, step, waiting, decision, picked up, paused, ending, outward,
//     note) so the Threads tab can mark it. A waiting line never shows a word a waiting job can't show (S2's rule).
//   - The orchestrator's job_plan (planEvents): it lays out a job's plan (its tasks, in order, which waits for which,
//     each task's own criteria) and changes it with a reason (add, drop, replace, split, reorder, edit). Every change is
//     a plan.changed entry with who and why; a dropped task ends "Stopped · dropped: <reason>", never Failed; progress
//     counts against the current plan. No question to the owner, except a change to what the owner gets
//     (changes_what_you_get) or one that spends, publishes, installs, deletes or uses a key: then the owner's answered
//     decision card is needed first (owner_ok), checked by its id. A follow-up message of the owner's that asked for the
//     change (owner_asked) is filed under the job by its id and the change is theirs (CHAT-024).
//   - A helper's re-plan (replanOf): a new plan with a reason keeps every finished milestone (by label; finished ones it
//     leaves out stay in front), so the bar never goes backwards, and goes on the timeline with the reason (THREADS-054).
//   - No "blocked" milestone state (design 6): plan_update offers done, active and skipped; an older prompt that still
//     sends "blocked" is read as the orchestrator helping, with its why sent to the orchestrator as the helper's own
//     request (THREADS-065: not a check-in).
//
// Behind Stage 2's switch jobs.plans (src/shared/featureFlags.ts): off (today: helpers' bars only), shadow (the
// default until proven: every line worked out and checked in the main process, nothing shown, no new tool) or on.
// Pure (no Electron, no files). Tests: tests/jobPlans.test.mjs.

import { isEnded, jobNo, STATE_WORDS, taskNo, type Actor, type Job, type JobEvent, type MilestoneMark, type Task, type TimelineEntry } from './jobCore'
import { forbiddenIn } from './jobWaits'
import { labelKey, mergeCarriedPlan } from './planCarry'
import { PLAN_MAX, PLAN_MIN, type MilestonePlan } from './milestones'

export const PLANS_SWITCH = 'jobs.plans'
export type PlansMode = 'off' | 'shadow' | 'on'

const clip = (s: unknown, n: number): string => {
  const t = String(s ?? '').replace(/\s+/g, ' ').trim()
  return t.length > n ? `${t.slice(0, n - 1).trimEnd()}…` : t
}
const quote = (s: unknown, n = 120): string => `“${clip(s, n)}”`

// ---- The timeline in plain words ----

export type LineKind = 'start' | 'plan' | 'step' | 'wait' | 'decision' | 'resume' | 'pause' | 'end' | 'outward' | 'note'
export const LINE_KINDS: readonly LineKind[] = ['start', 'plan', 'step', 'wait', 'decision', 'resume', 'pause', 'end', 'outward', 'note']
// What each kind of line is, for its mark's tooltip.
export const LINE_KIND_WORDS: Record<LineKind, string> = {
  start: 'Started', plan: 'The plan', step: 'A step', wait: 'Waiting', decision: 'A decision', resume: 'Picked up',
  pause: 'Paused', end: 'How it ended', outward: 'Left the PC (published, sent or installed)', note: 'A note'
}

export interface TimelineLine {
  seq: number
  at: number
  kind: LineKind
  who: string // "You", "Orchestrator", "Helper · T2", "Evani.App"
  whoTip?: string // the helper's worker, when the line is a helper's
  text: string // one plain sentence
  why?: string // a plan change's reason
  task?: string // "T2" when the line is about one task of the job
  earlier?: true // copied in from the records Evani.App kept before the job record existed
}

// What the Threads tab asks for (jobs:timeline) and gets: the row's job by its id, its request or a run of it.
export interface TimelineRef { jobId?: string; requestId?: string; runIds?: readonly string[] }
export interface TimelineAnswer {
  mode: PlansMode
  jobId?: string
  no?: string // "J12"
  seq?: number
  total?: number // every entry of the job's timeline
  summary?: string // one line for the closed timeline
  lines: TimelineLine[]
}

// The cards that let a step leave the PC (src/shared/jobResume.ts OUTWARD_SOURCES).
const OUTWARD_SOURCES: ReadonlySet<string> = new Set(['publish', 'xpost', 'mail', 'evani', 'build', 'restart', 'modeluse'])

export function whoOf(by: Actor | string, task?: string): { who: string; tip?: string } {
  if (by === 'owner') return { who: 'You' }
  if (by === 'orchestrator') return { who: 'Orchestrator' }
  if (by === 'evani') return { who: 'Evani.App' }
  if (typeof by === 'string' && by.startsWith('helper:')) return { who: task ? `Helper · ${task}` : 'Helper', tip: `Helper: ${clip(by.slice(7), 60)}` }
  return { who: clip(by, 40) || 'Evani.App' }
}

const STAGE_WORDS: Record<string, Record<string, string>> = {
  research: { pending: 'research to pick', picked: 'research picked', done: 'research picked', skipped: 'no research' },
  concept: { pending: 'a concept for you to approve', approved: 'concept approved', done: 'concept approved', changes: 'concept being changed', skipped: 'no concept' },
  review: { due: 'shared review due', reviewing: 'shared review running', passed: 'shared review passed', capped: 'shared review done (its rounds used)', nothing: 'nothing to review', 'not-run': 'not reviewed yet' }
}
function stagesText(stages: Record<string, unknown> | undefined): string {
  const parts = Object.entries(stages ?? {}).filter(([, v]) => typeof v === 'string' && v).map(([k, v]) => STAGE_WORDS[k]?.[String(v)] ?? `${k} ${String(v)}`)
  return parts.length ? `Its stages: ${parts.join(', ')}` : 'Its stages: none'
}
const stepsText = (m: readonly MilestoneMark[]): string => m.map((x, i) => `${i + 1} ${clip(x.label, 48)}`).join(' · ')

function kindOf(e: TimelineEntry, cardSource: (id: string) => string | undefined): LineKind {
  const d = e.data ?? {}
  const card = typeof d.cardId === 'string' ? d.cardId : undefined
  switch (e.kind) {
    case 'job.opened': case 'request.added': case 'request.read': return 'start'
    case 'task.queued': case 'plan.laid-out': case 'plan.changed': case 'request.revised': return 'plan'
    case 'agent.started': return /^Resumed\b/.test(e.text) ? 'resume' : 'start'
    case 'agent.ended': case 'milestone.done': case 'check.ran': case 'review.round': case 'report.arrived': return 'step'
    case 'wait.began': return 'wait'
    case 'wait.ended': case 'resumed': case 'picking-back-up': case 'carried-on': case 'app.restarted': case 'handed-over':
    case 'account.moved': case 'orchestrator.helping': case 'sent-back': return 'resume'
    case 'paused': return 'pause'
    case 'owner.answered': return card && OUTWARD_SOURCES.has(cardSource(card) ?? '') && d.state === 'answered' ? 'outward' : 'decision'
    case 'owner.instruction': return 'decision'
    case 'ending.decided': case 'ending.corrected': case 'archived': case 'restored': case 'look.changed': return 'end'
    case 'files.accepted': return 'outward'
    case 'imported': return card ? (OUTWARD_SOURCES.has(String(d.source ?? '')) ? 'outward' : 'decision') : 'note'
    default: return 'note'
  }
}

// A wait's line, never with a word a waiting job can't show (S2): a card that quotes one reads "your decision".
function safeWaitText(text: string): string {
  if (!forbiddenIn(text).length) return text
  return /^Waiting for you/i.test(text) ? 'Waiting for you: your decision' : 'Waiting'
}

// The sentence of one entry, in plain words (the entry's own sentence, made plainer where the record's words are
// bookkeeping: a list of steps instead of a count, a stage's words instead of its key).
function textOf(e: TimelineEntry): string {
  const d = e.data ?? {}
  if ((e.kind === 'plan.laid-out' || e.kind === 'plan.changed') && !d.tasks && !d.dropped && !d.edits && d.stages && !Array.isArray(d.milestones)) return stagesText(d.stages)
  if (e.kind === 'plan.laid-out' && Array.isArray(d.milestones) && !d.tasks) return `Planned ${d.milestones.length} step${d.milestones.length === 1 ? '' : 's'}: ${stepsText(d.milestones)}`
  if (e.kind === 'plan.changed' && Array.isArray(d.milestones) && !d.tasks && /^Changed its plan/.test(e.text)) return `Changed its plan to ${d.milestones.length} step${d.milestones.length === 1 ? '' : 's'}: ${stepsText(d.milestones)}`
  if (e.kind === 'wait.began') return safeWaitText(e.text)
  if (e.kind === 'check-in') return plainCheckIn(e.text)
  return e.text
}

// Today's watchers' own notes (the repair ladder's, copied onto the timeline while the old paths still run) use words a
// job never shows: "In Pending action: blocked", "the orchestrator's attempt 2 of 2", "was marked blocked". On the
// timeline they read plainly; the record keeps their words (Stage 5 S8: the owner's "helpers never show 'blocked' to the
// human"). A real failure may still say failed.
export function plainCheckIn(text: string): string {
  const hits = (s: string): string[] => forbiddenIn(s.replace(/-/g, ' ')).filter((w) => w !== 'failed')
  if (!hits(text).length) return text
  const who = /^(Evani\.App|The orchestrator): /.exec(text)
  const by = who ? `${who[1]}: ` : ''
  const rest = who ? text.slice(who[0].length) : text
  if (/^(Recovered|It left Pending action)/i.test(rest)) return `${by}it carried on`
  const step = /^Step (“[^”]+”|"[^"]+") was marked blocked/i.exec(rest)
  if (step && !hits(step[1]).length) return `${by}step ${step[1]} waited`
  const archived = /^Archived \(was needs-help\):\s*(.*)$/i.exec(rest)
  if (archived && !hits(archived[1]).length) return `${by}Archived: ${archived[1]}`
  return `${by}looked in on it`
}

// Every entry of a job's timeline as one line each, oldest first. `job` names its tasks ("T2"); `limit`: the newest n.
export function timelineLines(job: Pick<Job, 'no' | 'tasks'> | null | undefined, entries: readonly TimelineEntry[], limit?: number): TimelineLine[] {
  const sources = new Map<string, string>()
  for (const e of entries) if (e.kind === 'imported' && typeof e.data?.cardId === 'string' && typeof e.data?.source === 'string') sources.set(e.data.cardId, e.data.source)
  const taskOf = new Map((job?.tasks ?? []).map((t) => [t.id, `T${t.no}`]))
  const many = (job?.tasks?.length ?? 0) > 1
  const list = [...entries].sort((a, b) => a.seq - b.seq)
  const kept = limit && list.length > limit ? list.slice(-limit) : list
  return kept.map((e) => {
    const task = e.taskId ? taskOf.get(e.taskId) : undefined
    const w = whoOf(e.by, many ? task : undefined)
    const why = typeof e.data?.why === 'string' && (e.kind === 'plan.changed' || e.kind === 'plan.laid-out') ? clip(e.data.why, 300) : undefined
    return {
      seq: e.seq, at: e.at, kind: kindOf(e, (id) => sources.get(id)), who: w.who, ...(w.tip ? { whoTip: w.tip } : {}),
      text: clip(textOf(e), 600), ...(why ? { why } : {}), ...(task && many ? { task } : {}), ...(e.imported ? { earlier: true as const } : {})
    }
  })
}

// The words a timeline line may never hold while it is a wait (checked by the shadow and the tests).
export function lineProblems(lines: readonly TimelineLine[]): string[] {
  const out: string[] = []
  for (const l of lines) {
    if (l.kind === 'wait' && forbiddenIn(l.text).length) out.push(`a waiting line shows "${forbiddenIn(l.text)[0]}"`)
    if (!l.text.trim()) out.push('an empty line')
  }
  return out
}

// A line's time as the owner reads it: "14:02" today, "Tue 14:02" this week, "28 Oct 14:02" before; the full date and
// time for its tooltip. Local time, 24-hour clock, the same on every screen.
const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
export function lineTime(at: number, now: number): { short: string; full: string } {
  const d = new Date(at)
  const n = new Date(now)
  const two = (x: number) => String(x).padStart(2, '0')
  const hm = `${two(d.getHours())}:${two(d.getMinutes())}`
  const sameDay = d.getFullYear() === n.getFullYear() && d.getMonth() === n.getMonth() && d.getDate() === n.getDate()
  const days = (now - at) / 86_400_000
  const short = sameDay ? hm : days < 6 && days >= 0 ? `${DAYS[d.getDay()]} ${hm}` : `${d.getDate()} ${MONTHS[d.getMonth()]} ${hm}`
  return { short, full: `${DAYS[d.getDay()]} ${d.getDate()} ${MONTHS[d.getMonth()]} ${d.getFullYear()}, ${hm}` }
}

// One line for a closed timeline: how many entries and the newest one's words.
export function timelineSummary(lines: readonly TimelineLine[], total = lines.length): string {
  const last = lines[lines.length - 1]
  return last ? `${total} event${total === 1 ? '' : 's'} · ${last.text}` : 'No events yet'
}

// ---- job_plan: the orchestrator lays out and changes a job's plan ----

export const JOB_PLAN_NAME = 'job_plan'
export const JOB_PLAN_DESCRIPTION =
  "Lay out or change a job's plan (its tasks in order; the owner sees it on the job's timeline). " +
  'Every change needs a one-line reason and needs no question to the user, except a change to what the user gets (changes_what_you_get) ' +
  "or one that " + PLAN_TOUCHES + ": those need the user's answered decision card first (owner_ok). " +
  "Start each task's helper with the line \"Task: J12·T2\" (or the task field) so its work lands on that task."

export const CHANGE_KINDS = ['add', 'drop', 'replace', 'split', 'reorder', 'edit'] as const
export type ChangeKind = (typeof CHANGE_KINDS)[number]
export const OWNER_TOUCHES = ['spending', 'publishing', 'installing', 'deleting', 'key'] as const

export interface JobPlanTaskIn { title?: string; task?: string; after?: string[]; criteria?: string[] }
export interface JobPlanChangeIn { do: ChangeKind; task?: string; title?: string; titles?: string[]; order?: string[]; after?: string[]; criteria?: string[] }
export interface JobPlanArgs {
  job: string
  tasks?: JobPlanTaskIn[]
  changes?: JobPlanChangeIn[]
  reason?: string
  changes_what_you_get?: boolean
  touches?: string[]
  owner_ok?: string
  owner_asked?: boolean
}

export interface PlanContext {
  at: number
  projectId: string
  derive(prefix: 't', ...parts: string[]): string // the store's derived ids (src/main/jobBridgeCore.ts derivedId)
  // The owner's answered decision card by its id (this project's, answered Yes or with words; never a No): its words.
  ownerAnswer?(cardId: string): { ok: true; words: string } | { ok: false; why: string }
  // The request this turn of the orchestrator's works on (by id, from the turn's binding), with the owner's words, and
  // whether it already has a job of its own.
  turnRequest?: { submissionId: string; words: string; at: number; ownJob: boolean } | null
}

export type PlanOutcome =
  | { ok: true; events: JobEvent[]; summary: string; tasks: { no: string; title: string; id: string }[] }
  | { ok: false; error: string }
  | { ok: false; needsOwner: string }

// The planned task's root key: a planned task's id is derived from it the way a started task's is from its first
// helper (src/shared/startPacket.ts make), so a start naming "J12·T2" lands on it (src/main/jobShadow.ts taskByNo).
export const plannedRoot = (jobId: string, no: number): string => `plan:${jobId}:${no}`

function resolveTask(job: Job, ref: string | undefined, extra: readonly Task[] = []): Task | undefined {
  const r = String(ref ?? '').trim()
  if (!r) return undefined
  const all = [...job.tasks, ...extra]
  const m = /^(?:J\d+\s*[·./]\s*)?T(\d+)$/i.exec(r)
  if (m) return all.find((t) => t.no === Number(m[1]))
  return all.find((t) => t.id === r) ?? all.find((t) => t.agents.some((a) => a.id === r)) ?? all.find((t) => labelKey(t.title) === labelKey(r))
}

const cleanList = (v: unknown, n: number, len: number): string[] => (Array.isArray(v) ? v.map((x) => clip(x, len)).filter(Boolean).slice(0, n) : [])

// The events one job_plan call records on the job (or why it can't, or that it needs the owner's OK first).
export function planEvents(job: Job, args: JobPlanArgs, ctx: PlanContext): PlanOutcome {
  const tasksIn = Array.isArray(args.tasks) ? args.tasks.slice(0, 30) : undefined
  const changes = Array.isArray(args.changes) ? args.changes.slice(0, 30) : []
  if (!tasksIn?.length && !changes.length) return { ok: false, error: 'Send tasks (the plan, in order) or changes (add, drop, replace, split, reorder, edit).' }
  const reason = clip(args.reason, 300)
  const firstLayOut = !!tasksIn?.length && !changes.length && !hasOrchestratorPlan(job)
  if (!firstLayOut && reason.length < 3) return { ok: false, error: 'A plan change needs a reason: one plain line on why (it goes on the job’s timeline).' }
  // Only a change to what the owner gets, or a real decision, needs the owner (THREADS-068, WORKERS-039, GOAL-013).
  const touches = cleanList(args.touches, 5, 20).filter((t) => (OWNER_TOUCHES as readonly string[]).includes(t))
  const needsOwner = !!args.changes_what_you_get || touches.length > 0
  let ownerOk: { cardId: string; words: string } | undefined
  if (needsOwner) {
    const what = args.changes_what_you_get ? 'changes what the user gets' : `touches ${touches.join(', ')}`
    if (!args.owner_ok) return { ok: false, needsOwner: `This change ${what}, so it needs the user's OK first: raise one decision card with ask_user (say what changes and why, with your recommendation), and once they answer Yes call job_plan again with owner_ok set to that card's id. Nothing is changed until then.` }
    const ans = ctx.ownerAnswer?.(String(args.owner_ok)) ?? { ok: false as const, why: 'that card could not be checked' }
    if (!ans.ok) return { ok: false, error: `owner_ok: ${ans.why}. Nothing was changed.` }
    ownerOk = { cardId: String(args.owner_ok), words: ans.words }
  }
  // The owner's own follow-up message (this turn's request, by id): filed under the job, the change is theirs.
  const turn = args.owner_asked ? ctx.turnRequest ?? null : null
  if (args.owner_asked && !turn) return { ok: false, error: 'owner_asked: this turn has no message of the user’s to file under the job. Send the change without owner_asked.' }
  const followUp = turn && !job.requests.some((r) => r.submissionId === turn.submissionId) ? turn : null
  if (followUp?.ownJob) return { ok: false, error: 'owner_asked: that message of the user’s already has a job of its own; change that job instead.' }
  const by: Actor = turn ? 'owner' : 'orchestrator'

  const events: JobEvent[] = []
  const at = ctx.at
  const added: Task[] = []
  let nextNo = Math.max(0, ...job.tasks.map((t) => t.no)) + 1
  const dropped: { taskId: string; why: string }[] = []
  const edits: { taskId: string; title?: string; criteria?: string[]; after?: string[] }[] = []
  const said: string[] = []
  const live = (t: Task) => job.plan.tasks.includes(t.id) && !t.dropped
  let order = job.tasks.filter(live).map((t) => t.id)

  const afterIds = (refs: unknown): string[] => cleanList(refs, 10, 200).map((r) => resolveTask(job, r, added)?.id).filter((x): x is string => !!x)
  const add = (title: string, o: { after?: unknown; criteria?: unknown; at?: number } = {}): Task | string => {
    const t = clip(title, 200)
    if (!t) return 'a task needs a short title'
    const no = nextNo++
    const id = ctx.derive('t', ctx.projectId, plannedRoot(job.id, no))
    const task = { id, no, title: t, after: afterIds(o.after), criteria: cleanList(o.criteria, 20, 300) }
    events.push({ kind: 'task.queued', at, by, jobId: job.id, text: `Task ${no} planned: ${quote(t, 160)}`, data: { task: { ...task, root: plannedRoot(job.id, no), worker: '' } } })
    const placed: Task = { id, no, title: t, state: 'queued', reason: '', next: 'orchestrator', worker: '', agents: [], criteria: task.criteria, tries: { pickUps: 0, orchestrator: 0 }, ...(task.after.length ? { after: task.after } : {}) }
    added.push(placed)
    if (o.at !== undefined && o.at >= 0) order.splice(o.at, 0, id)
    else order.push(id)
    return placed
  }
  const drop = (t: Task, why: string): void => {
    dropped.push({ taskId: t.id, why })
    order = order.filter((id) => id !== t.id)
  }
  const label = (t: Task) => `T${t.no} ${quote(t.title, 80)}`

  if (tasksIn?.length) {
    // The plan in order. Entries naming a task (task: "T1") keep it (a new title edits it); the others are new
    // tasks. Started tasks it leaves out stay in the plan (drop one with a change and a reason); queued tasks a
    // re-plan leaves out are dropped with its reason.
    const kept: string[] = []
    for (const item of tasksIn) {
      const existing = item.task ? resolveTask(job, item.task) : undefined
      if (item.task && !existing) return { ok: false, error: `No task ${clip(item.task, 40)} in ${jobNo(job.no)}: name a task as T1, T2 … (list_threads shows them), or leave task out to add a new one.` }
      if (existing) {
        kept.push(existing.id)
        const edit: (typeof edits)[number] = { taskId: existing.id }
        if (item.title && clip(item.title, 200) !== existing.title) edit.title = clip(item.title, 200)
        if (Array.isArray(item.criteria)) edit.criteria = cleanList(item.criteria, 20, 300)
        if (Array.isArray(item.after)) edit.after = afterIds(item.after)
        if (Object.keys(edit).length > 1) edits.push(edit)
      } else {
        const t = add(String(item.title ?? ''), { after: item.after, criteria: item.criteria })
        if (typeof t === 'string') return { ok: false, error: t }
        kept.push(t.id)
      }
    }
    const started: string[] = []
    for (const t of job.tasks.filter(live)) {
      if (kept.includes(t.id)) continue
      if (t.agents.length || t.state !== 'queued') started.push(t.id) // a started task is never dropped by leaving it out
      else drop(t, reason || 'left out of the new plan')
    }
    order = [...new Set([...started, ...kept])]
    said.push(firstLayOut ? `Laid out the plan: ${order.map((id) => { const t = [...job.tasks, ...added].find((x) => x.id === id)!; return label(t) }).join(', ')}` : `Re-planned: ${order.length} task${order.length === 1 ? '' : 's'}`)
  }

  for (const c of changes) {
    const kind = c?.do
    if (!(CHANGE_KINDS as readonly string[]).includes(String(kind))) return { ok: false, error: `Each change is one of ${CHANGE_KINDS.join(', ')}.` }
    const target = c.task ? resolveTask(job, c.task, added) : undefined
    if (['drop', 'replace', 'split', 'edit'].includes(kind) && !target) return { ok: false, error: `${kind}: name the task (T1, T2 …) of ${jobNo(job.no)}.` }
    if (target && dropped.some((d) => d.taskId === target.id)) return { ok: false, error: `T${target.no} is already dropped in this change.` }
    // A task already dropped, or one that already ended, isn't dropped, replaced, split or edited again: a redo is a new task.
    if (target && kind !== 'add' && kind !== 'reorder') {
      if (target.dropped) return { ok: false, error: `T${target.no} was already dropped from the plan (${clip(target.dropped, 80)}).` }
      if (kind !== 'edit' && isEnded(target.state)) return { ok: false, error: `T${target.no} has already ended (${STATE_WORDS[target.state]}); to do it again, add a new task.` }
    }
    switch (kind) {
      case 'add': {
        const t = add(String(c.title ?? ''), { after: c.after, criteria: c.criteria })
        if (typeof t === 'string') return { ok: false, error: `add: ${t}` }
        said.push(`added ${label(t)}`)
        break
      }
      case 'drop':
        drop(target!, reason)
        said.push(`dropped ${label(target!)}`)
        break
      case 'replace': {
        const place = order.indexOf(target!.id)
        drop(target!, `replaced: ${reason}`)
        const t = add(String(c.title ?? ''), { after: c.after ?? target!.after, criteria: c.criteria ?? target!.criteria, at: place })
        if (typeof t === 'string') return { ok: false, error: `replace: ${t}` }
        dropped[dropped.length - 1].why = `replaced by T${t.no}: ${reason}`
        said.push(`replaced ${label(target!)} with ${label(t)}`)
        break
      }
      case 'split': {
        const titles = cleanList(c.titles, 7, 200)
        if (titles.length < 2) return { ok: false, error: 'split: send titles, two or more new tasks.' }
        let place = order.indexOf(target!.id)
        drop(target!, reason)
        const made: Task[] = []
        for (const title of titles) {
          const t = add(title, { after: target!.after, at: place < 0 ? undefined : place++ })
          if (typeof t === 'string') return { ok: false, error: `split: ${t}` }
          made.push(t)
        }
        dropped[dropped.length - 1].why = `split into ${made.map((t) => `T${t.no}`).join(', ')}: ${reason}`
        said.push(`split ${label(target!)} into ${made.map(label).join(', ')}`)
        break
      }
      case 'reorder': {
        const ids = cleanList(c.order, 30, 200).map((r) => resolveTask(job, r, added)?.id).filter((x): x is string => !!x && order.includes(x))
        if (!ids.length) return { ok: false, error: 'reorder: send order, the tasks (T1, T2 …) in their new order.' }
        order = [...new Set([...ids, ...order])]
        said.push(`new order: ${order.map((id) => `T${[...job.tasks, ...added].find((t) => t.id === id)!.no}`).join(', ')}`)
        break
      }
      case 'edit': {
        const edit: (typeof edits)[number] = { taskId: target!.id }
        if (c.title) edit.title = clip(c.title, 200)
        if (Array.isArray(c.criteria)) edit.criteria = cleanList(c.criteria, 20, 300)
        if (Array.isArray(c.after)) edit.after = afterIds(c.after)
        if (Object.keys(edit).length < 2) return { ok: false, error: 'edit: send a new title, criteria or after.' }
        edits.push(edit)
        said.push(`changed ${label(target!)}${edit.title ? ` to ${quote(edit.title, 80)}` : ''}`)
        break
      }
    }
  }

  if (followUp) events.unshift({ kind: 'request.added', at, by: 'owner', jobId: job.id, text: `You asked: ${quote(followUp.words, 200)}`, data: { request: { submissionId: followUp.submissionId, at: followUp.at, words: clip(followUp.words, 4000) } } })
  const head = said.join('; ')
  const sentence = (by === 'owner' ? `Changed after your message${turn ? ` ${quote(turn.words, 100)}` : ''}: ${head}` : head.charAt(0).toUpperCase() + head.slice(1))
    + (ownerOk ? ` (you said ${quote(ownerOk.words, 60)})` : '')
  events.push({
    kind: firstLayOut ? 'plan.laid-out' : 'plan.changed', at, by, jobId: job.id, text: clip(sentence, 600),
    data: {
      tasks: order, ...(dropped.length ? { dropped } : {}), ...(edits.length ? { edits } : {}), ...(reason ? { why: reason } : {}), planBy: 'orchestrator',
      ...(args.changes_what_you_get ? { changesWhatYouGet: true } : {}), ...(touches.length ? { touches } : {}),
      ...(ownerOk ? { cardId: ownerOk.cardId, ownerOk: true } : {}), ...(turn ? { request: turn.submissionId } : {})
    }
  })
  const all = [...job.tasks, ...added]
  return {
    ok: true, events, summary: clip(sentence, 400),
    tasks: order.map((id) => all.find((t) => t.id === id)!).map((t) => ({ no: taskNo(job.no, t.no), title: t.title, id: t.id }))
  }
}

// Whether the orchestrator has laid out this job's plan already (a plan entry of its own on the record).
export function hasOrchestratorPlan(job: Pick<Job, 'plan'>): boolean {
  return job.plan.by === 'orchestrator'
}

// The job_plan answer for the orchestrator, in plain words.
export function planAnswer(job: Job, out: Extract<PlanOutcome, { ok: true }>): string {
  return `Recorded on ${jobNo(job.no)}'s timeline: ${out.summary}. Its plan now: ${out.tasks.map((t) => `${t.no} ${quote(t.title, 80)}`).join('; ')}. ` +
    "No need to ask the user about it. Start each planned task's helper with \"Task: <its number>\" on the brief's first lines (or the task field), so its work lands on that task."
}

// ---- A helper's re-plan keeps its finished milestones (THREADS-054, WORKERS-039) ----

export interface Replan { plan: MilestonePlan; offset: number; same: boolean; kept: number }
// `current` (its bar now) and `submitted` (the plan it sent): the new bar, finished milestones kept by label (finished
// ones it leaves out stay in front, so the bar never goes backwards), with the reason on it.
export function replanOf(current: MilestonePlan, submitted: MilestonePlan, why: string, at: number): Replan {
  const merge = mergeCarriedPlan(current, submitted)
  const kept = merge.plan.milestones.filter((m) => m.state === 'done' || m.state === 'skipped').length
  const reason = clip(why, 300)
  return { plan: merge.same ? current : { ...merge.plan, ...(reason ? { change: { at, why: reason } } : {}) }, offset: merge.offset, same: merge.same, kept }
}

// The timeline sentence of a helper's re-plan.
export function replanText(before: MilestonePlan, after: MilestonePlan, kept: number): string {
  const n = after.milestones.length
  return `Changed its plan from ${before.milestones.length} to ${n} step${n === 1 ? '' : 's'}${kept ? ` (${kept} finished kept)` : ''}: ${after.milestones.map((m, i) => `${i + 1} ${clip(m.label, 48)}`).join(' · ')}`
}

// ---- The plan tools' words with the switch on ----

export const SUBMIT_PLAN_DESCRIPTION_LIVING = `Plan your own work on your thread: ${PLAN_MIN}-${PLAN_MAX} milestones. Workers: call first; to change your plan later, call it again with the new milestones and a reason (finished ones stay finished). Orchestrators: use job_plan.`
export const PLAN_UPDATE_DESCRIPTION_LIVING = 'Mark milestone `step` (from 1) done, active or skipped. Only at milestone boundaries. A step you can’t do as planned: re-plan (submit_plan with a reason) or ask_orchestrator.'
export const UPDATE_STATES_LIVING = ['done', 'active', 'skipped'] as const

import { WORKER_PLAN_NOTE_LIVING } from './bible/work' // words: the Evani Bible
export { WORKER_PLAN_NOTE_LIVING }
import { ORCHESTRATOR_PLAN_NOTE_LIVING } from './bible/orchestration' // words: the Evani Bible
import { PLAN_TOUCHES } from './bible/orchestration' // words: the Evani Bible
import { WAIT_RECORDED } from './bible/work' // words: the Evani Bible
export { ORCHESTRATOR_PLAN_NOTE_LIVING }

// An older prompt or engine still sent "blocked" (design 6): read as the orchestrator helping; its why goes to the
// orchestrator as the helper's own request.
export function blockedAnswer(step: number, why: string): string {
  return `Step ${step} isn't marked blocked: steps are done, active or skipped. ${why ? 'Your words went to the orchestrator as your own request; ' : ''}keep working on what you can, or re-plan with submit_plan and a reason. A wait ${WAIT_RECORDED}.`
}
export const blockedRequest = (task: string, step: number, label: string, why: string): string =>
  `My step ${step} (${clip(label, 60)}) of “${clip(task, 100)}” can't go on as planned: ${clip(why || 'no reason given', 300)}. What should I do: carry on another way, change the plan, or wait?`

// ---- The shadow: what "on" would show, checked over real jobs (nothing shown) ----

export interface PlansShadow { jobs: number; lines: number; planChanges: number; withReason: number; problems: string[] }
export function plansShadowOf(jobs: readonly Pick<Job, 'id' | 'no' | 'tasks'>[], timelineOf: (jobId: string) => readonly TimelineEntry[]): PlansShadow {
  return addPlanShadows(jobs.map((j) => planShadowOfJob(j, timelineOf(j.id))))
}
// One job's share of the shadow's look (kept by the job's seq between passes: src/main/jobPlansCore.ts).
export interface JobPlanShadow { lines: number; planChanges: number; withReason: number; problems: string[] }
export function planShadowOfJob(j: Pick<Job, 'id' | 'no' | 'tasks'>, entries: readonly TimelineEntry[]): JobPlanShadow {
  const lines = timelineLines(j, entries)
  const out: JobPlanShadow = { lines: lines.length, planChanges: 0, withReason: 0, problems: [] }
  for (const l of lines) if (l.kind === 'plan' && /^Changed|^Re-planned|^Dropped|^Added|^Replaced|^Split|^New order/i.test(l.text)) { out.planChanges++; if (l.why) out.withReason++ }
  for (const p of lineProblems(lines)) if (out.problems.length < 20) out.problems.push(`${jobNo(j.no)}: ${p}`)
  return out
}
export function addPlanShadows(parts: readonly JobPlanShadow[]): PlansShadow {
  const out: PlansShadow = { jobs: 0, lines: 0, planChanges: 0, withReason: 0, problems: [] }
  for (const s of parts) {
    out.jobs++
    out.lines += s.lines
    out.planChanges += s.planChanges
    out.withReason += s.withReason
    for (const p of s.problems) if (out.problems.length < 20) out.problems.push(p)
  }
  return out
}
