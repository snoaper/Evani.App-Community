// Evani.commons: what a round's review was scored against, as one identity from the review to the send (the fifth safety
// review, R1 and R2, 28 Nov 2026; docs/evani-commons.md 5.43).
//
// A round's scores count only against the locked reference picture and the exact words of the certified prompt they were
// given under (REPO-09, REPO-29). So every step from the review to the send compares that one identity, taken from
// Evani.App's own records, with what it is about to use, and refuses on any difference; the owner's Submit then has the
// round scored again by a trusted reviewer:
//   - the "re-score not needed" settle (index.ts rescoreSettled) and Submit's judging (checkFor);
//   - the fold, the pack and the send (index.ts scoredUnderProblem, asked by handin.ts on the column, on the heartbeat's
//     queue, after a retry, an idle resume or a restart alike), and the heartbeat's re-judge (sync.ts rejudge);
//   - the package: one kept on this PC is reused, and the recorded one is sent, only when it says exactly what a fresh pack
//     of the round's current review says (handin.ts packageReviewProblem).
//
// The identity is the online check of the run the round's review was recorded in: the review's line names that run
// (`answered.run`), and one run has one online check, the very lock its reviewer's brief was made from (the hand-in
// binding). A review line from before runs were named is placed only when every online check its brief could have been
// made from (the newest before the round's build, and every one between its build and its review) says the same reference
// and the same words, and that is what the review itself says it was scored against. Anything less is unproven: never
// guessed, and the round is scored again before it can be handed in. Only a review recorded at a review step is a scoring
// point: a re-score settled from the record (its cancel line), a review read again and a verdict never are.
//
// No Electron and no I/O here: index.ts reads the log and hands the lines in.

import type { EventRecord, RoundRecord } from '../../shared/commonsRecords.ts'
import { isRunId, readStepId } from '../../shared/commonsRecords.ts'
import { scoreTotal } from '../../../platform/protocol/commonsQuality.ts'

const SHA_RE = /^[0-9a-f]{64}$/
const isObj = (x: unknown): x is Record<string, unknown> => !!x && typeof x === 'object' && !Array.isArray(x)

// A lock as an online check found it: the locked reference picture, the certified prompt's version and the hash of its words.
export interface Lock {
  reference_sha256: string
  prompt_version: number
  prompt_sha256: string
}
// What a round's review was scored against: the lock of the online check its brief was made from, and where that is.
export interface ScoredAgainst extends Lock {
  // The run its review's line names (null: a line from before runs were named, placed by the log).
  run: string | null
  // The online check's own line.
  check_seq: number
}
export type IdentityCode = 'scored-unproven' | 'reference-changed' | 'prompt-changed'
export interface IdentityProblem {
  code: IdentityCode
  // One plain line, for the column's card and the log.
  words: string
}

// Is this line an online check of the column?
export const isCheckLine = (l: EventRecord, column: string): boolean => l.type === 'step.proof' && l.column === column && readStepId(l.step_id)?.step === 'check_online'
// Is this line the point the round's scores were given: its review recorded at a review step? Never a verdict (a re-score
// settled from the record, a review read again) and never anything else.
export const isScoringLine = (l: EventRecord, round: Pick<RoundRecord, 'column' | 'round'>): boolean =>
  l.type === 'review.recorded' && l.column === round.column && l.round === round.round && readStepId(l.step_id)?.step === 'review'
// Is this line the round's build (its proof with the build's stats)?
export const isBuildLine = (l: EventRecord, round: Pick<RoundRecord, 'round'>): boolean => l.type === 'step.proof' && l.round === round.round && typeof l.data.stats_sha256 === 'string'
// The run a review's line names (the ask it answered, in the run it was recorded in), or null.
export function namedRunOf(l: EventRecord): string | null {
  const run = isObj(l.data.answered) ? l.data.answered.run : undefined
  return isRunId(run) ? run : null
}
// The lock an online check says it found (its line's data), or null when it does not say all of it.
export function checkLockOf(d: Record<string, unknown>): Lock | null {
  if (typeof d.reference_sha256 !== 'string' || !SHA_RE.test(d.reference_sha256)) return null
  if (!Number.isInteger(d.prompt_version) || (d.prompt_version as number) < 1) return null
  if (typeof d.prompt_sha256 !== 'string' || !SHA_RE.test(d.prompt_sha256)) return null
  return { reference_sha256: d.reference_sha256, prompt_version: d.prompt_version as number, prompt_sha256: d.prompt_sha256 }
}
export const sameLock = (a: Lock, b: Lock): boolean => a.reference_sha256 === b.reference_sha256 && a.prompt_version === b.prompt_version && a.prompt_sha256 === b.prompt_sha256

// The identity, from the round's review, its scoring line and the online checks its brief could have been made from (oldest
// first; for a line that names its run, that run's one check). null: they don't prove it exactly.
export function scoredAgainstFrom(review: NonNullable<RoundRecord['review']>, line: EventRecord, checks: readonly EventRecord[]): ScoredAgainst | null {
  if (checks.length === 0) return null
  // The line is this very review's: it says the review's own total.
  if (Object.hasOwn(line.data, 'total') && line.data.total !== scoreTotal(review)) return null
  const locks = checks.map((l) => checkLockOf(l.data))
  if (locks.some((l) => l === null)) return null
  const placed = locks[locks.length - 1] as Lock
  if (!(locks as Lock[]).every((l) => sameLock(l, placed))) return null
  // And it is what the review says it was scored against.
  if (placed.reference_sha256 !== review.against.reference_sha256 || placed.prompt_version !== review.against.prompt_version) return null
  return { ...placed, run: namedRunOf(line), check_seq: checks[checks.length - 1].seq }
}

// The one check: may the round's scores go on under `now` (the lock of the online check of the column's run now, or what
// is live on Evani.app)? null: yes. Otherwise why not, in one plain line; the owner's Submit has it scored again.
export function scoredAgainstProblem(round: Pick<RoundRecord, 'n' | 'review'>, was: ScoredAgainst | null, now: Lock): IdentityProblem | null {
  const n = round.n
  const against = round.review?.against
  if (!against || was === null) return { code: 'scored-unproven', words: `Round ${n}’s scores can’t be tied to the reference picture and prompt words they were given under, so it is not handed in` }
  if (was.reference_sha256 !== now.reference_sha256 || against.reference_sha256 !== now.reference_sha256) return { code: 'reference-changed', words: `Round ${n} was scored against another locked reference picture than this run’s check found, so it is not handed in` }
  if (was.prompt_sha256 !== now.prompt_sha256 || was.prompt_version !== now.prompt_version || against.prompt_version !== now.prompt_version) return { code: 'prompt-changed', words: `Round ${n} was scored under other words of the certified prompt than this run’s check found, so it is not handed in` }
  return null
}
