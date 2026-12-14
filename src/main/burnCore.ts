// Burn mode's run (see src/shared/burn.ts for what it is): one project's Next
// steps, one at a time, until the list is done, usage reaches the auto-pause
// level, the usage window resets, or you stop it. Plain logic with every
// outside thing passed in, so tests/burn.test.mjs drives it with a fake clock;
// src/main/burn.ts wires it to the chats, Threads, Next steps and usage.
//
// Each run, per project:
//
//   running   the next step goes to the orchestrator once the project is idle
//             (nothing running, nothing queued, Claude ready). A step is
//             finished once the project has been idle for SETTLE_MS after it
//             (its threads reported back and the orchestrator's turn ended).
//             Its outcome: the orchestrator's "BURN: ..." line, else what its
//             threads and turn did (see settle). A step that ends with
//             something only you may do (classifyBurnStep: deploy, post...)
//             only goes as far as ready for review; the rest is left for you.
//             It runs the steps open when it started, and any you add while
//             it runs; new suggestions (the review's or Claude's) wait for you.
//   stopping  you pressed Stop, usage reached the auto-pause level, or the
//             window reset: the current step finishes, nothing else starts.
//   ended     a summary until you close it.
//
// While a run is running or stopping, the project's commits, pushes, questions
// to you and so on are blocked (burnGate.ts, setGate). A permission prompt
// nobody answers within PERMISSION_WAIT_MS is declined, so the step can go on
// without it (and it's noted). Paused by Evani.App (an update, or the usage
// pause): the run ends at once.

import type { AgentRun, NextStep } from '../shared/types'
import { workerLabel, type WorkerPolicy } from '../shared/workers'
import {
  burnBrief,
  burnEndText,
  burnHeadroom,
  burnHeldBack,
  burnTally,
  burnWorker,
  classifyBurnStep,
  parseBurnResult,
  type BurnBlock,
  type BurnEndReason,
  type BurnOutcome,
  type BurnPreview,
  type BurnRun,
  type BurnStepResult,
  type BurnUsage,
  type BurnView
} from '../shared/burn'
import { safetyAllows } from '../shared/away'
import type { SafetyCategory, SafetyLevel } from '../shared/safety'

export const TICK_MS = 3_000
export const SETTLE_MS = 15_000 // idle this long after a step's work: it's finished
export const PERMISSION_WAIT_MS = 3 * 60_000 // then a permission prompt nobody answered is declined
export const START_WAIT_MS = 3 * 60_000 // Claude not ready by then: give up
export const STALE_RUN_MS = 10 * 60_000 // a thread "running" with nothing else going on for this long is a leftover
const MAX_BLOCKED = 50
const MAX_ASSUMPTIONS = 12
const MAX_FILES = 200

// A thread's own result: it reported back. One that handed over to a fresh
// worker ("Keep workers lean") also has a summary, but its work isn't finished:
// only its successor's report counts.
export const threadDone = (r: Pick<AgentRun, 'summary' | 'handedOver'>): boolean => !!r.summary?.trim() && !r.handedOver

export const PERMISSION_DECLINE_REASON =
  "Burn mode is on and nobody is there to approve this, so it was declined. Don't retry it; carry on with the rest of the step without it, " +
  'and say in your report what needed approval.'

export interface BurnProjectState {
  connected: boolean // its orchestrator is running
  starting: boolean // starting, or not signed in yet
  failed: boolean // Claude couldn't start (not signed in, it stopped...)
  busy: boolean // mid-turn
  running: number // threads still running
  tasks: number // background tasks Claude Code reports
  queued: number // messages waiting in its queue
}

export interface BurnDeps {
  now(): number
  newId(): string
  exists(projectId: string): boolean
  projectName(projectId: string): string
  projectPath(projectId: string): string
  account(projectId: string): string // the account it runs on now
  accounts(): { id: string; label: string }[] // the signed-in accounts it could burn
  moveTo(projectId: string, account: string): Promise<void> // to burn another account (its conversation goes along)
  policy(projectId: string): WorkerPolicy
  openSteps(projectId: string): NextStep[] // in order
  usage(account: string): BurnUsage | null
  threshold(): number // the auto-pause level (Settings)
  pausedWhy(projectId: string): string | null
  project(projectId: string): BurnProjectState
  ensureChat(projectId: string): Promise<void>
  send(projectId: string, step: NextStep, text: string): Promise<void> // marks it sent and sends it
  interrupt(projectId: string): Promise<void>
  lastReply(projectId: string): { id: string; text: string } | null
  runsSince(projectId: string, since: number): AgentRun[]
  returnStep(projectId: string, stepId: string): void // back in the Next steps list
  permissionsWaiting(projectId: string): { id?: string; label: string; since: number; step?: { category: SafetyCategory; why: string } }[]
  declinePermissions(projectId: string, reason: string): void
  // Your safety level (src/shared/safety.ts): a waiting step it allows goes ahead at
  // once instead of being declined. Unset: "Ask me for everything" (declined, as before).
  safety?(): SafetyLevel
  allowPermission?(projectId: string, id: string): void
  // Your safety guide as agents get it, for the project ('' when there's none).
  safetyGuideNote?(projectId: string): string
  uncommitted(projectId: string): Promise<number | undefined>
  setGate(projectId: string, on: boolean): void
  notice(projectId: string, text: string, tone?: 'info' | 'error'): void
  notify?(title: string, body: string): void
  emit(views: BurnView[]): void
  load(): BurnRun[]
  save(runs: BurnRun[]): void
  log?(line: string): void
}

// What the running step needs beyond what's saved.
interface Live {
  sentAt: number
  replyBefore?: string // the orchestrator's latest reply when it was sent (a new one is its answer)
  turns: ('ok' | 'error' | 'stopped')[]
  idleSince?: number // quiet since then
  staleSince?: number // only threads that look like leftovers, since then
}

const active = (run: BurnRun | undefined): run is BurnRun => !!run && run.phase !== 'ended'
const clip = (text: string, max: number) => {
  const t = text.replace(/\s+/g, ' ').trim()
  return t.length > max ? `${t.slice(0, max - 1)}…` : t
}

export function createBurnController(deps: BurnDeps) {
  const runs = new Map<string, BurnRun>() // the latest run per project
  const live = new Map<string, Live>()
  const waitStart = new Map<string, number>() // waiting for Claude to start, since
  const staleSince = new Map<string, number>() // only leftover "running" threads, since
  const ticking = new Set<string>()
  const again = new Set<string>()
  const starting = new Set<string>() // moving to the chosen account, about to start

  // A run saved while Evani.App closed: it ended then.
  let closedMidRun = false
  for (const saved of deps.load()) {
    if (!saved?.projectId || !Array.isArray(saved.steps)) continue
    if (saved.phase !== 'ended') {
      closedMidRun = true
      for (const s of saved.steps) if (!s.outcome) Object.assign(s, { outcome: 'unfinished' as BurnOutcome, why: 'Evani.App closed while it was running.', endedAt: saved.startedAt })
      Object.assign(saved, { phase: 'ended', endReason: 'restart', endedAt: deps.now(), current: undefined, waiting: undefined, stopWhy: undefined })
    }
    runs.set(saved.projectId, saved)
  }
  if (closedMidRun) persist()

  function persist(): void {
    try {
      deps.save([...runs.values()])
    } catch (e) {
      deps.log?.(`couldn't save: ${(e as Error).message}`)
    }
  }

  function changed(): void {
    persist()
    deps.emit(views())
  }

  // ---- Which steps ----

  // The open steps it hasn't tried yet, in the list's order. Once it runs: the
  // ones open when it started and the ones you add, not new suggestions.
  function candidates(run: Pick<BurnRun, 'projectId' | 'steps'> & { startedAt?: number }): NextStep[] {
    const tried = new Set(run.steps.map((s) => s.stepId))
    const since = run.startedAt
    return deps
      .openSteps(run.projectId)
      .filter((step) => step.status === 'open' && !tried.has(step.id) && (since === undefined || !(step.createdAt > since) || (step.source === 'you' && !step.addedBy)))
  }

  // "Left for you: deploying it." for a step that ends with something only you may do.
  const heldBackOf = (step: NextStep): string | undefined => {
    const check = classifyBurnStep(step)
    return check.ok ? undefined : burnHeldBack(check.risks)
  }

  // ---- Views ----

  // An account's name ("Account 2"), and whether there's more than one to tell apart.
  const accountName = (id: string) => deps.accounts().find((a) => a.id === id)?.label ?? id
  const severalAccounts = () => deps.accounts().length > 1

  function view(run: BurnRun): BurnView {
    const remaining = active(run) && deps.exists(run.projectId) ? candidates(run).length : 0
    const usage = deps.usage(run.account) ?? undefined
    return {
      ...run,
      projectName: deps.exists(run.projectId) ? deps.projectName(run.projectId) : 'A removed project',
      remaining,
      ...(usage ? { usage } : {}),
      ...(severalAccounts() || run.movedFrom ? { accountName: accountName(run.account) } : {}),
      ...(run.movedFrom ? { movedFromName: accountName(run.movedFrom) } : {})
    }
  }

  function views(): BurnView[] {
    return [...runs.values()].filter((r) => r.phase !== 'ended' || !r.dismissed).map(view)
  }

  // What the start dialog shows, for the account you picked to burn (default: the one the project is on).
  function preview(projectId: string, wanted?: string): BurnPreview {
    const current = deps.account(projectId)
    const list = deps.accounts()
    const account = wanted || current
    const threshold = deps.threshold()
    const usage = deps.usage(account) ?? undefined
    const runnable = candidates({ projectId, steps: [] })
    const policy = deps.policy(projectId)
    const signedIn = account === current || list.some((a) => a.id === account)
    const why = signedIn ? cantStart(projectId, runnable.length, usage, threshold, account, current) : "That account isn't signed in to Evani.App."
    return {
      projectId,
      projectName: deps.projectName(projectId),
      account,
      currentAccount: current,
      ...(list.length > 1 || account !== current
        ? {
            accountLabel: accountName(account),
            accounts: list.map((a) => {
              const u = deps.usage(a.id)
              return { id: a.id, label: a.label, ...(u ? { usage: u } : {}) }
            })
          }
        : {}),
      runnable: runnable.map((s) => {
        const choice = burnWorker(s, policy)
        const heldBack = heldBackOf(s)
        return {
          id: s.id,
          title: s.title,
          worker: choice.worker.name,
          workerLabel: workerLabel(choice.worker, true),
          ...(choice.why ? { why: choice.why } : {}),
          ...(heldBack ? { heldBack } : {})
        }
      }),
      ...(usage ? { usage } : {}),
      threshold,
      ...(why ? { cantStart: why } : {})
    }
  }

  function cantStart(projectId: string, runnable: number, usage: BurnUsage | undefined, threshold: number, account: string, current: string): string | null {
    if (active(runs.get(projectId)) || starting.has(projectId)) return 'Burn mode is already running in this project.'
    const moving = account !== current
    // A usage pause only covers its own account's projects: moving to another account lifts it.
    const paused = deps.pausedWhy(projectId)
    if (paused && !moving) return `Work in this project is paused right now (${paused}). Burn mode can start once it carries on.`
    const on = severalAccounts() || moving ? ` on ${accountName(account)}` : ''
    if (burnHeadroom(usage, threshold) === 0) return `Usage${on} is already at the ${threshold}% level where Evani.App pauses work, so there's nothing left to burn.`
    if (!runnable) return 'There are no next steps to work through.'
    if (moving) {
      const p = deps.project(projectId)
      if (p.busy || p.running > 0 || p.queued > 0) return `It's working right now, so it can't move to ${accountName(account)} yet. Burn mode can start once it's idle.`
    }
    return null
  }

  // ---- Start and stop ----

  // `wanted`: the account to burn. If the project is on another one, it moves there first.
  async function start(projectId: string, wanted?: string): Promise<BurnView> {
    const check = preview(projectId, wanted)
    if (check.cantStart) throw new Error(check.cantStart)
    const { account, currentAccount: from } = check
    if (account !== from) {
      starting.add(projectId)
      try {
        await deps.moveTo(projectId, account)
      } finally {
        starting.delete(projectId)
      }
      if (deps.account(projectId) !== account) throw new Error(`It couldn't move to ${accountName(account)}, so burn mode didn't start.`)
    }
    const threshold = deps.threshold()
    const usage = deps.usage(account) ?? undefined
    const runnable = candidates({ projectId, steps: [] })
    if (!runnable.length) throw new Error('There are no next steps to work through.')
    const now = deps.now()
    const run: BurnRun = {
      id: deps.newId(),
      projectId,
      account,
      startedAt: now,
      phase: 'running',
      threshold,
      ...(usage?.session?.resetsAt && usage.session.resetsAt > now ? { windowResetsAt: usage.session.resetsAt } : {}),
      ...(account !== from ? { movedFrom: from } : {}),
      steps: [],
      blocked: []
    }
    runs.set(projectId, run)
    deps.setGate(projectId, true)
    const held = runnable.filter((s) => heldBackOf(s)).length
    deps.notice(
      projectId,
      `Burn mode started${severalAccounts() || run.movedFrom ? ` on ${accountName(account)}` : ''}: working through ${runnable.length} next step${runnable.length === 1 ? '' : 's'} one at a time` +
        `${held ? ` (${held} only as far as ready for review: the last part, like deploying or posting, is left for you)` : ''}. ` +
        'Nothing will be committed, pushed, posted or released; you review it all at the end.'
    )
    deps.log?.(`started in ${projectId}: ${runnable.length} to run, ${held} held back at ready for review`)
    changed()
    void advance(projectId)
    return view(run)
  }

  // "after-step": the current step finishes, nothing else starts. "now": the current step is stopped too (it goes back in the list).
  async function stop(projectId: string, mode: 'after-step' | 'now'): Promise<BurnView | null> {
    const run = runs.get(projectId)
    if (!active(run)) return run ? view(run) : null
    if (mode === 'now' || !run.current) {
      if (run.current) {
        finishCurrent(run, 'stopped', 'You stopped it.')
        try {
          await deps.interrupt(projectId)
        } catch {
          // It stops anyway when its turn ends.
        }
      }
      end(run, mode === 'now' ? 'stopped-now' : 'stopped')
    } else {
      run.phase = 'stopping'
      run.stopWhy = 'stopped'
      changed()
    }
    return view(run)
  }

  // Pause: nothing new starts and the current step waits (the project's work is
  // paused with it, burn.ts); Resume carries on from the same step.
  function pause(projectId: string): BurnView | null {
    const run = runs.get(projectId)
    if (!active(run)) return run ? view(run) : null
    if (run.phase !== 'paused') {
      run.pausedFrom = run.phase === 'stopping' ? 'stopping' : 'running'
      run.phase = 'paused'
      changed()
    }
    return view(run)
  }

  function resume(projectId: string): BurnView | null {
    const run = runs.get(projectId)
    if (!active(run)) return run ? view(run) : null
    if (run.phase === 'paused') {
      run.phase = run.pausedFrom ?? 'running'
      run.pausedFrom = undefined
      const l = live.get(projectId)
      if (l) {
        l.idleSince = undefined
        l.staleSince = undefined
      }
      waitStart.delete(projectId)
      changed()
      void advance(projectId)
    }
    return view(run)
  }

  function dismiss(projectId: string): void {
    const run = runs.get(projectId)
    if (!run || run.phase !== 'ended') return
    run.dismissed = true
    changed()
  }

  // ---- Events ----

  function noteTurnEnd(projectId: string, outcome: 'ok' | 'error' | 'stopped'): void {
    live.get(projectId)?.turns.push(outcome)
    void advance(projectId)
  }

  // A blocked step (burnGate.ts): logged; a question becomes an assumption of the current step.
  function noteBlocked(projectId: string, agent: string, block: BurnBlock, detail: string): void {
    const run = runs.get(projectId)
    if (!active(run)) return
    const current = run.steps.find((s) => s.stepId === run.current)
    if (block.kind === 'ask') {
      if (current && detail.trim() && current.assumptions.length < MAX_ASSUMPTIONS) current.assumptions.push(clip(detail, 300))
    } else if (run.blocked.length < MAX_BLOCKED) {
      run.blocked.push({ at: deps.now(), agent, kind: block.kind, what: block.what, ...(detail ? { detail: clip(detail, 300) } : {}), ...(current ? { step: current.title } : {}) })
    }
    changed()
  }

  // ---- Running ----

  async function tick(): Promise<void> {
    for (const run of [...runs.values()]) if (active(run)) await advance(run.projectId)
  }

  // One at a time per project; asked again meanwhile (a turn ended, a step settled): once more after.
  async function advance(projectId: string): Promise<void> {
    if (ticking.has(projectId)) return void again.add(projectId)
    ticking.add(projectId)
    try {
      do {
        again.delete(projectId)
        await step(projectId)
      } while (again.has(projectId))
    } catch (e) {
      deps.log?.(`${projectId}: ${(e as Error).message}`)
    } finally {
      ticking.delete(projectId)
    }
  }

  function overLimit(run: BurnRun): boolean {
    return burnHeadroom(deps.usage(run.account) ?? undefined, run.threshold) === 0
  }

  async function step(projectId: string): Promise<void> {
    const run = runs.get(projectId)
    if (!active(run)) return
    if (!deps.exists(projectId)) return end(run, 'error')
    // You paused it: it waits, with its step, until you press Resume.
    if (run.phase === 'paused') return
    const now = deps.now()

    // Paused by Evani.App (an update, or the usage pause near the limit): stop here.
    const paused = deps.pausedWhy(projectId)
    if (paused) {
      if (run.current) finishCurrent(run, 'paused', 'Evani.App paused the work; it carries on when the pause ends.')
      return end(run, run.stopWhy === 'usage' || overLimit(run) ? 'usage' : 'paused')
    }

    // The session window's end, once a reading has it (none yet when it started before the window did).
    if (run.windowResetsAt === undefined) {
      const resets = deps.usage(run.account)?.session?.resetsAt
      if (resets && resets > run.startedAt) {
        run.windowResetsAt = resets
        changed()
      }
    }

    // Usage at the auto-pause level, or the window it started in has reset: no new steps.
    if (run.phase === 'running') {
      const why: BurnEndReason | null = overLimit(run) ? 'usage' : run.windowResetsAt !== undefined && now >= run.windowResetsAt ? 'reset' : null
      if (why) {
        if (!run.current) return end(run, why)
        run.phase = 'stopping'
        run.stopWhy = why
        changed()
      }
    }

    if (run.current) return watch(run, now)
    if (run.phase === 'stopping') return end(run, run.stopWhy ?? 'stopped')

    // The next step, once the project is idle and Claude is ready.
    const p = deps.project(projectId)
    if (!p.connected || p.starting || p.failed) {
      const since = waitStart.get(projectId)
      if (since === undefined) waitStart.set(projectId, now)
      // Not signed in, or it keeps stopping: give up (after a first try to start it).
      else if (now - since > START_WAIT_MS || (p.failed && now - since > 10_000)) return end(run, 'error')
      setWaiting(run, 'starting Claude for this project…')
      if (!p.connected) await deps.ensureChat(projectId)
      return
    }
    waitStart.delete(projectId)
    const othersRunning = p.busy || p.tasks > 0 || p.queued > 0
    if (othersRunning || p.running > 0) {
      // Threads left "running" with nothing else going on are leftovers (a stopped worker sends no end).
      if (!othersRunning) {
        if (!staleSince.has(projectId)) staleSince.set(projectId, now)
        if (now - staleSince.get(projectId)! < STALE_RUN_MS) return setWaiting(run, 'waiting for the work already running to finish…')
      } else {
        staleSince.delete(projectId)
        return setWaiting(run, 'waiting for the work already running to finish…')
      }
    }
    staleSince.delete(projectId)

    const runnable = candidates(run)
    const next = runnable[0]
    if (!next) return end(run, 'done')
    await send(run, next, runnable.length)
  }

  function setWaiting(run: BurnRun, text: string): void {
    if (run.waiting === text) return
    run.waiting = text
    changed()
  }

  async function send(run: BurnRun, next: NextStep, runnable: number): Promise<void> {
    const projectId = run.projectId
    const choice = burnWorker(next, deps.policy(projectId))
    const index = run.steps.length + 1
    const check = classifyBurnStep(next)
    const guide = deps.safetyGuideNote?.(projectId)
    const text = burnBrief(next, choice.worker, index, run.steps.length + runnable, check) + (guide ? `\n\n${guide}` : '')
    const heldBack = check.ok ? undefined : burnHeldBack(check.risks)
    const result: BurnStepResult = {
      stepId: next.id,
      title: next.title,
      worker: choice.worker.name,
      ...(choice.why ? { workerWhy: choice.why } : {}),
      startedAt: deps.now(),
      threads: [],
      files: [],
      assumptions: [],
      ...(heldBack ? { heldBack } : {})
    }
    run.steps.push(result)
    run.current = next.id
    run.waiting = undefined
    live.set(projectId, { sentAt: result.startedAt, replyBefore: deps.lastReply(projectId)?.id, turns: [] })
    changed()
    try {
      await deps.send(projectId, next, text)
    } catch (e) {
      live.delete(projectId)
      run.current = undefined
      Object.assign(result, { outcome: 'failed' as BurnOutcome, why: `It couldn't be sent: ${(e as Error).message}`, endedAt: deps.now() })
      deps.returnStep(projectId, next.id)
      changed()
    }
  }

  // The running step: decline permission prompts nobody answers; finished once idle for SETTLE_MS.
  function watch(run: BurnRun, now: number): void {
    const projectId = run.projectId
    const l = live.get(projectId) ?? { sentAt: run.steps[run.steps.length - 1]?.startedAt ?? now, turns: [] }
    live.set(projectId, l)
    const current = run.steps.find((s) => s.stepId === run.current)
    // A step your safety level allows goes ahead at once (noted); the rest wait, then are declined.
    const level = deps.safety?.()
    if (level && deps.allowPermission) {
      for (const w of deps.permissionsWaiting(projectId)) {
        if (!w.id || !safetyAllows(level, w.step?.category)) continue
        deps.allowPermission(projectId, w.id)
        if (current && current.assumptions.length < MAX_ASSUMPTIONS) current.assumptions.push(`Allowed by your safety level: ${clip(w.label, 200)}.`)
        changed()
      }
    }
    const stuck = deps.permissionsWaiting(projectId).filter((w) => now - w.since >= PERMISSION_WAIT_MS && !(level && deps.allowPermission && w.id && safetyAllows(level, w.step?.category)))
    if (stuck.length) {
      deps.declinePermissions(projectId, PERMISSION_DECLINE_REASON)
      if (current) for (const w of stuck) if (current.assumptions.length < MAX_ASSUMPTIONS) current.assumptions.push(`Needed your OK to: ${clip(w.label, 200)} (declined, as nobody was there to answer).`)
      changed()
    }
    const p = deps.project(projectId)
    const quiet = !p.busy && p.tasks === 0 && p.queued === 0
    if (!quiet) {
      l.idleSince = l.staleSince = undefined
      return
    }
    // Its threads still "running" with nothing else going on: wait, unless they're leftovers (a stopped worker sends no end).
    const running = deps.runsSince(projectId, l.sentAt).filter((r) => !r.endedAt).length
    if (running && p.connected) {
      l.staleSince ??= now
      if (now - l.staleSince < STALE_RUN_MS) {
        l.idleSince = undefined
        return
      }
    }
    l.idleSince ??= now
    if (now - l.idleSince < SETTLE_MS) return
    settle(run, l)
    // Straight on to the next one (or the end).
    again.add(projectId)
  }

  // How the step went: the orchestrator's "BURN: ..." line, else its threads and turn.
  function settle(run: BurnRun, l: Live): void {
    const projectId = run.projectId
    const current = run.steps.find((s) => s.stepId === run.current)
    if (!current) return
    const runs = deps.runsSince(projectId, l.sentAt)
    current.threads = runs.map((r) => ({ id: r.id, task: r.task, ok: threadDone(r) }))
    current.files = relative(projectId, runs.flatMap((r) => r.files ?? []))
    const reply = deps.lastReply(projectId)
    const fresh = reply && reply.id !== l.replyBefore ? reply.text : ''
    const said = parseBurnResult(fresh)
    const anyOk = current.threads.some((t) => t.ok)
    let outcome: BurnOutcome = 'ready'
    let why: string | undefined
    if (said.outcome === 'needs-you') {
      outcome = 'needs-you'
      why = said.why ?? "The orchestrator said it can't go on without you."
    } else if (said.outcome === 'ready') outcome = 'ready'
    else if (l.turns[0] === 'error' && !anyOk) {
      outcome = 'failed'
      why = "The orchestrator's turn ended with an error."
    } else if (l.turns[0] === 'stopped' && !anyOk) {
      outcome = 'failed'
      why = 'It was stopped before it finished.'
    } else if (current.threads.length && !anyOk) {
      outcome = 'failed'
      why = 'Its threads ended without a report.'
    } else if (!fresh && !current.threads.length) {
      outcome = 'failed'
      why = 'Nothing came back from the orchestrator.'
    }
    current.outcome = outcome
    if (why) current.why = why
    current.endedAt = deps.now()
    if (outcome !== 'ready') deps.returnStep(projectId, current.stepId)
    run.current = undefined
    live.delete(projectId)
    changed()
  }

  function relative(projectId: string, files: string[]): string[] {
    const root = deps.projectPath(projectId).replace(/[\\/]+$/, '')
    const out = new Set<string>()
    for (const f of files) {
      const inside = f.toLowerCase().startsWith(root.toLowerCase() + '\\') || f.toLowerCase().startsWith(root.toLowerCase() + '/')
      out.add(inside ? f.slice(root.length + 1).replace(/\\/g, '/') : f)
    }
    return [...out].slice(0, MAX_FILES)
  }

  // The running step ends without settling (stopped, paused, Evani.App closing...).
  function finishCurrent(run: BurnRun, outcome: BurnOutcome, why: string): void {
    const current = run.steps.find((s) => s.stepId === run.current)
    const l = live.get(run.projectId)
    if (current) {
      const runs = deps.runsSince(run.projectId, l?.sentAt ?? current.startedAt)
      current.threads = runs.map((r) => ({ id: r.id, task: r.task, ok: threadDone(r) }))
      current.files = relative(run.projectId, runs.flatMap((r) => r.files ?? []))
      Object.assign(current, { outcome, why, endedAt: deps.now() })
      if (outcome === 'stopped') deps.returnStep(run.projectId, current.stepId)
    }
    run.current = undefined
    live.delete(run.projectId)
  }

  function end(run: BurnRun, reason: BurnEndReason): void {
    if (run.phase === 'ended') return
    if (run.current) finishCurrent(run, reason === 'paused' || reason === 'usage' ? 'paused' : 'unfinished', 'It was still running when burn mode ended; it finishes as normal work.')
    Object.assign(run, { phase: 'ended', endReason: reason, endedAt: deps.now(), waiting: undefined, stopWhy: undefined })
    waitStart.delete(run.projectId)
    staleSince.delete(run.projectId)
    deps.setGate(run.projectId, false)
    changed()
    const tally = burnTally(run)
    const name = deps.exists(run.projectId) ? deps.projectName(run.projectId) : 'the project'
    const moved = run.movedFrom ? ` It still runs on ${accountName(run.account)}; the summary can move it back to ${accountName(run.movedFrom)}.` : ''
    deps.notice(run.projectId, `Burn mode finished: ${tally}. ${burnEndText(run)} Nothing was committed. The summary is in the Next steps tab.${moved}`)
    deps.notify?.(`Burn mode finished in ${name}`, `${tally}. ${burnEndText(run)} Nothing was committed.`)
    deps.log?.(`ended in ${run.projectId}: ${reason}; ${tally}`)
    // How many files are waiting to be reviewed in the project now.
    if (deps.exists(run.projectId))
      void deps
        .uncommitted(run.projectId)
        .then((n) => {
          if (n === undefined || runs.get(run.projectId) !== run) return
          run.uncommitted = n
          changed()
        })
        .catch(() => {})
  }

  return {
    start,
    stop,
    pause,
    resume,
    dismiss,
    preview,
    views,
    tick,
    advance,
    noteTurnEnd,
    noteBlocked,
    isActive: (projectId: string) => active(runs.get(projectId))
  }
}

export type BurnController = ReturnType<typeof createBurnController>
