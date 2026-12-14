// Evani.App starts a prompt's shared QQ review by itself once every task of it has ended, and keeps
// at it until the review has run or there is a plain reason it can't (docs/qqloop.md).
//
// Why: only a child worker's request_review started the shared review. A researcher has no such
// tool, the orchestrator is refused it, helpers it starts are filed under a prompt with QQ off, and a
// worker refused once ("Child … is running", a failing check) often ended without calling again. The
// group then sat on "Parent QQ is pending" until the orchestrator's two tries ran out, and the user saw
// "the review you turned on for it never ran". Electron-free: the wiring is in qqLoopControl.ts.
//
// Event-driven and token-free: it looks when the project's activity changes (debounced) and when a
// retry falls due (a timer), never by polling a model. The review itself is the ordinary shared review
// (promptStageReviewCore.ts) with its criteria, caps and owner unchanged; only who presses start differs.
import type { SubmittedRequest } from '../shared/submittedRequest'
import type { PromptQQAuto, PromptStageView } from '../shared/promptStages'
import { PARENT_QQ_NOTHING_CHANGED } from '../shared/promptStages'
import { promptKey } from '../shared/promptGroups'
import { QQ_AUTO_BACKOFF_MS, QQ_AUTO_RECENT_MS, QQ_AUTO_TRIES, qqAutoReason } from '../shared/qqAuto'
import type { JobStop } from '../shared/jobStop'
import type { QQIssue } from '../shared/qqLoop'
import { qqFixMisdelivered, qqFixTextFor, type FixRun, type QQFixSent } from './qqFixRouteCore'
import { QQ_CAPTURE_HELP_WAIT_MS } from '../shared/qqCaptureHelp'
import { QQ_REVIEWER_HELP_WAIT_MS } from '../shared/qqReviewerRetry'

export interface QQAutoRuntime {
  qqRequests(projectId: string): SubmittedRequest[]
  view(r: SubmittedRequest): PromptStageView | undefined
  liveWorkers(r: SubmittedRequest): string[]
  workRevision(r: SubmittedRequest): number
  lastEnded(r: SubmittedRequest): number
  // When its review last began (0: never reviewed).
  lastReviewed?(r: SubmittedRequest): number
  // The prompt's orchestrator is still handing out its tasks (its reply hasn't finished).
  dispatching?(r: SubmittedRequest): boolean
  autoOwner(r: SubmittedRequest): string | undefined
  fixOwner?(r: SubmittedRequest): string | undefined
  autoIntegrate(r: SubmittedRequest, workerId: string): boolean
  // The request's own task a review owner stands for (a fresh helper carrying a delivered task's work on stands for
  // that task): the combined result is filed under it. Without it, the owner itself.
  reviewAs?(r: SubmittedRequest, id: string): string
  autoState(r: SubmittedRequest): PromptQQAuto | undefined
  setAutoState(r: SubmittedRequest, auto: PromptQQAuto | undefined): void
  // When Evani.App last re-ran, by itself, a review that still said "issues" once every task had
  // ended (undefined: never). It does that once per prompt (issuesRerunDue), then leaves it to the
  // orchestrator and the owner's Retry. Without these two the old rule holds: only Retry re-runs it.
  issuesRerun?(r: SubmittedRequest): number | undefined
  markIssuesRerun?(r: SubmittedRequest): void
  // The job was stopped (you or its orchestrator) and nothing of it runs (src/shared/jobStop.ts): no
  // review starts, and a review's fixes aren't handed on. Without it, the view's `stopped` decides.
  jobStop?(r: SubmittedRequest): JobStop | undefined
  // Who takes a round's fixes: each finding to the task that made what it is about, never a read-only
  // scorer or reviewer (src/main/qqFixRouteCore.ts). Without these, the review's owner takes them all.
  fixTargets?(r: SubmittedRequest, issues: readonly QQIssue[], exclude?: ReadonlySet<string>): { to: string; ids: string[]; task: string }[]
  fixRuns?(r: SubmittedRequest): FixRun[]
  // Delivered tasks of it whose work was handed on to nobody known (qqFixRouteCore.ts qqOrphaned): with no owner left,
  // its review waits quietly (QQ_AUTO_HANDED_ON_REASON) instead of asking an old helper or raising a card.
  handedOn?(r: SubmittedRequest): string[]
  // The review's open findings now (its saved state).
  openFixes?(r: SubmittedRequest): QQIssue[]
  // What was handed on after the last round, and to whom (saved with the prompt's review).
  fixSent?(r: SubmittedRequest): QQFixSent | undefined
  setFixSent?(r: SubmittedRequest, sent: QQFixSent | undefined): void
  // That round is given back: its fixes never reached a task that could make them.
  refundRound?(r: SubmittedRequest, round: number, why: string): boolean
  batch<T>(fn: () => T): T
}

export interface QQAutoResult {
  text: string
  // round: the round it counted as (unset: it didn't count); state.open: the findings handed on.
  // wait: the same pictures came back unchanged, nothing sent, look again then; help: the orchestrator was asked for help
  // with the pictures; card: the owner's card is up (QQ-15).
  outcome?: { kind: string; state?: { why?: string; open?: QQIssue[] }; handBack?: boolean; round?: number; autoRetake?: number; wait?: number; help?: unknown; card?: unknown; reviewerHelp?: unknown }
}

export interface QQAutoDeps {
  runtime(): QQAutoRuntime | undefined
  // The ordinary shared review, owned by `workerId` (createPromptStageReviewer(...).request).
  review(r: SubmittedRequest, workerId: string): Promise<QQAutoResult>
  // Hand the review's fixes to the task that owns it (its thread picks them up and carries on).
  sendFix(projectId: string, workerId: string, text: string): Promise<void>
  now(): number
  // Run fn at `at` (ms since epoch); returns a cancel.
  schedule(at: number, fn: () => void): () => void
  log(line: string): void
  // The project's work is paused (Restart & update, Wait until finished): nothing starts, no try is spent.
  paused?(projectId: string): boolean
  debounceMs?: number
  // When this start of the app began (tries saved before it, refused by a rule since changed, start again).
  bootAt?: number
}

// The reason a try gave when a review stopped at its cap went out of date: before re-checks (a full
// review once every round is used, which uses none) that was refused. Tries saved with it, from before
// this start of the app, start again once.
export const QQ_AUTO_CAP_REASON = 'it already used all its review rounds'

// Why a review waits when its task handed its work on and no run that took it is known (2026-11-10, the website
// redesign: its picture requests went to the old helper, which woke and photographed the early concept page). It waits
// quietly, with no try spent and no card: it starts by itself once a run that holds the work shows up and ends.
export const QQ_AUTO_HANDED_ON_REASON = 'its task handed its work on to another helper, which hasn’t finished yet'

// What its row says while it waits on pictures (QQ-15): a timer, or the work changing, starts it again; no model call.
export const QQ_AUTO_PICTURES_WAIT = 'it waits for fresh pictures: the ones it had came back unchanged'
export const QQ_AUTO_PICTURES_HELP = 'the orchestrator is sorting out its pictures; it runs again by itself'
// The chosen reviewer couldn't run after Evani.App's own retries (QQ-16): the orchestrator is sorting it out, then the owner.
export const QQ_AUTO_REVIEWER_HELP = 'its reviewer couldn’t run; the orchestrator is sorting it out and it runs again by itself'
export const QQ_AUTO_REVIEWER_OWNER = 'its reviewer still couldn’t run after Evani.App’s and the orchestrator’s tries; the owner has a card about it'
export const QQ_AUTO_PICTURES_OWNER = 'it couldn’t get usable pictures, even with the orchestrator’s help; the owner has a card about it'

// What Retry tells the owner, in plain words.
export interface QQRetryResult {
  started: boolean
  text: string
}

// Reviews it may start: never started (pending), out of date (stale), or a run that couldn't finish
// (skipped: the reviewer couldn't start or took too long; paused: an update stopped it). Not one the
// user stopped, one that is running, passed, capped, or one with nothing changed to review.
function wanted(v: PromptStageView): boolean {
  if (v.qq === 'pending' || v.qq === 'stale') return true
  return (v.qq === 'skipped' || v.qq === 'paused') && !v.blockers.includes(PARENT_QQ_NOTHING_CHANGED)
}

// A review that still says "issues" though every task of it ended (finished, committed and tested
// work whose worker ended without asking for the review again, or found nothing left to change):
// re-run once by itself before anyone is asked for help (2026-10-25, report 15b51570: the status
// stayed "issues", a restart and a fresh worker couldn't clear it, and the repair ladder gave up).
// Never passed or waived: the review really runs again, with its usual criteria and rounds.
export function issuesRerunDue(v: PromptStageView, rt: Pick<QQAutoRuntime, 'issuesRerun' | 'markIssuesRerun'>, r: SubmittedRequest): boolean {
  return v.qq === 'issues' && !!rt.markIssuesRerun && !rt.issuesRerun?.(r)
}

// Every blocker but the review itself, and the dispatch one the app's own integration settles. That
// one is only let through once the orchestrator's turn is over (look() waits while `dispatching`):
// then it means no worker described the combined result yet, which autoIntegrate does.
// Also the one blocker its own start clears: a saved combined result naming a file that can't be
// read any more (promptStagesRuntimeCore.ts autoIntegrate puts it together again from the tasks).
export const QQ_OR_DISPATCH = /^(?:Parent QQ is |Parent dispatch is running\.$|Integration artifacts are unverified\.$)/
// What still holds the review back: every other blocker, less those of a task set aside (its repairs ran out, so the
// review runs on what the others delivered; it still holds the delivery itself, by name).
export const reviewHeldBy = (v: Pick<PromptStageView, 'blockers' | 'setAside'>): string[] => {
  const aside = v.setAside ?? []
  return v.blockers.filter((b) => !QQ_OR_DISPATCH.test(b) && !aside.some((id) => b.startsWith(`Child ${id} `)))
}
// While the orchestrator is still handing out tasks, look again this often (a timer, no model call).
export const QQ_AUTO_DISPATCH_RECHECK_MS = 60_000
// A try an update paused (Restart & update, Wait until finished) is not spent: look again after this.
export const QQ_AUTO_PAUSE_RECHECK_MS = 60_000

export const qqFixText = (review: string): string =>
  `Evani.App ran the shared QQloop review of this request's combined work by itself (QQ is on for it, and every task had finished). ` +
  `It found things to fix:\n\n${review}\n\nFix them, run your checks, then call request_review again with the combined summary and the files this request changed.`

// What a round given back says, in its record: its fixes never reached a task that could make them.
export const qqRefundWhy = (to: string): string =>
  `Its fixes went to a task that couldn't make them (${to.slice(0, 80)}), so this round doesn't count; they went to the task that made the work.`
// The saved copy of what was handed on (re-sent as it was), bounded.
const SENT_TEXT_MAX = 20_000

export const qqHandBackText = (review: string): string =>
  `Evani.App ran the shared review of this request's combined work by itself (QQloop is on for it, and every task had finished).\n\n${review}`

// The job is stopped now: its own record (jobStop), else its view.
function stoppedNow(rt: QQAutoRuntime, r: SubmittedRequest): JobStop | undefined {
  try { return rt.jobStop ? rt.jobStop(r) : rt.view(r)?.stopped } catch { return undefined }
}

export function createQQAutoReview(d: QQAutoDeps) {
  const running = new Set<string>() // prompt keys with a try in flight
  const due = new Map<string, { at: number; cancel: () => void }>() // prompt key: its retry timer
  const soon = new Map<string, () => void>() // project: its debounced look
  const busyProjects = new Set<string>() // one try at a time per project
  const forced = new Set<string>() // prompt keys the owner pressed Retry on: started even if old
  const bootAt = d.bootAt ?? d.now()
  const debounce = d.debounceMs ?? 2000
  let stopped = false // the app is quitting (stop()): no new timer, no new try

  function wake(projectId: string, key: string, at: number): void {
    if (stopped) return
    const t = due.get(key)
    if (t && t.at <= at) return
    t?.cancel()
    due.set(key, { at, cancel: d.schedule(at, () => { due.delete(key); consider(projectId) }) })
  }

  function failed(projectId: string, r: SubmittedRequest, revision: number, before: PromptQQAuto | undefined, why: string): void {
    const rt = d.runtime()
    if (!rt) return
    const attempts = (before?.revision === revision ? before.attempts : 0) + 1
    const now = d.now()
    const wait = QQ_AUTO_BACKOFF_MS[attempts - 1]
    const next: PromptQQAuto = { revision, attempts, lastAt: now, error: why, ...(attempts < QQ_AUTO_TRIES && wait !== undefined ? { nextAt: now + wait } : {}) }
    rt.setAutoState(r, next)
    if (next.nextAt) {
      d.log(`${projectId}: shared review couldn't start (${why}); try ${attempts + 1} of ${QQ_AUTO_TRIES} in ${Math.round(wait! / 60_000)} min`)
      wake(projectId, promptKey(r), next.nextAt)
    } else d.log(`${projectId}: shared review blocked after ${attempts} tries: ${why}`)
  }

  // Hand a round's fixes to the task(s) that made what each finding is about (never a read-only scorer or
  // reviewer), and save to whom, so a refusal by the wrong task can be seen and put right (resend).
  // `text` is the whole review; with several tasks, each is told which findings are its own.
  async function handOn(projectId: string, r: SubmittedRequest, owner: string, text: string, issues: readonly QQIssue[], round: number | undefined, exclude?: ReadonlySet<string>, before?: QQFixSent): Promise<boolean> {
    const rt = d.runtime()
    if (!rt) return false
    const targets = rt.fixTargets ? rt.fixTargets(r, issues, exclude) : [{ to: owner, ids: issues.map((i) => i.id), task: owner }]
    const sent: string[] = []
    let why = !targets.length && rt.fixOwner?.(r) ? 'no verified task owns all the requested fixes or pictures' : ''
    for (const t of targets) {
      const others = targets.filter((x) => x.to !== t.to).map((x) => ({ task: x.task, ids: x.ids }))
      try {
        await d.sendFix(projectId, t.to, qqFixTextFor(text, t.ids, others))
        sent.push(t.to)
      } catch (e) { why = (e as Error)?.message || 'its thread is gone' }
    }
    if (sent.length) {
      rt.setFixSent?.(r, { at: d.now(), to: sent, text: text.slice(0, SENT_TEXT_MAX), ...(round ? { round } : {}), ...(before?.refused?.length ? { refused: before.refused } : {}), ...(before?.refunded ? { refunded: true } : {}) })
      return true
    }
    // Nobody can pick the fixes up (only read-only tasks, or their threads are gone or archived): the round
    // they came from never reached a task that could make them, so it is given back; out of tries at
    // once, so the help card says why.
    if (round && !before?.refunded) rt.refundRound?.(r, round, qqRefundWhy(why || 'no task of it can make changes'))
    rt.setFixSent?.(r, undefined)
    rt.setAutoState(r, { revision: rt.workRevision(r), attempts: QQ_AUTO_TRIES, lastAt: d.now(), error: `its review found things to fix, but they couldn't be handed to its task (${why || 'no task of it can make changes: only read-only ones'})` })
    return false
  }

  // The fixes went to a task that wasn't the right one for them (a read-only scorer, or another task's
  // work), and it ended having changed nothing. Undefined: nothing to put right (none sent, a task of
  // them still runs, the work changed, or the right task had them: the review's own rounds decide).
  function misdelivery(rt: QQAutoRuntime, r: SubmittedRequest, v: PromptStageView): { sent: QQFixSent; refused: string[]; wrong: string[] } | undefined {
    const sent = rt.fixSent?.(r)
    if (!sent || !rt.fixTargets || !rt.fixRuns) return undefined
    const right = rt.fixTargets(r, rt.openFixes?.(r) ?? []).map((t) => t.to)
    const got = qqFixMisdelivered({ sent, runs: rt.fixRuns(r), unchanged: v.qq === 'issues', right })
    if (!got) return undefined
    if (!got.wrong.length) { rt.setFixSent?.(r, undefined); return undefined }
    return { sent, ...got }
  }

  // Put a misdelivery right: that round is given back (once), and the same fixes go to the task that
  // made the work. No new review round runs on the unchanged work.
  async function resend(projectId: string, r: SubmittedRequest, m: { sent: QQFixSent; refused: string[]; wrong: string[] }): Promise<void> {
    const rt = d.runtime()
    if (!rt) return
    const key = promptKey(r)
    running.add(key)
    busyProjects.add(projectId)
    try {
      const runs = rt.fixRuns?.(r) ?? []
      const names = m.wrong.map((id) => runs.find((x) => x.id === id)?.task ?? id).join(', ')
      const refunded = !!m.sent.round && !m.sent.refunded && !!rt.refundRound?.(r, m.sent.round, qqRefundWhy(names))
      d.log(`${projectId}: the shared review's fixes went to ${names}, which changed nothing; ${refunded ? `round ${m.sent.round} given back, ` : ''}handing them to the task that made the work`)
      const issues = rt.openFixes?.(r) ?? []
      const text = m.sent.text || qqFixText(issues.map((i) => `- ${i.id} (${i.severity}) ${i.area ? `${i.area}: ` : ''}${i.problem} Expected: ${i.expected}`).join('\n'))
      await handOn(projectId, r, rt.autoOwner(r) ?? '', text, issues, m.sent.round, new Set(m.refused), { ...m.sent, refused: m.refused, refunded: refunded || !!m.sent.refunded })
    } catch (e) {
      d.log(`${projectId}: handing the shared review's fixes on again failed: ${(e as Error)?.message ?? e}`)
    } finally {
      running.delete(key)
      busyProjects.delete(projectId)
    }
  }

  async function attempt(projectId: string, r: SubmittedRequest, owner: string, revision: number, before: PromptQQAuto | undefined, rerun = false): Promise<void> {
    const rt = d.runtime()
    if (!rt) return
    const key = promptKey(r)
    running.add(key)
    forced.delete(key)
    busyProjects.add(projectId)
    d.log(`${projectId}: every task ended with the shared review ${rt.view(r)?.qq}; ${rerun ? 're-running it once by itself' : 'starting it'} (owner ${owner}, try ${(before?.revision === revision ? before.attempts : 0) + 1})`)
    try {
      rt.setFixSent?.(r, undefined) // a new round: what the last one handed on is settled
      rt.autoIntegrate(r, rt.reviewAs?.(r, owner) ?? owner)
      let result: QQAutoResult
      try {
        result = await d.review(r, owner)
      } catch (e) {
        result = { text: (e as Error)?.message || 'the review could not start' }
      }
      const kind = result.outcome?.kind
      // Its job was stopped while it ran (you or its orchestrator): what it found is saved with it, and
      // nothing more happens: no fix round, no retry (src/shared/jobStop.ts).
      const stop = stoppedNow(rt, r)
      if (stop) {
        rt.setAutoState(r, undefined)
        d.log(`${projectId}: shared review ended (${kind ?? 'no result'}): its job was stopped by ${stop.by === 'orchestrator' ? 'the orchestrator' : 'the owner'}; no fix round or retry`)
        return
      }
      // It really ran (whatever it found): its one automatic re-run of "issues" is used.
      // Not Evani.App's own ask for missing pictures (QQ-12): those are counted with the review and end in the owner's
      // card, so the next look after one must still come.
      // Nor a wait on pictures, or the orchestrator's help with them (QQ-15): the review must still come back by itself.
      if (rerun && ['pass', 'capped', 'fix', 'partial', 'not_counted'].includes(kind ?? '') && !result.outcome?.autoRetake && !result.outcome?.wait && !result.outcome?.help && !result.outcome?.reviewerHelp) rt.markIssuesRerun?.(r)
      // QQ-15. The pictures it refused came back unchanged: nothing is sent to anyone (the old helper may be unreachable);
      // it looks again when the wait is over, or as soon as the work changes (a timer, no model call).
      if (typeof result.outcome?.wait === 'number') {
        rt.setAutoState(r, { revision: rt.workRevision(r), attempts: 0, lastAt: d.now(), nextAt: result.outcome.wait, error: QQ_AUTO_PICTURES_WAIT })
        wake(projectId, key, result.outcome.wait)
        return
      }
      // The orchestrator was asked for help with the pictures (qqLoopControl.ts): no request to the old helper; it runs again
      // after the orchestrator's wait, or as soon as the work changes.
      if (result.outcome?.help) {
        const at = d.now() + QQ_CAPTURE_HELP_WAIT_MS
        rt.setAutoState(r, { revision: rt.workRevision(r), attempts: 0, lastAt: d.now(), nextAt: at, error: QQ_AUTO_PICTURES_HELP })
        wake(projectId, key, at)
        return
      }
      // The chosen reviewer couldn't run after Evani.App's own retries (QQ-16): the orchestrator was asked; no try is spent, and
      // it runs again after the orchestrator's wait, or as soon as the work changes.
      if (result.outcome?.reviewerHelp) {
        const at = d.now() + QQ_REVIEWER_HELP_WAIT_MS
        rt.setAutoState(r, { revision: rt.workRevision(r), attempts: 0, lastAt: d.now(), nextAt: at, error: QQ_AUTO_REVIEWER_HELP })
        wake(projectId, key, at)
        return
      }
      // Its tries and the orchestrator's ran out: the owner's one card is up, and it waits for his answer, with no retries.
      const card = result.outcome?.card as { type?: string; tried?: unknown } | undefined
      if (card?.type === 'reviewer-down' && card.tried && kind === 'skipped') {
        rt.setAutoState(r, { revision: rt.workRevision(r), attempts: QQ_AUTO_TRIES, lastAt: d.now(), error: QQ_AUTO_REVIEWER_OWNER })
        return
      }
      // The owner's one card is up (the orchestrator's tries ran out): it waits for the owner's answer, with no retries.
      if ((result.outcome?.card as { type?: string } | undefined)?.type === 'no-pictures' && kind === 'skipped') {
        rt.setAutoState(r, { revision: rt.workRevision(r), attempts: QQ_AUTO_TRIES, lastAt: d.now(), error: QQ_AUTO_PICTURES_OWNER })
        return
      }
      if (kind === 'pass' || kind === 'capped') {
        rt.setAutoState(r, undefined)
        return
      }
      if (kind === 'fix' || kind === 'partial' || kind === 'not_counted') {
        rt.setAutoState(r, undefined)
        // Not things to fix but the next thing to do (Visual review needs its pictures): said as it is. No try is spent.
        const text = result.outcome?.handBack ? qqHandBackText(result.text) : qqFixText(result.text)
        await handOn(projectId, r, owner, text, result.outcome?.handBack ? [] : result.outcome?.state?.open ?? [], result.outcome?.round)
        return
      }
      // An update paused the run (Restart & update, Wait until finished): not this review's fault, so
      // no try is spent; it is looked at again once the pause is over.
      if (kind === 'paused' || d.paused?.(projectId)) {
        d.log(`${projectId}: shared review paused by an update; no try spent, looking again later`)
        wake(projectId, key, d.now() + QQ_AUTO_PAUSE_RECHECK_MS)
        return
      }
      // Refused (its reasons), or the run couldn't finish (skipped, stopped): another try later.
      const why = result.outcome?.state?.why || result.text
      failed(projectId, r, rt.workRevision(r), rt.autoState(r) ?? before, qqAutoReason(why))
    } catch (e) {
      failed(projectId, r, revision, before, qqAutoReason((e as Error)?.message ?? String(e)))
    } finally {
      running.delete(key)
      busyProjects.delete(projectId)
      // A Retry pressed while this one ran ("this one starts next"): look again once it is over.
      if (forced.size) changed(projectId)
    }
  }

  // One look at a project's QQ prompts: start the first review that is due.
  function look(projectId: string): void {
    const rt = d.runtime()
    if (!rt || stopped || busyProjects.has(projectId) || d.paused?.(projectId)) return
    const now = d.now()
    rt.batch(() => {
      for (const r of rt.qqRequests(projectId)) {
        const key = promptKey(r)
        if (running.has(key)) continue
        let v: PromptStageView | undefined
        try { v = rt.view(r) } catch { continue }
        // Issues left open by a task that ended without fixing them: re-run once by itself
        // (issuesRerunDue); after that only the owner's Retry runs it again.
        const rerun = !!v && !forced.has(key) && issuesRerunDue(v, rt, r)
        // A stopped job: nothing starts for it (src/shared/jobStop.ts).
        if (v?.stopped) continue
        // Its last fixes went to the wrong task, which changed nothing: they go to the right one, with
        // that round given back, before any new round runs on the same unchanged work.
        if (v && !rt.liveWorkers(r).length) {
          const m = misdelivery(rt, r, v)
          if (m) { void resend(projectId, r, m); return }
        }
        if (!v || !(wanted(v) || rerun || (forced.has(key) && v.qq === 'issues'))) continue
        // A worker of it still runs: it may ask for the review itself (its own request_review).
        if (rt.liveWorkers(r).length) continue
        // Recent work only, so an update never sets off a batch of old reviews. A review that ran and
        // went out of date counts from that review too: its own work changed after it, and it runs
        // again (with the same tries) rather than waiting for the orchestrator or the owner.
        // The owner pressed Retry: however long ago its work ended.
        const ended = rt.lastEnded(r)
        const recent = v.qq === 'stale' ? Math.max(ended, rt.lastReviewed?.(r) ?? 0) : ended
        if (!forced.has(key) && (!ended || now - recent > QQ_AUTO_RECENT_MS)) continue
        const revision = rt.workRevision(r)
        let auto = rt.autoState(r)
        const others = reviewHeldBy(v)
        // Its task handed its work on and nobody known holds it now: wait, quietly (no try, no card, no request to the
        // old helper). Saved once only: a save is an activity change, which looks again.
        const owner = others.length ? undefined : rt.autoOwner(r)
        const orphaned = !others.length && !owner && (rt.handedOn?.(r).length ?? 0) > 0
        if (orphaned) {
          if (!(auto?.held && auto.error === QQ_AUTO_HANDED_ON_REASON)) rt.setAutoState(r, { revision, attempts: QQ_AUTO_TRIES, lastAt: now, error: QQ_AUTO_HANDED_ON_REASON, held: true })
          continue
        }
        // What it said held it back has cleared (that task delivered, was restarted or archived): it starts now.
        if (auto?.held && !others.length) { rt.setAutoState(r, undefined); auto = undefined }
        // New work since the last try: the tries start again. So do tries refused before this start
        // of the app only because the out-of-date review had used its rounds (it re-checks now).
        if (auto && (auto.revision !== revision || (v.qq === 'stale' && auto.error === QQ_AUTO_CAP_REASON && (auto.lastAt ?? 0) < bootAt))) {
          rt.setAutoState(r, undefined); auto = undefined
        }
        if (auto && auto.attempts >= QQ_AUTO_TRIES) continue // blocked: shown with its reason
        if (auto?.nextAt && auto.nextAt > now) { wake(projectId, key, auto.nextAt); continue }
        // Its orchestrator is still handing out tasks: more work may come, and the combined summary
        // isn't final. No try is spent; look again shortly (and on the next activity change).
        if (rt.dispatching?.(r)) { wake(projectId, key, now + QQ_AUTO_DISPATCH_RECHECK_MS); continue }
        // Every task delivered: nothing left but the review (and the dispatch its integration settles).
        // Every task has ended, yet one holds it back: not silently. The row says which (with Retry), and it starts by
        // itself once that clears. No try is spent. Only a task's own state: a decision of yours has its own card.
        if (others.length) {
          const why = qqAutoReason(others.join('\n'))
          if (others.every((b) => b.startsWith('Child ')) && auto?.error !== why) rt.setAutoState(r, { revision, attempts: QQ_AUTO_TRIES, lastAt: now, error: why, held: true })
          continue
        }
        if (!owner) { failed(projectId, r, revision, auto, 'no finished task of this request can own its review'); continue }
        void attempt(projectId, r, owner, revision, auto, rerun)
        return // one at a time per project
      }
    })
  }

  function consider(projectId: string): void {
    try { look(projectId) } catch (e) { d.log(`${projectId}: shared review look failed: ${(e as Error)?.message ?? e}`) }
  }

  // The project's activity changed: look again a moment later (one look per burst of changes).
  function changed(projectId: string): void {
    if (stopped || soon.has(projectId)) return
    soon.set(projectId, d.schedule(d.now() + debounce, () => { soon.delete(projectId); consider(projectId) }))
  }

  return {
    changed,
    consider,
    running: (r: SubmittedRequest) => running.has(promptKey(r)),
    // Evani.App started: retry timers don't survive a restart, and a project with nothing going on
    // sees no activity change. One look at each project a moment after start (no model call); a look
    // also re-arms a saved try that is due later. The project list is read when the look runs (the
    // app's data is loaded by then).
    sweep(projectIds: () => string[], delayMs = 30_000): void {
      if (stopped) return
      d.schedule(d.now() + delayMs, () => {
        let ids: string[] = []
        try { ids = projectIds() } catch (e) { d.log(`start-up look failed: ${(e as Error)?.message ?? e}`) }
        for (const p of ids) consider(p)
      })
    },
    // The owner pressed Retry on a blocked shared review: its tries start again and it starts now (or
    // next, after another review of the project), however long ago its work ended. Never a review
    // that is running, passed, or capped with nothing changed since.
    retry(projectId: string, key: string): QQRetryResult {
      const rt = d.runtime()
      if (!rt || stopped) return { started: false, text: 'The shared review is unavailable right now. Try again in a moment.' }
      const r = rt.qqRequests(projectId).find(x => promptKey(x) === key)
      if (!r) return { started: false, text: 'This request has no shared review to run.' }
      if (running.has(key)) return { started: true, text: 'Its review is already running.' }
      let v: PromptStageView | undefined
      try { v = rt.view(r) } catch { v = undefined }
      if (!v) return { started: false, text: 'Its review settings could not be read.' }
      if (v.stopped) return { started: false, text: `${v.stopped.by === 'orchestrator' ? 'The orchestrator' : 'You'} stopped this job, so its review doesn't run again. Start its work again to have it reviewed.` }
      // Open issues whose task ended without fixing them: the review runs again and hands them back.
      if (!wanted(v) && v.qq !== 'issues') {
        const text = v.qq === 'passed' ? 'Its review has already passed.'
          : v.qq === 'reviewing' ? 'Its review is already running.'
          : v.qq === 'capped' ? 'Its review used all its rounds and nothing changed since. Press + by its rounds to allow another round.'
          : v.qq === 'accepted' ? 'You accepted this work as it is at the round limit, so no review runs again for it. Press + by its rounds to allow another round.'
          : v.blockers.includes(PARENT_QQ_NOTHING_CHANGED) ? 'Nothing changed to review, so its review was skipped.'
          : `Its review is ${v.qq}, so there is nothing to retry.`
        return { started: false, text }
      }
      if (rt.liveWorkers(r).length) return { started: false, text: v.qq === 'issues' ? 'A task of it is still fixing what its review found; it asks for the review again once that is done.' : 'A task of it is still working; its review starts by itself once that ends.' }
      const others = reviewHeldBy(v)
      if (others.length) return { started: false, text: `It can't run yet: ${qqAutoReason(others.join('\n'))}.` }
      if (!rt.autoOwner(r) && (rt.handedOn?.(r).length ?? 0) > 0) return { started: false, text: `It can't run yet: ${QQ_AUTO_HANDED_ON_REASON}. It starts by itself once that helper is done.` }
      if (d.paused?.(projectId)) return { started: false, text: "This project's work is paused; its review starts once it resumes." }
      rt.setAutoState(r, undefined)
      const t = due.get(key)
      t?.cancel()
      due.delete(key)
      forced.add(key)
      if (busyProjects.has(projectId)) return { started: true, text: 'Another review of this project is running; this one starts next.' }
      consider(projectId)
      return running.has(key) ? { started: true, text: 'Its review is starting again.' } : { started: true, text: 'Its review starts in a moment.' }
    },
    stop(): void {
      stopped = true
      for (const t of due.values()) t.cancel()
      for (const c of soon.values()) c()
      due.clear()
      soon.clear()
    }
  }
}
