// Has a worker delivered its final report? One rule, read the same way by get_thread's blocked
// evidence (src/shared/threadOverview.ts threadDetail) and thread_edit's "delivered" gate
// (src/main/threadRepairCore.ts decideEdit), and the end-of-turn checks (src/main/workerEndCore.ts).
// They used to differ: the details said "finalReport: true" for any last message, while the gate
// wanted the report format, so the orchestrator was told "It has no final report" about a thread
// whose details said it had one (2026-10-24). Pure: no Electron, no Node.
import type { AgentRun } from './types'
import { safeguardBlockOf } from './safeguardBlock'

// Short end texts that are an error or a usage limit, not a report.
const SHORT = 600
// "You've reached your Fable limit. Switch to another model, or manage usage credits …" (Claude Code, a model's own weekly
// limit, 2026-11-20) names no reset: it is a usage limit all the same.
const USAGE_TEXT = /usage limit|hit your (?:usage |session |weekly |5-hour )?limit|reached your (?:[\w.-]+ ){0,2}limit\b|limit (?:reached|will reset|resets)|out of (?:extra )?usage|rate[_ ]?limit(?:ed)?\b|\b429\b|credit balance is too low/i
const ERROR_TEXT = /^\s*(?:API Error|Error:|Request failed|Overloaded|Internal server error|\{"type":"error")|\b(?:overloaded_error|api_error|server_error|ECONNRESET|ETIMEDOUT|socket hang up|fetch failed)\b/i

export const looksLikeUsageLimit = (text: string | undefined): boolean => !!text && text.trim().length <= SHORT && USAGE_TEXT.test(text)
export const looksLikeError = (text: string | undefined): boolean => !!text && text.trim().length <= SHORT && ERROR_TEXT.test(text)

// A worker's final report: the report format every worker is given (its opening lines for the
// user, or its Acceptance list), and not an error, a usage limit or a safety stop. An interim
// "still waiting on the tests" message isn't one.
const REPORT_LINE = /^[ \t>*_#-]*(?:What['’]s different|What changed|What to check|Nothing to try yet|Acceptance)\b/im
export const looksLikeFinalReport = (text: string | null | undefined): boolean =>
  !!text?.trim() && !safeguardBlockOf(text) && !looksLikeUsageLimit(text) && !looksLikeError(text) && REPORT_LINE.test(text)

// Words that say the writer's own run is still going and its result isn't in yet (2026-11-10, helpers ae2a7c633a0982437
// and ae7aee0285374d0ae): "The matrix is re-running in the background, and I have no result yet. … Acceptance: ✗ … the
// re-run is still going." A message in the report format with these words is an interim note while its own background
// command runs (src/main/workerWaitCore.ts), never its end. STRONG words say so by themselves; WEAK ones ("still running",
// "in the background") also fit a finished report that leaves a server up, so they count only with an unmet ✗ line.
const STILL_GOING_STRONG =
  /\b(?:no (?:result|results|output|verdict|pass\/fail(?: line)?) (?:yet|so far)|still (?:going|in progress|re-?running|building|testing|waiting)|(?:is|are) (?:re-?running|in progress)|(?:will|i['’]ll|i will) pick (?:it|them|this|that) (?:back )?up|(?:once|when|after) (?:it|they|this|that|the (?:re-?run|run|check|checks|tests?|build|matrix|command|job|suite)) (?:finish(?:es|ed)?|completes?|ends?|is done|are done|returns?)|ending my turn|(?:i['’]ll|i will|i['’]m going to) wait (?:for|on|until)|waiting (?:for|on) (?:the|its|my) (?:notification|result|results|run|re-?run|check|checks|tests?|build))\b/i
const STILL_GOING_WEAK = /\b(?:still running|running in the background|in the background)\b/i
const UNMET_LINE = /^[ \t>*_-]*(?:✗|❌|\[ \])/m
export const saysOwnRunStillGoing = (text: string | null | undefined): boolean => {
  const t = String(text ?? '')
  return STILL_GOING_STRONG.test(t) || (STILL_GOING_WEAK.test(t) && UNMET_LINE.test(t))
}

// A worker's closing report, as its normal end reads it: the report format above, or plain last
// words that still report what it did (a small model such as haiku often skips the format lines).
// 2026-10-29, thread ade0b6cdf2f897299: a read-only check ended normally with a full bulleted report
// but no "What's different" line, so its end read "unfinished", its pick-up was held for "no
// verified original task binding" and it went to the owner as needing help. Plain words count when
// they are substantial and don't announce more work (a handoff note, "let me…", "still waiting for
// the tests", "I'll report back"): those are still an unfinished end. Errors, usage limits and
// safety stops never count. (The same line as Stage 5's reportKind 'text', with the interim check.)
const CLOSING_MIN = 200
const INTERIM_OPEN = /^(?:#+\s*)?hand-?off note\b|^(?:now|next|then|first)?,?\s*(?:let me|i['’]ll|i will|i['’]m going to|going to)\b/i
const INTERIM_TAIL = /\b(?:(?:still|now) (?:waiting|running|working)|waiting (?:for|on) (?:the|its|my|a|it|them)\b|in the background|once (?:it|they|that|this|the \w+) (?:finish|finishes|completes?|ends?|passe?s?)|(?:i['’]ll|i will) (?:report|check|wait|come back|let you know|continue|carry on|finish)|will report back|to be continued|not (?:finished|done) yet)\b/i
export const looksLikeClosingReport = (text: string | null | undefined): boolean => {
  if (looksLikeFinalReport(text)) return true
  const t = String(text ?? '').trim()
  if (t.length < CLOSING_MIN || safeguardBlockOf(t) || looksLikeUsageLimit(t) || looksLikeError(t)) return false
  return !INTERIM_OPEN.test(t) && !INTERIM_TAIL.test(t.slice(-300))
}

// A worker that already wrote its report is woken again by its own background work (a command
// finishing, a watch ending) and answers with a short note ("my report above stands"). That note must
// not replace the saved report (2026-10-24: "One Motion AI agent per motion" lost its report). Which
// text is the saved one: the newer message when it is itself a report, or when there is no earlier
// report, or when it is an error / usage limit / safety stop (those must still show); otherwise the
// earlier report stays.
export const keepFinalReport = (earlier: string | null | undefined, latest: string | null | undefined): string => {
  const next = latest ?? ''
  if (looksLikeFinalReport(next) || !looksLikeFinalReport(earlier)) return next
  if (next.trim() && (safeguardBlockOf(next) || looksLikeUsageLimit(next) || looksLikeError(next))) return next
  return earlier as string
}

// The thread's final report as both readers see it: the full report its review read from the
// transcript (the run keeps only the start of a long one), else the run's own summary.
export const finalReportText = (run: Pick<AgentRun, 'summary'>, review?: { report?: string } | null): string =>
  (review?.report || run.summary || '').trim()

// Whether it has one: either copy as a closing report (a summary cut short still opens with it). The
// same rule as its end (workerEndCore.ts deliveredFinish), so get_thread's evidence, thread_edit's
// "delivered" gate and the end agree: a finished plain-words report is a report everywhere.
export const hasFinalReport = (run: Pick<AgentRun, 'summary'>, review?: { report?: string } | null): boolean =>
  looksLikeClosingReport(finalReportText(run, review)) || looksLikeClosingReport(run.summary)
