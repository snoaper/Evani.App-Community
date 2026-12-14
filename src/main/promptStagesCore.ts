// Parent-stage coordination only. Workers create concepts, gather research,
// evaluate the combined result and make fixes. This module grants no execution,
// self-plan, tool, account or folder permission to the orchestrator.
import { createHash } from 'node:crypto'
import path from 'node:path'
import { promptKey } from '../shared/promptGroups'
import { requestInProject, type SubmittedRequest } from '../shared/submittedRequest'
import type { QQRequest, QQState } from '../shared/qqLoop'
import { QQ_WORSE_WAITS_TEXT, qqReopenAtCap, qqReviewMarks, qqWaitsOnWorseCard } from '../shared/qqLoop'
import { qqNotCheckedLine, qqReviewLine } from '../shared/qqVisual'
import { qqIsAcceptedAsIs } from '../shared/qqAcceptAsIs'
import type {
  ConceptApproval, PromptReviewTicket, PromptStageConfirmation, PromptStageDecision, PromptStageProposal,
  PromptStageArtifact, PromptStageRecord, PromptStageView, PromptStageWork
} from '../shared/promptStages'
import { PARENT_QQ_NOTHING_CHANGED, PARENT_QQ_NOTHING_TEXT, artifactFile, conceptApprovalLine, missingFilesText, qqIssueLines, waivableBlocker } from '../shared/promptStages'
import { isResearchFile } from '../shared/researchDelivered'

export interface PromptStageDeps {
  folder(projectId: string): string
  load(key: string): PromptStageRecord | undefined
  save(key: string, record: PromptStageRecord): void
  // Resolve from the exact saved Confirm & start record, including its QQTask.
  // Never the project's latest toggles/active task, worker text or a qq-bar file.
  confirmation(request: SubmittedRequest): PromptStageConfirmation | undefined
  // `since`: what it reviewed then. Edits that other requests' workers made to a shared file after
  // that moment are left out of its files' fingerprints (promptStagesRuntimeCore.ts withoutOthers).
  work(request: SubmittedRequest, since?: number): PromptStageWork
  decision(cardId: string): PromptStageDecision | undefined
  id(): string
  now?(): number
}

// When the review of the reviewed revision began: its ticket's time, or (saved before tickets had
// one) its latest full round's. Unset when nothing was reviewed: every edit counts then.
export function reviewedSince(record: PromptStageRecord): number | undefined {
  const qq = record.qq
  if (!qq?.reviewedRevision) return undefined
  if (typeof qq.reviewedAt === 'number') return qq.reviewedAt
  const full = (qq.state?.subs ?? []).filter(s => !s.partial && typeof s.at === 'number')
  return full.length ? Math.max(...full.map(s => s.at)) : undefined
}

const copy = <T>(value: T): T => structuredClone(value)
const same = (a: SubmittedRequest | null | undefined, b: SubmittedRequest): boolean => !!a && promptKey(a) === promptKey(b)
const hash = (value: unknown): string => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const sorted = <T extends { path: string; digest: string }>(items: T[]) => [...items].sort((a, b) => a.path.localeCompare(b.path) || a.digest.localeCompare(b.digest))
const unique = (items: string[]) => [...new Set(items)].sort()

// Stable over serialization, member order and artifact enumeration. Revision
// counters catch edit/revert and resume; digests also catch external file edits.
export function promptWorkRevision(record: PromptStageRecord, work: PromptStageWork): string {
  return hash({
    key: promptKey(record.request), stageRevision: record.revision,
    requestRevision: work.revision, dispatch: work.dispatch,
    expected: unique(work.expectedChildIds), pending: work.pendingDelegations,
    children: [...work.children].sort((a, b) => a.id.localeCompare(b.id)).map(({ onReview: _waits, setAside: _aside, ...c }) => ({
      ...c, request: c.request ? promptKey(c.request) : null,
      sources: sorted(c.sources), artifacts: sorted(c.artifacts)
    })),
    integration: { ...work.integration, artifacts: sorted(work.integration.artifacts) }
  })
}

// What a review reads: the prompt (its parent decisions and the owner's saved edits) and the bytes of
// every file in its scope. Not who did the work or how its runs started and ended, which
// promptWorkRevision also holds: a passed review went "stale" the moment its worker ended, a
// carry-on started or a check was rerun, and was reviewed again (and again) for nothing.
// Each file by the path its run recorded, not where it is read now (`at`): a helper's worktree removed after its merge
// leaves the same bytes in the project folder, and that is no change to what the review read (2026-11-14).
// `own`: an early look (partial) one task asked for reads that task's own files alone (its sources, the pictures its
// request_review delivered among them: beginReview) and is compared on exactly those paths: the other tasks of the request
// keep working and committing on their own branches meanwhile, and their changes never void it (Holy Hell, 2026-11-19: a
// helper's partial visual review was thrown away because a sibling re-exported its own model files). By path, wherever the
// request lists it now: a carry-on taking over the task mid-review keeps the same files. A partial review never counts a
// round nor certifies anything; a full review (no `own`) still compares every file of the request. A file the asking task
// lists now that wasn't among them (it added one while the look ran) is compared too, so it voids the look and is named.
export type OwnLook = { paths: readonly string[]; task: string }
// The early look a ticket is (its `own` paths, the task it asked for), or undefined: a full review, or the whole request's look.
export const ownLookOf = (ticket: PromptReviewTicket): OwnLook | undefined => ticket.own ? { paths: ticket.own, task: ticket.workerId } : undefined
export function promptReviewedContent(record: PromptStageRecord, work: PromptStageWork, own?: OwnLook): string {
  const files = new Map<string, { path: string; digest: string }>()
  for (const a of comparedArtifacts(work, own)) {
    if (a.path.trim() && a.digest.trim()) files.set(`${a.path}\n${a.digest}`, { path: a.path, digest: a.digest })
  }
  return hash({ key: promptKey(record.request), stageRevision: record.revision, prompt: work.promptRevision ?? null, ...(own ? { own: unique([...own.paths]) } : {}), files: sorted([...files.values()]) })
}

// An early look at one task's part (ticket `own`) and the full reviews share the request's one review record, and the
// review engine reads a reply as covering everything before it (qqApply, qqVisualApply). Written back as it is, a look
// would read the other tasks' open issues as fixed, replace the full round's comparison pictures with one task's, or (as
// the first review) decide the full reviews' checks from one task's files (independent reviews 2-6 of the Holy Hell fix,
// 2026-11-20). So:
// - It starts from a clean slate of the shared record (ownLookStart): its settings (checks agreed, kind, cap, questions
//   already asked, the reviewer's record, the views' facts, its history, so the look's entry is numbered after it), with
//   none of its open issues, aspects or fixed views, which are about the other tasks too.
// - Accepted, it adds to the shared record only its history entry (where the owner's cards for its questions find their
//   issues, and the timeline its mark) and the questions it asked (never asked twice); open issues, checks, kind, visual
//   comparison point and counters, the reviewer's record, stage and the last full review's fingerprint (finishReview)
//   stay as they were. With no shared record yet it starts a bare one: no checks, kind, issues or views of its own part.
export function ownLookStart(shared: QQState): QQState {
  const { visual, ...rest } = shared
  return { ...rest, open: [], aspects: {}, ...(visual ? { visual: { views: [], noPacket: 0, ...(visual.facts ? { facts: visual.facts } : {}) } } : {}) }
}
function ownLookState(before: QQState | undefined, look: QQState): QQState {
  // (It began with no open issue, so it claims no fix; said once more for a record saved otherwise.)
  const subs = look.subs.map((x, n) => {
    if (n !== look.subs.length - 1 || !x.fixed) return x
    const { fixed: _none, ...rest } = x
    return rest
  })
  if (before) return copy({ ...before, ...(look.taskId ? { taskId: look.taskId } : {}), subs, asked: look.asked })
  // The kind a new record starts with comes from the owner's review settings (qqLoopCore.ts qqFirstKind), not from the
  // files: a Visual-only job stays visual. The checks agreed from one task's files (`mode`) are never kept.
  const visualOnly = look.kind === 'visual' && !look.codeDone
  return copy({ ...(look.taskId ? { taskId: look.taskId } : {}), stage: 'fixing' as const, cap: look.cap, capFrom: look.capFrom, full: 0, profile: look.profile, aspects: {}, open: [], asked: look.asked, subs, since: look.since,
    ...(visualOnly ? { kind: 'visual' as const, visual: { views: [], noPacket: 0 } } : {}), ...(look.codePicked ? { codePicked: true as const } : {}) })
}

const notReadable = (missing: readonly string[]): string => missing.length ? `\n\nNot in this review, because they can't be read now (a helper's worktree removed after its merge, and no copy in the project folder): ${missing.join(', ')}` : ''

// The files a review's currency is compared on: every task's and the integration's, or (`own`) the early look's own paths
// wherever the request lists them now, and every file the asking task lists now.
function comparedArtifacts(work: PromptStageWork, own?: OwnLook): PromptStageArtifact[] {
  const all = [...work.children.flatMap(c => [...c.sources, ...c.artifacts]), ...work.integration.artifacts]
  if (!own) return all
  const paths = new Set(own.paths)
  // The asking task now: by its id, or (a carry-on took its thread over, under a new id) the task listing most of its files.
  // Several holding as many: all of them (a sibling's change may then void the look; never a change of its own missed).
  const held = (c: PromptStageWork['children'][number]) => reviewable(c).filter(a => paths.has(a.path)).length
  const most = Math.max(0, ...work.children.map(held))
  const asking = work.children.some(c => c.id === own.task) ? work.children.filter(c => c.id === own.task)
    : most ? work.children.filter(c => held(c) === most) : []
  return [...all.filter(a => paths.has(a.path)), ...asking.flatMap(reviewable).filter(a => !paths.has(a.path))]
}

// The files promptReviewedContent reads, by path: each with its digests (one, unless two tasks list it differently).
function reviewedFiles(work: PromptStageWork, own?: OwnLook): Map<string, string> {
  const files = new Map<string, Set<string>>()
  for (const a of comparedArtifacts(work, own)) {
    if (!a.path.trim() || !a.digest.trim()) continue
    const set = files.get(a.path) ?? new Set<string>()
    set.add(a.digest)
    files.set(a.path, set)
  }
  return new Map([...files].map(([f, set]) => [f, [...set].sort().join(',')]))
}

// Its work changed after its last full review: what that review read is not what is there now.
// Saved before reviewedContent existed: the old whole-work revision decides (once; the next review saves it).
export function reviewStale(record: PromptStageRecord, work: PromptStageWork, revision = promptWorkRevision(record, work)): boolean {
  const qq = record.qq
  if (!qq?.state) return false
  return qq.reviewedContent ? qq.reviewedContent !== promptReviewedContent(record, work) : qq.reviewedRevision !== revision
}

// What a review reads from a task. A research helper's files are its Prior art report (saved under
// .vibedeck/research/, or notes beside it): the report itself, never a change for a Code or Visual review to
// read, so they are not part of any review's scope (2026-11-06: a request whose tasks were only researchers got
// a Visual review that could never pass, and its "Yours to fix" findings went to the researchers).
const reviewable = (c: PromptStageWork['children'][number]): PromptStageArtifact[] => c.research ? [] : [...c.sources, ...c.artifacts]

// `forReview`: what holds its review back. A task set aside (its repairs ran out) still holds the delivery, not the review.
function workBlockers(request: SubmittedRequest, work: PromptStageWork, forReview = false): string[] {
  if (!same(work.request, request)) return ['The work belongs to a different prompt.']
  const blockers: string[] = []
  if (work.dispatch !== 'closed') blockers.push(`Parent dispatch is ${work.dispatch}.`)
  if (work.pendingDelegations !== 0) blockers.push('Child launches are still pending.')
  if (!work.expectedChildIds.length) blockers.push('No child delivery has been recorded.')
  if (new Set(work.children.map(c => c.id)).size !== work.children.length) blockers.push('Child identity is ambiguous.')
  if (new Set(work.expectedChildIds).size !== work.expectedChildIds.length) blockers.push('The expected roster is ambiguous.')
  for (const id of work.expectedChildIds) {
    const child = work.children.find(c => c.id === id)
    if (!child) { blockers.push(`Child ${id} is missing.`); continue }
    if (forReview && child.setAside) continue
    if (!same(child.request, request) && !child.grouped) { blockers.push(`Child ${id} has no matching prompt origin.`); continue }
    if (child.state !== 'delivered') blockers.push(`Child ${id} is ${child.state}.`)
    if (!child.report.trim()) blockers.push(`Child ${id} has no delivery report.`)
    // A task that by design changes nothing delivers its final report (checked above), not files.
    // One whose changed files can't be read now (its worktree removed, no merged copy) says which, never "nothing".
    if (!child.reportOnly && !child.research && ![...child.sources, ...child.artifacts].length) blockers.push(child.missing?.length ? `Child ${id}: ${missingFilesText(child.missing)}` : `Child ${id} has no delivered source or artifact.`)
    if (reviewable(child).some(a => !a.path.trim() || !a.digest.trim())) blockers.push(`Child ${id} has unverified artifacts.`)
    if (child.checks.some(c => !c.ok)) blockers.push(`Child ${id} has failing checks.`)
  }
  if (work.children.some(c => !work.expectedChildIds.includes(c.id))) blockers.push('A child is not in the expected roster.')
  if (work.integration.artifacts.some(a => !a.path.trim() || !a.digest.trim())) blockers.push('Integration artifacts are unverified.')
  if (work.integration.checks.some(c => !c.ok)) blockers.push('Integration checks failed.')
  return blockers
}

const allDelivered = (request: SubmittedRequest, work: PromptStageWork): boolean =>
  work.expectedChildIds.length > 0 && work.pendingDelegations === 0 &&
  work.expectedChildIds.every(id => work.children.some(c => c.id === id && c.state === 'delivered' && !!c.report.trim() && (same(c.request, request) || !!c.grouped)))

// Every task finished with its final report alone (reportOnly: it changed no file here) and the
// prompt's dispatch is over: a review has no changed files to read, and request_review is refused
// for that. Derived on every view, so a group already stuck on "Parent QQ is pending" ends at the
// next start or sweep, and a later change to a file brings the review back as pending.
export const nothingToReview = (request: SubmittedRequest, work: PromptStageWork): boolean =>
  same(work.request, request) && allDelivered(request, work) && (work.dispatch === 'closed' || !!work.confirmed) &&
  work.integration.artifacts.every(a => isResearchFile(a.path)) &&
  // A research report (saved under .vibedeck/research/, with its Prior art card) is the report itself,
  // not a change for the review to read: a research-only prompt has nothing to review either. A research
  // helper's whole delivery is its report, whatever else sits in its file list (reviewable above).
  work.expectedChildIds.every(id => work.children.some(c => c.id === id && (!!c.research || (!!c.reportOnly && [...c.sources, ...c.artifacts].every(a => isResearchFile(a.path))))))

// The shared review ends as skipped, with nothing to read: no task of the request made anything to review
// (nothingToReview), and no review has passed on it. Also when a review already started and left its state
// at "issues" with no round counted (a Visual review that could never look at a report): it is re-derived
// here on every view, so a request stuck that way clears at the next start or sweep without a hand edit.
const nothingForReview = (record: PromptStageRecord, work: PromptStageWork, request: SubmittedRequest): boolean => {
  const state = record.qq?.state
  return !record.qq?.pending && (!state || state.stage !== 'passed') && nothingToReview(request, work)
}

export function createPromptStageController(d: PromptStageDeps) {
  function valid(request: SubmittedRequest): void {
    if (!requestInProject(request, request.projectId, d.folder(request.projectId)) || !request.submissionId.trim()) throw new Error('A saved prompt origin is required.')
  }
  // Its saved record, or undefined when there is none under this exact origin. A review holds the origin
  // it began with; an account move mid-review rewrites the prompt's owner (promptEngineer.ts
  // prepareClaudeAccountMove), so the key it holds names nothing any more. The review's own checks ask
  // here: "not current" (fail-closed), never the throw below, which a poll timer turned into the "A
  // JavaScript error occurred in the main process" box (2026-10-24).
  function find(request: SubmittedRequest): PromptStageRecord | undefined {
    valid(request)
    const record = d.load(promptKey(request))
    return record && record.version === 1 && same(record.request, request) ? copy(record) : undefined
  }
  function get(request: SubmittedRequest): PromptStageRecord {
    const record = find(request)
    if (!record) throw new Error('Parent stages have not been initialized for this prompt.')
    return record
  }
  function save(record: PromptStageRecord): void { d.save(promptKey(record.request), copy(record)) }
  // The work a running review reads is still what it began with.
  function ticketCurrent(record: PromptStageRecord, ticket: PromptReviewTicket): boolean {
    const work = d.work(record.request, ticket.at)
    return ticket.content ? promptReviewedContent(record, work, ownLookOf(ticket)) === ticket.content : promptWorkRevision(record, work) === ticket.revision
  }
  function consent(record: PromptStageRecord): string | undefined {
    // Revalidate from trusted state on every entry and result, including restart.
    const confirmed = d.confirmation(record.request)
    const qq = confirmed?.qq
    return same(confirmed?.request, record.request) && qq?.task.source === 'prompt-engineer-checkbox' &&
      !!qq.task.cardId && qq.task.enabled === true && qq.id === record.qq?.taskId ? qq.id : undefined
  }
  function member(request: SubmittedRequest, workerId: string, work: PromptStageWork): void {
    const members = work.children.filter(c => c.id === workerId)
    // A task filed in this prompt's row (a carry-on, or one the grouping moved in: `grouped`) is this
    // prompt's child as the card shows it.
    if (!workerId || workerId === 'orchestrator' || !same(work.request, request) ||
      !work.expectedChildIds.includes(workerId) || members.length !== 1 || (!same(members[0].request, request) && !members[0].grouped)) {
      throw new Error('Only an explicitly attributed child worker can submit this work.')
    }
  }
  // An undecided concept (its card answered in a way that recorded nothing, gone
  // stale, or never asked) once every expected child has delivered: the work has
  // moved past it. A rejected concept still blocks.
  function conceptSettled(record: PromptStageRecord, work?: PromptStageWork): boolean {
    return !!record.confirmation.concept && !record.concept?.decision && !record.conceptApproval && !!work && same(work.request, record.request) &&
      work.expectedChildIds.length > 0 && work.pendingDelegations === 0 &&
      work.expectedChildIds.every(id => work.children.some(c => c.id === id && c.state === 'delivered'))
  }
  // Approved on its card (owner or "I'm away"), or recorded as approved (record.conceptApproval). The
  // owner's standing rule never outweighs their own "Request changes" on the card; a later approval the
  // owner gave (their card, or one the orchestrator recorded from an answered card) does.
  function conceptApproved(record: PromptStageRecord): boolean {
    const a = record.conceptApproval, kind = record.concept?.decision?.kind
    if (kind === 'approved') return true
    if (!a) return false
    return kind !== 'rejected' || a.by !== 'standing-rule'
  }
  // An undecided research choice that nothing can record any more: no research card was ever tied to
  // this request (its research helper was filed under another request when its card was made), yet its
  // research report and every other expected task have delivered, with the orchestrator's turn over and
  // nothing still to start. The work moved past it. A card tied to it (record.research) still decides,
  // and a request whose research never ran stays pending (2026-11-01: "Keep dictation always ready" sat
  // under Waiting with "Research: pending" after both its tasks finished). Its research report may come
  // from a research helper saved under another request but shown in this request's row (work.researchShown):
  // that one was the dictation row's real shape, so the first version of this rule never matched it.
  function researchSettled(record: PromptStageRecord, work?: PromptStageWork): boolean {
    if (record.confirmation.research !== 'requested' || record.research || !work || !same(work.request, record.request)) return false
    if (work.dispatch !== 'closed' || work.pendingDelegations !== 0 || !work.expectedChildIds.length) return false
    const delivered = work.expectedChildIds.map(id => work.children.find(c => c.id === id && c.state === 'delivered'))
    return delivered.every(c => !!c) && (delivered.some(c => !!c?.research) || !!work.researchShown?.length) && delivered.some(c => !c?.research)
  }
  function gates(record: PromptStageRecord, work?: PromptStageWork): string[] {
    const blockers: string[] = []
    if (record.confirmation.research === 'requested' && !record.research?.decision && !researchSettled(record, work)) blockers.push('The parent research choice is pending.')
    if (record.confirmation.concept && !conceptApproved(record) && !conceptSettled(record, work)) blockers.push('The parent concept is not approved.')
    return blockers
  }
  function view(request: SubmittedRequest): PromptStageView {
    // A review that has run is compared with its own files as this request's workers left them.
    const record = get(request), work = d.work(request, reviewedSince(record))
    let blockers = [...gates(record, work), ...workBlockers(request, work)]
    const taskId = consent(record)
    const confirmed = d.confirmation(request)
    if (!confirmed || !same(confirmed.request, request)) blockers.push('The saved parent settings could not be verified.')
    // The orchestrator checked the combined result and confirmed it (thread_edit delivered): the
    // bookkeeping blockers are settled, once every expected task has delivered with its report.
    if (work.confirmed && allDelivered(request, work)) blockers = blockers.filter(b => !waivableBlocker(b))
    const revision = promptWorkRevision(record, work)
    let qq: PromptStageView['qq'] = 'off'
    if (taskId) {
      const state = record.qq?.state
      // Saved before reviewedContent existed and nothing at all changed since its review: what it read
      // is what is there, so keep that (once) and judge it by its content from now on.
      if (state && record.qq && !record.qq.pending && !record.qq.reviewedContent && record.qq.reviewedRevision === revision) {
        record.qq.reviewedContent = promptReviewedContent(record, work)
        save(record)
      }
      // Nothing changed to review: the step ends as skipped (with its reason), never waits for a refused call.
      const nothing = nothingForReview(record, work, request)
      qq = nothing ? 'skipped' : record.qq?.pending ? 'reviewing' : !state ? 'pending' :
        reviewStale(record, work, revision) ? 'stale' : state.stage === 'passed' && !state.open.length ? 'passed' :
        state.stage === 'capped' ? 'capped' : state.stage === 'skipped' || state.stage === 'paused' || state.stage === 'stopped' || state.stage === 'ended' ? state.stage : 'issues'
      // The owner turned Visual review off for this job on its card, with no other review to come: it carries on without one.
      if (state?.visualOff && state.stage === 'ended') qq = 'off'
      // The owner chose "Continue as is" at the round limit (src/shared/qqAcceptAsIs.ts): it carries on without another
      // round, and later changes made while finishing never start one; its open findings stay on the row.
      if (qqIsAcceptedAsIs(state) && !nothing && !record.qq?.pending) qq = 'accepted'
      if (qq !== 'passed' && qq !== 'off' && qq !== 'accepted') blockers.push(nothing ? PARENT_QQ_NOTHING_CHANGED : `Parent QQ is ${qq}.`)
    }
    return {
      key: promptKey(request),
      research: record.confirmation.research === 'requested' ? record.research?.decision ? 'selected' : researchSettled(record, work) ? 'delivered' : 'pending' : record.confirmation.research,
      ...(researchSettled(record, work) ? { researchSettled: true } : {}),
      concept: !record.confirmation.concept ? 'off' : conceptApproved(record) ? 'approved' : record.concept?.decision?.kind === 'rejected' ? 'rejected' : 'pending',
      ...(record.confirmation.concept && record.conceptApproval && conceptApproved(record) ? { conceptBy: conceptApprovalLine(record.conceptApproval) } : {}),
      qq, delivered: work.children.filter(c => (same(c.request, request) || c.grouped) && c.state === 'delivered' && work.expectedChildIds.includes(c.id)).length,
      total: unique(work.expectedChildIds).length, complete: blockers.length === 0, blockers,
      ...(conceptSettled(record, work) ? { conceptSettled: true } : {}),
      ...(taskId && record.qq?.state?.subs.length ? { reviewMarks: qqReviewMarks(record.qq.state) } : {}),
      // Visual review's one line for the row, and the honest end of its result.
      ...(taskId && qqReviewLine(record.qq?.state) ? { reviewLine: qqReviewLine(record.qq?.state), ...(qq === 'passed' || qq === 'capped' || qq === 'accepted' ? { notChecked: qqNotCheckedLine(record.qq?.state) } : {}) } : {}),
      ...((qq === 'issues' || qq === 'capped' || qq === 'accepted') && record.qq?.state?.open.length ? { openIssues: qqIssueLines(record.qq.state.open) } : {}),
      ...(qq === 'accepted' && record.qq?.state?.acceptedAsIs ? { acceptedAsIs: record.qq.state.acceptedAsIs } : {}),
      ...(work.children.some(c => c.onReview) ? { onReview: work.children.filter(c => c.onReview).map(c => c.id) } : {}),
      ...(work.children.some(c => c.setAside) ? { setAside: work.children.filter(c => c.setAside).map(c => c.id) } : {}),
      ...(taskId ? { rounds: { full: record.qq?.state?.full ?? 0, cap: record.qq?.state?.cap ?? record.confirmation.qq?.briefCap ?? record.confirmation.qq?.defaultCap ?? 3 } } : {})
    }
  }

  return {
    initialize(request: SubmittedRequest): PromptStageRecord {
      valid(request)
      const old = d.load(promptKey(request))
      if (old) return get(request) // settings/history are not silently migrated
      const confirmation = d.confirmation(request)
      if (!confirmation || !same(confirmation.request, request)) throw new Error('The exact submitted prompt settings are required.')
      const qq = confirmation.qq
      const enabled = qq?.task.source === 'prompt-engineer-checkbox' && !!qq.task.cardId && qq.task.enabled === true && !!qq.id
      const record: PromptStageRecord = { version: 1, request: copy(request), confirmation: copy(confirmation), revision: 0,
        ...(enabled ? { qq: { taskId: qq.id } } : {}) }
      save(record)
      return copy(record)
    },
    get,
    find,
    view,
    // QQ is on for this prompt: its own saved Confirm & start record, revalidated (consent above). The
    // calling child's run-level task id plays no part: it is copied from the orchestrator's current
    // task when the worker starts, so a carry-on after a handover, or a worker started while another
    // prompt was the current one, can hold none or another prompt's (request_review said "QQloop is
    // off" while the parent view said "QQ: pending", and the group never moved).
    qqOn(request: SubmittedRequest): boolean { return !!consent(get(request)) },
    // The concept stage is approved now (its card, or recorded): undefined when it isn't, else its audit line.
    conceptApprovedLine(request: SubmittedRequest): string | undefined {
      const record = find(request)
      if (!record?.confirmation.concept || !conceptApproved(record)) return undefined
      return record.conceptApproval ? conceptApprovalLine(record.conceptApproval) : 'Concept approved on its card.'
    },
    // Record who or what approved the concept stage (concepts only: it never approves anything else).
    // False when nothing changed: the stage is off, or already approved. The standing rule never
    // replaces the owner's own "Request changes"; a newer approval of the owner's does.
    approveConcept(request: SubmittedRequest, approval: ConceptApproval): boolean {
      const record = get(request)
      if (!record.confirmation.concept) return false
      if (approval.by === 'standing-rule' && record.concept?.decision?.kind === 'rejected') return false
      const fromCard = (by: ConceptApproval['by']) => by === 'owner' || by === 'away'
      // Already recorded: only the concept card's own answer replaces a rule's or a recorded line (the stronger audit).
      if (record.conceptApproval && (!fromCard(approval.by) || fromCard(record.conceptApproval.by))) return false
      // Approved on its card already: only that card's answer adds its audit line.
      if (!record.conceptApproval && record.concept?.decision?.kind === 'approved' && !fromCard(approval.by)) return false
      record.conceptApproval = copy(approval)
      record.revision++
      save(record)
      return true
    },
    propose(request: SubmittedRequest, stage: 'research' | 'concept', proposal: PromptStageProposal): void {
      const record = get(request), work = d.work(request)
      member(request, proposal.workerId, work)
      if (stage === 'research' ? record.confirmation.research !== 'requested' : !record.confirmation.concept) throw new Error('This parent stage is disabled.')
      if (!proposal.cardId || !proposal.artifact.path || !proposal.artifact.digest || !proposal.options.length ||
        proposal.options.some(o => !o.id || !o.text) || new Set(proposal.options.map(o => o.id)).size !== proposal.options.length) throw new Error('A versioned proposal with explicit choices is required.')
      // The worker must have actually delivered the proposal artifact.
      const worker = work.children.find(c => c.id === proposal.workerId)!
      if (![...worker.sources, ...worker.artifacts].some(a => a.path === proposal.artifact.path && a.digest === proposal.artifact.digest)) throw new Error('The proposal artifact has not been gathered from this worker.')
      if (record[stage]?.decision && record[stage]?.decision?.kind !== 'rejected') throw new Error('An approved/selected direction needs an explicit parent revision before replacement.')
      if (record[stage]?.proposal.cardId === proposal.cardId) {
        if (hash(record[stage]!.proposal) === hash(proposal)) return
        throw new Error('Changed proposal content requires a new decision card.')
      }
      record[stage] = { proposal: copy(proposal) }
      record.revision++
      save(record)
    },
    // A saved research report attached by the orchestrator (PromptStageProposal.adopted): its
    // researcher ran under another request (or none), or a recent report is reused. Only a file in
    // the research folder, never a concept, and never over a pick already made (that needs a revision).
    // Returns false when it changed nothing (the same card is already this prompt's research proposal).
    adopt(request: SubmittedRequest, proposal: PromptStageProposal): boolean {
      const record = get(request)
      if (record.confirmation.research !== 'requested') throw new Error('This parent stage is disabled.')
      if (!proposal.cardId || !proposal.artifact.path || !proposal.artifact.digest || !isResearchFile(proposal.artifact.path) || !proposal.options.length ||
        proposal.options.some(o => !o.id || !o.text) || new Set(proposal.options.map(o => o.id)).size !== proposal.options.length) throw new Error('A saved research report with explicit choices is required.')
      const slot = record.research
      if (slot?.decision && slot.decision.kind !== 'rejected') {
        if (slot.proposal.cardId === proposal.cardId) return false
        throw new Error('An approved/selected direction needs an explicit parent revision before replacement.')
      }
      const next = { ...copy(proposal), adopted: true as const }
      if (slot?.proposal.cardId === proposal.cardId && hash(slot.proposal) === hash(next)) return false
      record.research = { proposal: next }
      record.revision++
      save(record)
      return true
    },
    applyDecision(request: SubmittedRequest, stage: 'research' | 'concept'): boolean {
      const record = get(request), slot = record[stage]
      if (!slot) return false
      const decision = d.decision(slot.proposal.cardId)
      if (!decision || !decision.id || !same(decision.request, request) || decision.cardId !== slot.proposal.cardId ||
        decision.stage !== stage || decision.artifactDigest !== slot.proposal.artifact.digest) return false
      if (slot.decision) return hash(slot.decision) === hash(decision)
      // An adopted research report was not delivered by one of this prompt's workers (adopt above checked its file).
      if (!(stage === 'research' && slot.proposal.adopted)) {
        const worker = d.work(request).children.find(c => c.id === slot.proposal.workerId && same(c.request, request))
        if (!worker || ![...worker.sources, ...worker.artifacts].some(a => a.path === slot.proposal.artifact.path && a.digest === slot.proposal.artifact.digest)) return false
      }
      const ids = decision.selectedIds
      const selected = ids.length > 0 && new Set(ids).size === ids.length && ids.every(id => slot.proposal.options.some(o => o.id === id))
      if (stage === 'research' ? !(decision.kind === 'selected' && selected || (decision.kind === 'fresh' || decision.kind === 'dismissed') && !ids.length) :
        !(decision.kind === 'approved' && selected || decision.kind === 'rejected' && !ids.length)) return false
      slot.decision = copy(decision)
      // The owner's "Request changes" on the concept card is their newest word: an approval recorded
      // before it (a standing rule's, or one the orchestrator recorded) no longer stands.
      if (stage === 'concept' && decision.kind === 'rejected') delete record.conceptApproval
      record.revision++
      save(record)
      return true
    },
    // Structured data for the brief adapter; does not send messages or execute.
    guidance(request: SubmittedRequest, workerId: string) {
      const record = get(request)
      member(request, workerId, d.work(request))
      const selected = (stage: 'research' | 'concept') => {
        const slot = record[stage]
        return slot?.decision ? { kind: slot.decision.kind, artifact: copy(slot.proposal.artifact),
          selected: slot.proposal.options.filter(o => slot.decision!.selectedIds.includes(o.id)).map(o => copy(o)),
          requirements: [...slot.decision.requirements] } : undefined
      }
      return { research: selected('research'), concept: selected('concept'), researchMode: record.confirmation.research,
        ...(record.confirmation.concept && record.conceptApproval && conceptApproved(record) ? { conceptApproval: conceptApprovalLine(record.conceptApproval) } : {}),
        implementationAllowed: gates(record).length === 0, blockers: gates(record) }
    },
    // `caller`: the worker that asked, when it stands for `workerId` (a helper carrying a delivered task on: reviewAs).
    // `dryRun`: the same checks on the request's saved record and its files as they are now, and nothing saved (no
    // in-progress mark): what a request_review from this worker would do (thread_fix_state, promptStageReviewCore.ts
    // sharedReviewCheck). Never starts, passes or skips anything.
    beginReview(request: SubmittedRequest, workerId: string, partial = false, caller?: string, o: { dryRun?: boolean } = {}):
      { ok: false; reasons: string[] } | { ok: true; ticket: PromptReviewTicket; request: QQRequest; work: PromptStageWork; state?: QQState; recheck?: true } {
      const at = d.now?.() ?? Date.now()
      const record = get(request), work = copy(d.work(request, at))
      member(request, workerId, work)
      const taskId = consent(record)
      if (!taskId) return { ok: false, reasons: ['QQloop is off for this prompt.'] }
      if (record.qq?.pending) return { ok: false, reasons: ['A parent review is already in progress.'] }
      if (nothingForReview(record, work, request)) return { ok: false, reasons: [PARENT_QQ_NOTHING_TEXT] }
      const blockers = [...gates(record, work), ...workBlockers(request, work, true)]
      // Partial review may inspect running work; it still cannot borrow a
      // missing/foreign child's artifacts or bypass parent decisions.
      const invalid = work.children.some(c => !same(c.request, request) && !c.grouped) || !same(work.request, request)
      if (invalid || gates(record, work).length || !partial && blockers.length) return { ok: false, reasons: blockers.length ? blockers : ['The child roster has invalid origins.'] }
      // Stopped at its cap and what it reviewed changed since: a full re-check runs and uses no round
      // (qqIsRecheck; so does any full review once every round is used). Nothing changed: refused.
      const prior = record.qq?.state
      // Stopped because its last fix looked worse, rounds still left: the owner's card decides, changed work or not. Counted
      // as "capped" below it got a re-check here that the review engine never runs below the cap (qqIsRecheck), so its
      // answer had no result and was reported as "the parent work changed" (Holy Hell, 2026-11-19).
      if (qqWaitsOnWorseCard(prior)) return { ok: false, reasons: [QQ_WORSE_WAITS_TEXT] }
      const capped =!!prior && prior.stage === 'capped' && (prior.full >= prior.cap || prior.visual?.stop === 'worse')
      const recheck = capped && !partial && reviewStale(record, d.work(request, reviewedSince(record)))
      if (capped && !recheck) return { ok: false, reasons: ['The existing parent round cap has been reached.'] }
      if (!work.integration.summary.trim()) return { ok: false, reasons: ['An integration worker must describe the combined result and its integration points.'] }
      // An early look (partial) is the asking task's own (member above): it reads that task's own files and the pictures
      // its request_review delivered, and only those decide whether it is still current (promptReviewedContent `own`), so
      // the other tasks, still working on their own branches, never void it, and nothing it says is about their files
      // (Holy Hell, 2026-11-19). A task with no readable file of its own (a researcher, or nothing delivered yet) gets the
      // whole request's look and its whole-request check, as before.
      const asking = partial ? work.children.find(c => c.id === workerId) : undefined
      // An early look's request_review records the caller's delivery as the request's latest one just before it begins
      // (qqLoopControl.ts requestReview, promptStagesRuntimeCore.ts delivery: integration `by`). The caller is the task
      // itself, or a helper carrying a delivered task's work on from another thread (`caller`, standing for `workerId`:
      // reviewAs), whose own changes are only there. That delivery is part of the look's own work: read, compared, and
      // what of it can't be read now named, never quietly left out. Another worker's delivery is never in it.
      const by = asking && work.integration.by && [workerId, caller].includes(work.integration.by.id) ? new Set(work.integration.by.files) : undefined
      const delivered = by ? { artifacts: work.integration.artifacts.filter(a => by.has(a.path) && !isResearchFile(a.path)), missing: (work.integration.missing ?? []).filter(f => by.has(f)) } : undefined
      const mine = asking ? [...reviewable(asking), ...(delivered?.artifacts ?? []).filter(a => !reviewable(asking).some(m => m.path === a.path))] : []
      const own = asking && mine.length ? unique(mine.map(a => a.path)) : undefined
      const artifacts = own ? mine : [...work.children.flatMap(reviewable), ...work.integration.artifacts.filter(a => !isResearchFile(a.path))]
      // This request's files that can't be read now (a removed worktree's file with no merged copy): named, never taken
      // for "nothing to review". With nothing else to read the review can't start, and the reason says what is missing.
      const missing = own ? unique([...(asking?.missing ?? []), ...(delivered?.missing ?? [])]) : unique([...work.children.filter(c => !c.research && !c.setAside).flatMap(c => c.missing ?? []), ...(work.integration.missing ?? [])])
      if (!artifacts.length && missing.length) return { ok: false, reasons: [missingFilesText(missing)] }
      // Every file it reads needs its fingerprint, taken by Evani.App itself (nothing a caller passes). The words name
      // which files have none, so it is clear what to put right (Holy Hell, 2026-11-19: the bare sentence read as a field
      // request_review lacked, and a helper had nothing it could send).
      const unread = unique(artifacts.filter(a => !a.path || !a.digest).map(a => a.path || '(a file with no path)'))
      if (!artifacts.length || unread.length) return { ok: false, reasons: [`Actual source and artifact revisions are required.${unread.length ? ` These files of the request can't be read now, so Evani.App can't fingerprint them: ${unread.slice(0, 4).join(', ')}${unread.length > 4 ? `, and ${unread.length - 4} more` : ''} (deleted, moved, over the evidence size, or outside the project folder). Put them back or leave them out of the work; request_review has no field for this.` : ' No file of the request can be read now.'}`] }
      // The reviewer reads each file where it is now: a removed worktree's file as its merged copy in the project folder.
      const files = unique(artifacts.map(artifactFile))
      // No size refusal: a combined scope over one reviewer call's limit (60 files, 40 aspects) is
      // reviewed in parts and merged into one verdict (src/shared/qqBatch.ts, qqLoopCore.ts request).
      const ticket: PromptReviewTicket = { id: d.id(), key: promptKey(request), taskId, revision: promptWorkRevision(record, work), workerId, partial, files, at, ...(own ? { own } : {}),
        stage: record.revision, prompt: work.promptRevision ?? null }
      ticket.content = promptReviewedContent(record, work, ownLookOf(ticket))
      if (!o.dryRun) {
        record.qq!.pending = ticket
        save(record)
      }
      return { ok: true, ticket: copy(ticket), work, ...(recheck ? { recheck: true as const } : {}),
        // Every combined revision must cover its aspects afresh. Keep the
        // existing round count, cap, issue history and user decisions. Stopped at a cap since raised
        // (saved before the + reopened it): open again, so the review runs.
        // An early look at one task's part starts from a clean slate of the shared record (ownLookStart).
        state: record.qq?.state ? own ? ownLookStart(qqReopenAtCap(copy(record.qq.state))) : { ...qqReopenAtCap(copy(record.qq.state)), aspects: Object.fromEntries(Object.keys(record.qq.state.aspects).map(a => [a, false])) } : undefined,
        request: own && asking
          ? { partial, summary: `${request.text}\n\nAn early look at one task's own part of this request (its own files and pictures only; the other tasks are still working on theirs and are not in this look): ${asking.id} (${asking.state}): ${asking.report}${by ? `\n\nIts latest hand-in: ${work.integration.summary}` : ''}${notReadable(missing)}`,
            scope: { files, areas: [`Task ${asking.id}'s own part of the parent prompt delivery`], aspects: [`Delivery of child ${asking.id}`] } }
          : { partial, summary: `${request.text}\n\nCombined delivery: ${work.integration.summary}\n\n${work.children.map(c => c.setAside ? `${c.id} (${c.state}; its repairs ran out and it delivered nothing, so judge whether the combined result meets the prompt without it)` : `${c.id} (${c.state}): ${c.report}`).join('\n\n')}${notReadable(missing)}`,
            scope: { files, areas: ['Combined parent prompt delivery'],
              aspects: ['Combined result satisfies the originating prompt', 'Cross-worker integration points', ...work.children.filter(c => !c.setAside && !c.research).map(c => `Delivery of child ${c.id}`)] } } }
    },
    // Used before opening a reviewer, between async collection/selection/turns,
    // and immediately before recording the result. False means cancel the old
    // attempt without issue cards, certification or counted stale rounds.
    // What it reads is compared (its ticket's content): another task ending or a carry-on starting
    // while it runs doesn't throw a sound result away. A ticket saved before: its revision.
    // No saved record under the origin it began with (find above): not current, so the attempt is
    // cancelled and nothing is certified; the prompt stays at its review step.
    reviewCurrent(request: SubmittedRequest, ticket: PromptReviewTicket): boolean {
      const record = find(request)
      return !!record && ticket.key === promptKey(request) && record.qq?.pending?.id === ticket.id &&
        hash(record.qq.pending) === hash(ticket) && consent(record) === ticket.taskId && ticketCurrent(record, ticket)
    },
    // What moved since a review began (`began`: the work its ticket was taken on), in plain words for its refusal and the
    // log: each file of its scope whose bytes changed, that came or went (by path, from the project folder), or which of
    // its other checks no longer holds. Empty: nothing found that differs.
    // Each names the value it began on against the one there now (ChimpRun, 2026-11-20: "The parent work changed" said
    // more than ten times with nothing to check it against).
    reviewChanges(request: SubmittedRequest, ticket: PromptReviewTicket, began: PromptStageWork): string[] {
      return this.reviewMismatch(request, ticket, began).all
    },
    // The same, sorted: `work` is what the review reads (a file, the request's wording or its stage settings); `record` is
    // the review's own bookkeeping (its in-progress mark cleared or replaced, QQloop switched off, the request moved), which
    // is no change to the work and is never said as one (promptStageReviewCore.ts stale).
    reviewMismatch(request: SubmittedRequest, ticket: PromptReviewTicket, began: PromptStageWork): { work: string[]; record: string[]; all: string[] } {
      const out = (work: string[], rec: string[]) => ({ work, record: rec, all: [...rec, ...work] })
      const record = find(request)
      if (!record || ticket.key !== promptKey(request)) return out([], [record ? `its request is saved under another key now (began under ${ticket.key}, now ${promptKey(request)})` : 'its request was moved or removed'])
      const mark = record.qq?.pending
      if (!mark) return out([], [`its in-progress mark (review ${ticket.id}) was cleared while it ran (Evani.App restarted, the request was edited, or a repair cleared it)`])
      if (mark.id !== ticket.id) return out([], [`another review of this request took its place (review ${mark.id}, asked for by ${mark.workerId}, instead of review ${ticket.id} by ${ticket.workerId})`])
      if (hash(mark) !== hash(ticket)) return out([], [`its in-progress mark was rewritten while it ran (${mark.key !== ticket.key ? `key ${ticket.key} → ${mark.key}` : 'same id, other contents'})`])
      const consentNow = consent(record)
      if (consentNow !== ticket.taskId) return out([], [`QQloop was switched off for this request (its review task was ${ticket.taskId}, now ${consentNow ?? 'none'})`])
      const now = d.work(record.request, ticket.at)
      const before = reviewedFiles(began, ownLookOf(ticket)), after = reviewedFiles(now, ownLookOf(ticket))
      const folder = d.folder(request.projectId)
      const name = (f: string) => {
        const rel = path.relative(folder, f)
        return (rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? rel : f).replace(/\\/g, '/')
      }
      const lines = unique([...before.keys(), ...after.keys()]).filter(f => before.get(f) !== after.get(f))
        .map(f => `${name(f)} ${!before.has(f) ? 'was added' : !after.has(f) ? 'is gone' : 'changed'}`)
      if ((began.promptRevision ?? null) !== (now.promptRevision ?? null)) lines.push(`the request's own wording changed (revision ${began.promptRevision ?? 'none'} → ${now.promptRevision ?? 'none'})`)
      // Its stage settings (a research or concept decision, the review switched on, an edit of the request): the revision
      // it began on (`stage`, on a ticket saved since 2026-11-20) against the one saved now.
      if (typeof ticket.stage === 'number' && ticket.stage !== record.revision) lines.push(`the request's stage settings changed (revision ${ticket.stage} → ${record.revision})`)
      if (!lines.length && ticket.content && promptReviewedContent(record, now, ownLookOf(ticket)) !== ticket.content) lines.push("the request's saved settings changed")
      return out(lines, [])
    },
    // A leftover in-progress mark of review `id` is taken off (thread_fix_state, when no review of it runs in this
    // Evani.App: promptStageReviewCore.ts sharedReviewCheck). Ending a mark never passes anything. False: not there.
    dropMark(request: SubmittedRequest, id: string): boolean {
      const record = find(request)
      if (!record?.qq?.pending || record.qq.pending.id !== id) return false
      delete record.qq.pending
      save(record)
      return true
    },
    // A leftover in-progress mark: what it says (its review, who asked, when). Undefined: none.
    reviewMark(request: SubmittedRequest): { id: string; workerId: string; at?: number; partial: boolean } | undefined {
      const mark = find(request)?.qq?.pending
      return mark ? { id: mark.id, workerId: mark.workerId, ...(typeof mark.at === 'number' ? { at: mark.at } : {}), partial: !!mark.partial } : undefined
    },
    // Map each attributed sibling through this before the existing qqEditBlocked
    // check. The frozen scope covers all siblings, including during collection.
    scopeOf(request: SubmittedRequest): string[] {
      return [...(get(request).qq?.pending?.files ?? [])]
    },
    finishReview(request: SubmittedRequest, ticket: PromptReviewTicket, result: QQState): boolean {
      const record = find(request)
      if (!record || ticket.key !== promptKey(request) || record.qq?.pending?.id !== ticket.id || hash(record.qq.pending) !== hash(ticket)) return false
      const current = consent(record) === ticket.taskId && ticketCurrent(record, ticket)
      delete record.qq.pending
      // The existing QQ controller owns parsing, caps, modes, eligibility,
      // retries and issues. A stale attempt cannot replace its previous state.
      const accepted = current && result.taskId === ticket.taskId
      if (accepted) {
        // An early look at one task's part adds only its history entry and questions to the shared record (ownLookState).
        // Like every accepted early look before, it ends the last full review's standing: a full review comes next.
        record.qq.state = ticket.own ? ownLookState(record.qq.state, result) : copy(result)
        record.qq.reviewedRevision = ticket.partial ? undefined : ticket.revision
        if (!ticket.partial && ticket.content) record.qq.reviewedContent = ticket.content
        else delete record.qq.reviewedContent
        if (!ticket.partial && typeof ticket.at === 'number') record.qq.reviewedAt = ticket.at
        else delete record.qq.reviewedAt
        // It ran and has a result: the app's earlier tries at starting it (and their reason) are over.
        if (!['skipped', 'paused', 'stopped'].includes(result.stage)) delete record.qq.auto
      }
      save(record)
      return accepted
    },
    // False: no saved record under this origin (the caller looks for where its prompt is saved now,
    // promptStageReviewCore.ts release). True: found, and this ticket's in-progress mark is gone.
    // Its mark by its own ticket id alone: an account move rewrites the mark's key with the prompt's
    // owner (promptStagesRuntimeCore.ts syncStageOwner), and the ticket the review holds keeps the old
    // one. Ending a mark never passes anything: the prompt is back at its review step.
    cancelReview(request: SubmittedRequest, ticket: PromptReviewTicket): boolean {
      const record = find(request)
      if (!record) return false
      if (record.qq?.pending?.id !== ticket.id) return true
      delete record.qq.pending
      save(record)
      return true
    },
    // Call on application startup, not on each render. Persisted running
    // attempts are not resumed/certified from an old response after restart.
    recover(request: SubmittedRequest): void {
      const record = get(request)
      if (!record.qq?.pending) return
      delete record.qq.pending
      save(record)
    }
  }
}
