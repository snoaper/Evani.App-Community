// A branch the merge line sends back is always picked up again (MERGE-04; docs/merge-line.md, "Sent back"). Pure: the
// app wires it (mergeLine.ts sendBack), the tests drive it with fakes (tests/mergeLineWake.test.mjs).
//
// Why (2026-11-27, this project): the line's notice went to four helpers that had already sent their final report. One
// woke and handed in again; three stayed "Queued: The previous worker has no confirmed execution end … no replay was
// started" until someone noticed by chance. Those three had been taken back after a Restart & update, so their claim in
// the Claude ledger was never settled when they ended (threadDirect.ts reattachClaudeHelper, fixed there), and a notice
// that isn't the owner's own words never releases such a claim (threadDirectCore.ts releaseEnd is for his reply only).
// The queue kept the failure on the message, so the line itself never heard that its notice went nowhere.
//
// Now, for each send-back, once:
//   - a helper that is working gets the notice as any message (it reads it at its next step);
//   - a finished helper whose end is confirmed is woken with it, in its own saved conversation;
//   - a finished helper whose end was left unconfirmed is released and woken only when the app's own process facts show
//     that nothing of it runs anywhere (the same look Resume, Try again and the owner's reply use: pausedEndStep);
//   - otherwise (it may still run, that can't be looked at, its owner stopped it, it is paused or archived, a later worker
//     carries its job on, or waking it failed) nothing is replayed: its thread keeps "Sent back: <reason>" and the
//     orchestrator is told at once, through the same "a helper needs help" message the stall watch uses.

import { HELP_LABEL_TAG } from '../shared/threadHelp'

export type ContinuationHold = 'closing' | 'unconfirmed' | null

/** What the app knows of the helper whose branch came back, read just before it acts. */
export interface SentBackFacts {
  exists: boolean
  archived?: boolean
  paused?: boolean
  stopped?: string | null // the owner's (or the orchestrator's) Stop still holds: its words (shared/stopHold.ts stopRefusal)
  carriedBy?: string // a later worker carries its job on (shared/carriedOn.ts replacedBy)
  working?: boolean // its own session runs, or it is a helper in the orchestrator's live session
  claude?: boolean // a Claude helper on a Claude account (the only kind with a ledger claim)
  hold?: ContinuationHold // its earlier session's claim (shared/claudePlacement.ts continuationHoldOf)
  alive?: boolean | null // a process of it runs (true), none does (false), couldn't be looked at (null)
}

export type SentBackStep = { act: 'deliver' } | { act: 'release'; then: 'deliver' } | { act: 'help'; why: string }

export const WHY_GONE = 'its thread is no longer in the project'
export const WHY_ARCHIVED = 'its thread is archived, so it was not woken'
export const WHY_PAUSED = 'its thread is paused, so it was not woken'
export const WHY_STILL_OPEN = "an earlier session of its helper may still be open on this PC, so it was not woken (nothing is ever started twice)"
export const WHY_UNREADABLE = "Evani.App couldn't check that no earlier session of its helper still runs, so it was not woken"

/** What to do with a sent-back notice for this helper. Never a second worker beside a live one, never a replay on a guess. */
export function sentBackStep(f: SentBackFacts): SentBackStep {
  if (!f.exists) return { act: 'help', why: WHY_GONE }
  if (f.archived) return { act: 'help', why: WHY_ARCHIVED }
  if (f.stopped) return { act: 'help', why: `it was stopped on purpose, so it was not woken (${f.stopped.replace(/[.\s]+$/, '')})` }
  if (f.paused) return { act: 'help', why: WHY_PAUSED }
  if (f.carriedBy) return { act: 'help', why: `a later worker (${f.carriedBy}) carries its job on, so the earlier one was not woken` }
  // Working: the notice reaches it at its next step, as any message does.
  if (f.working) return { act: 'deliver' }
  if (!f.claude || !f.hold) return { act: 'deliver' }
  if (f.alive === true) return { act: 'help', why: WHY_STILL_OPEN }
  if (f.alive !== false) return { act: 'help', why: WHY_UNREADABLE }
  return { act: 'release', then: 'deliver' }
}

/** How the notice's own delivery went, read from the queue after it was handed over. */
export type Delivery = { ok: true } | { ok: false; why: string }

export interface SentBackNotice { projectId: string; runId: string; entryId: string; branch: string; reason: string; text: string; task?: string }

export interface WakeDeps {
  facts(projectId: string, runId: string): Promise<SentBackFacts> | SentBackFacts
  /** Settle the leftover claims of a run nothing of which runs (true when any was settled). */
  release(runId: string): Promise<boolean> | boolean
  /** The notice into its own thread (queue.sendToThread): it wakes a finished helper in its saved conversation. */
  deliver(n: SentBackNotice): Promise<Delivery>
  /** The orchestrator, told at once (its chat queue). */
  help(projectId: string, text: string): void
  log?(line: string): void
}

export type WakeOutcome = 'delivered' | 'woken' | 'help' | 'again'

/** The orchestrator's "a helper needs help" message for a sent-back branch no one could wake. */
export function sentBackHelpText(n: SentBackNotice, why: string): string {
  const task = n.task ? ` ("${n.task.replace(/\s+/g, ' ').trim().slice(0, 120).replace(/"/g, "'")}")` : ''
  return `${HELP_LABEL_TAG} The merge line sent ${n.branch} back (not merged: ${n.reason.replace(/[.\s]+$/, '')}), and its helper ${n.runId}${task} was not picked up again by itself: ${why}. ` +
    `Its thread shows "Sent back" with that reason. Carry it on: thread_restart ${n.runId} (it continues from its saved conversation), or a fresh worker on the same branch, to fix it, run \`npm run test:quick\` again and hand it in again (\`npm run merge:hand-in\`). ` +
    `Don't merge the branch yourself, and never repeat a paid, publish, deploy or install step without checking it first. The line's notice: ${n.text}`
}

/** One send-back, handled once (`seen`: the entries already handled, by the line's entry id). */
export async function wakeSentBack(n: SentBackNotice, d: WakeDeps, seen: Set<string>): Promise<WakeOutcome> {
  if (seen.has(n.entryId)) return 'again'
  seen.add(n.entryId)
  const say = (line: string) => { try { d.log?.(`${n.branch}: ${line}`) } catch { /* a log line only */ } }
  const help = (why: string): WakeOutcome => {
    say(`its helper ${n.runId} was not picked up by itself (${why}); the orchestrator is told`)
    try { d.help(n.projectId, sentBackHelpText(n, why)) } catch (e) { say(`the orchestrator could not be told (${e instanceof Error ? e.message : String(e)})`) }
    return 'help'
  }
  let facts: SentBackFacts
  try {
    facts = await d.facts(n.projectId, n.runId)
  } catch (e) {
    return help(`its helper's state could not be read (${e instanceof Error ? e.message : String(e)})`)
  }
  const step = sentBackStep(facts)
  if (step.act === 'help') return help(step.why)
  let released = false
  if (step.act === 'release') {
    try {
      released = !!(await d.release(n.runId))
    } catch (e) {
      return help(`its earlier session's end could not be settled (${e instanceof Error ? e.message : String(e)})`)
    }
    if (!released) return help("its earlier session's end could not be settled")
    say(`its helper ${n.runId} had ended with nothing of it running; its leftover claim was settled so it carries on`)
  }
  let sent: Delivery
  try {
    sent = await d.deliver(n)
  } catch (e) {
    sent = { ok: false, why: e instanceof Error ? e.message : String(e) }
  }
  if (!sent.ok) return help(`waking it failed: ${sent.why.replace(/[.\s]+$/, '')}`)
  return released ? 'woken' : 'delivered'
}

/** The queue's word on one thread message after it was handed over: sent, waiting for its helper's next step, or not. */
export function deliveryOf(m: { state?: string; waitingFor?: string; deliveryError?: string } | undefined): Delivery {
  if (!m) return { ok: false, why: 'the notice was not kept in its thread' }
  if (m.deliveryError || m.waitingFor === 'retry') return { ok: false, why: m.deliveryError || 'it could not be delivered' }
  return { ok: true }
}
