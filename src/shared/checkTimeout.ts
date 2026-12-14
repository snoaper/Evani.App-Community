// A step a worker would mark blocked only because Evani.App's own check on its commands didn't answer in time (a busy
// PC: support report e7a9a230, 5 Dec 2026, "Evani.App's safety check timed out twice on read-only workspace commands.
// The commands did not run", after which the repair ladder reached rung 3 and stopped the work). A timeout is no
// refusal and no blocker: the step is retried, so it is never recorded as blocked (src/main/planControl.ts), and it
// never justifies rung 3 (src/main/threadRepairCore.ts cant_fix). Anything else in the reason (a refusal, the user's
// decision, a sign-in, a failed build) keeps today's path. Pure, no Electron (tests/checkTimeout.test.mjs).

import { classifyBlock } from './stepBlock'

// The check: Evani.App's safety check, safety list, command review, guard or hook.
const CHECK = String.raw`(?:safety|command|pre-?tool-?use|guard|hook|permission)\s*(?:check|review|list|guard|hook)?s?|\bcheck(?:s|er)?\b|\breview\b`
// ...that timed out or didn't answer.
const LATE = String.raw`time[sd]?\s*-?\s*out|timing out|didn[’']?t answer|did not answer|no answer|not answer(?:ed|ing)?|too slow|(?:didn[’']?t|did not|couldn[’']?t|could not) (?:respond|reply|finish)|in time`
const TIMEOUT_RE = new RegExp(String.raw`(?:${CHECK})[^.;!?]{0,80}?(?:${LATE})|(?:${LATE})[^.;!?]{0,40}?(?:${CHECK})`, 'i')
// The guard's own words: "Evani.App couldn't check this step ... in time" / "(no answer in time)".
const UNCHECKED_RE = /(?:couldn[’']?t|could not|can[’']?t|cannot) check (?:this|the|that|these|those|my|its)? ?(?:steps?|commands?)/i
// Words that make it more than a timeout: something refused it, or a real fault.
const MORE_RE = /\brefus|\bdenied\b|\bblocked by (?:the )?(?:safety list|rule)|not allowed|forbidden|\bfail(?:s|ed|ing|ure)\b(?![^.;]{0,30}\b(?:in time|to answer|time ?out))|\berror\b|\bcrash/i

/** The reason names only a check on its commands that didn't answer in time (and nothing only the user can clear). */
export function checkTimeoutOnly(why: string | null | undefined): boolean {
  const text = String(why ?? '').replace(/\s+/g, ' ').trim()
  if (!text) return false
  if (!TIMEOUT_RE.test(text) && !UNCHECKED_RE.test(text)) return false
  if (!/time|in time|answer|respond|slow|busy/i.test(text)) return false
  if (MORE_RE.test(text.replace(/couldn[’']?t check this step, so it was not run|if it[’']?s refused again/gi, ''))) return false
  return !classifyBlock(text).genuine
}

/** What a worker is told instead of its step being marked blocked. */
export const CHECK_TIMEOUT_NOT_BLOCKED =
  'Not marked blocked: Evani.App’s check on a command didn’t answer in time because the computer was busy. That is no refusal and no blocker. ' +
  'Plainly read-only commands (git status, log and diff, listing and reading files, searches, a type-check that writes nothing) now go ahead even when the check is slow. ' +
  'Run the step again in a moment and carry on with other parts meanwhile; if a command that changes something still can’t be checked after a few tries, finish the rest and say so in your report.'
