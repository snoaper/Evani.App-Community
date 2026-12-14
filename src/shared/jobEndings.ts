// Stage 5 S5, "Evani.App decides the ending" (docs/refactor/stage5-job-core.md 7.1–7.2, 10.4 S5; the owner's words:
// "Every helper can use its tools and deliver its report." "Jobs never go stale." "The helper shouldn't identify
// anything as blocked to the human.").
//
// When a helper's turn ends, Evani.App decides how its task ended from the task's own record, with no model call and
// no orchestrator turn: its final report (whatever engine or session it ran in: its transcript or its engine's log,
// else its saved summary), its plan, its checks, its review loop and how it ended. Every task ends in exactly one of
// Done, Done with notes, Failed or Stopped; each honest gap is a plain note. Nothing finished lands in "needs help",
// "partly delivered", "being checked" or "working" because of a sibling, a stale plan or a lost report:
//   - a report with steps left open is Done with notes ("a step was left open that the report covers: …");
//   - a criterion the report leaves for later, outside its brief, or for a Next step already sent is a note;
//   - a check that wasn't seen to pass is a note ("not checked: …"), never an orchestrator confirmation;
//   - its own check failing, or its own criterion unmet: Evani.App sends it back once itself (Working · fixing), then
//     asks the orchestrator once (Working · orchestrator helping), then Failed with what failed and what was tried;
//   - no final report: not an ending: Working · picking back up (S4's engine, or today's runner, carries it on);
//   - a turn that ended waiting for a wake-up that never came is a turn that ended (the frozen helper of 2026-10-28).
// Behind Stage 2's switch jobs.endings (src/main/jobEndingsMode.ts; "shadow" by default):
//   off     nothing is decided; every screen reads as before.
//   shadow  each end is decided and saved on the run (AgentRun.ending, mode "shadow") and on the job's timeline
//           (ending.decided), and compared with what today's screens show; nothing the owner sees changes, nothing is
//           sent back, nobody is asked.
//   on      the same records with mode "on": every screen reads the decided ending; the repair desk, the confirmation
//           pass, the delivery check-ins and the resume runner's refusals leave an ended task alone; Evani.App sends it
//           back once itself.
// The mode is stamped on each decision (and stamped again when the switch moves), so the window, list_threads and the
// phone (which receive the runs) read the same answer without asking for the switch.
//
// Pure: no Electron, no fs (tests/jobEndings.test.mjs). The renderer, the main process and the phone use it.

import type { AgentRun } from './types'
import { acceptanceTicks, type AcceptanceTick } from './doneCheck'
import { hasGivenUp, unfinishedPlan } from './workerEnd'
import { isTabHelper, realFailureEnd, tabStalled, tabWaiting } from './tabHelper'
import { looksLikeFinalReport, looksLikeError, looksLikeUsageLimit } from './finalReport'
import { safeguardBlockOf } from './safeguardBlock'
import { researchFinished } from './researchDelivered'
import { qqFinal } from './qqLoop'
import type { Ending } from './jobCore'
import { formReportOf, formTicks } from './reportForm'
import { lineWaits, sentBackAfterEnd, unmetBeyondLine } from './mergeLine'
import { qqAcceptedNote, qqIsAcceptedAsIs } from './qqAcceptAsIs'

export const ENDINGS_SWITCH = 'jobs.endings'
export type EndingMode = 'shadow' | 'on'

// What Evani.App decided for one end of a run. An ending (done … stopped) is final for that end; the other calls say
// who carries a task on that hasn't ended (a later end is decided again).
export type EndingCall = Ending['kind'] | 'picking-back-up' | 'fixing' | 'orchestrator-helping'
export const ENDED_CALLS: readonly EndingCall[] = ['done', 'done-with-notes', 'failed', 'stopped']
export const isEndingCall = (c: EndingCall | undefined): c is Ending['kind'] => !!c && (ENDED_CALLS as readonly string[]).includes(c)

export interface RunEnding {
  call: EndingCall
  notes: string[]
  failed?: { what: string; tried: string[] }
  by: 'evani' | 'owner' | 'orchestrator'
  at: number // when it was decided
  endedAt: number // the end it was decided for
  mode: EndingMode
  report: 'final' | 'text' | 'none' // what it was decided from: a report in the report format, plain last words, none
  words: string // one plain line: "Done", "Done · 2 notes", "Failed · …", "Working · picking back up"
  why?: string // for the calls that aren't endings: why, in plain words
  v?: number // the rules it was decided by (ENDING_RULES); none: before version 2
  aside?: true // Stopped because its run was archived: decided again once it is restored
  // Decided before the project's thread reviews were read this session (start-up): no look (you checked it, resolved it,
  // its changes are committed) and only the saved summary, cut at 2,000 characters before a report's criteria. Decided
  // again once the reviews are in (the S0–S5 readiness review, 31 Oct: d67a8d0b J10, 3028ff30 J102 Done where today
  // reads "partly delivered"; 134a1f4f J32·T5 picked back up for ever although its changes are committed).
  blind?: true
}

// The ends (their endedAt) at which Evani.App sent it back, and asked the orchestrator, for a real gap (one each).
export interface EndingTries { sentBack?: number; orchestrator?: number; orchestratorAt?: number }

// How long the orchestrator's one try may take before a task whose gap still holds ends Failed.
export const ORCHESTRATOR_WAIT_MS = 30 * 60_000
// A turn that ended waiting for its own wake-up (ScheduleWakeup): after the wake-up time and this much more with no new
// step, the wake-up never came, and its turn simply ended (Evani.App picks it back up).
export const WAKE_GRACE_MS = 3 * 60_000
// How long Evani.App's own pick-up of an end with no report may take before it counts as a real failure.
export const PICK_UP_MS = 2 * 3600_000
// The rules' version, saved on each decision (RunEnding.v): a decision made by older rules is decided once more, so a
// fault fixed in the rules doesn't stay on the runs it already touched. 2 (2026-10-29 readiness review): an end today
// already settled is never picked back up; the shadow never times a pick-up out; a review passed with issues left open is
// a note. 3 (2026-10-31 readiness review): a decision made before the thread reviews were read is decided again once
// they are (RunEnding.blind); the decisions saved blind under 2 are decided once more. 4 (2026-11-08 readiness review):
// short mid-work narration is no report; a call that isn't an ending (fixing, orchestrator helping, picking back up) is
// looked at again when its end settles (a card of its own, your look, a confirmed delivery), so the ones left Working
// under 3 are decided once more. 5 (2026-11-10 readiness review, cause H): a recent end is decided from its whole report
// as its Threads row reads it, not its last 1,500 characters (jobEndingsCore.ts freshReport), so the Done decided from a
// cut report (5555afa6 J268, J269: "partly delivered" today) is decided once more. 6 (2026-11-27, the merge line): "done" is
// "merged": a task whose branch the line still holds, or sent back after it ended, is going, and its "merge pending" ✗ is
// the line's, not a gap; the ones decided Done (or sent back) under 5 while in the line are decided once more.
export const ENDING_RULES = 6

export interface EndingFacts {
  now: number
  // Its last words as its engine handed them over (Claude Code's result, an own session's last message, Codex's last
  // agent message, a local or Cloud model's text), read from its transcript or log; else its saved summary.
  report: string
  paused?: boolean
  // Next steps sent from the Next steps list after it started (their titles): what the report leaves for later is
  // already on its way, so it is a note, not a send-back (the live case of 2026-10-28: "partly delivered" on finished
  // jobs whose next step was already sent).
  nextStepsSent?: readonly string[]
  // Since when Evani.App has been picking it back up for this end (its earlier decision): past PICK_UP_MS with no new
  // end, the pick-up itself failed (Failed, with what was tried), so nothing reads "Working" for ever.
  pickUpSince?: number
  // Whether that time-out may end it (default yes). Only with the switch on, where Evani.App picks it back up itself: in
  // the shadow nothing is picked up by S5, so "picking it back up did not work" would never be true (the 2026-10-29
  // readiness review: 30 long-finished tasks of 3 weeks ago read Failed two hours after start-up, "delivered" today).
  pickUpTimesOut?: boolean
  // Today's look on this thread: you checked it (verified) or marked it resolved, or its changes are in a commit
  // (the Threads tab's reviews, AgentRun.resolved). Settled work: never picked back up (see decideEnding).
  look?: 'verified' | 'committed' | 'resolved'
  // Its own question card to you is still open: it waits for your answer, so its turn's end decides nothing yet (the
  // 2026-10-29 readiness review: f656f2d5 J9 and p-app J378, "waiting on you" today, decided Done or sent back).
  waitsForYou?: boolean
}

export type EndingDecision =
  | { kind: 'ending'; ending: Pick<RunEnding, 'call' | 'notes' | 'failed' | 'by' | 'report' | 'words' | 'aside'> }
  | { kind: 'send-back'; why: string; text: string; report: RunEnding['report'] }
  | { kind: 'orchestrator'; why: string; text: string; report: RunEnding['report'] }
  | { kind: 'pick-up'; why: string; report: RunEnding['report'] }
  | { kind: 'going'; why: string } // not ended: working, waiting, paused, handing over, its review running

const clip = (s: unknown, n: number): string => {
  const t = String(s ?? '').replace(/\s+/g, ' ').trim()
  return t.length > n ? `${t.slice(0, n - 1).trimEnd()}…` : t
}

// ---- What its last words are ----

// A report in the report format; plain last words that still say what it did (a small local model, an older engine:
// WORKERS-016, the report is always accepted); or none (nothing, an error, a usage limit, a safety stop).
const NARRATION_END = /(?:^|[.;:!?]\s+)(?:(?:meanwhile|now|next|then),?\s+)?(?:i['’]ll|i will|let me|i['’]m going to)\b[^.!?;]*[.!?]?\s*$/i
const NARRATION_START = /^(?:now|meanwhile|next)\b/i
export function reportKind(text: string | null | undefined): RunEnding['report'] {
  const t = String(text ?? '').trim()
  if (!t) return 'none'
  if (looksLikeFinalReport(t)) return 'final'
  if (safeguardBlockOf(t) || looksLikeUsageLimit(t) || looksLikeError(t)) return 'none'
  // A handoff note or plain talk about what comes next is not a report.
  if (/^(?:#+\s*)?hand-?off note\b/i.test(t) || /^(?:now|next|then)?\s*(?:let me|i['’]ll|i will|i'm going to|going to)\b/i.test(t)) return 'none'
  // Short mid-work narration is not a report either: a line that only names its next bit of work ("Now the visual
  // runner.", "Meanwhile I'll write a curl probe script …") or ends by saying what it will do next ("…; I'll continue
  // when it reports."). The 2026-11-08 readiness review: nine early-October tasks (3028ff30, c3d2b36b) read plain Done
  // from such a line, where today said "delivery unconfirmed".
  if (t.length < 400 && (NARRATION_END.test(t) || (t.length < 200 && NARRATION_START.test(t)))) return 'none'
  return 'text'
}

// ---- What the report leaves for later ----

const LATER = /\b(?:left for|leave(?:s)? for|for later|later step|next step|next worker|follow-?up|out of scope|outside (?:its|the|my) brief|not (?:in|part of) (?:this|its|my) (?:brief|task)|deferred|recorded as next)\b/i
const sameWords = (a: string, b: string): boolean => {
  const words = (s: string) => new Set(s.toLowerCase().match(/[a-z0-9]{4,}/g) ?? [])
  const wa = words(a), wb = words(b)
  let n = 0
  for (const w of wa) if (wb.has(w)) n++
  return n >= 2 || (n >= 1 && Math.min(wa.size, wb.size) <= 2)
}
// An unmet criterion that is not a gap of this task: it says it is left for later or outside its brief, or a Next step
// sent since it started covers it (or, with one step sent and nothing to match, that step).
export function coveredLater(t: Pick<AcceptanceTick, 'text' | 'evidence'> & { outside?: boolean }, sent: readonly string[] = []): string | null {
  const said = `${t.text} ${t.evidence ?? ''}`
  if (t.outside) return 'outside its brief'
  const step = sent.find((s) => sameWords(s, said))
  if (step) return `left for the next step already sent (“${clip(step, 80)}”)`
  if (LATER.test(said)) return sent.length ? `left for the next step already sent (“${clip(sent[0], 80)}”)` : 'left for later, as its report says'
  return null
}

// ---- The decision ----

const SEND_BACK_FAILING =
  'Evani.App: your last check after your latest change failed, so your work is not done yet. ' +
  'Fix it and re-run your checks, then write your final report. If it can’t pass, say which check fails and why.'
const sendBackUnmet = (items: string[]): string =>
  `Evani.App: your report marks ${items.length === 1 ? 'one of your own criteria' : `${items.length} of your own criteria`} as not met: ${items.map((t) => `“${clip(t, 120)}”`).join('; ')}. ` +
  'Finish it, run the check that exercises it, then write your final report. If it really is outside your brief or left for later, say so in its line.'

export function endingWords(e: Pick<RunEnding, 'call' | 'notes' | 'failed' | 'by'>): string {
  switch (e.call) {
    case 'done': return 'Done'
    case 'done-with-notes': return `Done · ${e.notes.length} note${e.notes.length === 1 ? '' : 's'}`
    case 'failed': return e.failed?.what ? `Failed · ${clip(e.failed.what, 160)}` : 'Failed'
    case 'stopped': return e.by === 'owner' ? 'Stopped by you' : `Stopped · ${clip(e.notes[0] ?? 'a change of plan', 140)}`
    case 'picking-back-up': return 'Working · picking back up'
    case 'fixing': return 'Working · fixing'
    case 'orchestrator-helping': return 'Working · orchestrator helping'
  }
}

const ending = (call: Ending['kind'], notes: string[], report: RunEnding['report'], o: { by?: RunEnding['by']; failed?: RunEnding['failed'] } = {}): EndingDecision => {
  const by = o.by ?? 'evani'
  const n = notes.map((x) => clip(x, 220)).filter(Boolean)
  const kind = call === 'done' && n.length ? 'done-with-notes' : call
  return { kind: 'ending', ending: { call: kind, notes: n, by, report, ...(o.failed ? { failed: o.failed } : {}), words: endingWords({ call: kind, notes: n, by, ...(o.failed ? { failed: o.failed } : {}) }) } }
}

type EndRun = Pick<AgentRun, 'tabHelper' | 'endedAt' | 'end' | 'endedHow' | 'plan' | 'check' | 'qq' | 'handedOver' | 'finishedElsewhere' | 'sentBack' | 'deliveryConfirmed' | 'paused' | 'wait' | 'archived' | 'resolved' | 'researchReport' | 'startedAt' | 'summary' | 'recovery' | 'task' | 'formReport'> & Partial<Pick<AgentRun, 'mergeLine'>> & { endingTries?: EndingTries; wakeAt?: number; lastAt?: number }

// Its turn ended waiting for a wake-up that never came: the wake-up time passed WAKE_GRACE_MS ago with no step since.
export const wakeOverdue = (r: Pick<EndRun, 'endedAt' | 'paused'> & { wakeAt?: number; lastAt?: number }, now: number): boolean =>
  !r.endedAt && !r.paused && typeof r.wakeAt === 'number' && now > r.wakeAt + WAKE_GRACE_MS && (r.lastAt ?? 0) <= r.wakeAt

const ABNORMAL: ReadonlySet<string> = new Set(['interrupted', 'lost', 'closed', 'failed'])

export function decideEnding(run: EndRun, f: EndingFacts): EndingDecision {
  if (!run.endedAt) return wakeOverdue(run, f.now) ? { kind: 'pick-up', why: 'its turn ended waiting for a wake-up that never came', report: reportKind(f.report) } : { kind: 'going', why: 'it is working' }
  if (run.paused || f.paused) return { kind: 'going', why: 'it is paused' }
  // A recorded wait holds it (Stage 5 S1), whatever its run says: never an ending.
  if (run.wait?.for && run.wait.mode === 'on') return { kind: 'going', why: 'it waits' }
  if (f.waitsForYou && !run.archived) return { kind: 'going', why: WAITS_FOR_YOUR_ANSWER }
  if (run.end?.kind === 'stopped' && !run.end.restored) return ending('stopped', [clip(run.end.reason || (run.end.by === 'orchestrator' ? 'The orchestrator stopped it (a change of plan).' : 'You stopped it.'), 200)], 'none', { by: run.end.by === 'orchestrator' || run.end.by === 'app' ? 'orchestrator' : 'owner' })
  // A research helper whose report was saved has delivered: nothing to check, confirm or commit.
  if (researchFinished(run as AgentRun)) return ending('done', [], 'final')
  // A helper a custom tab started (tabHelper.ts): its normal end is a round done, never a pick-up or a send-back; its tab
  // may wake it (going), or it is done. A real failure falls through to the checks below.
  if (isTabHelper(run) && !realFailureEnd(run)) return tabWaiting(run) ? { kind: 'going', why: 'it waits for its tab' } : tabStalled(run) ? { kind: 'going', why: 'its tab needs a look: nothing has run for its column for a while, and the orchestrator is checking' } : ending('done', [], 'none')
  if (run.finishedElsewhere) return ending('done', run.finishedElsewhere.by === 'commit' ? [] : [`finished another way: ${clip(run.finishedElsewhere.why, 160)}`], 'none')
  // It handed over: the next helper carries its task on (its end decides then).
  if (run.handedOver) return { kind: 'going', why: 'it handed over to a fresh helper' }
  if (run.sentBack) return { kind: 'going', why: 'you asked for changes' }
  // The merge line (MERGE-04): "done" is "merged". While the line holds its branch it isn't decided (decided again when the
  // line moves it: jobEndingsCore.ts sig); a branch the line sent back after its turn ended is picked up again by the
  // line itself (src/main/mergeLineWakeCore.ts), so it is going too, never sent back once more by this ladder.
  if (lineWaits(run.mergeLine)) return { kind: 'going', why: 'its branch is in the merge line' }
  if (sentBackAfterEnd(run)) return { kind: 'going', why: `the merge line sent its branch back: ${clip(run.mergeLine?.reason || 'it could not be merged', 160)}` }
  // Its own review loop, while it runs, is the task's own work.
  if (run.qq && !qqFinal(run.qq) && run.qq.stage !== 'passed') {
    if (run.qq.stage === 'reviewing' || run.qq.stage === 'rereview' || run.qq.stage === 'sent') return { kind: 'going', why: 'its review is running' }
    return { kind: 'going', why: 'it is fixing its review’s issues' }
  }
  // Stage 6 T10: a report that came as the one form (submit_report) is a final report, and its own criteria are read from
  // its fields (DELIVERY-024: nothing parsed from prose); a later message never replaces it.
  const form = formReportOf(run)
  const report = form ? 'final' : reportKind(f.report)
  const text = form ? form.text : String(f.report ?? '')
  const open = unfinishedPlan(run.plan)
  // The orchestrator's correction for this very end (thread_edit delivered, with its reason) stands: what it vouched
  // for is a note, never a send-back (design 7.1: the orchestrator can still correct an ending; it is never required).
  const confirmed = !!run.deliveryConfirmed && run.deliveryConfirmed.endedAt === run.endedAt
  // Settled already: today confirmed this very end delivered (Evani.App's own confirmation needs its final report and a
  // passing check), or you checked it, resolved it, or its changes are committed. Finished work, decided from what is
  // kept: never picked back up, never Failed for a report whose words are no longer kept (the 2026-10-29 readiness review:
  // 30 tasks of early October, confirmed delivered or resolved by you, read Failed after a "pick-up" nothing made, their
  // saved summaries emptied or cut short by the activity tidy).
  const look = f.look ?? (run.resolved ? 'resolved' : undefined)
  // Archived (by you, the orchestrator with its reason, or a tidy) with nothing else settling it: set aside. Nothing picks
  // an archived run back up or sends it back (the resume engine holds it for every reason), so it is never "picking back
  // up", "fixing" or Failed by a try that can't happen: without a clean finish it is Stopped with the archive's reason.
  const setAside = !!run.archived && !confirmed && !look
  const archiveNote = run.archived ? (run.archived.byUser ? 'You archived it.' : `Archived: ${clip(run.archived.reason || 'tidied away', 180)}`) : ''
  const stoppedAside = (notes: string[]): EndingDecision => {
    const d = ending('stopped', [archiveNote, ...notes], report, { by: run.archived?.byUser ? 'owner' : run.archived?.auto ? 'evani' : 'orchestrator' })
    return d.kind === 'ending' ? { kind: 'ending', ending: { ...d.ending, aside: true } } : d
  }
  const settled = confirmed || !!look
  const lookWords = look === 'committed' ? 'its changes are committed' : look === 'verified' ? 'you checked it (Verified)' : look === 'resolved' ? 'you marked it Resolved' : ''
  // No report, or plain words cut off mid-plan or by a crash: not an ending. Evani.App picks it back up (a real failure,
  // when today's tries gave up, is Failed with what was tried).
  const abnormal = ABNORMAL.has(run.endedHow ?? '') || run.end?.failure === 'crash' || run.end?.failure === 'error' || run.end?.failure === 'usage' || run.end?.failure === 'lost'
  const noReport = report === 'none' || (report === 'text' && (open.length > 0 || abnormal))
  if (setAside && noReport) return stoppedAside([])
  if (!settled && noReport) {
    if (hasGivenUp(run) && !['interrupted', 'lost', 'closed'].includes(run.endedHow ?? '') && run.end?.failure !== 'lost' && run.recovery?.state !== 'recovered')
      return ending('failed', [], report, { failed: { what: clip(run.end?.reason || 'it stopped and could not be picked back up', 200), tried: [`Evani.App picked it back up ${run.end?.tries ?? 0} time${run.end?.tries === 1 ? '' : 's'}`] } })
    // A usage wait is no pick-up that "did not work": it carries on by itself once its limit resets, days away for a
    // model's weekly limit (2026-11-20, Holy Hell's Fable helpers), so it never times out into Failed.
    const usageWait = run.end?.kind === 'failed' && run.end.failure === 'usage' && run.end.phase === 'waitingUsage'
    if (!usageWait && f.pickUpTimesOut !== false && f.pickUpSince !== undefined && f.now - f.pickUpSince > PICK_UP_MS) return ending('failed', [], report, { failed: { what: 'it ended without its final report and picking it back up did not work', tried: ['Evani.App picked it back up (asked it once to finish and report)', 'the orchestrator was told'] } })
    return { kind: 'pick-up', why: report === 'none' ? 'it ended without its final report' : 'it stopped part way, without its final report', report }
  }
  const notes: string[] = []
  // Settled with no report of its words left: what settled it is the note.
  if (report === 'none') notes.push(`its final report is no longer kept; ${confirmed ? (run.deliveryConfirmed!.by === 'orchestrator' ? 'the orchestrator confirmed it delivered' : 'Evani.App confirmed it delivered when it ended') : lookWords}`)
  // A stale plan: steps it left open that its report covers.
  for (const step of open) notes.push(`a step was left open that the report covers: ${clip(step, 120)}`)
  const vouched = confirmed && run.deliveryConfirmed!.by === 'orchestrator'
  const vouchWhy = vouched ? clip(run.deliveryConfirmed!.why, 140) : ''
  // Its own criteria, as its report ticks them.
  // A ✗ about the merge itself ("merged by the merge line — handed in, merge pending") is the line's work once it holds or
  // merged the branch, never a gap of the task's own (mergeLine.ts unmetBeyondLine, as the Threads row reads it).
  const ticks = unmetBeyondLine((form ? formTicks(form.form) : acceptanceTicks(text)).filter((x) => !x.met), run.mergeLine)
  const unmet: string[] = []
  for (const t of ticks.filter((x) => !x.met)) {
    const later = coveredLater(t, f.nextStepsSent) ?? (vouched ? `the orchestrator confirmed it (“${vouchWhy}”)` : null)
    if (later) notes.push(`not done here, ${later}: ${clip(t.text, 140)}`)
    else unmet.push(t.text)
  }
  // Its checks.
  const failing = run.check?.state === 'failing' && !vouched
  if (vouched && run.check?.state === 'failing') notes.push(`its checks still failed; the orchestrator confirmed it (“${vouchWhy}”)`)
  if (!failing && !confirmed) {
    if (!run.check || run.check.state === 'unchecked') notes.push(`not checked: ${clip(run.check?.note || 'no passing check was seen after its last change', 160)}`)
    else if (run.check.state === 'others') notes.push('its checks failed only in files it didn’t change')
    else if (run.check.state === 'none' && run.check.note) notes.push(`not checked: ${clip(run.check.note, 160)}`)
  }
  // Its review loop ended without passing, or passed with issues still open (today's "review incomplete": the
  // 2026-10-29 readiness review's 5 tasks decided Done with no note).
  if (run.qq && qqIsAcceptedAsIs(run.qq)) notes.push(qqAcceptedNote(run.qq.acceptedAsIs!))
  else if (run.qq && run.qq.stage !== 'passed') notes.push(run.qq.stage === 'capped' ? 'review: its rounds were used up; what was left went to Next steps' : `not reviewed yet: ${clip(run.qq.why || run.qq.stage, 140)}`)
  else if (run.qq?.stage === 'passed' && (run.qq.open?.length ?? 0) > 0) notes.push(`review: passed with ${run.qq.open.length} issue${run.qq.open.length === 1 ? '' : 's'} left open`)
  // Work you already checked, resolved or committed: a gap of its own is a note, never a send-back to a helper you
  // settled.
  if (run.archived && (failing || unmet.length)) return stoppedAside([...(failing ? ['its own checks still failed after its last change'] : []), ...unmet.map((u) => `not met: ${clip(u, 140)}`)])
  if (look && (failing || unmet.length)) {
    if (failing) notes.push(`its own checks still failed after its last change; ${lookWords}`)
    for (const u of unmet) notes.push(`not met: ${clip(u, 140)}; ${lookWords}`)
    return ending('done', notes, report)
  }
  // A real gap of its own: one send-back by Evani.App, then the orchestrator once, then Failed.
  if (failing || unmet.length) {
    const what = failing ? 'its own checks still fail after its last change' : `its own criterion is unmet: ${clip(unmet[0], 140)}${unmet.length > 1 ? ` (and ${unmet.length - 1} more)` : ''}`
    const tries = run.endingTries ?? {}
    if (tries.sentBack === undefined) return { kind: 'send-back', why: what, text: failing ? SEND_BACK_FAILING : sendBackUnmet(unmet), report }
    if (tries.orchestrator === undefined) return { kind: 'orchestrator', why: what, text: `Evani.App: “${clip(run.task || 'a task', 120)}” was sent back once and ${what}. Help it once (a message to it, a plan change, or job_resume on another model); if nothing can fix it, it ends Failed.`, report }
    if (tries.orchestrator === run.endedAt && f.now - (tries.orchestratorAt ?? f.now) < ORCHESTRATOR_WAIT_MS) return { kind: 'going', why: 'the orchestrator is helping it' }
    return ending('failed', notes, report, { failed: { what, tried: ['Evani.App sent it back once to fix it', 'the orchestrator was asked once'] } })
  }
  return ending('done', notes, report)
}

// ---- What every screen reads ----

// The decision that holds for every screen: switched on, made for its latest end, and the run not archived.
export function heldEnding(r: Pick<AgentRun, 'endedAt' | 'archived'> & { ending?: RunEnding } | undefined | null): RunEnding | undefined {
  const e = r?.ending
  if (!e || e.mode !== 'on') return undefined
  // A turn that ended waiting for a wake-up that never came has no endedAt yet: its pick-up call holds until it moves.
  if (e.call === 'picking-back-up' && !r!.endedAt && e.endedAt === 0) return e
  if (!r!.endedAt || e.endedAt !== r!.endedAt) return undefined
  return e
}
// The ended task's own call, if it has ended (Done, Done with notes, Failed, Stopped).
export const heldEnded = (r: Parameters<typeof heldEnding>[0]): RunEnding | undefined => {
  const e = heldEnding(r)
  return e && isEndingCall(e.call) ? e : undefined
}
// Any decision (shadow or on) for its latest end: what S5 records, whether or not it is shown.
export const recordedEnding = (r: Pick<AgentRun, 'endedAt'> & { ending?: RunEnding } | undefined | null): RunEnding | undefined =>
  r?.ending && (r.ending.endedAt === (r.endedAt ?? 0)) ? r.ending : undefined

// The run's ending as the job record keeps it (jobCore's Ending), for an ended call.
export function jobEndingOf(e: RunEnding): Ending | undefined {
  if (!isEndingCall(e.call)) return undefined
  return { kind: e.call, at: e.endedAt || e.at, by: e.by, notes: [...e.notes], ...(e.failed ? { failed: { what: e.failed.what, tried: [...e.failed.tried] } } : {}) }
}

// The Working detail the job record shows for a call that isn't an ending.
export const workingDetail = (c: EndingCall): string | undefined =>
  c === 'picking-back-up' ? 'picking back up' : c === 'fixing' ? 'fixing' : c === 'orchestrator-helping' ? 'orchestrator helping' : undefined

// ---- The shadow comparison: today's label beside the decision ----

// Today's labels (promptGroups.ts childProgress) that an ended run with this decision may show without it being a
// difference that matters. A difference is "expected" when the specification says today's answer is wrong (a finished
// helper under needs help, partly delivered, being checked, unfinished, delivery unconfirmed …), "unexpected" otherwise.
const TODAY_FINISHED = new Set(['delivered'])
// The label the endings comparison gives an ended helper today's code is picking back up (it shows as plain working).
export const TODAY_PICKING_UP = 'picking back up'
const TODAY_GOING = new Set(['working', 'paused', 'waiting on you', 'waiting for other work', 'orchestrator checking', 'being checked', 'review incomplete', 'needs changes', 'asked for help'])
export type EndingDifference = 'same' | 'expected' | 'unexpected'
export const WAITS_FOR_YOUR_ANSWER = 'it waits for your answer'

export function compareEnding(todayLabel: string, d: EndingDecision | RunEnding): EndingDifference {
  const call: EndingCall | 'going' = 'call' in d ? d.call : d.kind === 'ending' ? d.ending.call : d.kind === 'send-back' ? 'fixing' : d.kind === 'orchestrator' ? 'orchestrator-helping' : d.kind === 'pick-up' ? 'picking-back-up' : 'going'
  // Today's end-of-turn check picking an ended helper back up (TODAY_PICKING_UP, shown as plain working): finished work is
  // decided from its report at once (DELIVERY-020, DELIVERY-021; the 2026-10-31 readiness review's p-app J412 and J418).
  if (todayLabel === TODAY_PICKING_UP) return call === 'picking-back-up' || call === 'going' ? 'same' : 'expected'
  // A review left incomplete is a note on finished work (QQ-022, QQ-106; the record's own comparison says so too).
  if (call === 'done-with-notes' && todayLabel === 'review incomplete') return 'expected'
  if (call === 'done' || call === 'done-with-notes') return TODAY_FINISHED.has(todayLabel) ? 'same' : TODAY_GOING.has(todayLabel) && !['being checked', 'orchestrator checking'].includes(todayLabel) ? 'unexpected' : 'expected'
  if (call === 'stopped') return todayLabel === 'cancelled' ? 'same' : 'expected'
  if (call === 'failed') return todayLabel === 'failed or interrupted' || todayLabel === 'blocked' ? 'same' : TODAY_FINISHED.has(todayLabel) ? 'unexpected' : 'expected'
  // Its own question card opened after its report: it waits for your answer (THREADS-003: Waiting for you while a card of
  // the owner's is open for it), where today's row still reads its end (the 2026-11-10 readiness review: 5555afa6 J287,
  // 8 Nov 23:53, "delivered" for the 90 s until the card was answered). Any other "still going" beside a finished label is
  // a real difference.
  if (call === 'going') return TODAY_FINISHED.has(todayLabel) ? ('kind' in d && d.kind === 'going' && d.why === WAITS_FOR_YOUR_ANSWER ? 'expected' : 'unexpected') : 'same'
  // A real gap of its own (an unmet criterion of its own, a failing check) is sent back once by Evani.App, then the
  // orchestrator is asked once (DELIVERY-023); today's code delivers it (STATUS.md: "Evani.App sends back only missing
  // reports and failing checks"). The specification replaces today's "delivered" here.
  if ((call === 'fixing' || call === 'orchestrator-helping') && TODAY_FINISHED.has(todayLabel)) return 'expected'
  // Picking back up, fixing, orchestrator helping: today's "failed or interrupted", "unfinished", "delivery unconfirmed",
  // "partly delivered" … are what the specification replaces; "delivered" for a run with no report is a real difference.
  return TODAY_FINISHED.has(todayLabel) ? 'unexpected' : TODAY_GOING.has(todayLabel) ? 'same' : 'expected'
}
