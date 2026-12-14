// Milestone plans: a worker's first step (historical parent plans remain readable)
// (submit_plan; src/main/planControl.ts), shown live as a row of shaped nodes
// on its thread in the Threads tab (MilestoneBar.tsx). One vocabulary for all
// of Evani.App: each milestone type has exactly one shape, and fill says the
// state, so neither depends on colour:
//   hollow   not started          filled   done
//   half     waiting for you      ring     the one it's on now
//   cross    blocked              slash    stopped before it got there
// Plain logic, no Electron or React, so the main process, the window and the
// tests share it (tests/milestones.test.mjs).

// ---- The types and their shapes ----

export const MILESTONE_TYPES = ['research', 'plan', 'build', 'test', 'review', 'fix', 'release', 'other'] as const
export type MilestoneType = (typeof MILESTONE_TYPES)[number]

export interface MilestoneShape {
  name: string // the type in plain words ("Test")
  shape: string // which shape, in words ("triangle")
  d: string // its outline, as an SVG path in a 16x16 box (filled for "done", half for "waiting")
  dot?: { cx: number; cy: number; r: number } // a mark inside it (research's lens)
}

// Hand-drawn geometry (no icon set copied).
export const MILESTONE_SHAPES: Record<MilestoneType, MilestoneShape> = {
  research: { name: 'Research', shape: 'circle with a dot', d: 'M2 8a6 6 0 1 0 12 0a6 6 0 1 0 -12 0Z', dot: { cx: 8, cy: 8, r: 1.7 } },
  plan: { name: 'Plan', shape: 'diamond', d: 'M8 1.3L14.7 8L8 14.7L1.3 8Z' },
  build: { name: 'Build', shape: 'square', d: 'M2.4 2.4H13.6V13.6H2.4Z' },
  test: { name: 'Test', shape: 'triangle', d: 'M8 1.6L14.8 13.9H1.2Z' },
  review: { name: 'Review', shape: 'hexagon', d: 'M4.6 2.1H11.4L14.9 8L11.4 13.9H4.6L1.1 8Z' },
  fix: { name: 'Fix', shape: 'plus', d: 'M5.8 1.6H10.2V5.8H14.4V10.2H10.2V14.4H5.8V10.2H1.6V5.8H5.8Z' },
  release: { name: 'Release', shape: 'star', d: starPath(8, 8.6, 7.4, 3.1) },
  other: { name: 'Step', shape: 'pill', d: 'M5.2 4.4H10.8A3.6 3.6 0 0 1 10.8 11.6H5.2A3.6 3.6 0 0 1 5.2 4.4Z' }
}

function starPath(cx: number, cy: number, outer: number, inner: number): string {
  const points: string[] = []
  for (let i = 0; i < 10; i++) {
    const r = i % 2 ? inner : outer
    const a = -Math.PI / 2 + (i * Math.PI) / 5
    points.push(`${(cx + r * Math.cos(a)).toFixed(2)} ${(cy + r * Math.sin(a)).toFixed(2)}`)
  }
  return `M${points.join('L')}Z`
}

export const shapeOf = (type: MilestoneType): MilestoneShape => MILESTONE_SHAPES[type] ?? MILESTONE_SHAPES.other

// ---- The plan as saved with its thread ----

// What the agent says: still to do, the one it's on, done, blocked, or skipped.
export type MilestoneState = 'todo' | 'active' | 'done' | 'blocked' | 'skipped'

export interface Milestone {
  type: MilestoneType
  label: string // a few plain words ("Check it in both themes")
  state: MilestoneState
  // Only while blocked: the agent's own words on why (plan_update's `why`). Evani.App reads it
  // to tell a block only you can clear from one the orchestrator can fix (src/shared/stepBlock.ts).
  why?: string
  // When it happened, recorded by Evani.App at the plan's one save point (stampMilestones, called by
  // activity.ts setPlan), never by the agent: when the step was begun (first active or blocked), when it
  // was closed (done or skipped), and the thread's tool-call count when it began. Saved with the plan, so
  // they survive a restart and a restore; older plans have none (the bar then spaces their steps evenly).
  startedAt?: number
  doneAt?: number
  startSteps?: number
}

export const WHY_MAX = 300

export interface MilestonePlan {
  milestones: Milestone[]
  // Historical compatibility flag. Never authorizes parent execution or revival.
  independent?: true
  at: number // when it was posted
  updatedAt: number
  // How the agent ended (set by Evani.App, never the agent): 'done' when it finished
  // by itself. Unset while it works; an ended agent without it was stopped.
  outcome?: 'done'
  // Stage 5 S6 (jobs.plans on): the agent's last re-plan and its reason (submit_plan again with a reason); finished
  // milestones stayed finished (src/shared/jobPlans.ts replanOf).
  change?: { at: number; why: string }
}

// The legacy parent slot held execution, never prompt-level coordination. Keep
// its exact unfinished milestones as diagnostics when retiring it from activity.
export type ParentPlanRetirementReason = 'restored' | 'delegated' | 'turn-ended' | 'new-turn' | 'session-ended'
export interface RetiredOrchestratorPlan {
  plan: MilestonePlan
  retiredAt: number
  reason: ParentPlanRetirementReason
}

import { PLAN_MIN, PLAN_MAX } from './bible/names' // words: the Evani Bible
export { PLAN_MIN, PLAN_MAX }
// A plan carried across a handover keeps the milestones done before it in front of the fresh
// worker's own (src/shared/planCarry.ts), so a saved plan may be a little longer.
export const PLAN_STORED_MAX = 10
export const LABEL_MAX = 48

const TYPE_ALIASES: Record<string, MilestoneType> = {
  design: 'plan', explore: 'research', investigate: 'research', read: 'research', implement: 'build', code: 'build', write: 'build',
  check: 'test', verify: 'test', qa: 'test', debug: 'fix', repair: 'fix', ship: 'release', deploy: 'release', publish: 'release', report: 'other'
}

function typeOf(raw: unknown): MilestoneType {
  const t = String(raw ?? '').trim().toLowerCase()
  if ((MILESTONE_TYPES as readonly string[]).includes(t)) return t as MilestoneType
  return TYPE_ALIASES[t] ?? 'other'
}

function labelOf(raw: unknown): string {
  const s = typeof raw === 'string' ? raw.replace(/\s+/g, ' ').trim() : ''
  return s.length > LABEL_MAX ? `${s.slice(0, LABEL_MAX - 1).trimEnd()}…` : s
}

export type PlanResult = { ok: true; plan: MilestonePlan } | { ok: false; error: string }

// submit_plan's input, checked. Anything odd is refused with a short reason the
// agent can fix in one go; nothing here throws.
export function parsePlan(input: unknown, now: number): PlanResult {
  const list = (input as { milestones?: unknown } | null)?.milestones
  if (!Array.isArray(list)) return { ok: false, error: 'Send milestones: a list of {type, label}.' }
  if (list.length < PLAN_MIN || list.length > PLAN_MAX) return { ok: false, error: `Send ${PLAN_MIN} to ${PLAN_MAX} milestones (got ${list.length}).` }
  const milestones: Milestone[] = []
  for (const item of list) {
    if (!item || typeof item !== 'object') return { ok: false, error: 'Each milestone is {type, label}.' }
    const label = labelOf((item as { label?: unknown }).label)
    if (!label) return { ok: false, error: 'Each milestone needs a short label.' }
    milestones.push({ type: typeOf((item as { type?: unknown }).type), label, state: 'todo' })
  }
  milestones[0].state = 'active'
  return { ok: true, plan: { milestones, at: now, updatedAt: now, ...((input as { independent?: unknown }).independent === true ? { independent: true as const } : {}) } }
}

const UPDATE_STATES = ['done', 'active', 'blocked', 'skipped'] as const

// plan_update's input: milestone `step` (from 1) is done, started, blocked or skipped.
// "Done" also closes any earlier ones still open and moves on to the next.
export function applyPlanUpdate(plan: MilestonePlan | undefined, input: unknown, now: number): PlanResult {
  if (!plan) return { ok: false, error: 'No plan yet: call submit_plan first.' }
  const raw = input as { step?: unknown; state?: unknown; why?: unknown } | null
  const step = Number(raw?.step)
  const state = String(raw?.state ?? '') as (typeof UPDATE_STATES)[number]
  if (!Number.isInteger(step) || step < 1 || step > plan.milestones.length) return { ok: false, error: `step is 1 to ${plan.milestones.length}.` }
  if (!UPDATE_STATES.includes(state)) return { ok: false, error: `state is one of ${UPDATE_STATES.join(', ')}.` }
  const i = step - 1
  const milestones = plan.milestones.map((m) => ({ ...m }))
  if (state === 'active') for (const m of milestones) if (m.state === 'active') m.state = 'todo'
  milestones[i].state = state
  const why = state === 'blocked' ? whyOf(raw?.why) : ''
  if (why) milestones[i].why = why
  else delete milestones[i].why
  if (state === 'done' || state === 'skipped') {
    for (let j = 0; j < i; j++) if (milestones[j].state === 'todo' || milestones[j].state === 'active') milestones[j].state = 'done'
    if (!milestones.some((m) => m.state === 'active')) {
      const next = milestones.findIndex((m, j) => j > i && m.state === 'todo')
      if (next >= 0) milestones[next].state = 'active'
    }
  }
  return { ok: true, plan: { ...plan, milestones, updatedAt: now } }
}

function whyOf(raw: unknown): string {
  const s = typeof raw === 'string' ? raw.replace(/\s+/g, ' ').trim() : ''
  return s.length > WHY_MAX ? `${s.slice(0, WHY_MAX - 1).trimEnd()}…` : s
}

// A plan read back from disk or the window: kept only if it still looks right.
export function cleanPlan(raw: unknown): MilestonePlan | undefined {
  const p = raw as MilestonePlan | null
  if (!p || typeof p !== 'object' || !Array.isArray(p.milestones) || !p.milestones.length || p.milestones.length > PLAN_STORED_MAX) return undefined
  const states: readonly string[] = ['todo', 'active', 'done', 'blocked', 'skipped']
  const milestones = p.milestones
    .filter((m) => m && typeof m === 'object')
    .map((m) => {
      const state = (states.includes(m.state) ? m.state : 'todo') as MilestoneState
      const why = state === 'blocked' ? whyOf(m.why) : ''
      return { type: typeOf(m.type), label: labelOf(m.label) || shapeOf(typeOf(m.type)).name, state, ...(why ? { why } : {}), ...stampsOf(m, state) }
    })
  if (!milestones.length) return undefined
  const change = p.change && typeof p.change === 'object' && typeof p.change.why === 'string' && p.change.why.trim() ? { at: Number(p.change.at) || 0, why: whyOf(p.change.why) } : undefined
  return { milestones, at: Number(p.at) || 0, updatedAt: Number(p.updatedAt) || 0, ...(p.independent === true ? { independent: true as const } : {}), ...(p.outcome === 'done' ? { outcome: 'done' as const } : {}), ...(change ? { change } : {}) }
}

// ---- When each milestone happened (the one record the bar's spacing comes from) ----

const stampOk = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v > 0
const stepsOk = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0

// A saved milestone's stamps, kept only when they make sense: a finish time only on a closed step, never
// before its start. Anything else is dropped (the step just has no time then); nothing else is touched.
function stampsOf(m: Partial<Milestone>, state: MilestoneState): Pick<Milestone, 'startedAt' | 'doneAt' | 'startSteps'> {
  const startedAt = stampOk(m.startedAt) ? m.startedAt : undefined
  const closed = state === 'done' || state === 'skipped'
  const doneAt = closed && stampOk(m.doneAt) && (startedAt === undefined || m.doneAt >= startedAt) ? m.doneAt : undefined
  return { ...(startedAt !== undefined ? { startedAt } : {}), ...(doneAt !== undefined ? { doneAt } : {}), ...(stepsOk(m.startSteps) ? { startSteps: Math.round(m.startSteps) } : {}) }
}

const sameMilestone = (a: Milestone, b: Milestone): boolean => a.type === b.type && a.label.trim().toLowerCase() === b.label.trim().toLowerCase()

// The plan about to be saved, with when each milestone began and closed. Called at the plan's one save point
// (activity.ts setPlan) with the plan saved before it, so every path that changes a plan (submit_plan,
// plan_update, a re-plan, a carried plan, a repair) records the same way. A milestone keeps the stamps it
// already had (matched by position, else by type and label, so a re-plan or a carry-on keeps them); a step
// that begins now gets now (and the tool-call count now); one that closes now gets now, and a start if it
// never had one (when the step before it closed, else when the plan began); one opened again loses its
// finish time. Pure: the same inputs give the same plan.
export function stampMilestones(before: MilestonePlan | undefined, next: MilestonePlan, now: number, steps?: number): MilestonePlan {
  const old = before?.milestones ?? []
  const used = new Set<number>()
  const milestones = next.milestones.map((m, i) => {
    const k = old[i] && !used.has(i) && sameMilestone(old[i], m) ? i : old.findIndex((o, j) => !used.has(j) && sameMilestone(o, m))
    if (k >= 0) used.add(k)
    const prior = k >= 0 ? old[k] : undefined
    const out: Milestone = { ...m }
    const startedAt = stampOk(m.startedAt) ? m.startedAt : prior?.startedAt
    const doneAt = stampOk(m.doneAt) ? m.doneAt : prior?.doneAt
    const startSteps = stepsOk(m.startSteps) ? m.startSteps : prior?.startSteps
    if (startedAt !== undefined) out.startedAt = startedAt
    if (doneAt !== undefined) out.doneAt = doneAt
    if (startSteps !== undefined) out.startSteps = startSteps
    const begun = m.state === 'active' || m.state === 'blocked'
    const closed = m.state === 'done' || m.state === 'skipped'
    if ((begun || closed) && out.startedAt === undefined) {
      out.startedAt = begun ? now : undefined
      if (begun && stepsOk(steps)) out.startSteps = steps
    }
    if (closed) out.doneAt ??= now
    else delete out.doneAt
    if (out.startedAt === undefined) delete out.startedAt
    return out
  })
  // A step closed without ever being seen begun: it began when the one before it closed, else when the plan began.
  for (let i = 0; i < milestones.length; i++) {
    const m = milestones[i]
    if (m.doneAt === undefined || m.startedAt !== undefined) continue
    const prev = milestones[i - 1]?.doneAt ?? next.at
    m.startedAt = stampOk(prev) ? Math.min(prev, m.doneAt) : m.doneAt
  }
  return { ...next, milestones }
}

// The recorded times the bar needs, one per milestone (from the saved plan; none for an older plan).
export interface MilestoneTimes {
  startedAt?: number
  doneAt?: number
}
export const timesOf = (plan: MilestonePlan): MilestoneTimes[] => plan.milestones.map((m) => ({ ...(stampOk(m.startedAt) ? { startedAt: m.startedAt } : {}), ...(stampOk(m.doneAt) ? { doneAt: m.doneAt } : {}) }))

// ---- What the bar shows ----

export const NODE_LOOKS = ['todo', 'current', 'done', 'waiting', 'blocked', 'stopped', 'skipped'] as const // every look a node can have (the legend lists each: threadLegend.ts)
export type NodeLook = (typeof NODE_LOOKS)[number]

export interface PlanNode {
  type: MilestoneType
  label: string
  look: NodeLook
  tip: string // "Test — Run the checks — waiting for you"
}

export interface PlanView {
  nodes: PlanNode[]
  // The timeline's connectors: segments[i] is the stretch that leaves node i (the last
  // one runs on to the end of the track), 0 to 1. Done ones are full, the one leaving
  // the node it's on fills with how far along that step roughly is, the rest are empty.
  segments: number[]
  done: number // filled nodes
  total: number
  percent: number // 0-100: how much of the track is filled, so it agrees with the bar
  current: number // index of the node marked as current, or -1
  live: boolean // the agent is working now (the current node pulses)
  summary: string // "2 of 5 done · on Test (waiting for you)"
  phase: string // milestonePhase of the plan: a step hint is shown only on the phase it was noted for (stepHint.ts)
  // When each node's milestone began and closed (stampMilestones), where known: the bar spaces closed steps by
  // how long they really took (src/shared/timelineGeometry.ts). Absent or empty: evenly spaced.
  times?: MilestoneTimes[]
}

export interface PlanContext {
  ended: boolean // the agent isn't working (finished, stopped, or Evani.App restarted)
  paused?: boolean // you paused just this job
  waitingOnUser: boolean // it (or its finished report) waits on you
  committed?: boolean // the thread is committed: no bar
  handedOver?: boolean // it handed over to a fresh worker ("Keep workers lean")
  pace?: PlanPace // what's known about how busy it has been (none: the current segment stays empty)
  // The orchestrator is on its blocked step (src/shared/stepBlock.ts beingFixed): that step
  // looks like a working one, "being fixed", not blocked, until the fix lands or you are asked.
  fixing?: boolean
  // Stage 5 S1 (jobs.waits on): its blocked step is a recorded wait (src/shared/jobWaits.ts): that step reads as
  // waiting, in these words ("Waiting for you · …", "Waiting for usage"), never blocked.
  waitWords?: string
}

// ---- How far along the current milestone is (deterministic: no model, no extra tool calls) ----
//
// The agent only says when a milestone is done, so partway is a rough guess from what
// Evani.App already counts: tool steps since the milestone began, against the average
// steps of the milestones finished so far in this plan (or a sensible default when none
// has finished). Eased, and held below FILL_CAP until the agent marks it done, so the
// bar never claims "finished" before the agent does.

export const FILL_CAP = 0.9
export const DEFAULT_STEPS_PER_MILESTONE = 12
export const DEFAULT_MS_PER_MILESTONE = 3 * 60_000
const MIN_EXPECTED_STEPS = 3
const MIN_EXPECTED_MS = 20_000
// Tool calls the plan's own submit_plan counts as: it is the agent's first step.
const PLAN_CALL_STEPS = 1
const EASE = 1.3

export interface PlanPace {
  now: number // the time to judge by (for an ended thread, when it ended)
  steps?: number // its tool calls so far; unknown (an orchestrator's own plan): judged by time
  startedAt?: number // when the thread began (for estimating when the milestone began)
  // Its tool-call count when the current milestone began, if the window saw that happen.
  // Unset after a reload: then estimated by spreading the steps evenly over the time.
  stepsAtMilestoneStart?: number
}

// Eased share, 0 to FILL_CAP: quick to show life, slower as it passes what's expected,
// never reaching the cap.
export function easedFill(spent: number, expected: number): number {
  if (!(spent > 0) || !(expected > 0)) return 0
  const f = FILL_CAP * (1 - Math.exp((-EASE * spent) / expected))
  return Math.min(FILL_CAP, Math.max(0, Math.round(f * 1000) / 1000))
}

export const countedBefore = (plan: MilestonePlan): number => plan.milestones.filter((m) => m.state === 'done' || m.state === 'skipped').length

// Which milestone the plan is on and how many are closed: the window uses it to notice
// a milestone has just begun (and note the step count then).
export function milestonePhase(plan: MilestonePlan): string {
  let current = plan.milestones.findIndex((m) => m.state === 'active')
  if (current < 0) current = plan.milestones.findIndex((m) => m.state === 'todo')
  return `${current}:${countedBefore(plan)}`
}

export function currentFill(plan: MilestonePlan, pace: PlanPace | undefined): number {
  if (!pace) return 0
  const finished = countedBefore(plan)
  const since = Math.max(0, pace.now - plan.updatedAt)
  if (typeof pace.steps === 'number') {
    let at = pace.stepsAtMilestoneStart
    if (typeof at !== 'number') {
      const life = pace.now - (pace.startedAt ?? plan.at)
      const share = life > 0 ? Math.min(1, Math.max(0, (plan.updatedAt - (pace.startedAt ?? plan.at)) / life)) : 0
      at = Math.round(pace.steps * share)
    }
    at = Math.min(Math.max(0, at), pace.steps)
    // A plan carried on from the worker before (planCarry.ts): its finished milestones took
    // none of these steps, so they say nothing about the pace; the default stands in.
    const average = finished > 0 && at > PLAN_CALL_STEPS ? (at - PLAN_CALL_STEPS) / finished : DEFAULT_STEPS_PER_MILESTONE
    const expected = Math.min(150, Math.max(MIN_EXPECTED_STEPS, average))
    return easedFill(pace.steps - at, expected)
  }
  const average = finished > 0 ? (plan.updatedAt - plan.at) / finished : DEFAULT_MS_PER_MILESTONE
  return easedFill(since, Math.max(MIN_EXPECTED_MS, average))
}

const LOOK_WORDS: Record<NodeLook | 'fixing', string> = {
  todo: 'not started',
  current: 'in progress',
  fixing: 'being fixed',
  done: 'done',
  waiting: 'waiting for you',
  blocked: 'blocked',
  stopped: 'stopped',
  skipped: 'skipped'
}

export const lookWords = (look: NodeLook, paused = false, fixing = false): string => (look === 'current' && fixing ? LOOK_WORDS.fixing : look === 'current' && paused ? 'paused' : LOOK_WORDS[look])

// Deterministic: the plan as the agent left it, plus where its thread stands.
// null: nothing to show (no plan, or the thread is committed).
export function planView(plan: MilestonePlan | undefined, ctx: PlanContext): PlanView | null {
  if (!plan?.milestones?.length || ctx.committed) return null
  const ms = plan.milestones
  const finished = ctx.ended && plan.outcome === 'done' && !ctx.handedOver
  // A blocked step the orchestrator is fixing is the one it's on: it looks like a working step.
  const fixingAt = ctx.fixing ? ms.findIndex((m) => m.state === 'blocked') : -1
  // A blocked step that is a recorded wait (Stage 5 S1): the step it waits at.
  const waitAt = ctx.waitWords && fixingAt < 0 ? ms.findIndex((m) => m.state === 'blocked') : -1
  const waitText = ctx.waitWords ? ctx.waitWords.charAt(0).toLowerCase() + ctx.waitWords.slice(1) : ''
  let current = fixingAt >= 0 ? fixingAt : waitAt >= 0 ? waitAt : ms.findIndex((m) => m.state === 'active')
  if (current < 0) current = ms.findIndex((m) => m.state === 'todo')
  const nodes: PlanNode[] = ms.map((m, i) => {
    let look: NodeLook
    const fixingThis = i === fixingAt
    if (m.state === 'done') look = 'done'
    else if (fixingThis) look = 'current'
    else if (i === waitAt) look = 'waiting'
    else if (m.state === 'blocked') look = 'blocked'
    else if (m.state === 'skipped') look = 'skipped'
    else if (i === current) look = ctx.waitingOnUser ? 'waiting' : finished ? 'done' : ctx.ended ? 'stopped' : 'current'
    else look = finished && !ctx.waitingOnUser ? 'done' : 'todo'
    const name = shapeOf(m.type).name
    const words = i === waitAt ? waitText : lookWords(look, !!ctx.paused, fixingThis)
    return { type: m.type, label: m.label, look, tip: m.label.toLowerCase() === name.toLowerCase() ? `${name} — ${words}` : `${name} — ${m.label} — ${words}` }
  })
  // Skipped steps are closed, as the fill below counts them: the pill and the % always agree
  // (a plan with one skipped step read "3/4" next to "100%").
  const done = nodes.filter((n) => n.look === 'done' || n.look === 'skipped').length
  const shown = nodes.findIndex((n) => n.look === 'current' || n.look === 'waiting' || n.look === 'stopped')
  const at = shown >= 0 ? nodes[shown] : null
  // Done (and skipped) stretches are full; the one leaving the current node holds how far
  // along it is (it stays put while the agent waits on you or is stopped); the rest are empty.
  const segments = nodes.map((n, i) => (n.look === 'done' || n.look === 'skipped' ? 1 : i === shown ? currentFill(plan, ctx.pace) : 0))
  const filled = segments.reduce((a, b) => a + b, 0)
  const summary = `${done} of ${nodes.length} done${at ? ` · ${at.look === 'current' ? 'on' : 'at'} ${at.label} (${shown === waitAt ? waitText : lookWords(at.look, !!ctx.paused, shown === fixingAt)})` : ''}`
  return {
    nodes,
    segments,
    done,
    total: nodes.length,
    percent: Math.round((filled / nodes.length) * 100),
    current: shown,
    // Being fixed is work under way even when the worker itself has ended (the orchestrator is on it).
    live: !ctx.paused && shown >= 0 && nodes[shown].look === 'current' && (!ctx.ended || shown === fixingAt),
    summary,
    phase: milestonePhase(plan),
    times: timesOf(plan)
  }
}

// A task in a group with no plan to show (just starting, or it never shared one): an empty track
// with no nodes, so every task row in the group still has its timeline in the same place
// (ThreadsPanel.tsx). It claims nothing: no milestones, no fill, and MilestoneBar shows "–" for the
// count and the percentage. `started`: the task has ended (ThreadsPanel passes its endedAt); a
// finished task that never saved stages says so plainly (NO_STAGES), nothing is made up for it.
export const NO_STAGES = 'No stages recorded'
export function noPlanView(started: boolean): PlanView {
  return { nodes: [], segments: [], done: 0, total: 0, percent: 0, current: -1, live: false, summary: started ? NO_STAGES : 'No plan yet', phase: '' }
}

// ---- Waiting on you (from what Evani.App already knows; never the agent's say-so) ----

interface AskLike {
  agentId: string
  state: string
  source?: string
}

// An open question or request from this agent (not a "ready to check" card: those
// are finished work), something of its waiting under "Waiting on you" (a permission
// prompt, a blocked write), or its finished report asks you something.
export function waitingOnUser(agentId: string, asks: AskLike[], waiting: { agentId: string }[], threadState?: string): boolean {
  if (threadState === 'waiting') return true
  if (asks.some((r) => r.agentId === agentId && r.state === 'pending' && (r.source ?? 'ask') !== 'ready')) return true
  return waiting.some((w) => w.agentId === agentId)
}

// ---- What the agents are told (a few calm lines; token cost matters) ----

export const PLAN_TOOL_NAMES = { submit: 'submit_plan', update: 'plan_update' } as const

import { WORKER_PLAN_NOTE } from './bible/work' // words: the Evani Bible
export { WORKER_PLAN_NOTE }

import { ORCHESTRATOR_PLAN_NOTE, ORCHESTRATOR_HANDOFF_NOTE } from './bible/orchestration' // words: the Evani Bible
export { ORCHESTRATOR_PLAN_NOTE, ORCHESTRATOR_HANDOFF_NOTE }

