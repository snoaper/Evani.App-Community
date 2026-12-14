// The merge line's order and words (docs/merge-line.md; MERGE-04): one line for every helper's green branch, first in
// first out by the time each gate passed. Evani.App rebases the head onto the real tip of the main branch, checks only
// what is provably stale, gives out the shared numbers and merges it (src/main/mergeLineCore.ts). Pure: the Threads tab
// (runStatus.ts), the main process and the tests read the same words. scripts/merge-line.mjs keeps the same order.

/** Where an entry is in the line: waiting its turn, or the one being merged (rebased, checked, merged). */
export type LineEntryState = 'waiting' | 'rebasing' | 'gating' | 'merging'
export const LINE_PROCESSING: readonly LineEntryState[] = ['rebasing', 'gating', 'merging']

/** What a helper's thread carries about its handed-in branch (AgentRun.mergeLine). */
export interface RunMergeLine {
  state: 'waiting' | 'merging' | 'sent-back' | 'merged'
  place?: number // waiting: its place in the line (1: next)
  reason?: string // sent back: why, in plain words
  commit?: string // merged: the merge commit on the main branch
  branch: string
  into?: string // the main branch it merges into (the line is rebuilt from its threads when its list is lost)
  head: string // the commit that was handed in
  gatePassedAt: number
  at: number // when this state began
}

export const ordinal = (n: number): string => `${n}${n % 100 >= 11 && n % 100 <= 13 ? 'th' : ['th', 'st', 'nd', 'rd'][n % 10] ?? 'th'}`

/** The order entries merge in: the one being merged, then the waiting ones by the time their gate passed (then as handed in). */
export function lineOrder<T extends { state: LineEntryState; gatePassedAt: number; seq: number }>(entries: readonly T[]): T[] {
  const busy = (e: T) => (LINE_PROCESSING.includes(e.state) ? 1 : 0)
  return [...entries].sort((a, b) => busy(b) - busy(a) || a.gatePassedAt - b.gatePassedAt || a.seq - b.seq)
}

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1).trimEnd()}…` : s)
export const SENT_BACK_CHIP_MAX = 72

export interface MergeLineChip { kind: 'others' | 'running' | 'stopped'; word: string; text: string; tip: string }

/** The Threads chip for a thread whose branch is in the line, being merged or sent back; null once merged. */
export function mergeLineChip(m: { state: RunMergeLine['state']; place?: number; reason?: string }): MergeLineChip | null {
  if (m.state === 'waiting')
    return { kind: 'others', word: 'Waiting', text: `In the merge line${m.place ? ` (${ordinal(m.place)})` : ''}`, tip: 'Its work is finished and its branch waits its turn in the merge line. Evani.App rebases it onto the newest main branch, checks only what changed and merges it, first in first out.' }
  if (m.state === 'merging')
    return { kind: 'running', word: 'Running', text: 'Merging', tip: 'Merging: Evani.App is rebasing its branch onto the newest main branch, checking the combined result and merging it. Nothing is needed from you.' }
  if (m.state === 'sent-back') {
    const reason = String(m.reason ?? '').replace(/\s+/g, ' ').trim() || 'it could not be merged'
    return { kind: 'stopped', word: 'Sent back', text: `Sent back: ${clip(reason, SENT_BACK_CHIP_MAX)}`, tip: `Sent back from the merge line: ${reason}. Nothing was merged; its thread was reopened with this reason.` }
  }
  return null
}

/** A thread's merge line state as the status chip reads it (runStatus.ts RunEvidence.mergeLine); {} when it has none or is merged. */
export function mergeLineEvidence(run: { mergeLine?: RunMergeLine }): { mergeLine?: { state: 'waiting'; place?: number } | { state: 'merging' } | { state: 'sent-back'; reason: string } } {
  const m = run.mergeLine
  if (!m) return {}
  if (m.state === 'waiting') return { mergeLine: { state: 'waiting', ...(m.place ? { place: m.place } : {}) } }
  if (m.state === 'merging') return { mergeLine: { state: 'merging' } }
  if (m.state === 'sent-back') return { mergeLine: { state: 'sent-back', reason: m.reason ?? '' } }
  return {}
}

// What a helper is told (words: the Evani Bible, MERGE-04).
import { mergeLineBusy, mergeLineHandedIn, mergeLineNotReached, mergeLineNotTaken, mergeLineOutOfOrder, mergeLineSentBack, mergeLineWaitsOnFolder } from './bible/merging'
import { mergedLine } from './mergeOnGreen'

/** What a helper is told when its branch is taken into the line (the hook's answer to its merge, and its thread's step). */
export const handedInWords = (branch: string, place: number): string => mergeLineHandedIn(branch, ordinal(place))

/** What its thread is told when the line sends it back. */
export const sentBackWords = (branch: string, reason: string): string => mergeLineSentBack(branch, reason)

/** What its thread is told when the line itself is out of order: its branch is back with it, to merge as before (MERGE-01). */
export const lineFaultWords = (branch: string, why: string): string => mergeLineOutOfOrder(branch, why)

/** What the orchestrator is told, once, when the line waits on the project folder's own unsaved changes. */
export const lineWaitsWords = (branch: string, why: string, minutes: number): string => mergeLineWaitsOnFolder(branch, why, minutes)

/** The hook's answer to a hand-in the line could not take (out of order, run by another Evani.App, a fault): merge as MERGE-01 says. */
export const notTakenWords = (branch: string, why: string): string => mergeLineNotTaken(branch, why)

/** The hook's answer while an earlier hand-in of the same branch is being merged. */
export const busyWords = (branch: string): string => mergeLineBusy(branch)

/** The hand-in command when the hook could not read the branch just now: run it again (MERGE-04). */
export const notReachedWords = (branch: string): string => mergeLineNotReached(branch)

/**
 * Does the line's record stand for the thread's work as it is now (src/main/workerResume.ts: handing in is a helper's
 * release step)? Only while the commit that was handed in is still its branch's newest: a commit made after the hand-in
 * (or after the merge) was never handed in, and that thread is not finished on the line's word.
 */
export const lineVouches = (m: RunMergeLine | undefined, branchHead: string | null | undefined): boolean =>
  !!m && (m.state === 'waiting' || m.state === 'merging' || m.state === 'merged') && !!branchHead && branchHead === m.head

// ---- The ready card of a thread whose branch went through the line (src/main/attention.ts) ----

/**
 * The card's "Merged into …" line for a branch the line merged: the line's own merge commit. The line rebased the
 * helper's commits, so the ones its report names are not on the main branch and the report alone proves nothing.
 */
export const lineMergedLine = (run: { mergeLine?: RunMergeLine }): string | null =>
  run.mergeLine?.state === 'merged' && run.mergeLine.commit ? mergedLine(run.mergeLine.commit.slice(0, 7), run.mergeLine.into) : null

/** How long a finished thread's ready card waits for its branch's turn in the line, so it comes once and says "Merged". */
export const READY_WAITS_FOR_LINE_MS = 90 * 60_000

/** Its branch still waits or is being merged, and the thread ended less than READY_WAITS_FOR_LINE_MS ago: no ready card yet. */
export const readyWaitsForLine = (run: { mergeLine?: RunMergeLine; endedAt?: number }, now: number): boolean =>
  !!run.mergeLine && (run.mergeLine.state === 'waiting' || run.mergeLine.state === 'merging') && !!run.endedAt && now - run.endedAt < READY_WAITS_FOR_LINE_MS

/** What its thread's record says once merged. */
export const mergedByLineWords = (branch: string, short: string): string => `Merged by the merge line (${short}): ${branch} is in the main branch.`

// ---- A helper's honest "✗ merge hash — the line hasn't merged it yet" (src/shared/promptGroups.ts childProgress) ----

// A ticked criterion that is about the merge itself ("Merged into the main branch", "merge hash"), not about the work.
const MERGE_TICK = /\bmerg(?:e|ed|es|ing)\b|\bhand(?:ed|s|ing)?[- ]?in\b/i

/** Does the line hold this thread's branch (waiting, being merged, or merged)? A sent-back branch is not held: its ✗ counts. */
export const lineHolds = (m: Pick<RunMergeLine, 'state'> | undefined): boolean => !!m && (m.state === 'waiting' || m.state === 'merging' || m.state === 'merged')

/**
 * The unmet ticks that still count while the line holds the branch: a helper hands its branch in and reports, truthfully,
 * that the merge is not done yet. That ✗ is the line's own work to do, so it is not a gap (the chip says "In the merge
 * line (Nth)" / "Merging", and "Merged as <hash>" once done). Any other ✗ counts, and so does every ✗ once the line
 * sent the branch back (its thread reopens with the reason).
 */
export function unmetBeyondLine<T extends { text: string }>(ticks: readonly T[], m: Pick<RunMergeLine, 'state'> | undefined): T[] {
  return lineHolds(m) ? ticks.filter(t => !MERGE_TICK.test(t.text)) : [...ticks]
}

// ---- Not delivered until merged (src/shared/promptGroups.ts childProgress, src/shared/jobEndings.ts decideEnding) ----
// "Done" for the owner is "merged": a finished thread whose branch is still in the line waits for it (Waiting, never
// delivered, never Pending action for its honest "handed in, merge pending"), and becomes delivered by itself once the
// line's merged note is on it. A branch sent back after its helper ended reads "Sent back: <reason>" in Pending action
// until its helper (woken by the line, src/main/mergeLineWakeCore.ts) or a carry-on hands it in again.

export const IN_LINE_LABEL = 'in the merge line'
export const SENT_BACK_LABEL = 'sent back'

/** The line still holds the branch, unmerged (waiting its turn, or being merged). */
export const lineWaits = (m: Pick<RunMergeLine, 'state'> | undefined): boolean => !!m && (m.state === 'waiting' || m.state === 'merging')

/** The line sent the branch back after its helper's turn ended: nobody has acted on it yet. */
export const sentBackAfterEnd = (run: { mergeLine?: Pick<RunMergeLine, 'state' | 'at'>; endedAt?: number }): boolean =>
  run.mergeLine?.state === 'sent-back' && !!run.endedAt && run.mergeLine.at >= run.endedAt

/** Its Waiting row's reason while the line holds the branch. */
export const inLineReason = (m: Pick<RunMergeLine, 'state' | 'place'>): string =>
  m.state === 'merging'
    ? 'Its work is finished and Evani.App is merging its branch now. It counts as delivered once merged.'
    : `Its work is finished and its branch waits its turn in the merge line${m.place ? ` (${ordinal(m.place)})` : ''}. Evani.App merges it by itself; it counts as delivered once merged.`

/** Its Pending action reason once the line sent the branch back: "Sent back: <reason>". */
export const sentBackReason = (m: Pick<RunMergeLine, 'reason'>): string =>
  `Sent back: ${String(m.reason ?? '').replace(/\s+/g, ' ').trim().replace(/[.\s]+$/, '') || 'it could not be merged'}. Nothing was merged; its helper fixes it and hands it in again.`

/** The note on a thread the line merged: "Merged as <hash>", the line's own merge commit (or null before the merge). */
export const lineMergedNote = (run: { mergeLine?: RunMergeLine }): string | null =>
  run.mergeLine?.state === 'merged' && run.mergeLine.commit ? `Merged as ${run.mergeLine.commit.slice(0, 7)}${run.mergeLine.into ? ` into ${run.mergeLine.into}` : ''}.` : null

