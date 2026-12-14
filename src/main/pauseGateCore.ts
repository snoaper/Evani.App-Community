// The one gate every session starter asks while Restart & update (or Pause all
// and quit) is pending, so no kind of session can slip past the pause. Asked here:
// messages to orchestrators and web chats (chat.ts), workers on another account,
// Claude or Codex (workerAccount.ts), QQloop's reviewers ("critics", qqReviewer.ts),
// one-shot `claude -p` runs (claude.ts runClaude: the prompt engineer, the Next
// steps review, describe, project map...), EVANI AI (tessHome.ts, tessAgent.ts),
// keep-warm pings and App Studio edits. The scheduler, Next steps auto-start and
// the safeguard retry ask the same pause through pausedWhy (pauseFlags.ts);
// research and step triggers send through the message queue, held while it's on.
//
//   level 'starts'  "Wait until finished": what is running carries on; nothing
//                   new starts: no worker (any account, Claude or Codex), no
//                   QQloop reviewer. Only a helper run a step already going
//                   needs (claude.ts runClaude) still may.
//   level 'all'     The pause proper (and an update on hold): nothing new starts,
//                   and every running side session's next tool call is refused
//                   (preTool), so it ends its turn at that boundary, with its
//                   output kept. Nothing is ever cut off mid-reply here.
//   exempt          On hold, Evani.App's own project runs (its orchestrator fixes
//                   the update); everything else stays paused, except EVANI AI
//                   (not project work: you can talk to her while it's on hold).
//
//   ask(kind, ...)  May this start now? A message with words (an orchestrator's or
//                   a web chat's) is queued instead (`queue`), to run once when the
//                   pause ends or, after the restart, from the resume plan
//                   (ResumePlan.starts). Anything else is refused with a plain reason.
//   claim(id)       Takes a queued start, once: it never runs twice.
//   track(...)      A side session working right now (a reviewer's turn, a helper
//                   run, a web chat's turn): the pause waits for it (sideBusy) up to
//                   its backstop instead of cutting it off and losing its tokens.
//
// Zero tokens: plain logic and events, no model calls, no Electron. The only
// import is the pausing refusal's wording (toolGate.ts). Tests: tests/pauseGate.test.mjs.

import type { ResumeStart } from '../shared/types'
import { PAUSE_DENY_REASON } from './toolGate'

export type StartKind =
  | 'orchestrator' // a message to a project's orchestrator
  | 'webChat' // a message to a web chat
  | 'worker' // a worker on another Claude account (its own session)
  | 'codex' // a Codex worker on an OpenAI account
  | 'reviewer' // QQloop's reviewer
  | 'tess' // EVANI AI: her conversation, and her one-shot runs (command summaries, deciding for you)
  | 'helper' // a one-shot `claude -p` run (prompt engineer, Next steps review, describe, map, ...)
  | 'keepWarm'
  | 'appStudio'
  | 'gameAi' // the Evani.dev tab's Talk to the AI session (evaniDevAiCore.ts)

// Kinds that only ever run inside a step already going (a helper its tool call needs):
// "Wait until finished" lets them finish that step. A worker on another account, a Codex
// worker or a QQloop review round is new work, so it waits for the restart like the rest.
const INSIDE_A_TURN = new Set<StartKind>(['helper'])
// Not project work: runs while an update is on hold (only the pause proper stops it).
const NOT_PROJECT_WORK = new Set<StartKind>(['tess'])

export type GateLevel = 'starts' | 'all'

export interface GatePending {
  level: GateLevel
  why: string // in plain words
  exempt?: string | null // the one project that runs (an update on hold)
  hold?: boolean // an update on hold (not the pause itself): EVANI AI runs
}

export type GateAnswer = { go: true } | { go: false; why: string; queued?: ResumeStart }

export interface SideRun {
  id: number
  kind: StartKind
  label: string
  projectId?: string
  busy: boolean
  since: number
}

export const UPDATE_WHY = 'Evani.App is pausing to restart and update.'
export const QUEUED_NOTE = 'Evani.App is pausing to restart and update, so this waits: it goes out by itself once Evani.App is back.'

export function createPauseGate(o: { now?: () => number; newId?: () => string } = {}) {
  const now = o.now ?? Date.now
  let n = 0
  const newId = o.newId ?? (() => `start-${now().toString(36)}-${(++n).toString(36)}`)
  let pending: GatePending | null = null
  const queued: ResumeStart[] = []
  const claimed = new Set<string>()
  const side = new Map<number, SideRun>()
  let sideN = 0
  const clearListeners: (() => void)[] = []
  const queuedListeners: ((s: ResumeStart) => void)[] = []
  const runners = new Map<ResumeStart['kind'], (s: ResumeStart) => Promise<void> | void>()
  // Workers the pause stopped at a safe point: paused, not finished (QQloop keeps their loop open).
  const pausedAgents = new Set<string>()

  // Why `kind` may not start in `projectId` now, or null.
  function blocked(kind: StartKind, projectId?: string | null): string | null {
    if (!pending) return null
    if (projectId && pending.exempt && projectId === pending.exempt) return null
    if (pending.hold && NOT_PROJECT_WORK.has(kind)) return null
    if (pending.level === 'starts' && INSIDE_A_TURN.has(kind)) return null
    return pending.why
  }

  function ask(kind: StartKind, a: { projectId?: string | null; label?: string; queue?: { kind: ResumeStart['kind']; projectId: string; text: string; shown?: string; auto?: boolean } } = {}): GateAnswer {
    const why = blocked(kind, a.projectId)
    if (!why) return { go: true }
    if (!a.queue) return { go: false, why }
    const start: ResumeStart = {
      id: newId(),
      kind: a.queue.kind,
      projectId: a.queue.projectId,
      text: a.queue.text,
      ...(a.queue.shown !== undefined ? { shown: a.queue.shown } : {}),
      ...(a.queue.auto ? { auto: true } : {}),
      label: a.label ?? kind,
      at: now()
    }
    queued.push(start)
    for (const l of queuedListeners) {
      try {
        l({ ...start })
      } catch {
        // A listener's problem isn't the gate's.
      }
    }
    return { go: false, why, queued: start }
  }

  // Takes a queued start to run it: once only (null if it's gone or already taken).
  function claim(id: string): ResumeStart | null {
    if (claimed.has(id)) return null
    const i = queued.findIndex((s) => s.id === id)
    claimed.add(id)
    if (i < 0) return null
    return queued.splice(i, 1)[0]
  }

  // Runs one start through its runner, once (a plan's starts after the restart, or the queue when the pause ends).
  async function run(s: ResumeStart): Promise<boolean> {
    if (claimed.has(s.id)) return false
    claimed.add(s.id)
    const i = queued.findIndex((q) => q.id === s.id)
    if (i >= 0) queued.splice(i, 1)
    const runner = runners.get(s.kind)
    if (!runner) return false
    await runner(s)
    return true
  }

  function set(next: GatePending | null): void {
    const was = pending
    pending = next
    if (was && !next) {
      for (const l of clearListeners) {
        try {
          l()
        } catch {
          // A listener's problem isn't the gate's.
        }
      }
    }
  }

  // Runs what was queued now (the pause ended without a restart: cancelled, or resumed from hold).
  async function drain(): Promise<number> {
    let count = 0
    for (const s of [...queued]) {
      try {
        if (await run(s)) count++
      } catch {
        // One that couldn't go doesn't stop the rest.
      }
    }
    return count
  }

  function track(kind: StartKind, label: string, projectId?: string | null, busy = true) {
    const id = ++sideN
    side.set(id, { id, kind, label, ...(projectId ? { projectId } : {}), busy, since: now() })
    return {
      busy(on: boolean): void {
        const r = side.get(id)
        if (r) {
          r.busy = on
          if (on) r.since = now()
        }
      },
      end(): void {
        side.delete(id)
      }
    }
  }

  return {
    set,
    pending: (): GatePending | null => pending,
    // The pause proper (not "Wait until finished"): running side sessions stop at their next tool call.
    toolsBlocked: (projectId?: string | null): boolean => !!pending && pending.level === 'all' && !(projectId && pending.exempt === projectId),
    blocked,
    ask,
    claim,
    run,
    drain,
    queued: (): ResumeStart[] => queued.map((s) => ({ ...s })),
    // Who runs a queued start of each kind (chat.ts / index.ts register them).
    setRunner(kind: ResumeStart['kind'], fn: (s: ResumeStart) => Promise<void> | void): void {
      runners.set(kind, fn)
    },
    onClear(fn: () => void): void {
      clearListeners.push(fn)
    },
    // Something was queued (pauseControl.ts saves it into a resume plan already written).
    onQueued(fn: (s: ResumeStart) => void): void {
      queuedListeners.push(fn)
    },
    track,
    // Side sessions working right now (the pause waits for them, up to its backstop).
    sideBusy: (): SideRun[] => [...side.values()].filter((r) => r.busy).map((r) => ({ ...r })),
    // A side session's PreToolUse answer: {} to go on, or the pausing refusal (end the turn now).
    preTool(projectId?: string | null): object {
      if (!pending || pending.level !== 'all' || (projectId && pending.exempt === projectId)) return {}
      return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: PAUSE_DENY_REASON } }
    },
    setPausedAgents(ids: Iterable<string>): void {
      pausedAgents.clear()
      for (const id of ids) pausedAgents.add(id)
    },
    addPausedAgents(ids: Iterable<string>): void {
      for (const id of ids) pausedAgents.add(id)
    },
    isPausedAgent: (id: string): boolean => pausedAgents.has(id)
  }
}

export type PauseGate = ReturnType<typeof createPauseGate>

// The one Evani.App uses: pauseControl.ts sets it from the pause's phase; every starter asks it.
export const pauseGate = createPauseGate()
