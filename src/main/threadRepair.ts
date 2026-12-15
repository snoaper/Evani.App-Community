// Orchestrator-first recovery for Needs help, and the orchestrator's thread repair tools, wired to
// the app (the rules: threadRecoveryCore.ts and threadRepairCore.ts; the tools: threadRepairTool.ts).
// Runs on activity changes (at most every SWEEP_MS) and its own wake-ups, never a loop. No model
// calls of its own: it sends the orchestrator a message, the same way the other check-ins do
// (workerResume.ts checkIn), and the restart and repair tools message a thread's own worker the
// way your reply in the thread does (queue.sendToThread). Nothing is ever deleted.

import type { AgentRun } from '../shared/types'
import type { StuckTaskInfo } from '../shared/crashReports'
import type { ThreadRecovery } from '../shared/threadRecovery'
import { addLog } from '../shared/threadRecovery'
import { sourceOf } from '../shared/askUser'
import { unrecordedCarrier } from './carriedOnRouteCore'
import { deliveryConfirmedFor } from '../shared/promptGroups'
import { handedToOf, settledHandover } from '../shared/handoverDelivery'
import { archiveRuns, endNeverStarted, endRuns, endReplaced, getActivity, onActivityChange, recordCarriedOn, setPlan, setRunEnd, unarchiveThread, updateExternalRun } from './activity'
import { askRequests, onAskList, settleAttention } from './askUserControl'
import { ownerStopHolds } from '../shared/workerEnd'
import { openAsksKey } from '../shared/threadRecovery'
import { promptStagesRuntime } from './promptStagesBridge'
import type { ConceptCardFacts } from '../shared/promptStages'
import * as chat from './chat'
import { dropJobPause, jobPauses, pauseJobByOrchestrator, resumeJobByOrchestrator } from './jobPause'
import { holdLateStarters } from './threadPauseGate'
import { ownerAsked } from './ownerSaid'
import { archivedForOwnerLine, pausedByOrchestratorLine, resumedForOwnerLine } from './ownerSaidCore'
import { isVibeDeckPaused } from './pausedWorkers'
import { queue } from './queueControl'
import { getState } from './store'
import { headless } from './health'
import { factsFor, viewFactsFor } from './threadOverview'
import { createRecoveryDesk, needsHelpFrom, type NeedsHelpItem, type RecoveryDesk } from './threadRecoveryCore'
import { OWNER_ARCHIVE_RESTORE_REFUSAL } from '../shared/ownerArchive'
import { archiveFor } from '../shared/archiveKey'
import { CARD_SOURCES, startWhenClosed, decideEdit, decideRepairArchive, decideRestart, decideRestore, repairReview, decideThreadPause, decideThreadResume, type ArchivePick, type OwnerAsked, type PausedBy, refusalText, repairArchiveText, repairFactsFrom, repairOutcome, stuckReport, usageWaitWords, type EditDecision, type EditInput, type RepairDelivery, type RepairFacts, type RestartKind } from './threadRepairCore'
import { claudeContinuationState, confirmClaudeContinuation } from './claudePlacement'
import { ownSessionWorkers, stopOwnSessionWorker } from './ownSessionWorkers'
import { replacedBy } from '../shared/carriedOn'
import { groupThreads } from '../shared/threadChain'
import { ladderOf } from '../shared/threadRecovery'
import { setThreadRepairDesk, type RepairAnswer } from './threadRepairTool'
import { moveTask } from './startBinding'
import { carryOnUsageNow, checkIn, checkInHold, markHealthy, pendingFor, transientHold, usageWaitsOf } from './workerResume'
import { onStepBlocked } from './planCore'
import { classifyBlock, plainWhy } from '../shared/stepBlock'
import { NO_ACTION } from '../shared/noticeSource'
import { waitIndex } from '../shared/dependencyWait'
import { findProject } from './store'
import { workLogFor } from './workLog'
import { checkFacts, editedOutside } from './doneGateCore'
import { confirmDelivery, staleHandover } from './deliveryConfirmCore'
import { judgeEvidence, reportedFiles } from './deliveryEvidenceCore'
import { gitFileStates } from './deliveryEvidence'
import type { DeliveryEvidence } from '../shared/deliveryEvidence'
import { isHandoverNote } from './leanCore'
import { unconfirmedFrom, type ConfirmOutcome } from './threadRecoveryCore'
import type { Project } from '../shared/types'
import { groupDeliveries } from '../shared/threadOverview'
import { CARD_WAIT_MS, dueReports } from './deliveryReportCore'
import { setupStuckWork } from './stuckWork'
import { setPromptArchived } from './threadTidy'
import { closeThreads, onThreadClosed } from './closingArchive'
import { closingText } from './closingArchiveCore'
import { endNeverStartedRuns, ghostFacts } from './ghostWorker'
import { sweepGhosts } from './ghostWorkerCore'
import { decideFixState, doneBeforeDropWhy, fixStateText } from './orchestratorUnstickCore'
import { handInRecorded } from './handInCheck'
import { lifeOf, remedyFor } from './sessionLife'
import { toolGate } from './toolGate'
import { resumeOn } from './jobResumeMode'
import { resumeViaEngine } from './jobResumeHook'
import { jobRecordsOf } from './jobShadow'
// Stage 6 T5 (tools.orchestratorDirect): the job record's truth for the thread tools (orchestratorDirect.ts, loaded when used).
import { directMode } from './orchestratorDirectMode'
import { directDifference } from './orchestratorDirectCore'
import { noteDirectDifference } from '../shared/toolsShadow'
import type { Refusal, RepairArchiveDecision, RepairTruth } from './threadRepairCore'
import { decideRequestGroupArchive, decideRequestRowArchive, findArchivedRequestRow, requestGroupOf, requestGroups, requestOnlyGroups, requestRowIdOf, type RequestRowFacts } from './requestRowCore'

const SWEEP_MS = 5_000
const ARCHIVED_LABEL = 'Archived by the orchestrator'
const log = (line: string) => console.log(`[recovery] ${line}`)

const runOf = (projectId: string, id: string): AgentRun | undefined => getActivity(projectId).runs.find((r) => r.id === id)
const setRecovery = (projectId: string, id: string, recovery: ThreadRecovery) => updateExternalRun(projectId, id, { recovery })

async function repairFacts(projectId: string): Promise<RepairFacts> {
  // A helper entry that never started (no process anywhere, no saved conversation) holds a thread "working" for ever:
  // ended first, so archive, restart and repair see the thread as it is (ghostWorkerCore.ts).
  try { endNeverStartedRuns(projectId) } catch (e) { log(`never-started check failed: ${e instanceof Error ? e.message : String(e)}`) }
  const f = await factsFor(projectId)
  const held = new Set<string>()
  const ownerPaused = new Set<string>()
  const pausedBy = new Map<string, PausedBy>()
  // Pauses only: the user's job pause, the orchestrator's own (thread_pause, ORCH-36) and Evani.App's own (Restart &
  // update, Pause all). A wait for usage is never one of them: its own facts (usageWaitsOf) say whether an account has
  // room now, and if not, until when.
  for (const v of jobPauses()) {
    if (v.projectId !== projectId) continue
    held.add(v.agentId)
    if (v.by !== 'orchestrator') ownerPaused.add(v.agentId)
    // A move to the other PC (by 'handoff') is the owner's own click: it counts as his.
    pausedBy.set(v.agentId, { by: v.by === 'orchestrator' ? 'orchestrator' : 'owner', at: v.pausedAt, phase: v.phase, ...(v.reason ? { reason: v.reason } : {}) })
  }
  for (const r of f.runs) if (isVibeDeckPaused(r.id) && !r.endedAt) held.add(r.id)
  let usage: Awaited<ReturnType<typeof usageWaitsOf>> | undefined
  try { usage = await usageWaitsOf(projectId, f.runs) } catch (e) { log(`usage waits couldn't be read: ${e instanceof Error ? e.message : String(e)}`) }
  const built = repairFactsFrom(f, { held, ownerPaused, pausedBy, ...(usage ? { usage } : {}), asks: askRequests().filter((r) => r.projectId === projectId) })
  // Running helpers stuck in a lost review call (the stall watch's own zero-token look, sessionLifeCore.ts 'lost-review').
  const lostReview = new Map<string, string>()
  for (const r of f.runs) {
    if (r.endedAt) continue
    try {
      const sign = lifeOf(r.id)
      if (sign?.kind === 'lost-review') lostReview.set(r.id, sign.what)
    } catch { /* an unreadable look is no stuck call */ }
  }
  const base = lostReview.size ? { ...built, lostReview } : built
  // Stage 6 T5: the job record's truth decides with the switch on; in its shadow it is only worked out, to compare.
  const mode = directMode()
  if (mode === 'off') return base
  try {
    const { repairTruth } = await import('./orchestratorDirect')
    const truth = repairTruth(projectId, f.runs, held, f.now)
    return mode === 'on' ? { ...base, truth } : { ...base, shadowTruth: truth }
  } catch (e) {
    log(`the job record's truth couldn't be read: ${e instanceof Error ? e.message : String(e)}`)
    return base
  }
}

// ---- Stage 6 T5: the job record's truth (orchestratorDirect.ts) ----

// The kind of a refusal the truth answers ("still working", "being picked back up"), or null for any other.
const liveKind = (why: string): string | null => (/still working/i.test(why) ? 'still working' : /picking it back up/i.test(why) ? 'being picked back up' : null)
// In the shadow: where today refused a thread as still working or being picked back up and the job record wouldn't.
function noteTruth(tool: string, today: readonly Refusal[], direct: readonly Refusal[]): void {
  for (const r of today) {
    const kind = liveKind(r.why)
    if (!kind || direct.some((x) => x.id === r.id && liveKind(x.why) === kind)) continue
    const line = directDifference('any', tool, `refused: ${kind}`, direct.some((x) => x.id === r.id) ? 'refused for another reason' : 'acts')
    if (line) noteDirectDifference(line)
  }
}
const liveOrClosing = (d: RepairArchiveDecision): Refusal[] => [...d.refused, ...d.closing.map((c) => ({ ok: false as const, id: c.id, title: c.title, why: "It's still working (closing)." }))]
const refusalsOf = (d: { ok: boolean } | { refused: Refusal[] }): Refusal[] => ('refused' in d ? d.refused : d.ok ? [] : [d as Refusal])
// The action runs: the thread it acts on is settled to match the job record (a turn that ended gets its end; a pick-up
// the action carries on or clears is let go). The words go on the thread's log.
async function settle(projectId: string, runIds: readonly string[], truth: RepairTruth | undefined, action: string): Promise<void> {
  if (!truth || !runIds.length) return
  try {
    const { settleTruth } = await import('./orchestratorDirect')
    const said = settleTruth(projectId, runIds, truth)
    if (said.length) note(projectId, runIds[0], action, `Before this: ${said.join('; ')}.`)
  } catch (e) {
    log(`couldn't settle ${runIds[0]}: ${e instanceof Error ? e.message : String(e)}`)
  }
}
const threadOf = (projectId: string, id: string): string[] => {
  const runs = getActivity(projectId).runs
  return groupThreads([...runs]).find((g) => g.segments.some((x) => x.id === String(id ?? '').trim()))?.segments.map((x) => x.id) ?? []
}

// Rung 2 closed the thread's worker(s) and a fresh one carries the job on: each earlier worker of it without an end gets it
// on record now (activity.ts endReplaced), so none counts as running, alarms or is picked back up beside the fresh one
// (2026-11-13, ChimpDuty: the closed worker read as running for hours). The ids whose end was recorded now.
function closeReplaced(projectId: string, before: readonly string[], freshId: string): string[] {
  return before.filter((id) => id !== freshId && endReplaced(projectId, id, freshId))
}

// The facts the request-only rows need (requestRowCore.ts).
async function requestFacts(projectId: string): Promise<RequestRowFacts> {
  const f = await factsFor(projectId)
  const held = new Set(f.pausedJobs)
  for (const v of jobPauses()) if (v.projectId === projectId) held.add(v.agentId)
  return { ...f, pausedJobs: held, pausing: toolGate.isClosedFor(projectId) }
}

// Stage 5 S2: with the job record's views, so a job the record says only waits gets no notice (jobs.readers on).
const needsHelp = async (projectId: string): Promise<NeedsHelpItem[]> => needsHelpFrom(await viewFactsFor(projectId))

let desk: RecoveryDesk | null = null

// ---- The confirmation pass (deliveryConfirmCore.ts) ----

async function confirmRun(projectId: string, run: AgentRun): Promise<ConfirmOutcome> {
  const project = findProject(projectId)
  const endedAt = run.endedAt
  if (!endedAt) return 'skip'
  // Its work log, whichever AI it ran on (workLog.ts); a Claude worker's background checks are resolved
  // from their notifications (doneGateCore.ts resolveBackground).
  const { events, lastWords } = await workLogFor(project, run)
  const report = lastWords || run.summary || ''
  const d = confirmDelivery({ run, report, facts: events ? checkFacts(events, project.path) : null, handoverNote: isHandoverNote(report, false) })
  if (d.kind === 'skip') return 'skip'
  const now = Date.now()
  const patch: Partial<AgentRun> = { deliveryChecked: endedAt }
  if (d.check) patch.check = d.check
  if (d.clearHandover) Object.assign(patch, { handedOver: undefined, handedOverWhy: undefined, finishedElsewhere: undefined, summary: report.slice(0, 2000) })
  const logged = (action: string, text: string) => {
    const rec = runOf(projectId, run.id)?.recovery
    if (rec) patch.recovery = { ...rec, log: addLog(rec.log, { at: now, by: 'evani', action, text }) }
  }
  if (d.kind === 'confirm') {
    patch.deliveryConfirmed = { by: 'evani', at: now, endedAt, why: d.why, ...(events && editedOutside(events, project.path) ? { outside: true } : {}) }
    logged('confirmed', `Delivery confirmed by Evani.App: ${d.why}`)
    updateExternalRun(projectId, run.id, patch)
    log(`${run.id}: delivery confirmed (${d.why})`)
    return 'confirmed'
  }
  if (d.kind === 'rerun') {
    patch.deliveryRerun = endedAt
    logged('rerun', 'Asked it once to finish its work and report, since nothing confirmed it was done.')
    updateExternalRun(projectId, run.id, patch)
    try {
      await queue.sendToThread(projectId, run.id, d.text, 'steer')
      log(`${run.id}: asked once to finish and report`)
      return 'rerun'
    } catch (e) {
      log(`${run.id}: could not re-run it (${e instanceof Error ? e.message : String(e)})`)
      return 'judge'
    }
  }
  updateExternalRun(projectId, run.id, patch)
  if (d.kind === 'failing') return 'failing'
  log(`${run.id}: delivery left to the orchestrator (${d.why})`)
  return 'judge'
}

// The orchestrator's own zero-token delivery check (deliveryEvidenceCore.ts): its report, git on the
// files its report lists, and its checks in its transcript. No model call.
async function verifyDelivery(projectId: string, item: NeedsHelpItem): Promise<DeliveryEvidence | null> {
  const project = findProject(projectId)
  const run = runOf(projectId, item.run.id) ?? item.run
  if (!run.endedAt) return null
  const { events, lastWords, unreadable } = await workLogFor(project, run)
  const report = lastWords || item.report || run.summary || ''
  const handoverNote = isHandoverNote(report, false)
  const handover = handoverNote || (!!run.finishedElsewhere && run.finishedElsewhere.by !== 'commit' && !staleHandover({ run, handoverNote }))
  const files = await gitFileStates(project.path, reportedFiles(report), run.startedAt)
  return judgeEvidence({ report, handover, files, facts: events ? checkFacts(events, project.path) : null, ...(unreadable ? { logUnreadable: unreadable } : {}), folder: project.path }, Date.now(), run.endedAt)
}

function makeDesk(): RecoveryDesk {
  return createRecoveryDesk({
    now: () => Date.now(),
    needsHelp,
    runs: (projectId) => getActivity(projectId).runs,
    setRecovery,
    // A stop or pause that isn't the owner's doesn't hold it here: it goes to the orchestrator (checkInHold handOff).
    hold: (projectId, run) => checkInHold(projectId, runOf(projectId, run.id) ?? run, { handOff: true }),
    reviewWaits: (projectId, run) => {
      try {
        const rt = promptStagesRuntime(), r = rt?.origin(projectId, run.id)
        const v = r ? rt!.view(r) : undefined
        return !!v && (v.qq === 'reviewing' || v.qqAuto === 'retrying')
      } catch { return false }
    },
    askOrchestrator: (projectId, text, runs) =>
      checkIn(projectId, runs[0], text, runs.length === 1 ? `Checking on “${runs[0].task.replace(/\s+/g, ' ').trim()}”: it is in Pending action.` : `Checking on ${runs.length} threads in Pending action.`, runs.length === 1 ? runs[0].id : null, { repairThreads: runs.map(r => r.id) }, { handOff: true }),
    canSendNow: (projectId) => {
      const s = chat.chatStatus(projectId)
      return s.open && s.connected && !s.busy && !s.starting
    },
    schedule(at, fn) {
      const t = setTimeout(fn, Math.max(0, at - Date.now()))
      t.unref?.()
      return () => clearTimeout(t)
    },
    log,
    awaiting: (projectId, run) => {
      const runs = getActivity(projectId).runs
      return waitIndex(runs)(runs.find((r) => r.id === run.id) ?? run) !== null
    },
    unconfirmed: async (projectId) => unconfirmedFrom(await factsFor(projectId)),
    confirm: (projectId, run) => confirmRun(projectId, runOf(projectId, run.id) ?? run),
    pending: (projectId, run) => pendingFor(projectId, runOf(projectId, run.id) ?? run),
    transient: (projectId, run) => transientHold(projectId, runOf(projectId, run.id) ?? run),
    // Nothing waits on you: its worker is told to carry on, the way thread_repair messages it.
    carryOn: async (projectId, run, text) => {
      const hold = checkInHold(projectId, runOf(projectId, run.id) ?? run)
      if (hold) throw new Error(hold)
      await queue.sendToThread(projectId, run.id, text, 'steer')
    },
    notice: (projectId, text, run) => chat.postNotice(projectId, text, 'info', undefined, { source: { label: run.task, threadId: run.id }, next: NO_ACTION }),
    // Done with proof (its final report, and its own commit for a release step): its plan ticked off,
    // its failed end cleared (it counts as delivered), and its "couldn't finish" card done with.
    finish: (projectId, run, plan, why) => {
      setPlan(projectId, run.id, plan)
      updateExternalRun(projectId, run.id, { end: undefined })
      void settleAttention((r) => r.projectId === projectId && r.agentId === run.id && r.state === 'pending' && sourceOf(r) === 'failed', `It is done (${why}).`)
    },
    verifyDelivery,
    // Its own check matched: recorded as thread_edit delivered records it, for its latest end. A blocked
    // delivery stage is settled only by the orchestrator's confirmation (promptStages.ts waivableBlocker),
    // which this check stands in for; an unconfirmed thread takes Evani.App's, as the confirmation pass does.
    confirmDelivered: (projectId, item, why) => {
      const run = runOf(projectId, item.run.id) ?? item.run
      if (!run.endedAt) return
      const by = item.reason === 'delivery unconfirmed' ? 'evani' : 'orchestrator'
      updateExternalRun(projectId, run.id, { deliveryConfirmed: { by, at: Date.now(), endedAt: run.endedAt, why }, deliveryChecked: run.endedAt })
    },
    // Rung 3 when its asks ran out after rungs 1 and 2: the same report and stop as thread_edit cant_fix.
    reportStuck: async (projectId, run, reason) => {
      const g = groupThreads([...getActivity(projectId).runs]).find((t) => t.segments.some((s) => s.id === run.id))
      if (!g) return null
      let f: RepairFacts | null = null
      try {
        f = await repairFacts(projectId)
      } catch {
        f = null // the report goes without its review fields
      }
      return rungThree(projectId, g.head.id, stuckReport(g, ladderOf(g.segments, Date.now()), reason, { review: f?.reviewViews?.get(g.head.id), reviewStatus: f ? repairReview(f, g.head) : undefined, waiting: f?.status.get(g.head.id)?.own }), reason)
    }
  })
}

const note = (projectId: string, id: string, action: string, text: string) => {
  try {
    desk?.noteAction(projectId, id, action, text)
  } catch {
    // The log is best effort; the action itself already happened.
  }
}
// The same line, for the helper host's own self-heal (helperHost.ts: a helper it took back by itself).
export const noteThreadAction = note
const err = (e: unknown): RepairAnswer => ({ text: `Could not do it: ${e instanceof Error ? e.message : String(e)}`, isError: true })

// ---- Hung helpers (hungHelperCore.ts) ----
// The thread's running workers that read "still working" but can't move: judged on its own facts (its engine on the
// helper host, its session's live signs), and the safeguard's look at an open shell step's programs before any cut.
async function hungFor(projectId: string, f: RepairFacts, id: string): Promise<Map<string, { act: 'take-back' | 'interrupt' | 'keep'; why: string }>> {
  const out = new Map<string, { act: 'take-back' | 'interrupt' | 'keep'; why: string }>()
  const g = groupThreads([...f.runs]).find((x) => x.segments.some((s) => s.id === id))
  if (!g) return out
  const { judgeHung, shellBusy, BUSY_LOOK_GAP_MS } = await import('./hungHelperCore')
  const { hostedStateOf } = await import('./helperHost')
  const { progressOf } = await import('./sessionLife')
  const { heldByStop } = await import('../shared/stopHold')
  const now = Date.now()
  for (const r of g.segments) {
    if (r.endedAt) continue
    try {
      const hosted = hostedStateOf(r.id)
      const p = progressOf(r.id)
      const facts = {
        now,
        ended: false,
        stopped: heldByStop(r) || !!r.archived,
        paused: !!r.paused || f.held.has(r.id) || toolGate.jobPaused(r.id),
        ...(hosted ? { hosted } : {}),
        ...(p ? { own: { ...p, lastProgressAt: Math.max(p.lastProgressAt, r.lastAt ?? 0, r.startedAt ?? 0) } } : {})
      }
      let v = judgeHung(facts)
      if (v?.act === 'probe') {
        // The safeguard: two looks at its open shell step's programs, a few seconds apart; any work, and it is left alone.
        const step = p?.openSteps.find((s) => s.command)
        let busy: 'busy' | 'idle' | 'unknown' = 'unknown'
        if (step?.command) {
          const { commandsCpu } = await import('./bgProbe')
          const look = async () => {
            const m = await commandsCpu([{ id: step.id, command: step.command! }])
            return m ? (m.get(step.id) ?? null) : undefined
          }
          const a = await look()
          await new Promise((res) => setTimeout(res, BUSY_LOOK_GAP_MS))
          busy = shellBusy(a, await look())
        }
        v = judgeHung({ ...facts, stepBusy: busy })
      }
      if (v && v.act !== 'probe') out.set(r.id, v)
    } catch (e) {
      log(`${r.id}: hung look failed (${e instanceof Error ? e.message : String(e)}); left alone`)
    }
  }
  return out
}

// Releases one hung worker while it runs: taken back (its engine on the helper host had no window), or its stuck turn
// cut off (its own session's remedy). True when it was.
async function releaseHung(projectId: string, runId: string, v: { act: 'take-back' | 'interrupt'; why: string }): Promise<boolean> {
  const { releaseLine, interruptNote } = await import('./hungHelperCore')
  let ok = false
  if (v.act === 'take-back') ok = await (await import('./helperHost')).takeBackRunNow(projectId, runId, v.why)
  else ok = await remedyFor(runId, { kind: 'silent', busy: false, what: v.why, note: interruptNote(v.why) }, true)
  if (ok) note(projectId, runId, 'release', releaseLine(v, 'orchestrator'))
  log(`${runId}: hung ${v.act} for the orchestrator: ${ok ? 'done' : 'could not be done'} (${v.why})`)
  return ok
}

// Fresh on a hung worker: its engine is ended (on the helper host, or its own session closed) and its end recorded,
// before the fresh worker starts. Never a Stop of the owner's: its end is the orchestrator's restart.
async function endHung(projectId: string, runIds: readonly string[], why: string): Promise<void> {
  for (const runId of runIds) {
    const run = runOf(projectId, runId)
    if (!run || run.endedAt) continue
    endRuns(projectId, [runId], `Its engine was hung (${why}); the orchestrator restarted it with a fresh worker.`, 'failed')
    let ended = false
    try { ended = stopOwnSessionWorker(runId) } catch { /* tried on the host below */ }
    if (!ended) try { ended = await (await import('./helperHost')).endHostedEngine(runId) } catch { /* its end stays recorded */ }
    note(projectId, runId, 'release', `Its engine was hung (${why}), so it was ended${ended ? '' : ' on record (no process of it could be reached)'} for the orchestrator's fresh restart.`)
  }
}

// ---- The tools ----

// The owner's own words, checked against his real messages in this project (ownerSaid.ts; ORCH-36).
const askedIn = (projectId: string): OwnerAsked => (words, intent, since) => ownerAsked(projectId, words, intent, since)

// A paused thread being archived (ORCH-36): archived with the reason first (so its end can't re-label it), then each paused
// worker ended cleanly: its pause let go, its steps' gate cleared, a session of its own closed, and its end recorded as
// the orchestrator's stop. Nothing is deleted; thread_restore brings it back and thread_restart can carry it on.
function endPausedForArchive(projectId: string, a: ArchivePick, reason: string): void {
  if (!a.endPaused?.length) return
  archiveRuns(projectId, a.ids, { at: Date.now(), reason: reason.trim().slice(0, 200), label: ARCHIVED_LABEL })
  for (const runId of a.endPaused) {
    try {
      dropJobPause(projectId, runId)
      toolGate.clearAgent(runId)
      if (ownSessionWorkers(projectId).includes(runId)) stopOwnSessionWorker(runId)
    } catch (e) {
      log(`${runId}: its pause couldn't be let go cleanly (${e instanceof Error ? e.message : String(e)})`)
    }
  }
  endRuns(projectId, a.endPaused, a.ownerQuote ? archivedForOwnerLine(a.ownerQuote) : `Paused, then archived by the orchestrator: ${reason.trim().slice(0, 200)}`, 'stopped', 'orchestrator')
  note(projectId, a.id, 'thread_archive', a.ownerQuote ? `${archivedForOwnerLine(a.ownerQuote)}. Its paused worker was ended cleanly first.` : 'Its paused worker (paused by the orchestrator) was ended cleanly first.')
}

async function archive(projectId: string, ids: string[], reason: string, ownerWords?: string): Promise<RepairAnswer> {
  try {
    // A request-only row ("request:<id>" as list_threads gives it, or its bare id) has no thread: it
    // archives through the Threads tab's own prompt archive, with the same refusals for live work.
    const rf = await requestFacts(projectId)
    const onlyRows = requestOnlyGroups(rf)
    const rowIds = ids.filter((id) => {
      const t = String(id ?? '').trim()
      return !runOf(projectId, t) && onlyRows.some((g) => g.request!.submissionId === requestRowIdOf(t))
    })
    // A whole request row with threads ("request:<id>" or its tabRow key): a finished or no longer
    // needed job in Pending action, closed in one call through the same prompt archive.
    const groups = requestGroups(rf)
    const groupIds = ids.filter((id) => !rowIds.includes(id) && !runOf(projectId, String(id ?? '').trim()) && !!requestGroupOf(groups, id))
    const facts = await repairFacts(projectId)
    const threadIds = ids.filter((id) => !rowIds.includes(id) && !groupIds.includes(id))
    const asked = askedIn(projectId)
    const d = decideRepairArchive(facts, threadIds, reason, { ownerWords, asked })
    // A close counts as "still working" on both sides (it waits for the helper), so the shadow compares like with like.
    if (facts.shadowTruth) try { noteTruth('thread_archive', liveOrClosing(d), liveOrClosing(decideRepairArchive({ ...facts, truth: facts.shadowTruth }, threadIds, reason, { ownerWords, asked }))) } catch { /* the shadow never changes the answer */ }
    for (const a of d.archive) await settle(projectId, a.ids, facts.truth, 'thread_archive')
    if (!d.error) for (const a of d.archive) endPausedForArchive(projectId, a, reason)
    const why = `${ARCHIVED_LABEL}: ${reason.trim().slice(0, 200)}`
    // A helper still working: told to wrap up, and the thread archives by itself once it stops (closingArchive.ts; its
    // ready cards settle then, onThreadClosed below). Never a refusal.
    if (!d.error) for (const c of d.closing) {
      closeThreads(projectId, c.ids, { archive: { at: Date.now(), reason: reason.trim().slice(0, 200), label: ARCHIVED_LABEL }, by: 'orchestrator', key: c.id })
      note(projectId, c.id, 'thread_archive', `Closing (was ${c.status}): ${reason.trim().slice(0, 200)}. Its helper was told to wrap up; it archives once it stops.`)
      log(`${c.id}: closing for the orchestrator (${reason})`)
    }
    const wholeLines: string[] = []
    let closed = 0
    if (groupIds.length && !d.error) {
      const whole = decideRequestGroupArchive(rf, groupIds)
      for (const a of whole.archive) {
        try {
          setPromptArchived(projectId, a.key, [...rf.submissions], false, false, { reason: reason.trim().slice(0, 200), label: ARCHIVED_LABEL })
          if (a.running.length) wholeLines.push(`${closingText(a.title, a.id, a.running.length)} Uncommitted files stay on disk, untouched.`)
          else wholeLines.push(`Archived request row ${JSON.stringify(a.title)} (${a.id}) with its ${a.threads} thread${a.threads === 1 ? '' : 's'}. Uncommitted files stay on disk, untouched. Nothing was deleted: thread_restore or the user's Restore brings it back.`)
          log(`${a.id}: request row with threads archived by the orchestrator (${reason})`)
          closed++
        } catch (e) {
          whole.refused.push({ id: a.id, title: a.title, why: e instanceof Error ? e.message : String(e) })
        }
      }
      for (const r of whole.refused) wholeLines.push(`Not archived ${r.title ? `${JSON.stringify(r.title)} ` : ''}(${r.id}): ${r.why}`)
      if (!rowIds.length) {
        for (const a of d.archive) {
          archiveRuns(projectId, a.ids, { at: Date.now(), reason: reason.trim().slice(0, 200), label: ARCHIVED_LABEL })
          if (a.clearsCards) void settleAttention((r) => r.projectId === projectId && !!r.agentId && a.ids.includes(r.agentId) && r.state === 'pending' && CARD_SOURCES.includes(sourceOf(r)), why)
          note(projectId, a.id, 'thread_archive', `Archived (was ${a.status}): ${reason.trim().slice(0, 200)}${a.clearsCards ? ' Its ready card was cleared.' : ''}`)
        }
        const threadText = d.archive.length || d.refused.length ? repairArchiveText(d) : ''
        return { text: [threadText, ...wholeLines].filter(Boolean).join('\n'), isError: !d.archive.length && !d.closing.length && !closed }
      }
    }
    if (rowIds.length && !d.error) {
      const rows = decideRequestRowArchive(rf, rowIds)
      const lines: string[] = []
      for (const a of rows.archive) {
        try {
          // The orchestrator's archive, with its reason: never "Archived by you" (threadTidy.ts setPromptArchived `by`).
          setPromptArchived(projectId, a.key, [...rf.submissions], false, false, { reason: reason.trim().slice(0, 200), label: ARCHIVED_LABEL })
          lines.push(`Archived request row ${JSON.stringify(a.title)} (${a.id}). Nothing was deleted: thread_restore or the user's Restore brings it back.`)
          log(`${a.id}: request row archived by the orchestrator (${reason})`)
        } catch (e) {
          rows.refused.push({ id: a.id, title: a.title, why: e instanceof Error ? e.message : String(e) })
        }
      }
      for (const r of rows.refused) lines.push(`Not archived ${r.title ? `${JSON.stringify(r.title)} ` : ''}(${r.id}): ${r.why}`)
      for (const a of d.archive) {
        archiveRuns(projectId, a.ids, { at: Date.now(), reason: reason.trim().slice(0, 200), label: ARCHIVED_LABEL })
        if (a.clearsCards) void settleAttention((r) => r.projectId === projectId && !!r.agentId && a.ids.includes(r.agentId) && r.state === 'pending' && CARD_SOURCES.includes(sourceOf(r)), why)
        note(projectId, a.id, 'thread_archive', `Archived (was ${a.status}): ${reason.trim().slice(0, 200)}${a.clearsCards ? ' Its ready card was cleared.' : ''}`)
      }
      const threadText = d.archive.length || d.refused.length ? repairArchiveText(d) : ''
      return { text: [threadText, ...wholeLines, ...lines].filter(Boolean).join('\n'), isError: !d.archive.length && !d.closing.length && !closed && !lines.some((l) => l.startsWith('Archived')) }
    }
    for (const a of d.archive) {
      archiveRuns(projectId, a.ids, { at: Date.now(), reason: reason.trim().slice(0, 200), label: ARCHIVED_LABEL })
      // Its ready, report and "couldn't finish" cards are done with too (a question for you never is: those were refused).
      if (a.clearsCards) void settleAttention((r) => r.projectId === projectId && !!r.agentId && a.ids.includes(r.agentId) && r.state === 'pending' && CARD_SOURCES.includes(sourceOf(r)), why)
      note(projectId, a.id, 'thread_archive', `Archived (was ${a.status}): ${reason.trim().slice(0, 200)}${a.clearsCards ? ' Its ready card was cleared.' : ''}`)
      log(`${a.id}: archived by the orchestrator (${reason})`)
    }
    return { text: repairArchiveText(d), isError: !d.archive.length && !d.closing.length }
  } catch (e) {
    return err(e)
  }
}

async function restore(projectId: string, id: string): Promise<RepairAnswer> {
  try {
    // An archived request-only row comes back the way the tab's Restore brings it.
    const rf = await requestFacts(projectId)
    const row = !runOf(projectId, String(id ?? '').trim()) ? findArchivedRequestRow(rf, id) : null
    if (row) {
      // Only the owner brings back what they archived themselves (src/shared/ownerArchive.ts).
      if (archiveFor(rf.archives, row.key)?.byUser) return { text: `Not restored ${JSON.stringify(row.title)} (${id}): ${OWNER_ARCHIVE_RESTORE_REFUSAL}`, isError: true }
      setPromptArchived(projectId, row.key, [...rf.submissions], true)
      return { text: `Restored request row ${JSON.stringify(row.title)} (${id}): it is back in the Threads tab.`, isError: false }
    }
    const d = decideRestore(await repairFacts(projectId), id)
    if (!d.ok) return { text: refusalText('restored', d), isError: true }
    const n = unarchiveThread(projectId, d.id)
    // Stopped at rung 3 before: brought back on purpose, its repair ladder starts again from rung 1.
    const head = d.newLadder ? runOf(projectId, d.id) : undefined
    if (head?.recovery) setRecovery(projectId, d.id, { ...head.recovery, ladderFrom: Date.now() })
    note(projectId, d.id, 'thread_restore', `Restored from Archived.${head?.recovery ? ' It was stopped at rung 3: its repair ladder starts again from rung 1.' : ''}`)
    return { text: `Restored "${d.title}" (${d.id}): ${n} worker${n === 1 ? '' : 's'} back in the Threads tab with everything it had.${head?.recovery ? ' It was stopped at rung 3 of the repair ladder: its ladder starts again from rung 1 (fix what stopped it, then thread_repair).' : ''}`, isError: false }
  } catch (e) {
    return err(e)
  }
}

// thread_edit concept_approved: an approval of the concept the owner (or "I'm away" for them) already gave on
// an answered card, or their safety guide's standing rule, recorded on the thread's request's concept stage
// (promptStagesRuntimeCore.ts recordConceptApproval checks it). On its own; concepts only.
function conceptApproval(projectId: string, id: string, input: EditInput): RepairAnswer {
  const others = Object.entries(input).filter(([k, v]) => v !== undefined && k !== 'concept_approved' && k !== 'concept_card')
  if (others.length) return { text: `Not edited ${id}: concept_approved goes on its own (with concept_card).`, isError: true }
  if (input.concept_approved === undefined) return { text: `Not edited ${id}: concept_card goes with concept_approved.`, isError: true }
  const runtime = promptStagesRuntime()
  if (!runtime) return { text: 'Parent stages are not available yet.', isError: true }
  const run = runOf(projectId, id)
  if (!run) return { text: `Not edited ${id}: there's no thread with that id in this project.`, isError: true }
  let card: ConceptCardFacts | null | undefined
  if (input.concept_card !== undefined) {
    const c = askRequests().find((r) => r.id === input.concept_card)
    card = c ? { id: c.id, projectId: c.projectId, state: c.state, createdAt: c.createdAt, decidedBy: c.decidedBy, answer: c.answer, answerOptions: c.answerOptions, options: c.original?.options, auto: c.auto ? { action: c.auto.action, option: c.auto.option } : undefined } : null
  }
  try {
    const line = runtime.recordConceptApproval(projectId, id, input.concept_approved, card)
    note(projectId, id, 'thread_edit', line)
    log(`${id}: concept approval recorded (${line})`)
    return { text: `Edited "${run.task}" (${id}): ${line}`, isError: false }
  } catch (e) {
    return { text: `Not edited "${run.task}" (${id}): ${e instanceof Error ? e.message : String(e)}`, isError: true }
  }
}

// thread_edit move_out (11 Dec 2026): a task filed under the wrong request moves, all its helpers at once, to the job it
// belongs to (move_to, resolved as run_worker's `job` is: startBinding.ts) or to a job of its own. Its request, token, QQ
// task and start ids name the new job, so its row, its review and its permissions go with it; the request it left reviews
// only what stays. Logged on the thread. Never passes or skips a review: each request reviews its own work by its setting.
function moveOut(projectId: string, d: EditDecision): RepairAnswer {
  const m = d.moveOut!
  const r = moveTask(projectId, getActivity(projectId).runs, { ids: m.ids, why: m.why, title: d.title, ...(m.from ? { from: m.from } : {}), ...(m.to ? { to: m.to } : {}) }, (id, change) => updateExternalRun(projectId, id, change))
  if (!r.ok) return { text: `Not moved "${d.title}" (${d.id}): ${r.why}`, isError: true }
  note(projectId, d.id, 'thread_edit', r.line)
  log(`${d.id}: moved out of ${m.from ?? 'its request'} to ${r.to} by the orchestrator (${r.moved} runs)`)
  return { text: `Edited "${d.title}" (${d.id}): ${r.line}`, isError: false }
}

async function edit(projectId: string, id: string, input: EditInput): Promise<RepairAnswer> {
  if (input.concept_approved !== undefined || input.concept_card !== undefined) return conceptApproval(projectId, id, input)
  try {
    const facts = await repairFacts(projectId)
    const d = decideEdit(facts, id, input)
    if (facts.shadowTruth) try { noteTruth('thread_edit', refusalsOf(d), refusalsOf(decideEdit({ ...facts, truth: facts.shadowTruth }, id, input))) } catch { /* the shadow never changes the answer */ }
    if (!d.ok) return { text: refusalText('edited', d), isError: true }
    if (d.delivered || d.cantFix || d.clearBlockedEnd) await settle(projectId, threadOf(projectId, d.id), facts.truth, 'thread_edit')
    if (d.healthy) {
      // Only the mark, on its running worker(s): the row, the header's stuck count and the stall watch read it.
      const marked = d.healthy.ids.filter((runId) => markHealthy(projectId, runId, d.healthy!.why, 'orchestrator'))
      if (!marked.length) return { text: `Not edited "${d.title}" (${d.id}): it isn't running any more, so there is nothing to mark healthy.`, isError: true }
      note(projectId, d.id, 'thread_edit', d.changes.join(' '))
      log(`${d.id}: checked healthy by the orchestrator`)
      return { text: `Edited "${d.title}" (${d.id}): ${d.changes.join(' ')}`, isError: false }
    }
    if (d.moveOut) return moveOut(projectId, d)
    if (d.carriedOn) {
      // A hand-over the app missed, recorded by hand (src/shared/carriedOn.ts): the old run names its carrier.
      if (!recordCarriedOn(projectId, d.carriedOn.oldId, d.carriedOn.byId, 'orchestrator')) return { text: `Not edited "${d.title}" (${d.id}): one of the two threads is no longer in this project's activity.`, isError: true }
      note(projectId, d.id, 'thread_edit', d.changes.join(' '))
      log(`${d.id}: carried on by ${d.carriedOn.byId} (recorded by the orchestrator)`)
      return { text: `Edited "${d.title}" (${d.id}): ${d.changes.join(' ')}`, isError: false }
    }
    if (d.cantFix) {
      // Rung 3 (after rungs 1 and 2): the error report and its work stopped, before its help card.
      const reportId = d.report ? await rungThree(projectId, d.id, d.report, d.cantFix) : null
      // The orchestrator gives up: the user gets its one help card now, with this reason under Details.
      if (!desk?.giveUp(projectId, d.id, d.report ? `${d.cantFix} (rung 3: ${reportId ? 'an error report was filed' : 'no error report could be kept'} and its work is stopped)` : d.cantFix)) return { text: `Could not do it: the thread ${d.id} is not in this project's activity.`, isError: true }
      log(`${d.id}: the orchestrator can't fix it${d.report ? ' (rung 3)' : ''}`)
      return { text: `Handed "${d.title}" (${d.id}) to the user: ${d.changes.join(' ')}${d.report ? (reportId ? ` Error report ${reportId} is kept for the user to send.` : ' No error report could be kept (crash reports are off in this copy); its work is stopped all the same.') : ''}`, isError: false }
    }
    if (d.task) {
      // A restart keeps the original task: the old title is kept with the thread.
      const now = Date.now()
      const rec = runOf(projectId, d.id)?.recovery
      const recovery: ThreadRecovery = rec ? { ...rec, originalTask: rec.originalTask ?? d.title } : { reason: '', since: now, attempts: 0, state: 'recovered', recoveredAt: now, originalTask: d.title, log: [] }
      updateExternalRun(projectId, d.id, { task: d.task, recovery })
    }
    // A clearer heading for its whole group: saved on the thread, never moving it or changing its topic.
    if (d.groupTitle) updateExternalRun(projectId, d.id, { topicTitle: d.groupTitle, topicTitleAt: Date.now() })
    if (d.plan) setPlan(projectId, d.id, d.plan)
    // Its blocked end no longer holds (every blocked step ticked off with evidence and proof).
    if (d.clearBlockedEnd) updateExternalRun(projectId, d.id, { end: undefined })
    // Still running: its own worker hears that its blocked step was settled (never a second worker).
    if (d.live) {
      try {
        await queue.sendToThread(projectId, d.id, `[Evani.App: the orchestrator settled your blocked step] ${d.changes.join(' ')} Carry on from there; don't redo it.`, 'steer')
      } catch (e) {
        log(`${d.id}: could not tell its worker (${e instanceof Error ? e.message : String(e)})`)
      }
    }
    if (d.delivered) {
      updateExternalRun(projectId, d.id, { deliveryConfirmed: { by: 'orchestrator', at: Date.now(), endedAt: d.delivered.endedAt, why: d.delivered.why }, deliveryChecked: d.delivered.endedAt })
      log(`${d.id}: delivery confirmed by the orchestrator`)
    }
    note(projectId, d.id, 'thread_edit', d.changes.join(' '))
    return { text: `Edited "${d.task ?? d.title}" (${d.id}): ${d.changes.join(' ')}`, isError: false }
  } catch (e) {
    return err(e)
  }
}

// Rung 3 of the repair ladder (thread_edit cant_fix after rungs 1 and 2, or the help desk when its asks
// run out after them): the app's own error report (crashReport.ts: kept here, scrubbed, sent only with the
// user's consent) and the task's work stopped: nothing picks it up by itself any more (the user's Try
// again still can). The help card follows (desk.giveUp / escalate). Returns the report's id, or null.
async function rungThree(projectId: string, runId: string, report: { title: string; text: string; info?: StuckTaskInfo }, reason: string): Promise<string | null> {
  const now = Date.now()
  let id: string | null = null
  try {
    const e = new Error(`${report.title}\n${report.text}`)
    e.name = 'StuckTask'
    // Loaded when used: the crash reporter and the fresh-worker runner stay out of this module's start-up graph.
    const { recordCrash } = await import('./crashReport')
    // Its own kind and title ("A task got stuck and couldn't be repaired", not "ran into a problem"),
    // with the task's ids, step, review status and ladder as fields (StuckTaskInfo).
    id = recordCrash('stuck-task', { error: e, ...(report.info ? { stuck: report.info } : {}) })
  } catch {
    id = null
  }
  const run = runOf(projectId, runId)
  if (run) {
    const text = `Stopped after the repair ladder: ${reason.replace(/[.\s]+$/, '')}. ${id ? 'An error report was filed for Evani.App support (sent only with your consent).' : 'An error report could not be kept.'}`
    updateExternalRun(projectId, runId, { end: { kind: 'failed', failure: 'blocked', reason: text, at: now, tries: 0, phase: 'gaveUp', blocked: { kind: 'other', text } } })
    const rec: ThreadRecovery = run.recovery ?? { reason: 'blocked', since: now, attempts: 0, state: 'waiting', log: [] }
    setRecovery(projectId, runId, { ...rec, reported: now, log: addLog(rec.log, { at: now, by: 'evani', action: 'reported', text }) })
  }
  log(`${runId}: rung 3, error report ${id ?? 'not kept'}; its work is stopped`)
  return id
}

// Stage 5 S4 (jobs.resume on): job_resume, and thread_restart / thread_repair answered through it. The task is picked back
// up as the same job from its last checkpoint by Evani.App's resume engine; the answer says how, or why not.
async function resumeJob(projectId: string, id: string, o: { fresh?: boolean; note?: string }): Promise<RepairAnswer> {
  try {
    const key = String(id ?? '').trim()
    let runId = runOf(projectId, key)?.id
    if (!runId) {
      // A job and task number (J12·T2, J12.T2, J12 T2) or a task id, from the job record.
      const m = /^J(\d+)\s*[·.\- ]?\s*T(\d+)$/i.exec(key)
      for (const j of jobRecordsOf(projectId) ?? []) for (const t of j.tasks) {
        if ((m && j.no === Number(m[1]) && t.no === Number(m[2])) || t.id === key) runId = [...t.agents].sort((a, b) => b.startedAt - a.startedAt)[0]?.id
      }
    }
    if (!runId) return { text: `Not resumed (${key}): there's no thread or task with that id in this project.`, isError: true }
    // Stage 6 T5: a helper whose turn ended unseen is not "working", and a pick-up this carries on is let go first.
    if (directMode() === 'on') {
      const facts = await repairFacts(projectId)
      const starting = facts.truth && threadOf(projectId, runId).map((r) => facts.truth!.pickUp.get(r)).find((p) => p?.state === 'in-flight')
      if (starting) return { text: `Not resumed (${key}): ${starting.why}. It is starting now; call this again if nothing has started in 15 minutes.`, isError: true }
      await settle(projectId, threadOf(projectId, runId), facts.truth, 'job_resume')
    }
    const out = await resumeViaEngine(projectId, runId, 'orchestrator', { ...(o.fresh ? { forceNew: true } : {}), ...(o.note ? { answer: o.note } : {}) })
    if (!out) return { text: 'Not resumed: the resume engine is not running here.', isError: true }
    if (out.ok && 'acted' in out && out.acted) {
      note(projectId, runId, 'job_resume', out.timeline)
      return { text: `Resumed J${out.decision.job.no}·T${out.decision.task.no} "${out.decision.task.title}": ${out.timeline}${out.agentId !== runId ? ` Its new helper is ${out.agentId}.` : ''}`, isError: false }
    }
    if (out.ok && 'path' in out && out.path === 'working') return { text: `Not resumed J${out.decision.job.no}·T${out.decision.task.no}: its helper (${out.decision.run.id}) is working on it now. Message it instead if it needs to know something.`, isError: true }
    if (out.ok) return { text: 'Not resumed: jobs.resume is in its shadow, so nothing is acted on.', isError: true }
    return { text: `Not resumed (${key}): ${out.why}`, isError: true }
  } catch (e) {
    return err(e)
  }
}

async function restart(projectId: string, id: string, kind: RestartKind, step?: number, o: { fresh?: boolean; note?: string } = {}): Promise<RepairAnswer> {
  try {
    const engineOn = resumeOn()
    const base = await repairFacts(projectId)
    // A worker that reads "still working" but can't move (no window attached after a restart, or a step that returns
    // nothing while its programs do nothing): looked at for this thread only (hungHelperCore.ts).
    let hung: Awaited<ReturnType<typeof hungFor>> = new Map()
    try { hung = await hungFor(projectId, base, id) } catch (e) { log(`${id}: hung look failed (${e instanceof Error ? e.message : String(e)})`) }
    const facts: RepairFacts = hung.size ? { ...base, hung } : base
    const d = decideRestart(facts, id, kind, step, { ...o, ...(engineOn ? { uncapped: true } : {}) })
    if (facts.shadowTruth) try { noteTruth(`thread_${kind}`, refusalsOf(d), refusalsOf(decideRestart({ ...facts, truth: facts.shadowTruth }, id, kind, step, { ...o, ...(engineOn ? { uncapped: true } : {}) }))) } catch { /* the shadow never changes the answer */ }
    if (!d.ok) return { text: refusalText(o.fresh ? 'restarted with a fresh worker' : kind === 'restart' ? 'restarted' : 'repaired', d), isError: true }
    // Hung while it runs: released (taken back, or its stuck turn cut off), and it carries on from its saved conversation.
    if (d.release && !d.endFirst) {
      const now = Date.now()
      const ok = await releaseHung(projectId, d.id, d.release)
      const rec: ThreadRecovery = runOf(projectId, d.id)?.recovery ?? { reason: '', since: now, attempts: 0, state: 'recovered', recoveredAt: now, log: [] }
      const said = d.release.act === 'take-back'
        ? ok ? 'it was taken back: the step it waited on is asked again here and it carries on from where it was' : 'it could not be taken back (its engine on the helper host could not be reached or attached)'
        : ok ? 'its stuck turn was cut off and it carries on from its saved conversation' : 'its stuck turn could not be cut off (its session is no longer here)'
      setRecovery(projectId, d.id, { ...rec, restarts: [...(rec.restarts ?? []), now].slice(-4), log: addLog(rec.log, { at: now, by: 'orchestrator', action: `thread_${kind}`, text: `Hung: ${d.release.why}; ${said}.` }) })
      return ok
        ? { text: `Released "${d.title}" (${d.id}) while it runs: ${d.release.why}, so ${said}. No second worker; messages queued for it reach it at its next step.`, isError: false }
        : { text: `Not ${kind === 'restart' ? 'restarted' : 'repaired'} "${d.title}" (${d.id}): it is hung (${d.release.why}), but ${said}. thread_restart with fresh: true and a note ends its engine and starts a fresh worker.`, isError: true }
    }
    // Fresh on a hung worker: its engine is ended and its end recorded first, then the fresh worker below starts.
    if (d.release && d.endFirst) await endHung(projectId, threadOf(projectId, d.id).filter((x) => { const r = runOf(projectId, x); return !!r && !r.endedAt }), d.release.why)
    // Stuck in a review call no answer can reach (a restart lost it): a message would wait behind that call for ever, so its
    // turn is cut off and it is told to ask again (its own session's remedy, sessionLifeCore.ts 'lost-review'). No round used.
    if (d.lostReview) {
      if (d.plan) setPlan(projectId, d.id, d.plan)
      const cut = await remedyFor(d.id, { kind: 'lost-review', busy: false, what: d.lostReview }, true)
      const now = Date.now()
      const rec: ThreadRecovery = runOf(projectId, d.id)?.recovery ?? { reason: '', since: now, attempts: 0, state: 'recovered', recoveredAt: now, log: [] }
      const said = cut ? 'its turn, stuck in a lost review call, was cut off and it was told to ask for its review again (no review round used)' : 'its turn, stuck in a lost review call, could not be cut off (its session is no longer here)'
      setRecovery(projectId, d.id, { ...rec, restarts: [...(rec.restarts ?? []), now].slice(-4), log: addLog(rec.log, { at: now, by: 'orchestrator', action: `thread_${kind}`, text: said }) })
      log(`${d.id}: ${kind} by the orchestrator: ${said}`)
      return cut
        ? { text: `Moved "${d.title}" (${d.id}) on while it runs: ${said}.${d.step ? ` It carries on with step ${d.step.index} "${d.step.label}".` : ''} No second worker.`, isError: false }
        : { text: `Not ${kind === 'restart' ? 'restarted' : 'repaired'} "${d.title}" (${d.id}): ${said}. thread_archive it (its engine is stopped), thread_restore it, then thread_repair it to carry it on from its saved conversation.`, isError: true }
    }
    // It waits for usage and an account it can run on has room now: Evani.App's own pick-up carries it on at once, in its
    // own conversation moved to that account (one pick-up, never a copy; no repair try counted). If that can't go after
    // all (the room went, or something else holds it now), it says so: nothing was sent.
    if (d.usage) {
      if (carryOnUsageNow(projectId, d.usage)) {
        note(projectId, d.id, `thread_${kind}`, 'It waited for usage; an account in the Claude bundle had room, so Evani.App carried it on there at once.')
        log(`${d.usage}: usage wait carried on now by the orchestrator's thread_${kind}`)
        return { text: `Carrying "${d.title}" (${d.id}) on now: it was waiting for usage and an account in your Claude bundle has room, so Evani.App moves it there and continues its own conversation (the same task, no copy). Its report comes to you as usual.`, isError: false }
      }
      const later = await repairFacts(projectId)
      const why = later.usage?.get(d.usage)
      return { text: `Not ${kind === 'restart' ? 'restarted' : 'repaired'} "${d.title}" (${d.id}): ${why && !why.room ? usageWaitWords(why.at) : 'it waits for usage, and it could not be carried on just now (something else holds it, or the room went). Nothing was sent; get_thread says what holds it.'}`, isError: true }
    }
    // Stage 6 T5: a turn that ended unseen gets its end and a pick-up this carries on is let go, before anything is sent.
    if (!d.live) await settle(projectId, threadOf(projectId, d.id), facts.truth, `thread_${kind}`)
    const run = runOf(projectId, d.id)
    const now = Date.now()
    const saved: ThreadRecovery = run?.recovery ?? { reason: '', since: now, attempts: 0, state: 'recovered', recoveredAt: now, log: [] }
    // Picked back up after rung 3 (its cause fixed): a new ladder from this try (shared/threadRecovery.ts ladderFrom).
    const rec: ThreadRecovery = d.newLadder ? { ...saved, ladderFrom: now } : saved
    // Its step's saved "blocked" reason no longer holds under the review's gate now: opened again before anything goes.
    if (d.clearedBlock && d.plan && !d.live) {
      setPlan(projectId, d.id, d.plan)
      note(projectId, d.id, `thread_${kind}`, `Step ${d.step?.index ?? ''} was blocked on another task of its request; the review's gate no longer counts that task, so the block was cleared.`)
    }
    // Every try counts toward its rung, whatever became of it (the answer says which, and the next rung).
    const record = (patch: Partial<ThreadRecovery>, action: string, text: string) => setRecovery(projectId, d.id, { ...rec, ...patch, log: addLog(rec.log, { at: now, by: 'orchestrator', action, text }) })
    const from = d.step ? `step ${d.step.index} "${d.step.label}"` : 'its last step'
    // Stage 5 S4: an ended thread goes through the resume engine (the same job from its last checkpoint, never a fresh
    // copy); a running one with a blocked step is still steered as today. The engine's own refusal answers as it is; a
    // kind of helper it has no route for falls back to today's way below.
    const segmentsBefore = threadOf(projectId, d.id)
    if (engineOn && !d.live) {
      const out = await resumeViaEngine(projectId, d.id, 'orchestrator', { ...(d.fresh ? { forceNew: true } : {}), answer: d.brief })
      if (out?.ok && 'acted' in out && out.acted) {
        if (d.fresh && out.agentId !== d.id) closeReplaced(projectId, segmentsBefore, out.agentId)
        record(d.fresh ? { fresh: [...(rec.fresh ?? []), now].slice(-4), state: 'recovered' as const, recoveredAt: now } : { restarts: [...(rec.restarts ?? []), now].slice(-4) }, `thread_${kind}`, out.timeline)
        void settleAttention((r) => r.projectId === projectId && r.agentId === d.id && r.state === 'pending' && CARD_SOURCES.includes(sourceOf(r)), out.timeline)
        log(`${d.id}: ${kind} by the orchestrator through the resume engine (${out.path})`)
        return { text: `${kind === 'restart' ? 'Restarted' : 'Repaired'} "${d.title}" (${d.id}): ${out.timeline}${out.agentId !== d.id ? ` Its new helper is ${out.agentId}.` : ''}`, isError: false }
      }
      if (out && !out.ok && !['off', 'not-in-record', 'no-route'].includes(out.code)) return { text: `Not ${kind === 'restart' ? 'restarted' : 'repaired'} "${d.title}" (${d.id}): ${out.why}`, isError: true }
    }
    if (d.fresh) {
      // Rung 2: the stuck worker is closed (never continued) and a fresh one of its kind takes the task on.
      // Its old session ended but hasn't let go yet (a hand-over at full memory takes minutes to close): the fresh worker
      // starts by itself as soon as it has, in the background; nothing is counted until one really starts (2026-12-07,
      // column 150: the refusal for "still closing" was counted as rung 2, and every later fresh start was refused).
      const closingNow = () => { const r = runOf(projectId, d.id); return !!r?.endedAt && ownSessionWorkers(projectId).includes(d.id) }
      if (closingNow()) {
        void freshWhenClosed(projectId, d.id, d.brief, rec, segmentsBefore, from, closingNow)
        log(`${d.id}: rung 2 asked while its old session is still closing; the fresh worker starts once it has closed`)
        return { text: `"${d.title}" (${d.id}) has ended, but its old session is still closing. Evani.App starts the fresh worker by itself as soon as that session has closed (usually within a minute or two, at most 10 minutes), with your note. Nothing was counted as a try yet. get_thread shows the fresh worker once it has started; don't call this again meanwhile.`, isError: false }
      }
      let freshId: string | null = null
      let error = ''
      try {
        const { startFreshRepair } = await import('./threadDirect')
        freshId = await startFreshRepair(projectId, d.id, d.brief)
      } catch (e) {
        error = e instanceof Error ? e.message : String(e)
      }
      if (!freshId && !error) error = 'there is no fresh route for this kind of worker'
      if (freshId) closeReplaced(projectId, segmentsBefore, freshId)
      // Only a fresh worker that really started is rung 2; a start that was refused or failed is noted, never counted.
      record(freshId ? { fresh: [...(rec.fresh ?? []), now].slice(-4), state: 'recovered' as const, recoveredAt: now, card: undefined } : {}, 'thread_restart_fresh', freshId ? `Closed; fresh worker ${freshId} carries it on from ${from}, with the orchestrator's note.` : `A fresh worker could not start: ${error} (not counted as a try)`)
      if (freshId) void settleAttention((r) => r.projectId === projectId && r.agentId === d.id && r.state === 'pending' && CARD_SOURCES.includes(sourceOf(r)), `A fresh worker (${freshId}) carries it on.`)
      log(`${d.id}: rung 2 by the orchestrator (${freshId ? `fresh worker ${freshId}` : error})`)
      return repairOutcome(d, freshId ? { state: 'sent', freshId, working: ownSessionWorkers(projectId).includes(freshId) } : { state: 'failed', error })
    }
    // "No confirmed execution end": released only by this explicit call (never automatically), and only
    // once its own session has let go; it then continues from its saved conversation, completed steps kept.
    let released = false
    if (run && !run.modelProvider && !d.live) {
      const hold = claudeContinuationState(run.id)
      if (hold === 'closing' || ownSessionWorkers(projectId).includes(run.id)) {
        return { text: `Not ${kind === 'restart' ? 'restarted' : 'repaired'} "${d.title}" (${d.id}) yet: its session is still closing (Evani.App hasn't seen its end yet). Nothing was sent; try again in a minute.`, isError: true }
      }
      if (hold === 'unconfirmed') {
        confirmClaudeContinuation(run.id)
        released = true
      }
    }
    // A running thread: its blocked step opens again first, then its own worker is steered to retry it.
    if (d.live && d.plan) setPlan(projectId, d.id, d.plan)
    const q = await queue.sendToThread(projectId, d.id, d.brief, 'steer')
    // What became of it, read back from the queue and the thread (never a silent "done").
    const m = [...q.threads].reverse().find((x) => x.agentId === d.id && x.text === d.brief)
    let delivery: RepairDelivery
    if (!m || m.state !== 'queued') delivery = { state: 'sent' }
    else if (m.receipt) {
      // The worker may already be carrying out the brief. Neither withdraw
      // the evidence nor recommend a second launch.
      return { text: `Delivery to ${d.id} is unconfirmed. Keep the original request in Threads and check the helper before retrying. Do not start a replacement.`, isError: true }
    }
    else if (m.waitingFor === 'retry' || m.deliveryError) {
      // Taken back, so it can't arrive late on top of the next rung.
      await queue.removeThreadMessage(projectId, m.id)
      delivery = { state: 'failed', error: m.deliveryError || 'it could not be delivered', withdrawn: true }
    } else if (m.waitingFor === 'step' || m.waitingFor === 'finish') delivery = { state: 'queued', waitingFor: m.waitingFor }
    else {
      // Still queued with nothing sent: say what holds it (queue.ts relayWaiting), never a guess.
      const now = runOf(projectId, d.id)
      delivery = { state: 'held', held: queue.isHeld(projectId) ? 'pause' : !now ? 'gone' : now.paused ? 'paused' : queue.delivering(projectId, d.id) ? 'delivering' : 'unknown' }
    }
    const after = runOf(projectId, d.id)
    const working = ownSessionWorkers(projectId).includes(d.id) || (!!after && !after.endedAt)
    const stepState = d.step ? after?.plan?.milestones[d.step.index - 1]?.state : undefined
    record({ restarts: [...(rec.restarts ?? []), now].slice(-4) }, `thread_${kind}`, `${kind === 'restart' ? `Restarted from ${from}` : `Re-ran ${from}`}: ${delivery.state === 'failed' ? `not delivered (${delivery.error})` : delivery.state}${released ? '; its unconfirmed end was released by this explicit call' : ''}.`)
    log(`${d.id}: ${kind} by the orchestrator (${delivery.state})`)
    return repairOutcome(d, { ...delivery, working, released, ...(stepState ? { step: stepState } : {}) })
  } catch (e) {
    return err(e)
  }
}

// Rung 2 asked while the old session was still closing: started once it has closed (threadRepairCore.ts startWhenClosed),
// and only then counted. Never for a thread the owner stopped, archived or another worker carried on meanwhile.
async function freshWhenClosed(projectId: string, id: string, brief: string, rec: ThreadRecovery, segmentsBefore: string[], from: string, closing: () => boolean): Promise<void> {
  const out = await startWhenClosed({
    closing,
    gone: () => {
      const r = runOf(projectId, id)
      if (!r) return 'its thread is gone'
      if (r.archived) return 'it was archived meanwhile'
      if (r.paused) return 'it was paused meanwhile'
      if (ownerStopHolds(r)) return 'the user stopped it'
      if (getActivity(projectId).runs.some((x) => x.continues === id && !x.endedAt)) return 'another worker carries it on now'
      return null
    },
    start: async () => { const { startFreshRepair } = await import('./threadDirect'); return startFreshRepair(projectId, id, brief) },
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    now: () => Date.now()
  })
  const now = Date.now()
  const cur = runOf(projectId, id)?.recovery ?? rec
  if (out.id) {
    closeReplaced(projectId, segmentsBefore, out.id)
    setRecovery(projectId, id, { ...cur, fresh: [...(cur.fresh ?? []), now].slice(-4), state: 'recovered', recoveredAt: now, card: undefined, log: addLog(cur.log, { at: now, by: 'orchestrator', action: 'thread_restart_fresh', text: `Its old session closed; fresh worker ${out.id} carries it on from ${from}, with the orchestrator's note.` }) })
    void settleAttention((r) => r.projectId === projectId && r.agentId === id && r.state === 'pending' && CARD_SOURCES.includes(sourceOf(r)), `A fresh worker (${out.id}) carries it on.`)
    log(`${id}: rung 2 after its old session closed (fresh worker ${out.id})`)
  } else {
    setRecovery(projectId, id, { ...cur, log: addLog(cur.log, { at: now, by: 'evani', action: 'thread_restart_fresh', text: `No fresh worker was started: ${out.why} (not counted as a try).` }) })
    log(`${id}: rung 2 not started after waiting for its session (${out.why})`)
  }
}

// ---- thread_pause and thread_resume (ORCH-36) ----

const PAUSE_ANSWER_WAIT_MS = 4_000 // the answer waits this long for the safe point, then says it is pausing

async function pauseThread(projectId: string, id: string, reason: string): Promise<RepairAnswer> {
  try {
    const d = decideThreadPause(await repairFacts(projectId), id, reason)
    if (!d.ok) return { text: refusalText('paused', d), isError: true }
    const line = pausedByOrchestratorLine(d.reason)
    const pausing = pauseJobByOrchestrator(projectId, d.id, d.reason)
    const settled = await Promise.race([pausing.then((v) => ({ v })), new Promise<null>((r) => setTimeout(() => r(null), PAUSE_ANSWER_WAIT_MS).unref?.())])
    pausing.catch((e) => log(`${d.id}: the orchestrator's pause didn't finish (${e instanceof Error ? e.message : String(e)})`))
    if (settled && settled.v === null) return { text: `Not paused "${d.title}" (${d.id}): it finished its task before it reached a safe point, so its report is its result.`, isError: true }
    note(projectId, d.id, 'thread_pause', line)
    log(`${d.id}: paused by the orchestrator (${d.reason})`)
    const state = settled ? 'Paused' : 'Pausing'
    return { text: `${state} "${d.title}" (${d.id})${settled ? '' : ' at a safe point: it finishes the step it is on, then waits'}. The thread says "${line}". Nothing is lost; don't message it, start a replacement or count it as failed. thread_resume carries it on.`, isError: false }
  } catch (e) {
    return err(e)
  }
}

async function resumeThread(projectId: string, id: string, ownerWords?: string): Promise<RepairAnswer> {
  try {
    const d = decideThreadResume(await repairFacts(projectId), id, ownerWords, askedIn(projectId))
    if (!d.ok) return { text: refusalText('resumed', d), isError: true }
    // Older parts of the thread that are paused too and that the resumed part replaced: their pause is let go (they
    // never carry on), so the thread is not left paused behind this resume (F-61).
    for (const old of d.superseded ?? []) {
      try {
        dropJobPause(projectId, old)
        toolGate.clearAgent(old)
        endReplaced(projectId, old, d.id)
      } catch (e) {
        log(`${old}: its pause couldn't be let go with the thread's resume (${e instanceof Error ? e.message : String(e)})`)
      }
    }
    const out = await resumeJobByOrchestrator(projectId, d.id, d.note)
    const line = d.quote ? resumedForOwnerLine(d.quote) : 'Resumed by the orchestrator, which had paused it.'
    note(projectId, d.id, 'thread_resume', line)
    log(`${d.id}: resumed by the orchestrator (${d.by === 'owner' ? 'the owner asked' : 'its own pause'})`)
    return { text: `Resumed "${d.title}" (${d.id}) from where it was, with its context. The thread says "${line}".${out.told ? ` ${out.told}` : ''}`, isError: false }
  } catch (e) {
    return err(e)
  }
}

// ---- thread_fix_state and gate_recheck (ORCH-29; the rules and words: orchestratorUnstickCore.ts) ----

// The thread's state from the facts: an entry that never started (the ghost sweep's own test, ghostWorkerCore.ts), a
// turn that ended unseen and a pick-up that will never start (the job record's truth, orchestratorDirect.ts). Only what
// a fact shows is recorded; pauses and the owner's cards are left alone. Logged on the thread, with the reason.
async function fixState(projectId: string, id: string, reason: string): Promise<RepairAnswer> {
  try {
    const ids = threadOf(projectId, id)
    if (!ids.length) return { text: `Not repaired ${id}: there's no thread with that id in this project.`, isError: true }
    const now = Date.now()
    const runs = getActivity(projectId).runs
    const mine = runs.filter((r) => ids.includes(r.id))
    // Never started: the sweep's own test, looked at before repairFacts (which would end them without a log line).
    const ghosts = new Map<string, string>()
    try {
      for (const g of sweepGhosts(runs, { now, only: ids, factsOf: (r) => ghostFacts(projectId, r, now), end: () => undefined })) ghosts.set(g.id, g.why)
    } catch (e) {
      log(`${id}: never-started facts couldn't be read (${e instanceof Error ? e.message : String(e)})`)
    }
    const facts = await repairFacts(projectId)
    const { repairTruth } = await import('./orchestratorDirect')
    const truth = repairTruth(projectId, runs, facts.held, now)
    const ownerPaused = facts.ownerPaused ?? new Set<string>()
    // A second look before an end is recorded: no engine anywhere holds it (its own session, a helper host) and no live
    // task. Unknown (a record that can't be read) counts as alive, so it is left alone.
    const engineGone = (r: AgentRun): boolean => {
      try { const g = ghostFacts(projectId, r, now); return !g.engineAlive && !g.liveTask && !g.starting } catch { return false }
    }
    // A real process or session of it (null: couldn't be looked at), never read from a missing end (decideFixState's alive).
    const aliveNow = (r: AgentRun): boolean | null => {
      if (r.endedAt) return null
      try { const g = ghostFacts(projectId, r, now); return g.engineAlive || g.liveTask || g.starting } catch { return null }
    }
    const heldOf = (r: AgentRun): { held: string | null; heldNext?: string } => {
      if (facts.pausedBy?.get(r.id)?.by === 'orchestrator') return { held: 'the orchestrator paused it (thread_pause)', heldNext: 'thread_resume carries it on' }
      if (r.paused || ownerPaused.has(r.id)) return { held: 'the owner paused it' }
      if (facts.held.has(r.id)) return { held: 'Evani.App\'s own pause holds it', heldNext: 'it carries on by itself when that pause ends' }
      return { held: null }
    }
    const d = decideFixState(mine.map((r) => ({
      id: r.id,
      ...(r.endedAt ? { endedAt: r.endedAt } : {}),
      lastAt: Math.max(r.lastAt ?? 0, r.startedAt ?? 0) || now,
      ...(r.archived ? { archived: true } : {}),
      neverStarted: ghosts.get(r.id) ?? null,
      turnEnded: !r.endedAt && truth.turnEnded.has(r.id) && engineGone(r) ? truth.turnEnded.get(r.id)! : null,
      pickUp: truth.pickUp.get(r.id) ?? null,
      // Who paused it, from its pause record (ORCH-36): the run's own paused flag says only that it is paused.
      ...heldOf(r),
      ownerCard: facts.humanAsks.get(r.id) ?? null,
      carrier: (() => { const by = unrecordedCarrier(r, runs); const c = by ? runs.find((x) => x.id === by) : undefined; return c ? { id: c.id, title: c.task } : null })(),
      handedTo: handedToOf(r, runs),
      settled: settledHandover(r, runs, now, (l) => deliveryConfirmedFor(l) || facts.status.get(l.id)?.own === 'delivered'),
      replacedBy: (() => { const c = replacedBy(r, runs); return c ? { id: c.id, title: c.task } : null })(),
      alive: aliveNow(r),
      doneBeforeDrop: doneBeforeDropWhy(r, handInRecorded(projectId, r.id))
    })))
    const done = d.actions.filter((a) => {
      if (a.kind === 'end-never-started') return endNeverStarted(projectId, a.id, a.evidence)
      if (a.kind === 'record-end') { updateExternalRun(projectId, a.id, { endedAt: a.patch!.endedAt, ...(a.patch!.endedHow ? { endedHow: a.patch!.endedHow } : {}) }); return true }
      if (a.kind === 'record-carried-on') return recordCarriedOn(projectId, a.id, a.carrier!, 'app')
      // Finished, not failed: its failed end and its "failed" ending are taken off (its work and report stay as they are).
      if (a.kind === 'finish-after-drop') { setRunEnd(projectId, a.id, undefined); updateExternalRun(projectId, a.id, { endedHow: undefined }); return true }
      if (a.kind === 'end-replaced') {
        // Its leftover process first (its session here, or its engine on a helper host), then its end on record.
        if (a.stop) try { stopOwnSessionWorker(a.id) } catch { /* its end is recorded all the same */ }
        endReplaced(projectId, a.id, a.carrier!)
        return true
      }
      setRunEnd(projectId, a.id, undefined)
      return true
    })
    const head = runOf(projectId, ids[0])
    const fixed = fixStateText({ title: head?.task ?? id, id: ids[0], reason, done, kept: d.kept })
    // Its QQloop review held on a looked-worse card the owner already answered, or one no longer open (qqLoopControl.ts);
    // then its job's shared review read again against the project as it is now: a leftover in-progress mark taken off,
    // and what its latest worker's next request_review would do (ChimpRun, 2026-11-20). Never a pass.
    const { repairWorseStop, checkSharedReview } = await import('./qqLoopControl')
    const worse = repairWorseStop(projectId, ids)
    let shared: { repaired: boolean; lines: string[] } = { repaired: false, lines: [] }
    try { shared = checkSharedReview(projectId, ids) } catch (e) { shared = { repaired: false, lines: [`its shared review couldn't be read (${e instanceof Error ? e.message : String(e)})`] } }
    const review = { repaired: worse.repaired || shared.repaired, lines: [...worse.lines, ...shared.lines] }
    if (head && !review.lines.length && repairReview(facts, head).status === 'off') {
      review.lines.push('QQloop is off for this task. No QQloop verdict is due. Verify the work and other required checks separately')
    }
    const said = review.lines.length ? ` Its review: ${review.lines.join('; ')}.` : ''
    const o = review.repaired && fixed.isError
      ? { text: `Repaired "${head?.task ?? id}" (${ids[0]}) from the facts:${said}`, log: `Repaired from the facts, asked by the orchestrator (${reason.slice(0, 200)}):${said}`, isError: false }
      : { ...fixed, text: `${fixed.text}${said}`, log: `${fixed.log}${said}` }
    note(projectId, ids[0], 'thread_fix_state', o.log)
    log(`${ids[0]}: fix state by the orchestrator (${reason}): ${done.map((a) => `${a.id} ${a.kind}`).join(', ') || 'nothing to repair'}${review.lines.length ? `; review: ${review.lines.join('; ')}` : ''}`)
    return { text: o.text, isError: o.isError }
  } catch (e) {
    return err(e)
  }
}

async function recheck(projectId: string, id: string, reason: string): Promise<RepairAnswer> {
  try {
    // Loaded when used: its child-process and queue imports stay out of this module's start-up.
    const { gateRecheck } = await import('./orchestratorUnstick')
    return await gateRecheck(projectId, id, reason, (runId, text) => note(projectId, runId, 'gate_recheck', text))
  } catch (e) {
    return err(e)
  }
}

// ---- The completion report (deliveryReportCore.ts) ----

// Once per group: every job is marked first (so a restart or a re-evaluation never posts it
// again), then the one notice goes in the orchestrator chat. Waits while the chat isn't open.
// A job whose ready card shows isn't listed again: its card is the one place its result shows.
// true: a card is still expected, so look again shortly.
async function reportDeliveries(projectId: string): Promise<boolean> {
  if (!chat.chatStatus(projectId).open) return false
  const carded = (runId: string) => askRequests().some((r) => r.projectId === projectId && r.agentId === runId && sourceOf(r) === 'ready')
  const due = dueReports(groupDeliveries(await factsFor(projectId)), Date.now(), undefined, carded)
  let wait = false
  for (const r of due) {
    if (r.wait) {
      wait = true
      continue
    }
    const at = Date.now()
    for (const id of r.heads) updateExternalRun(projectId, id, { deliveryReport: { key: r.key, at, text: r.short } })
    if (r.text) chat.postNotice(projectId, r.text)
    log(`delivery report ${r.text ? 'posted' : 'marked (its ready cards show it)'} for ${r.key} (${r.heads.length} job${r.heads.length === 1 ? '' : 's'})`)
  }
  return wait
}

// ---- Wiring ----

export function setupThreadRepair(): void {
  desk = makeDesk()
  // A thread the orchestrator closed while its helper worked has archived: its ready, report and "couldn't finish" cards
  // settle with the reason, as thread_archive does at once for a finished thread.
  onThreadClosed((projectId, closing, ids) => {
    if (closing.by !== 'orchestrator' || closing.row) return
    const why = `${ARCHIVED_LABEL}: ${closing.archive.reason}`
    void settleAttention((r) => r.projectId === projectId && !!r.agentId && ids.includes(r.agentId) && r.state === 'pending' && CARD_SOURCES.includes(sourceOf(r)), why)
    note(projectId, ids[ids.length - 1], 'thread_archive', `Archived once its helper stopped: ${closing.archive.reason}`)
  })
  setThreadRepairDesk({ archive, pauseThread, resumeThread, restore, edit, restart: (projectId, id, kind, step, o) => restart(projectId, id, kind, step, o), resume: resumeJob, recheck, fixState })
  // "Keep the goal moving": the orchestrator may call these repair tools itself on a stuck thread (stuckWork.ts).
  setupStuckWork(repairFacts)
  const timers = new Map<string, NodeJS.Timeout>()
  const sweepSoon = (projectId: string, ms = SWEEP_MS) => {
    if (timers.has(projectId)) return // at most one sweep every SWEEP_MS while things change
    const t = setTimeout(() => {
      timers.delete(projectId)
      // A worker started on a paused thread is held with that thread's pause (F-61): before anything else looks at it.
      holdLateStarters(projectId)
      void desk?.sweep(projectId).then(() => reportDeliveries(projectId)).then((wait) => wait && sweepSoon(projectId, CARD_WAIT_MS / 2)).catch((e) => log(`delivery report failed: ${e instanceof Error ? e.message : String(e)}`))
    }, ms)
    t.unref?.()
    timers.set(projectId, t)
  }
  // Headless smoke tests never message an orchestrator by themselves (chat test instances do: checkIn records it).
  if (headless && process.env.VIBEDECK_CHAT_TEST !== '1') return
  onActivityChange((projectId) => sweepSoon(projectId), 'thread repair')
  // A question or request card opened, answered or withdrawn: the threads it holds are re-checked on the next sweep
  // (a few seconds), so a card that named it clears and its helper carries on (threadRecoveryCore.ts), without waiting
  // for some other activity (2026-11-22: "If the question disappears, then this should disappear. It should carry on.").
  const openAsks = new Map<string, string>()
  onAskList((list) => {
    const now = new Map<string, string>()
    for (const id of new Set([...openAsks.keys(), ...list.map((r) => r.projectId)])) now.set(id, openAsksKey(list, id))
    for (const [id, key] of now) {
      if ((openAsks.get(id) ?? '') === key) continue
      if (key) openAsks.set(id, key)
      else openAsks.delete(id)
      sweepSoon(id)
    }
  })
  // A worker marks a plan step blocked: straight to the desk, before the step is saved (planControl.ts).
  onStepBlocked((e) => {
    const run = runOf(e.projectId, e.runId)
    if (!run || !desk) return
    // Only something real of yours makes it a 'human' block (a question, a permission, a held write,
    // your own stop or pause). Evani.App's own pause never does: the desk waits for it without a card.
    const pending = pendingFor(e.projectId, run)
    const c = classifyBlock(e.why, { humanAsk: pending ? pending.text || pending.kind : null })
    const reason = pending ? pending.text || pending.kind : plainWhy(e.why) || 'only you can clear it'
    desk.stepBlocked(e.projectId, e.runId, { plan: e.plan, label: e.label, why: e.why, ...(c.genuine ? { genuine: { kind: c.kind, reason, ...(pending ? { pending } : {}) } } : {}) })
  })
  // Once at start-up, after thread tidy and the end-of-thread checks have had their turn.
  for (const p of getState().projects) sweepSoon(p.id, 60_000)
}
