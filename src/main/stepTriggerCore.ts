// Next steps that start by themselves (src/shared/stepTriggers.ts): the
// scheduler. Plain logic with everything it touches passed in, so it runs in
// Node tests with a fake clock and fake events (tests/stepTriggers.test.mjs);
// stepTriggers.ts wires it to the store, Threads, the queue and pauses.
//
// Waiting costs nothing: no model is asked anything, ever.
//   at a time      one timer for the earliest due step (re-armed at least
//                  hourly, so a sleep or a clock change is noticed), planned again
//                  on every start of Evani.App from the stored steps;
//   after threads  checked when Threads changes (a worker finished, failed, was
//                  stopped or carried on by a fresh one);
//   after steps    checked when the Next steps list changes (a step it waits for
//                  is done, its sent work settled, it came back or was dismissed).
//
// Starting a step: its trigger is marked started (and saved) first, then the
// step is sent like the ↑ button (deps.start), so it can never start twice, not
// even across a crash. If Evani.App is pausing (Restart & update) or the account
// is out of usage, a due step waits ("on hold") and starts once work carries on.
//
// A due time that passed while Evani.App wasn't running (or the computer slept)
// more than GRACE_MS ago is not run by itself: the step shows "Missed" with Run
// now. The safer choice: work you planned for 3 pm doesn't start at 9 pm unasked.
//
// A thread or step it waits for that fails, is stopped, dismissed or deleted
// blocks it (it never runs then); you can Try again or remove the trigger.
// "Done" for a step it waits for: marked done, or its sent work settled with a
// finished report (nextStepsCore.ts settleSent); "came back" (returnedAt after the
// trigger was set) means that work didn't finish.

import type { AgentRun, NextStep, NextStepsState, StepTrigger } from '../shared/types'
import { MAX_PICKS, findLoop, formatLocal, linksOf, localToMs, msToLocal, stepDone, threadEnd, type RunLike, type TriggerInput } from '../shared/stepTriggers'
import { threadOf } from '../shared/threadChain'

export const GRACE_MS = 5 * 60_000 // later than this, a due time was missed
export const MAX_TIMER_MS = 60 * 60_000 // the time timer wakes at least this often
export const HELD_RECHECK_MS = 60_000 // a step on hold looks again this often (a local check only)
const PAST_SLACK_MS = 60_000 // a time this far back still counts as "now" when you pick it

export interface StepTriggerDeps {
  now(): number
  later(ms: number, fn: () => void): () => void // one-shot timer; returns cancel
  projectIds(): string[]
  get(projectId: string): NextStepsState
  update(projectId: string, change: (state: NextStepsState) => void): void // saves and tells the window and phones
  runs(projectId: string): readonly (RunLike & Partial<AgentRun>)[]
  paused(projectId: string): string | null // why nothing may start in this project now, or null
  start(projectId: string, step: NextStep): Promise<void> // send it like the ↑ button; throws (and puts it back) on failure
  log?(line: string): void
}

export type Verdict = { kind: 'wait'; note?: string } | { kind: 'fire' } | { kind: 'block'; reason: string; cascade?: boolean } | { kind: 'missed'; reason: string }

const quote = (text: string) => `“${text.length > 60 ? text.slice(0, 59) + '…' : text}”`

// Is this waiting step due, still waiting, blocked or missed?
export function judgeTrigger(step: NextStep, steps: readonly NextStep[], runs: readonly RunLike[], now: number): Verdict {
  const t = step.trigger
  if (!t || t.state !== 'waiting') return { kind: 'wait' }
  if (t.kind === 'time') {
    if (t.at === undefined) return { kind: 'block', reason: 'it has no time set.' }
    if (t.at > now) return { kind: 'wait' }
    if (!t.heldSince && now - t.at > GRACE_MS) {
      return { kind: 'missed', reason: `Missed: it was due ${formatLocal(t.local, msToLocal(now))}, while Evani.App wasn't running or the computer was asleep. Run it now?` }
    }
    return { kind: 'fire' }
  }
  if (t.kind === 'threads') {
    const list = t.threads ?? []
    if (!list.length) return { kind: 'block', reason: 'it has no threads to wait for.' }
    let finished = 0
    for (const th of list) {
      const end = threadEnd(runs, th.id)
      if (end.state === 'gone') return { kind: 'block', reason: `the thread ${quote(th.task)} is gone.` }
      if (end.state === 'failed') return { kind: 'block', reason: `the thread ${quote(th.task)} ${end.why}.` }
      if (end.state === 'ok') finished++
    }
    if (finished === list.length) return { kind: 'fire' }
    return { kind: 'wait', note: list.length === 1 ? 'still working' : `${finished} of ${list.length} threads finished` }
  }
  const ids = t.steps ?? []
  if (!ids.length) return { kind: 'block', reason: 'it has no steps to wait for.' }
  let done = 0
  for (const id of ids) {
    const p = steps.find((s) => s.id === id)
    if (!p) return { kind: 'block', reason: 'a step it waits for was deleted.' }
    if (stepDone(p)) {
      done++
      continue
    }
    if (p.status === 'dismissed') return { kind: 'block', reason: `${quote(p.title)} was dismissed.` }
    if (p.status === 'open') {
      if (p.trigger?.state === 'blocked') return { kind: 'block', reason: `${quote(p.title)} is blocked.`, cascade: true }
      if (p.returnedAt !== undefined && p.returnedAt >= t.setAt) return { kind: 'block', reason: `${quote(p.title)} was sent but its work didn't finish.` }
    }
  }
  if (done === ids.length) return { kind: 'fire' }
  const first = steps.find((s) => s.id === ids.find((id) => !stepDone(steps.find((x) => x.id === id)!)))
  return { kind: 'wait', note: ids.length === 1 ? (first && first.status === 'sent' ? `${quote(first.title)} is running` : undefined) : `${done} of ${ids.length} steps done` }
}

// Look at every waiting trigger in a project's list (changing it in place). Cascades
// (a blocked step blocks the ones waiting for it) settle within a few passes.
// Returns whether anything changed, and the steps that are due now.
export function evaluate(state: NextStepsState, runs: readonly RunLike[], now: number): { changed: boolean; due: string[] } {
  let changed = false
  const due = new Set<string>()
  for (let pass = 0; pass < 8; pass++) {
    let again = false
    for (const step of state.steps) {
      const t = step.trigger
      if (!t || t.state !== 'waiting') continue
      // Sent, done or dismissed some other way first: its trigger has had its turn.
      if (step.status !== 'open') {
        t.state = 'started'
        t.startedBy = 'you'
        t.firedAt ??= now
        t.note = t.heldSince = undefined
        changed = again = true
        continue
      }
      const v = judgeTrigger(step, state.steps, runs, now)
      if (v.kind === 'fire') due.add(step.id)
      else if (v.kind === 'wait') {
        if (t.note !== v.note && !t.heldSince) {
          t.note = v.note
          changed = true
        }
      } else {
        t.state = v.kind === 'missed' ? 'missed' : 'blocked'
        t.reason = v.reason
        t.cascade = v.kind === 'block' && v.cascade ? true : undefined
        t.note = t.heldSince = undefined
        due.delete(step.id)
        changed = again = true
      }
    }
    if (!again) break
  }
  return { changed, due: [...due] }
}

const rearm = (t: StepTrigger, now: number) => {
  t.state = 'waiting'
  t.setAt = now
  t.reason = t.note = t.heldSince = undefined
  t.cascade = undefined
}

export function createStepTriggers(d: StepTriggerDeps) {
  let running = false
  let cancelTimer: (() => void) | null = null
  let timerFor = 0
  let cancelHeld: (() => void) | null = null
  const inFlight = new Set<string>()
  const checking = new Set<string>()
  const again = new Set<string>()

  const find = (state: NextStepsState, id: string) => state.steps.find((s) => s.id === id)
  const err = (text: string): never => {
    throw new Error(text)
  }

  // ---- Setting, clearing, trying again ----

  function set(projectId: string, stepId: string, input: TriggerInput): void {
    const now = d.now()
    const state = d.get(projectId)
    const step = find(state, stepId) ?? err('That step is no longer in the list.')
    if (step.status !== 'open') err('That step has already been sent or closed.')
    const plan = new Map<string, StepTrigger>()
    if (input.kind === 'time') {
      const at = localToMs(input.local) ?? err('Pick a date and a time.')
      if (at < now - PAST_SLACK_MS) err('That time has already passed. Pick a time still to come.')
      plan.set(stepId, { kind: 'time', local: input.local, at, setAt: now, state: 'waiting' })
    } else if (input.kind === 'threads') {
      const ids = [...new Set(input.threads)]
      if (!ids.length || ids.length > MAX_PICKS) err(`Pick 1 to ${MAX_PICKS} threads.`)
      const runs = d.runs(projectId)
      const threads = new Map<string, { id: string; task: string }>()
      for (const id of ids) {
        const g = threadOf(runs, id) ?? err('One of those threads is no longer in this project.')
        threads.set(g.id, { id: g.id, task: g.head.task })
      }
      plan.set(stepId, { kind: 'threads', threads: [...threads.values()], setAt: now, state: 'waiting' })
    } else {
      const ids = [...new Set(input.steps)]
      if (!ids.length || ids.length > MAX_PICKS) err(`Pick 1 to ${MAX_PICKS} steps.`)
      if (ids.includes(stepId)) err('A step can’t wait for itself.')
      for (const id of ids) {
        const p = find(state, id) ?? err('One of those steps is no longer in the list.')
        if (p.status === 'dismissed') err(`${quote(p.title)} was dismissed, so it would never be done.`)
      }
      if (input.inOrder && ids.length > 1) {
        // "Do A, then B, then C, then this": B waits for A, C for B, this step for C.
        for (let i = 1; i < ids.length; i++) {
          const p = find(state, ids[i])!
          if (p.status !== 'open') err(`${quote(p.title)} has already been sent, so it can’t wait for another step. Put it first.`)
          plan.set(ids[i], { kind: 'steps', steps: [ids[i - 1]], setAt: now, state: 'waiting' })
        }
        plan.set(stepId, { kind: 'steps', steps: [ids[ids.length - 1]], setAt: now, state: 'waiting' })
      } else plan.set(stepId, { kind: 'steps', steps: ids, setAt: now, state: 'waiting' })
    }
    // No loops: the links as they'd be with this change.
    const links = linksOf(state.steps)
    for (const [id, t] of plan) links.set(id, t.kind === 'steps' ? (t.steps ?? []) : [])
    const loop = findLoop(links)
    if (loop) {
      const names = loop.map((id) => find(state, id)?.title ?? 'a step')
      err(`That would make a loop (${names.map(quote).join(' waits for ')}), so none of them could ever start. Pick a different order.`)
    }
    d.update(projectId, (s) => {
      for (const [id, t] of plan) {
        const x = find(s, id)
        if (x) x.trigger = t
      }
    })
    d.log?.(`set ${input.kind} on ${stepId}`)
    check(projectId)
  }

  function clear(projectId: string, stepId: string): void {
    d.update(projectId, (s) => {
      const x = find(s, stepId)
      if (x) delete x.trigger
    })
    check(projectId)
  }

  // Wait again (after a block): the step, and the steps blocked only because of it.
  function retry(projectId: string, stepId: string): void {
    const now = d.now()
    const step = find(d.get(projectId), stepId) ?? err('That step is no longer in the list.')
    const t = step.trigger ?? err('That step has no trigger.')
    if (step.status !== 'open') err('That step has already been sent or closed.')
    // A time that has passed: try again means start it now.
    if (t.kind === 'time' && (t.at ?? 0) <= now) return void runNow(projectId, stepId)
    d.update(projectId, (s) => {
      const again = new Set([stepId])
      rearm(find(s, stepId)!.trigger!, now)
      for (let changed = true; changed; ) {
        changed = false
        for (const x of s.steps) {
          const xt = x.trigger
          if (!xt || xt.state !== 'blocked' || !xt.cascade || again.has(x.id)) continue
          if (!(xt.steps ?? []).some((id) => again.has(id))) continue
          rearm(xt, now)
          again.add(x.id)
          changed = true
        }
      }
    })
    check(projectId)
  }

  // Start it now, whatever its trigger said (a missed time, or Try again on a passed one).
  async function runNow(projectId: string, stepId: string): Promise<void> {
    const step = find(d.get(projectId), stepId) ?? err('That step is no longer in the list.')
    if (!step.trigger) err('That step has no trigger.')
    if (step.status !== 'open') err('That step has already been sent or closed.')
    await fire(projectId, stepId, true)
  }

  // ---- Starting a step (once) ----

  async function fire(projectId: string, stepId: string, now_ = false): Promise<void> {
    const key = `${projectId}\u0000${stepId}`
    if (inFlight.has(key)) return
    const now = d.now()
    const why = d.paused(projectId)
    if (why) {
      // Due, but Evani.App is pausing or out of usage: on hold until work carries on.
      d.update(projectId, (s) => {
        const t = find(s, stepId)?.trigger
        if (!t || (t.state !== 'waiting' && !now_)) return
        if (now_) rearm(t, now)
        t.heldSince ??= now
        t.note = `Waiting for work to carry on: ${why.replace(/\.$/, '')}.`
      })
      planHeld()
      return
    }
    let step: NextStep | undefined
    d.update(projectId, (s) => {
      const x = find(s, stepId)
      const t = x?.trigger
      if (!x || !t || x.status !== 'open' || t.state === 'started' || (t.state !== 'waiting' && !now_)) return
      t.state = 'started'
      t.startedBy = 'trigger'
      t.firedAt = now
      t.reason = t.note = t.heldSince = undefined
      t.cascade = undefined
      step = { ...x }
    })
    if (!step) return
    inFlight.add(key)
    d.log?.(`start ${stepId} in ${projectId}`)
    try {
      await d.start(projectId, step)
    } catch (e) {
      d.update(projectId, (s) => {
        const t = find(s, stepId)?.trigger
        if (!t) return
        t.state = 'blocked'
        t.reason = `it couldn't be sent (${(e as Error).message || 'unknown error'}).`
      })
    } finally {
      inFlight.delete(key)
    }
  }

  // ---- Looking ----

  // A project's waiting triggers: anything due starts; blocks and misses are noted.
  function check(projectId: string): void {
    if (!running) return
    if (checking.has(projectId)) {
      again.add(projectId)
      return
    }
    checking.add(projectId)
    try {
      const state = d.get(projectId)
      if (state.steps.some((s) => s.trigger?.state === 'waiting')) {
        const runs = d.runs(projectId)
        const now = d.now()
        // On a copy first: the store is only written when something changed.
        const trial = evaluate(structuredClone(state), runs, now)
        let due = trial.due
        if (trial.changed) d.update(projectId, (s) => void (due = evaluate(s, runs, now).due))
        for (const id of due) void fire(projectId, id)
      }
    } finally {
      checking.delete(projectId)
    }
    if (again.delete(projectId)) check(projectId)
    else plan()
  }

  function checkAll(): void {
    for (const id of d.projectIds()) check(id)
    plan()
  }

  // The one timer: the earliest waiting time (not on hold), at most MAX_TIMER_MS away.
  function plan(): void {
    if (!running) return
    let next = Infinity
    let held = false
    for (const id of d.projectIds()) {
      for (const s of d.get(id).steps) {
        const t = s.trigger
        if (!t || t.state !== 'waiting' || s.status !== 'open') continue
        if (t.heldSince) held = true
        else if (t.kind === 'time' && t.at !== undefined) next = Math.min(next, t.at)
      }
    }
    if (held) planHeld()
    const wake = next === Infinity ? 0 : Math.min(next, d.now() + MAX_TIMER_MS)
    if (wake === timerFor && cancelTimer) return
    cancelTimer?.()
    cancelTimer = null
    timerFor = wake
    if (!wake) return
    cancelTimer = d.later(Math.max(0, wake - d.now()), () => {
      cancelTimer = null
      timerFor = 0
      checkAll()
    })
  }

  function planHeld(): void {
    if (cancelHeld || !running) return
    cancelHeld = d.later(HELD_RECHECK_MS, () => {
      cancelHeld = null
      checkAll()
    })
  }

  return {
    set,
    clear,
    retry,
    runNow,
    check,
    checkAll,
    // On launch (once Evani.App is healthy): missed times are noted, satisfied dependencies start.
    start(): void {
      running = true
      checkAll()
    },
    stop(): void {
      running = false
      cancelTimer?.()
      cancelHeld?.()
      cancelTimer = cancelHeld = null
      timerFor = 0
    },
    get running() {
      return running
    }
  }
}

export type StepTriggers = ReturnType<typeof createStepTriggers>
