// A chosen QQloop reviewer that doesn't run to a verdict: who is asked, in what order, is QQ-16 (the Bible has the rule
// and the owner's words). Here: the
// counts and pauses, which reasons are such a failure, and the words of the orchestrator's notice and the owner's card.
// qqLoopCore.ts retries the same reviewer inside the review and keeps the count with it (QQState.reviewerRuns, so a
// restart carries on counting); qqLoopControl.ts sends the notice; qqAutoReviewCore.ts runs it again on a timer.
// Pure: no files, no Electron.

// Tries of the same reviewer, by Evani.App itself, after the first failure of a review; with these pauses before each.
export const QQ_REVIEWER_RUN_TRIES = 3
export const QQ_REVIEWER_RETRY_MS: readonly number[] = [20_000, 60_000, 180_000]
// The orchestrator's tries (each one a fresh round of Evani.App's own retries) before the owner's one card.
export const QQ_REVIEWER_HELP_TRIES = 2
// How long the orchestrator gets before a shared review runs again by itself.
export const QQ_REVIEWER_HELP_WAIT_MS = 15 * 60_000
// A usage-limit refusal goes back to choosing the reviewer, which moves inside the bundle or waits for room (QQ-07),
// this many times in one review before it counts as a failed run.
export const QQ_REVIEWER_USAGE_MOVES = 8

const again = (n: number): string => (n === 1 ? 'once' : `${n} times`)

export const qqReviewerRetryPause = (n: number, pauses: readonly number[] = QQ_REVIEWER_RETRY_MS): number =>
  pauses.length ? pauses[Math.min(Math.max(n, 1), pauses.length) - 1] : 0

// What a review keeps of its reviewer's failed runs (QQState.reviewerRuns). Cleared by a real answer.
export interface QQReviewerRuns {
  tries: number // Evani.App's own retries spent since the last escalation
  help: number // the orchestrator's tries asked for so far
  at: number
  why: string
}

// The chosen reviewer didn't get to a verdict (see QQ-16 for which failures count): a crash or non-zero exit, a failed
// start, a timeout, an unreadable reply. Not: QQloop switched off, the job paused or stopped, the chosen
// reviewer that can't be chosen (its account gone, its model off, every account full: those keep their own card or
// wait), or a reviewer that answered but skipped a view (its own card).
export function qqReviewerRunFailure(why: string): boolean {
  return /^(?:the reviewer failed:|the reviewer couldn't start:|the reviewer took longer than|the reviewer's reply couldn't be read|No reviewer could complete this review with the available usage|.*could not be reviewed: )/i.test(why.trim()) ||
    /process exited with code \d+|exited with code|terminated by signal|ECONNRESET|socket hang up|spawn .*E[A-Z]+/i.test(why)
}

// What the orchestrator is told: everything it needs to sort it out without the owner.
export interface QQReviewerHelp {
  n: number // which ask of the orchestrator this is (1-based)
  of: number
  why: string // the last failure, as it came
  tries: number // Evani.App's own retries of the same reviewer before this
  reviewer: string // which reviewer (its label), never swapped
  kind: 'code' | 'visual'
}

export function qqReviewerHelpText(h: QQReviewerHelp, ctx: { work: string; holder?: string; ended?: boolean; job?: string; shared?: boolean }): string {
  const what = h.kind === 'visual' ? 'QQloop visual review' : 'QQloop code review'
  const left = h.of - h.n
  return [
    `[Evani.App: the ${what} reviewer couldn't run (${h.n} of ${h.of})] The ${what} of "${ctx.work.slice(0, 120)}" hasn't run, so the work hasn't passed. This is yours to sort out, not the owner's (QQ-16): don't ask him.`,
    `What failed: ${h.why.slice(0, 400)}`,
    `Reviewer: ${h.reviewer} (the owner's choice; Evani.App found no other reviewer with allowance left to stand in (OWN-10), so don't swap it yourself).`,
    h.tries ? `Tried so far: Evani.App ran the same reviewer again ${again(h.tries)} by itself, with a pause before each, and it failed each time.` : "Tried so far: nothing by Evani.App itself (this failure can't be retried inside the review).",
    `Who holds the work: ${ctx.holder ? `${ctx.holder}${ctx.ended ? ' (its run has ended)' : ''}` : 'nobody known (its helper handed over or ended)'}${ctx.job ? `; job ${ctx.job}` : ''}.`,
    'What to do: look for what stops that reviewer starting on this PC (its Claude account signed out or out of room, the PC short of memory, a stuck update) and fix it; then ' +
      (ctx.shared ? 'the review runs again by itself in a few minutes, with no owner action.' : 'tell the helper that holds the work to call request_review again (or start a fresh helper for the same job to do it).'),
    `If it still can't run, the owner gets one plain card ${left > 0 ? `after ${left} more ${left === 1 ? 'try' : 'tries'} of yours` : 'next'}; nothing else reaches him.`
  ].join('\n')
}

// The owner's one card, once Evani.App's own retries and the orchestrator's tries ran out: what was tried, in plain words.
export function qqReviewerOwnerReason(o: { tries: number; helped: number }): string {
  const own = o.tries ? `Evani.App ran it again ${again(o.tries)} by itself` : ''
  const orch = o.helped ? `asked the orchestrator ${again(o.helped)} to sort it out` : ''
  const tried = own && orch ? `${own}, then ${orch}` : own || (orch ? `Evani.App ${orch}` : 'Evani.App tried it')
  return `${tried}, and it still couldn’t run. No other reviewer has allowance left right now, so Evani.App couldn’t switch to one by itself.`
}

// The helper's own result while Evani.App and the orchestrator sort the reviewer out: nothing for it to fix.
export function qqReviewerHelpResult(kind: 'code' | 'visual', why: string, h: { n: number; of: number; tries: number }): string {
  const what = kind === 'visual' ? 'QQloop visual review' : 'QQloop code review'
  return [
    `${what} couldn't run: ${why}`,
    `${h.tries ? `Evani.App ran the same reviewer again ${again(h.tries)} by itself, then asked` : 'Evani.App asked'} the orchestrator to sort it out (${h.n} of ${h.of}). The work has NOT passed review.`,
    'There is nothing for you to fix for it: end your turn, and the review runs again once the reviewer can run.'
  ].join('\n')
}

// The reviewer program's own last words (what it wrote to stderr) added to a bare "process exited with code N", so the
// review's reason, the orchestrator's notice and the log say why it stopped (11 Nov 2026: the crash's cause was lost).
export function qqWithLastWords(message: string, stderr: string): string {
  if (!/exited with code|terminated by signal/i.test(message)) return message
  const lines = stderr.replace(/\x1b\[[0-9;]*[A-Za-z]/g, '').split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !/^at\s/.test(l))
  const last = lines.slice(-3).join(' · ').replace(/\s+/g, ' ').trim()
  if (!last || message.includes(last)) return message
  return `${message} (its last words: ${last.length > 300 ? `…${last.slice(-299)}` : last})`
}
