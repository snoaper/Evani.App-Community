import type { SubmittedRequest } from '../shared/submittedRequest'
import type { QQIssue, QQState } from '../shared/qqLoop'
import { QQ_WORSE_WAITS_TEXT, qqClosedText, qqFinal, qqIsRecheck, qqStopped, qqWaitsOnWorseCard } from '../shared/qqLoop'
import type { PromptStageView } from '../shared/promptStages'
import { STOPPED_REVIEW_TEXT, stopSaveOver, type JobStop } from '../shared/jobStop'
import { promptKey } from '../shared/promptGroups'
import { artifactFile, runningRefusalNote, siblingRefusalNote } from '../shared/promptStages'
import { QQ_CALL_LIMIT_MS, createQQController, qqAwaitLive, qqLive, qqLiveOptions, qqStillRunningText, type QQCallOptions, type QQCallResult, type QQDeps, type QQLive, type QQReviewerCard } from './qqLoopCore'
import type { createPromptStageController } from './promptStagesCore'
import type { QQCaptureHelp } from '../shared/qqCaptureHelp'
import type { QQReviewerHelp } from '../shared/qqReviewerRetry'

type Stages = ReturnType<typeof createPromptStageController>
// qqReviewBrief clips each note at 400 characters. Preserve every child's
// evidence/decision using bounded chunks rather than one clipped JSON note.
const evidenceNotes = (label: string, text: string): string[] => {
  const chunks: string[] = []
  for (let at = 0; at < text.length; at += 300) chunks.push(`${label} part ${chunks.length + 1}: ${text.slice(at, at + 300)}`)
  return chunks
}
// Combined reviews still running after the call that started them returned "still running"
// (QQ_CALL_LIMIT_MS), by the prompt's key: the same worker's next call waits for that same review.
// In memory only: Evani.App's next start clears a saved in-progress mark (promptStagesCore.ts recover).
const liveParents = new Map<string, { l: QQLive; done: Promise<QQCallResult>; workerId: string }>()

// Why a running review's result can't be recorded (promptStagesCore.ts reviewMismatch).
export type Mismatch = { work: string[]; record: string[]; all: string[] }
const listed = (items: string[]): string => (items.length > 6 ? [...items.slice(0, 6), `and ${items.length - 6} more`] : items).join('; ')
// The refusal's words: "the work changed" only with the change named; otherwise what really happened. Never a pass.
export function staleText(m: Mismatch): string {
  const again = 'This result was discarded and nothing was passed; the current combined result still needs review: call request_review again.'
  if (m.work.length) return `The work changed while it was being reviewed (${listed(m.work)}). ${again}`
  if (m.record.length) return `This review's result couldn't be recorded: ${listed(m.record)}. The work itself didn't change. ${again}`
  return `This review's result couldn't be recorded: its saved review record didn't match this review when it was checked, though no file, wording or setting of the request differs now. The work itself didn't change. ${again}`
}

// A combined review of this prompt is running here (started by a call of this Evani.App, not left
// from before a restart): who asked for it.
// waiting: a call waits for it now (a duplicate call is told it's in progress, as before).
export function promptStageReviewRunning(origin: SubmittedRequest): { workerId: string; phase: string; waiting: boolean } | undefined {
  const live = liveParents.get(promptKey(origin))
  return live ? { workerId: live.workerId, phase: live.l.phase, waiting: !!live.l.waiter } : undefined
}

// The call this worker has waiting on its combined review is answered from outside (qqCallWatchCore.ts backstop): the review
// carries on with no call waiting, so the worker's next call waits for it. Its "still running" words, or null: none of its runs.
export function letGoOfParentCall(origin: SubmittedRequest, workerId: string, now: number): string | null {
  const live = liveParents.get(promptKey(origin))
  if (!live || live.workerId !== workerId) return null
  live.l.waiter = null
  return qqStillRunningText(live.l, now)
}

export type PromptStageReviewDeps = Omit<QQDeps, 'consent' | 'load' | 'save'> & {
  // Where the prompt a review began on is saved now, when its saved identity changed while it ran (an
  // account move rewrote its owner: promptStagesRuntimeCore.ts moved). Undefined: not found.
  resolve?(origin: SubmittedRequest): SubmittedRequest | undefined
  // The prompt's job was stopped (you or its orchestrator) and nothing of it runs (src/shared/jobStop.ts):
  // no review starts; one running saves its work for at most STOP_SAVE_MS, then ends as stopped.
  stopped?(origin: SubmittedRequest): JobStop | undefined
  // The request's own task the caller stands for (promptStagesRuntimeCore.ts reviewAs: a fresh helper carrying a delivered
  // task's work on stands for that task). Only that task may begin the review; the caller still does the work, takes
  // the picture requests and the fixes. Without it, the caller itself.
  memberOf?(origin: SubmittedRequest, workerId: string): string
  // Evani.App starts this review by itself (qqAutoReviewCore.ts): the same pictures found again unchanged count nothing
  // new (QQ-15). Without it, a worker asked for it.
  auto?: boolean
}

// Reuse the existing QQ engine unchanged: schemas, caps, partial mode, reviewer
// selection/eligibility, quota retries and permissions retain their owners.
// This adapter must be wired by the main process, never exposed as a tool that
// accepts a caller-provided parent key or confirmation.
export function createPromptStageReviewer(stages: Stages, deps: PromptStageReviewDeps) {
  return {
    // Waits at most callLimitMs (QQ_CALL_LIMIT_MS), then "still running" (never a pass): the review
    // carries on, and the same worker's next call waits for it instead of starting another.
    async request(origin: SubmittedRequest, workerId: string, partial = false, options: QQCallOptions = {}): Promise<QQCallResult> {
      const now = () => deps.now()
      const stopOf = (): JobStop | undefined => { try { return deps.stopped?.(origin) } catch { return undefined } }
      const limit = deps.callLimitMs ?? QQ_CALL_LIMIT_MS
      const running = liveParents.get(promptKey(origin))
      if (running) {
        if (running.workerId !== workerId || running.l.waiter) return { text: `A combined parent review is already in progress (asked for by worker ${running.workerId}; now ${running.l.phase}). It has not passed; it ends by itself.` }
        return qqAwaitLive(running.l, running.done, options, limit, () => ({ text: qqStillRunningText(running.l, now()) }))
      }
      // Its job was stopped: no new round starts (src/shared/jobStop.ts).
      const stoppedAtStart = stopOf()
      if (stoppedAtStart) return { text: `${STOPPED_REVIEW_TEXT.split(',')[0]}, so no review starts for it.` }
      const as = deps.memberOf?.(origin, workerId) ?? workerId
      const begun = stages.beginReview(origin, as, partial, workerId)
      if (!begun.ok) {
        // Held back by another task of the request: say whose it is and what clears it (never a pass).
        const notes = [siblingRefusalNote(begun.reasons, [workerId, as]), runningRefusalNote(begun.reasons, [workerId, as])].filter((n): n is string => !!n)
        return { text: [...begun.reasons, ...notes].join('\n') }
      }
      const { ticket, work, request } = begun
      let state: QQState | undefined = begun.state
      const cards: QQIssue[] = [], steps: QQIssue[] = [], ownerCards: QQReviewerCard[] = [], helps: QQCaptureHelp[] = [], reviewerHelps: QQReviewerHelp[] = [], notices: string[] = []
      const where = (step: string) => `prompt ${origin.submissionId} in ${origin.projectId}, parent ${ticket.key}, worker ${workerId}, review ${ticket.id}, ${step}`
      let lost = false
      // What moved, the first time the review was found not current (said in the refusal and the log); undefined: not
      // found so. `work`: a file, the request's wording or its stage settings; `record`: the review's own bookkeeping.
      let changed: Mismatch | undefined
      // Its prompt's saved identity changed while it ran (an account move rewrote the owner; the origin
      // object it holds may be rewritten with it, or left behind).
      const moved = () => promptKey(origin) !== ticket.key
      const mismatchNow = (): Mismatch => { try { return stages.reviewMismatch(origin, ticket, work) } catch { return { work: [], record: [], all: [] } } }
      // Not current also when its saved stage record can't be found under the origin it began with
      // (promptStagesCore.ts find) or its prompt moved: the attempt is cancelled and the prompt held at
      // its review step, never passed. Said once in the log, with which prompt and which step.
      // Nothing found that differs: the check is made once more before it counts (a file busy or unreadable for a moment
      // while it was read). An unchanged project is never discarded as "changed" (ChimpRun, 2026-11-20).
      const current = (step = 'checking the review is current') => {
        if (stages.reviewCurrent(origin, ticket)) return true
        if (!changed) {
          const found = mismatchNow()
          if (!found.all.length && stages.reviewCurrent(origin, ticket)) {
            deps.log?.(`Parent QQ: a read didn't match for a moment and matched again at once (${where(step)}); nothing differs, the review carries on.`)
            return true
          }
          changed = found
          deps.log?.(`Parent QQ: the review isn't current (${where(step)}): ${found.all.length ? found.all.join('; ') : 'nothing named differs'}; its result will be discarded, not passed.`)
        }
        if (!lost && (moved() || !stages.find(origin))) {
          lost = true
          deps.log?.(`Parent QQ: ${moved() ? "its prompt's saved identity changed (an account move)" : 'the saved stage record is missing'} (${where(step)}); the review is held at its step and its result will be discarded, not passed.`)
        }
        return false
      }
      // Its in-progress mark ends with it, by this ticket's own id: on the record it began on, or (that
      // one gone) where its prompt is saved now (an account move carried the mark there). Neither: it
      // stays held (not passed) and is said in the log; Evani.App's next start clears it (recover).
      const release = () => {
        const now = stages.find(origin) ? origin : deps.resolve?.(origin)
        if (now && stages.cancelReview(now, ticket)) {
          if (now !== origin || moved()) deps.log?.(`Parent QQ: its prompt moved while it was reviewed (${where('ending the review')}); its in-progress mark was cleared where it is saved now, so its review can run again.`)
          return
        }
        deps.log?.(`Parent QQ: its prompt's saved stage record wasn't found (${where('ending the review')}); held at its review step until Evani.App next starts.`)
      }
      // Said only when the work really was found changed (current() false), with what changed (Holy Hell, 2026-11-19: every
      // answer without a result was said this way, so a review held for the owner's card read as "changed" four times).
      // Only a named change to the work is said as one; the review's own bookkeeping (its in-progress mark cleared or
      // replaced, QQloop switched off) is said as what it is, and a mismatch nothing names never as "the work changed"
      // (ChimpRun, 2026-11-20: refused more than ten times as "changed" with the project byte-for-byte the same).
      const stale = (): QQCallResult => {
        changed ??= mismatchNow()
        return { text: staleText(changed) }
      }
      const controller = createQQController({
        ...deps,
        // This wrapper bounds the call (below); the controller waits for its review to the end.
        callLimitMs: Infinity,
        consent: () => current() ? ticket.taskId : undefined,
        load: () => state,
        save: (_p, _b, next) => { if (current('saving its progress')) state = structuredClone(next) },
        // Execution/model ownership remains with the actual calling worker.
        builder: p => ({ ...deps.builder(p, workerId), original: origin.text,
          files: request.scope.files ?? [], task: work.integration.summary, raised: true }),
        open: o => deps.open({ ...o, builderId: workerId }),
        packet: deps.packet ? (o) => deps.packet!({ ...o, builderId: workerId, shared: true }) : undefined,
        // Its job stopped while it runs: it carries on saving what it found for the save window, then ends as stopped.
        runState: p => { const stop = stopOf(); return stop && stopSaveOver(stop, now()) ? 'stopped' : deps.runState(p, workerId) },
        timing: p => deps.timing?.(p, workerId) ?? [],
        async collect(o) {
          const inputs = await deps.collect({ ...o, builderId: workerId })
          // One part of a review split by size (qqBatch.ts): its own files, and the evidence of the
          // children whose files or delivery aspect are in it, so each part fits one reviewer call.
          const partFiles = o.part ? new Set((o.request.scope.files ?? []).map(f => f.replace(/\\/g, '/').toLowerCase())) : null
          const partAspects = o.part ? new Set(o.request.scope.aspects ?? []) : null
          // An early look at the asking task's own part (its ticket's `own`, promptStagesCore.ts beginReview): only that
          // task's evidence and checks; the other tasks' work isn't in it (Holy Hell, 2026-11-19).
          const looked = (c: typeof work.children[number]) => !ticket.own || c.id === as
          const inPart = (c: typeof work.children[number]) => looked(c) && (!partFiles || !partAspects ||
            partAspects.has(`Delivery of child ${c.id}`) || [...c.sources, ...c.artifacts].some(a => partFiles.has(artifactFile(a).replace(/\\/g, '/').toLowerCase())))
          return { ...inputs,
            changed: [...new Set([...inputs.changed, ...((o.part ? o.request : request).scope.files ?? [])])],
            checks: ticket.own ? [...work.children.filter(looked).flatMap(c => c.checks), ...(work.integration.by && [as, workerId].includes(work.integration.by.id) ? work.integration.checks : [])] : [...work.children.flatMap(c => c.checks), ...work.integration.checks],
            notes: [...inputs.notes, ticket.own
              ? "This is an early look at one task's own part, while the other tasks of the request are still working on theirs: review only this task's files and pictures. Don't judge the other tasks' work or the combined result here; the full review does that."
              : 'Review the combined result and every cross-worker integration point. Child exits and separate child passes are not evidence of integration.',
              ...work.children.flatMap((c, i) => inPart(c) ? evidenceNotes(`Child ${i + 1} delivery (data)`, JSON.stringify({ child: c.id, report: c.report, sources: c.sources, artifacts: c.artifacts })) : []),
              ...evidenceNotes('Parent choices (data)', JSON.stringify(stages.guidance(origin, as)))] }
        },
        // Buffer side effects until the ticket is accepted. Stale results must
        // neither certify work nor create cards/debt for a different revision.
        toUser: (_p, _b, issues) => { cards.push(...issues) },
        toSteps: (_p, _b, issues) => { steps.push(...issues) },
        toCard: (_p, _b, card) => { ownerCards.push(card) },
        notice: (_p, _b, text) => { notices.push(text) },
        toHelp: (_p, _b, help) => { helps.push(help) },
        toReviewerHelp: (_p, _b, help) => { reviewerHelps.push(help) }
      })
      const l = qqLive(now())
      const attempt = async (): Promise<QQCallResult> => {
        try {
          // Stopped at its cap with its work changed since: a re-check that uses no round (beginReview).
          let result = await controller.request(origin.projectId, ticket.key, request, qqLiveOptions(l, { ...(begun.recheck ? { recheck: true } : {}), ...(deps.auto ? { auto: true } : {}) }))
          if (changed || !current('recording the result')) return stale()
          // No result, the work unchanged: the review engine answered in its own words (a stop the owner's card decides, the
          // owner's Visual-review-off, a stopped job...). Passed on as it is; nothing is passed or recorded.
          if (!result.outcome) return { text: result.text }
          if (!state) return stale()
          // Its job was stopped while it ran and it answered within its save window: what it found is kept
          // (its open issues, its pictures), but the review ends here as stopped: no fix round is handed on.
          const stop = stopOf()
          if (stop && !qqFinal(state)) {
            const savedBefore = state.stage
            state = qqStopped(state, STOPPED_REVIEW_TEXT)
            result = { text: `${result.text}

${STOPPED_REVIEW_TEXT}`, outcome: { ...result.outcome, kind: 'stopped', state, handBack: false } }
            deps.log?.(`Parent QQ: ${where('its job was stopped')}: its result (${savedBefore}) was saved and the review ended; nothing handed on`)
            if (state.kind === 'visual' && deps.record) {
              try { deps.record(origin.projectId, workerId, { v: 1, id: `stop:${ticket.id}`, at: now(), round: Math.max(1, Math.min(state.full, state.cap)), who: 'reviewer', step: 'result', text: STOPPED_REVIEW_TEXT, outcome: 'stopped', final: true }) } catch { /* the thread note never breaks the review */ }
            }
          }
          if (!stages.finishReview(origin, ticket, state)) return stale()
          // These adapters take the canonical parent key, not the child's ID.
          // Match QQ's existing best-effort card/debt hand-off policy.
          // Its answer goes to the worker that asked for this review, never to every task of the prompt.
          try { if (cards.length) deps.toUser(origin.projectId, ticket.key, cards, workerId) }
          catch { deps.log?.('Parent QQ could not hand its question to the existing card adapter.') }
          try { if (steps.length) deps.toSteps(origin.projectId, ticket.key, steps) }
          catch { deps.log?.('Parent QQ could not hand its remaining issues to Next steps.') }
          try { for (const card of ownerCards) deps.toCard?.(origin.projectId, ticket.key, card) }
          catch { deps.log?.('Parent QQ could not raise its card for the owner.') }
          // QQ-20: it went back to its best version by itself; the owner's note, nothing to answer.
          try { for (const text of notices) deps.notice?.(origin.projectId, ticket.key, text) }
          catch { deps.log?.('Parent QQ could not show its note to the owner.') }
          // QQ-15: no usable pictures after Evani.App's own asks: the orchestrator is asked for help, not the owner.
          try { for (const help of helps) deps.toHelp?.(origin.projectId, ticket.key, help) }
          catch { deps.log?.('Parent QQ could not ask the orchestrator for help with its pictures.') }
          // QQ-16: its chosen reviewer couldn't run after Evani.App's own retries: the orchestrator is asked, not the owner.
          try { for (const help of reviewerHelps) deps.toReviewerHelp?.(origin.projectId, ticket.key, help) }
          catch { deps.log?.('Parent QQ could not ask the orchestrator about its reviewer.') }
          return result
        } finally {
          // This controller belongs only to this attempt. No shared project
          // worker/session is stopped, and no hidden reviewer is left running.
          controller.stopProject(origin.projectId)
          release()
        }
      }
      l.waiter = options // its first steps are said before the review's first wait
      const done = attempt()
      const entry = { l, done, workerId }
      liveParents.set(ticket.key, entry)
      const forget = () => { if (liveParents.get(ticket.key) === entry) liveParents.delete(ticket.key) }
      done.then(forget, forget)
      return qqAwaitLive(l, done, options, limit, () => {
        deps.log?.(`Parent QQ: ${where('waiting for the result')}: its call waited ${Math.round((now() - l.started) / 60_000)} min; told the review is still running (${l.phase})`)
        return { text: qqStillRunningText(l, now()) }
      })
    }
  }
}

// ---- thread_fix_state: the shared review record read again against the project as it is now (ORCH-29) ----

export type SharedReviewCheckDeps = {
  // The request's stage view as the Threads tab reads it now (promptStagesRuntimeCore.ts view).
  view(origin: SubmittedRequest): PromptStageView | undefined
  // The request's own task a worker stands for (a carry-on holding a delivered task's work: reviewAs).
  reviewAs?(origin: SubmittedRequest, workerId: string): string
  // The worker's own check on its current files (promptStagesRuntimeCore.ts checkOf): request_review needs it passed.
  checkOf?(projectId: string, workerId: string): { state: string } | undefined
  // Evani.App's own earlier failed tries at starting the review (out of tries) are dropped, so it tries again by itself.
  clearAuto?(origin: SubmittedRequest): boolean
  now(): number
}

const ago = (at: number | undefined, now: number): string => {
  if (typeof at !== 'number') return ''
  const min = Math.max(0, Math.round((now - at) / 60_000))
  return min < 60 ? `, ${min} min ago` : `, ${Math.round(min / 60)} h ago`
}

// The job's shared review record read again from what is saved and the files as they are now, for the orchestrator's
// thread_fix_state (the ChimpRun report, 2026-11-20: request_review refused over and over, and thread_fix_state answered
// "its state is right" because it never looked at the review). It only re-bases onto the real state (see ORCH-29):
// - a saved "review in progress" flag with no live review behind it here (before, only a restart cleared one) is
//   removed, so a review can start again;
// - Evani.App's own failed tries at starting the review, out of tries, are dropped when the review could start now;
// - and it says, in plain words, what a request_review from the thread's latest worker would do now: start (which round,
//   how many files), or be refused and why (the same checks request_review makes, run without saving anything).
// It never marks work reviewed, never passes, skips or caps a review, never moves a round or an open issue, and never
// touches what the last full review read (its fingerprint), so a review that is due stays due.
export function sharedReviewCheck(stages: Stages, origin: SubmittedRequest, workerId: string, deps: SharedReviewCheckDeps): { repaired: boolean; lines: string[] } {
  const lines: string[] = []
  let repaired = false
  const live = liveParents.get(promptKey(origin))
  if (live) return { repaired, lines: [`its shared review is running now (asked for by ${live.workerId}; ${live.l.phase}); left as it is`] }
  const mark = stages.reviewMark(origin)
  if (mark && stages.dropMark(origin, mark.id)) {
    repaired = true
    lines.push(`its shared review had an in-progress mark (review ${mark.id}, asked for by ${mark.workerId}${ago(mark.at, deps.now())}) left from a review that no longer runs: taken off, so a review can start again; nothing was passed or skipped`)
  }
  const v = deps.view(origin)
  if (!v) return { repaired, lines: [...lines, "its request has no saved review settings, so there is no shared review to check"] }
  const rounds = v.rounds ? ` (${v.rounds.full} of ${v.rounds.cap} rounds used)` : ''
  if (v.qq === 'off') return { repaired, lines: [...lines, 'QQloop is off for its request: no shared review is due'] }
  if (v.qq === 'skipped') return { repaired, lines: [...lines, `its shared review ended as skipped${v.blockers.length ? `: ${v.blockers.join(' ')}` : ''}`] }
  if (v.qq === 'passed') return { repaired, lines: [...lines, `its shared review passed on the files as they are now${rounds}; no review is due`] }
  if (v.qq === 'accepted') return { repaired, lines: [...lines, `the owner chose "Continue as is" at its round limit${rounds}: no further round runs`] }
  // What a request_review from this worker would do now: the same checks, nothing saved (beginReview dryRun).
  let as = workerId
  try { as = deps.reviewAs?.(origin, workerId) ?? workerId } catch { /* the worker itself */ }
  const who = `a request_review from ${workerId}${as !== workerId ? ` (for task ${as})` : ''}`
  let begun: ReturnType<Stages['beginReview']>
  try { begun = stages.beginReview(origin, as, false, workerId, { dryRun: true }) }
  catch (e) { return { repaired, lines: [...lines, `${who} would be refused: ${e instanceof Error ? e.message : String(e)}`] } }
  // The asking task's own "still running" and "no delivery report" are what its request_review settles first: it records
  // its delivery (its report, its files, its passed check) before the review begins (qqLoopControl.ts requestReview).
  const own = new Set([as, workerId])
  const settledByHandIn = (b: string) => { const m = /^Child (\S+) (?:is running|has no delivery report)\.$/.exec(b); return !!m && own.has(m[1]) }
  const reasons = begun.ok ? [] : begun.reasons.filter(b => !settledByHandIn(b))
  if (!begun.ok && reasons.length) {
    const notes = [siblingRefusalNote(reasons, [...own]), runningRefusalNote(reasons, [...own])].filter((n): n is string => !!n)
    return { repaired, lines: [...lines, `${who} would be refused${rounds}: ${[...reasons, ...notes].join(' ')}`] }
  }
  // Its saved review as the start reads it (the beginReview checks its own hand-in settles came before these).
  const s = begun.ok ? begun.state : stages.find(origin)?.qq?.state
  const due = v.qq === 'stale' ? ' (the work changed since its last full review, so a review is due)' : ''
  const recheck = begun.ok ? !!begun.recheck : v.qq === 'stale'
  if (!begun.ok && qqWaitsOnWorseCard(s)) lines.push(`${who} would be refused: ${QQ_WORSE_WAITS_TEXT}`)
  else if (s?.visualOff && s.kind === 'visual') lines.push(`the owner turned Visual review off for this job${rounds}: no review runs`)
  else if (s?.stage === 'capped' && !(recheck && qqIsRecheck(s, { partial: false }))) lines.push(`${who} would be refused: ${qqClosedText(s)}`)
  else {
    const cap = s?.cap ?? v.rounds?.cap ?? 3
    const full = s?.full ?? v.rounds?.full ?? 0
    const what = recheck && s && qqIsRecheck(s, { partial: false }) ? 'a re-check that uses no round' : `round ${Math.min(full + 1, cap)} of ${cap}`
    const files = begun.ok ? ` on ${begun.ticket.files.length} file${begun.ticket.files.length === 1 ? '' : 's'} as they are now` : ''
    lines.push(begun.ok ? `${who} would start ${what}${files}${due}` : `${who} would record its delivery and then start ${what}${due}`)
    const check = deps.checkOf?.(origin.projectId, workerId)
    if (check && check.state !== 'passed') lines.push(`before it starts, ${workerId}'s own check must pass on its current files (now: ${check.state}); gate_recheck re-runs it`)
    if (v.qqAuto === 'blocked' && deps.clearAuto?.(origin)) {
      repaired = true
      lines.push("Evani.App's own earlier failed tries at starting it no longer hold: cleared, so it can start the review by itself again")
    }
  }
  return { repaired, lines }
}
