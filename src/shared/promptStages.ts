import type { SubmittedRequest } from './submittedRequest'
import type { QQInputs, QQReviewMark, QQState, QQTask } from './qqLoop'

// Additive persisted data. The key is promptGroups.promptKey(request), not a new
// prompt identity. Do not backfill missing origins using a title or timestamp.
export interface PromptStageConfirmation {
  request: SubmittedRequest
  research: 'off' | 'skipped' | 'requested'
  concept: boolean
  qq?: { id: string; task: QQTask; defaultCap?: number; briefCap?: number | null }
}

export interface PromptStageArtifact {
  path: string
  // Digest of the actual source/artifact bytes, gathered under normal read
  // permissions. A filename, mtime or worker's claim is not a content revision.
  digest: string
  // Where it is read now, when that isn't `path`: a file a helper changed in its own git worktree, which was removed
  // after its work merged, is read as its merged copy in the project folder (src/main/worktreeHomesCore.ts). `path`
  // stays as the run recorded it, so what a review read keeps its identity (promptReviewedContent); the reviewer and
  // every reader open `at`. Set only by the main process.
  at?: string
  // This project's file (in one of its worktrees, live or removed) that can't be read now: its worktree was removed and
  // it isn't in the project folder either (not merged, deleted, or a picture git ignores), or a read permission holds it
  // back. Never evidence; named plainly instead of counting as "nothing to review". Set only by the main process.
  missing?: true
}

/** Where an artifact is read now (its merged copy, for a file of a removed worktree). */
export const artifactFile = (a: Pick<PromptStageArtifact, 'path' | 'at'>): string => a.at || a.path

/** Plain words for a request's changed files that can't be read any more (when none of its files can be reviewed). */
export function missingFilesText(files: readonly string[]): string {
  const shown = files.slice(0, 4).join(', ') + (files.length > 4 ? `, and ${files.length - 4} more` : '')
  return `The files this request changed can't be read now: ${shown}. They were in a helper's own worktree, which was removed after its merge, and they aren't in the project folder either (not merged, deleted since, or a picture git doesn't keep). Merge that work into the project folder, or have a helper redo it there; then the review can start.`
}

// When the "can't be read now" check above began (c67545ed4, 2026-11-14 08:20:51 UTC). A task that ended before it was
// delivered and settled under the old rules: a work folder removed later never re-opens it (2026-12-10, seven finished,
// merged jobs flagged "delivery blocked" after Disk clean-up removed their old work folders).
export const MISSING_FILES_SINCE = Date.UTC(2026, 10, 14, 8, 20, 51)

// A path git doesn't keep (relative to the project folder): Evani.App's own scratch and screenshots (.evani/, .evani-tmp*,
// .evani-shot*), the `.tmp-*` folders .gitignore lists, and build output. A removed work folder's file here never counts
// as lost work: it was never meant to be merged.
const NOT_KEPT = /(?:^|[\\/])(?:\.evani(?:[\\/]|-tmp[^\\/]*[\\/]|-shot[^\\/]*[\\/])|\.tmp-[^\\/]*[\\/]|node_modules[\\/])|^(?:out|dist)[\\/]|\.log$/i
export const notKeptByGit = (relative: string): boolean => NOT_KEPT.test(relative)

export type PromptChildState = 'queued' | 'running' | 'paused' | 'blocked' | 'failed' | 'cancelled' | 'delivered'
export interface PromptStageChild {
  id: string
  request?: SubmittedRequest | null
  state: PromptChildState
  // Main-process revision, advanced on edits, continuation and resumed work.
  revision: number
  report: string
  sources: PromptStageArtifact[]
  artifacts: PromptStageArtifact[]
  checks: QQInputs['checks']
  // Its delivery is its final report: by design it changed nothing here (research, a measurement,
  // an answer, "Done (no changes)"), or its changes live outside this folder. Set only by the
  // main process when the card's own rule delivered it (with a final report), and only when true.
  reportOnly?: true
  // Shown in this prompt's row by the Threads grouping (a carry-on or a task moved in from a mixed
  // batch, src/shared/promptGroups.ts) though its own saved origin is another prompt. It counts
  // towards this prompt's delivery; it never gains submit or review rights here. Set only when true.
  grouped?: true
  // A research helper's task (its worker is the researcher): its delivery is a Prior art report.
  // Set only by the main process, and only when true.
  research?: true
  // It ended, and what it delivered waits only on this review (promptStagesRuntimeCore.ts): its open review step or
  // its "blocked" end is that wait, not a failure of its work. Set only when true.
  onReview?: true
  // It ended without delivering and its repairs ran out (rung 3 of the ladder): it no longer holds the review of what
  // the others delivered, which is told about it and judges the whole. It still holds the delivery, by name, until it
  // is restarted or archived. Set only when true.
  setAside?: true
  // Files it changed that belong to this project but can't be read now (PromptStageArtifact.missing), as its run
  // recorded them. They keep it from counting as "report only": a task that changed files always has something to
  // review, or a plain reason why it can't be. Set only when non-empty.
  missing?: string[]
}

// Authoritative roster includes queued/missing children and pending launches.
// Child QQ is deliberately absent: implementation delivery must not depend on
// a child review when the parent owns the review. Superseded continuation IDs
// are resolved by the existing thread-chain adapter, never by this controller.
export interface PromptStageWork {
  request: SubmittedRequest
  revision: number
  dispatch: 'queued' | 'running' | 'closed' | 'failed' | 'cancelled'
  expectedChildIds: string[]
  pendingDelegations: number
  children: PromptStageChild[]
  // Worker-supplied integration description, with observed check results.
  // `by`: whose delivery it is and the files it recorded (the latest request_review records the caller's own:
  // promptStagesRuntimeCore.ts delivery); an early look of that caller reads them as its own (promptStagesCore.ts).
  integration: { summary: string; checks: QQInputs['checks']; artifacts: PromptStageArtifact[]; missing?: string[]; by?: { id: string; files: string[] } }
  // The orchestrator checked the combined result and confirmed its delivery (thread_edit delivered,
  // for a task's latest end): its plain sentence. It settles only the bookkeeping blockers
  // (waivableBlocker), and only once every expected task has delivered. Set only when true.
  confirmed?: string
  // The owner's saved edits of the prompt (its SentRecord revision), apart from the bookkeeping that
  // `revision` adds (task starts, ends, pauses): part of what a review read (promptReviewedContent).
  promptRevision?: number
  // Research helpers that finished and delivered their report, shown in this request's Threads tab row
  // (threadTopics.ts topicGroups guests) though their runs are saved under another request: the
  // research this request asked for, filed elsewhere (2026-11-01 "Keep dictation always ready").
  // Never counted as this request's children. Set only when non-empty, and only while its research
  // choice is undecided with no card tied.
  researchShown?: string[]
}

// A shared stage's blocker by who can clear it: the user's own decisions (the research choice, the
// concept card, the QQ review) reach the user at once; everything else is delivery evidence the
// orchestrator checks first (src/main/threadRecoveryCore.ts, "delivery blocked").
export const stageBlockerKind = (text: string): 'user' | 'evidence' =>
  /^(?:The parent research choice|The parent concept|Parent QQ)\b/.test(text) ? 'user' : 'evidence'

// Bookkeeping about the combined result that an orchestrator's confirmed delivery settles. Never a
// task's own delivery (its report, its state), a pending launch, a failed or queued dispatch, or a
// decision of the user's.
const WAIVABLE = new Set([
  'Parent dispatch is running.',
  'Child identity is ambiguous.',
  'The expected roster is ambiguous.',
  'A child is not in the expected roster.',
  'Integration artifacts are unverified.',
  'Integration checks failed.',
  'The saved parent settings could not be verified.'
])
export const waivableBlocker = (text: string): boolean => WAIVABLE.has(text)
// A saved combined result naming a file that can't be read any more. With the request's QQ review
// still to run, Evani.App's own start of it puts the combined result together again
// (promptStagesRuntimeCore.ts autoIntegrate), so it is no delivery block of its own then.
export const INTEGRATION_UNVERIFIED = 'Integration artifacts are unverified.'

// A review's open issues, one short plain line each (at most 6): the severity, the area (a file's name
// only, never its folder) and the problem, cut at a word. For the help card and the stuck-task report.
export function qqIssueLines(open: QQState['open'] | undefined, max = 6): string[] {
  const cut = (t: string, n: number) => {
    const s = String(t ?? '').replace(/\s+/g, ' ').trim()
    if (s.length <= n) return s
    const w = s.slice(0, n).replace(/\s+\S*$/, '')
    return `${w || s.slice(0, n)}…`
  }
  return (open ?? []).slice(0, max).map((i) => {
    const area = cut(String(i.area ?? '').split(/[\\/]/).pop() ?? '', 60)
    const word = i.visual ? (i.severity === 'blocker' ? 'Big problem' : i.severity === 'major' ? 'Smaller problem' : 'Polish') : i.severity
    return `${word}${area ? ` · ${area}` : ''}: ${cut(i.problem, 160)}`
  })
}

// The shared QQ review the user turned on, which nothing runs by itself: it never started (pending),
// the work changed after it (stale), or its issues are still open (issues). Evani.App re-runs a
// pending or stale one by itself, and an "issues" one once (qqAutoReviewCore.ts); after that it is
// the orchestrator's, or the owner's Retry, to get going (src/main/threadRecoveryCore.ts "shared review not run"): never waived, skipped or marked delivered.
export const qqNotRunBlocker = (text: string): boolean => /^Parent QQ is (?:pending|stale|issues)\.$/.test(text)

// Another task of the request holds its combined review back (promptStagesCore.ts workBlockers: "Child <id> is
// failed." …), read from Evani.App's own delivery-stage blockers, never a worker's words. Only the states the
// orchestrator can clear: an ended task that didn't deliver. `self`: the asking thread's own worker ids, left out.
export type SiblingState = 'failed' | 'blocked' | 'cancelled'
export interface BlockingSibling { id: string; state: SiblingState }
export function blockingSiblings(blockers: readonly string[] | undefined, self: readonly string[] = [], setAside: readonly string[] = []): BlockingSibling[] {
  const out: BlockingSibling[] = []
  for (const b of blockers ?? []) {
    const m = /^Child (\S+) is (failed|blocked|cancelled)\.$/.exec(b)
    if (m && !self.includes(m[1]) && !setAside.includes(m[1]) && !out.some((s) => s.id === m[1])) out.push({ id: m[1], state: m[2] as SiblingState })
  }
  return out
}
// The exact calls that clear it (for the orchestrator). The review never passes without it: either that task
// delivers (restarted), or it is archived as no longer needed and the review waits only for the tasks left.
export const siblingFix = (s: BlockingSibling): string =>
  `thread_restart ${s.id} (or thread_restart ${s.id} fresh=true) to finish it, or thread_archive ${s.id} with a reason if its part is no longer needed`
// The worker whose request_review was refused for it: not its own to fix, and what happens instead.
export function siblingRefusalNote(blockers: readonly string[], self: readonly string[]): string | null {
  const list = blockingSiblings(blockers, self)
  if (!list.length) return null
  const names = list.map((s) => `${s.id} (${s.state})`).join(', ')
  return `${list.length === 1 ? `Task ${names} is another task` : `Tasks ${names} are other tasks`} of this request, not yours: the combined review waits for ${list.length === 1 ? 'it' : 'them'}. ` +
    `Don't retry the review or redo that work. A full request has your delivery on record, so finish your run with your report; the orchestrator is asked to restart or archive ${list.length === 1 ? 'it' : 'them'} (${list.map((s) => `thread_restart or thread_archive ${s.id}`).join('; ')}), and Evani.App then runs the review by itself on your delivery.`
}
// Another task of the request is still running: nothing is wrong, and nothing is left for this worker to do about it.
// Without this a worker marked its step blocked on "Child <id> is running" and its thread went down the repair ladder.
export function runningRefusalNote(blockers: readonly string[], self: readonly string[]): string | null {
  const ids = blockers.flatMap((b) => { const m = /^Child (\S+) is running\.$/.exec(b); return m && !self.includes(m[1]) ? [m[1]] : [] })
  if (!ids.length) return null
  return `${ids.length === 1 ? `Task ${ids[0]} is another task` : `Tasks ${ids.join(', ')} are other tasks`} of this request and still running. A full request has your delivery on record: Evani.App runs the combined review by itself once every task has ended. Don't mark this step blocked and don't call again; finish your run with your report.`
}

// The Retry on a request's row (Threads): a shared review that couldn't run (its tries ran out, or it
// sits in Pending action) and that Evani.App isn't about to start by itself. The main process
// (qqAutoReviewCore.ts retry) re-checks it and says in plain words what happened.
export const qqRetryShown = (v: Pick<PromptStageView, 'qq' | 'blockers' | 'qqAuto'> | undefined, pendingAction: boolean): boolean =>
  !!v && v.qq !== 'off' && v.qq !== 'reviewing' && v.qq !== 'passed' && v.qq !== 'accepted' && v.qqAuto !== 'retrying' &&
  (v.qqAuto === 'blocked' || (pendingAction && v.blockers.some(qqNotRunBlocker)))

// A QQ-enabled prompt whose every task delivered its final report and changed nothing (research,
// checks, reports): there is nothing for the shared review to read, so the step ends as skipped
// on its own instead of waiting for a request_review call that would be refused. Shown on the
// group's row and timeline; it keeps the "Parent QQ is " prefix the group sections read.
export const PARENT_QQ_NOTHING_CHANGED = 'Parent QQ is skipped: nothing changed to review.'
export const PARENT_QQ_NOTHING_TEXT =
  'Nothing changed to review: no task of this prompt changed a file. Once every task has delivered its final report, ' +
  'the shared QQ review is skipped by itself ("nothing changed to review") and the group goes to Ready for review. Finish your run with your report.'

export interface PromptStageProposal {
  cardId: string
  workerId: string
  artifact: PromptStageArtifact
  // Exact selectable findings/concepts. Later edits require a new card/revision.
  options: { id: string; text: string }[]
  // A research report attached to this prompt by the orchestrator (its saved .vibedeck/research file
  // named in a worker's brief, or research_resolve), not delivered by one of this prompt's own workers
  // (a researcher filed under another request, or a recent report reused). Its card's pick by the
  // owner still decides; only the "a child of this prompt delivered it" check is not asked.
  adopted?: true
}

// Returned ONLY by a trusted card adapter. Ordinary reports, chat answers and
// question-only interactions do not create one of these decisions.
export interface PromptStageDecision {
  id: string
  request: SubmittedRequest
  cardId: string
  artifactDigest: string
  stage: 'research' | 'concept'
  // 'dismissed' (research only): the owner closed the card without picking; the gate is settled, no approach chosen.
  kind: 'selected' | 'fresh' | 'approved' | 'rejected' | 'dismissed'
  selectedIds: string[]
  requirements: string[]
}

export interface PromptReviewTicket {
  id: string
  key: string
  taskId: string
  revision: string
  workerId: string
  partial: boolean
  files: string[]
  // When it began: edits other requests' workers make to a shared file after this don't change
  // what it reviewed (promptStagesRuntimeCore.ts withoutOthers). Unset on a ticket saved before.
  at?: number
  // What it reads (promptStagesCore.ts promptReviewedContent): the prompt, the parent's decisions and
  // the bytes of every file in its scope. Unset on a ticket saved before (`revision` decides then).
  content?: string
  // An early look (partial) at the asking task's own part: the paths of that task's own files (its sources, with the
  // pictures its request_review delivered), the only files it reads and the only ones its `content` covers, so the other
  // tasks' changes while it runs don't void it (Holy Hell, 2026-11-19). Unset on a full review (every file), and on an
  // early look of a task with no readable file of its own (the whole request's look, as before).
  own?: string[]
  // The request's stage-settings revision and its own wording's revision when it began, so a refusal can name the recorded
  // value against the current one (promptStagesCore.ts reviewChanges). Unset on a ticket saved before.
  stage?: number
  prompt?: number | null
}

export interface PromptStageRecord {
  version: 1
  request: SubmittedRequest
  confirmation: PromptStageConfirmation
  revision: number
  research?: { proposal: PromptStageProposal; decision?: PromptStageDecision }
  concept?: { proposal: PromptStageProposal; decision?: PromptStageDecision }
  // Who or what approved the concept stage, with one plain audit line (conceptApprovalLine). Set by the
  // owner's own answer or "I'm away" on the concept card, the owner's standing rule in their safety guide
  // not to be asked about concepts, or the orchestrator recording an approval the owner already gave on
  // an answered card (thread_edit concept_approved). Concepts only: it never approves anything else.
  conceptApproval?: ConceptApproval
  // Absent when QQ is off: no reviewer, debt, quota or completion gate.
  // reviewedAt: when the review of reviewedRevision began (its ticket's `at`). reviewedContent: what
  // that review read (its ticket's `content`); it alone decides "stale", so a task ending or starting
  // again after a pass leaves it passed. Saved before it existed: reviewedRevision decides.
  // issuesRerun: when Evani.App re-ran, by itself, a review that still said "issues" once every task had
  // ended (qqAutoReviewCore.ts): once per prompt, so a stale "issues" never sits until the repair ladder gives up.
  // fixSent: the fixes the app handed on after its own review, and to whom (src/main/qqFixRouteCore.ts).
  qq?: { taskId: string; state?: QQState; pending?: PromptReviewTicket; reviewedRevision?: string; reviewedAt?: number; reviewedContent?: string; auto?: PromptQQAuto; issuesRerun?: number; fixSent?: QQFixSent }
}

// What the automatic shared review handed on after a round (qqAutoReviewCore.ts): to whom, when, and what came of it.
// A task that took them, ended, and changed nothing refused them; a round whose fixes only a wrong task got is given back.
export interface QQFixSent {
  at: number
  to: string[]
  round?: number // the round that found these fixes (unset: one that didn't count)
  refused?: string[] // tasks that took these fixes and changed nothing
  refunded?: boolean // that round was given back already
  text?: string // what was handed on (bounded), to hand on again as it was
}

// Evani.App starting the shared review by itself once every task has ended (src/main/qqAutoReviewCore.ts):
// its tries for the current work (`revision`: the prompt's work revision; a new one starts the count again),
// when the next try is due, and the last reason a try couldn't start or finish, in plain words.
export interface PromptQQAuto {
  revision: number
  attempts: number
  lastAt?: number
  nextAt?: number
  error?: string
  // Not a try that failed: another task holds the review back, named in `error`. It starts by itself once that clears.
  held?: boolean
}

export interface PromptStageView {
  key: string
  // 'researching' / 'delivered': switched on mid-job from the task card (src/shared/taskFlagToggle.ts).
  research: 'off' | 'skipped' | 'pending' | 'selected' | 'researching' | 'delivered'
  concept: 'off' | 'pending' | 'approved' | 'rejected'
  // 'accepted': capped, and the owner himself chose "Continue as is" on its round-limit card (src/shared/qqAcceptAsIs.ts):
  // it no longer holds the request, never counts as passed, and its open findings stay on the row (acceptedAsIs).
  qq: 'off' | 'pending' | 'reviewing' | 'passed' | 'stale' | 'issues' | 'capped' | 'accepted' | 'skipped' | 'paused' | 'stopped' | 'ended'
  acceptedAsIs?: import('./qqAcceptAsIs').QQAcceptedAsIs
  delivered: number
  total: number
  complete: boolean
  blockers: string[]
  rounds?: { full: number; cap: number }
  // The concept card was never decided, but every expected child has delivered:
  // the work moved past it, so it no longer blocks the group.
  conceptSettled?: boolean
  // The research choice was never recorded (no card was ever tied to this request), but its research
  // report and every other expected task have delivered and nothing more is being handed out: the work
  // moved past it, so it no longer blocks the group and `research` reads 'delivered'.
  researchSettled?: boolean
  // Who or what approved the concept, in one plain line (conceptApprovalLine). Set only when recorded.
  conceptBy?: string
  // Evani.App starts the shared review by itself (src/main/qqAutoReviewCore.ts): 'retrying' while a
  // try is due (the orchestrator isn't asked meanwhile), 'blocked' once its tries ran out; qqBlocked is
  // the last reason it couldn't start or finish, in plain words (the help card shows it).
  qqAuto?: 'retrying' | 'blocked'
  qqBlocked?: string
  // The review's open issues, one short line each (severity, area, problem), while it says "issues"
  // or stopped at its cap with them: for the row, the help card and the stuck-task report (never the files or the conversation).
  openIssues?: string[]
  // Visual review (src/shared/qqVisual.ts): one plain line for the row, where the reviews stand, and what it didn't check.
  reviewLine?: string
  notChecked?: string
  // Tasks that ended and only wait on this review (PromptStageChild.onReview), and tasks that no longer hold it
  // (PromptStageChild.setAside). Set only when non-empty.
  onReview?: string[]
  setAside?: string[]
  // One per review that ran (passed, issues, capped, re-check, partial): the magnifier on the request's
  // timeline (promptTimeline.ts). Set only once a review has run.
  reviewMarks?: QQReviewMark[]
  // The job was stopped (you or its orchestrator) and nothing of it runs (src/shared/jobStop.ts): no review
  // or fix round starts for it, its row leaves Working and says who stopped it.
  stopped?: import('./jobStop').JobStop
}

// ---- Concept approval: who approved it ----

// owner: the owner's own answer on the concept card. away: "I'm away" answered it (its Recommended
// option, or an approving continue). standing-rule: the owner's safety guide says not to ask them about
// concepts. orchestrator: the orchestrator recorded an approval the owner (or "I'm away") already gave
// on an answered card in this project (thread_edit concept_approved, checked against that card).
export interface ConceptApproval {
  by: 'owner' | 'away' | 'standing-rule' | 'orchestrator'
  // The plain audit line's detail: the card's answer, the guide's own line, or the orchestrator's sentence.
  why: string
  at: number
  cardId?: string
}

const cutLine = (s: string, n: number) => { const t = s.replace(/\s+/g, ' ').trim(); return t.length > n ? `${t.slice(0, n - 1)}…` : t }

// One plain audit line: who or what approved the concept, and on what.
export function conceptApprovalLine(a: ConceptApproval): string {
  const why = cutLine(a.why, 200)
  switch (a.by) {
    case 'owner': return `Concept approved by the owner on its card${why ? `: "${why}"` : ''}.`
    case 'away': return `Concept approved by "I'm away" on the owner's behalf (the card's answer${why ? `: "${why}"` : ''}).`
    case 'standing-rule': return `Concept approved by the owner's standing rule in their safety guide${why ? `: "${why}"` : ''}.`
    case 'orchestrator': return `Concept approval recorded by the orchestrator from an answered card${a.cardId ? ` (${a.cardId})` : ''}${why ? `: ${why}` : ''}.`
  }
}

// The owner's safety guide line that says not to ask them about concepts ("do not ask to work on
// concepts", "never ask me to approve concepts", "don't ask about concept pages"), or undefined. Only
// that one rule: it approves the concept stage and nothing else (never a publish or anything outward).
export function guideSkipsConceptQuestions(guide: string | undefined): string | undefined {
  for (const line of String(guide ?? '').split(/\r?\n|(?<=[.;])\s+/)) {
    if (/\b(?:do\s*n[o']?t|never|no\s+need\s+to|stop)\s+(?:\w+\s+){0,3}?ask\w*\b[^.;\n]{0,60}?\bconcepts?\b/i.test(line)) return cutLine(line, 200)
  }
  return undefined
}

// An answered card that shows the owner (or "I'm away" for them) approved going ahead: the minimal
// fields of an AskRequest. Undefined plus a reason when it doesn't. Never a dismissed, pending or
// rejected card, or an EVANI AI/away answer that held the safe "no" option.
export interface ConceptCardFacts {
  id: string
  projectId: string
  state: string
  createdAt: number
  decidedBy?: 'user' | 'tess' | 'auto'
  answer?: string
  answerOptions?: number[]
  options?: string[]
  auto?: { action?: string; option?: string }
}
// Stricter than a typed answer on the concept card itself: a plain card's answer approves only when it
// says so (approve, yes, go ahead, build, looks good…) and holds no "no", change or wait.
const cardApproves = (words: string): boolean =>
  conceptAnswerKind(words) === 'approved' &&
  /\b(?:approve\w*|yes|go(?:\s+ahead)?|build\w*|looks?\s+good|carry\s+on|proceed|continue|ok(?:ay)?|accept\w*|agreed?)\b/i.test(words) &&
  !/\b(?:change\w*|redo|revise\w*|rework\w*|wait|hold|stop|reject\w*|not\b|don'?t|no\b|later|first)\b/i.test(words)
export function conceptCardApproval(card: ConceptCardFacts | undefined, projectId: string, since: number): { by: 'owner' | 'away'; why: string } | { refused: string } {
  if (!card || card.projectId !== projectId) return { refused: 'There is no card with that id in this project.' }
  if (card.state !== 'answered') return { refused: `That card is ${card.state || 'not answered'}, not answered: only an answered card can show an approval.` }
  if (card.createdAt < since) return { refused: 'That card was asked before this request was sent, so it is not about its concept.' }
  const picked = card.answerOptions?.length === 1 ? card.options?.[card.answerOptions[0]] : undefined
  const words = (picked ?? card.auto?.option ?? card.answer ?? '').trim()
  if (card.decidedBy === 'user' || card.decidedBy === undefined) {
    if (!words) return { refused: 'That card has no answer to read.' }
    return cardApproves(words) ? { by: 'owner', why: words } : { refused: `Its answer ("${cutLine(words, 80)}") does not approve.` }
  }
  // Decided while the owner was away: only a go-ahead ("continue") with an approving option counts.
  if (card.auto?.action !== 'continue' || !words) return { refused: 'It was decided while the owner was away with the safe answer, which approves nothing.' }
  return cardApproves(words) ? { by: 'away', why: words } : { refused: `Its answer ("${cutLine(words, 80)}") does not approve.` }
}

// A typed answer to the shared concept card. Picking a design or saying go
// ahead approves it; only a clear "no" or change request rejects it.
export function conceptAnswerKind(text: string | undefined): 'approved' | 'rejected' | undefined {
  const t = (text ?? '').trim().toLowerCase()
  if (!t) return undefined
  return /^(no\b|nope\b|nah\b|not (yet|this|that|approved|good|right)\b|don'?t\b|do not\b|reject|request(ed)? changes?|redo\b|re-do\b|start (again|over)\b|try again\b|wrong\b)/.test(t) ? 'rejected' : 'approved'
}
