// Schedules: prompts sent to a project's orchestrator at a time, on a repeat,
// when a plan limit resets, when usage is low, or after something finishes.
//
// The timer never sleeps for long: it wakes at the next due time or within
// TICK_MS, whichever is sooner, and works everything out from the clock each
// time. So it doesn't drift, and a sleep, wake or clock change is noticed on
// the next tick (scheduleControl.ts also ticks on Windows' resume event).
//
// A due time more than GRACE_MS late (Evani.App was closed or the computer was
// asleep) is a missed run, handled by the schedule's missed-run policy: run it
// once, skip it, or ask. Several missed times count as one.
//
// Each run is sent as "⏰ Scheduled: <name>" (shared/schedule.ts), recorded in
// the schedule's history, and counted as finished once the project has been
// idle (orchestrator not working, no agents running) for SETTLE_MS. A
// schedule never has two runs going at once. Nothing starts while Evani.App is
// pausing for Restart & update (deps.paused()). Just before a run starts it
// gets its Claude account (deps.chooseAccount: Account 1, or Account 2 if
// Account 1 has run out), recorded on the run with the reason.
//
// Plain logic with everything it touches passed in, so it runs in Node tests
// with a fake clock (tests/scheduler.test.mjs). scheduleControl.ts wires it up.

import type {
  Schedule,
  ScheduleInput,
  ScheduleLimit,
  ScheduleMaker,
  ScheduleRun,
  ScheduleRunState,
  SchedulesFile,
  SchedulesView,
  UsageLimit,
  WindowsTaskStatus
} from '../shared/types'
import { describeTrigger, expandPrompt, formatWhen, isClockTrigger, nextClockTime, scheduledMessage, usesNextStep } from '../shared/schedule'

const MINUTE = 60_000
const HOUR = 60 * MINUTE
export const TICK_MS = 5000
export const GRACE_MS = 5 * MINUTE // later than this, a due time was missed
const JUMP_MS = 90_000 // a tick this late (or early): the computer slept or the clock changed
export const SETTLE_MS = 20_000 // idle this long: a run has finished
const MIN_RUN_MS = 10_000
const NO_START_MS = 2 * MINUTE // finished even if it never looked busy (e.g. a quick reply between ticks)
export const MAX_WAIT_MS = 24 * HOUR // a run waiting longer than this is given up
const FRESH_USAGE_MS = 30 * MINUTE // readings older than this aren't used for decisions
const SAME_RESET_MS = 15 * MINUTE // reset times this close are the same reset
const USAGE_ASK_EVERY = 5 * MINUTE
const DEFAULT_COOLDOWN_MIN = 30
export const MAX_CHAIN = 5
const KEEP_RUNS = 50

const ACTIVE: ScheduleRunState[] = ['ask', 'waiting', 'queued', 'running']
const LABEL: Record<ScheduleLimit, string> = { session: 'Session', week: 'Week' }

export interface ProjectState {
  name: string
  connected: boolean // its orchestrator is running
  busy: boolean // mid-turn
  agents: number // worker agents running
  queued: number // messages waiting in its chat queue
}

export interface UsageSnapshot {
  sessionId?: string
  cost: number
  tokens: number
  session?: number
  week?: number
}

export interface SchedulerDeps {
  load(): SchedulesFile
  save(file: SchedulesFile): void
  now(): number
  later(ms: number, fn: () => void): () => void // one-shot timer; returns cancel
  project(projectId: string): ProjectState | null // null: not in Evani.App any more
  // Send the message (opening the chat if needed); `queue`: behind the current turn.
  deliver(projectId: string, text: string, queue: boolean): Promise<{ queuedId?: string }>
  // The permission mode a new schedule is set up in (OWN-13): the job's of the helper that made it, else the chat's now.
  // Null: it couldn't be read (kept as unreadable: its runs' helpers ask first). Not given: none kept.
  permissionFor?(projectId: string, madeBy?: ScheduleMaker): Schedule['permission'] | null | undefined
  stillQueued(projectId: string, queuedId: string): boolean
  unqueue(projectId: string, queuedId: string): void
  sessionId(projectId: string): string | undefined
  paused(projectId?: string): string | null // why nothing may start now (in that project), or null
  // The Claude account a run starts on (accountRule 'one-then-two', the default):
  // Account 1, or another account if Account 1 has run out; it moves the project
  // there first. {wait}: no account can take it yet.
  chooseAccount?(s: Schedule, run: ScheduleRun): Promise<{ wait: string } | { id: string; label: string; reason: string }>
  refreshUsage(): void // ask for a fresh plan usage reading (it arrives through noteUsage)
  measure(projectId: string): Promise<UsageSnapshot | null>
  interrupt(projectId: string): Promise<void>
  nextSteps(projectId: string): { id?: string; title: string; detail: string }[] // open ones, in order
  // Steps a run's {next step} put in were sent (`queued`: behind the current turn).
  nextStepsSent?(projectId: string, stepIds: string[], queued: boolean): void
  // The project's last delivered scheduled run has ended (done, cancelled or failed): it is no longer a scheduled run.
  ended?(projectId: string): void
  notify(title: string, body: string): void
  emit(view: SchedulesView): void
  windowsTask(): WindowsTaskStatus
  newId(): string
}

type Reading = { percent: number; resetsAt?: number; at: number }

export function createScheduler(d: SchedulerDeps) {
  const file: SchedulesFile = normalize(d.load())
  const readings = new Map<ScheduleLimit, Reading>()
  // Claude no longer reports a 5-hour window (usage.ts marks the Session row `uncapped`): a schedule saved on the
  // session limit then follows the weekly figure instead, so it can still fire (owner's Next step, found 6 Nov).
  let sessionUncapped = false
  const limitOf = (l: ScheduleLimit): ScheduleLimit => (l === 'session' && sessionUncapped ? 'week' : l)
  let cancelTimer: (() => void) | null = null
  let plannedAt = 0 // when the pending tick was meant to run
  let lastTick = 0
  let running = false
  let lastUsageAsk = 0
  let dirty = false
  const starting = new Set<string>() // run ids being delivered right now
  const startingProjects = new Set<string>()
  // Projects that were busy, waiting to count as gone idle ('after idle' triggers).
  const busyProjects = new Map<string, { since: number; idleSince?: number; depth: number; scheduleIds: Set<string> }>()

  const now = () => d.now()
  const schedule = (id: string) => file.schedules.find((s) => s.id === id)
  const runsOf = (id: string) => (file.runs[id] ??= [])
  const allRuns = () => Object.values(file.runs).flat()
  const activeRuns = () => allRuns().filter((r) => ACTIVE.includes(r.state))
  const activeRun = (scheduleId: string) => runsOf(scheduleId).find((r) => ACTIVE.includes(r.state))

  function view(): SchedulesView {
    const usage: SchedulesView['usage'] = {}
    for (const [limit, r] of readings) usage[limit] = { ...r }
    return { ...file, paused: d.paused(), usage, windowsTask: d.windowsTask(), now: now() }
  }

  function save(): void {
    dirty = false
    d.save(file)
    d.emit(view())
  }

  // ---- Due times ----

  // The next due time of a time-based schedule after `after` (reset triggers
  // use the latest reading of that limit's reset time).
  function computeNext(s: Schedule, after: number): number | undefined {
    if (isClockTrigger(s.trigger)) return nextClockTime(s.trigger, after) ?? undefined
    if (s.trigger.kind === 'reset') {
      const reset = readings.get(limitOf(s.trigger.limit))?.resetsAt
      if (!reset) return s.nextRunAt // keep what was known (e.g. from before a restart)
      if (s.lastResetAt && reset <= s.lastResetAt + SAME_RESET_MS) return undefined // already ran for this reset
      const at = reset + s.trigger.delayMin * MINUTE
      return at > after ? at : undefined
    }
    return undefined
  }

  function plan(s: Schedule): void {
    const from = Math.max(now(), s.lastDueAt ?? 0)
    s.nextRunAt = s.enabled ? computeNext(s, from) : undefined
  }

  // ---- Runs ----

  function addRun(s: Schedule, fields: Partial<ScheduleRun> & Pick<ScheduleRun, 'cause' | 'state'>): ScheduleRun {
    const run: ScheduleRun = { id: d.newId(), scheduleId: s.id, projectId: s.projectId, createdAt: now(), ...fields }
    const list = runsOf(s.id)
    list.unshift(run)
    if (list.length > KEEP_RUNS) list.length = KEEP_RUNS
    dirty = true
    return run
  }

  function end(run: ScheduleRun, state: ScheduleRunState, reason?: string): void {
    const delivered = run.state === 'running' || run.state === 'queued'
    run.state = state
    // A delivered run is over: once no other run is going in its project, its turns are the owner's again (ASK-16).
    if (delivered && !runningIn(run.projectId).length) {
      try { d.ended?.(run.projectId) } catch { /* never the scheduler's problem */ }
    }
    if (reason !== undefined) run.reason = reason
    run.endedAt ??= now()
    run.idleSince = undefined
    dirty = true
  }

  function wait(run: ScheduleRun, reason: string): void {
    if (run.reason !== reason) {
      run.reason = reason
      dirty = true
    }
  }

  // A schedule is due (or you pressed Run now).
  function fire(s: Schedule, cause: ScheduleRun['cause'], dueAt?: number, depth = 0): ScheduleRun | null {
    const active = activeRun(s.id)
    if (active?.state === 'ask') end(active, 'missed', 'A later run took its place.')
    else if (active) {
      addRun(s, { cause, dueAt, state: 'skipped', reason: 'The previous run was still going.', endedAt: now() })
      return null
    }
    if (depth > MAX_CHAIN) {
      addRun(s, { cause, dueAt, state: 'skipped', reason: `More than ${MAX_CHAIN} chained runs in a row; stopped to avoid a loop.`, endedAt: now() })
      return null
    }
    if (cause === 'after') s.lastFiredAt = now()
    const run = addRun(s, { cause, dueAt, state: 'waiting', depth })
    void advance(run)
    return run
  }

  // A due time that was missed (Evani.App closed, computer asleep).
  function missed(s: Schedule, dueAt: number): void {
    const when = formatWhen(dueAt, now())
    if (s.missed === 'run') {
      fire(s, 'missed', dueAt)
    } else if (s.missed === 'skip' || activeRun(s.id)) {
      addRun(s, { cause: 'missed', dueAt, state: 'missed', reason: `Missed ${when}: Evani.App wasn't running (or the computer was asleep).`, endedAt: now() })
    } else {
      addRun(s, { cause: 'missed', dueAt, state: 'ask', reason: `Missed ${when} while Evani.App wasn't running. Run it now or skip it.` })
      d.notify(`Missed: ${s.name}`, `It was due ${when}. Open Schedules to run it now or skip it.`)
    }
  }

  function reading(limit: ScheduleLimit): Reading | null {
    const r = readings.get(limit)
    return r && now() - r.at < FRESH_USAGE_MS ? r : null
  }

  // Why the budget guard says no, or null.
  function overBudget(s: Schedule): string | null {
    const b = s.budget
    if (!b) return null
    for (const limit of ['session', 'week'] as const) {
      const max = b[limit]
      const r = reading(limit)
      if (max !== undefined && r && r.percent >= max) {
        return `${LABEL[limit]} usage is at ${Math.round(r.percent)}%, at or above your ${max}% limit for this schedule.`
      }
    }
    return null
  }

  // Try to start a waiting run.
  async function advance(run: ScheduleRun): Promise<void> {
    if (run.state !== 'waiting' || starting.has(run.id)) return
    const s = schedule(run.scheduleId)
    if (!s) return end(run, 'skipped', 'The schedule was deleted.')
    if (now() - run.createdAt > MAX_WAIT_MS) return end(run, 'skipped', `Gave up after waiting 24 hours. ${run.reason ?? ''}`.trim())
    const pausedAll = d.paused()
    if (pausedAll) return wait(run, pausedAll)
    const p = d.project(s.projectId)
    if (!p) return end(run, 'failed', 'The project is no longer in Evani.App.')
    if (run.cause !== 'manual') {
      const over = overBudget(s)
      if (over && s.budget?.whenOver === 'wait') return wait(run, `Waiting: ${over}`)
      if (over) return end(run, 'skipped', over)
    }
    if (startingProjects.has(s.projectId)) return wait(run, 'Waiting for another scheduled run to start.')
    const busy = p.busy || p.agents > 0 || p.queued > 0
    if (busy && s.delivery === 'skip') return end(run, 'skipped', 'The project was busy.')
    if (busy && s.delivery === 'idle') return wait(run, 'Waiting for the project to be idle.')
    // The account before the project's own pause check: a usage pause belongs to
    // an account, so moving the project to one with room lets the run start.
    if (d.chooseAccount && s.accountRule !== 'project' && !run.account) {
      starting.add(run.id)
      startingProjects.add(s.projectId)
      let choice: Awaited<ReturnType<NonNullable<SchedulerDeps['chooseAccount']>>>
      try {
        choice = await d.chooseAccount(s, run)
      } catch (e) {
        choice = { wait: `Waiting: couldn't choose a Claude account (${(e as Error).message}).` }
      } finally {
        starting.delete(run.id)
        startingProjects.delete(s.projectId)
      }
      if (run.state !== 'waiting') return flush() // cancelled meanwhile
      if ('wait' in choice) {
        wait(run, choice.wait)
        return flush()
      }
      run.account = { id: choice.id, label: choice.label, reason: choice.reason }
      dirty = true
      // Check everything again: the project may have changed while it moved.
      try {
        return await advance(run)
      } finally {
        flush()
      }
    }
    const paused = d.paused(s.projectId)
    if (paused) return wait(run, paused)
    let text = s.prompt
    let stepIds: string[] = []
    if (usesNextStep(text)) {
      const steps = d.nextSteps(s.projectId)
      const expanded = expandPrompt(text, steps)
      if ('error' in expanded) return end(run, 'skipped', expanded.error)
      text = expanded.text
      stepIds = expanded.used.map((i) => steps[i].id).filter((id): id is string => !!id)
    }

    starting.add(run.id)
    startingProjects.add(s.projectId)
    const planBefore = { session: reading('session')?.percent, week: reading('week')?.percent }
    // What the conversation had used before this run (read while the message goes out).
    const baseline = d.measure(s.projectId).catch(() => null)
    try {
      const result = await d.deliver(s.projectId, scheduledMessage(s.name, text, s.effort, s.madeBy), busy && s.delivery === 'queue')
      run.startedAt = now()
      if (stepIds.length) d.nextStepsSent?.(s.projectId, stepIds, !!result.queuedId)
      run.state = result.queuedId ? 'queued' : 'running'
      run.queuedId = result.queuedId
      run.reason = result.queuedId ? 'Queued behind the current work.' : undefined
      run.sessionId = d.sessionId(s.projectId)
      run.usage = { planBefore }
      dirty = true
      if (s.notify.start) d.notify(`⏰ Started: ${s.name}`, `Sent to ${p.name}.`)
      void baseline.then((m) => {
        if (m && !run.usageStart) run.usageStart = m
      })
    } catch (e) {
      end(run, 'failed', `Couldn't send it: ${(e as Error).message}`)
    } finally {
      starting.delete(run.id)
      startingProjects.delete(s.projectId)
      flush()
    }
  }

  // A run has finished: work out what it used, tell you, start what's chained to it.
  function complete(run: ScheduleRun): void {
    const endedAt = run.idleSince ?? now()
    end(run, 'done')
    run.reason = undefined
    run.endedAt = endedAt
    const s = schedule(run.scheduleId)
    run.sessionId ??= d.sessionId(run.projectId) // a new conversation gets its id once it has started
    const planAfter = { session: reading('session')?.percent, week: reading('week')?.percent }
    run.usage = { ...run.usage, planAfter }
    d.measure(run.projectId)
      .then((m) => {
        const start = run.usageStart
        if (!m) return
        // A different conversation (e.g. after /clear): only what's in the new one.
        const base = start && start.sessionId === m.sessionId ? start : { cost: 0, tokens: 0, session: 0, week: 0 }
        const delta = (a?: number, b?: number) => (a === undefined ? undefined : Math.max(0, a - (b ?? 0)))
        run.usage = {
          ...run.usage,
          cost: delta(m.cost, base.cost),
          tokens: delta(m.tokens, base.tokens),
          session: delta(m.session, base.session),
          week: delta(m.week, base.week)
        }
        save()
      })
      .catch(() => {})
    if (s?.notify.finish) d.notify(`⏰ Finished: ${s.name}`, `${d.project(run.projectId)?.name ?? 'The project'} is idle again.`)
    // Chained schedules.
    for (const next of file.schedules) {
      const t = next.trigger
      if (next.enabled && next.id !== run.scheduleId && t.kind === 'after' && t.event === 'schedule' && t.scheduleId === run.scheduleId) {
        fire(next, 'after', undefined, (run.depth ?? 0) + 1)
      }
    }
  }

  // Event triggers ('after' a thread or idle) wait out their cooldown.
  function coolingDown(s: Schedule): boolean {
    const t = s.trigger
    const minutes = t.kind === 'after' ? t.cooldownMin ?? DEFAULT_COOLDOWN_MIN : 0
    return !!s.lastFiredAt && now() - s.lastFiredAt < minutes * MINUTE
  }

  const afterTarget = (s: Schedule) => (s.trigger.kind === 'after' ? s.trigger.projectId || s.projectId : null)

  // ---- The tick ----

  function tick(): void {
    const t = now()
    // Asleep, or the clock was changed: due times are absolute, so only a clock
    // set back needs anything (don't wait for a slot that's now far away, and
    // never repeat one already handled).
    if (lastTick && t < lastTick - JUMP_MS) {
      for (const s of file.schedules) if (isClockTrigger(s.trigger)) plan(s)
      dirty = true
    }
    lastTick = t

    for (const s of file.schedules) {
      if (!s.enabled) continue
      const trig = s.trigger
      if (isClockTrigger(trig) || trig.kind === 'reset') {
        if (s.nextRunAt === undefined) {
          const next = computeNext(s, Math.max(t, s.lastDueAt ?? 0))
          if (next !== undefined) {
            s.nextRunAt = next
            dirty = true
          }
        }
        if (s.nextRunAt !== undefined && s.nextRunAt <= t) {
          const due = s.nextRunAt
          s.lastDueAt = due
          if (trig.kind === 'reset') s.lastResetAt = due - trig.delayMin * MINUTE
          s.nextRunAt = computeNext(s, Math.max(t, due))
          dirty = true
          if (t - due > GRACE_MS) missed(s, due)
          else fire(s, trig.kind === 'reset' ? 'reset' : 'time', due)
        }
      } else if (trig.kind === 'below') {
        const limit = limitOf(trig.limit)
        const r = reading(limit)
        if (r && r.percent < trig.percent) {
          // Once per limit window (reset times jitter a little between readings).
          const span = limit === 'session' ? 5 * HOUR : 7 * 24 * HOUR
          const key = r.resetsAt ? `r${Math.round(r.resetsAt / SAME_RESET_MS)}` : `n${Math.floor(t / span)}`
          if (s.lastWindow !== key) {
            s.lastWindow = key
            fire(s, 'usage')
          }
        }
      }
    }

    // Projects going idle ('after idle' triggers).
    const watched = new Set(file.schedules.filter((s) => s.enabled && s.trigger.kind === 'after' && s.trigger.event === 'idle').map(afterTarget))
    for (const projectId of watched) if (projectId) checkIdle(projectId, t)

    // Runs on their way.
    for (const run of activeRuns()) {
      if (run.state === 'waiting') void advance(run)
      else if (run.state === 'queued') {
        if (!d.stillQueued(run.projectId, run.queuedId ?? '')) {
          // Sent now: count usage from here, not from when it was queued.
          run.state = 'running'
          run.reason = undefined
          run.usage = { ...run.usage, planBefore: { session: reading('session')?.percent, week: reading('week')?.percent } }
          dirty = true
          d.measure(run.projectId)
            .then((m) => {
              if (m) run.usageStart = m
            })
            .catch(() => {})
        }
      } else if (run.state === 'running') watchRun(run, t)
    }

    // Keep usage readings fresh while something depends on them.
    const needsUsage =
      file.schedules.some((s) => s.enabled && (s.trigger.kind === 'below' || s.trigger.kind === 'reset' || s.budget)) ||
      activeRuns().some((r) => r.state === 'running' && schedule(r.scheduleId)?.budget?.stopRunning)
    if (needsUsage && t - lastUsageAsk > USAGE_ASK_EVERY) {
      lastUsageAsk = t
      d.refreshUsage()
    }
    flush()
  }

  function watchRun(run: ScheduleRun, t: number): void {
    const p = d.project(run.projectId)
    if (!p) return end(run, 'failed', 'The project is no longer in Evani.App.')
    const s = schedule(run.scheduleId)
    if (s?.budget?.stopRunning) {
      const over = overBudget(s)
      if (over) {
        void d.interrupt(run.projectId).catch(() => {})
        end(run, 'stopped', `Stopped: ${over}`)
        return
      }
    }
    const busy = p.busy || p.agents > 0
    if (busy) {
      if (!run.busySeen || run.idleSince) dirty = true
      run.busySeen = true
      run.idleSince = undefined
      return
    }
    if (!run.idleSince) {
      run.idleSince = t
      dirty = true
    }
    const started = run.startedAt ?? run.createdAt
    if (t - run.idleSince >= SETTLE_MS && t - started >= MIN_RUN_MS && (run.busySeen || t - started >= NO_START_MS)) complete(run)
  }

  function checkIdle(projectId: string, t: number): void {
    const p = d.project(projectId)
    if (!p) return
    const busy = p.busy || p.agents > 0
    const entry = busyProjects.get(projectId)
    if (busy) {
      noteBusy(projectId)
      return
    }
    if (!entry) return
    entry.idleSince ??= t
    if (t - entry.idleSince < SETTLE_MS) return
    busyProjects.delete(projectId)
    for (const s of file.schedules) {
      const trig = s.trigger
      if (!s.enabled || trig.kind !== 'after' || trig.event !== 'idle' || afterTarget(s) !== projectId) continue
      if (entry.scheduleIds.has(s.id) || coolingDown(s)) continue // its own run, or too soon
      fire(s, 'after', undefined, entry.depth + 1)
    }
  }

  // Which scheduled runs are going in a project (to tell their work from yours).
  function runningIn(projectId: string): ScheduleRun[] {
    return activeRuns().filter((r) => r.projectId === projectId && (r.state === 'running' || r.state === 'queued'))
  }

  function noteBusy(projectId: string): void {
    const runs = runningIn(projectId)
    const entry = busyProjects.get(projectId) ?? { since: now(), depth: 0, scheduleIds: new Set<string>() }
    entry.idleSince = undefined
    for (const r of runs) {
      entry.scheduleIds.add(r.scheduleId)
      entry.depth = Math.max(entry.depth, r.depth ?? 0)
    }
    busyProjects.set(projectId, entry)
  }

  function flush(): void {
    if (dirty) save()
  }

  // ---- The timer ----

  function arm(): void {
    cancelTimer?.()
    if (!running) return
    const t = now()
    let wait = TICK_MS
    for (const s of file.schedules) if (s.enabled && s.nextRunAt !== undefined) wait = Math.min(wait, Math.max(0, s.nextRunAt - t))
    plannedAt = t + wait
    cancelTimer = d.later(wait, () => {
      cancelTimer = null
      try {
        tick()
      } finally {
        arm()
      }
    })
  }

  // ---- Start ----

  function start(): void {
    if (running) return
    running = true
    // Runs left going when Evani.App closed were stopped with it.
    for (const run of activeRuns()) {
      if (run.state === 'running' || run.state === 'queued') {
        end(run, 'stopped', run.state === 'queued' ? 'Evani.App closed before it was sent.' : 'Evani.App closed while it was running.')
      }
    }
    dirty = true
    tick()
    arm()
  }

  function stop(): void {
    running = false
    cancelTimer?.()
    cancelTimer = null
  }

  // Woken from sleep, or the clock changed: check now.
  function wake(): void {
    if (!running) return
    tick()
    arm()
  }

  // ---- Inputs ----

  // A plan usage reading (usage.ts); the session and week matter here.
  function noteUsage(limits: UsageLimit[], at: number): void {
    for (const l of limits) {
      const limit = l.label === 'Session' ? 'session' : l.label === 'Week' ? 'week' : null
      if (!limit) continue
      if (limit === 'session' && !l.model) sessionUncapped = l.uncapped === true
      const resetsAt = l.resetsAt ? Date.parse(l.resetsAt) : NaN
      readings.set(limit, { percent: l.percent, resetsAt: Number.isFinite(resetsAt) ? resetsAt : undefined, at })
    }
    // Reset triggers learn their next time from the reading.
    for (const s of file.schedules) {
      if (!s.enabled || s.trigger.kind !== 'reset') continue
      const next = computeNext(s, Math.max(now(), s.lastDueAt ?? 0))
      // Undefined: a reset that has passed or already ran; the tick deals with what's due.
      if (next !== undefined && next !== s.nextRunAt) {
        s.nextRunAt = next
        dirty = true
      }
    }
    if (running) {
      tick()
      arm()
    } else flush()
  }

  // A Claude Code hook event in a project (activity.ts).
  function onHook(projectId: string, event: string, input: any): void {
    const agentId: string | undefined = input?.agent_id
    if (event === 'UserPromptSubmit' || event === 'SubagentStart' || (event === 'PreToolUse' && !agentId)) noteBusy(projectId)
    if (event === 'SubagentStart' && agentId) {
      for (const run of runningIn(projectId)) {
        if (!(run.agentIds ??= []).includes(agentId)) {
          run.agentIds.push(agentId)
          dirty = true
        }
      }
    }
    if (event === 'SubagentStop' && agentId) {
      // Whose thread it was: a scheduled run's (chain depth) or yours.
      const owner = activeRuns().find((r) => r.agentIds?.includes(agentId)) ?? allRuns().find((r) => r.agentIds?.includes(agentId))
      for (const s of file.schedules) {
        const t = s.trigger
        if (!s.enabled || t.kind !== 'after' || t.event !== 'thread' || afterTarget(s) !== projectId) continue
        if (owner?.scheduleId === s.id || coolingDown(s)) continue
        fire(s, 'after', undefined, owner ? (owner.depth ?? 0) + 1 : 0)
      }
    }
    // Turns and threads starting or ending are when runs finish and triggers fire.
    if (running && ['Stop', 'SubagentStop', 'UserPromptSubmit', 'SubagentStart'].includes(event)) tick()
    else flush()
  }

  // ---- What the UI asks for ----

  // `madeBy`: a new schedule a helper made (its schedule_create tool); an edit keeps whoever made it.
  function upsert(input: ScheduleInput, id?: string, madeBy?: ScheduleMaker): SchedulesView {
    const existing = id ? schedule(id) : undefined
    if (existing) {
      const timing = JSON.stringify(existing.trigger) !== JSON.stringify(input.trigger) || existing.enabled !== input.enabled
      const maker = existing.madeBy
      Object.assign(existing, input, { updatedAt: now() })
      if (maker) existing.madeBy = maker
      else delete existing.madeBy // only a new schedule from a helper's tool says who made it
      if (!input.budget) delete existing.budget
      if (timing) {
        existing.lastResetAt = undefined
        existing.lastWindow = undefined
        existing.lastFiredAt = undefined
        plan(existing)
      }
    } else {
      // The mode it is set up in: its runs' requests keep it (OWN-13; the fourth review's S2). An edit keeps it.
      let permission: Schedule['permission'] | null | undefined
      try {
        permission = d.permissionFor?.(input.projectId, madeBy)
      } catch {
        permission = null
      }
      const kept = permission === null ? { mode: '', ceo: false, at: now() } : permission
      const s: Schedule = { ...input, id: d.newId(), createdAt: now(), updatedAt: now(), ...(madeBy ? { madeBy } : {}), ...(kept ? { permission: kept } : {}) }
      file.schedules.push(s)
      plan(s)
    }
    save()
    if (running) arm()
    return view()
  }

  function remove(id: string): SchedulesView {
    for (const run of runsOf(id)) if (run.state === 'queued' && run.queuedId) d.unqueue(run.projectId, run.queuedId)
    file.schedules = file.schedules.filter((s) => s.id !== id)
    delete file.runs[id]
    save()
    return view()
  }

  function setEnabled(id: string, on: boolean): SchedulesView {
    const s = schedule(id)
    if (s && s.enabled !== on) {
      s.enabled = on
      s.updatedAt = now()
      // Paused time isn't "missed": count from now.
      if (on) s.lastDueAt = Math.max(s.lastDueAt ?? 0, now())
      plan(s)
      save()
      if (running) arm()
    }
    return view()
  }

  function runNow(id: string): SchedulesView {
    const s = schedule(id)
    if (!s) throw new Error('That schedule no longer exists.')
    if (activeRun(s.id) && activeRun(s.id)!.state !== 'ask') throw new Error('It is already running or waiting to run.')
    fire(s, 'manual', now())
    flush()
    return view()
  }

  // Your answer to "missed while Evani.App was closed".
  function answerMissed(runId: string, run: boolean): SchedulesView {
    const r = allRuns().find((x) => x.id === runId && x.state === 'ask')
    const s = r && schedule(r.scheduleId)
    if (r && s) {
      if (run) {
        Object.assign(r, { state: 'waiting', reason: undefined, createdAt: now() })
        dirty = true
        void advance(r)
      } else end(r, 'missed', 'You skipped it.')
    }
    flush()
    return view()
  }

  // Cancel a run that hasn't been sent yet.
  function cancelRun(runId: string): SchedulesView {
    const r = activeRuns().find((x) => x.id === runId)
    if (r && r.state !== 'running') {
      if (r.state === 'queued' && r.queuedId) d.unqueue(r.projectId, r.queuedId)
      end(r, 'skipped', 'You cancelled it.')
    }
    flush()
    return view()
  }

  return {
    start,
    stop,
    wake,
    tick,
    view,
    noteUsage,
    onHook,
    upsert,
    remove,
    setEnabled,
    runNow,
    answerMissed,
    cancelRun,
    describe: (s: Schedule) => describeTrigger(s.trigger),
    nextTimerAt: () => plannedAt
  }
}

function normalize(f: Partial<SchedulesFile> | null | undefined): SchedulesFile {
  return { version: 1, schedules: Array.isArray(f?.schedules) ? f!.schedules : [], runs: f?.runs && typeof f.runs === 'object' ? f.runs : {} }
}

export type Scheduler = ReturnType<typeof createScheduler>
