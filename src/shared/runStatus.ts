// "Is this running or is this stuck?" (owner's request, 2026-10-25): one plain status word on every
// Threads row and group row, from real evidence only, and the one-sentence answer of its Check now.
//
// Evidence: whether the row counts the job as working, when it last took a step (AgentRun.lastAt, set at
// each tool call; the main process also sees steps finish), what that step is (AgentRun.now), whether
// the process behind it is up, the stall watch's own help request, a pause, a question of yours, or
// other work it waits for. Nothing here is new detection: the thresholds are the stall watch's own
// (src/shared/threadHelp.ts STALL_MS, stallAfter; src/main/threadStallCore.ts):
//   Running   it moved less than QUIET_MS ago, or a known long step (tests, a build) is still inside its
//             long-step allowance (stallAfter(true): 30 min);
//   Quiet     alive, nothing for QUIET_MS (half the stall time) up to the stall time;
//   Stuck     nothing for STALL_MS (when the stall watch asks for help), its stall help is up, or the
//             process behind it is gone while the row still says working;
//             but first (owner's rule, 2026-10-25) the stall watch takes a zero-token look at the
//             stall time (src/main/sessionLifeCore.ts, AgentRun.life): its AI still streaming its
//             thinking or words, a step still open, a background command it waits for still working
//             keep it Quiet with no alarm until the next look 10 minutes on; only a look that finds
//             nothing alive (or what is wrong: a frozen command, a reply that stopped) says Stuck.
//             A moment's grace (LOOK_GRACE_MS) lets that look land before Stuck shows;
//   Checked · healthy  (owner's request, 2026-10-26) a quiet or stuck-looking job a check found healthy
//             (the orchestrator's thread_edit healthy, or Check now's own look finding it alive:
//             AgentRun.healthy). It holds for one full quiet window after the check (the check is never
//             older than its last move: any new step makes it stale), then Stuck can come back;
//   Waiting for you / Waiting for other work / Paused / Finished / Stopped / Archived.
// Every state has a word as well as a colour. Plain logic (tests/runStatus.test.mjs).

import { STALL_MS, stallAfter } from './threadHelp'
import { PARENT_QQ_NOTHING_CHANGED } from './promptStages'
import type { WaitFor } from './jobCore'
import { waitChip } from './jobWaits'
import { computerSlotWords } from './workingTruth'
import { jobStopTip, jobStopWords, type JobStopBy } from './jobStop'
import { mergeLineChip } from './mergeLine'

export const QUIET_MS = STALL_MS / 2
export const STUCK_MS = STALL_MS
export const LONG_STEP_MS = stallAfter(true)
export const GONE_GRACE_MS = 60_000
// The stall watch's look lands at the stall time; the row waits this long for it before saying Stuck.
export const LOOK_GRACE_MS = 60_000

export const RUN_STATUS_KINDS = ['running', 'quiet', 'stuck', 'you', 'others', 'paused', 'stopped', 'finished'] as const // every chip a row can show (the legend lists each: threadLegend.ts)
export type RunStatusKind = (typeof RUN_STATUS_KINDS)[number]

export interface RunStatus {
  kind: RunStatusKind
  word: string // the one word: Running, Quiet, Stuck, Waiting, Paused, Stopped, Finished, Archived
  text: string // the chip: "Running · active 20 s ago"
  tip: string // its tooltip: the whole story in a sentence
  quietMs?: number // how long since it last moved (working rows)
  long?: string // a known long step it is on ("running tests")
  checked?: boolean // "Checked · healthy": a check found it healthy and that still holds
}

// A check that found a quiet job healthy (AgentRun.healthy): when, why in plain words, and who checked.
export interface HealthyMark {
  at: number
  why: string
  by: 'orchestrator' | 'check'
}
export const HEALTHY_WHY_MAX = 200

export interface RunEvidence {
  now: number
  startedAt: number
  lastAt?: number // its last step (tool call)
  endedAt?: number
  step?: string // what that step is (AgentRun.now)
  working: boolean // the row counts it as working now (an ended job handing over still does)
  paused?: boolean
  waitingOnYou?: boolean // an open question, permission or card of its own
  waitingOnOthers?: boolean // it only waits for other running work (dependencyWait.ts)
  waitingOnComputer?: boolean // its heavy step waits its turn in the computer queue (src/shared/computerQueue.ts)
  computerPlace?: number // its place in that line (1: next), when known
  computerRunSince?: number // its own heavy job runs in the computer queue, started then (the queue's own record)
  archived?: boolean
  closing?: boolean // being closed: told to wrap up, archived by itself once it stops (src/main/closingArchiveCore.ts)
  // How it ended, when it has: 'clean' (its own final report), or stopped / failed part-way.
  ended?: 'clean' | 'stopped' | 'failed'
  alive?: boolean // the process behind it is up (false: known gone; undefined: not known here)
  stepOpen?: boolean // a step is still running (the main process sees steps finish)
  stalled?: boolean // the stall watch raised its help request (AgentRun.help why 'stalled')
  life?: { at: number; busy: boolean; what: string; waitsFor?: string } // the last zero-token look (AgentRun.life); waitsFor: its own background run
  healthy?: HealthyMark // a check found it healthy (AgentRun.healthy)
  // Stage 5 S1 (jobs.waits on): its recorded wait (src/shared/jobWaits.ts heldWait): the chip reads "Waiting for <what>"
  // whether its helper is still in its call or its session ended while it waited; never Stuck, Quiet or "Stopped
  // before finishing".
  wait?: WaitFor
  // Its branch is in the merge line, being merged, or was sent back (AgentRun.mergeLine; src/shared/mergeLine.ts): the
  // chip says so instead of Finished ("In the merge line (2nd)", "Merging", "Sent back: <reason>"). Left out once merged.
  mergeLine?: { state: 'waiting'; place?: number } | { state: 'merging' } | { state: 'sent-back'; reason: string }
}

// "40 s", "6 min", "1 h 5 min".
export function agoText(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000))
  if (s < 60) return `${s} s`
  const m = Math.floor(s / 60)
  if (m < 60) return `${m} min`
  const h = Math.floor(m / 60)
  return m % 60 ? `${h} h ${m % 60} min` : `${h} h`
}

// A step known to take long, from its own words: what it is doing, in plain words, or null.
const LONG_STEPS: [RegExp, string][] = [
  [/\b(?:type ?check|tsc\b|typecheck)/i, 'checking types'],
  [/\b(?:tests?|test suite|vitest|jest|pytest|playwright|viewport matrix|cargo test)\b/i, 'running tests'],
  [/\b(?:build|compil(?:e|ing)|bundl(?:e|ing)|package\.mjs|cargo build|webpack|vite build)\b/i, 'building'],
  [/\b(?:install(?:ing)?|npm ci|cargo fetch)\b/i, 'installing'],
  [/\b(?:render(?:ing)?|export(?:ing)? (?:the )?video|encod(?:e|ing))\b/i, 'rendering'],
  [/^Handed to\b/i, 'waiting on a helper agent']
]
export function longStep(step: string | undefined): string | null {
  const s = (step ?? '').trim()
  if (!s || /^(?:Reading|Editing|Writing|Searching|Finding|Looking up)\b/.test(s)) return null
  for (const [re, words] of LONG_STEPS) if (re.test(s)) return words
  return null
}

const lower = (s: string) => (s ? s[0].toLowerCase() + s.slice(1) : s)
const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1).trimEnd()}…` : s)

// How a job ended, for its evidence: its own final report ('clean'), or stopped / failed part-way.
export const endKind = (run: { endedAt?: number; end?: { kind: string }; endedHow?: string }): RunEvidence['ended'] =>
  !run.endedAt ? undefined : run.end?.kind === 'stopped' ? 'stopped' : run.end || run.endedHow ? 'failed' : 'clean'

// The zero-token look of this quiet stretch: taken since its last move, and not older than the next
// look is due. It decides between Quiet and Stuck.
export function freshLook(e: RunEvidence): RunEvidence['life'] {
  const moved = Math.max(e.lastAt ?? 0, e.startedAt, e.endedAt ?? 0)
  return e.life && e.life.at >= moved && e.now - e.life.at <= STUCK_MS + LOOK_GRACE_MS ? e.life : undefined
}

// The healthy mark that still counts: given at or after its last move (a step since makes it stale,
// as if it was never set). Whether its window is over is runStatus's business (it depends on the step).
export function healthyMark(e: Pick<RunEvidence, 'healthy' | 'lastAt' | 'startedAt' | 'endedAt'>): HealthyMark | undefined {
  const moved = Math.max(e.lastAt ?? 0, e.startedAt, e.endedAt ?? 0)
  return e.healthy && e.healthy.at >= moved ? e.healthy : undefined
}

// One job's status from its evidence.
export const CLOSING_STATUS: RunStatus = {
  kind: 'paused',
  word: 'Closing',
  text: 'Closing…',
  tip: 'Closing: its helper was told to save what it has and stop. The thread archives by itself once it has (within 30 seconds; then Evani.App stops it). Nothing is deleted.'
}

export function runStatus(e: RunEvidence): RunStatus {
  if (e.archived) return { kind: 'finished', word: 'Archived', text: 'Archived', tip: 'Archived: taken out of the list. Nothing runs for it.' }
  if (e.closing) return CLOSING_STATUS
  if (e.paused) return { kind: 'paused', word: 'Paused', text: 'Paused', tip: 'Paused: it carries on when you press Resume.' }
  if (e.wait) {
    const c = waitChip(e.wait, e.now)
    return { kind: c.you ? 'you' : 'others', word: 'Waiting', text: c.text, tip: c.tip }
  }
  if (e.waitingOnYou) return { kind: 'you', word: 'Waiting', text: 'Waiting for you', tip: 'Waiting for you: it asked a question or needs your OK.' }
  // The merge line (MERGE-04): a finished thread whose branch waits its turn or is being merged says so; one that was
  // sent back says why until its helper works again (then the normal chip shows).
  if (e.mergeLine && (e.mergeLine.state !== 'sent-back' || !e.working)) {
    const chip = mergeLineChip(e.mergeLine)
    if (chip) return chip
  }
  if (!e.working) {
    if (e.ended === 'stopped' || e.ended === 'failed')
      return { kind: 'stopped', word: 'Stopped', text: 'Stopped before finishing', tip: 'It stopped before it finished. Nothing runs for it now.' }
    return { kind: 'finished', word: 'Finished', text: 'Finished', tip: 'Finished: nothing runs for it now.' }
  }
  if (e.waitingOnOthers) return { kind: 'others', word: 'Waiting', text: 'Waiting for other work', tip: 'Waiting for other work to finish first. It carries on by itself.' }
  // Never Quiet or Stuck while its heavy step waits for a slot: it starts by itself when one frees up.
  if (e.waitingOnComputer) return { kind: 'others', word: 'Waiting', text: computerSlotWords(e.computerPlace), tip: 'Its heavy step (tests, a build or a dev server) waits its turn in the computer queue. It starts by itself when a place frees up.' }
  // Its own heavy job (tests, a build, a type check) runs in the computer queue: while its quiet time is only that job's
  // run, it is Running (with how long), never Quiet or Stuck (a run far past its time is stopped at the source).
  if (e.computerRunSince !== undefined && Math.max(0, e.now - Math.max(e.lastAt ?? 0, e.startedAt, e.endedAt ?? 0)) >= QUIET_MS)
    return { kind: 'running', word: 'Running', text: `Running · its test, build or check runs in the computer queue, ${agoText(Math.max(0, e.now - e.computerRunSince))}`, tip: 'Running: its heavy step (tests, a build or a check) holds a place in the computer queue and is working on it. It carries on by itself when that finishes.' }
  // Its helper only waits for its own background run that still works (the stall watch's look): Waiting for it, never
  // Quiet or Stuck while that holds (a run far past its time is stopped at the source: sessionLifeCore.ts overdue).
  const bg = freshLook(e)
  if (bg?.busy && bg.waitsFor) return { kind: 'others', word: 'Waiting', text: `Waiting for ${bg.waitsFor}`, tip: `Waiting for ${bg.waitsFor}: Evani.App's own look ${agoText(Math.max(0, e.now - bg.at))} ago found ${bg.what}. It carries on by itself when that finishes.` }
  const moved = Math.max(e.lastAt ?? 0, e.startedAt, e.endedAt ?? 0)
  const quietMs = Math.max(0, e.now - moved)
  // A moment's grace: the app's own view of its processes can lag a step behind at start-up.
  if (e.alive === false && quietMs >= GONE_GRACE_MS)
    return { kind: 'stuck', word: 'Stuck', text: `Stuck · its worker isn't running`, tip: `Stuck: the row says working, but the process behind it is gone (last activity ${agoText(quietMs)} ago).`, quietMs }
  const long = e.stepOpen === false ? null : longStep(e.step)
  const look = freshLook(e)
  // A known long step still inside its allowance counts as running (the stall watch waits longer too).
  // (The 10-minute one waits a moment for the stall watch's look to land.)
  const allowance = long || e.stepOpen ? LONG_STEP_MS : STUCK_MS + LOOK_GRACE_MS
  // A check found it healthy: no Stuck for a full window after that check, unless a later look of
  // Evani.App's own found nothing alive.
  const mark = healthyMark(e)
  if (mark && quietMs >= QUIET_MS && e.now - mark.at < allowance && !(look && !look.busy && look.at > mark.at)) {
    const when = agoText(Math.max(0, e.now - mark.at))
    const who = mark.by === 'orchestrator' ? `the orchestrator checked it ${when} ago and found it healthy` : `Check now found it alive ${when} ago`
    return { kind: 'quiet', word: 'Quiet', text: 'Checked · healthy', tip: `Checked · healthy: no new step for ${agoText(quietMs)}, but ${who} (${clip(mark.why.replace(/\s+/g, ' ').trim(), 160)}). It counts as stuck again if nothing moves for ${agoText(allowance)} after that check.`, quietMs, checked: true, ...(long ? { long } : {}) }
  }
  if (look && quietMs >= QUIET_MS) {
    const when = agoText(Math.max(0, e.now - look.at))
    if (look.busy && !e.stalled)
      return { kind: 'quiet', word: 'Quiet', text: `Quiet · still working, checked ${when} ago`, tip: `Quiet: no new step for ${agoText(quietMs)}, but Evani.App's own look ${when} ago found ${look.what}. Nothing is wrong; it looks again every ${agoText(STUCK_MS)}.`, quietMs, ...(long ? { long } : {}) }
    if (!look.busy)
      return { kind: 'stuck', word: 'Stuck', text: `Stuck · ${clip(look.what.replace(/^its /, ''), 60)}`, tip: `Stuck: no new step for ${agoText(quietMs)}, and Evani.App's own look ${when} ago found ${look.what}. Check now can nudge or restart it.`, quietMs }
  }
  if ((e.stalled && quietMs >= STUCK_MS) || quietMs >= allowance)
    return { kind: 'stuck', word: 'Stuck', text: `Stuck · no activity for ${agoText(quietMs)}`, tip: `Stuck: nothing for ${agoText(quietMs)}${e.step ? ` (last step: ${clip(e.step, 80)})` : ''}. Check now can nudge or restart it.`, quietMs, ...(long ? { long } : {}) }
  if (long && quietMs >= QUIET_MS)
    return { kind: 'running', word: 'Running', text: `Running · ${long}, ${agoText(quietMs)}`, tip: `Running: ${long} for ${agoText(quietMs)} so far (${clip(e.step ?? '', 80)}). Long steps like this are expected to be quiet.`, quietMs, long }
  if (quietMs >= QUIET_MS)
    return { kind: 'quiet', word: 'Quiet', text: `Quiet · nothing for ${agoText(quietMs)}`, tip: `Quiet: alive but nothing for ${agoText(quietMs)}${e.step ? ` (last step: ${clip(e.step, 80)})` : ''}. It counts as stuck after ${agoText(STUCK_MS)}.`, quietMs }
  if (!e.lastAt && !e.endedAt) return { kind: 'running', word: 'Running', text: 'Running · starting', tip: 'Running: it has just started.', quietMs }
  return { kind: 'running', word: 'Running', text: `Running · active ${agoText(quietMs)} ago`, tip: `Running: its last step was ${agoText(quietMs)} ago${e.step ? ` (${clip(e.step, 80)})` : ''}.`, quietMs }
}

// A group's status from its jobs: the one that needs you most decides it. The order: stuck, waiting
// for you, running, quiet, waiting for other work, paused, stopped, finished. `checking`: the group
// itself is still under Working with no job of its own active (its delivery is being checked).
const ORDER: RunStatusKind[] = ['stuck', 'you', 'running', 'quiet', 'others', 'paused', 'stopped', 'finished']
// `qq`: the request's shared QQ review (PromptStageView['qq']; `qqNothing`: skipped because nothing
// changed). With QQ on and not passed, a row whose jobs have all finished says where its QQ check
// stands (qqHold), never "Finished".
// `stoppedBy`: the job was stopped and nothing of it runs (src/shared/jobStop.ts): "Stopped by you" / "by the orchestrator".
export interface GroupStatusOptions { checking?: boolean; qq?: string; qqNothing?: boolean; stoppedBy?: JobStopBy }
export function groupRunStatus(jobs: readonly RunStatus[], o: GroupStatusOptions = {}): RunStatus {
  // A stopped job with nothing of it running or waiting: who stopped it, never its review's state.
  if (o.stoppedBy && jobs.every((j) => j.kind === 'stopped' || j.kind === 'finished')) return stoppedStatus(o.stoppedBy)
  const hold = qqHold(o.qq, o.qqNothing)
  if (!jobs.length) return hold ?? (o.checking ? CHECKING : { kind: 'finished', word: 'Finished', text: 'Finished', tip: 'Finished: nothing runs for it now.' })
  const lead = [...jobs].sort((a, b) => ORDER.indexOf(a.kind) - ORDER.indexOf(b.kind) || (b.quietMs ?? 0) - (a.quietMs ?? 0))[0]
  const n = jobs.filter((j) => j.kind === lead.kind).length
  const active = jobs.filter((j) => ['running', 'quiet', 'stuck'].includes(j.kind)).length
  if (hold && lead.kind === 'finished') return hold
  if (o.checking && !active && ['stopped', 'finished'].includes(lead.kind)) return CHECKING
  if (jobs.length === 1) return lead
  const of = `${n} of ${jobs.length} jobs`
  const tip = `${lead.tip} (${of}${lead.kind === 'finished' ? '' : `; ${countsText(jobs)}`})`
  if (lead.kind === 'stuck') return { ...lead, text: n > 1 ? `Stuck · ${of}` : lead.text, tip }
  if (lead.kind === 'running') return { ...lead, text: n > 1 ? `Running · ${n} jobs` : lead.text, tip }
  if (lead.kind === 'finished' && jobs.every((j) => j.kind === 'finished')) return { ...lead, word: 'Finished', text: 'Finished', tip: `Finished: all ${jobs.length} jobs are done.` }
  return { ...lead, tip }
}
const CHECKING: RunStatus = { kind: 'others', word: 'Waiting', text: 'Waiting · delivery being checked', tip: 'Its jobs have ended; the orchestrator is checking the delivery before it counts as done.' }

// A request with QQ on whose one shared review (over every job started for it) hasn't passed: its row
// isn't finished (owner's report 2026-10-26: "if it doesn't get a QQ loop at the end, then that means
// it's not doing what I've asked"). Undefined: QQ off, passed, or unknown, so the jobs decide as before.
// A group row's QQ options from its request's stage view (absent: no stages, QQ decides nothing).
export const rowQQ = (stages: { qq: string; blockers: readonly string[]; stopped?: { by: JobStopBy } } | undefined): Pick<GroupStatusOptions, 'qq' | 'qqNothing' | 'stoppedBy'> =>
  stages ? { qq: stages.qq, qqNothing: stages.blockers.includes(PARENT_QQ_NOTHING_CHANGED), ...(stages.stopped ? { stoppedBy: stages.stopped.by } : {}) } : {}
export const stoppedStatus = (by: JobStopBy): RunStatus => ({ kind: 'stopped', word: 'Stopped', text: jobStopWords(by), tip: jobStopTip(by) })
export function qqHold(qq: string | undefined, nothingChanged = false): RunStatus | undefined {
  const all = 'the QQ check you turned on (one check over everything this job started)'
  switch (qq) {
    case 'reviewing': return { kind: 'running', word: 'Running', text: 'Running · QQ check', tip: `Running: ${all} is under way.` }
    case 'pending': return { kind: 'others', word: 'Waiting', text: 'Waiting · QQ check pending', tip: `Its jobs have ended; ${all} hasn't run yet. It isn't finished until it has.` }
    case 'stale': return { kind: 'others', word: 'Waiting', text: 'Waiting · QQ check out of date', tip: `Its work changed after ${all} ran; it runs again before it counts as finished.` }
    case 'issues': return { kind: 'others', word: 'Waiting', text: 'Waiting · QQ issues open', tip: `${all[0].toUpperCase()}${all.slice(1)} found issues that are still open.` }
    case 'paused': return { kind: 'paused', word: 'Paused', text: 'Paused · QQ check', tip: `Paused: ${all} is paused.` }
    case 'skipped': return { kind: 'stopped', word: 'Blocked', text: nothingChanged ? 'Blocked · QQ skipped, nothing changed' : 'Blocked · QQ check skipped', tip: nothingChanged ? `None of its jobs changed a file, so ${all} had nothing to read and was skipped. It is not counted as finished.` : `${all[0].toUpperCase()}${all.slice(1)} was skipped, so it is not counted as finished.` }
    case 'capped': return { kind: 'stopped', word: 'Blocked', text: 'Blocked · QQ rounds used up', tip: `${all[0].toUpperCase()}${all.slice(1)} used all its rounds without passing.` }
    case 'stopped': case 'ended': return { kind: 'stopped', word: 'Blocked', text: `Blocked · QQ check ${qq}`, tip: `${all[0].toUpperCase()}${all.slice(1)} ${qq} without passing.` }
    default: return undefined
  }
}

const KIND_WORDS: Record<RunStatusKind, string> = { running: 'running', quiet: 'quiet', stuck: 'stuck', you: 'waiting for you', others: 'waiting for other work', paused: 'paused', stopped: 'stopped', finished: 'finished' }
function countsText(jobs: readonly RunStatus[]): string {
  const counts = new Map<RunStatusKind, number>()
  for (const j of jobs) counts.set(j.kind, (counts.get(j.kind) ?? 0) + 1)
  return ORDER.filter((k) => counts.has(k)).map((k) => `${counts.get(k)} ${KIND_WORDS[k]}`).join(', ')
}

// The line under an archived job's title: why it was archived, never the help or end text it had
// before (a stale "I can't be picked back up…" on a job archived hours ago: owner's report 2026-10-25).
export const archivedLine = (a: { reason: string }): string => `Archived: ${a.reason.replace(/\s+/g, ' ').trim() || 'taken out of the list'}`

// A finished row whose bar reads "Task Completed" (rowTimeline.ts): a status line that only says it is
// done ("Done (no changes)", "Done", "Finished") repeats the pill, so it goes; a line with a detail of
// its own ("1 file uncommitted", "Committed abc123 · …", "Verified · 2 files uncommitted") stays.
export const rowStatusLine = (text: string, completed: boolean): string =>
  completed && /^(?:done\b(?:\s*\(no changes\))?\.?|finished\.?)$/i.test(text.trim()) ? '' : text

// ---- Check now ----

// What the main process found in its quick read-only look (threads:checkNow): its evidence, plus the
// job's title for a group's answer.
export interface CheckFinding extends RunEvidence {
  id?: string
  title: string
}
export interface CheckAnswer {
  status: RunStatus
  text: string // one plain sentence
  offer: boolean // Nudge it / Restart it are offered (it looks stuck)
}

// Why a Check now (or its Nudge / Restart) couldn't run, in plain words for the row's answer: on the phone it goes over
// the connection to the PC, so "not connected", "the PC didn't answer" and "update Evani.App on the PC" are told apart;
// any other short, plain reason is passed on; only an unknown failure says "try again in a moment".
export function checkFailText(e: unknown, what: 'check' | 'nudge' | 'restart' = 'check'): string {
  const raw = (e instanceof Error ? e.message : typeof e === 'string' ? e : '').replace(/^Error invoking remote method '[^']*': (?:\w*Error: )?/, '').replace(/\s+/g, ' ').trim()
  const lead = what === 'check' ? "The check couldn't run" : `It couldn't be ${what === 'restart' ? 'restarted' : 'nudged'}`
  if (/^Not connected to Evani\.App/i.test(raw)) return `${lead}: this phone isn't connected to the PC right now. It reconnects by itself; try again once it's back.`
  if (/didn.t answer in time/i.test(raw)) return `${lead}: the PC didn't answer in time (it may be busy or asleep). Try again in a moment.`
  if (/can only view/i.test(raw)) return `${lead}: this phone can only look. Pair it again with full access on the PC to do that from here.`
  if (/no such project/i.test(raw)) return `${lead}: that project isn't on this phone's list any more.`
  if (/^Too many requests/i.test(raw)) return `${lead}: too many requests at once. Try again in a minute.`
  if (/^Not available on the phone/i.test(raw)) return `${lead}: the phone screens are older than Evani.App on the PC. Update the phone screens on the PC, then try again.`
  if (/^Update Evani\.App on the PC/i.test(raw)) return `${lead}: ${lower(raw)}`
  // Another plain reason (one or two short sentences, no paths or traces) is the answer itself.
  if (raw && raw.length <= 200 && !/[\\/]{2}|[A-Za-z]:\\|\bat \w+ \(|\n|^Not allowed\.?$|Something went wrong/i.test(raw)) return `${lead}: ${lower(raw.replace(/\.?$/, '.'))}`
  return `${lead} just now. Try again in a moment.`
}

// One job: "Still working: running the test suite, last output 40 s ago."
export function checkSentence(f: CheckFinding): CheckAnswer {
  const s = runStatus(f)
  const quiet = s.quietMs ?? 0
  const step = f.step ? lower(clip(f.step.replace(/\s+/g, ' ').trim(), 90)) : ''
  // The look behind a Quiet or Stuck it decided (runStatus above), in its own words.
  const look = freshLook(f)
  const text = ((): string => {
    if (f.wait && (s.kind === 'you' || s.kind === 'others')) return s.tip // Stage 5 S1: what it waits for, and that it carries on by itself
    if (look?.busy && s.kind === 'quiet') return `Still working: ${look.what}. No new step for ${agoText(quiet)}; Evani.App looks again every ${agoText(STUCK_MS)}.`
    if (s.checked) return `Checked · healthy: ${lower(s.tip.replace(/^Checked · healthy: /, ''))}`
    if (look && !look.busy && s.kind === 'stuck' && f.alive !== false) return `Looks stuck: ${look.what} (no new step for ${agoText(quiet)}).`
    switch (s.kind) {
      case 'running':
        if (s.long) return `Still working: ${s.long}${step ? ` (${step})` : ''}, started ${agoText(quiet)} ago.`
        return `Still working${step ? `: ${step}` : ''}, last activity ${agoText(quiet)} ago.`
      case 'quiet':
        return `Probably fine: alive but quiet for ${agoText(quiet)}${step ? ` (last step: ${step})` : ''}. It counts as stuck after ${agoText(STUCK_MS)}.`
      case 'stuck':
        return f.alive === false
          ? `Looks stuck: its worker isn't running any more, but the job never finished (last activity ${agoText(quiet)} ago).`
          : `Looks stuck: no activity for ${agoText(quiet)}${step ? ` (last step: ${step})` : ''}.`
      case 'you':
        return 'Waiting for you: it asked a question or needs your OK. Answer it and it carries on.'
      case 'others':
        return 'Waiting for other work to finish first. It carries on by itself.'
      case 'paused':
        return 'Paused: it carries on when you press Resume.'
      case 'stopped':
        return 'It stopped before finishing. Nothing runs for it now.'
      default:
        return f.archived ? 'Archived: nothing runs for it.' : 'Finished: nothing runs for it now.'
    }
  })()
  return { status: s, text, offer: s.kind === 'stuck' }
}

// A group: its jobs summed up in one sentence; Nudge / Restart are offered for the one that looks stuck.
// `tallied`: the row already counts its tasks ("4 of 5 tasks delivered · 1 working", promptGroups.ts promptProgress), so
// the answer doesn't count them again (owner, 2026-11-03: the banner and that line said the same thing).
export function groupCheckSentence(findings: readonly CheckFinding[], o: GroupStatusOptions & { tallied?: boolean } = {}):CheckAnswer & { stuckId?: string } {
  const answers = findings.map((f) => ({ f, a: checkSentence(f) }))
  if (answers.length === 1) return { ...answers[0].a, ...(answers[0].a.offer && answers[0].f.id ? { stuckId: answers[0].f.id } : {}) }
  const status = groupRunStatus(answers.map((x) => x.a.status), o)
  const stuck = answers.filter((x) => x.a.status.kind === 'stuck')
  if (stuck.length)
    return { status, text: `${stuck.length === 1 ? `1 of ${answers.length} jobs looks stuck: “${clip(stuck[0].f.title, 60)}”. ${stuck[0].a.text}` : `${stuck.length} of ${answers.length} jobs look stuck.`}${o.tallied ? '' : ` Others: ${countsText(answers.filter((x) => x.a.status.kind !== 'stuck').map((x) => x.a.status)) || 'none'}.`}`, offer: true, ...(stuck[0].f.id ? { stuckId: stuck[0].f.id } : {}) }
  if (status === CHECKING || (o.checking && !answers.some((x) => ['running', 'quiet'].includes(x.a.status.kind))))
    return { status, text: `All ${answers.length} jobs have ended; the orchestrator is checking the delivery before it counts as done.`, offer: false }
  const lead = answers.find((x) => x.a.status.kind === status.kind)!
  if (answers.every((x) => x.a.status.kind === 'finished')) return { status, text: o.tallied ? 'Nothing runs for it now.' : `All ${answers.length} jobs have finished; nothing runs now.`, offer: false }
  if (o.tallied) return { status, text: `“${clip(lead.f.title, 60)}”: ${lower(lead.a.text)}`, offer: false }
  return { status, text: `${countsText(answers.map((x) => x.a.status))[0].toUpperCase()}${countsText(answers.map((x) => x.a.status)).slice(1)}. “${clip(lead.f.title, 60)}”: ${lower(lead.a.text)}`, offer: false }
}
