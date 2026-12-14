// A helper entry that never started: a "ghost" that keeps its thread "working" (2026-11-03, Airport Manager: thread
// adcb1f3920a98234d / af1522a37074cf687). Pure (no Electron, no files): ghostWorker.ts reads the facts and applies it.
// Tests: tests/ghostWorker.test.mjs.
//
// Why it happened (5 Whys):
//  1. A thread showed "working", archiving refused ("still working"), a restart failed with "No conversation found with
//     session ID …", and a stall check ("no progress for N minutes") was raised every 10 minutes, for hours.
//  2. The thread's older entry (af15…, started 07:59:43, 0 steps, no end) was never running: no engine on this window,
//     none on the helper host. A later worker (adcb…, 07:59:57) carried its thread on and finished at 09:04.
//  3. A fresh helper's row is written before its engine starts (threadDirect.ts startFreshClaudeHelper: startOwnSessionRun,
//     then the packet, the file copy, the host, the SDK query). When one of those steps threw (the duplicate restart of
//     that minute), nothing ended the row; the same goes for an engine that died before its first step.
//  4. Nothing afterwards ever judged it dead: the stall watch's zero-token look saw "its worker's process isn't running"
//     and only asked the orchestrator again every 10 minutes (it never ends a run); thread tidy skips runs that were never
//     seen among the running tasks and own-session runs; the resume engine tried a conversation that was never written.
//  5. Deepest cause: nothing owned the question "did this entry ever start?", so a row with no process and no conversation
//     stayed "working" forever, and the real worker's finished thread stayed behind it.
// Fix: this decision (called by the thread tidy, the stall check and the thread tools) plus an end for a failed start.
//
// Still there after that fix's Restart & update (2026-11-03, 18:42): its first test had the chain backwards (the ghost
// carrying the real worker on), but in Airport Manager the ghost is the OLDER entry and the real worker carries it on.
// For such an entry its own leftovers (a saved conversation of a start that took no step, an end or a "doing now" line
// from the attempt, a wait it recorded) still read as "may be picked back up", so it was never ended. A later worker
// carrying its thread on settles that: nothing ever picks this entry up again (a fresh helper is refused while its carrier
// exists, the resume engine settles it as carried on elsewhere, its steps are refused as handed on), so only a process of
// its own still running keeps it open. It is ended in place (its thread is the carrier's; nothing is archived on its own).

import type { AgentRun } from '../shared/types'
import { closeArchivedRun } from './threadTidyCore'

// An entry younger than this is still starting (a fresh helper's packet, file copy, host and first reply).
export const GHOST_GRACE_MS = 10 * 60_000
export const NEVER_STARTED_LABEL = 'Never started'

export interface GhostFacts {
  now: number
  /** An engine of it runs: in a session of this window, kept on the helper host waiting to be taken back, or on a host's record. */
  engineAlive: boolean
  /** The orchestrator's session reports it as a running task. */
  liveTask: boolean
  /** Its start or restart is being prepared right now in this window. */
  starting: boolean
  /** Paused, or held by a pause of yours, usage or an update. */
  held: boolean
  /** A question or permission of its own waits on you. */
  asking: boolean
  /** Its conversation exists (a transcript file, or an OpenAI helper's thread id). Unknown counts as found. */
  conversationFound: boolean
  /** A later worker carries its thread on (that worker's id): nothing picks this entry back up any more. */
  carriedBy?: string
}

const lastOf = (r: AgentRun): number => Math.max(r.lastAt ?? 0, r.startedAt ?? 0)

/** The later worker that carries this entry's thread on, if any. */
export const carrierOf = (runs: readonly AgentRun[], run: AgentRun): AgentRun | undefined =>
  runs.find((r) => r.id !== run.id && r.continues === run.id)

/**
 * Could this open entry be a ghost, whatever its age? (Not ended, no step, nothing of it running as far as the record
 * says.) `carried`: a later worker carries its thread on, so what it left from an attempt (an end of a pick-up, a
 * "doing now" line, a wait, a handover mark) no longer means it may still be picked back up.
 */
const ghostShaped = (run: AgentRun, carried = false): boolean => {
  if (run.endedAt || run.paused) return false
  if (run.sessionId || run.worker === 'app-studio') return false // not Evani.App's own to judge
  if ((run.steps ?? 0) > 0 || run.files?.length) return false // a step: it started
  if (carried) return run.end?.kind !== 'stopped' || !!run.end.restored
  // An end that says "working again after a try" (phase running) with no step since is a pick-up that never started too.
  if (run.end && run.end.phase !== 'running') return false
  if (run.waitingFor || run.handedOver) return false
  return !run.now
}

/** The cheap part, from the run alone: could this be a ghost, once the rest is looked at? */
export function ghostCandidate(run: AgentRun, now: number, graceMs = GHOST_GRACE_MS, carried = false): boolean {
  return ghostShaped(run, carried) && now - lastOf(run) >= graceMs
}

/** When the youngest ghost-shaped entry comes of age, to look again then (undefined: none waits). */
export function ghostCheckAt(runs: readonly AgentRun[], now: number, graceMs = GHOST_GRACE_MS): number | undefined {
  let at: number | undefined
  for (const r of runs) if (ghostShaped(r, !!carrierOf(runs, r)) && lastOf(r) + graceMs > now) at = Math.min(at ?? Infinity, lastOf(r) + graceMs)
  return at
}

/**
 * Why this entry never started (plain words), or null: it may be running, or isn't a ghost. Every doubt is "not a ghost":
 * a real running helper, one waiting on the helper host to be taken back, or one that is just starting is never ended.
 */
export function neverStartedWhy(run: AgentRun, f: GhostFacts, graceMs = GHOST_GRACE_MS): string | null {
  const carried = !!f.carriedBy
  if (!ghostCandidate(run, f.now, graceMs, carried)) return null
  if (f.engineAlive || f.liveTask || f.starting || f.held || f.asking) return null
  // A saved conversation could still be picked up, unless a later worker already carries its thread on.
  if (f.conversationFound && !carried) return null
  const min = Math.max(1, Math.round((f.now - lastOf(run)) / 60_000))
  if (carried) return `it was added ${min} minutes ago and took no step; no helper process runs for it (not in this app, not on the helper host), and a later worker (${f.carriedBy}) carried its thread on`
  return `it was added ${min} minutes ago but no helper process runs for it (not in this app, not on the helper host), it took no step and has no saved conversation`
}

/**
 * Ends it as "never started" (mutates). It is out of the thread it was added to (that thread is what it was before the
 * attempt, so its real worker's report and its restart tools work again) and sits in Archived with the reason. One a
 * later worker carries on stays in that worker's thread, ended, and is not archived on its own. Nothing is picked back
 * up: no end is recorded, so no try, no check-in and no report follow. Returns whether anything changed.
 */
export function applyNeverStarted(runs: AgentRun[], runId: string, why: string, now: number): boolean {
  const run = runs.find((r) => r.id === runId)
  if (!run || run.endedAt) return false
  run.endedAt = now
  run.now = undefined
  delete run.paused
  delete run.waitingFor
  // An end left from an attempt (a pick-up due, sent or "working again") never happened: nothing picks it up now.
  if (run.end && run.end.kind !== 'stopped') delete run.end
  const joined = run.continues
  run.neverStarted = { at: now, why, ...(joined ? { continued: joined } : {}) }
  const carried = runs.some((r) => r.continues === run.id)
  // Only a run nothing else continues leaves its thread (a later worker may already sit behind it).
  if (joined && !carried) {
    delete run.continues
    delete run.continuesWhy
  }
  if (!run.archived && !carried) run.archived = { at: now, reason: `Never started: ${why}.`, label: NEVER_STARTED_LABEL, auto: true }
  if (run.archived) closeArchivedRun(run) // its open help request moves to the history
  else if (run.help) {
    // Not archived (its thread is the carrier's): its stall flag is settled all the same.
    run.helpHistory = [...(run.helpHistory ?? []), { ...run.help, resolvedAt: now, resolvedBy: `Never started: ${why}.` }]
    delete run.help
  }
  return true
}

/** Why an old entry with no step was kept open, in a few words (for the log: the next miss says which check held it). */
export function keptOpenWhy(run: AgentRun, f: GhostFacts): string {
  const out: string[] = []
  if (f.engineAlive) out.push('a process of it runs')
  if (f.liveTask) out.push('the orchestrator reports it running')
  if (f.starting) out.push('it is starting')
  if (f.held) out.push('held by a pause')
  if (f.asking) out.push('it asks you something')
  if (f.conversationFound && !f.carriedBy) out.push('its conversation is saved')
  if (!f.carriedBy) {
    if (run.end && run.end.phase !== 'running') out.push(`its end says ${run.end.kind}/${run.end.phase ?? '-'}`)
    if (run.waitingFor) out.push('it waits for other work')
    if (run.handedOver) out.push('it handed over')
    if (run.now) out.push('it shows a "doing now" line')
  } else if (run.end?.kind === 'stopped') out.push('stopped on purpose')
  return out.join('; ') || 'unknown'
}

/**
 * Looks at every candidate run and ends the ones that never started. `factsOf` is asked only for candidates (the cheap
 * test first), so the file and host lookups it makes are rare. A throwing lookup means "unknown": that run is left alone.
 * Returns the ids it ended, with the reason. `kept` hears an old entry with no step that stays open, and why.
 */
export function sweepGhosts(
  runs: readonly AgentRun[],
  o: { now: number; graceMs?: number; only?: readonly string[]; factsOf(run: AgentRun): GhostFacts; end(runId: string, why: string): void; kept?(runId: string, why: string): void }
): { id: string; why: string }[] {
  const out: { id: string; why: string }[] = []
  for (const run of runs) {
    if (o.only && !o.only.includes(run.id)) continue
    const carrier = carrierOf(runs, run)
    const loose = !run.endedAt && !run.paused && !run.sessionId && !(run.steps ?? 0) && o.now - lastOf(run) >= (o.graceMs ?? GHOST_GRACE_MS)
    if (!ghostCandidate(run, o.now, o.graceMs, !!carrier)) {
      if (loose) o.kept?.(run.id, keptOpenWhy(run, { now: o.now, engineAlive: false, liveTask: false, starting: false, held: false, asking: false, conversationFound: false, ...(carrier ? { carriedBy: carrier.id } : {}) }))
      continue
    }
    let why: string | null = null
    let facts: GhostFacts | null = null
    try {
      facts = { ...o.factsOf(run), ...(carrier ? { carriedBy: carrier.id } : {}) }
      why = neverStartedWhy(run, facts, o.graceMs)
    } catch {
      why = null
    }
    if (!why) {
      o.kept?.(run.id, facts ? keptOpenWhy(run, facts) : 'its facts could not be read')
      continue
    }
    o.end(run.id, why)
    out.push({ id: run.id, why })
  }
  return out
}
